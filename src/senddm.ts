// Admin "Send DM": one person, or a preset group, with every send recorded
// as a thread in the review channel so the team can read the replies and
// take a message back if it should not have gone out.
//
// The modal walks one screen at a time: mode -> compose -> confirm. Only the
// confirm screen sends anything, and the plan travels between screens inside
// private_metadata so a half-filled view can never message somebody.

import {
  actions,
  button,
  checkboxes,
  context,
  input,
  modal,
  radio,
  richTextInput,
  section,
  staticSelect,
  usersSelect,
  type Block,
} from './blocks'
import type { Env } from './config'
import { snippet } from './escape'
import { markdownToRichText, richTextInputValue } from './richtext'
import { M, fmt, type MessageKey } from './messages'
import { ensurePerson, getPerson } from './people'
import { writeAudit } from './audit'
import { isAdmin } from './roles'
import {
  SlackApiError,
  apiGet,
  deleteMessage,
  openDm,
  postEphemeral,
  postMessage,
  updateMessage,
  updateView,
} from './slack'
import { userDisplayMrkdwn } from './users'

export const BODY_MAX = 2000
// Slack caps a section at 3000 characters: the thread quote and the confirm
// screen both get cut well inside it so a long message never breaks a card.
const THREAD_BODY_MAX = 2400
const CONFIRM_BODY_MAX = 1500
// A section tops out at 3000 characters: the confirm list, the export list
// and the message quotes are all split under this so nothing gets rejected.
const SECTION_BUDGET = 2600
// Workers Free allows 50 subrequests per invocation and each recipient needs
// four or five Slack calls, so a batch is drained under this budget and the
// rest waits for the next cron tick.
const DM_TICK_BUDGET = 42
const DM_TICK_MS = 20_000
// Slack allows roughly one chat.postMessage per second to one channel: the
// review channel gets two per person, so the two posts are paced apart.
const REVIEW_GAP_MS = 1100
const CLAIM_MS = 45_000
const MAX_ATTEMPTS = 3

// Opting out is absolute: no DM ever reaches someone who opted out, admin or
// not. It is checked when compose is submitted and again right before each
// message goes out, so opting out mid-flow is honoured too.
export async function hasOptedOut(env: Env, userId: string): Promise<boolean> {
  const person = await getPerson(env.DB, userId)
  return person?.opted_out === 1
}

async function guardAdmin(env: Env, actorId: string): Promise<boolean> {
  const { person } = await ensurePerson(env.DB, actorId)
  return isAdmin(env, person)
}

// CI's Cloudflare token has no D1:Edit, so migration 0013 may not have
// reached the live database yet. Creating the table on first use keeps the
// button working either way: once 0013 is applied this is a no-op, and if
// the statement is refused the real failure surfaces on the query below.
const ADMIN_DMS_DDL = `CREATE TABLE IF NOT EXISTS admin_dms (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  admin_id TEXT NOT NULL,
  recipient_id TEXT NOT NULL,
  mode TEXT NOT NULL DEFAULT 'direct',
  group_key TEXT NOT NULL DEFAULT '',
  body TEXT NOT NULL,
  dm_channel TEXT NOT NULL,
  dm_ts TEXT NOT NULL,
  review_channel TEXT NOT NULL,
  review_ts TEXT NOT NULL,
  thread_ts TEXT NOT NULL DEFAULT '',
  retracted_at TEXT,
  created_at TEXT NOT NULL
)`

async function ensureAdminDms(env: Env): Promise<void> {
  try {
    await env.DB.prepare(ADMIN_DMS_DDL).run()
  } catch (err) {
    console.error('ensure admin_dms failed', String(err))
    return
  }
  for (const sql of DM_QUEUE_DDL) {
    try {
      await env.DB.prepare(sql).run()
    } catch (err) {
      console.error('ensure admin_dm_queue failed', String(err))
    }
  }
}

// Same self-heal rule as admin_dms: migration 0014 may not be applied live
// yet (CI's token has no D1:Edit), so the queue tables are created on first
// use and the migration just documents them.
const DM_QUEUE_DDL = [
  `CREATE TABLE IF NOT EXISTS admin_dm_queue (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    batch_id      TEXT NOT NULL,
    admin_id      TEXT NOT NULL,
    recipient_id  TEXT NOT NULL,
    mode          TEXT NOT NULL,
    group_key     TEXT NOT NULL DEFAULT '',
    template      TEXT NOT NULL,
    status        TEXT NOT NULL DEFAULT 'pending',
    dm_channel    TEXT NOT NULL DEFAULT '',
    dm_ts         TEXT NOT NULL DEFAULT '',
    rendered      TEXT NOT NULL DEFAULT '',
    review_ts     TEXT NOT NULL DEFAULT '',
    dm_record_id  INTEGER NOT NULL DEFAULT 0,
    thread_ts     TEXT NOT NULL DEFAULT '',
    attempts      INTEGER NOT NULL DEFAULT 0,
    error         TEXT NOT NULL DEFAULT '',
    claim_until   TEXT NOT NULL DEFAULT '',
    created_at    TEXT NOT NULL,
    updated_at    TEXT NOT NULL
  )`,
  'CREATE INDEX IF NOT EXISTS admin_dm_queue_status ON admin_dm_queue (status, id)',
  `CREATE TABLE IF NOT EXISTS admin_dm_batches (
    id           TEXT PRIMARY KEY,
    admin_id     TEXT NOT NULL,
    mode         TEXT NOT NULL,
    target       TEXT NOT NULL DEFAULT '',
    created_at   TEXT NOT NULL,
    summary_sent INTEGER NOT NULL DEFAULT 0
  )`,
]

