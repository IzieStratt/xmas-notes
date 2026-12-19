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
  await withdrawNote(env.DB, noteId)
  const fresh = await getNote(env.DB, noteId)
  if (!fresh) return
  // Delivered or decided in the moment between the check and the write: it
  // was not withdrawn, so its card and feed line must not claim it was.
  if (fresh.status !== 'withdrawn') {
    await republishHome(env, senderId)
    return
  }
  // It is not going out, so the help-channel line must not stand.
  await dropFeedNote(env, fresh)
  // Withdrawn images are removed from storage and from the card.
  await deleteImagesForNotes(env, [noteId]).catch((err) =>
    console.error('withdrawn image cleanup failed', String(err))
  )
  if (fresh.review_ts) {
    const info = await cardInfoFor(env, fresh)
    await editCard(env, fresh, withdrawnCard(fresh, info))
    // In the card's thread, with "also send to channel" so it shows in the
    // feed without becoming a second top-level message.
    await postMessage(env, {
      channel: env.REVIEW_CHANNEL_ID,
      thread_ts: fresh.review_ts,
      reply_broadcast: true,
      text: fmt(M.reviewWithdrawn, {
        sender: fresh.sender_id,
        recipient: fresh.recipient_id,
      }),
    }).catch((err) => console.error('withdraw notice failed', String(err)))
  } else {
    await postMessage(env, {
      channel: env.REVIEW_CHANNEL_ID,
      text: fmt(M.reviewWithdrawn, {
        sender: fresh.sender_id,
        recipient: fresh.recipient_id,
      }),
    }).catch((err) => console.error('withdraw notice failed', String(err)))
  }
  if (wasPending) await refreshDigest(env)
  await republishHome(env, senderId)
}
