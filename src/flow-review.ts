// Flow: review. Approve, reject (modal with three reasons), retract, and
// "read the whole thing". Every decision DMs the sender in the thread under
// their "on its way" message, and the sender is never told which reviewer
// decided anything.

import {
  modal,
  plainTextInput,
  radio,
  section,
  input,
  type Block,
} from './blocks'
import {
  approvedCard,
  bodyTag,
  cancelledCard,
  parseReviewValue,
  heldCard,
  pendingCard,
  rejectedCard,
  withdrawnCard,
} from './cards'
import { dropFeedNote, postFeedNote } from './feed'
import { cardInfoFor, postCardToReview } from './flow-send'
import { deleteImagesForNotes } from './images'
import { escapeNames } from './escape'
import { refreshDigest } from './digest'
import { republishHome } from './home'
import { M, fmt } from './messages'
import {
  EDIT_MARKER,
  clearReviewDms,
  getNote,
  listReviewDms,
  returnNoteToManual,
  rejectNote,
  approveNote,
  retractToPending,
  setCardDirty,
  type Note,
} from './notes'
import { ensurePerson, getPerson } from './people'
import { chunkText, renderBody } from './render'
import { canReview } from './roles'
import { openDm, openView, postEphemeral, postMessage, updateMessage } from './slack'
import { userDisplayMrkdwn } from './users'
import type { Env } from './config'

async function guardReviewer(env: Env, actorId: string): Promise<boolean> {
  const { person } = await ensurePerson(env.DB, actorId)
  if (await canReview(env, person)) return true
  await postEphemeral(env, env.REVIEW_CHANNEL_ID, actorId, M.errNotReviewer).catch(() => {})
  return false
}

// Bulk notes are reviewed by someone other than the uploader. A single note
// sent by hand can still be approved by the person who wrote it.
async function blockBulkSelfReview(env: Env, actorId: string, note: Note): Promise<boolean> {
  if (note.bulk !== 1 || note.sender_id !== actorId) return false
  await postEphemeral(env, env.REVIEW_CHANNEL_ID, actorId, M.errSelfBulkReview).catch(() => {})
  return true
}

async function cardText(env: Env, note: Note): Promise<string> {
  const info = await cardInfoFor(env, note)
  return fmt(M.reviewNoteLine, { n: info.n, cap: info.cap, recipient: info.recipientName })
}

