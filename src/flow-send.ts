// Flow: send a note. Modal, validation (one copy per failure), insert,
// the "on its way" DM with its stored ts, then the review card.

import { approvedCard, pendingCard, rejectedCard, reviewStatus } from './cards'
import type { Env } from './config'
import { logDebug } from './debug'
import { demoLog, demoState, inDemo, virtualNow } from './demo'
import { escapeBody, escapeNames, snippet } from './escape'
import { refreshDigest } from './digest'
import {
  fileInput,
  input,
  modal,
  radio,
  richTextInput,
  section,
  context,
  actions,
  button,
  usersSelect,
  type Block,
} from './blocks'
import { M, fmt } from './messages'
import { reviewBody } from './ai'
import { richTextInputValue } from './richtext'
import {
  addReviewDm,
  approveNote,
  countCaps,
  countPair,
  countRecipientTotal,
  getNote,
  insertNote,
  rejectNote,
  setReviewRedacted,
  clearRequestedReviewer,
  setNoteAi,
  setRequestedReviewer,
  setReviewTs,
  setSendAt,
  setSenderTs,
  type Note,
} from './notes'
import { claimAiPrompt, ensurePerson, getPerson, setAiOptIn } from './people'
import { canReview, isOwner, isReviewer, listReviewers } from './roles'
import { republishHome, submissionsGate } from './home'
import { allSettings, getNumberSetting, isOn } from './settings'
import { inviteToChannel, openDm, openView, postMessage, updateMessage } from './slack'
import {
  ImageError,
  MAX_IMAGES_PER_NOTE,
  deleteImagesForNotes,
  fetchSlackImage,
  imageUrlsForNote,
  imagesAvailable,
  parseImageFiles,
  saveImageForNote,
} from './images'
import { isPhantomReview, sendPhantomExplainer } from './phantom'
import { postFeedNote } from './feed'
import { resolveRecipient, userDisplayMrkdwn } from './users'

export const BODY_MAX = 2000

const ANON_OPTION = '1'

// Admins, the owner and review-channel members. Someone who has never opened
// the app has no people row yet and can still be a reviewer.
export async function reviewsNotes(env: Env, userId: string): Promise<boolean> {
  const person = await getPerson(env.DB, userId)
  if (person) return canReview(env, person)
  return isOwner(env, userId) || (await isReviewer(env, userId))
}

// Why a requested reviewer is refused, or null when they are fine. The
// sender may pick themselves; the recipient is never allowed, or they would
// read their own surprise.
export async function requestedReviewerError(
  env: Env,
  senderId: string,
  reviewerId: string,
  recipientId: string | null
): Promise<string | null> {
  if (recipientId && reviewerId === recipientId) return M.errReviewerIsRecipient
  if (reviewerId === senderId) return null
  if (!/^[UW][A-Z0-9]{8,}$/.test(reviewerId)) return M.errReviewerNotReviewer
  const ok = await reviewsNotes(env, reviewerId).catch(() => false)
  return ok ? null : M.errReviewerNotReviewer
}