// --- the groups an admin can pick from ---

export const DM_GROUPS: { key: string; label: MessageKey }[] = [
  { key: 'received_no_send', label: 'sendDmGroupReceivedNoSend' },
]

export function groupLabel(key: string): string {
  const group = DM_GROUPS.find((g) => g.key === key)
  return group ? M[group.label] : key
}

function groupOptions(): { text: string; value: string }[] {
  return DM_GROUPS.map((g) => ({ text: M[g.label], value: g.key }))
}

// Everyone who has been sent a note (approved, or already delivered) and has
// never sent one themselves. Approved is the important one: notes only turn
// into 'sent' on Christmas Day, so until then 'sent' alone matches nobody.
// With `again` the people already DMed about this group are kept in; without
// it they drop out, so a second run does not repeat it.
export async function groupRecipients(
  env: Env,
  groupKey: string,
  again: boolean
): Promise<string[]> {
  if (!DM_GROUPS.some((g) => g.key === groupKey)) return []
  await ensureAdminDms(env)
  // "Sent one" is the same set the send caps count: pending, approved or
  // sent. A rejected or withdrawn attempt does not disqualify anyone, and a
  // held one is not counted either. Demo notes and demo people stay out, as
  // do opted-out or banned people.
  const base = `SELECT DISTINCT n.recipient_id AS id FROM notes n
     LEFT JOIN people p ON p.user_id = n.recipient_id
     WHERE n.status IN ('approved', 'sent')
       AND n.demo = 0
       AND (p.user_id IS NULL OR (p.opted_out = 0 AND p.banned = 0 AND p.demo = 0))
       AND NOT EXISTS (
         SELECT 1 FROM notes s
         WHERE s.sender_id = n.recipient_id
           AND s.status IN ('pending', 'approved', 'sent')
           AND s.demo = 0
       )`
  const sql = again
    ? `${base} ORDER BY n.recipient_id`
    : `${base}
       AND NOT EXISTS (
         SELECT 1 FROM admin_dms d WHERE d.group_key = ?1 AND d.recipient_id = n.recipient_id
       )
       ORDER BY n.recipient_id`
  const statement = env.DB.prepare(sql)
  const rows = await (again
    ? statement.all<{ id: string }>()
    : statement.bind(groupKey).all<{ id: string }>()
  )
  return (rows.results ?? []).map((r) => r.id)
}

// --- the plan that travels between screens ---

export interface DmPlan {
  mode: 'direct' | 'group'
  target?: string
  group?: string
  again: boolean
  body: string
}

export function planMeta(plan: DmPlan): string {
  return JSON.stringify(plan)
}

// A plan that lost its metadata, or arrived from an older view, sends
// nothing: the admin walks the screens again instead.
export function parsePlan(raw: string): DmPlan | null {
  let parsed: any
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  if (!parsed || (parsed.mode !== 'direct' && parsed.mode !== 'group')) return null
  if (typeof parsed.body !== 'string' || parsed.body.trim() === '') return null
  if (parsed.mode === 'direct' && typeof parsed.target !== 'string') return null
  return {
    mode: parsed.mode,
    target: typeof parsed.target === 'string' ? parsed.target : undefined,
    group: typeof parsed.group === 'string' ? parsed.group : undefined,
    again: parsed.again === true,
    body: parsed.body,
  }
}

// The two placeholders an admin can use in a group message. The name is
// escaped upstream, the mention is a mention: neither can inject markup.
export function renderDmBody(body: string, vars: { name: string; slack: string }): string {
  return body.replace(/\{user\.name\}/g, vars.name).replace(/\{user\.slack\}/g, vars.slack)
}

async function varsFor(env: Env, userId: string): Promise<{ name: string; slack: string }> {
  return { name: await userDisplayMrkdwn(env, userId), slack: `<@${userId}>` }
}

// --- the review-channel record ---

function quoteForThread(body: string): string {
  return snippet(body, THREAD_BODY_MAX)
    .split('\n')
    .map((line) => `> ${line}`)
    .join('\n')
}

// "From @admin:" plus the message called out underneath, the button that
// takes it back, and the button that edits it in place. `note` adds a small
// italic line under the quote (used when a message was resent or edited).
export function threadBlocks(adminId: string, body: string, id: number, note?: string): Block[] {
  const head = `${fmt(M.dmThreadFrom, { admin: adminId })}\n${quoteForThread(body)}`
  return [
    section(note ? `${head}\n_${note}_` : head),
    actions(
      button({
        action_id: 'admin_dm_retract',
        text: M.btnRetract,
        style: 'danger',
        value: String(id),
      }),
      button({
        action_id: 'admin_dm_edit',
        text: M.btnEditDm,
        value: String(id),
      })
    ),
  ]
}