function reviewStatus(note: Note): string {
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

// Updates the channel card (or its redacted status line) and every reviewer
// DM holding a copy of the same card.
export async function editCard(env: Env, note: Note, blocks: Block[]): Promise<void> {
  const text = await cardText(env, note)
  let copiesOk = true
  try {
    if (note.review_ts) {
      const channel = note.review_channel ?? env.REVIEW_CHANNEL_ID
      if (note.review_redacted === 1) {
        // Never put the card itself in the channel here: the recipient reads it.
        const status = reviewStatus(note)
        await updateMessage(env, channel, note.review_ts, {
          text: note.reviewer_id
            ? fmt(M.reviewRequestedNotice, { reviewer: note.reviewer_id, status })
            : fmt(M.reviewDmNotice, { status }),
        })
      } else {
        await updateMessage(env, channel, note.review_ts, { text, blocks })
      }
    }
  } catch (err) {
    await setCardDirty(env.DB, note.id, true)
    throw err
  }

  const copies = await listReviewDms(env.DB, note.id)
  for (const copy of copies) {
    try {
      await updateMessage(env, copy.channel, copy.ts, { text, blocks })
    } catch (err) {
      copiesOk = false
      console.error('review dm update failed', String(err))
    }
  }
  // Not on 'cancelled': opting back in restores the note, and its copies
  // must still be there to get their buttons back.
  if (['sent', 'rejected', 'withdrawn', 'held'].includes(note.status)) {
    await clearReviewDms(env.DB, note.id).catch(() => {})
  }
  await setCardDirty(env.DB, note.id, !copiesOk)
}

// The blocks a dirty card should be showing for the note's current status.
export async function repairCardBlocks(env: Env, note: Note): Promise<Block[]> {
  const info = await cardInfoFor(env, note)
  switch (note.status) {
    case 'approved':
      return approvedCard(note, info)
    case 'rejected':
      return rejectedCard(note, info)
    case 'held':
      return heldCard(note, info)
    case 'withdrawn':
      return withdrawnCard(note, info)
    case 'cancelled':
      return cancelledCard(note, info)
    default:
      return pendingCard(note, info)
  }
}

// What the reviewer was looking at when they clicked: the body tag on the
// card's button and the channel the card is in.
export interface SeenCard {
  tag?: string
  channel?: string
}

// A sender can edit a note that already has a card. The decision must be on
// the text as it is now: a card that still shows the old text (its tag no
// longer matches), or any card while the edit is still being re-posted, is
// refused and the reviewer is told why.
async function blockStaleCard(
  env: Env,
  actorId: string,
  note: Note,
  seen?: SeenCard
): Promise<boolean> {
  const stale =
    note.review_ts === EDIT_MARKER || (!!seen?.tag && seen.tag !== bodyTag(note.body))
  if (!stale) return false
  await postEphemeral(env, seen?.channel ?? env.REVIEW_CHANNEL_ID, actorId, M.errCardStale).catch(
    () => {}
  )
  return true
}

// --- approve ---

export async function runApprove(
  env: Env,
  actorId: string,
  noteId: number,
  seen?: SeenCard
): Promise<void> {
  if (!(await guardReviewer(env, actorId))) return
  const note = await getNote(env.DB, noteId)
  if (!note || note.status !== 'pending') return
  if (await blockBulkSelfReview(env, actorId, note)) return
  if (await blockStaleCard(env, actorId, note, seen)) return
  // A second click, or a withdrawal that landed first, stops here. So does an
  // edit: the write only applies to the text that was just checked.
  if (!(await approveNote(env.DB, noteId, actorId, note.body))) return
  const fresh = await getNote(env.DB, noteId)
  if (!fresh) return
  // The note is approved whatever happens next: a card or DM that fails must
  // not cost it the feed line, the digest and the sender's home tab.
  try {
    await editCard(env, fresh, approvedCard(fresh, await cardInfoFor(env, fresh)))
  } catch (err) {
    console.error('approved card failed', String(err))
  }

  // The sender is told, in the right thread, with no reviewer named -
  // unless they opted out, which means no DMs from the bot at all.
  const senderPerson = await getPerson(env.DB, fresh.sender_id)
  if (fresh.sender_ts && !senderPerson?.opted_out) {
    try {
      const dmChannel = await openDm(env, fresh.sender_id)
      const recipientName = await userDisplayMrkdwn(env, fresh.recipient_id)
      await postMessage(env, {
        channel: dmChannel,
        text: fmt(M.senderApproved, { recipient: recipientName }),
        thread_ts: fresh.sender_ts,
      })
    } catch (err) {
      console.error('approved dm failed', String(err))
    }
  }

  // The help channel gets a spoiler-free line, revealed on delivery day.
  await postFeedNote(env, fresh)

  await refreshDigest(env)
  await republishHome(env, fresh.sender_id)
}

// --- reject ---

// `tag` is the body tag from the card that was clicked; it rides along so the
// rejection lands only on the text that card showed.
export function rejectModal(noteId: number, tag?: string): Record<string, unknown> {
  return modal({
    callback_id: 'reject_reason',
    title: M.rejectModalTitle,
    submit: M.rejectSubmit,
    close: M.cancel,
    private_metadata: tag ? `${noteId}:${tag}` : String(noteId),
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

export async function openRejectModal(
  env: Env,
  userId: string,
  noteId: number,
  triggerId?: string,
  tag?: string
): Promise<void> {
  await openView(env, userId, rejectModal(noteId, tag), triggerId)
}

export async function submitReject(
  env: Env,
  payload: any,
  ctx: ExecutionContext
): Promise<{ response_action: 'errors'; errors: Record<string, string> } | Record<string, never>> {
  const { noteId, tag } = parseReviewValue(payload.view.private_metadata)
  const values = payload.view.state.values ?? {}
  const reason: string = values.block_reject_reason?.reason?.selected_option?.value ?? ''
  const detail: string = (values.block_reject_other?.other?.value ?? '').trim()

  const errors: Record<string, string> = {}
  if (!reason) errors.block_reject_reason = M.errRejectReason
  if (reason === M.rejectReasonOther && !detail) errors.block_reject_other = M.errRejectDetail
  if (Object.keys(errors).length > 0) return { response_action: 'errors', errors }

  const actorId: string = payload.user.id
  ctx.waitUntil(
    runReject(env, actorId, noteId, reason, detail, { tag }).catch((err) =>
      console.error('reject failed', String(err))
    )
  )
  return {}
}

export async function runReject(
  env: Env,
  actorId: string,
  noteId: number,
  reason: string,
  detail: string,
  seen?: SeenCard
): Promise<void> {
  if (!(await guardReviewer(env, actorId))) return
  const note = await getNote(env.DB, noteId)
  if (!note || note.status !== 'pending') return
  if (await blockBulkSelfReview(env, actorId, note)) return
  if (await blockStaleCard(env, actorId, note, seen)) return
  const rejected = await rejectNote(env.DB, noteId, {
    by: actorId,
    reason,
    detail: reason === M.rejectReasonOther ? detail : null,
    pendingOnly: true,
    seenBody: note.body,
  })
  if (!rejected) return

  // Rejected content does not sit in storage: drop the images before the card
  // is rebuilt, so the card no longer carries them either.
  await deleteImagesForNotes(env, [noteId]).catch((err) =>
    console.error('rejected image cleanup failed', String(err))
  )

  // Sender DM, reason only, no note copy, in the right thread - skipped
  // when they opted out (opted out means no DMs from us).
  const senderPerson = await getPerson(env.DB, note.sender_id)
  if (note.sender_ts && !senderPerson?.opted_out) {
    try {
      const dmChannel = await openDm(env, note.sender_id)
      const recipientName = await userDisplayMrkdwn(env, note.recipient_id)
      const text =
        reason === M.rejectReasonOther
          ? fmt(M.senderRejectedOther, { recipient: recipientName, detail: escapeNames(detail) })
          : fmt(M.senderRejected, { recipient: recipientName, reason })
      await postMessage(env, { channel: dmChannel, text, thread_ts: note.sender_ts })
    } catch (err) {
      // The card still has to lose its buttons.
      console.error('rejected dm failed', String(err))
    }
  }

  const fresh = await getNote(env.DB, noteId)
  if (fresh) await editCard(env, fresh, rejectedCard(fresh, await cardInfoFor(env, fresh)))
  await refreshDigest(env)
  await republishHome(env, note.sender_id)
}

// --- retract ---

export function retractModal(noteId: number): Record<string, unknown> {
  return modal({
    callback_id: 'retract',
    title: M.retractModalTitle,
    submit: M.retractSubmit,
    close: M.cancel,
    private_metadata: String(noteId),
    blocks: [
      input({
        block_id: 'block_retract_reason',
        label: M.retractReasonLabel,
        element: plainTextInput({
          action_id: 'reason',
          placeholder: M.retractReasonPlaceholder,
          multiline: true,
        }),
      }),
    ],
  })
}

export async function openRetractModal(
  env: Env,
  userId: string,
  noteId: number,
  triggerId?: string
): Promise<void> {
  await openView(env, userId, retractModal(noteId), triggerId)
}

export async function submitRetract(
  env: Env,
  payload: any,
  ctx: ExecutionContext
): Promise<{ response_action: 'errors'; errors: Record<string, string> } | Record<string, never>> {
  const noteId = Number(payload.view.private_metadata)
  const values = payload.view.state.values ?? {}
  const reason: string = (values.block_retract_reason?.reason?.value ?? '').trim()
  if (!reason) {
    return { response_action: 'errors', errors: { block_retract_reason: M.errRetractReason } }
  }
  const actorId: string = payload.user.id
  ctx.waitUntil(
    runRetract(env, actorId, noteId, reason).catch((err) =>
      console.error('retract failed', String(err))
    )
  )
  return {}
}

export async function runRetract(env: Env, actorId: string, noteId: number, reason: string): Promise<void> {
  if (!(await guardReviewer(env, actorId))) return
  const note = await getNote(env.DB, noteId)
  if (!note || note.status !== 'approved') return
  if (await blockBulkSelfReview(env, actorId, note)) return
  if (!(await retractToPending(env.DB, noteId))) return
  const fresh = await getNote(env.DB, noteId)
  if (!fresh) return
  await editCard(
    env,
    fresh,
    pendingCard(fresh, await cardInfoFor(env, fresh), {
      by: `<@${actorId}>`,
      // pendingCard escapes it: escaping here too printed "&amp;amp;".
      reason,
    })
  )
  // Approval is gone, so the help-channel line goes too.
  await dropFeedNote(env, fresh)
  await refreshDigest(env)
  await republishHome(env, fresh.sender_id)
}


// The sender can ask for a human review when Hack Club AI auto-rejected their
// note. The button stays on the sender's rejection DM; reviewers never see a
// "return to manual review" button (they have Retract on approved cards).
export async function runSenderRequestReview(env: Env, actorId: string, noteId: number): Promise<void> {
  const note = await getNote(env.DB, noteId)
  if (!note) return
  if (note.sender_id !== actorId) return
  if (note.status !== 'rejected') return
  if (note.reviewed_by !== 'ai' && note.ai_decision !== 'rejected') return
  if (!(await returnNoteToManual(env.DB, note.id))) return
  const fresh = await getNote(env.DB, note.id)
  if (!fresh) return
  try {
    if (fresh.review_ts) {
      await editCard(env, fresh, pendingCard(fresh, await cardInfoFor(env, fresh)))
    } else {
      await postCardToReview(env, fresh)
    }
  } catch (err) {
    console.error('sender review request card failed', String(err))
  }
  try {
    const senderPerson = await getPerson(env.DB, fresh.sender_id)
    if (!senderPerson?.opted_out) {
      const dm = await openDm(env, fresh.sender_id)
      const recipientName = await userDisplayMrkdwn(env, fresh.recipient_id)
      await postMessage(env, {
        channel: dm,
        text: fmt(M.senderReviewRequested, { recipient: recipientName }),
      })
    }
  } catch (err) {
    console.error('sender review request dm failed', String(err))
  }
  await refreshDigest(env)
  await republishHome(env, fresh.sender_id)
}
