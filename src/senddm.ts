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
// chat.postMessage is rate limited; a group send fans out two messages per
// person, so a few at a time (with a 429 wait) beats one big burst.
const SEND_CONCURRENCY = 3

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
  }
}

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

// "From @admin:" plus the message called out underneath, and the button that
// takes it back.
export function threadBlocks(adminId: string, body: string, id: number): Block[] {
  return [
    section(`${fmt(M.dmThreadFrom, { admin: adminId })}\n${quoteForThread(body)}`),
    actions(
      button({
        action_id: 'admin_dm_retract',
        text: M.btnRetract,
        style: 'danger',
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
    runSendDm(env, actorId, plan).catch((err) => console.error('send dm failed', String(err)))
  )
  return {}
}

// --- sending ---

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

// chat.postMessage answers 429 with a retry-after; waiting it out is cheaper
// than losing a message out of the middle of a group send.
async function sendChat(env: Env, msg: Parameters<typeof postMessage>[1]): Promise<string> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await postMessage(env, msg)
    } catch (err) {
      const wait = err instanceof SlackApiError ? err.retryAfter : undefined
      if (!wait || attempt >= 2) throw err
      await sleep(Math.min(wait, 30) * 1000)
    }
  }
}

async function mapLimit<T, R>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<R>
): Promise<R[]> {
  const out: R[] = new Array(items.length)
  let next = 0
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    for (;;) {
      const index = next++
      if (index >= items.length) return
      out[index] = await fn(items[index] as T)
    }
  })
  await Promise.all(workers)
  return out
}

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

export type SendOutcome = 'sent' | 'opted_out'

// One person: their DM first (so a review-channel failure never costs them
// the message), then the record, then the thread that carries the button.
// An opted-out person gets nothing at all: no DM, no record, no thread.
async function sendOne(
  env: Env,
  adminId: string,
  plan: DmPlan,
  userId: string
): Promise<SendOutcome> {
  if (await hasOptedOut(env, userId)) return 'opted_out'
  const text = renderDmBody(plan.body, await varsFor(env, userId))
  const dmChannel = await openDm(env, userId)
  const dmTs = await sendChat(env, { channel: dmChannel, ...recipientDm(text, adminId) })

  const line =
    plan.mode === 'direct'
      ? fmt(M.dmReviewLineDirect, { admin: adminId, user: userId })
      : fmt(M.dmReviewLineGroup, { admin: adminId, user: userId })
  const reviewTs = await sendChat(env, { channel: env.REVIEW_CHANNEL_ID, text: line })

  const id = await insertDm(env, {
    adminId,
    recipientId: userId,
    mode: plan.mode,
    groupKey: plan.mode === 'group' ? plan.group ?? '' : '',
    body: text,
    dmChannel,
    dmTs,
    reviewTs,
  })

  const threadTs = await sendChat(env, {
    channel: env.REVIEW_CHANNEL_ID,
    thread_ts: reviewTs,
    text: fmt(M.dmThreadFrom, { admin: adminId }),
    blocks: threadBlocks(adminId, text, id),
  })
  await env.DB.prepare('UPDATE admin_dms SET thread_ts = ?2 WHERE id = ?1')
    .bind(id, threadTs)
    .run()
  return 'sent'
}

export async function runSendDm(env: Env, actorId: string, plan: DmPlan): Promise<void> {
  await ensureAdminDms(env)
  const ids = await planRecipients(env, plan)
  if (ids.length === 0) {
    const dm = await openDm(env, actorId)
    await postMessage(env, { channel: dm, text: M.sendDmNobody })
    return
  }

  const results = await mapLimit(ids, SEND_CONCURRENCY, (id) =>
    sendOne(env, actorId, plan, id).catch((err): SendOutcome | 'failed' => {
      console.error('send dm to one person failed', String(err))
      return 'failed'
    })
  )
  const sent = results.filter((r) => r === 'sent').length
  const skipped = results.filter((r) => r === 'opted_out').length
  const failed = results.filter((r) => r === 'failed').length

  await writeAudit(
    env.DB,
    actorId,
    'dm.send',
    plan.mode === 'direct' ? (plan.target ?? '') : (plan.group ?? ''),
    String(sent)
  )

  let text: string
  if (sent === 0 && failed === 0 && skipped > 0) {
    text = fmt(M.sendDmOptedOut, { n: skipped })
  } else {
    const base =
      failed > 0
        ? fmt(M.sendDmDonePartial, { n: sent, failed })
        : plan.mode === 'direct'
          ? fmt(M.sendDmDoneDirect, { name: `<@${ids[0]}>` })
          : fmt(M.sendDmDoneGroup, { n: sent })
    text =
      skipped > 0 ? `${base}\n${fmt(M.sendDmDoneOptedOut, { n: skipped })}` : base
  }
  const dm = await openDm(env, actorId)
  await postMessage(env, { channel: dm, text }).catch((err) =>
    console.error('send dm summary failed', String(err))
  )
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
