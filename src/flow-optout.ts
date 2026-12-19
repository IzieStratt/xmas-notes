// Flow: opt out / opt in. One switch for everything. Opting out warns first,
// then cancels every approved and pending note addressed to the person, tells
// them how many they lost, and DMs each sender that their note was cancelled.
// Opting back in before their local midnight restores only the notes that
// were cancelled this way.

import { modal, section } from './blocks'
import { approvedCard, cancelledCard, pendingCard } from './cards'
import type { Env } from './config'
import { nowFor } from './demo'
import { refreshDigest } from './digest'
import { cardInfoFor } from './flow-send'
import { dropFeedNote, postFeedNote } from './feed'
import { editCard } from './flow-review'
import { republishHome } from './home'
import { DELIVERY_DAY, localMidnightUTC } from './time'
import { M, fmt } from './messages'
import {
  cancelNoteByOptOut,
  getNote,
  listCancelableForRecipient,
  listCancelledByOptOut,
  restoreNoteAfterOptIn,
  type NoteStatus,
} from './notes'
import { ensurePerson, getPerson, setOptedOut } from './people'
import { openDm, postMessage, updateMessage } from './slack'
import { userDisplayMrkdwn, userTz } from './users'

export function optOutWarnModal(): Record<string, unknown> {
  return modal({
    callback_id: 'opt_out_confirm',
    title: M.optOutWarnTitle,
    submit: M.optOutSubmit,
    close: M.cancel,
    blocks: [section(M.optOutWarnBody)],
  })
}

export async function runOptOut(env: Env, userId: string): Promise<void> {
  const { person } = await ensurePerson(env.DB, userId)
  if (person.opted_out) return

  const cancelable = await listCancelableForRecipient(env.DB, userId)
  for (const note of cancelable) {
    if (!(await cancelNoteByOptOut(env.DB, note.id))) continue
    // Approved notes may already have a help-channel line: take it away.
    // Re-read, so a line posted by an approval a moment ago goes too.
    await dropFeedNote(env, (await getNote(env.DB, note.id)) ?? note)
  }
  await setOptedOut(env.DB, userId, true)

  const dmChannel = await openDm(env, userId)
  const text =
    cancelable.length === 0 ? M.optOutDone : fmt(M.optOutDoneN, { n: cancelable.length })
  await postMessage(env, { channel: dmChannel, text })

  // Tell the review channel too: reviewers see why the person's cards
  // vanished from the queue.
  const notice =
    cancelable.length === 0
      ? fmt(M.reviewOptOut, { user: userId })
      : fmt(M.reviewOptOutCancelled, { user: userId, n: cancelable.length })
  await postMessage(env, { channel: env.REVIEW_CHANNEL_ID, text: notice }).catch((err) =>
    console.error('opt out review notice failed', String(err))
  )

  // The notes are cancelled already, so one sender who cannot be reached must
  // not cost every sender after them their DM and card.
  for (const note of cancelable) {
    try {
      // Tell the sender, in the thread for that specific note.
      if (note.sender_ts) {
        const senderDm = await openDm(env, note.sender_id)
        const recipientName = await userDisplayMrkdwn(env, note.recipient_id)
        await postMessage(env, {
          channel: senderDm,
          text: fmt(M.optOutCancelledSender, { recipient: recipientName }),
          thread_ts: note.sender_ts,
        })
      }
      // Update the review card so the queue shows why it vanished.
      const fresh = await getNote(env.DB, note.id)
      if (fresh?.review_ts) {
        const info = await cardInfoFor(env, fresh)
        await editCard(env, fresh, cancelledCard(fresh, info))
      }
    } catch (err) {
      console.error('opt out notice failed', String(err))
    }
  }

  if (cancelable.some((n) => n.status === 'pending')) await refreshDigest(env)
  await republishHome(env, userId)
}

export async function runOptIn(env: Env, userId: string): Promise<void> {
  const { person } = await ensurePerson(env.DB, userId)
  if (!person.opted_out) return

  const tz = await userTz(env, userId)
  const late = (await nowFor(env, person)) >= localMidnightUTC(DELIVERY_DAY, tz).getTime()

  const restoredIds: number[] = []
  let restoredPending = false
  if (!late) {
    const cancelled = await listCancelledByOptOut(env.DB, userId)
    for (const note of cancelled) {
      const original: NoteStatus | null =
        note.reject_detail === 'approved' || note.reject_detail === 'pending'
          ? note.reject_detail
          : null
      if (!original) continue
      // Banned since: their notes stay off. Restoring would put a banned
      // sender's note back in the queue, or out on Christmas morning.
      const sender = await getPerson(env.DB, note.sender_id)
      if (sender?.banned) continue
      await restoreNoteAfterOptIn(env.DB, note.id, original)
      restoredIds.push(note.id)
      if (original === 'pending') restoredPending = true
    }
  }
  await setOptedOut(env.DB, userId, false)

  const dmChannel = await openDm(env, userId)
  const text = late
    ? M.optInTooLate
    : restoredIds.length === 0
      ? M.optInDone
      : fmt(M.optInDoneN, { n: restoredIds.length })
  await postMessage(env, { channel: dmChannel, text })

  const notice = late
    ? fmt(M.reviewOptInLate, { user: userId })
    : restoredIds.length === 0
      ? fmt(M.reviewOptIn, { user: userId })
      : fmt(M.reviewOptInRestored, { user: userId, n: restoredIds.length })
  await postMessage(env, { channel: env.REVIEW_CHANNEL_ID, text: notice }).catch((err) =>
    console.error('opt in review notice failed', String(err))
  )

  // Opting out rewrote each card to "cancelled" with no buttons, took the
  // help-channel line away and told the sender it was off. Undo all three,
  // or a restored pending note sits in the queue with nothing to click.
  for (const id of restoredIds) {
    try {
      const fresh = await getNote(env.DB, id)
      if (!fresh) continue
      if (fresh.review_ts) {
        const info = await cardInfoFor(env, fresh)
        const card = fresh.status === 'approved' ? approvedCard(fresh, info) : pendingCard(fresh, info)
        await editCard(env, fresh, card)
      }
      if (fresh.status === 'approved' && !fresh.feed_ts) await postFeedNote(env, fresh)
      if (fresh.sender_ts) {
        const senderDm = await openDm(env, fresh.sender_id)
        const recipientName = await userDisplayMrkdwn(env, fresh.recipient_id)
        await postMessage(env, {
          channel: senderDm,
          text: fmt(M.optInRestoredSender, { recipient: recipientName }),
          thread_ts: fresh.sender_ts,
        })
      }
    } catch (err) {
      console.error('opt in restore failed', String(err))
    }
  }

  if (restoredPending) await refreshDigest(env)
  await republishHome(env, userId)
}
