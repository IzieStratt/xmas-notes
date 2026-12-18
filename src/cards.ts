// The review card, in the shape Freddie asked for: one line saying who wants
// to send what to whom, the note itself in a quote box, and exactly two
// buttons. Nothing else to read, nothing else to click.

import { actions, button, context, imageBlock, section, type Block } from './blocks'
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

// Attached images sit between the note and the reviewer facts, so a reviewer
// sees everything the recipient would get before clicking approve.
function imageBlocks(info: CardInfo): Block[] {
  return (info.images ?? []).map((url) => imageBlock(url, M.imageAlt))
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

function reviewButtons(note: Note): Block {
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
    })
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
    ...imageBlocks(info),
    capLine(note, info),
    reviewButtons(note),
  ]
  if (retracted) {
    blocks.push(context(fmt(M.cardRetracted, { by: retracted.by, reason: escapeNames(retracted.reason) })))
  }
  return blocks
}

export function approvedCard(note: Note, info: CardInfo): Block[] {
  return [
    requestLine(note),
    ...quotedSections(note.body),
    ...imageBlocks(info),
    capLine(note, info),
    section(
      fmt(M.cardApproved, {
        reviewer: note.reviewed_by ?? '',
        recipient: info.recipientName,
      })
    ),
    actions(
      button({ action_id: 'review_retract', text: M.btnRetract, style: 'danger', value: String(note.id) })
    ),
  ]
}

function verdictCard(note: Note, info: CardInfo, verdict: string): Block[] {
  return [
    requestLine(note),
    ...quotedSections(note.body),
    ...imageBlocks(info),
    capLine(note, info),
    section(verdict),
  ]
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
