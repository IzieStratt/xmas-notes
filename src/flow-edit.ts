// Flow: edit. The sender can rewrite a note they have already sent in, as
// long as it has not gone out: same people, same deadline as withdrawing.
// Only the words change. The recipient, anonymity and pictures stay.
//
// The rule that matters: an edited note is reviewed again. One conditional
// write swaps the text and puts the note back to pending with the earlier
// review cleared (see editNoteBody), then the note takes the normal review
// path, Hack Club AI first pass included. The cards that showed the old text
// lose their buttons, and a click on one that is somehow still live is
// refused by the body tag its buttons carry (see blockStaleCard).

import { context, input, modal, richTextInput, section } from './blocks'
import { editedCard } from './cards'
import type { Env } from './config'
import { logDebug } from './debug'
import { nowFor } from './demo'
import { refreshDigest } from './digest'
import { dropFeedNote } from './feed'
import { BODY_MAX, cardInfoFor, postToReview } from './flow-send'
import { editClosedReason, editable, republishHome, withdrawable } from './home'
import { M, fmt } from './messages'
import {
  clearReviewDms,
  editNoteBody,
  getNote,
  listReviewDms,
  releaseEditMarker,
  type Note,
  type ReviewDm,
} from './notes'
import { ensurePerson } from './people'
import { isPhantomReview } from './phantom'
import { markdownToRichText, richTextInputValue } from './richtext'
import { deleteMessage, openView, updateMessage } from './slack'
import { withdrawDeadline } from './time'
import { userDisplayMrkdwn, userTz } from './users'

function closedView(copy: string): Record<string, unknown> {
  return modal({
    callback_id: 'edit_closed',
    title: M.editModalTitle,
    close: M.close,
    blocks: [section(copy)],
  })
}

// The same composer as the write modal, holding the note as it stands. The
// stored markdown goes back in as plain text, so what is saved again is
// exactly what was there plus whatever the sender changed.
export function editModal(note: Note, recipientName: string): Record<string, unknown> {
  return modal({
    callback_id: 'edit_note',
    title: M.editModalTitle,
    submit: M.editSubmit,
    close: M.cancel,
    private_metadata: String(note.id),
    blocks: [
      // Already escaped or a live mention by the caller.
      section(fmt(M.editIntro, { recipient: recipientName })),
      input({
        block_id: 'block_body',
        label: M.bodyLabel,
        element: richTextInput({
          action_id: 'body',
          placeholder: M.bodyPlaceholder,
          min_lines: 5,
          max_lines: 16,
          initial_value: markdownToRichText(note.body),
        }),
      }),
      context(M.editHint),
    ],
  })
}

// Why this note cannot be edited right now, or null when it can. Checked when
// the modal opens and again when it is submitted; the write itself re-checks
// the parts that can change in between.
export async function editRefusal(env: Env, note: Note): Promise<string | null> {
  if (!withdrawable(note) || note.bulk_group || note.demo === 1) return M.errEditState
  // No card yet: its first review pass, or an earlier edit, is still running.
  if (!editable(note)) return M.errEditBusy
  const { person } = await ensurePerson(env.DB, note.sender_id)
  const closed = await editClosedReason(env, person)
  if (closed) return closed
  // The withdraw deadline: an hour before the recipient's midnight.
  const tz = await userTz(env, note.recipient_id)
  if ((await nowFor(env, person)) >= withdrawDeadline(tz).getTime()) return M.errEditTooLate
  return null
}

export async function openEditModal(
  env: Env,
  userId: string,
  noteId: number,
  triggerId?: string
): Promise<void> {
  const note = await getNote(env.DB, noteId)
  // Only the sender can edit their own note, even if an id is guessed.
  if (!note || note.sender_id !== userId) return
  const refusal = await editRefusal(env, note)
  if (refusal) {
    await openView(env, userId, closedView(refusal), triggerId)
    return
  }
  const recipientName = await userDisplayMrkdwn(env, note.recipient_id)
  await openView(env, userId, editModal(note, recipientName), triggerId)
}