export async function writeModal(
  env: Env,
  userId: string,
  recipientId?: string
): Promise<Record<string, unknown>> {
  const [settings, demo, imagesOk, canPickReviewer] = await Promise.all([
    allSettings(env.DB),
    demoState(env),
    imagesAvailable(env),
    reviewsNotes(env, userId).catch(() => false),
  ])
  const blocks: Block[] = [
    input({
      block_id: 'block_recipient',
      label: M.recipientLabel,
      element: usersSelect({
        action_id: 'recipient',
        placeholder: M.recipientPlaceholder,
        initial_user: recipientId,
      }),
    }),
    input({
      block_id: 'block_body',
      label: M.bodyLabel,
      element: richTextInput({
        action_id: 'body',
        placeholder: M.bodyPlaceholder,
        min_lines: 5,
        max_lines: 16,
      }),
    }),
  ]
  if (imagesOk) {
    blocks.push(
      input({
        block_id: 'block_image',
        label: M.imageLabel,
        hint: M.imageHint,
        optional: true,
        element: fileInput({
          action_id: 'image',
          max_files: MAX_IMAGES_PER_NOTE,
          filetypes: ['jpg', 'png', 'gif', 'webp'],
        }),
      })
    )
  }

  // The checkbox only exists when the admin allows anonymous notes; a switch
  // that is off should not even be on screen.
  if (isOn(settings.allow_anonymous)) {
    blocks.push(
      input({
        block_id: 'block_anon',
        label: M.anonLabel,
        hint: M.anonHint,
        // Optional, or Slack refuses to submit until the box is ticked, which
        // reads as "fill the required field" on a box the sender meant to
        // leave empty.
        optional: true,
        element: {
          // Slack's element type is 'checkboxes' (plural): a singular
          // 'checkbox' makes views.open fail with invalid_arguments and the
          // modal never appears.
          type: 'checkboxes',
          action_id: 'anon',
          options: [
            { text: { type: 'plain_text', text: M.anonLabel, emoji: true }, value: ANON_OPTION },
          ],
        },
      })
    )
  }

  // Admins and reviewers can choose who reviews their note. Optional: left
  // empty, it goes the usual way.
  if (!demo.on && canPickReviewer) {
    blocks.push(
      input({
        block_id: 'block_reviewer',
        label: M.reviewerPickLabel,
        hint: M.reviewerPickHint,
        optional: true,
        element: usersSelect({
          action_id: 'reviewer',
          placeholder: M.reviewerPickPlaceholder,
        }),
      })
    )
  }

  // Kinds are a demo-only flourish: the real event stays one kind of note.
  if (demo.on) {
    blocks.push(
      input({
        block_id: 'block_kind',
        label: M.kindLabel,
        optional: true,
        element: radio({
          action_id: 'kind',
          options: [
            { text: M.kindMerry, value: 'merry' },
            { text: M.kindThanks, value: 'thanks' },
            { text: M.kindCheer, value: 'cheer' },
          ],
          initial: 'merry',
        }),
      })
    )
  }

  return modal({
    callback_id: 'write_note',
    title: M.writeModalTitle,
    submit: M.writeSubmit,
    close: M.cancel,
    blocks,
  })
}

export async function openWriteModal(
  env: Env,
  userId: string,
  triggerId?: string,
  recipientId?: string
): Promise<void> {
  await openView(env, userId, await writeModal(env, userId, recipientId), triggerId)
}

type Errors = Record<string, string>

// Slack has moved these values between keys across element versions (and the
// rich text composer is newer still), so read generically: every field in the
// entry is inspected for the shape we need rather than trusting one key name.
// `type` is the element discriminator, never content, so it is skipped.
// Never logs the value itself: note bodies are private, only the shape is.
function contentValues(entry: unknown): unknown[] {
  if (!entry || typeof entry !== 'object') return [entry]
  return Object.entries(entry as Record<string, unknown>)
    .filter(([key]) => key !== 'type')
    .map(([, value]) => value)
}

// A picked user: the first string that is a Slack user id.
function pickUserId(entry: unknown): string {
  const values = contentValues(entry)
  const id = values.find((v) => typeof v === 'string' && /^[UW][A-Z0-9]{8,}$/.test(v))
  if (typeof id === 'string') return id
  // Older clients may still send free text; pass it through for resolution.
  const text = values.find((v) => typeof v === 'string' && v.trim().length > 0)
  return typeof text === 'string' ? text : ''
}

// The note itself: the first value that converts to readable text.
function pickBody(entry: unknown): string {
  return richTextInputValue(entry)
}

// block_id -> action_id -> which keys Slack actually sent, for debug_log.
function shapeOf(values: Record<string, any>): string {
  const out: Record<string, Record<string, string[]>> = {}
  for (const [blockId, actions] of Object.entries(values ?? {})) {
    out[blockId] = {}
    for (const [actionId, entry] of Object.entries(actions ?? {})) {
      out[blockId][actionId] =
        entry && typeof entry === 'object' ? Object.keys(entry) : [typeof entry]
    }
  }
  return JSON.stringify(out)
}

// Validation runs synchronously so Slack gets response_action errors; every
// Slack call on the success path runs in ctx.waitUntil.
export async function submitWrite(
  env: Env,
  payload: any,
  ctx: ExecutionContext
): Promise<
  | { response_action: 'errors'; errors: Errors }
  | { response_action: 'update'; view: Record<string, unknown> }
  | Record<string, never>
