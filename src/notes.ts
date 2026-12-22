import { nowIso } from './config'

export type NoteStatus =
  | 'pending'
  | 'approved'
  | 'rejected'
  | 'held'
  | 'sent'
  | 'withdrawn'
  | 'cancelled'

export interface Note {
  id: number
  sender_id: string
  recipient_id: string
  body: string
  anonymous: number
  status: NoteStatus
  reject_reason: string | null
  reject_detail: string | null
  reviewed_by: string | null
  reviewed_at: string | null
  review_channel: string | null
  review_ts: string | null
  sender_ts: string | null
  send_at: string | null
  sent_at: string | null
  created_at: string
  // Help-channel feed message for this note, once it has been approved.
  feed_ts: string | null
  // Demo-only note kind: 'merry' | 'thanks' | 'cheer' | null.
  kind: string | null
  // When the recipient tapped "say thanks" for this note.
  thanked_at: string | null
  // 1 when the review channel holds only a redacted status line.
  review_redacted: number
  // 1 when the note was written in demo mode: it follows the demo clock.
  demo: number
  // 1 when the note came from a bulk upload: the uploader cannot review it.
  bulk: number
  // Who the sender asked to review it (admins and reviewers only). Missing on
  // a database that predates migration 0016.
  reviewer_id?: string | null
  card_dirty?: number
  // Group id for notes created by the bulk composer (migration 0018).
  bulk_group?: number | null
  // AI first-pass review fields (migration 0019). ai_decision is approved /
  // flagged / rejected / returned / NULL (not reviewed).
  ai_score?: number | null
  ai_note?: string | null
  ai_decision?: string | null
  ai_model?: string | null
  ai_reviewed_at?: string | null
}

// Caps count only pending, approved and sent.
const CAP_STATUSES = "('pending', 'approved', 'sent')"

export async function getNote(db: D1Database, id: number): Promise<Note | null> {
  return db.prepare('SELECT * FROM notes WHERE id = ?1').bind(id).first<Note>()
}

export async function insertNote(
  db: D1Database,
  note: {
    sender_id: string
    recipient_id: string
    body: string
    anonymous: boolean
    kind?: string | null
    demo?: boolean
    bulk?: boolean
    bulkGroup?: number | null
  }
): Promise<number> {
  const result = await db
    .prepare(
      'INSERT INTO notes (sender_id, recipient_id, body, anonymous, status, created_at, kind, demo, bulk, bulk_group) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)'
    )
    .bind(
      note.sender_id,
      note.recipient_id,
      note.body,
      note.anonymous ? 1 : 0,
      'pending',
      nowIso(),
      note.kind ?? null,
      note.demo ? 1 : 0,
      note.bulk ? 1 : 0,
      note.bulkGroup ?? null
    )
    .run()
  return result.meta.last_row_id as number
}

export interface NoteAiUpdate {
  score: number
  note: string
  decision: string
  model: string
}

export async function setNoteAi(db: D1Database, id: number, ai: NoteAiUpdate): Promise<void> {
  await db
    .prepare(
      'UPDATE notes SET ai_score = ?2, ai_note = ?3, ai_decision = ?4, ai_model = ?5, ai_reviewed_at = ?6 WHERE id = ?1'
    )
    .bind(id, ai.score, ai.note, ai.decision, ai.model, nowIso())
    .run()
}

// Bulk notes share one body, so one AI call scores the group; copy the result
// onto every note row so each note stays individually inspectable.
export async function setBulkGroupAi(
  db: D1Database,
  groupId: number,
  ai: NoteAiUpdate
): Promise<void> {
  await db
    .prepare(
      'UPDATE notes SET ai_score = ?2, ai_note = ?3, ai_decision = ?4, ai_model = ?5, ai_reviewed_at = ?6 WHERE bulk_group = ?1'
    )
    .bind(groupId, ai.score, ai.note, ai.decision, ai.model, nowIso())
    .run()
}

export async function listBulkGroupNotes(
  db: D1Database,
  groupId: number
): Promise<Note[]> {
  const rows = await db
    .prepare('SELECT * FROM notes WHERE bulk_group = ?1 ORDER BY id ASC')
    .bind(groupId)
    .all<Note>()
  return rows.results ?? []
}