// What the person actually receives: the admin's message as written, then a
// small line saying who sent it.
export function recipientDm(
  text: string,
  adminId: string
): { text: string; blocks: Block[] } {
  const sentBy = fmt(M.dmSentBy, { admin: adminId })
  return {
    text: `${text}\n${sentBy}`,
    blocks: [section(text), context(sentBy)],
  }
}

// The same message after a retract: the record stays readable, the button is
// gone, and the bottom line says what happened.
export function retractedBlocks(adminId: string, body: string): Block[] {
  return [
    section(
      `${fmt(M.dmThreadFrom, { admin: adminId })}\n${quoteForThread(body)}\n\n*${M.dmRetracted}*`
    ),
  ]
}

// Every name as a mention, no cap: the confirm screen and the export show
// the whole list so an admin can check it and everyone in it can be @'d.
export function nameList(ids: string[]): string {
  return ids.map((id) => `<@${id}>`).join(', ')
}

// Split a mention list into pieces that each fit in one section, never
// cutting a mention in half.
export function mentionChunks(ids: string[], budget = SECTION_BUDGET): string[] {
  const chunks: string[] = []
  let cur = ''
  for (const id of ids) {
    const mention = `<@${id}>`
    const next = cur ? `${cur}, ${mention}` : mention
    if (cur && next.length > budget) {
      chunks.push(cur)
      cur = mention
    } else {
      cur = next
    }
  }
  if (cur) chunks.push(cur)
  return chunks
}

// The same idea for one-per-line text (the export's id block).
export function lineChunks(lines: string[], budget = SECTION_BUDGET): string[][] {
  const chunks: string[][] = []
  let cur: string[] = []
  let len = 0
  for (const line of lines) {
    if (cur.length > 0 && len + line.length + 1 > budget) {
      chunks.push(cur)
      cur = []
      len = 0
    }
    cur.push(line)
    len += line.length + 1
  }
  if (cur.length > 0) chunks.push(cur)
  return chunks
}

// --- screens ---

export function sendDmModal(): Record<string, unknown> {
  return modal({
    callback_id: 'admin_send_dm',
    title: M.sendDmModalTitle,
    submit: M.sendDmNext,
    close: M.cancel,
    blocks: [
      section(M.sendDmIntro),
      input({
        block_id: 'block_dm_mode',
        label: M.sendDmModeLabel,
        element: radio({
          action_id: 'mode',
          options: [
            { text: M.sendDmModeDirect, value: 'direct' },
            { text: M.sendDmModeGroup, value: 'group' },
          ],
          initial: 'direct',
        }),
      }),
    ],
  })
}

export interface ComposeOpts {
  mode: 'direct' | 'group'
  target?: string
  group?: string
  again?: boolean
  body?: string
  note?: string
}

export function composeView(opts: ComposeOpts): Record<string, unknown> {
  const blocks: Block[] = []
  if (opts.mode === 'direct') {
    blocks.push(
      input({
        block_id: 'block_dm_target',
        label: M.sendDmTo,
        element: usersSelect({ action_id: 'target', initial_user: opts.target }),
      })
    )
  } else {
    blocks.push(
      input({
        block_id: 'block_dm_group',
        label: M.sendDmGroupLabel,
        element: staticSelect({
          action_id: 'group',
          options: groupOptions(),
          initial: opts.group ?? DM_GROUPS[0]?.key,
        }),
      })
    )
    blocks.push(
      input({
        block_id: 'block_dm_again',
        label: M.sendDmAgainLabel,
        optional: true,
        element: checkboxes({
          action_id: 'again',
          options: [{ text: M.sendDmAgainOption, value: 'yes' }],
          initial: opts.again ? ['yes'] : [],
        }),
      })
    )
  }
  blocks.push(
    input({
      block_id: 'block_dm_body',
      label: M.sendDmMessage,
      hint: opts.mode === 'group' ? M.sendDmMessageHintGroup : M.sendDmMessageHint,
      element: richTextInput({
        action_id: 'body',
        placeholder: M.sendDmMessagePlaceholder,
        min_lines: 5,
        max_lines: 12,
        initial_value: opts.body ? markdownToRichText(opts.body) : undefined,
      }),
    })
  )
  // Exporting is a group-only side door: it fills the admin's own DM with
  // the ids, and leaves the compose screen exactly as it was.
  if (opts.mode === 'group') {
    blocks.push(actions(button({ action_id: 'admin_dm_export', text: M.sendDmExport })))
  }
  if (opts.note) blocks.push(context(opts.note))

  return modal({
    callback_id: 'admin_send_dm_compose',
    title: M.sendDmModalTitle,
    submit: M.sendDmReview,
    close: M.cancel,
    blocks,
  })
}

export function confirmBlocks(
  plan: DmPlan,
  opts: { ids: string[]; example?: { name: string; body: string } }
): Block[] {
  // The whole list, every name a mention. A long list wraps onto more
  // sections instead of being cut off with a count.
  const blocks: Block[] = []
  if (plan.mode === 'direct') {
    const name = `<@${opts.ids[0] ?? plan.target ?? ''}>`
    blocks.push(section(fmt(M.sendDmConfirmOne, { names: name })))
  } else {
    const chunks = mentionChunks(opts.ids)
    if (chunks.length <= 1) {
      blocks.push(
        section(fmt(M.sendDmConfirmGroup, { n: opts.ids.length, names: chunks[0] ?? '' }))
      )
    } else {
      blocks.push(section(fmt(M.sendDmConfirmGroupLead, { n: opts.ids.length })))
      for (const piece of chunks) blocks.push(section(piece))
    }
  }
  blocks.push(section(fmt(M.sendDmConfirmMessage, { body: snippet(plan.body, CONFIRM_BODY_MAX) })))
  // Only worth a second line when the message actually has something to fill
  // in: the raw text is already above it.
  if (opts.example) {
    blocks.push(
      section(
        fmt(M.sendDmConfirmExample, {
          name: opts.example.name,
          body: snippet(opts.example.body, CONFIRM_BODY_MAX),
        })
      )
    )
  }
  blocks.push(section(M.sendDmConfirmAsk))
  return blocks
}

