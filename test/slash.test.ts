import { describe, expect, test } from 'bun:test'
import { parseSlashRecipient } from '../src/slash'

describe('parseSlashRecipient', () => {
  test('empty text means no prefill', () => {
    expect(parseSlashRecipient('')).toBeUndefined()
    expect(parseSlashRecipient('   ')).toBeUndefined()
    expect(parseSlashRecipient(null)).toBeUndefined()
  })

  test('reads a mention with and without a label', () => {
    expect(parseSlashRecipient('<@U0AEYDUCLKF>')).toBe('U0AEYDUCLKF')
    expect(parseSlashRecipient('<@U0AEYDUCLKF|jacob>')).toBe('U0AEYDUCLKF')
    expect(parseSlashRecipient(' <@U0AEYDUCLKF|jacob> ')).toBe('U0AEYDUCLKF')
  })

  test('reads a bare user id', () => {
    expect(parseSlashRecipient('U0AEYDUCLKF')).toBe('U0AEYDUCLKF')
  })

  test('ignores free text rather than guessing', () => {
    expect(parseSlashRecipient('jacob')).toBeUndefined()
    expect(parseSlashRecipient('@jacob')).toBeUndefined()
  })
})