// Put an AI auto-approved or auto-rejected note back into the human queue.
// Only applies while the note has not been delivered or superseded.
export async function returnNoteToManual(db: D1Database, id: number): Promise<boolean> {
  const result = await db
    .prepare(
      "UPDATE notes SET status = 'pending', reject_reason = NULL, reject_detail = NULL, reviewed_by = NULL, reviewed_at = NULL, send_at = NULL, ai_decision = 'returned' WHERE id = ?1 AND status IN ('approved', 'rejected') AND ai_decision IN ('approved', 'rejected')"
    )
    .bind(id)
    .run()
  return changed(result)
}


// Records the requested reviewer. If migration 0016 never ran (the deploy
// token cannot always migrate), the column is added here and the write retried.
export async function setRequestedReviewer(
  db: D1Database,
  id: number,
  reviewerId: string
): Promise<void> {
  const write = () =>
    db.prepare('UPDATE notes SET reviewer_id = ?2 WHERE id = ?1').bind(id, reviewerId).run()
  try {
    await write()
  } catch (err) {
    if (!/no such column/i.test(String(err))) throw err
    await db
      .prepare('ALTER TABLE notes ADD COLUMN reviewer_id TEXT')
      .run()
      .catch((e) => {
        // A parallel request may have added it first.
        if (!/duplicate column/i.test(String(e))) throw e
      })
    await write()
  }
}

export async function clearRequestedReviewer(db: D1Database, id: number): Promise<void> {
  await db
    .prepare('UPDATE notes SET reviewer_id = NULL WHERE id = ?1')
    .bind(id)
    .run()
    .catch((err) => {
      // No column (0016 never ran) means there was nothing to clear.
      if (!/no such column/i.test(String(err))) throw err
    })
}

// A failed review-card edit is remembered so the cron can rebuild the card
// from the note's actual status instead of leaving stale approve/deny buttons.
// The column is added on demand if migration 0017 has not run.
export async function setCardDirty(db: D1Database, id: number, dirty: boolean): Promise<void> {
  const write = () =>
    db.prepare('UPDATE notes SET card_dirty = ?2 WHERE id = ?1').bind(id, dirty ? 1 : 0).run()
  try {
    await write()
  } catch (err) {
    if (!/no such column/i.test(String(err))) return
    await db
      .prepare('ALTER TABLE notes ADD COLUMN card_dirty INTEGER NOT NULL DEFAULT 0')
      .run()
      .catch(() => {})
    await write().catch(() => {})
  }
}

export async function listDirtyCards(db: D1Database, limit = 5): Promise<Note[]> {
  try {
    const rows = await db
      .prepare(
        "SELECT * FROM notes WHERE card_dirty = 1 AND status != 'sent' AND review_ts IS NOT NULL AND review_ts NOT LIKE 'posting:%' ORDER BY id ASC LIMIT ?1"
      )
      .bind(limit)
      .all<Note>()
    return rows.results ?? []
  } catch {
    return []
  }
}

export async function setSenderTs(db: D1Database, id: number, ts: string): Promise<void> {
  await db.prepare('UPDATE notes SET sender_ts = ?2 WHERE id = ?1').bind(id, ts).run()
}

export async function setFeedTs(db: D1Database, id: number, ts: string | null): Promise<void> {
  await db.prepare('UPDATE notes SET feed_ts = ?2 WHERE id = ?1').bind(id, ts).run()
}

export async function setReviewTs(
  db: D1Database,
  id: number,
  channel: string,
  ts: string
): Promise<void> {
  await db
    .prepare('UPDATE notes SET review_channel = ?2, review_ts = ?3 WHERE id = ?1')
    .bind(id, channel, ts)
    .run()
}

// The decision writes below only apply from the status they expect and say
// whether they did. Two clicks on the same card, or a click racing a
// withdrawal, must not both win: the caller acts only on true.
function changed(result: D1Result): boolean {
  return (result.meta?.changes ?? 0) > 0
}

