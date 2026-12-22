// Bulk notes (Private Access Only): write one note, pick the people, check,
// and send. Every recipient still gets their own normal note row; the group
// only ties those notes together so one review card can approve or reject
// the whole batch in one click.

import {
  actions,
  button,
  context,
  divider,
  input,
  modal,
  plainTextInput,
  radio,
  richTextInput,
  section,
  usersMultiSelect,
  type Block,
} from './blocks'
import { reviewBody } from './ai'
import { aiBlocks, pendingCard } from './cards'
import type { Env } from './config'
import { nowIso } from './config'
import { inDemo } from './demo'
import { logDebug } from './debug'
import { refreshDigest } from './digest'
import { dropFeedNote, postFeedNote } from './feed'
import { escapeNames } from './escape'
import { M, fmt } from './messages'
import {
  approveNote,
  getNote,
  insertNote,
  listBulkGroupNotes,
  rejectNote,
  returnNoteToManual,
  setBulkGroupAi,
  type Note,
} from './notes'
import { ensurePerson, getPerson } from './people'
import { previewText, quotedSections } from './render'
import { richTextInputValue } from './richtext'
import { canReview } from './roles'
import { allSettings, isOn, parseAllowList } from './settings'
import { openDm, postEphemeral, postMessage, updateMessage, updateView } from './slack'
import { republishHome, submissionsGate } from './home'
import { userDisplayMrkdwn } from './users'

export { listBulkGroupNotes }

export const MAX_BULK_RECIPIENTS = 200

export function isAiRejectReason(reason: string | null | undefined): boolean {
  return Boolean(reason && (reason.startsWith('AI:') || reason.startsWith('Hack Club AI:')))
}
const USER_ID = /^[UW][A-Z0-9]{8,}$/

export type BulkGroupStatus =
  | 'draft'
  | 'submitting'
  | 'pending_review'
  | 'approved'
  | 'rejected'
  | 'failed'

export interface BulkGroup {
  id: number
  sender_id: string
  body: string
  anonymous: number
  recipients_json: string
  status: BulkGroupStatus
  created_at: string
  review_channel: string | null
  review_ts: string | null
  approved_by: string | null
  approved_at: string | null
  reject_reason: string | null
  reject_detail: string | null
  card_dirty: number
}

export interface BulkGroupWithCount extends BulkGroup {
  note_count: number
}

export interface BulkRecipientCheck {
  recipient: string
  ok: boolean
  reason?: string
}

export async function getBulkGroup(db: D1Database, id: number): Promise<BulkGroup | null> {
  return db.prepare('SELECT * FROM bulk_groups WHERE id = ?1').bind(id).first<BulkGroup>()
}

export async function listSenderBulkGroups(
  db: D1Database,
  senderId: string,
  limit = 5
): Promise<BulkGroupWithCount[]> {
  const rows = await db
    .prepare(
      `SELECT g.*, (SELECT COUNT(*) FROM notes n WHERE n.bulk_group = g.id) AS note_count
       FROM bulk_groups g
       WHERE g.sender_id = ?1 AND g.status NOT IN ('draft', 'submitting', 'failed')
       ORDER BY g.id DESC LIMIT ?2`
    )
    .bind(senderId, limit)
    .all<BulkGroupWithCount>()
  return rows.results ?? []
}

export async function listRecentBulkGroups(
  db: D1Database,
  limit = 20
): Promise<BulkGroupWithCount[]> {
  const rows = await db
    .prepare(
      `SELECT g.*, (SELECT COUNT(*) FROM notes n WHERE n.bulk_group = g.id) AS note_count
       FROM bulk_groups g
       WHERE g.status NOT IN ('draft', 'submitting', 'failed')
       ORDER BY g.id DESC LIMIT ?1`
    )
    .bind(limit)
    .all<BulkGroupWithCount>()
  return rows.results ?? []
}

export function isBulkAllowed(settings: Record<string, string>, userId: string): boolean {
  return parseAllowList(settings.bulk_access).includes(userId)
}

// Bulk note templates can personalise each copy with {user.name} and
// {user.slack}. Names are escaped by userDisplayMrkdwn; the slack placeholder
// becomes a real mention.
const BULK_PLACEHOLDER_TYPO_RE = /(?<!\{)user\.(name|slack)\}/

export function hasBulkPlaceholders(body: string): boolean {
  return /\{user\.(name|slack)\}/.test(body)
}

export function hasBulkPlaceholderTypo(body: string): boolean {
  return BULK_PLACEHOLDER_TYPO_RE.test(body)
}

