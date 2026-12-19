// Bulk settings (BETA): a spreadsheet in, notes out. The template is CSV
// (Excel opens it), and the upload parses CSV or tab-separated rows copied
// straight out of Excel/Sheets. Nothing is sent until the sender has seen the
// preview and pressed send.

import { actions, button, context, divider, input, modal, plainTextInput, section, type Block } from './blocks'
import type { Env } from './config'
import { refreshDigest } from './digest'
import { postCardToReview } from './flow-send'
import { approveNote, getNote, insertNote } from './notes'
import { M, fmt } from './messages'
import { ensurePerson, getPerson } from './people'
import { isOn, parseAllowList, allSettings } from './settings'
import { openDm, postMessage, updateView } from './slack'
import { inDemo } from './demo'
import { submissionsGate } from './home'

export const MAX_BULK_ROWS = 200
const USER_ID = /^[UW][A-Z0-9]{8,}$/

export const BULK_TEMPLATE_CSV = `# Bulk notes template - one row per note.
# Column 1: recipient Slack ID (e.g. U01234567). Right-click their name -> Copy member ID, or open their profile to see it.
# Column 2: the message. Put it in quotes if it contains a comma or a newline.
# Column 3: anonymous? yes or no.
# Column 4 onwards: anything you like (names, notes for yourself) - the bot ignores them.
# Lines starting with # are ignored, so you can leave this header in place.
slack_id,message,anonymous,name
U01234567,"merry christmas! hope you have a lovely day",no,Jacob
U89ABCDEF,"secret santa was here",yes,Jamie
`

export interface BulkRow {
  line: number
  recipient: string
  body: string
  anonRaw: string
}

export interface BulkCheck extends BulkRow {
  anonymous: boolean
  ok: boolean
  reason?: string
}

// One CSV/TSV parser: quoted cells, embedded commas/newlines/tabs, CRLF.
export function parseDelimited(text: string, delim: string): string[][] {
  const rows: string[][] = []
  let row: string[] = []
  let cell = ''
  let quoted = false
  let i = 0
  const pushCell = () => {
    row.push(cell)
    cell = ''
  }
  const pushRow = () => {
    pushCell()
    rows.push(row)
    row = []
  }
  while (i < text.length) {
    const ch = text[i] as string
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cell += '"'
          i += 2
          continue
        }
        quoted = false
        i += 1
        continue
      }
      cell += ch
      i += 1
      continue
    }
    if (ch === '"' && cell === '') {
      quoted = true
      i += 1
      continue
    }
    if (ch === delim) {
      pushCell()
      i += 1
      continue
    }
    if (ch === '\r') {
      i += 1
      continue
    }
    if (ch === '\n') {
      pushRow()
      i += 1
      continue
    }
    cell += ch
    i += 1
  }
  if (cell !== '' || row.length > 0) pushRow()
  return rows
}

function looksLikeHeader(cells: string[]): boolean {
  return /slack[_\s-]?id/i.test(cells[0] ?? '')
}

export function parseBulkSheet(text: string): BulkRow[] {
  const trimmed = text.replace(/^\uFEFF/, '')
  // Tab-separated when the first data-looking line uses tabs (Excel copy).
  const sample = trimmed
    .split('\n')
    .find((l) => l.trim() !== '' && !l.trim().startsWith('#')) ?? ''
  const delim = sample.includes('\t') ? '\t' : ','
  const rows = parseDelimited(trimmed, delim)
  const out: BulkRow[] = []
  let line = 0
  let skippedHeader = false
  for (const cells of rows) {
    line += 1
    const first = (cells[0] ?? '').trim()
    if (first === '' && (cells[1] ?? '').trim() === '') continue
    if (first.startsWith('#')) continue
    if (!skippedHeader && looksLikeHeader(cells)) {
      skippedHeader = true
      continue
    }
    out.push({
      line,
      recipient: first,
      body: (cells[1] ?? '').trim(),
      anonRaw: (cells[2] ?? '').trim().toLowerCase(),
    })
  }
  return out
}

function parseAnon(raw: string): { ok: boolean; value: boolean } {
  if (raw === '' || raw === 'no' || raw === 'n' || raw === 'false' || raw === '0') {
    return { ok: true, value: false }
  }
  if (raw === 'yes' || raw === 'y' || raw === 'true' || raw === '1') {
    return { ok: true, value: true }
  }
  return { ok: false, value: false }
}

export async function validateBulkRows(
  env: Env,
  senderId: string,
  rows: BulkRow[]
): Promise<BulkCheck[]> {
  const checks: BulkCheck[] = []
  for (const row of rows) {
    const anon = parseAnon(row.anonRaw)
    let reason: string | undefined
    if (!USER_ID.test(row.recipient)) reason = M.bulkErrRecipient
    else if (row.recipient === senderId) reason = M.bulkErrSelf
    else if (row.body.length === 0) reason = M.bulkErrEmpty
    else if (row.body.length > 2000) reason = M.bulkErrTooLong
    else if (!anon.ok) reason = M.bulkErrAnon
    if (!reason) {
      const recipient = await getPerson(env.DB, row.recipient)
      if (recipient?.opted_out) reason = M.bulkErrOptedOut
    }
    checks.push({
      ...row,
      anonymous: anon.value,
      ok: !reason,
      reason,
    })
  }
  return checks
}

