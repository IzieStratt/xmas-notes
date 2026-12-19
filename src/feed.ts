// The help-channel feed. One line per approved note that says only "someone
// got a note", edited to reveal the pair once the note has actually been
// delivered, and deleted if it never makes it (withdrawal, or the recipient
// opting out). Notes that are rejected never post at all.

import type { Env } from './config'
import { M, fmt } from './messages'
import { setFeedTs, type Note } from './notes'
import { deleteMessage, postMessage, updateMessage } from './slack'

function guard(note: Note): boolean {
  return note.feed_ts !== null && note.feed_ts !== undefined
}

export async function postFeedNote(env: Env, note: Note): Promise<void> {
  if (!env.HELP_CHANNEL_ID) return
  try {
    // No names, no sender: just the fact that the list grew. The reveal on
    // christmas morning is where the pair is named (unless it is anon).
    const text = note.anonymous
      ? M.feedAnonSent
      : fmt(M.feedSent, { sender: note.sender_id })
    const ts = await postMessage(env, { channel: env.HELP_CHANNEL_ID, text })
    if (ts) await setFeedTs(env.DB, note.id, ts)
  } catch (err) {
    console.error('feed post failed', String(err))
  }
}

// Delivery day: the line now names both ends.
// True when there is nothing left to do: revealed, or the line is gone for
// good (deleted by hand). False only for a failure worth retrying.
export async function revealFeedNote(env: Env, note: Note): Promise<boolean> {
  if (!env.HELP_CHANNEL_ID || !guard(note)) return true
  try {
    const text = note.anonymous
      ? fmt(M.feedAnonRevealed, { recipient: note.recipient_id })
      : fmt(M.feedRevealed, { sender: note.sender_id, recipient: note.recipient_id })
    await updateMessage(env, env.HELP_CHANNEL_ID, note.feed_ts as string, { text })
    return true
  } catch (err) {
    console.error('feed reveal failed', String(err))
    const code = (err as { slackError?: string }).slackError ?? ''
    return ['message_not_found', 'cant_update_message', 'channel_not_found', 'is_archived'].includes(code)
  }
}

// The note never arrives: take the line away rather than leave a stray claim.
export async function dropFeedNote(env: Env, note: Note): Promise<void> {
  if (!env.HELP_CHANNEL_ID || !guard(note)) return
  try {
    await deleteMessage(env, env.HELP_CHANNEL_ID, note.feed_ts as string)
    await setFeedTs(env.DB, note.id, null)
  } catch (err) {
    console.error('feed delete failed', String(err))
  }
}
