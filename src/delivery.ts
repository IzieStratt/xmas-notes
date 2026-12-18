// Christmas morning, in one go. Every approved note for one person arrives as
// a single DM: a header, each note quoted with who it is from, and a closing
// line. Only split into several messages when the block limit forces it, and
// even then they are sent back to back with no pacing.

import {
  MESSAGE_BLOCKS_MAX,
  actions,
  button,
  context,
  divider,
  section,
  type Block,
} from './blocks'
import { M, fmt } from './messages'
import type { Note } from './notes'
import { kindEmoji } from './kinds'
import { quotedSections } from './render'

export interface DeliveryMessage {
  text: string
  blocks: Block[]
  // The notes this one message carries, so each can be marked sent the
  // moment its own message lands.
  noteIds: number[]
}

// Header, dividers and the closing line need room too.
const RESERVE = 4
// Slack gets unhappy with very large payloads even under the block limit.
const MESSAGE_CHARS_MAX = 20_000

function fromLine(note: Note): Block {
  const emoji = kindEmoji(note.kind)
  const who = note.anonymous ? M.deliveryFromAnon : fmt(M.deliveryFrom, { sender: note.sender_id })
  return context(emoji ? `${emoji} ${who}` : who)
}

function noteBlocks(note: Note): Block[] {
  return [divider(), ...quotedSections(note.body), fromLine(note)]
}

// Builds the DMs for one recipient. Deterministic and pure, so the tests can
// hold the exact shape still.
export function buildDeliveryMessages(
  notes: Note[],
  imagesByNote?: Map<number, string[]>
): DeliveryMessage[] {
  if (notes.length === 0) return []
  const imagesFor = (note: Note) => imagesByNote?.get(note.id) ?? []

  // Group notes so no message exceeds the block limit.
  const groups: Note[][] = []
  let current: Note[] = []
  let used = 0
  let chars = 0
  for (const note of notes) {
    const size = noteBlocks(note).length
    const noteChars = note.body.length
    const full = RESERVE + used + size > MESSAGE_BLOCKS_MAX
    const heavy = chars > 0 && chars + noteChars > MESSAGE_CHARS_MAX
    if (current.length > 0 && (full || heavy)) {
      groups.push(current)
      current = []
      used = 0
      chars = 0
    }
    current.push(note)
    used += size
    chars += noteChars
  }
  if (current.length > 0) groups.push(current)

  const total = notes.length
  return groups.map((group, index) => {
    const first = index === 0
    const last = index === groups.length - 1
    const head = first
      ? section(total === 1 ? M.deliveryOne : fmt(M.deliveryMany, { n: total }))
      : section(M.deliveryContinued)
    const blocks: Block[] = [head, ...group.flatMap((n) => noteBlocks(n))]
    // One anonymous thank-you per message, covering every note it carried,
    // plus one "View images" button when any note in it has attachments.
    const withImages = group.filter((n) => imagesFor(n).length > 0)
    const buttons = [
      button({
        action_id: 'note_thanks',
        text: M.thanksButton,
        value: group.map((n) => n.id).join(','),
      }),
    ]
    if (withImages.length > 0) {
      buttons.push(
        button({
          action_id: 'note_images',
          text: M.viewImagesButton,
          value: withImages.map((n) => n.id).join(','),
        })
      )
    }
    blocks.push(actions(...buttons))
    if (last) {
      blocks.push(context(M.deliveryClosing))
      blocks.push(context(M.creditLine))
    }
    return {
      text: total === 1 ? M.deliveryFallbackOne : fmt(M.deliveryFallback, { n: total }),
      blocks,
      noteIds: group.map((note) => note.id),
    }
  })
}
