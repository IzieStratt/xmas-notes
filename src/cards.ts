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

function capLine(note: Note, info: CardInfo): Block {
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
      return [section(fmt(M.aiAutoApprovedCard, { score, note: noteText }))]
    case 'flagged':
      return [section(fmt(M.aiFlaggedCard, { score, note: noteText }))]
    case 'rejected':
      return [section(fmt(M.aiAutoRejectedCard, { score, note: noteText }))]
    case 'returned':
      return [section(fmt(M.aiReturnedCard, { score }))]
    default:
      return []
  }
}

function aiReturnButton(note: Note): Block | null {
  if (note.ai_score == null) return null
  if (note.ai_decision !== 'approved' && note.ai_decision !== 'rejected') return null
  if (note.status !== 'approved' && note.status !== 'rejected') return null
  return button({
    action_id: 'ai_to_manual',
    text: M.aiReturnButton,
    value: String(note.id),
  })
}

function reviewButtons(note: Note, info: CardInfo): Block {
  const images = viewImagesButton(note, info)
  return actions(
    button({
      action_id: 'review_approve',
      text: M.btnApprove,
      style: 'primary',
      value: String(note.id),
    }),
    button({
      action_id: 'review_reject',
      text: M.btnReject,
      style: 'danger',
      value: String(note.id),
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
  const back = aiReturnButton(note)
  return [
    requestLine(note),
    ...quotedSections(note.body),
    ...aiBlocks(note),
    capLine(note, info),
    section(
      fmt(M.cardApproved, {
        reviewer: note.reviewed_by ?? '',
        recipient: info.recipientName,
      })
    ),
    actions(
      button({ action_id: 'review_retract', text: M.btnRetract, style: 'danger', value: String(note.id) }),
      ...(back ? [back] : []),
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
  const back = aiReturnButton(note)
  return verdictCard(note, info, text, aiBlocks(note), back ? [back] : [])
}

export function withdrawnCard(note: Note, info: CardInfo): Block[] {
  return verdictCard(note, info, M.cardWithdrawn)
}

export function cancelledCard(note: Note, info: CardInfo): Block[] {
  return verdictCard(note, info, fmt(M.cardCancelled, { reason: note.reject_reason ?? '' }))
}

export function heldCard(note: Note, info: CardInfo): Block[] {
  return verdictCard(note, info, M.cardHeld)
}