export async function renderBulkBody(env: Env, body: string, recipientId: string): Promise<string> {
  if (!hasBulkPlaceholders(body)) return body
  const name = await userDisplayMrkdwn(env, recipientId)
  return body.replace(/\{user\.name\}/g, name).replace(/\{user\.slack\}/g, `<@${recipientId}>`)
}

function bulkStatusText(status: string): string {
  switch (status) {
    case 'draft':
      return M.bulkStatusDraft
    case 'submitting':
      return M.bulkStatusSubmitting
    case 'pending_review':
      return M.bulkStatusPending
    case 'approved':
      return M.bulkStatusApproved
    case 'rejected':
      return M.bulkStatusRejected
    default:
      return status
  }
}

// --- compose -> recipients -> check -> submit ---

export async function bulkComposeModal(
  env: Env,
  userId: string
): Promise<Record<string, unknown>> {
  const s = await allSettings(env.DB)
  const blocks: Block[] = [
    context(M.bulkComposeHint),
    input({
      block_id: 'block_bulk_body',
      label: M.bulkComposeLabel,
      element: richTextInput({
        action_id: 'body',
        placeholder: M.bodyPlaceholder,
        min_lines: 4,
        max_lines: 12,
      }),
    }),
  ]
  if (isOn(s.allow_anonymous)) {
    blocks.push(
      input({
        block_id: 'block_bulk_anon',
        label: M.anonLabel,
        hint: M.anonHint,
        optional: true,
        element: {
          type: 'checkboxes',
          action_id: 'anon',
          options: [
            {
              text: { type: 'plain_text', text: M.anonLabel, emoji: true },
              value: '1',
            },
          ],
        },
      })
    )
  }
  return modal({
    callback_id: 'bulk_compose',
    title: M.bulkComposeModalTitle,
    submit: M.bulkComposeSubmit,
    close: M.cancel,
    blocks: [...blocks, context(M.bulkPrivateNote)],
  })
}

export async function submitBulkCompose(
  env: Env,
  payload: any
): Promise<{ response_action: 'errors'; errors: Record<string, string> } | Record<string, unknown>> {
  const userId: string = payload.user.id
  const s = await allSettings(env.DB)
  if (!isBulkAllowed(s, userId)) return {}
  const values = payload.view.state.values ?? {}
  const body = richTextInputValue(values.block_bulk_body?.body).trim()
  const anonRequested = (values.block_bulk_anon?.anon?.selected_options ?? []).length > 0
  const errors: Record<string, string> = {}
  if (body.length === 0) errors.block_bulk_body = M.bulkErrEmpty
  else if (body.length > 2000) errors.block_bulk_body = M.bulkErrTooLong
  else if (hasBulkPlaceholderTypo(body)) errors.block_bulk_body = M.bulkErrPlaceholderTypo

  const { person } = await ensurePerson(env.DB, userId)
  const gate = await submissionsGate(env, person)
  if (Object.keys(errors).length === 0) {
    if (person.banned) errors.block_bulk_body = M.errSenderBanned
    else if (person.opted_out) errors.block_bulk_body = M.errSenderOptedOut
    else if (!gate.open) errors.block_bulk_body = gate.reason
  }
  if (Object.keys(errors).length > 0) return { response_action: 'errors', errors }

  const anon = anonRequested && isOn(s.allow_anonymous)
  const res = await env.DB
    .prepare(
      "INSERT INTO bulk_groups (sender_id, body, anonymous, recipients_json, status, created_at) VALUES (?1, ?2, ?3, '', 'draft', ?4)"
    )
    .bind(userId, body, anon ? 1 : 0, nowIso())
    .run()
  const groupId = res.meta.last_row_id as number
  return { response_action: 'update', view: bulkRecipientsModal(groupId, body) }
}

export function bulkRecipientsModal(groupId: number, body: string): Record<string, unknown> {
  return modal({
    callback_id: 'bulk_recipients',
    title: M.bulkRecipientsModalTitle,
    submit: M.bulkRecipientsSubmit,
    close: M.cancel,
    private_metadata: String(groupId),
    blocks: [
      context(previewText(body, 180)),
      input({
        block_id: 'block_bulk_recipients',
        label: M.bulkRecipientsLabel,
        hint: M.bulkRecipientsHint,
        element: usersMultiSelect({
          action_id: 'recipients',
          placeholder: M.bulkRecipientsLabel,
        }),
      }),
    ],
  })
}

