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
  return [
    requestLine(note),
    ...quotedSections(note.body),
    capLine(note, info),
    section(
      fmt(M.cardApproved, {
        reviewer: note.reviewed_by ?? '',
        recipient: info.recipientName,
      })
    ),
    actions(
      button({ action_id: 'review_retract', text: M.btnRetract, style: 'danger', value: String(note.id) }),
      ...(images ? [images] : [])
    ),
  ]
}

function verdictCard(note: Note, info: CardInfo, verdict: string): Block[] {
  const blocks: Block[] = [
    requestLine(note),
    ...quotedSections(note.body),
    capLine(note, info),
    section(verdict),
  ]
  const images = viewImagesButton(note, info)
  if (images) blocks.push(actions(images))
  return blocks
}

export function rejectedCard(note: Note, info: CardInfo): Block[] {
  const reason = note.reject_reason ?? ''
  const text =
    reason === M.rejectReasonOther && note.reject_detail
      ? `${fmt(M.cardRejected, { reason })}\n${escapeNames(note.reject_detail)}`
      : fmt(M.cardRejected, { reason })
  return verdictCard(note, info, text)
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
