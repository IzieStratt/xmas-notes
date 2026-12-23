// The review card, in the shape Freddie asked for: one line saying who wants
// to send what to whom, the note itself in a quote box, and exactly two
// buttons. Nothing else to read, nothing else to click.

import { actions, button, context, section, type Block } from './blocks'
import { escapeNames } from './escape'
import { kindEmoji } from './kinds'
import { M, fmt } from './messages'
import { quotedSections } from './render'
import type { Note } from './notes'

export interface CardInfo {
  n: number // recipient's total against the cap
  cap: number
  recipientName: string // already escaped for display, or a live mention
  images: string[] // /img/<id> urls attached to the note
}

// Short status for the redacted channel line that tracks a reviewer
// recipient's note. Keep it in step with the note's real status.
export function reviewStatus(note: Note): string {
  switch (note.status) {
    case 'approved':
      return M.statusApproved
    case 'sent':
      return M.statusSent
    case 'held':
      return M.statusHeld
    case 'withdrawn':
      return M.statusWithdrawn
    case 'rejected':
      return fmt(M.statusRejected, { reason: note.reject_reason ?? '' })
    case 'cancelled':
      return fmt(M.statusCancelled, { reason: note.reject_reason ?? '' })
    default:
      return M.statusPending
  }
}

// Notes with images get one simple button that opens a pop-up with them,
// instead of scattering full-size images through the channel.
function viewImagesButton(note: Note, info: CardInfo): Block | null {
  if ((info.images ?? []).length === 0) return null
  return button({
    action_id: 'note_images',
    text: M.viewImagesButton,
    value: String(note.id),
  })
}

// Both ends are ids: the copy wraps each one in <@…>, so a display name here
// would print as a broken mention.
function requestLine(note: Note): Block {
  const line = note.anonymous
    ? fmt(M.reviewRequestAnon, { sender: note.sender_id, recipient: note.recipient_id })
    : fmt(M.reviewRequest, { sender: note.sender_id, recipient: note.recipient_id })
  const emoji = kindEmoji(note.kind)
  return section(emoji ? `${emoji} ${line}` : line)
}

function capLine(_note: Note, info: CardInfo): Block {
  return context(fmt(M.reviewNoteLine, { n: info.n, cap: info.cap, recipient: info.recipientName }))
}

// The AI first-pass verdict, shown on every card that came through it. The
// wording makes clear a model decided, not a person.
export function aiBlocks(note: Note): Block[] {
  if (note.ai_score == null || !note.ai_decision) return []
  const score = note.ai_score
  const noteText = note.ai_note ?? ''
  switch (note.ai_decision) {
    case 'approved':
      if (note.status !== 'approved') break
      return [section(fmt(M.aiAutoApprovedCard, { score, note: noteText }))]
    case 'flagged':
      // Once a human has decided, the old "needs a human reviewer" line is
      // stale; the approved/rejected card carries the real decision instead.
      return note.status === 'pending'
        ? [section(fmt(M.aiFlaggedCard, { score, note: noteText }))]
        : []
    case 'rejected':
      if (note.status !== 'rejected') break
      return [section(fmt(M.aiAutoRejectedCard, { score, note: noteText }))]
    default:
      break
  }
  if (note.ai_decision === 'returned' || note.ai_decision === 'approved' || note.ai_decision === 'rejected') {
    return [section(fmt(M.aiReturnedCard, { score }))]
  }
  return []
}

// A short fingerprint of the text a card shows. The approve and reject
// buttons carry it, so a click on a card that still shows the text from
// before the sender edited the note can be told apart and refused.
// (cyrb53: sync, no crypto needed, and the write itself is guarded on the
// full text as well.)
export function bodyTag(body: string): string {
  let h1 = 0xdeadbeef
  let h2 = 0x41c6ce57
  for (let i = 0; i < body.length; i++) {
    const ch = body.charCodeAt(i)
    h1 = Math.imul(h1 ^ ch, 2654435761)
    h2 = Math.imul(h2 ^ ch, 1597334677)
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909)
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909)
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36)
}