export async function checkBulkRecipients(
  env: Env,
  senderId: string,
  rawIds: string[]
): Promise<BulkRecipientCheck[]> {
  const seen = new Set<string>()
  const checks: BulkRecipientCheck[] = []
  for (const raw of rawIds) {
    const id = String(raw ?? '').trim()
    if (!id || seen.has(id)) continue
    seen.add(id)
    let reason: string | undefined
    if (id === senderId) reason = M.bulkErrSelf
    else if (!USER_ID.test(id)) reason = M.bulkErrRecipient
    else {
      const recipient = await getPerson(env.DB, id)
      if (recipient?.opted_out) reason = M.bulkErrOptedOut
    }
    checks.push({ recipient: id, ok: !reason, reason })
  }
  return checks
}

export async function bulkCheckView(
  env: Env,
  group: BulkGroup,
  checks: BulkRecipientCheck[]
): Promise<Record<string, unknown>> {
  const ok = checks.filter((c) => c.ok)
  const bad = checks.filter((c) => !c.ok)
  const blocks: Block[] = [
    section(
      `${fmt(M.bulkCheckSummary, { n: ok.length })} ${group.anonymous ? M.bulkCheckAnon : M.bulkCheckNamed}`
    ),
    ...quotedSections(group.body),
  ]
  const first = ok[0]?.recipient
  if (hasBulkPlaceholders(group.body) && first) {
    blocks.push(
      section(
        fmt(M.bulkPreview, {
          name: await userDisplayMrkdwn(env, first),
          body: await renderBulkBody(env, group.body, first),
        })
      )
    )
  }
  const shown = checks.slice(0, 20)
  for (const c of shown) {
    blocks.push(
      section(
        c.ok
          ? fmt(M.bulkCheckRowOk, { recipient: c.recipient })
          : fmt(M.bulkCheckRowBad, { recipient: c.recipient, reason: c.reason ?? '' })
      )
    )
  }
  if (checks.length > shown.length) {
    blocks.push(context(fmt(M.bulkCheckMore, { n: checks.length - shown.length })))
  }
  if (bad.length > 0) blocks.push(context(fmt(M.bulkCheckSkippedSummary, { n: bad.length })))
  return modal({
    callback_id: 'bulk_confirm',
    title: M.bulkCheckTitle,
    submit: fmt(M.bulkCheckSend, { n: ok.length }),
    close: M.cancel,
    private_metadata: String(group.id),
    blocks,
  })
}

export async function submitBulkRecipients(
  env: Env,
  payload: any
): Promise<{ response_action: 'errors'; errors: Record<string, string> } | Record<string, unknown>> {
  const userId: string = payload.user.id
  if (!isBulkAllowed(await allSettings(env.DB), userId)) return {}
  const groupId = Number(payload.view.private_metadata)
  const group = await getBulkGroup(env.DB, groupId)
  if (!group || group.sender_id !== userId || group.status !== 'draft') return {}
  const selected: string[] =
    payload.view.state.values?.block_bulk_recipients?.recipients?.selected_users ?? []
  if (selected.length === 0) {
    return { response_action: 'errors', errors: { block_bulk_recipients: M.bulkNoRecipients } }
  }
  if (selected.length > MAX_BULK_RECIPIENTS) {
    return {
      response_action: 'errors',
      errors: {
        block_bulk_recipients: fmt(M.bulkTooMany, { max: MAX_BULK_RECIPIENTS }),
      },
    }
  }
  const checks = await checkBulkRecipients(env, userId, selected)
  if (!checks.some((c) => c.ok)) {
    return { response_action: 'errors', errors: { block_bulk_recipients: M.bulkCheckNoValid } }
  }
  await env.DB
    .prepare("UPDATE bulk_groups SET recipients_json = ?2 WHERE id = ?1 AND sender_id = ?3 AND status = 'draft'")
    .bind(groupId, JSON.stringify(selected), userId)
    .run()
  return { response_action: 'update', view: await bulkCheckView(env, group, checks) }
}

export async function submitBulkConfirm(
  env: Env,
  payload: any,
  ctx: ExecutionContext
): Promise<Record<string, never>> {
  const userId: string = payload.user.id
  if (!isBulkAllowed(await allSettings(env.DB), userId)) return {}
  const groupId = Number(payload.view.private_metadata)
  const claim = await env.DB
    .prepare(
      "UPDATE bulk_groups SET status = 'submitting' WHERE id = ?1 AND sender_id = ?2 AND status = 'draft'"
    )
    .bind(groupId, userId)
    .run()
  if ((claim.meta?.changes ?? 0) === 0) return {}
  ctx.waitUntil(
    runBulkSubmit(env, groupId).catch(async (err) => {
      console.error('bulk submit failed', String(err))
      await env.DB
        .prepare("UPDATE bulk_groups SET status = 'failed' WHERE id = ?1 AND status = 'submitting'")
        .bind(groupId)
        .run()
        .catch(() => {})
    })
  )
  return {}
}