async function planRecipients(env: Env, plan: DmPlan): Promise<string[]> {
  if (plan.mode === 'direct') return plan.target ? [plan.target] : []
  return groupRecipients(env, plan.group ?? '', plan.again)
}

export async function confirmView(env: Env, plan: DmPlan): Promise<Record<string, unknown>> {
  const ids = await planRecipients(env, plan)
  let example: { name: string; body: string } | undefined
  const first = ids[0]
  if (first && /\{user\.(name|slack)\}/.test(plan.body)) {
    example = {
      name: await userDisplayMrkdwn(env, first),
      body: renderDmBody(plan.body, await varsFor(env, first)),
    }
  }
  return modal({
    callback_id: 'admin_send_dm_confirm',
    title: M.sendDmConfirmTitle,
    submit: M.sendDmSend,
    close: M.cancel,
    private_metadata: planMeta(plan),
    blocks: confirmBlocks(plan, { ids, example }),
  })
}

// --- screen submissions ---

export async function submitSendDmMode(
  env: Env,
  payload: any
): Promise<Record<string, unknown>> {
  if (!(await guardAdmin(env, payload.user.id))) return {}
  const picked: string | undefined =
    payload.view.state?.values?.block_dm_mode?.mode?.selected_option?.value
  return { response_action: 'update', view: composeView({ mode: picked === 'group' ? 'group' : 'direct' }) }
}

export async function submitSendDmCompose(
  env: Env,
  payload: any
): Promise<{ response_action: 'errors'; errors: Record<string, string> } | Record<string, unknown>> {
  if (!(await guardAdmin(env, payload.user.id))) return {}
  const values = payload.view.state?.values ?? {}
  const body = richTextInputValue(values.block_dm_body?.body).trim()
  const errors: Record<string, string> = {}
  if (!body) errors.block_dm_body = M.errSendDmBody
  else if (body.length > BODY_MAX) errors.block_dm_body = M.errSendDmTooLong
  // A placeholder with the wrong brace (e.g. "(user.slack}") would go out
  // literally: catch it before it is sent instead of after.
  else if (/(?<!\{)user\.(name|slack)\}/.test(body)) {
    errors.block_dm_body = M.errSendDmPlaceholderTypo
  }

  let plan: DmPlan
  if ('block_dm_target' in values) {
    const target: string | undefined = values.block_dm_target?.target?.selected_user
    if (!target) errors.block_dm_target = M.errSendDmTarget
    else if (await hasOptedOut(env, target)) {
      errors.block_dm_target = fmt(M.errSendDmOptedOut, { name: `<@${target}>` })
    }
    plan = { mode: 'direct', target, again: false, body }
  } else {
    const group =
      String(values.block_dm_group?.group?.selected_option?.value ?? '') ||
      DM_GROUPS[0]?.key ||
      ''
    const again = (values.block_dm_again?.again?.selected_options ?? []).some(
      (o: { value: string }) => o.value === 'yes'
    )
    plan = { mode: 'group', group, again, body }
  }

  // An empty group should say so on the compose screen, not walk into a
  // confirmation that reads "you are sending 0 people".
  if (Object.keys(errors).length === 0 && plan.mode === 'group') {
    if ((await planRecipients(env, plan)).length === 0) errors.block_dm_group = M.sendDmNobody
  }

  if (Object.keys(errors).length > 0) return { response_action: 'errors', errors }
  return { response_action: 'update', view: await confirmView(env, plan) }
}

export async function submitSendDmConfirm(
  env: Env,
  payload: any,
  ctx: ExecutionContext
): Promise<Record<string, never>> {
  if (!(await guardAdmin(env, payload.user.id))) return {}
  const plan = parsePlan(String(payload.view.private_metadata ?? ''))
  if (!plan) return {}
  const actorId: string = payload.user.id
  ctx.waitUntil(
    (async () => {
      const { ids } = await enqueueSendDm(env, actorId, plan)
      if (ids.length > 5) {
        const dm = await openDm(env, actorId)
        await postMessage(env, {
          channel: dm,
          text: fmt(M.sendDmQueued, { n: ids.length }),
        }).catch((err) => console.error('send dm ack failed', String(err)))
      }
      await drainDmQueue(env, { budget: DM_TICK_BUDGET, maxMs: DM_TICK_MS })
    })().catch((err) => console.error('send dm failed', String(err)))
  )
  return {}
}

// --- sending ---

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

class TickDeadline extends Error {}

