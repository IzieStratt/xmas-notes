import { describe, expect, test } from 'bun:test'
import { reviewerLines } from '../src/admin'

describe('reviewerLines', () => {
  test('says so when nobody has reviewed anything', () => {
    expect(reviewerLines([])).toEqual(['- no reviews yet'])
  })

  test('plain names (never mentions), then the totals', () => {
    const lines = reviewerLines(
      [
        { user_id: 'U1', approved: 10, rejected: 2, total: 12, last_at: null },
        { user_id: 'U2', approved: 3, rejected: 0, total: 3, last_at: null },
      ],
      { U1: 'Jacob', U2: 'Felix' }
    )
    expect(lines[0]).toBe('- Jacob — 12 reviewed (10 approved, 2 rejected)')
    expect(lines[1]).toBe('- Felix — 3 reviewed (3 approved, 0 rejected)')
    expect(lines.at(-1)).toBe('_15 decisions by 2 reviewers: 13 approved, 2 rejected._')
    expect(lines.join('\n')).not.toContain('<@')
    expect(lines.join('\n')).not.toContain('![](@')
  })
})