export async function createBulkBatch(
  env: Env,
  userId: string,
  checks: BulkCheck[]
): Promise<number> {
  const res = await env.DB
    .prepare('INSERT INTO bulk_batches (user_id, created_at, rows_json) VALUES (?1, ?2, ?3)')
    .bind(userId, new Date().toISOString(), JSON.stringify(checks))
    .run()
  return res.meta.last_row_id as number
}

export async function getBulkBatch(
  env: Env,
  id: number
): Promise<{ id: number; user_id: string; rows: BulkCheck[] } | null> {
  const row = await env.DB
    .prepare('SELECT id, user_id, rows_json FROM bulk_batches WHERE id = ?1')
    .bind(id)
    .first<{ id: number; user_id: string; rows_json: string }>()
  if (!row) return null
  try {
    return { id: row.id, user_id: row.user_id, rows: JSON.parse(row.rows_json) as BulkCheck[] }
  } catch {
    return null
  }
}

function previewRow(check: BulkCheck): Block {
  if (!check.ok) {
    return section(fmt(M.bulkRowBad, { line: check.line, reason: check.reason ?? '' }))
  }
  const snippet = check.body.length > 80 ? `${check.body.slice(0, 79)}…` : check.body
  const anon = check.anonymous ? ` ${M.bulkRowAnon}` : ''
  return section(`${fmt(M.bulkRowOk, { recipient: check.recipient })}${anon} — ${snippet}`)
}

export function bulkPreviewView(batchId: number, checks: BulkCheck[]): Record<string, unknown> {
  const ok = checks.filter((c) => c.ok)
  const shown = checks.slice(0, 20)
  const blocks: Block[] = [
    section(fmt(M.bulkPreviewSummary, { ok: ok.length, bad: checks.length - ok.length })),
    divider(),
    ...shown.map(previewRow),
  ]
  if (checks.length > shown.length) {
    blocks.push(context(fmt(M.bulkMoreRows, { n: checks.length - shown.length })))
  }
  const buttons: Block[] = []
  if (ok.length > 0) {
    buttons.push(
      button({
        action_id: `bulk_send:${batchId}`,
        text: fmt(M.bulkSendButton, { n: ok.length }),
        style: 'primary',
        value: String(batchId),
      })
    )
  } else {
    blocks.push(section(M.bulkNoValid))
  }
  buttons.push(button({ action_id: 'bulk_cancel', text: M.bulkCancel, value: String(batchId) }))
  blocks.push(actions(...buttons))
  return {
    type: 'modal',
    callback_id: 'bulk_preview',
    title: { type: 'plain_text', text: M.bulkPreviewTitle, emoji: true },
    close: { type: 'plain_text', text: M.close, emoji: true },
    blocks,
  }
}

export function bulkDoneView(sent: number, skipped: number): Record<string, unknown> {
  const text =
    skipped > 0
      ? `${fmt(M.bulkSent, { n: sent })}\n${fmt(M.bulkSkipped, { n: skipped })}`
      : fmt(M.bulkSent, { n: sent })
  return {
    type: 'modal',
    callback_id: 'bulk_done',
    title: { type: 'plain_text', text: M.bulkPreviewTitle, emoji: true },
    close: { type: 'plain_text', text: M.close, emoji: true },
    blocks: [section(text)],
  }
}