// `seenBody` is the text the decision was made on. When given, the write only
// applies while the note still holds exactly that text, so a sender's edit
// landing at the same moment cannot be approved (or rejected) unread.
export async function approveNote(
  db: D1Database,
  id: number,
  by: string,
  seenBody?: string
): Promise<boolean> {
  const sql =
    "UPDATE notes SET status = 'approved', reject_reason = NULL, reject_detail = NULL, reviewed_by = ?2, reviewed_at = ?3 WHERE id = ?1 AND status = 'pending'"
  const result =
    seenBody === undefined
      ? await db.prepare(sql).bind(id, by, nowIso()).run()
      : await db.prepare(`${sql} AND body = ?4`).bind(id, by, nowIso(), seenBody).run()
  return changed(result)
}

export async function rejectNote(
  db: D1Database,
  id: number,
  opts: {
    by: string
    reason: string
    detail?: string | null
    pendingOnly?: boolean
    seenBody?: string
  }
): Promise<boolean> {
  const from = opts.pendingOnly ? "('pending')" : "('pending', 'approved')"
  const sql = `UPDATE notes SET status = 'rejected', reject_reason = ?2, reject_detail = ?3, reviewed_by = ?4, reviewed_at = ?5 WHERE id = ?1 AND status IN ${from}`
  const args = [id, opts.reason, opts.detail ?? null, opts.by, nowIso()]
  const result =
    opts.seenBody === undefined
      ? await db.prepare(sql).bind(...args).run()
      : await db.prepare(`${sql} AND body = ?6`).bind(...args, opts.seenBody).run()
  return changed(result)
}

// True only for the call that actually withdrew it, so a double submit
// cannot post the notices twice.
export async function withdrawNote(db: D1Database, id: number): Promise<boolean> {
  const result = await db
    .prepare(
      "UPDATE notes SET status = 'withdrawn', reject_reason = NULL, reject_detail = NULL, send_at = NULL WHERE id = ?1 AND status IN ('pending', 'approved')"
    )
    .bind(id)
    .run()
  return changed(result)
}

// While an edited note is between its old card and its new one, review_ts
// holds this marker: the cron's missing-card repair leaves it alone (it only
// takes NULL) and no card can decide the note.
export const EDIT_MARKER = 'posting:edit'

// The sender rewrote their note. One write swaps the text and puts the note
// back to pending with every trace of the earlier review cleared, so the new
// text can never ride on the old approval. It only applies while the note is
// still the sender's, still holds the text the sender was shown, is still
// pending or approved, has a posted card (so no first review pass is still in
// flight) and is not a bulk or demo note. True when this call made the edit.
export async function editNoteBody(
  db: D1Database,
  id: number,
  senderId: string,
  oldBody: string,
  newBody: string
): Promise<boolean> {
  const result = await db
    .prepare(
      `UPDATE notes SET body = ?2, status = 'pending', reject_reason = NULL, reject_detail = NULL,
         reviewed_by = NULL, reviewed_at = NULL, send_at = NULL,
         ai_score = NULL, ai_note = NULL, ai_decision = NULL, ai_model = NULL, ai_reviewed_at = NULL,
         review_ts = '${EDIT_MARKER}', review_channel = NULL, review_redacted = 0
       WHERE id = ?1 AND sender_id = ?3 AND body = ?4
         AND status IN ('pending', 'approved')
         AND bulk_group IS NULL AND demo = 0
         AND review_ts IS NOT NULL AND review_ts NOT LIKE 'posting:%'`
    )
    .bind(id, newBody, senderId, oldBody)
    .run()
  return changed(result)
}

// The edit is done (or failed): the marker must not stay, or the note would
// sit pending with no card and no repair. True when the marker was still
// there, which means no new card was posted.
export async function releaseEditMarker(db: D1Database, id: number): Promise<boolean> {
  const result = await db
    .prepare(`UPDATE notes SET review_ts = NULL WHERE id = ?1 AND review_ts = '${EDIT_MARKER}'`)
    .bind(id)
    .run()
  return changed(result)
}