async function insertDm(
  env: Env,
  row: {
    adminId: string
    recipientId: string
    mode: string
    groupKey: string
    body: string
    dmChannel: string
    dmTs: string
    reviewTs: string
  }
): Promise<number> {
  const result = await env.DB.prepare(
    `INSERT INTO admin_dms
       (admin_id, recipient_id, mode, group_key, body, dm_channel, dm_ts, review_channel, review_ts, created_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)`
  )
    .bind(
      row.adminId,
      row.recipientId,
      row.mode,
      row.groupKey,
      row.body,
      row.dmChannel,
      row.dmTs,
      env.REVIEW_CHANNEL_ID,
      row.reviewTs,
      new Date().toISOString()
    )
    .run()
  return result.meta.last_row_id as number
}

export interface DmQueueRow {
  id: number
  batch_id: string
  admin_id: string
  recipient_id: string
  mode: string
  group_key: string
  template: string
  status: string
  dm_channel: string
  dm_ts: string
  rendered: string
  review_ts: string
  dm_record_id: number
  thread_ts: string
  attempts: number
  error: string
  claim_until: string
  created_at: string
  updated_at: string
}

interface DmBatchRow {
  id: string
  admin_id: string
  mode: string
  target: string
  created_at: string
  summary_sent: number
}

// Put one plan into the queue: a batch row plus one row per recipient. The
// rows are sent a few at a time by drainDmQueue (right away, then by cron),
// so a big group can never blow the Worker's subrequest limit mid-send.
export async function enqueueSendDm(
  env: Env,
  actorId: string,
  plan: DmPlan
): Promise<{ batchId: string; ids: string[] }> {
  await ensureAdminDms(env)
  const ids = await planRecipients(env, plan)
  const batchId = crypto.randomUUID()
  const now = new Date().toISOString()
  await env.DB.prepare(
    'INSERT INTO admin_dm_batches (id, admin_id, mode, target, created_at) VALUES (?1, ?2, ?3, ?4, ?5)'
  )
    .bind(
      batchId,
      actorId,
      plan.mode,
      plan.mode === 'direct' ? plan.target ?? '' : plan.group ?? '',
      now
    )
    .run()
  for (const id of ids) {
    await env.DB.prepare(
      `INSERT INTO admin_dm_queue
         (batch_id, admin_id, recipient_id, mode, group_key, template, created_at, updated_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)`
    )
      .bind(
        batchId,
        actorId,
        id,
        plan.mode,
        plan.mode === 'group' ? plan.group ?? '' : '',
        plan.body,
        now,
        now
      )
      .run()
  }
  return { batchId, ids }
}

// Was this rendered message already delivered to this person? Only asked
// when resuming a row that stopped between posting the DM and saving its ts,
// so nobody can ever get a second copy of the same DM.
async function findSentDm(env: Env, channel: string, rendered: string): Promise<string> {
  try {
    const data = await apiGet(env, 'conversations.history', { channel, limit: 30 })
    for (const m of (data.messages as Array<Record<string, any>>) ?? []) {
      const section = (m.blocks as Array<Record<string, any>> | undefined)?.[0]
      const text = section?.text?.text
      if (text === rendered) return String(m.ts)
    }
  } catch (err) {
    console.error('dm history check failed', String(err))
  }
  return ''
}

// One queue row, from wherever it left off. Every step is saved before the
// next one starts, and each step is skipped when already recorded.
async function processQueueRow(
  env: Env,
  row: DmQueueRow,
  pace: () => Promise<void>
): Promise<void> {
  const now = () => new Date().toISOString()
  let status = row.status
  let rendered = row.rendered
  let dmChannel = row.dm_channel
  let dmTs = row.dm_ts
  let reviewTs = row.review_ts
  let recordId = row.dm_record_id
  let threadTs = row.thread_ts

  if (status === 'pending') {
    if (await hasOptedOut(env, row.recipient_id)) {
      await env.DB.prepare(
        "UPDATE admin_dm_queue SET status = 'opted_out', claim_until = '', updated_at = ?2 WHERE id = ?1"
      )
        .bind(row.id, now())
        .run()
      return
    }
    rendered = /\{user\.name\}/.test(row.template)
      ? renderDmBody(row.template, await varsFor(env, row.recipient_id))
      : renderDmBody(row.template, { name: '', slack: `<@${row.recipient_id}>` })
    dmChannel = await openDm(env, row.recipient_id)
    // Saved before the message goes out: if the worker dies in between, the
    // resume finds the DM in the person's history and does not send it again.
    await env.DB.prepare(
      "UPDATE admin_dm_queue SET status = 'dming', rendered = ?2, dm_channel = ?3, updated_at = ?4 WHERE id = ?1"
    )
      .bind(row.id, rendered, dmChannel, now())
      .run()
    status = 'dming'
  }

  if (status === 'dming') {
    const existing = row.status === 'dming' ? await findSentDm(env, dmChannel, rendered) : ''
    dmTs = existing
      ? existing
      : await postMessage(env, { channel: dmChannel, ...recipientDm(rendered, row.admin_id) })
    await env.DB.prepare(
      "UPDATE admin_dm_queue SET status = 'dm_sent', dm_ts = ?2, rendered = ?3, updated_at = ?4 WHERE id = ?1"
    )
      .bind(row.id, dmTs, rendered, now())
      .run()
    status = 'dm_sent'
  }

  if (status === 'dm_sent') {
    if (!reviewTs) {
      await pace()
      const line =
        row.mode === 'direct'
          ? fmt(M.dmReviewLineDirect, { admin: row.admin_id, user: row.recipient_id })
          : fmt(M.dmReviewLineGroup, { admin: row.admin_id, user: row.recipient_id })
      reviewTs = await postMessage(env, { channel: env.REVIEW_CHANNEL_ID, text: line })
      await env.DB.prepare('UPDATE admin_dm_queue SET review_ts = ?2, updated_at = ?3 WHERE id = ?1')
        .bind(row.id, reviewTs, now())
        .run()
    }
    if (!recordId) {
      recordId = await insertDm(env, {
        adminId: row.admin_id,
        recipientId: row.recipient_id,
        mode: row.mode,
        groupKey: row.group_key,
        body: rendered,
        dmChannel,
        dmTs,
        reviewTs,
      })
      await env.DB.prepare(
        'UPDATE admin_dm_queue SET dm_record_id = ?2, updated_at = ?3 WHERE id = ?1'
      )
        .bind(row.id, recordId, now())
        .run()
    }
    if (!threadTs) {
      await pace()
      threadTs = await postMessage(env, {
        channel: env.REVIEW_CHANNEL_ID,
        thread_ts: reviewTs,
        text: fmt(M.dmThreadFrom, { admin: row.admin_id }),
        blocks: threadBlocks(row.admin_id, rendered, recordId),
      })
      await env.DB.prepare('UPDATE admin_dms SET thread_ts = ?2 WHERE id = ?1')
        .bind(recordId, threadTs)
        .run()
      await env.DB.prepare('UPDATE admin_dm_queue SET thread_ts = ?2, updated_at = ?3 WHERE id = ?1')
        .bind(row.id, threadTs, now())
        .run()
    }
  }

  await env.DB.prepare(
    "UPDATE admin_dm_queue SET status = 'done', claim_until = '', updated_at = ?2 WHERE id = ?1"
  )
    .bind(row.id, now())
    .run()
}