> {
  const userId: string = payload.user.id
  const values = payload.view.state.values ?? {}
  // The recipient field is a user picker, so Slack hands back an id; the
  // free-text path stays as a fallback for anything typed by older clients.
  const recipientInput = pickUserId(values.block_recipient?.recipient)
  // The body is a rich text composer: Slack returns a rich text object which
  // is flattened to markdown before validation, so the cap counts what is
  // actually stored.
  const bodyRaw = pickBody(values.block_body?.body)
  const anonRequested: boolean = (values.block_anon?.anon?.selected_options ?? []).length > 0
  const kind: string | null = values.block_kind?.kind?.selected_option?.value ?? null
  const imageRefs = parseImageFiles(values.block_image?.image)

  const errors: Errors = {}
  const settingsPromise = allSettings(env.DB)
  const body = bodyRaw.trim()
  const phantom = isPhantomReview(body)
  // Start downloading any attached images while the rest of the validation
  // runs; Slack only gives us 3 seconds to answer the submission.
  const imageFetchPromise =
    imageRefs.length > 0 && imageRefs.length <= MAX_IMAGES_PER_NOTE
      ? Promise.all(imageRefs.map((ref) => fetchSlackImage(env, ref))).then(
          (images) => ({ ok: true as const, images }),
          (err) => ({ ok: false as const, err })
        )
      : null

  // Recipient first: the rehearsal example needs it, and self-notes are never
  // allowed. The event gate comes after, so a rehearsal is possible while the
  // real event is closed or paused.
  let recipientId: string | null = await resolveRecipient(env, recipientInput)
  if (recipientId === userId) {
    errors.block_recipient = M.errSelf
    recipientId = null
  } else if (!recipientId) {
    errors.block_recipient = M.errRecipientNotFound
  }

  // A requested reviewer only counts when the sender can review: the field is
  // only shown to them, and anything else in the payload is ignored.
  const reviewerInput = pickUserId(values.block_reviewer?.reviewer)
  let requestedReviewer: string | null = null
  if (reviewerInput && (await reviewsNotes(env, userId).catch(() => false))) {
    const problem = await requestedReviewerError(env, userId, reviewerInput, recipientId)
    if (problem) errors.block_reviewer = problem
    else requestedReviewer = reviewerInput
  }

  if (body.length === 0) errors.block_body = M.errEmpty
  else if (body.length > BODY_MAX) errors.block_body = M.errTooLong
  if (imageRefs.length > MAX_IMAGES_PER_NOTE) {
    errors.block_image = fmt(M.errImageCount, { max: MAX_IMAGES_PER_NOTE })
  }

  const settings = await settingsPromise

  // Phantom review: a rehearsal, explained in DMs. Nothing is stored, so it
  // is allowed to run even outside the event window.
  if (Object.keys(errors).length === 0 && phantom) {
    ctx.waitUntil(
      sendPhantomExplainer(
        env,
        userId,
        recipientId as string,
        body,
        anonRequested && isOn(settings.allow_anonymous)
      ).catch((err) =>
        console.error('phantom explainer failed', String(err))
      )
    )
    return {}
  }

  if (Object.keys(errors).length > 0) {
    ctx.waitUntil(
      logDebug(
        env.DB,
        'submit write',
        `shape=${shapeOf(values)} errs=${Object.keys(errors).join(',')} rec=${recipientInput ? 'id' : 'empty'} body=${bodyRaw.length}`
      ).catch(() => {})
    )
    return { response_action: 'errors', errors }
  }

  // 1. the event gate: start time, pause, close time, sender allow-list
  const { person: sender } = await ensurePerson(env.DB, userId)
  const gate = await submissionsGate(env, sender)
  if (!gate.open) errors.block_recipient = gate.reason

  // 2. sender banned (and opted out: the switch is for everything)
  if (!errors.block_recipient) {
    if (sender.banned) errors.block_recipient = M.errSenderBanned
    else if (sender.opted_out) errors.block_recipient = M.errSenderOptedOut
  }

  // recipients who opted out are off limits too
  if (recipientId && !errors.block_recipient) {
    const recipient = await getPerson(env.DB, recipientId)
    if (recipient?.opted_out) {
      errors.block_recipient = fmt(M.errRecipientOptedOut, {
        recipient: await userDisplayMrkdwn(env, recipientId),
      })
      recipientId = null
    }
  }

  // 7 + 8 + 9. caps: pair, sender, recipient postbox
  if (recipientId && !errors.block_recipient) {
    const [capPair, capSender, capRecipient, pair, sent, held] = await Promise.all([
      getNumberSetting(env.DB, 'cap_pair'),
      getNumberSetting(env.DB, 'cap_sender'),
      getNumberSetting(env.DB, 'cap_recipient'),
      countPair(env.DB, userId, recipientId),
      countCaps(env.DB, 'sender', userId),
      countCaps(env.DB, 'recipient', recipientId),
    ])
    if (pair >= capPair) {
      errors.block_recipient = fmt(M.errPairCap, {
        n: pair,
        recipient: await userDisplayMrkdwn(env, recipientId),
        cap: capPair,
      })
    } else if (sent >= capSender) {
      errors.block_recipient = fmt(M.errSenderCap, { cap: capSender })
    } else if (held >= capRecipient) {
      errors.block_recipient = fmt(M.errRecipientCap, {
        recipient: await userDisplayMrkdwn(env, recipientId),
        cap: capRecipient,
      })
    }
  }

  // Use the already-starting image downloads so a wrong type or oversized file
  // comes back as a modal error on the image block before anything is stored.
  let images: { mime: string; bytes: Uint8Array }[] = []
  if (imageFetchPromise) {
    const result = await imageFetchPromise
    if (result.ok) images = result.images
    else {
      const err = result.err
      if (err instanceof ImageError) errors.block_image = err.message
      else {
        console.error('image fetch failed', String(err))
        errors.block_image = M.errImageFailed
      }
    }
  }

  if (Object.keys(errors).length > 0) {
    ctx.waitUntil(
      logDebug(
        env.DB,
        'submit write',
        `shape=${shapeOf(values)} errs=${Object.keys(errors).join(',')} rec=${recipientInput ? 'id' : 'empty'} body=${bodyRaw.length} images=${imageRefs.length}`
      ).catch(() => {})
    )
    return { response_action: 'errors', errors }
  }

  // The admin switch can turn anonymous sending off for the whole workspace.
  const anon = anonRequested && isOn(settings.allow_anonymous)

  // Accepted: record what Slack sent so a later complaint can be traced.
  ctx.waitUntil(
    logDebug(
      env.DB,
      'submit write',
      `shape=${shapeOf(values)} ok=1 rec=${recipientInput ? 'id' : 'empty'} body=${body.length} images=${imageRefs.length}`
    ).catch(() => {})
  )

  // Phantom review: a rehearsal, explained in DMs. Nothing is stored.
  if (isPhantomReview(body)) {
    ctx.waitUntil(
      sendPhantomExplainer(env, userId, recipientId as string, body, anon).catch((err) =>
        console.error('phantom explainer failed', String(err))
      )
    )
    return {}
  }

  // Success: insert pending, then DM + review card off the request.
  let noteId: number
  try {
    noteId = await insertNote(env.DB, {
    sender_id: userId,
    recipient_id: recipientId as string,
    body,
    anonymous: anon,
      kind,
      demo: await inDemo(env, sender),
    })
  } catch (err) {
    console.error('insert note failed', String(err))
    await logDebug(env.DB, 'insert note failed', String(err)).catch(() => {})
    return { response_action: 'errors', errors: { block_body: M.errDbBusy } }
  }

  // Store the images against the note. If that fails, roll the note back so
  // the sender can retry from the still-open modal instead of losing the note.
  if (images.length > 0) {
    try {
      for (const image of images) await saveImageForNote(env, noteId, image)
    } catch (err) {
      console.error('save images failed', String(err))
      await logDebug(env.DB, 'save images failed', `note ${noteId} ${String(err)}`).catch(() => {})
      await deleteImagesForNotes(env, [noteId]).catch(() => {})
      await env.DB
        .prepare("DELETE FROM notes WHERE id = ?1 AND status = 'pending'")
        .bind(noteId)
        .run()
        .catch(() => {})
      return {
        response_action: 'errors',
        errors: { block_image: err instanceof ImageError ? err.message : M.errActionFailed },
      }
    }
  }

  // Added once, quietly, the first time they write a note. Recorded against
  // this note so a member_joined_channel event can reply in its review thread.
  ctx.waitUntil(inviteSenderToHelpChannel(env, userId, noteId).catch(() => {}))

  // Best effort: if it cannot be stored the note still gets reviewed, just
  // the usual way.
  if (requestedReviewer) {
    try {
      await setRequestedReviewer(env.DB, noteId, requestedReviewer)
    } catch (err) {
      console.error('requested reviewer failed', String(err))
      await logDebug(env.DB, 'requested reviewer failed', `note ${noteId} ${String(err)}`).catch(() => {})
    }
  }

  // Demo: no human in the loop. Approved straight away, one DM to the sender,
  // and a line in the public demo channel.
  if (await inDemo(env, sender)) {
    ctx.waitUntil(
      postDemoApproval(env, noteId, userId, recipientId as string, body, anon).catch((err) =>
        console.error('demo approval failed', String(err))
      )
    )
    return {}
  }

  // One-time AI review opt-in menu after a person's first note (or the first
  // note after this shipped): everyone starts with ai_asked = 0.
  let askAi = false
  try {
    if (Number(sender.ai_asked ?? 0) !== 1) askAi = await claimAiPrompt(env.DB, userId)
  } catch (err) {
    console.error('ai prompt claim failed', String(err))
  }

  ctx.waitUntil(
    postToReview(env, noteId).catch(async (err) => {
      console.error('post to review failed', String(err))
      await logDebug(env.DB, 'post to review failed', `note ${noteId} ${String(err)}`)
    })
  )
  if (askAi) return { response_action: 'update', view: aiOptInModal() }
  return {}
}

