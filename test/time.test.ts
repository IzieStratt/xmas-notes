import { describe, expect, test } from 'bun:test'
import {
  FIRST_MIDNIGHT_MS,
  LAST_MIDNIGHT_MS,
  localMidnightUTC,
  withdrawDeadline,
} from '../src/time'

describe('localMidnightUTC', () => {
  test('UTC midnight stays put', () => {
    expect(localMidnightUTC('2026-12-25', 'UTC').toISOString()).toBe('2026-12-25T00:00:00.000Z')
  })
  test('Auckland (+13 in December) lands on the 24th UTC', () => {
    expect(localMidnightUTC('2026-12-25', 'Pacific/Auckland').toISOString()).toBe(
      '2026-12-24T11:00:00.000Z'
    )
  })
  test('New York (-5) lands on the 25th at 05:00 UTC', () => {
    expect(localMidnightUTC('2026-12-25', 'America/New_York').toISOString()).toBe(
      '2026-12-25T05:00:00.000Z'
    )
  })
  test('Kathmandu (+5:45) lands on the 24th at 18:15 UTC', () => {
    expect(localMidnightUTC('2026-12-25', 'Asia/Kathmandu').toISOString()).toBe(
      '2026-12-24T18:15:00.000Z'
    )
  })
  test('handles a DST boundary (London in July is +1)', () => {
    expect(localMidnightUTC('2026-07-01', 'Europe/London').toISOString()).toBe(
      '2026-06-30T23:00:00.000Z'
    )
  })
  test('unknown timezone falls back to UTC', () => {
    expect(localMidnightUTC('2026-12-25', 'Not/AZone').toISOString()).toBe(
      '2026-12-25T00:00:00.000Z'
    )
  })
})

describe('localMidnightUTC across every IANA timezone', () => {
  test('lands on 25 December 00:00:00 local time everywhere', () => {
    const zones = Intl.supportedValuesOf('timeZone')
    expect(zones.length).toBeGreaterThan(300)
    const dtfCache = new Map<string, Intl.DateTimeFormat>()
    for (const tz of zones) {
      let dtf = dtfCache.get(tz)
      if (!dtf) {
        dtf = new Intl.DateTimeFormat('en-US', {
          timeZone: tz,
          hourCycle: 'h23',
          year: 'numeric',
          month: '2-digit',
          day: '2-digit',
          hour: '2-digit',
          minute: '2-digit',
          second: '2-digit',
        })
        dtfCache.set(tz, dtf)
      }
      const at = localMidnightUTC('2026-12-25', tz)
      const parts = Object.fromEntries(dtf.formatToParts(at).map((p) => [p.type, p.value]))
      expect([tz, parts.year, parts.month, parts.day, parts.hour, parts.minute, parts.second]).toEqual([
        tz,
        '2026',
        '12',
        '25',
        '00',
        '00',
        '00',
      ])
    }
  })

  test('the earliest and latest midnights match the delivery window bounds', () => {
    expect(localMidnightUTC('2026-12-25', 'Pacific/Kiritimati').getTime()).toBe(FIRST_MIDNIGHT_MS)
    expect(localMidnightUTC('2026-12-25', 'Etc/GMT+12').getTime()).toBe(LAST_MIDNIGHT_MS)
  })
})