function summaryText(
  batch: DmBatchRow,
  counts: { sent: number; skipped: number; failed: number }
): string {
  const { sent, skipped, failed } = counts
  if (sent + skipped + failed === 0) return M.sendDmNobody
  if (sent === 0 && failed === 0 && skipped > 0) return fmt(M.sendDmOptedOut, { n: skipped })
  const base =
    failed > 0
      ? fmt(M.sendDmDonePartial, { n: sent, failed })
      : batch.mode === 'direct'
        ? fmt(M.sendDmDoneDirect, { name: `<@${batch.target}>` })
        : fmt(M.sendDmDoneGroup, { n: sent })
  return skipped > 0 ? `${base}\n${fmt(M.sendDmDoneOptedOut, { n: skipped })}` : base
}

// Batches whose rows are all finished get their audit line and one summary
// DM. budget is the object shared with drainDmQueue so the two Slack calls
// it needs come out of the same per-invocation allowance.
async function finishQueueBatches(env: Env, budget: { left: number }): Promise<void> {
  const batches = await env.DB.prepare(
    'SELECT * FROM admin_dm_batches WHERE summary_sent = 0 ORDER BY created_at LIMIT 10'
  ).all<DmBatchRow>()
  for (const batch of batches.results ?? []) {
    if (budget.left < 2) return
    const active = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM admin_dm_queue WHERE batch_id = ?1 AND status IN ('pending', 'dming', 'dm_sent')"
    )
      .bind(batch.id)
      .first<{ n: number }>()
    if ((active?.n ?? 0) > 0) continue
    const counts = await env.DB.prepare(
      'SELECT status, COUNT(*) AS n FROM admin_dm_queue WHERE batch_id = ?1 GROUP BY status'
    )
      .bind(batch.id)
      .all<{ status: string; n: number }>()
    const count = (s: string) => counts.results?.find((r) => r.status === s)?.n ?? 0
    const summary = { sent: count('done'), skipped: count('opted_out'), failed: count('failed') }
    // Claim the summary before posting: a second drain (or a crash) must not
    // send it twice.
    const claim = await env.DB.prepare(
      'UPDATE admin_dm_batches SET summary_sent = 1 WHERE id = ?1 AND summary_sent = 0'
    )
      .bind(batch.id)
      .run()
    if ((claim.meta?.changes ?? 0) === 0) continue
    budget.left -= 2
    await writeAudit(env.DB, batch.admin_id, 'dm.send', batch.target || null, String(summary.sent))
    try {
      const dm = await openDm(env, batch.admin_id)
      await postMessage(env, { channel: dm, text: summaryText(batch, summary) })
    } catch (err) {
      console.error('send dm summary failed', String(err))
    }
  }
}