async function notifyBulkSender(
  env: Env,
  senderId: string,
  text: string,
  blocks?: Block[]
): Promise<void> {
  try {
    const person = await getPerson(env.DB, senderId)
    if (person?.opted_out) return
    const dm = await openDm(env, senderId)
    await postMessage(env, blocks ? { channel: dm, text, blocks } : { channel: dm, text })
  } catch (err) {
    console.error('bulk sender dm failed', String(err))
  }
}

export async function runBulkSubmit(env: Env, groupId: number): Promise<void> {
  const group = await getBulkGroup(env.DB, groupId)
  if (!group || group.status !== 'submitting') return
  let raw: string[] = []
  try {
    const parsed = JSON.parse(group.recipients_json || '[]')
    if (Array.isArray(parsed)) raw = parsed.map((x) => String(x))
  } catch {
    raw = []
  }
  const checks = await checkBulkRecipients(env, group.sender_id, raw)
  const recipients = checks.filter((c) => c.ok).map((c) => c.recipient)

  const { person } = await ensurePerson(env.DB, group.sender_id)
  const gate = await submissionsGate(env, person)
  const refusal = person.banned
    ? M.errSenderBanned
    : person.opted_out
      ? M.errSenderOptedOut
      : gate.open
        ? null
        : gate.reason
  if (refusal || recipients.length === 0) {
    await env.DB.prepare("UPDATE bulk_groups SET status = 'failed' WHERE id = ?1").bind(groupId).run()
    if (refusal) await notifyBulkSender(env, group.sender_id, refusal)
    await republishHome(env, group.sender_id)
    return
  }

  const demo = await inDemo(env, person)
  const allowAnon = isOn((await allSettings(env.DB)).allow_anonymous)
  const anon = group.anonymous === 1 && allowAnon
  const noteIds: number[] = []
  for (const recipient of recipients) {
    try {
      const id = await insertNote(env.DB, {
        sender_id: group.sender_id,
        recipient_id: recipient,
        body: await renderBulkBody(env, group.body, recipient),
        anonymous: anon,
        demo,
        bulk: true,
        bulkGroup: group.id,
      })
      noteIds.push(id)
    } catch (err) {
      console.error('bulk row insert failed', String(err))
    }
  }
  if (noteIds.length === 0) {
    await env.DB.prepare("UPDATE bulk_groups SET status = 'failed' WHERE id = ?1").bind(groupId).run()
    await republishHome(env, group.sender_id)
    return
  }

  // Demo bulk notes are approved immediately, like single demo notes.
  if (demo) {
    for (const id of noteIds) await approveNote(env.DB, id, 'demo')
    await env.DB
      .prepare(
        "UPDATE bulk_groups SET status = 'approved', approved_by = 'demo', approved_at = ?2 WHERE id = ?1"
      )
      .bind(groupId, nowIso())
      .run()
    await notifyBulkSender(env, group.sender_id, fmt(M.bulkCardApprovedDm, { n: noteIds.length }))
    await republishHome(env, group.sender_id)
    return
  }

  let status: BulkGroupStatus = 'pending_review'
  let approvedBy: string | null = null
  let approvedAt: string | null = null
  let rejectReason: string | null = null
  const aiSample = recipients[0] ? await renderBulkBody(env, group.body, recipients[0]) : group.body
  const verdict = person.ai_opt_in === 1 ? await reviewBody(env, aiSample) : null
  if (verdict) {
    await setBulkGroupAi(env.DB, groupId, {
      score: verdict.score,
      note: verdict.note,
      decision: verdict.decision,
      model: verdict.model,
    })
    if (verdict.decision === 'approved') {
      status = 'approved'
      approvedBy = 'ai'
      approvedAt = nowIso()
      for (const id of noteIds) {
        if (!(await approveNote(env.DB, id, 'ai'))) continue
        const fresh = await getNote(env.DB, id)
        if (fresh) await postFeedNote(env, fresh).catch((err) => console.error('bulk feed failed', String(err)))
      }
    } else if (verdict.decision === 'rejected') {
      status = 'rejected'
      rejectReason = `Hack Club AI: ${verdict.note}`
      for (const id of noteIds) {
        await rejectNote(env.DB, id, {
          by: 'ai',
          reason: rejectReason,
          detail: null,
          pendingOnly: true,
        })
      }
    }
  }
  await env.DB
    .prepare(
      'UPDATE bulk_groups SET status = ?2, approved_by = ?3, approved_at = ?4, reject_reason = ?5 WHERE id = ?1'
    )
    .bind(groupId, status, approvedBy, approvedAt, rejectReason)
    .run()

  const fresh = await getBulkGroup(env.DB, groupId)
  if (fresh) await postBulkGroupCard(env, fresh).catch((err) => console.error('bulk card failed', String(err)))
  if (status === 'approved') {
    await notifyBulkSender(env, group.sender_id, fmt(M.bulkCardApprovedDm, { n: noteIds.length }))
  } else if (status === 'rejected') {
    const text = fmt(M.bulkCardRejectedDm, { n: noteIds.length, reason: rejectReason ?? '' })
    const blocks = isAiRejectReason(rejectReason)
      ? [
          section(text),
          actions(
            button({
              action_id: `bulk_sender_request_review:${groupId}`,
              text: M.aiReturnButton,
              style: 'primary',
              value: String(groupId),
            })
          ),
        ]
      : undefined
    await notifyBulkSender(env, group.sender_id, text, blocks)
  } else {
    await notifyBulkSender(env, group.sender_id, fmt(M.bulkSent, { n: noteIds.length }))
  }
  await refreshDigest(env)
  await republishHome(env, group.sender_id)
}