export function aiOptInModal(): Record<string, unknown> {
  return modal({
    callback_id: 'ai_opt_in',
    title: M.aiOptInModalTitle,
    submit: M.aiOptInSubmit,
    close: M.cancel,
    blocks: [
      section(M.aiOptInIntro),
      input({
        block_id: 'block_ai_opt_in',
        label: M.aiOptInLabel,
        element: radio({
          action_id: 'choice',
          options: [
            { text: M.aiOptInYes, value: '1' },
            { text: M.aiOptInNo, value: '0' },
          ],
        }),
      }),
      context(M.aiOptInHomeHint),
    ],
  })
}

export async function submitAiOptIn(
  env: Env,
  payload: any,
  ctx: ExecutionContext
): Promise<
  | { response_action: 'errors'; errors: Record<string, string> }
  | Record<string, never>
> {
  const userId: string = payload.user.id
  const choice: string =
    payload.view.state.values?.block_ai_opt_in?.choice?.selected_option?.value ?? ''
  if (choice !== '1' && choice !== '0') {
    return { response_action: 'errors', errors: { block_ai_opt_in: M.aiOptInPick } }
  }
  await ensurePerson(env.DB, userId)
  await setAiOptIn(env.DB, userId, choice === '1')
  ctx.waitUntil(republishHome(env, userId).catch(() => {}))
  return {}
}