// "<note id>:<body tag>" on a review button, back into its parts. Cards
// posted before tags existed carry the id alone.
export function parseReviewValue(value: unknown): { noteId: number; tag?: string } {
  const [id, tag] = String(value ?? '').split(':')
  return { noteId: Number(id), tag: tag || undefined }
}

function reviewButtons(note: Note, info: CardInfo): Block {
  const images = viewImagesButton(note, info)
  const value = `${note.id}:${bodyTag(note.body)}`
  return actions(
    button({
      action_id: 'review_approve',
      text: M.btnApprove,
      style: 'primary',
      value,
    }),
    button({
      action_id: 'review_reject',
      text: M.btnReject,
      style: 'danger',
      value,
    }),
    ...(images ? [images] : [])
  )
}

export function pendingCard(
  note: Note,
  info: CardInfo,
  retracted?: { by: string; reason: string }
): Block[] {
  const blocks = [
    requestLine(note),
    ...quotedSections(note.body),
    ...aiBlocks(note),
    capLine(note, info),
    reviewButtons(note, info),
  ]
  if (note.reviewer_id) {
    blocks.push(context(fmt(M.cardRequestedReviewer, { reviewer: note.reviewer_id })))
  }
  if (retracted) {
    blocks.push(context(fmt(M.cardRetracted, { by: retracted.by, reason: escapeNames(retracted.reason) })))
  }
  return blocks
}

export function approvedCard(note: Note, info: CardInfo): Block[] {
  const images = viewImagesButton(note, info)
  const reviewer =
    note.reviewed_by === 'ai'
      ? 'Hack Club AI'
      : note.reviewed_by === 'demo'
        ? 'demo mode'
        : note.reviewed_by
          ? `<@${note.reviewed_by}>`
          : 'someone'
  return [
    requestLine(note),
    ...quotedSections(note.body),
    ...aiBlocks(note),
    capLine(note, info),
    section(
      fmt(M.cardApproved, {
        reviewer,
        recipient: info.recipientName,
      })
    ),
    actions(
      button({ action_id: 'review_retract', text: M.btnRetract, style: 'danger', value: String(note.id) }),
      ...(images ? [images] : [])
    ),
  ]
}

function verdictCard(
  note: Note,
  info: CardInfo,
  verdict: string,
  extraBlocks: Block[] = [],
  extraActions: Block[] = []
): Block[] {
  const blocks: Block[] = [
    requestLine(note),
    ...quotedSections(note.body),
    ...extraBlocks,
    capLine(note, info),
    section(verdict),
  ]
  const images = viewImagesButton(note, info)
  if (images) extraActions.push(images)
  if (extraActions.length > 0) blocks.push(actions(...extraActions))
  return blocks
}

export function rejectedCard(note: Note, info: CardInfo): Block[] {
  const reason = note.reject_reason ?? ''
  const text =
    reason === M.rejectReasonOther && note.reject_detail
      ? `${fmt(M.cardRejected, { reason })}\n${escapeNames(note.reject_detail)}`
      : fmt(M.cardRejected, { reason })
  return verdictCard(note, info, text, aiBlocks(note), [])
}

export function withdrawnCard(note: Note, info: CardInfo): Block[] {
  return verdictCard(note, info, M.cardWithdrawn)
}

// The card a sender's edit leaves behind: the text as it was, no buttons, and
// a line saying a fresh card carries the new text.
export function editedCard(note: Note, info: CardInfo): Block[] {
  return verdictCard(note, info, M.cardEdited)
}

export function cancelledCard(note: Note, info: CardInfo): Block[] {
  return verdictCard(note, info, fmt(M.cardCancelled, { reason: note.reject_reason ?? '' }))
}

export function heldCard(note: Note, info: CardInfo): Block[] {
  return verdictCard(note, info, M.cardHeld)
}