// --- the single group review card ---

export async function buildBulkGroupCard(
  env: Env,
  group: BulkGroup,
  notes: Note[]
): Promise<{ text: string; blocks: Block[] }> {
  const n = notes.length
  const sender = `<@${group.sender_id}>`
  const headerTpl = group.anonymous === 1 ? M.bulkCardHeaderAnon : M.bulkCardHeader
  const text = fmt(headerTpl, { sender: group.sender_id, n })
  const blocks: Block[] = [section(fmt(headerTpl, { sender, n })), ...quotedSections(group.body)]
  if (notes[0] && hasBulkPlaceholders(group.body)) {
    blocks.push(
      section(
        fmt(M.bulkPreview, {
          name: await userDisplayMrkdwn(env, notes[0].recipient_id),
          body: notes[0].body,
        })
      )
    )
  }
  const mentions = notes
    .slice(0, 15)
    .map((x) => `<@${x.recipient_id}>`)
    .join(', ')
  let rec = fmt(M.bulkCardRecipients, { recipients: mentions })
  if (n > 15) rec += ` ${fmt(M.bulkCardMore, { n: n - 15 })}`
  blocks.push(context(rec))

  const aiNote = notes.find((x) => x.ai_score != null && x.ai_decision != null)
  if (aiNote && group.status === 'pending_review') {
    blocks.push(...aiBlocks(aiNote))
  }
  if (group.status === 'pending_review') {
    blocks.push(context(M.bulkCardPending))
    blocks.push(
      actions(
        button({
          action_id: `bulk_review_approve:${group.id}`,
          text: fmt(M.bulkApproveAll, { n }),
          style: 'primary',
          value: String(group.id),
        }),
        button({
          action_id: `bulk_review_reject:${group.id}`,
          text: fmt(M.bulkRejectAll, { n }),
          style: 'danger',
          value: String(group.id),
        })
      )
    )
  } else if (group.status === 'approved') {
    if (group.approved_by === 'ai' && aiNote?.ai_score != null) {
      blocks.push(section(fmt(M.bulkCardApprovedAi, { n, score: aiNote.ai_score })))
      blocks.push(context(M.bulkAiExplain))
    } else {
      const reviewer =
        group.approved_by === 'demo'
          ? 'demo mode'
          : group.approved_by
            ? `<@${group.approved_by}>`
            : 'someone'
      blocks.push(section(fmt(M.bulkCardApproved, { n, reviewer })))
    }
  } else if (group.status === 'rejected') {
    const ai = isAiRejectReason(group.reject_reason)
    if (ai && aiNote?.ai_score != null) {
      blocks.push(
        section(
          fmt(M.bulkCardRejectedAi, {
            n,
            score: aiNote.ai_score,
            reason: escapeNames(group.reject_reason ?? ''),
          })
        )
      )
      blocks.push(context(M.bulkAiExplain))
    } else {
      blocks.push(
        section(fmt(M.bulkCardRejected, { n, reason: escapeNames(group.reject_reason ?? '') }))
      )
    }
  }
  return { text, blocks }
}

