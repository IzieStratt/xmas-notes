import { describe, expect, test } from 'bun:test'
import { approvedCard, pendingCard, rejectedCard } from '../src/cards'
import { M } from '../src/messages'
import type { Note } from '../src/notes'

const note = {
  id: 7,
  sender_id: 'U0AEYDUCLKF',
  recipient_id: 'U078VN0UU2K',
  body: 'merry christmas!',
  anonymous: 0,
  status: 'pending',
  reviewed_by: 'U0REVIEWER1',
} as Note

const info = { n: 1, cap: 25, recipientName: 'Ada &amp; co', images: [] }

describe('review cards', () => {
  test('the request line mentions both people by id, never by display name', () => {
    for (const card of [pendingCard(note, info), approvedCard(note, info)]) {
      const line = card[0]!.text.text as string
      expect(line).toContain('<@U0AEYDUCLKF>')
      expect(line).toContain('<@U078VN0UU2K>')
      expect(line).not.toContain('Ada')
    }
  })

  test('a retraction reason is escaped exactly once', () => {
    const card = pendingCard(note, info, { by: '<@U0REVIEWER1>', reason: 'typo & <stuff>' })
    const last = JSON.stringify(card.at(-1))
    expect(last).toContain('typo &amp; &lt;stuff&gt;')
    expect(last).not.toContain('&amp;amp;')
  })

  const url = 'https://cdn.hackclub.com/0195/xmas-note-a.png'

  test('pending and approved cards offer View images instead of inline images', () => {
    const withImages = { ...info, images: [url] }
    for (const card of [pendingCard(note, withImages), approvedCard(note, withImages)]) {
      expect(card.some((b) => b.type === 'image')).toBe(false)
      const buttons = card.flatMap((b) => (b.type === 'actions' ? b.elements : []))
      const view = buttons.find((b: any) => b.action_id === 'note_images')
      expect(view?.text.text).toBe(M.viewImagesButton)
      expect(view?.value).toBe('7')
    }
  })

  test('cards without images carry no View images button', () => {
    const hasButton = (card: any[]) =>
      card.some((b) => b.type === 'actions' && b.elements.some((e: any) => e.action_id === 'note_images'))
    expect(hasButton(pendingCard(note, info))).toBe(false)
    expect(hasButton(approvedCard(note, info))).toBe(false)
    expect(hasButton(rejectedCard(note, info))).toBe(false)
  })

  test('verdict cards get the View images button when images remain', () => {
    const card = rejectedCard(note, { ...info, images: [url] })
    expect(card.some((b) => b.type === 'image')).toBe(false)
    const act = card.find((b) => b.type === 'actions')
    expect(act?.elements?.[0]?.action_id).toBe('note_images')
    expect(act?.elements?.[0]?.value).toBe('7')
  })
})
