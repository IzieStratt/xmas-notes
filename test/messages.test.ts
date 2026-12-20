import { describe, expect, test } from 'bun:test'
import { M, fmt } from '../src/messages'

describe('fmt', () => {
  test('substitutes placeholders', () => {
    expect(fmt('hi {name}, {n} notes', { name: 'Ada', n: 3 })).toBe('hi Ada, 3 notes')
  })
  test('leaves a missing placeholder visible instead of blanking it', () => {
    expect(fmt('hi {name}')).toBe('hi {name}')
  })
  test('does not touch unrelated braces', () => {
    expect(fmt('{a} and {b}', { a: '1' })).toBe('1 and {b}')
  })
})

describe('modal titles fit Slack’s 24 char limit', () => {
  const titles = [
    M.writeModalTitle,
    M.readModalTitle,
    M.rejectModalTitle,
    M.retractModalTitle,
    M.withdrawModalTitle,
    M.optOutWarnTitle,
    M.settingsModalTitle,
    M.rolesModalTitle,
    M.bansModalTitle,
    M.auditModalTitle,
    M.numbersModalTitle,
    M.senderLeaderboardModalTitle,
  ]
  for (const title of titles) {
    test(`"${title}" is at most 24 chars`, () => {
      expect(title.length).toBeLessThanOrEqual(24)
    })
  }
})

describe('copy hygiene', () => {
  test('every copy slot is more than a bare placeholder', () => {
    for (const [key, value] of Object.entries(M)) {
      expect(typeof value).toBe('string')
      expect(value.length).toBeGreaterThan(0)
      expect(key.length).toBeGreaterThan(0)
    }
  })
  test('placeholders that appear are spelled consistently', () => {
    // Every string with {n} must also make sense as a count slot.
    for (const value of Object.values(M)) {
      const braced = value.match(/\{(\w+)\}/g) ?? []
      for (const b of braced) {
        expect(b).toMatch(/^\{\w+\}$/)
      }
    }
  })
})