// A first-time sender probably has no idea the channel exists. Invite them
// (Slack answers `already_in_channel` once they are in) and tell them, once.
export async function inviteSenderToHelpChannel(
  env: Env,
  userId: string,
  noteId?: number
): Promise<void> {
  try {
    await inviteToChannel(env, env.HELP_CHANNEL_ID, userId)
  } catch (err) {
    const slackError = (err as { slackError?: string }).slackError
    if (slackError === 'already_in_channel') return
    console.error('help channel invite failed', String(err))
    return
  }
  // Record the invite before the DM so a member_joined_channel event arriving
  // right now can still find the note that caused it.
  try {
    await env.DB
      .prepare(
        'INSERT INTO channel_invites (user_id, channel_id, note_id, invited_at) VALUES (?1, ?2, ?3, ?4)'
      )
      .bind(userId, env.HELP_CHANNEL_ID, noteId ?? null, new Date().toISOString())
      .run()
  } catch (err) {
    console.error('help channel invite record failed', String(err))
  }
  try {
    const dm = await openDm(env, userId)
    await postMessage(env, {
      channel: dm,
      text: fmt(M.autoAddedToChannel, { help_channel: env.HELP_CHANNEL_ID }),
    })
  } catch (err) {
    console.error('help channel welcome failed', String(err))
  }
}

