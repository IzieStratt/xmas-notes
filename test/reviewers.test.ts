import { describe, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { reviewerTallies } from '../src/notes'
import {
  CLOSE_WARN_MS,
  NUDGE_AFTER_MS,
  NUDGE_EVERY_MS,
  leaderboardRows,
  nudgeDecision,
  nudgeText,
  rankOf,
  waitedFor,
} from '../src/reviewers'

function d1Shim(sqlite: Database): any {
  return {
    prepare(sql: string) {
      let params: unknown[] = []
      const stmt: any = {
        bind(...p: unknown[]) {
          params = p
          return stmt
        },
        async all() {
          return { results: sqlite.query(sql).all(...(params as any[])) }
        },
        async first() {
          return sqlite.query(sql).get(...(params as any[])) ?? null
        },
      }
      return stmt
    },
  }
}

describe('reviewerTallies', () => {
  test('counts human decisions only, busiest first', async () => {
    const sqlite = new Database(':memory:')
    sqlite.run(`CREATE TABLE notes (
      id INTEGER PRIMARY KEY, status TEXT, reject_reason TEXT,
      reviewed_by TEXT, reviewed_at TEXT
    )`)
    const add = sqlite.prepare(
      'INSERT INTO notes (status, reject_reason, reviewed_by, reviewed_at) VALUES (?, ?, ?, ?)'
    )
    add.run('approved', null, 'UA', '2026-12-10T10:00:00Z')
    add.run('sent', null, 'UA', '2026-12-10T11:00:00Z')
    add.run('withdrawn', null, 'UA', '2026-12-10T12:00:00Z') // approved, then withdrawn
    add.run('rejected', 'unkind', 'UA', '2026-12-10T13:00:00Z')
    add.run('rejected', 'spam', 'UB', '2026-12-10T09:00:00Z')
    add.run('rejected', 'banned', 'UB', '2026-12-10T09:30:00Z') // ban sweep: not a review
    add.run('approved', null, 'demo', '2026-12-10T09:00:00Z') // demo auto-approval
    add.run('pending', null, null, null)

    const tallies = await reviewerTallies(d1Shim(sqlite))
    expect(tallies.map((t) => [t.user_id, t.approved, t.rejected, t.total])).toEqual([
      ['UA', 3, 1, 4],
      ['UB', 0, 1, 1],
    ])
  })
})

describe('waitedFor', () => {
  const now = Date.parse('2026-12-19T12:00:00Z')
  test('minutes, hours, then days', () => {
    expect(waitedFor('2026-12-19T11:15:00Z', now)).toBe('45m')
    expect(waitedFor('2026-12-19T03:00:00Z', now)).toBe('9h')
    expect(waitedFor('2026-12-16T08:00:00Z', now)).toBe('3d 4h')
  })
  test('nothing for a missing time', () => {
    expect(waitedFor(null, now)).toBe('')
  })
})

describe('rankOf and leaderboardRows', () => {
  const tallies = [
    { user_id: 'UA', approved: 5, rejected: 1, total: 6, last_at: null },
    { user_id: 'UB', approved: 2, rejected: 0, total: 2, last_at: null },
  ]
  test('rank is 1-based, 0 when absent', () => {
    expect(rankOf(tallies, 'UB')).toBe(2)
    expect(rankOf(tallies, 'UZ')).toBe(0)
  })
  test('medals and a (you) marker', () => {
    const rows = leaderboardRows(tallies, 'UB')
    expect(rows[0]).toBe(':first_place_medal: <@UA> — 6 reviewed (5 approved, 1 rejected)')
    expect(rows[1]).toBe(':second_place_medal: <@UB> (you) — 2 reviewed (2 approved, 0 rejected)')
  })
})

describe('nudgeDecision', () => {
  const now = Date.parse('2026-12-20T12:00:00Z')
  const iso = (ms: number) => new Date(ms).toISOString()
  const base = {
    now,
    pending: 3,
    oldest: iso(now - NUDGE_AFTER_MS - 1),
    reviewClose: iso(now + 3 * CLOSE_WARN_MS),
    closeWarnedFor: '',
    lastNudgeAt: '',
  }

  test('empty queue never nudges', () => {
    expect(nudgeDecision({ ...base, pending: 0 })).toBeNull()
  })
  test('stale once the oldest has waited long enough', () => {
    expect(nudgeDecision(base)).toBe('stale')
    expect(nudgeDecision({ ...base, oldest: iso(now - NUDGE_AFTER_MS + 60_000) })).toBeNull()
  })
  test('stale is rate limited', () => {
    expect(nudgeDecision({ ...base, lastNudgeAt: iso(now - NUDGE_EVERY_MS + 60_000) })).toBeNull()
    expect(nudgeDecision({ ...base, lastNudgeAt: iso(now - NUDGE_EVERY_MS) })).toBe('stale')
  })
  test('closing warning once per close time, even with a fresh queue', () => {
    const reviewClose = iso(now + CLOSE_WARN_MS - 60_000)
    const fresh = { ...base, oldest: iso(now - 60_000), reviewClose }
    expect(nudgeDecision(fresh)).toBe('closing')
    expect(nudgeDecision({ ...fresh, closeWarnedFor: reviewClose })).toBeNull()
  })
  test('nothing after review has closed', () => {
    expect(nudgeDecision({ ...base, reviewClose: iso(now - 1) })).toBeNull()
  })
})

describe('nudgeText', () => {
  const now = Date.parse('2026-12-22T12:00:00Z')
  test('stale line names the count and age', () => {
    expect(nudgeText('stale', { now, pending: 4, oldest: '2026-12-22T03:00:00Z', reviewClose: '' })).toBe(
      '4 notes are waiting for review, the oldest for 9h.'
    )
  })
  test('closing line says how long is left', () => {
    expect(
      nudgeText('closing', { now, pending: 1, oldest: null, reviewClose: '2026-12-23T12:00:00Z' })
    ).toContain('Review closes in 24h and one note is still waiting.')
  })
})