export async function postBulkGroupCard(env: Env, group: BulkGroup): Promise<void> {
  const notes = await listBulkGroupNotes(env.DB, group.id)
  const { text, blocks } = await buildBulkGroupCard(env, group, notes)
  const ts = await postMessage(env, { channel: env.REVIEW_CHANNEL_ID, text, blocks })
  await env.DB
    .prepare(
      'UPDATE bulk_groups SET review_channel = ?2, review_ts = ?3, card_dirty = 0 WHERE id = ?1'
    )
    .bind(group.id, env.REVIEW_CHANNEL_ID, ts)
    .run()
  await refreshDigest(env)
}

export async function editBulkGroupCard(env: Env, group: BulkGroup): Promise<void> {
  if (!group.review_ts || group.review_ts.startsWith('posting:')) return
  const notes = await listBulkGroupNotes(env.DB, group.id)
  const { text, blocks } = await buildBulkGroupCard(env, group, notes)
  try {
    await updateMessage(env, group.review_channel ?? env.REVIEW_CHANNEL_ID, group.review_ts, {
      text,
      blocks,
    })
    await env.DB.prepare('UPDATE bulk_groups SET card_dirty = 0 WHERE id = ?1').bind(group.id).run()
  } catch (err) {
    await env.DB.prepare('UPDATE bulk_groups SET card_dirty = 1 WHERE id = ?1').bind(group.id).run()
    throw err
  }
}

// Cron repair: post a group card whose post failed, and rebuild stale ones.
export async function repairBulkGroupCards(env: Env): Promise<void> {
  const cutoff = new Date(Date.now() - 2 * 60_000).toISOString()
  const rows = await env.DB
    .prepare(
      `SELECT * FROM bulk_groups
       WHERE (status = 'pending_review' AND (review_ts IS NULL OR review_ts LIKE 'posting:%') AND created_at <= ?1)
          OR (card_dirty = 1 AND status IN ('pending_review', 'approved', 'rejected'))
       ORDER BY id ASC LIMIT 4`
    )
    .bind(cutoff)
    .all<BulkGroup>()
  for (const group of rows.results ?? []) {
    if (group.status === 'pending_review' && (!group.review_ts || group.review_ts.startsWith('posting:'))) {
      const claim = await env.DB
        .prepare(
          "UPDATE bulk_groups SET review_ts = ?2 WHERE id = ?1 AND (review_ts IS NULL OR review_ts LIKE 'posting:%')"
        )
        .bind(group.id, `posting:${nowIso()}`)
        .run()
      if ((claim.meta?.changes ?? 0) === 0) continue
      try {
        await postBulkGroupCard(env, group)
      } catch (err) {
        console.error('bulk card repair failed', String(err))
        await env.DB
          .prepare("UPDATE bulk_groups SET review_ts = NULL WHERE id = ?1 AND review_ts LIKE 'posting:%'")
          .bind(group.id)
          .run()
          .catch(() => {})
      }
    } else if (group.card_dirty === 1) {
      await editBulkGroupCard(env, group).catch((err) =>
        console.error('bulk dirty card repair failed', String(err))
      )
    }
  }
  const dayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString()
  await env.DB
    .prepare("DELETE FROM bulk_groups WHERE status IN ('draft', 'failed', 'submitting') AND created_at <= ?1")
    .bind(dayAgo)
    .run()
    .catch(() => {})
}

// --- one-click review actions ---

async function guardReviewer(env: Env, actorId: string): Promise<boolean> {
  const { person } = await ensurePerson(env.DB, actorId)
  return canReview(env, person)
}

export async function runBulkApprove(env: Env, actorId: string, groupId: number): Promise<void> {
  if (!(await guardReviewer(env, actorId))) return
  const group = await getBulkGroup(env.DB, groupId)
  if (!group || group.status !== 'pending_review') return
  if (group.sender_id === actorId) {
    await postEphemeral(env, env.REVIEW_CHANNEL_ID, actorId, M.errSelfBulkReview).catch(() => {})
    return
  }
  const claim = await env.DB
    .prepare(
      "UPDATE bulk_groups SET status = 'approved', approved_by = ?2, approved_at = ?3 WHERE id = ?1 AND status = 'pending_review'"
    )
    .bind(groupId, actorId, nowIso())
    .run()
  if ((claim.meta?.changes ?? 0) === 0) return
  const notes = await listBulkGroupNotes(env.DB, groupId)
  let approved = 0
  for (const note of notes) {
    if (note.status !== 'pending') continue
    if (!(await approveNote(env.DB, note.id, actorId))) continue
    approved++
    const fresh = await getNote(env.DB, note.id)
    if (fresh) await postFeedNote(env, fresh).catch((err) => console.error('bulk feed failed', String(err)))
  }
  const fresh = await getBulkGroup(env.DB, groupId)
  if (fresh) await editBulkGroupCard(env, fresh).catch((err) => console.error('bulk edit failed', String(err)))
  await refreshDigest(env)
  await notifyBulkSender(env, group.sender_id, fmt(M.bulkCardApprovedDm, { n: approved }))
  await republishHome(env, group.sender_id)
}