// Demo approval: same end state as a reviewer clicking Approve, minus the
// review card, plus the demo channel record of what was written. No heads-up
// and no drip: the note is due immediately, so the next cron tick delivers it
// together with everything else waiting for that person.
async function postDemoApproval(
  env: Env,
  noteId: number,
  senderId: string,
  recipientId: string,
  body: string,
  anonymous: boolean
): Promise<void> {
  await approveNote(env.DB, noteId, 'demo')

  // Due now: the demo is for watching the whole thing land at once.
  await setSendAt(env.DB, noteId, new Date(await virtualNow(env)).toISOString())

  const recipientName = await userDisplayMrkdwn(env, recipientId)
  const dmChannel = await openDm(env, senderId)
  await postMessage(env, {
    channel: dmChannel,
    text: fmt(M.senderApproved, { recipient: recipientName }),
  })

  await demoLog(
    env,
    fmt(anonymous ? M.demoLogSentAnon : M.demoLogSent, {
      sender: senderId,
      recipient: recipientId,
      body: escapeBody(snippet(body, 500)),
    })
  )
  await republishHome(env, senderId)
}

function cardForNoteStatus(note: Note, info: { n: number; cap: number; recipientName: string; images: string[] }): Block[] {
  switch (note.status) {
    case 'approved':
      return approvedCard(note, info)
    case 'rejected':
      return rejectedCard(note, info)
    default:
      return pendingCard(note, info)
  }
}

export async function postToReview(env: Env, noteId: number): Promise<void> {
  const initial = await getNote(env.DB, noteId)
  if (!initial) return

  // AI first pass only for senders who opted in, and never when the sender
  // picked a specific reviewer: that route is meant to stay private, goes
  // only to that reviewer's DM, and must not be auto-approved in the channel.
  // Any failure returns null and the note takes the normal human review path.
  const sender = await getPerson(env.DB, initial.sender_id)
  const verdict =
    !initial.reviewer_id && sender?.ai_opt_in === 1 ? await reviewBody(env, initial.body) : null
  if (verdict?.decision === 'approved') {
    // The model only ever reads the text. A note with pictures has to be
    // seen by a human, so it is never auto-approved; if the image lookup
    // itself fails, assume there are some.
    const hasImages = await imageUrlsForNote(env, initial.id).then(
      (urls) => urls.length > 0,
      () => true
    )
    if (hasImages) {
      verdict.decision = 'flagged'
      verdict.note = M.aiImagesNeedHuman
    }
  }
  if (verdict) {
    await setNoteAi(env.DB, initial.id, {
      score: verdict.score,
      note: verdict.note,
      decision: verdict.decision,
      model: verdict.model,
    }).catch((err) => console.error('save ai verdict failed', String(err)))
    if (verdict.decision === 'approved') {
      await finishAiApproved(env, noteId)
      return
    }
    if (verdict.decision === 'rejected') {
      await finishAiRejected(env, noteId, verdict.note)
      return
    }
  }

  const note = await getNote(env.DB, noteId)
  if (!note) return
  const recipientName = await userDisplayMrkdwn(env, note.recipient_id)

  // The "on its way" DM first: its ts is the thread anchor for every decision.
  // Best effort: if it fails the note still needs its card, or it would sit
  // pending with nothing for a reviewer to click.
  try {
    const dmChannel = await openDm(env, note.sender_id)
    const senderTs = await postMessage(env, {
      channel: dmChannel,
      text: fmt(M.onItsWay, { recipient: recipientName }),
    })
    await setSenderTs(env.DB, noteId, senderTs)
  } catch (err) {
    console.error('on its way dm failed', String(err))
  }

  await postCardToReview(env, note)
  await republishHome(env, note.sender_id)
}

// AI said 1-4: approve straight away, tell the sender, add the public feed
// line and put the AI verdict card in the review channel so a human can
// return it to manual review if they disagree.
async function finishAiApproved(env: Env, noteId: number): Promise<void> {
  if (!(await approveNote(env.DB, noteId, 'ai'))) return
  await clearRequestedReviewer(env.DB, noteId).catch(() => {})
  const fresh = await getNote(env.DB, noteId)
  if (!fresh) return
  const senderPerson = await getPerson(env.DB, fresh.sender_id)
  if (!senderPerson?.opted_out) {
    try {
      const dmChannel = await openDm(env, fresh.sender_id)
      const recipientName = await userDisplayMrkdwn(env, fresh.recipient_id)
      await postMessage(env, {
        channel: dmChannel,
        text: fmt(M.senderApproved, { recipient: recipientName }),
      })
    } catch (err) {
      console.error('ai approved dm failed', String(err))
    }
  }
  await postCardToReview(env, fresh).catch((err) => console.error('ai approved card failed', String(err)))
  await postFeedNote(env, fresh).catch((err) => console.error('ai approved feed failed', String(err)))
  await refreshDigest(env)
  await republishHome(env, fresh.sender_id)
}

