// "View images" button: opens a pop-up with the attached images for a note.
// On review cards the button carries one note id; in a delivery message it
// carries the ids of every note with images in that message.

import { context, imageBlock, modal, type Block } from './blocks'
import type { Env } from './config'
import { imageUrlsForNote } from './images'
import { M, fmt } from './messages'
import { getNote } from './notes'
import { ensurePerson } from './people'
import { canReview } from './roles'
import { openView } from './slack'

const MAX_NOTES = 20

export function parseNoteIds(raw: string): number[] {
  const ids: number[] = []
  for (const part of raw.split(',')) {
    const n = Number(part.trim())
    if (Number.isInteger(n) && n > 0 && !ids.includes(n)) ids.push(n)
    if (ids.length >= MAX_NOTES) break
  }
  return ids
}

export async function openImagesModal(
  env: Env,
  actorId: string,
  rawValue: string,
  triggerId?: string
): Promise<void> {
  const ids = parseNoteIds(rawValue)
  if (ids.length === 0 || !triggerId) return
  const { person } = await ensurePerson(env.DB, actorId)
  const reviewer = await canReview(env, person)

  const blocks: Block[] = []
  let shown = 0
  for (const id of ids) {
    const note = await getNote(env.DB, id)
    if (!note) continue
    // Reviewers can open images on notes they review, senders on their own
    // notes, and a recipient only on notes actually delivered to them.
    const allowed =
      reviewer ||
      note.sender_id === actorId ||
      (note.status === 'sent' && note.recipient_id === actorId)
    if (!allowed) continue
    const urls = await imageUrlsForNote(env, note.id)
    if (urls.length === 0) continue
    if (ids.length > 1) {
      blocks.push(
        context(
          note.anonymous ? M.deliveryFromAnon : fmt(M.deliveryFrom, { sender: note.sender_id })
        )
      )
    }
    for (const url of urls) blocks.push(imageBlock(url, M.imageAlt))
    shown++
  }
  if (shown === 0) return
  await openView(
    env,
    actorId,
    modal({
      callback_id: 'view_images',
      title: M.viewImagesTitle,
      close: M.close,
      blocks,
    }),
    triggerId
  )
}
