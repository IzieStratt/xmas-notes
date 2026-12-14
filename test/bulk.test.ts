import { describe, expect, test } from 'bun:test'
import { BULK_TEMPLATE_CSV, parseBulkSheet } from '../src/bulk'

describe('parseBulkSheet', () => {
  test('parses the template, skipping comments and the header', () => {
    const rows = parseBulkSheet(BULK_TEMPLATE_CSV)
    expect(rows.length).toBe(2)
    expect(rows[0]).toEqual({
      line: rows[0]!.line,
      recipient: 'U01234567',
      body: 'merry christmas! hope you have a lovely day',
      anonRaw: 'no',
    })
    expect(rows[1]!.anonRaw).toBe('yes')
  })

  test('tab-separated rows from Excel work', () => {
    const text = 'U01234567\tmerry christmas\tno\tJacob\nU89ABCDEF\thello\tyes\tJamie'
    const rows = parseBulkSheet(text)
    expect(rows.length).toBe(2)
    expect(rows[0]!.recipient).toBe('U01234567')
    expect(rows[0]!.body).toBe('merry christmas')
    expect(rows[1]!.anonRaw).toBe('yes')
  })

  test('extra columns to the right are ignored', () => {
    const text = 'U01234567,hello,no,Jacob,extra,more'
    const rows = parseBulkSheet(text)
    expect(rows[0]!.recipient).toBe('U01234567')
    expect(rows[0]!.anonRaw).toBe('no')
  })

  test('quoted messages keep commas and newlines', () => {
    const text = 'U01234567,"hello, friend\nline two",no'
    const rows = parseBulkSheet(text)
    expect(rows.length).toBe(1)
    expect(rows[0]!.body).toBe('hello, friend\nline two')
  })

  test('blank lines and comment lines are skipped', () => {
    const text = '# a comment\n\nU01234567,hi,no\n# another\n'
    const rows = parseBulkSheet(text)
    expect(rows.length).toBe(1)
  })

  test('everything empty gives no rows', () => {
    expect(parseBulkSheet('')).toEqual([])
    expect(parseBulkSheet('# just a comment')).toEqual([])
  })
})