export async function holdNote(db: D1Database, id: number): Promise<void> {
  await db
    .prepare("UPDATE notes SET status = 'held' WHERE id = ?1 AND status = 'pending'")
    .bind(id)
    .run()
}

// Bulk cancellation keeps the ORIGINAL status in reject_detail so opting back
// in can restore each note to exactly where it was.
// The status saved is the one the row had at the moment of the write (SQLite
// reads the old value on the right-hand side), not one listed earlier: a
// reviewer approving in between must come back as approved. True when this
// call cancelled it.
export async function cancelNoteByOptOut(db: D1Database, id: number): Promise<boolean> {
  const result = await db
    .prepare(
      "UPDATE notes SET reject_detail = status, status = 'cancelled', reject_reason = 'opted out' WHERE id = ?1 AND status IN ('pending', 'approved')"
    )
    .bind(id)
    .run()
  return changed(result)
}

export async function restoreNoteAfterOptIn(
  db: D1Database,
  id: number,
  originalStatus: NoteStatus
): Promise<void> {
  await db
    .prepare(
      "UPDATE notes SET status = ?2, reject_reason = NULL, reject_detail = NULL WHERE id = ?1 AND status = 'cancelled' AND reject_reason = 'opted out'"
    )
    .bind(id, originalStatus)
    .run()
}

// Back to pending after a retraction: keep the card's retraction line data
// out of the row itself, the card text carries it.
export async function retractToPending(db: D1Database, id: number): Promise<boolean> {
  const result = await db
    .prepare(
      "UPDATE notes SET status = 'pending', reject_reason = NULL, reject_detail = NULL, reviewed_by = NULL, reviewed_at = NULL, send_at = NULL WHERE id = ?1 AND status = 'approved'"
    )
    .bind(id)
    .run()
  return changed(result)
}

// Everything that travelled in one delivered message, marked in one write.
export async function markSentMany(db: D1Database, ids: number[]): Promise<void> {
  if (ids.length === 0) return
  const at = nowIso()
  const statement = db.prepare(
    "UPDATE notes SET status = 'sent', sent_at = ?2 WHERE id = ?1 AND status = 'approved'"
  )
  await db.batch(ids.map((id) => statement.bind(id, at)))
}

export async function setSendAt(db: D1Database, id: number, iso: string): Promise<void> {
  await db.prepare('UPDATE notes SET send_at = ?2 WHERE id = ?1').bind(id, iso).run()
}

export async function countCaps(
  db: D1Database,
  who: 'sender' | 'recipient',
  id: string
): Promise<number> {
  const sql =
    who === 'sender'
      ? `SELECT COUNT(*) AS n FROM notes WHERE sender_id = ?1 AND status IN ${CAP_STATUSES}`
      : `SELECT COUNT(*) AS n FROM notes WHERE recipient_id = ?1 AND status IN ${CAP_STATUSES}`
  const row = await db.prepare(sql).bind(id).first<{ n: number }>()
  return row?.n ?? 0
}

export async function countPair(
  db: D1Database,
  senderId: string,
  recipientId: string
): Promise<number> {
  const row = await db
    .prepare(
      `SELECT COUNT(*) AS n FROM notes WHERE sender_id = ?1 AND recipient_id = ?2 AND status IN ${CAP_STATUSES}`
    )
    .bind(senderId, recipientId)
    .first<{ n: number }>()
  return row?.n ?? 0
}

export async function countRecipientTotal(
  db: D1Database,
  recipientId: string
): Promise<number> {
  const row = await db
    .prepare(`SELECT COUNT(*) AS n FROM notes WHERE recipient_id = ?1 AND status IN ${CAP_STATUSES}`)
    .bind(recipientId)
    .first<{ n: number }>()
  return row?.n ?? 0
}

// meow trulle was here :3

export async function listSenderNotes(
  db: D1Database,
  senderId: string,
  limit = 10,
  offset = 0
): Promise<Note[]> {
  const rows = await db
    .prepare(
      'SELECT * FROM notes WHERE sender_id = ?1 ORDER BY created_at DESC, id DESC LIMIT ?2 OFFSET ?3'
    )
    .bind(senderId, limit, offset)
    .all<Note>()
  return rows.results ?? []
}