// Queues every valid row as a normal pending note with a review card, exactly
// as if the form had been submitted once per row. Notes created this way are
// flagged bulk, which stops the uploader from reviewing their own batch.
export async function runBulkSend(
  env: Env,
  actorId: string,
  batchId: number,
  viewId?: string
): Promise<void> {
  const batch = await getBulkBatch(env, batchId)
  if (!batch || batch.user_id !== actorId) return
  // Claim the batch before inserting anything: a double click runs this
  // twice, and only the run that deletes the row may queue its notes.
  const claim = await env.DB
    .prepare('DELETE FROM bulk_batches WHERE id = ?1 AND user_id = ?2')
    .bind(batchId, actorId)
    .run()
  if ((claim.meta?.changes ?? 0) === 0) return

  const { person } = await ensurePerson(env.DB, actorId)
  const demo = await inDemo(env, person)

  // The same doors the write form has: a banned or opted-out uploader, or a
  // closed or paused event, sends nothing.
  const gate = await submissionsGate(env, person)
  const refusal = person.banned
    ? M.errSenderBanned
    : person.opted_out
      ? M.errSenderOptedOut
      : gate.open
        ? null
        : gate.reason
  if (refusal) {
    await tellBulkResult(env, actorId, viewId, bulkRefusedView(refusal), refusal)
    return
  }
  const settings = await allSettings(env.DB)
  const allowAnon = isOn(settings.allow_anonymous)

  const ok = batch.rows.filter((r) => r.ok)
  let sent = 0
  let skippedLater = 0
  let cardsNow = 0
  for (const row of ok) {
    try {
      // Opted out since the preview: their notes are off limits.
      const recipient = await getPerson(env.DB, row.recipient)
      if (recipient?.opted_out) {
        skippedLater += 1
        continue
      }
      const noteId = await insertNote(env.DB, {
        sender_id: actorId,
        recipient_id: row.recipient,
        body: row.body,
        anonymous: row.anonymous && allowAnon,
        kind: null,
        demo,
        bulk: true,
      })
      // Demo auto-approves straight away; everything else goes to the queue.
      if (demo) {
        await approveNote(env.DB, noteId, 'demo')
      } else if (cardsNow < BULK_CARDS_NOW) {
        // A card costs several Slack calls (post, digest, home tab), and one
        // request only gets 50: the first few go now, the cron's card
        // repair posts the rest a few a minute.
        cardsNow += 1
        const note = await getNote(env.DB, noteId)
        if (note) await postCardToReview(env, note)
      }
      sent += 1
    } catch (err) {
      console.error('bulk row failed', String(err))
    }
  }
  await refreshDigest(env).catch(() => {})

  const skipped = batch.rows.length - ok.length + skippedLater
  const view = bulkDoneView(sent, skipped)
  await tellBulkResult(env, actorId, viewId, view, fmt(M.bulkSent, { n: sent }))
}

// Cards posted during the send itself; the rest wait for the cron.
const BULK_CARDS_NOW = 4

function bulkRefusedView(reason: string): Record<string, unknown> {
  return {
    type: 'modal',
    callback_id: 'bulk_done',
    title: { type: 'plain_text', text: M.bulkPreviewTitle, emoji: true },
    close: { type: 'plain_text', text: M.close, emoji: true },
    blocks: [section(reason)],
  }
}

async function tellBulkResult(
  env: Env,
  actorId: string,
  viewId: string | undefined,
  view: Record<string, unknown>,
  text: string
): Promise<void> {
  if (viewId) {
    await updateView(env, viewId, view).catch(() => {})
  } else {
    const dm = await openDm(env, actorId)
    await postMessage(env, { channel: dm, text })
  }
}

export function isBulkAllowed(settings: Record<string, string>, userId: string): boolean {
  return parseAllowList(settings.bulk_access).includes(userId)
}

export function bulkTemplateUrl(env: Env, settings: Record<string, string>): string {
  const base = (settings.public_url || 'https://xmas-notes.jacob-navaratne.workers.dev').replace(
    /\/+$/,
    ''
  )
  return `${base}/bulk-template.csv`
}


export function bulkUploadModal(): Record<string, unknown> {
  return modal({
    callback_id: 'bulk_upload',
    title: M.bulkModalTitle,
    submit: M.bulkModalSubmit,
    close: M.cancel,
    blocks: [
      input({
        block_id: 'block_bulk_text',
        label: M.bulkModalLabel,
        hint: M.bulkModalHint,
        element: plainTextInput({ action_id: 'text', multiline: true }),
      }),
    ],
  })
}

export async function submitBulkUpload(
  env: Env,
  payload: any
): Promise<Record<string, unknown>> {
  const userId: string = payload.user.id
  const settings = await allSettings(env.DB)
  if (!isBulkAllowed(settings, userId)) return {}

  const text = String(payload.view.state.values?.block_bulk_text?.text?.value ?? '')
  const rows = parseBulkSheet(text)
  if (rows.length === 0) {
    return { response_action: 'errors', errors: { block_bulk_text: M.bulkNoRows } }
  }
  if (rows.length > MAX_BULK_ROWS) {
    return {
      response_action: 'errors',
      errors: { block_bulk_text: fmt(M.bulkTooMany, { max: MAX_BULK_ROWS }) },
    }
  }
  const checks = await validateBulkRows(env, userId, rows)
  const batchId = await createBulkBatch(env, userId, checks)
  return { response_action: 'update', view: bulkPreviewView(batchId, checks) }
}

export function bulkCancelledView(): Record<string, unknown> {
  return {
    type: 'modal',
    callback_id: 'bulk_done',
    title: { type: 'plain_text', text: M.bulkPreviewTitle, emoji: true },
    close: { type: 'plain_text', text: M.close, emoji: true },
    blocks: [section(M.bulkCancelled)],
  }
}

export async function runBulkCancel(
  env: Env,
  actorId: string,
  batchId: number,
  viewId?: string
): Promise<void> {
  const batch = await getBulkBatch(env, batchId)
  if (batch && batch.user_id === actorId) {
    await env.DB.prepare('DELETE FROM bulk_batches WHERE id = ?1').bind(batchId).run()
  }
  if (viewId) await updateView(env, viewId, bulkCancelledView()).catch(() => {})
}