// AI said 9-10: reject immediately, tell the sender, and put the rejected AI
// card in review so a human can return it to manual. The images stay: the
// sender can appeal, and a note approved on appeal must still have them.
// pruneImages clears them with every other rejected note's once they age out.
async function finishAiRejected(env: Env, noteId: number, shortReason: string): Promise<void> {
  const reason = `Hack Club AI: ${shortReason}`.slice(0, 240)
  if (!(await rejectNote(env.DB, noteId, { by: 'ai', reason, detail: null, pendingOnly: true }))) return
  await clearRequestedReviewer(env.DB, noteId).catch(() => {})
  const fresh = await getNote(env.DB, noteId)
  if (!fresh) return
  const senderPerson = await getPerson(env.DB, fresh.sender_id)
  if (!senderPerson?.opted_out) {
    try {
      const dmChannel = await openDm(env, fresh.sender_id)
      const recipientName = await userDisplayMrkdwn(env, fresh.recipient_id)
      const text = fmt(M.senderRejected, { recipient: recipientName, reason })
      await postMessage(env, {
        channel: dmChannel,
        text,
        blocks: [
          section(text),
          actions(
            button({
              action_id: `sender_request_review:${fresh.id}`,
              text: M.aiReturnButton,
              style: 'primary',
              value: String(fresh.id),
            })
          ),
        ],
      })
    } catch (err) {
      console.error('ai rejected dm failed', String(err))
    }
  }
  await postCardToReview(env, fresh).catch((err) => console.error('ai rejected card failed', String(err)))
  await refreshDigest(env)
  await republishHome(env, fresh.sender_id)
}

// A note for someone who can review would spoil itself in the channel, and
// they could approve their own surprise. Their copy goes to the other
// reviewers by DM; the channel keeps a redacted line that tracks the status.
async function postReviewByDm(env: Env, note: Note): Promise<void> {
  const info = await cardInfoFor(env, note)
  const blocks = cardForNoteStatus(note, info)
  const text = fmt(M.reviewNoteLine, {
    n: info.n,
    cap: info.cap,
    recipient: info.recipientName,
  })

  // A Slack hiccup while listing reviewers must not strand the note: fall
  // back to the owner, who can always review.
  let allReviewers: string[]
  try {
    allReviewers = await listReviewers(env, env.DB)
  } catch (err) {
    console.error('reviewer list failed', String(err))
    await logDebug(env.DB, 'reviewer list failed', String(err))
    allReviewers = [env.OWNER_ID]
  }
  const reviewers = allReviewers.filter((id) => id !== note.recipient_id)
  // Nobody else can review: fall back to the channel rather than strand it.
  if (reviewers.length === 0) {
    const ts = await postMessage(env, {
      channel: env.REVIEW_CHANNEL_ID,
      text: `${text}\n${M.reviewDmFallback}`,
      blocks,
    })
    await setReviewTs(env.DB, note.id, env.REVIEW_CHANNEL_ID, ts)
    await refreshDigest(env)
    return
  }

  const noticeTs = await postMessage(env, {
    channel: env.REVIEW_CHANNEL_ID,
    text: fmt(M.reviewDmNotice, { status: reviewStatus(note) }),
  })
  await setReviewTs(env.DB, note.id, env.REVIEW_CHANNEL_ID, noticeTs)
  await setReviewRedacted(env.DB, note.id)

  let landed = 0
  for (const reviewer of reviewers) {
    try {
      const dm = await openDm(env, reviewer)
      const ts = await postMessage(env, { channel: dm, text, blocks })
      await addReviewDm(env.DB, note.id, dm, ts)
      landed++
    } catch (err) {
      console.error('review dm failed', String(err))
    }
  }
  // Not one DM landed (the only other "reviewer" can be the bot itself): the
  // notice becomes the card, or nobody could ever decide the note.
  if (landed === 0) {
    await updateMessage(env, env.REVIEW_CHANNEL_ID, noticeTs, {
      text: `${text}\n${M.reviewDmFallback}`,
      blocks,
    })
    await setReviewRedacted(env.DB, note.id, false)
  }
  await refreshDigest(env)
}