export async function countSenderNotes(db: D1Database, senderId: string): Promise<number> {
  const row = await db
    .prepare('SELECT COUNT(*) AS n FROM notes WHERE sender_id = ?1')
    .bind(senderId)
    .first<{ n: number }>()
  return row?.n ?? 0
}

// Pending notes whose card never reached the review channel (the post failed
// after the row was written). They are invisible to reviewers until repaired.
export async function listPendingWithoutCard(
  db: D1Database,
  olderThanIso: string,
  limit = 5
): Promise<Note[]> {
  const rows = await db
    .prepare(
      "SELECT * FROM notes WHERE status = 'pending' AND review_ts IS NULL AND bulk_group IS NULL AND created_at <= ?1 ORDER BY id ASC LIMIT ?2"
    )
    .bind(olderThanIso, limit)
    .all<Note>()
  return rows.results ?? []
}

export interface ReviewDm {
  id: number
  note_id: number
  channel: string
  ts: string
}

export async function addReviewDm(
  db: D1Database,
  noteId: number,
  channel: string,
  ts: string
): Promise<void> {
  await db
    .prepare('INSERT INTO review_dms (note_id, channel, ts) VALUES (?1, ?2, ?3)')
    .bind(noteId, channel, ts)
    .run()
}

export async function listReviewDms(db: D1Database, noteId: number): Promise<ReviewDm[]> {
  const rows = await db
    .prepare('SELECT * FROM review_dms WHERE note_id = ?1 ORDER BY id')
    .bind(noteId)
    .all<ReviewDm>()
  return rows.results ?? []
}

export async function clearReviewDms(db: D1Database, noteId: number): Promise<void> {
  await db.prepare('DELETE FROM review_dms WHERE note_id = ?1').bind(noteId).run()
}

export async function setReviewRedacted(db: D1Database, id: number, on = true): Promise<void> {
  await db.prepare('UPDATE notes SET review_redacted = ?2 WHERE id = ?1').bind(id, on ? 1 : 0).run()
}

// Claim a thank-you: exactly one tap per note ever reaches the sender.
export async function claimThanks(db: D1Database, id: number): Promise<boolean> {
  const res = await db
    .prepare(
      "UPDATE notes SET thanked_at = ?2 WHERE id = ?1 AND status = 'sent' AND thanked_at IS NULL"
    )
    .bind(id, nowIso())
    .run()
  return (res.meta?.changes ?? 0) > 0
}

// Claim a due note: move its send time forward, but only if it is still due.
// Two cron runs that overlap can both list the same note; exactly one of them
// gets a change here, so exactly one of them sends it.
// "Due" is judged on the caller's clock: the demo clock can be ahead of real
// time, and a note stamped with it would never look due against the real one.
export async function claimDueNote(
  db: D1Database,
  id: number,
  untilIso: string,
  nowIsoStr: string
): Promise<boolean> {
  const res = await db
    .prepare(
      "UPDATE notes SET send_at = ?2 WHERE id = ?1 AND status = 'approved' AND send_at <= ?3"
    )
    .bind(id, untilIso, nowIsoStr)
    .run()
  return (res.meta?.changes ?? 0) > 0
}

// Push a due note's send time out: a recipient whose DM cannot be opened (left
// the workspace, deactivated) must not be retried every single minute forever.
export async function backOffDue(db: D1Database, ids: number[], untilIso: string): Promise<void> {
  if (ids.length === 0) return
  const statement = db.prepare(
    "UPDATE notes SET send_at = ?2 WHERE id = ?1 AND status = 'approved'"
  )
  await db.batch(ids.map((id) => statement.bind(id, untilIso)))
}

export async function listPendingNotes(db: D1Database): Promise<Note[]> {
  const rows = await db
    .prepare("SELECT * FROM notes WHERE status = 'pending' ORDER BY id ASC")
    .all<Note>()
  return rows.results ?? []
}

