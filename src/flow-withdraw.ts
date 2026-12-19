// Flow: withdraw. The sender can pull their own note until 1 hour before the
// recipient's local midnight; after that the button is gone and the copy says
// it is too late. A withdrawal pulls the note out of the queue and the drip
// count.

import { modal, section } from './blocks'
import { withdrawnCard } from './cards'
import { dropFeedNote } from './feed'
import type { Env } from './config'
import { escapeNames } from './escape'
import { refreshDigest } from './digest'
import { nowFor } from './demo'
import { cardInfoFor } from './flow-send'
import { deleteImagesForNotes } from './images'
import { editCard } from './flow-review'
import { republishHome } from './home'
import { M, fmt } from './messages'
import { getNote, withdrawNote } from './notes'
import { getPerson } from './people'
import { allSettings, isOn } from './settings'
import { openView, postMessage, updateMessage } from './slack'
import { withdrawDeadline } from './time'
import { userDisplayMrkdwn, userTz } from './users'

function tooLateView(copy: string): Record<string, unknown> {
  return modal({
    callback_id: 'withdraw_too_late',
    title: M.withdrawModalTitle,
    close: M.close,
    blocks: [section(copy)],
  })
}

export function withdrawModal(noteId: number, recipientName: string): Record<string, unknown> {
  return modal({
    callback_id: 'withdraw_confirm',
    title: M.withdrawModalTitle,
    submit: M.withdrawSubmit,
    close: M.cancel,
    private_metadata: String(noteId),
    // Already escaped or a live mention by the caller.
    blocks: [section(fmt(M.withdrawBody, { recipient: recipientName }))],
  })
}

export async function openWithdrawModal(
  env: Env,
  userId: string,
  noteId: number,
  triggerId?: string
): Promise<void> {
  const note = await getNote(env.DB, noteId)
  // Only the sender can open their own withdrawal, even if an id is guessed.
  if (!note || note.sender_id !== userId) return
  const recipientName = await userDisplayMrkdwn(env, note.recipient_id)
  await openView(env, userId, withdrawModal(noteId, recipientName), triggerId)
}

export async function submitWithdraw(
  env: Env,
  payload: any,
  ctx: ExecutionContext
): Promise<Record<string, unknown>> {
  const noteId = Number(payload.view.private_metadata)
  const note = await getNote(env.DB, noteId)
  // Someone else's note is not a note they can withdraw.
  if (note && note.sender_id !== payload.user.id) return {}
  if (!note || (note.status !== 'pending' && note.status !== 'approved')) {
    return { response_action: 'update', view: tooLateView(M.errWithdrawState) }
  }
  // The admin switch: withdrawals off means off, whatever the clock says.
  const settings = await allSettings(env.DB)
  if (!isOn(settings.allow_withdraw)) {
    return { response_action: 'update', view: tooLateView(M.errWithdrawDisabled) }
  }
  const tz = await userTz(env, note.recipient_id)
  const now = await nowFor(env, await getPerson(env.DB, note.sender_id))
  if (now >= withdrawDeadline(tz).getTime()) {
    return { response_action: 'update', view: tooLateView(M.errWithdrawTooLate) }
  }
  const wasPending = note.status === 'pending'
  const senderId = note.sender_id
  ctx.waitUntil(
    runWithdraw(env, noteId, wasPending, senderId).catch((err) =>
      console.error('withdraw failed', String(err))
    )
  )
  return {}
}

async function runWithdraw(
  env: Env,
  noteId: number,
  wasPending: boolean,
  senderId: string
): Promise<void> {
  // Delivered or decided in the moment between the check and the write, or
  // already withdrawn by a second submit: this call changed nothing, so it
  // must not post anything either.
  const withdrew = await withdrawNote(env.DB, noteId)
  const fresh = await getNote(env.DB, noteId)
  if (!fresh) return
  if (!withdrew || fresh.status !== 'withdrawn') {
    await republishHome(env, senderId)
    return
  }
  // It is not going out, so the help-channel line must not stand.
  await dropFeedNote(env, fresh)
  // Withdrawn images are removed from storage and from the card.
  await deleteImagesForNotes(env, [noteId]).catch((err) =>
    console.error('withdrawn image cleanup failed', String(err))
  )
  // A redacted note was kept out of the channel because its recipient reads
  // it (or the sender asked for one reviewer). Naming the pair there now
  // would tell the recipient who wrote to them, anonymous or not; the
  // redacted line already reads "withdrawn" after editCard.
  const redacted = fresh.review_redacted === 1 || !!fresh.reviewer_id
  if (fresh.review_ts) {
    const info = await cardInfoFor(env, fresh)
    await editCard(env, fresh, withdrawnCard(fresh, info))
  }
  if (!redacted) {
    const text = fmt(M.reviewWithdrawn, { sender: fresh.sender_id, recipient: fresh.recipient_id })
    // In the card's thread, with "also send to channel" so it shows in the
    // feed without becoming a second top-level message. Only when the card
    // really is in the review channel: a ts from anywhere else is not a
    // thread there.
    const inChannel =
      !!fresh.review_ts && (fresh.review_channel ?? env.REVIEW_CHANNEL_ID) === env.REVIEW_CHANNEL_ID
    await postMessage(
      env,
      inChannel
        ? { channel: env.REVIEW_CHANNEL_ID, thread_ts: fresh.review_ts as string, reply_broadcast: true, text }
        : { channel: env.REVIEW_CHANNEL_ID, text }
    ).catch((err) => console.error('withdraw notice failed', String(err)))
  }
  if (wasPending) await refreshDigest(env)
  await republishHome(env, senderId)
}