// Send as much of the queue as this invocation can afford: a small budget of
// Slack subrequests, a wall-clock cap, and one review-channel post a second.
// Safe to call from anywhere, as often as you like: rows are claimed, steps
// are saved, and a resumed row never sends a second DM.
export async function drainDmQueue(
  env: Env,
  opts: { budget?: number; maxMs?: number } = {}
): Promise<void> {
  await ensureAdminDms(env)
  const budget = { left: opts.budget ?? DM_TICK_BUDGET }
  const deadline = Date.now() + (opts.maxMs ?? DM_TICK_MS)
  let lastReviewPost = 0
  const now = () => new Date().toISOString()
  const pace = async () => {
    const wait = REVIEW_GAP_MS - (Date.now() - lastReviewPost)
    if (wait > 0) {
      if (Date.now() + wait >= deadline) throw new TickDeadline()
      await sleep(wait)
    }
    lastReviewPost = Date.now()
  }

  while (budget.left >= 4 && Date.now() < deadline) {
    const row = await env.DB.prepare(
      `SELECT * FROM admin_dm_queue
         WHERE status IN ('pending', 'dming', 'dm_sent')
           AND (claim_until = '' OR claim_until < ?1)
         ORDER BY id LIMIT 1`
    )
      .bind(now())
      .first<DmQueueRow>()
    if (!row) break
    const needsName = /\{user\.name\}/.test(row.template)
    const cost = row.status === 'pending' ? 4 + (needsName ? 1 : 0) : row.status === 'dming' ? 4 : 2
    if (cost > budget.left) break
    const claimUntil = new Date(Date.now() + CLAIM_MS).toISOString()
    const claimed = await env.DB.prepare(
      `UPDATE admin_dm_queue SET claim_until = ?2
        WHERE id = ?1 AND status = ?3 AND (claim_until = '' OR claim_until < ?4)`
    )
      .bind(row.id, claimUntil, row.status, now())
      .run()
    if ((claimed.meta?.changes ?? 0) === 0) continue
    budget.left -= cost
    try {
      await processQueueRow(env, row, pace)
    } catch (err) {
      if (err instanceof TickDeadline) {
        await env.DB.prepare("UPDATE admin_dm_queue SET claim_until = '' WHERE id = ?1")
          .bind(row.id)
          .run()
        break
      }
      console.error('dm queue row failed', row.id, String(err))
      const fresh = await env.DB.prepare('SELECT * FROM admin_dm_queue WHERE id = ?1')
        .bind(row.id)
        .first<DmQueueRow>()
      const attempts = (fresh?.attempts ?? row.attempts) + 1
      const rateLimited =
        err instanceof SlackApiError &&
        (err.retryAfter !== undefined ||
          err.slackError === 'http_429' ||
          err.slackError === 'ratelimited')
      const failed = !rateLimited && attempts >= MAX_ATTEMPTS
      // Leave the saved progress where it is: a retry resumes the same row
      // instead of starting it over.
      await env.DB.prepare(
        'UPDATE admin_dm_queue SET attempts = ?2, error = ?3, status = ?4, claim_until = ?5, updated_at = ?6 WHERE id = ?1'
      )
        .bind(
          row.id,
          attempts,
          String(err).slice(0, 300),
          failed ? 'failed' : (fresh?.status ?? 'pending'),
          '',
          now()
        )
        .run()
      if (rateLimited) break
    }
  }
  if (budget.left >= 2 && Date.now() < deadline) {
    await finishQueueBatches(env, budget)
  }
}

export async function runSendDm(env: Env, actorId: string, plan: DmPlan): Promise<void> {
  await enqueueSendDm(env, actorId, plan)
  await drainDmQueue(env)
}

// A message that went out with a mistyped placeholder: the literal
// "(user.slack}" is turned into the real mention for that person.
export function fixBrokenDmBody(body: string, recipientId: string): string {
  return body
    .replace(/\(user\.slack\}/g, `<@${recipientId}>`)
    .replace(/\{user\.slack\}/g, `<@${recipientId}>`)
}

// --- editing a sent DM in place ---
//
// chat.update rewrites the existing DM message (same ts, same bubble) so the
// recipient is not pinged again. The stored record and the review thread are
// updated to match, and the Retract button keeps pointing at the same ts.

export async function adminDmEditModal(
  env: Env,
  id: number
): Promise<Record<string, unknown>> {
  await ensureAdminDms(env)
  const row = await getDm(env.DB, id)
  const body = row && !row.retracted_at ? row.body : ''
  return modal({
    callback_id: 'admin_dm_edit',
    title: M.dmEditModalTitle,
    submit: M.dmEditSubmit,
    close: M.cancel,
    private_metadata: String(id),
    blocks: [
      input({
        block_id: 'block_dm_edit',
        label: M.sendDmMessage,
        hint: M.sendDmEditHint,
        element: richTextInput({
          action_id: 'body',
          placeholder: M.sendDmMessagePlaceholder,
          min_lines: 5,
          max_lines: 12,
          initial_value: body ? markdownToRichText(body) : undefined,
        }),
      }),
    ],
  })
}