// The oldest pending note that has a card in the review channel: the admin
// page links straight to it instead of making someone hunt for it.
export async function oldestPendingCard(
  db: D1Database
): Promise<{ id: number; review_ts: string } | null> {
  return db
    .prepare(
      "SELECT id, review_ts FROM notes WHERE status = 'pending' AND review_ts IS NOT NULL AND review_ts NOT LIKE 'posting:%' AND review_redacted = 0 AND (review_channel IS NULL OR review_channel LIKE 'C%') ORDER BY id ASC LIMIT 1"
    )
    .first<{ id: number; review_ts: string }>()
}

// An admin looking into one person's postbox: everything, newest first.
export async function listRecipientNotes(
  db: D1Database,
  recipientId: string,
  limit = 15
): Promise<Note[]> {
  const rows = await db
    .prepare('SELECT * FROM notes WHERE recipient_id = ?1 ORDER BY id DESC LIMIT ?2')
    .bind(recipientId, limit)
    .all<Note>()
  return rows.results ?? []
}

export async function countSentForRecipient(
  db: D1Database,
  recipientId: string
): Promise<number> {
  const row = await db
    .prepare("SELECT COUNT(*) AS n FROM notes WHERE recipient_id = ?1 AND status = 'sent'")
    .bind(recipientId)
    .first<{ n: number }>()
  return row?.n ?? 0
}

// Wipe the delivered history for one person. Destructive, admin only.
export async function clearSentForRecipient(
  db: D1Database,
  recipientId: string
): Promise<number> {
  await db
    .prepare(
      "DELETE FROM image_chunks WHERE image_id IN (SELECT i.id FROM note_images i JOIN notes n ON n.id = i.note_id WHERE n.recipient_id = ?1 AND n.status = 'sent')"
    )
    .bind(recipientId)
    .run()
  await db
    .prepare(
      "DELETE FROM note_images WHERE note_id IN (SELECT id FROM notes WHERE recipient_id = ?1 AND status = 'sent')"
    )
    .bind(recipientId)
    .run()
  const res = await db
    .prepare("DELETE FROM notes WHERE recipient_id = ?1 AND status = 'sent'")
    .bind(recipientId)
    .run()
  return res.meta?.changes ?? 0
}

// The nuclear option: every note, plus the schedule rows that point at them.
// People, settings and the audit log survive so the app stays usable.
export async function eraseAllNotes(db: D1Database): Promise<number> {
  // Count first: D1's changes count is not reliable for a plain DELETE, and
  // the admin is told how many notes went.
  const before = await db.prepare('SELECT COUNT(*) AS n FROM notes').first<{ n: number }>()
  await db.prepare('DELETE FROM image_chunks').run()
  await db.prepare('DELETE FROM note_images').run()
  await db.prepare('DELETE FROM announcements').run()
  await db.prepare('DELETE FROM heads_up').run()
  await db.prepare('DELETE FROM notes').run()
  return before?.n ?? 0
}

// Everyone with notes that are due right now: the delivery pass works one
// person at a time so all of their notes travel in one message.
// Each note is due against its own clock: demo notes follow the rehearsal
// clock, real notes follow real time, so one cannot drag the other early.
export async function listRecipientsDue(
  db: D1Database,
  realNowIso: string,
  demoNowIso: string
): Promise<string[]> {
  const rows = await db
    .prepare(
      `SELECT recipient_id FROM notes
       WHERE status = 'approved' AND send_at IS NOT NULL
         AND ((demo = 0 AND send_at <= ?1) OR (demo = 1 AND send_at <= ?2))
       GROUP BY recipient_id
       ORDER BY recipient_id`
    )
    .bind(realNowIso, demoNowIso)
    .all<{ recipient_id: string }>()
  return (rows.results ?? []).map((r) => r.recipient_id)
}

export async function listNotesDueFor(
  db: D1Database,
  recipientId: string,
  realNowIso: string,
  demoNowIso: string
): Promise<Note[]> {
  const rows = await db
    .prepare(
      `SELECT * FROM notes
       WHERE recipient_id = ?1 AND status = 'approved' AND send_at IS NOT NULL
         AND ((demo = 0 AND send_at <= ?2) OR (demo = 1 AND send_at <= ?3))
       ORDER BY id ASC`
    )
    .bind(recipientId, realNowIso, demoNowIso)
    .all<Note>()
  return rows.results ?? []
}

