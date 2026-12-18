import { describe, expect, test } from 'bun:test'
import { approvedCard, pendingCard } from '../src/cards'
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
})