export function bulkRejectModal(groupId: number): Record<string, unknown> {
  return modal({
    callback_id: 'bulk_reject_reason',
    title: M.bulkRejectModalTitle,
    submit: M.rejectSubmit,
    close: M.cancel,
    private_metadata: String(groupId),
    blocks: [
      input({
        block_id: 'block_reject_reason',
        label: M.rejectReasonLabel,
        element: radio({
          action_id: 'reason',
          options: [
            { text: M.rejectOptUnkind, value: M.rejectReasonUnkind },
            { text: M.rejectOptSpam, value: M.rejectReasonSpam },
            { text: M.rejectOptOther, value: M.rejectReasonOther },
          ],
        }),
      }),
      input({
        block_id: 'block_reject_other',
        label: M.rejectOtherLabel,
        optional: true,
        element: plainTextInput({ action_id: 'other', multiline: true }),
      }),
    ],
  })
}

export async function submitBulkReject(
  env: Env,
  payload: any,
  ctx: ExecutionContext
): Promise<{ response_action: 'errors'; errors: Record<string, string> } | Record<string, never>> {
  const groupId = Number(payload.view.private_metadata)
  const values = payload.view.state.values ?? {}
  const reason: string = values.block_reject_reason?.reason?.selected_option?.value ?? ''
  const detail: string = (values.block_reject_other?.other?.value ?? '').trim()
  const errors: Record<string, string> = {}
  if (!reason) errors.block_reject_reason = M.errRejectReason
  if (reason === M.rejectReasonOther && !detail) errors.block_reject_other = M.errRejectDetail
  if (Object.keys(errors).length > 0) return { response_action: 'errors', errors }
  const actorId: string = payload.user.id
  ctx.waitUntil(
    runBulkRejectDirect(env, actorId, groupId, reason, detail).catch((err) =>
      console.error('bulk reject failed', String(err))
    )
  )
  return {}
}

export async function runBulkRejectDirect(
  env: Env,
  actorId: string,
  groupId: number,
  reason: string,
  detail = ''
): Promise<void> {
  if (!(await guardReviewer(env, actorId))) return
  const group = await getBulkGroup(env.DB, groupId)
  if (!group || group.status !== 'pending_review') return
  if (group.sender_id === actorId) {
    await postEphemeral(env, env.REVIEW_CHANNEL_ID, actorId, M.errSelfBulkReview).catch(() => {})
    return
  }
  const claim = await env.DB
    .prepare(
      "UPDATE bulk_groups SET status = 'rejected', reject_reason = ?2, reject_detail = ?3, approved_by = ?4, approved_at = ?5 WHERE id = ?1 AND status = 'pending_review'"
    )
    .bind(groupId, reason, reason === M.rejectReasonOther ? detail : null, actorId, nowIso())
    .run()
  if ((claim.meta?.changes ?? 0) === 0) return
  const notes = await listBulkGroupNotes(env.DB, groupId)
  let rejected = 0
  for (const note of notes) {
    if (note.status !== 'pending') continue
    if (
      await rejectNote(env.DB, note.id, {
        by: actorId,
        reason,
        detail: reason === M.rejectReasonOther ? detail : null,
        pendingOnly: true,
      })
    ) {
      rejected++
    }
  }
  const fresh = await getBulkGroup(env.DB, groupId)
  if (fresh) await editBulkGroupCard(env, fresh).catch((err) => console.error('bulk edit failed', String(err)))
  await refreshDigest(env)
  const reasonText = reason === M.rejectReasonOther && detail ? `${reason}: ${detail}` : reason
  await notifyBulkSender(
    env,
    group.sender_id,
    fmt(M.bulkCardRejectedDm, { n: rejected, reason: reasonText })
  )
  await republishHome(env, group.sender_id)
}