// The card goes to the requested reviewer by DM; the channel gets a line
// saying who it is waiting on, never the note (the recipient may read the
// channel). False when the DM could not be sent, so the caller falls back to
// the usual route rather than stranding the note.
async function postToRequestedReviewer(env: Env, note: Note): Promise<boolean> {
  const reviewerId = note.reviewer_id as string
  // Picked when the note was written; check again in case the reviewer was
  // removed since (the cron can repost a card much later). A sender who
  // picked themselves is checked too: if they are no longer a reviewer they
  // could not click the card.
  if (reviewerId === note.recipient_id) return false
  if (!(await reviewsNotes(env, reviewerId).catch(() => false))) return false

  const info = await cardInfoFor(env, note)
  const blocks = cardForNoteStatus(note, info)
  const text = fmt(M.reviewNoteLine, { n: info.n, cap: info.cap, recipient: info.recipientName })

  let dm: string
  let ts: string
  try {
    dm = await openDm(env, reviewerId)
    ts = await postMessage(env, { channel: dm, text, blocks })
  } catch (err) {
    console.error('requested reviewer dm failed', String(err))
    await logDebug(env.DB, 'requested reviewer dm failed', `note ${note.id} ${String(err)}`).catch(() => {})
    return false
  }

  try {
    const noticeTs = await postMessage(env, {
      channel: env.REVIEW_CHANNEL_ID,
      text: fmt(M.reviewRequestedNotice, { reviewer: reviewerId, status: reviewStatus(note) }),
    })
    await setReviewTs(env.DB, note.id, env.REVIEW_CHANNEL_ID, noticeTs)
    await setReviewRedacted(env.DB, note.id)
    await addReviewDm(env.DB, note.id, dm, ts)
  } catch (err) {
    // No channel line: the DM itself becomes the card, so it is still
    // tracked and the cron does not post a second one.
    console.error('requested reviewer notice failed', String(err))
    await setReviewTs(env.DB, note.id, dm, ts)
    // The DM is the card now: it must be edited as a card, not as a line.
    await setReviewRedacted(env.DB, note.id, false).catch(() => {})
  }
  await refreshDigest(env)
  return true
}

// The card on its own, so a note whose first card post failed can be repaired
// by the cron without senting its "on its way" DM twice.
export async function postCardToReview(env: Env, note: Note): Promise<void> {
  // The sender asked for one reviewer: only they get the card.
  if (note.reviewer_id) {
    if (await postToRequestedReviewer(env, note)) {
      await republishHome(env, note.sender_id)
      return
    }
    // Falling back to the usual route: forget the request, or every later
    // card edit would name (and ping) someone who never had the card.
    await clearRequestedReviewer(env.DB, note.id)
    note = { ...note, reviewer_id: null }
  }

  // If the recipient can review, the card must not go in the channel. A
  // reviewer who has never opened the app has no row yet and still counts.
  if (await reviewsNotes(env, note.recipient_id)) {
    await postReviewByDm(env, note)
    await republishHome(env, note.sender_id)
    return
  }

  const info = await cardInfoFor(env, note)
  const blocks = cardForNoteStatus(note, info)
  const cardTs = await postMessage(env, {
    channel: env.REVIEW_CHANNEL_ID,
    text: fmt(M.reviewNoteLine, { n: info.n, cap: info.cap, recipient: info.recipientName }),
    blocks,
  })
  await setReviewTs(env.DB, note.id, env.REVIEW_CHANNEL_ID, cardTs)
  await refreshDigest(env)
}

// Used by the review flow to rebuild cards with fresh counts and images.
export async function cardInfoFor(
  env: Env,
  note: Note
): Promise<{ n: number; cap: number; recipientName: string; images: string[] }> {
  const n = await countRecipientTotal(env.DB, note.recipient_id)
  const cap = await getNumberSetting(env.DB, 'cap_recipient')
  const recipientName = await userDisplayMrkdwn(env, note.recipient_id)
  const images = await imageUrlsForNote(env, note.id)
  return { n, cap, recipientName, images }
}

// Small helper kept here so the intro/nudge DMs share one shape.
export function introBlocks(introText: string): Block[] {
  return [
    section(introText),
    actions(button({ action_id: 'write_note', text: M.writeButton, style: 'primary' })),
  ]
}
