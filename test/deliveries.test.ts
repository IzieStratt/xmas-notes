import { describe, expect, test } from 'bun:test'
import { computeCards, computeDeliveries } from '../orchard/site'

// Minimal D1 stub: dispatches on the SQL text so each count gets its row.
function db(results: Record<string, unknown>) {
  const run = (sql: string) =>
    results[
      sql.includes('card_generations') && sql.includes('COUNT(DISTINCT') ? 'cardTotals' :
      sql.includes('card_generations') ? 'cardRecent' :
      sql.includes('GROUP BY substr') ? 'daily' :
      sql.includes('debug_log') ? 'debug' :
      sql.includes('user_names') ? 'recent' :
      sql.includes('sent_at >=') ? 'sentToday' :
      sql.includes('thanked_at IS NOT NULL') ? 'thanks' :
      sql.includes("status = 'sent'") ? 'sent' :
      sql.includes("status = 'approved' AND send_at") ? 'overdue' :
      sql.includes("status = 'approved'") ? 'waiting' : 'thanks'
    ]
  return {
    prepare(sql: string) {
      const stmt = {
        bind() {
          return stmt
        },
        async first() {
          return run(sql)
        },
        async all() {
          return { results: run(sql) as unknown[] }
        },
        async run() {
          return { meta: { changes: 1 } }
        },
      }
      return stmt
    },
  }
}

describe('admin delivery tracking', () => {
  test('counts delivered, waiting, overdue, thanks and recent failures', async () => {
    const env = {
      DB: db({
        sent: { n: 12 },
        sentToday: { n: 5 },
        waiting: { n: 30 },
        overdue: { n: 2 },
        thanks: { n: 4 },
        debug: { n: 3 },
        daily: [{ day: '2026-12-23', n: 9 }],
        recent: [
          {
            id: 7,
            recipient_id: 'U_R',
            recipient_name: 'Robin',
            sender_id: 'U_S',
            sender_name: 'Sam',
            anonymous: 0,
            sent_at: '2026-12-25T00:00:00.000Z',
            thanked_at: '2026-12-25T00:05:00.000Z',
          },
        ],
      }),
    }
    const d = await computeDeliveries(env as any)
    expect(d.sent).toBe(12)
    expect(d.sentToday).toBe(5)
    expect(d.waiting).toBe(30)
    expect(d.overdue).toBe(2)
    expect(d.thanks).toBe(4)
    expect(d.failed24h).toBe(3)
    expect(d.daily.length).toBe(7)
    expect(d.daily[6]?.n).toBe(9)
    expect(d.daily[0]?.n).toBe(0)
    expect(d.recent.length).toBe(1)
    const row = d.recent[0]!
    expect(row.recipient_label).toBe('Robin')
    expect(row.sender_label).toBe('Sam')
    expect(row.thanked_at).toContain('T00:05')
  })

  test('a failing database still yields a safe empty summary', async () => {
    const env = {
      DB: {
        prepare() {
          return {
            bind() {
              return this
            },
            async first() {
              throw new Error('db down')
            },
            async all() {
              throw new Error('db down')
            },
            async run() {
              throw new Error('db down')
            },
          }
        },
      },
    }
    const d = await computeDeliveries(env as any)
    expect(d).toEqual({ sent: 0, sentToday: 0, waiting: 0, overdue: 0, thanks: 0, failed24h: 0, daily: [], recent: [] })
  })
})

describe('admin card tracking', () => {
  test('totals and recent generations with parsed options', async () => {
    const env = {
      DB: db({
        cardTotals: { n: 14, makers: 6 },
        cardRecent: [
          {
            id: 3,
            user_id: 'U_MAKER001',
            user_name: 'Mika',
            generation: '1234',
            to_name: 'Robin',
            options_json: '{"paper":"a5","style":"plain","noteStyle":"compact","textSize":"auto","resolution":300}',
            created_at: '2026-12-20T10:00:00.000Z',
          },
          {
            id: 2,
            user_id: 'U_MAKER002',
            generation: '5678',
            to_name: '',
            options_json: 'not json',
            created_at: '2026-12-19T10:00:00.000Z',
          },
        ],
      }),
    }
    const c = await computeCards(env as any)
    expect(c.generations).toBe(14)
    expect(c.makers).toBe(6)
    expect(c.recent.length).toBe(2)
    expect(c.recent[0]?.user_label).toBe('Mika')
    expect(c.recent[0]?.options.paper).toBe('a5')
    expect(c.recent[1]?.options).toEqual({})
    expect(c.recent[1]?.user_label).toBe('U_MAKER002')
  })
})