export async function submitEdit(
  env: Env,
  payload: any,
  ctx: ExecutionContext
): Promise<Record<string, unknown>> {
  const userId: string = payload.user.id
  const noteId = Number(payload.view.private_metadata)
  const note = await getNote(env.DB, noteId)
  // Someone else's note is not a note they can edit.
  if (note && note.sender_id !== userId) return {}
  const refusal = note ? await editRefusal(env, note) : M.errEditState
  if (!note || refusal) {
    return { response_action: 'update', view: closedView(refusal ?? M.errEditState) }
  }

  // Same reading and the same limits as a new note.
  const body = richTextInputValue(payload.view.state?.values?.block_body?.body).trim()
  let problem: string | null = null
  if (body.length === 0) problem = M.errEmpty
  else if (body.length > BODY_MAX) problem = M.errTooLong
  else if (isPhantomReview(body)) problem = M.errEditPhantom
  if (problem) return { response_action: 'errors', errors: { block_body: problem } }

  // Nothing changed: nothing to review again.
  if (body === note.body) return {}

  // The old cards, read before the write forgets where they are.
  const copies = await listReviewDms(env.DB, noteId).catch(() => [] as ReviewDm[])

  // The write is the decision point. Approved, delivered, withdrawn or edited
  // from another window in the moment since the check: it changes nothing,
  // and the sender is told the note can no longer be edited.
  let edited: boolean
  try {
    edited = await editNoteBody(env.DB, noteId, userId, note.body, body)
  } catch (err) {
    console.error('edit note failed', String(err))
    await logDebug(env.DB, 'edit note failed', `note ${noteId} ${String(err)}`).catch(() => {})
    return { response_action: 'errors', errors: { block_body: M.errDbBusy } }
  }
  if (!edited) {
    ctx.waitUntil(republishHome(env, userId).catch(() => {}))
    return { response_action: 'update', view: closedView(M.errEditState) }
  }

  ctx.waitUntil(runEdit(env, note, copies))
  return {}
}

// Take the buttons off every card that shows the old text. The channel card
// stays as a record of what was there; a redacted status line is simply
// removed, the new pass posts its own. Best effort: a card that cannot be
// changed is deleted, and one that survives both is still refused when
// clicked, because its buttons carry the old text's tag.
async function retireCards(env: Env, old: Note, copies: ReviewDm[]): Promise<void> {
  const blocks = editedCard(old, await cardInfoFor(env, old))
  const retire = async (channel: string, ts: string) => {
    try {
      await updateMessage(env, channel, ts, { text: M.cardEdited, blocks })
    } catch (err) {
      console.error('edited card update failed', String(err))
      await deleteMessage(env, channel, ts).catch(() => {})
    }
  }
  if (old.review_ts) {
    const channel = old.review_channel ?? env.REVIEW_CHANNEL_ID
    if (old.review_redacted === 1) await deleteMessage(env, channel, old.review_ts).catch(() => {})
    else await retire(channel, old.review_ts)
  }
  for (const copy of copies) await retire(copy.channel, copy.ts)
}

// Everything after the write. `old` is the note as it was before the edit.
async function runEdit(env: Env, old: Note, copies: ReviewDm[]): Promise<void> {
  try {
    await clearReviewDms(env.DB, old.id).catch(() => {})
    await retireCards(env, old, copies).catch((err) =>
      console.error('retire edited cards failed', String(err))
    )
    // It was approved and no longer is, so the help-channel line goes too.
    if (old.status === 'approved') await dropFeedNote(env, old)
    // The normal path from here: AI first pass, the sender's DM, a fresh
    // card, the digest and the sender's home tab.
    await postToReview(env, old.id)
  } catch (err) {
    console.error('edit re-review failed', String(err))
    await logDebug(env.DB, 'edit re-review failed', `note ${old.id} ${String(err)}`).catch(() => {})
  } finally {
    // Still holding the marker means no new card went up. Let it go so the
    // cron's missing-card repair posts one, and bring the digest and the home
    // tab up to date ourselves.
    const stranded = await releaseEditMarker(env.DB, old.id).catch(() => false)
    if (stranded) {
      await refreshDigest(env).catch(() => {})
      await republishHome(env, old.sender_id).catch(() => {})
    }
  }
}