// Statuses for cancelling or restoring in bulk, with their original status
// preserved in reject_detail so opt-in can put them back exactly.
export async function listByRecipientAndStatus(
  db: D1Database,
  recipientId: string,
  statuses: NoteStatus[]
): Promise<Note[]> {
  const placeholders = statuses.map((_, i) => `?${i + 2}`).join(', ')
  const rows = await db
    .prepare(`SELECT * FROM notes WHERE recipient_id = ?1 AND status IN (${placeholders})`)
    .bind(recipientId, ...statuses)
    .all<Note>()
  return rows.results ?? []
}

export async function listCancelableForRecipient(
  db: D1Database,
  recipientId: string
): Promise<Note[]> {
  return listByRecipientAndStatus(db, recipientId, ['approved', 'pending'])
}

export async function listCancelledByOptOut(
  db: D1Database,
  recipientId: string
): Promise<Note[]> {
  const rows = await db
    .prepare(
      "SELECT * FROM notes WHERE recipient_id = ?1 AND status = 'cancelled' AND reject_reason = 'opted out'"
    )
    .bind(recipientId)
    .all<Note>()
  return rows.results ?? []
}

export async function listSenderActiveNotes(
  db: D1Database,
  senderId: string
): Promise<Note[]> {
  const rows = await db
    .prepare(
      "SELECT * FROM notes WHERE sender_id = ?1 AND status IN ('pending', 'approved')"
    )
    .bind(senderId)
    .all<Note>()
  return rows.results ?? []
}

export async function listPendingHeldNotes(db: D1Database): Promise<Note[]> {
  const rows = await db
    .prepare("SELECT * FROM notes WHERE status = 'pending'")
    .all<Note>()
  return rows.results ?? []
}

// Counts per status, for the admin page status line and the numbers modal.
export async function statusCounts(db: D1Database): Promise<Record<string, number>> {
  const rows = await db
    .prepare('SELECT status, COUNT(*) AS n FROM notes GROUP BY status')
    .all<{ status: string; n: number }>()
  const out: Record<string, number> = {}
  for (const row of rows.results ?? []) out[row.status] = row.n
  return out
}

// Who reviewed what. Only human decisions count: demo auto-approvals are
// signed 'demo', and a ban's sweep of someone's notes is signed by the admin
// but was never a review. Anonymous-note reviews DO count for reviewers.
// An approved note keeps its reviewer when it is later sent, withdrawn or
// cancelled by an opt-out, so those still count as that reviewer's approval.
export interface ReviewerTally {
  user_id: string
  approved: number
  rejected: number
  total: number
  last_at: string | null
}

export async function reviewerTallies(db: D1Database): Promise<ReviewerTally[]> {
  const rows = await db
    .prepare(
      `SELECT reviewed_by AS user_id,
         SUM(CASE WHEN status = 'rejected' THEN 0 ELSE 1 END) AS approved,
         SUM(CASE WHEN status = 'rejected' THEN 1 ELSE 0 END) AS rejected,
         COUNT(*) AS total,
         MAX(reviewed_at) AS last_at
       FROM notes
       WHERE reviewed_by IS NOT NULL AND reviewed_by NOT IN ('demo', 'ai', 'bulk', 'system')
         AND NOT (status = 'rejected' AND reject_reason = 'banned')
       GROUP BY reviewed_by
       ORDER BY total DESC, last_at DESC`
    )
    .all<ReviewerTally>()
  return rows.results ?? []
}

// The review queue at a glance: how many are waiting and since when.
export async function pendingSummary(
  db: D1Database
): Promise<{ n: number; oldest: string | null }> {
  const row = await db
    .prepare("SELECT COUNT(*) AS n, MIN(created_at) AS oldest FROM notes WHERE status = 'pending'")
    .first<{ n: number; oldest: string | null }>()
  return { n: row?.n ?? 0, oldest: row?.oldest ?? null }
}
