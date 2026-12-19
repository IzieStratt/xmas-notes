// "say thanks" on a delivered note: an anonymous thank-you to the sender.
// The recipient is never named, so the sender only learns that their note
// landed well - which is the whole point.

import type { Env } from './config'
import { M } from './messages'
import { claimThanks, getNote } from './notes'
import { getPerson } from './people'
import { openDm, postMessage } from './slack'

export async function runThanks(env: Env, actorId: string, value: string): Promise<void> {
  const ids = value
    .split(',')
    .map((v) => Number(v))
    .filter((n) => Number.isFinite(n))
  if (ids.length === 0) return

  const senders = new Set<string>()
  for (const id of ids) {
    const note = await getNote(env.DB, id)
    // Only the person the notes were delivered to can thank anyone.
    if (!note || note.recipient_id !== actorId) continue
    // One thank-you per note, ever: a repeated tap changes nothing.
    if (!(await claimThanks(env.DB, id))) continue
    senders.add(note.sender_id)
  }

  for (const sender of senders) {
    try {
      // Opted out means no DMs from the bot, thank-yous included.
      const senderPerson = await getPerson(env.DB, sender)
      if (senderPerson?.opted_out) continue
      const dm = await openDm(env, sender)
      await postMessage(env, { channel: dm, text: M.thanksReceived })
    } catch (err) {
      console.error('thanks dm failed', String(err))
    }
  }
}