export async function submitAdminDmEdit(
  env: Env,
  payload: any
): Promise<{ response_action: 'errors'; errors: Record<string, string> } | Record<string, never>> {
  if (!(await guardAdmin(env, payload.user.id))) return {}
  await ensureAdminDms(env)
  const id = Number(payload.view?.private_metadata)
  const row = await getDm(env.DB, id)
  if (!row || row.retracted_at) {
    return { response_action: 'errors', errors: { block_dm_edit: M.errDmEditGone } }
  }
  let body = richTextInputValue(payload.view?.state?.values?.block_dm_edit?.body).trim()
  const errors: Record<string, string> = {}
  if (!body) errors.block_dm_edit = M.errSendDmBody
  else if (body.length > BODY_MAX) errors.block_dm_edit = M.errSendDmTooLong
  else if (/(?<!\{)user\.(name|slack)\}/.test(body)) {
    errors.block_dm_edit = M.errSendDmPlaceholderTypo
  }
  if (Object.keys(errors).length > 0) return { response_action: 'errors', errors }

  if (/\{user\.(name|slack)\}/.test(body)) {
    body = renderDmBody(body, await varsFor(env, row.recipient_id))
  }
  await updateMessage(env, row.dm_channel, row.dm_ts, recipientDm(body, row.admin_id))
  await env.DB.prepare('UPDATE admin_dms SET body = ?2 WHERE id = ?1')
    .bind(id, body)
    .run()
  if (row.thread_ts) {
    await updateMessage(env, row.review_channel, row.thread_ts, {
      text: `${fmt(M.dmThreadFrom, { admin: row.admin_id })}\n${quoteForThread(body)}\n_${M.dmEditedNote}_`,
      blocks: threadBlocks(row.admin_id, body, id, M.dmEditedNote),
    }).catch((err) => console.error('dm edit thread update failed', String(err)))
  }
  await writeAudit(env.DB, payload.user.id, 'dm.edit', row.recipient_id, '')
  return {}
}

// --- export ---

// The export message: everyone in the list as mentions, then the same people
// as ids in a code block for pasting into a sheet. Both sides fit whatever
// Slack's per-section limit allows by splitting into more sections.
export function exportMessage(
  ids: string[],
  groupKey: string
): { text: string; blocks: Block[] } {
  if (ids.length === 0) return { text: M.sendDmNobody, blocks: [section(M.sendDmNobody)] }
  const header = fmt(M.sendDmExportHeader, { n: ids.length, group: groupLabel(groupKey) })
  const blocks: Block[] = [section(header)]
  for (const piece of mentionChunks(ids)) blocks.push(section(piece))
  for (const chunk of lineChunks(ids)) {
    blocks.push(section(`\`\`\`\n${chunk.join('\n')}\n\`\`\``))
  }
  return { text: `${header}\n${nameList(ids)}`, blocks }
}

// The group's people (as @ mentions) plus their ids (one per line in a code
// block) into the admin's own DM. The compose screen comes back untouched
// apart from the confirmation line.
export async function runSendDmExport(env: Env, actorId: string, payload: any): Promise<void> {
  if (!(await guardAdmin(env, actorId))) return
  const values = payload.view?.state?.values ?? {}
  const group =
    String(values.block_dm_group?.group?.selected_option?.value ?? '') || DM_GROUPS[0]?.key || ''
  const again = (values.block_dm_again?.again?.selected_options ?? []).some(
    (o: { value: string }) => o.value === 'yes'
  )
  const ids = await groupRecipients(env, group, again)
  const body = richTextInputValue(values.block_dm_body?.body)

  const dm = await openDm(env, actorId)
  await postMessage(env, { channel: dm, ...exportMessage(ids, group) })

  if (payload.view?.id) {
    await updateView(
      env,
      payload.view.id,
      composeView({
        mode: 'group',
        group,
        again,
        body,
        note: fmt(M.sendDmExported, { n: ids.length }),
      })
    ).catch((err) => console.error('export view update failed', String(err)))
  }
}

// --- retract ---

export interface AdminDmRow {
  id: number
  admin_id: string
  recipient_id: string
  body: string
  dm_channel: string
  dm_ts: string
  review_channel: string
  thread_ts: string
  retracted_at: string | null
}

async function getDm(db: D1Database, id: number): Promise<AdminDmRow | null> {
  return db.prepare('SELECT * FROM admin_dms WHERE id = ?1').bind(id).first<AdminDmRow>()
}

// Deletes the message from their DMs, then rewrites the thread record with
// the RETRACTED DM line where the button used to be.
export async function runDmRetract(
  env: Env,
  actorId: string,
  id: number,
  channel?: string
): Promise<void> {
  if (!(await guardAdmin(env, actorId))) return
  await ensureAdminDms(env)
  const row = await getDm(env.DB, id)
  if (!row) return
  const notify = (text: string) =>
    channel ? postEphemeral(env, channel, actorId, text).catch(() => {}) : Promise.resolve()
  if (row.retracted_at) return notify(M.dmRetractAlready)

  let deleted = true
  try {
    await deleteMessage(env, row.dm_channel, row.dm_ts)
  } catch {
    // Already gone, or they left the workspace: the record still gets marked.
    deleted = false
  }

  await env.DB
    .prepare('UPDATE admin_dms SET retracted_at = ?2 WHERE id = ?1 AND retracted_at IS NULL')
    .bind(id, new Date().toISOString())
    .run()

  if (row.thread_ts) {
    await updateMessage(env, row.review_channel, row.thread_ts, {
      text: `${fmt(M.dmThreadFrom, { admin: row.admin_id })}\n${quoteForThread(row.body)}`,
      blocks: retractedBlocks(row.admin_id, row.body),
    }).catch((err) => console.error('dm retract edit failed', String(err)))
  }

  await writeAudit(env.DB, actorId, 'dm.retract', row.recipient_id, deleted ? '' : 'dm already gone')
  await notify(deleted ? M.dmRetractDone : M.dmRetractFailed)
}