// Put an AI auto-decided bulk group back into the human queue.
export async function runBulkAiToManual(
  env: Env,
  actorId: string,
  groupId: number
): Promise<void> {
  if (!(await guardReviewer(env, actorId))) return
  const group = await getBulkGroup(env.DB, groupId)
  if (!group || (group.status !== 'approved' && group.status !== 'rejected')) return
  if (group.sender_id === actorId) {
    await postEphemeral(env, env.REVIEW_CHANNEL_ID, actorId, M.errSelfBulkReview).catch(() => {})
    return
  }
  const notes = await listBulkGroupNotes(env.DB, groupId)
  const aiNote = notes.find((n) => n.ai_decision === 'approved' || n.ai_decision === 'rejected')
  if (!aiNote) return
  let moved = 0
  for (const note of notes) {
    if (note.status === 'approved') await dropFeedNote(env, note)
    if (await returnNoteToManual(env.DB, note.id)) moved++
  }
  if (moved === 0) return
  await env.DB
    .prepare(
      "UPDATE bulk_groups SET status = 'pending_review', approved_by = NULL, approved_at = NULL, reject_reason = NULL, reject_detail = NULL WHERE id = ?1"
    )
    .bind(groupId)
    .run()
  const fresh = await getBulkGroup(env.DB, groupId)
  if (fresh) await editBulkGroupCard(env, fresh).catch((err) => console.error('bulk edit failed', String(err)))
  await refreshDigest(env)
  await logDebug(env.DB, 'bulk ai returned', `group ${groupId} by ${actorId}`).catch(() => {})
  await republishHome(env, group.sender_id)
}

// The sender can ask for a human look when Hack Club AI auto-rejected a bulk
// group. Moves every rejected note back to pending and reopens the group card.
export async function runBulkSenderRequestReview(
  env: Env,
  actorId: string,
  groupId: number
): Promise<void> {
  const group = await getBulkGroup(env.DB, groupId)
  if (!group || group.sender_id !== actorId) return
  if (group.status !== 'rejected') return
  if (!isAiRejectReason(group.reject_reason)) return
  const notes = await listBulkGroupNotes(env.DB, groupId)
  let moved = 0
  for (const note of notes) {
    if (note.status !== 'rejected') continue
    if (await returnNoteToManual(env.DB, note.id)) moved++
  }
  if (moved === 0) return
  await env.DB
    .prepare(
      "UPDATE bulk_groups SET status = 'pending_review', approved_by = NULL, approved_at = NULL, reject_reason = NULL, reject_detail = NULL WHERE id = ?1"
    )
    .bind(groupId)
    .run()
  const fresh = await getBulkGroup(env.DB, groupId)
  if (fresh) await editBulkGroupCard(env, fresh).catch((err) => console.error('bulk edit failed', String(err)))
  await refreshDigest(env)
  await notifyBulkSender(env, actorId, M.bulkSenderReviewRequested)
  await republishHome(env, group.sender_id)
}

// Called from the web admin: return a single AI-decided note to manual review.
export async function runAiToManual(env: Env, actorId: string, noteId: number): Promise<void> {
  if (!(await guardReviewer(env, actorId))) return
  const note = await getNote(env.DB, noteId)
  if (!note) return
  if (note.bulk_group) {
    // A grouped note shares one AI decision with the group; keep the group
    // together and send the whole group back.
    await runBulkAiToManual(env, actorId, note.bulk_group)
    return
  }
  if (note.ai_decision !== 'approved' && note.ai_decision !== 'rejected') return
  if (note.status !== 'approved' && note.status !== 'rejected') return
  if (note.status === 'approved') await dropFeedNote(env, note)
  if (!(await returnNoteToManual(env.DB, note.id))) return
  const fresh = await getNote(env.DB, note.id)
  if (!fresh) return
  const { editCard } = await import('./flow-review')
  const { cardInfoFor } = await import('./flow-send')
  await editCard(env, fresh, pendingCard(fresh, await cardInfoFor(env, fresh))).catch((err) =>
    console.error('ai return card failed', String(err))
  )
  try {
    const senderPerson = await getPerson(env.DB, fresh.sender_id)
    if (!senderPerson?.opted_out) {
      const dm = await openDm(env, fresh.sender_id)
      const recipientName = await userDisplayMrkdwn(env, fresh.recipient_id)
      await postMessage(env, {
        channel: dm,
        text: fmt(M.aiReturnedSender, { recipient: recipientName }),
      })
    }
  } catch (err) {
    console.error('ai return sender dm failed', String(err))
  }
  await refreshDigest(env)
  await republishHome(env, fresh.sender_id)
}

// Called from a card button: return a single AI-decided note to manual review.
export async function runAiToManualAction(env: Env, actorId: string, noteId: number): Promise<void> {
  await runAiToManual(env, actorId, noteId)
}

// Kept for the website/admin views: render the status label of a group.
export function bulkGroupStatusLabel(group: BulkGroup): string {
  return bulkStatusText(group.status)
}
