import { afterEach, describe, expect, test, setSystemTime } from 'bun:test'
import { Database } from 'bun:sqlite'
import fs from 'node:fs'
import path from 'node:path'
import { deliverAll, revealSentFeedNotes, scheduleChristmas, warmTimezones } from '../src/cron'
import { LAST_MIDNIGHT_MS } from '../src/time'
import { M } from '../src/messages'

const REAL_NOW = new Date()
afterEach(() => {
  setSystemTime(REAL_NOW)
})

function d1Shim(sqlite: Database): any {
  const make = (sql: string, params: unknown[] = []): any => ({
    _sql: sql,
    _params: params,
    bind(...p: unknown[]) {
      return make(sql, p)
    },
    async all() {
      return { results: sqlite.query(sql).all(...(params as any[])) }
    },
    async first() {
      return sqlite.query(sql).get(...(params as any[])) ?? null
    },
    async run() {
      const r = sqlite.query(sql).run(...(params as any[])) as any
      return {
        meta: { changes: r?.changes ?? 0, last_row_id: Number(r?.lastInsertRowid ?? 0) },
      }
    },
  })
  return {
    prepare(sql: string) {
      return make(sql)
    },
    async batch(stmts: any[]) {
      const out = []
      for (const s of stmts) out.push(await s.run())
      return out
    },
  }
}

function setup() {
  const sqlite = new Database(':memory:')
  const dir = path.join(import.meta.dir, '..', 'migrations')
  for (const file of fs.readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
    sqlite.exec(fs.readFileSync(path.join(dir, file), 'utf8'))
  }
  const calls: { method: string; body: any; url: string }[] = []
  let ts = 100
  const tzMap: Record<string, string> = {}
  const failUsers = new Set<string>()
  const failMethods = new Set<string>()
  const realFetch = globalThis.fetch
  globalThis.fetch = (async (input: any, init?: any) => {
    const url = String(input)
    const method = url.split('/api/')[1]?.split('?')[0] ?? url
    const isGet = !init?.method || init.method === 'GET'
    const body = init?.body
      ? JSON.parse(String(init.body))
      : Object.fromEntries(new URL(url).searchParams)
    calls.push({ method, body, url })
    let data: any = { ok: true }
    if (failMethods.has(method)) {
      data = { ok: false, error: 'cannot_dm_bot' }
    } else if (method === 'users.info') {
      const user = body.user
      if (failUsers.has(user)) data = { ok: false, error: 'ratelimited' }
      else data = { ok: true, user: { id: user, tz: tzMap[user] ?? 'UTC' } }
    } else if (method === 'conversations.open') {
      data = { ok: true, channel: { id: `D-${body.users[0]}` } }
    } else if (method === 'chat.postMessage') {
      ts += 1
      data = { ok: true, ts: String(ts) }
    } else if (method === 'chat.update' || method === 'chat.delete') {
      data = { ok: true, ts: String(ts) }
    }
    return new Response(JSON.stringify(data), { status: 200 })
  }) as any
  const env = {
    DB: d1Shim(sqlite),
    OWNER_ID: 'UOWN',
    SLACK_BOT_TOKEN: 'x',
    REVIEW_CHANNEL_ID: 'C_REV',
    HELP_CHANNEL_ID: 'C_HELP',
    DEMO_CHANNEL_ID: 'C_DEMO',
  } as any
  return { sqlite, env, calls, tzMap, failUsers, failMethods, restore: () => (globalThis.fetch = realFetch) }
}

function addNote(
  sqlite: Database,
  row: {
    sender: string
    recipient: string
    status?: string
    body?: string
    sendAt?: string | null
    feedTs?: string | null
    demo?: number
  }
): number {
  const r = sqlite
    .prepare(
      `INSERT INTO notes (sender_id, recipient_id, body, status, send_at, feed_ts, demo, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      row.sender,
      row.recipient,
      row.body ?? 'merry christmas',
      row.status ?? 'approved',
      row.sendAt ?? null,
      row.feedTs ?? null,
      row.demo ?? 0,
      '2026-12-19T00:00:00.000Z'
    )
  return Number(r.lastInsertRowid)
}

const note = (sqlite: Database, id: number): any =>
  sqlite.query('SELECT * FROM notes WHERE id = ?').get(id)

describe('Christmas scheduling across timezones', () => {
  test('timezones are warmed once and each midnight lands at the right UTC instant', async () => {
    const h = setup()
    try {
      Object.assign(h.tzMap, {
        RKIR: 'Pacific/Kiritimati', // UTC+14 -> 24 Dec 10:00Z
        RLON: 'Europe/London', // UTC+0  -> 25 Dec 00:00Z
        RKTM: 'Asia/Kathmandu', // UTC+5:45 -> 24 Dec 18:15Z
        RNY: 'America/New_York', // UTC-5 -> 25 Dec 05:00Z
      })
      const ids = {
        RKIR: addNote(h.sqlite, { sender: 'S1', recipient: 'RKIR' }),
        RLON: addNote(h.sqlite, { sender: 'S1', recipient: 'RLON', feedTs: 'FEED1' }),
        RKTM: addNote(h.sqlite, { sender: 'S1', recipient: 'RKTM' }),
        RNY: addNote(h.sqlite, { sender: 'S1', recipient: 'RNY' }),
      }
      // Warm runs two ticks with a small budget, then the cache is complete.
      await warmTimezones(h.env, new Date(), { left: 2 })
      expect((h.sqlite.query('SELECT COUNT(*) AS n FROM user_tz').get() as any).n).toBe(2)
      await warmTimezones(h.env, new Date(), { left: 2 })
      expect((h.sqlite.query('SELECT COUNT(*) AS n FROM user_tz').get() as any).n).toBe(4)
      const infoCalls = h.calls.filter((c) => c.method === 'users.info').length
      expect(infoCalls).toBe(4)
      await warmTimezones(h.env, new Date(), { left: 4 })
      expect(h.calls.filter((c) => c.method === 'users.info').length).toBe(4)

      // Before Kiritimati's midnight nothing is scheduled at all.
      await scheduleChristmas(h.env, new Date('2026-12-24T09:59:00Z'), { left: 20 })
      expect(note(h.sqlite, ids.RKIR).send_at).toBeNull()

      // 24 Dec 10:00Z: Kiritimati only.
      await scheduleChristmas(h.env, new Date('2026-12-24T10:00:00Z'), { left: 20 })
      expect(note(h.sqlite, ids.RKIR).send_at).toBe('2026-12-24T10:00:00.000Z')
      expect(note(h.sqlite, ids.RLON).send_at).toBeNull()

      // 24 Dec 18:15Z: Kathmandu.
      await scheduleChristmas(h.env, new Date('2026-12-24T18:15:00Z'), { left: 20 })
      expect(note(h.sqlite, ids.RKTM).send_at).toBe('2026-12-24T18:15:00.000Z')
      expect(note(h.sqlite, ids.RLON).send_at).toBeNull()

      // 25 Dec 00:00Z: London.
      await scheduleChristmas(h.env, new Date('2026-12-25T00:00:00Z'), { left: 20 })
      expect(note(h.sqlite, ids.RLON).send_at).toBe('2026-12-25T00:00:00.000Z')
      expect(note(h.sqlite, ids.RNY).send_at).toBeNull()

      // 25 Dec 05:00Z: New York.
      await scheduleChristmas(h.env, new Date('2026-12-25T05:00:00Z'), { left: 20 })
      expect(note(h.sqlite, ids.RNY).send_at).toBe('2026-12-25T05:00:00.000Z')
      // Scheduling used the cached timezones: no extra users.info calls.
      expect(h.calls.filter((c) => c.method === 'users.info').length).toBe(4)
    } finally {
      h.restore()
    }
  })

  test('delivery at one person\'s midnight leaves everyone else alone', async () => {
    const h = setup()
    try {
      Object.assign(h.tzMap, { RLON: 'Europe/London', RNY: 'America/New_York' })
      const lon1 = addNote(h.sqlite, {
        sender: 'S1',
        recipient: 'RLON',
        feedTs: 'FEEDLON',
      })
      const lon2 = addNote(h.sqlite, { sender: 'S2', recipient: 'RLON' })
      const ny = addNote(h.sqlite, { sender: 'S1', recipient: 'RNY' })
      // A cancelled (opted out) note must never be delivered.
      const cancelled = addNote(h.sqlite, {
        sender: 'S1',
        recipient: 'RLON',
        status: 'cancelled',
        sendAt: '2026-12-24T00:00:00.000Z',
      })
      await warmTimezones(h.env, new Date(), { left: 10 })
      await scheduleChristmas(h.env, new Date('2026-12-25T00:00:00Z'), { left: 20 })
      // London is due now, New York is not.
      setSystemTime(new Date('2026-12-25T00:00:00Z'))
      await deliverAll(h.env, new Date('2026-12-25T00:00:00Z'), { left: 30 })

      expect(note(h.sqlite, lon1).status).toBe('sent')
      expect(note(h.sqlite, lon2).status).toBe('sent')
      expect(note(h.sqlite, cancelled).status).toBe('cancelled')
      expect(note(h.sqlite, ny).status).toBe('approved')

      // Both London notes travelled in one DM, to London's DM channel only.
      const posts = h.calls.filter((c) => c.method === 'chat.postMessage')
      expect(posts).toHaveLength(1)
      expect(posts[0]!.body.channel).toBe('D-RLON')
      expect(posts[0]!.body.text).toBe(M.deliveryFallback)
      // The feed line waits for the reveal step, so the DMs go first.
      expect(h.calls.find((c) => c.method === 'chat.update')).toBeUndefined()
      await revealSentFeedNotes(h.env, new Date('2026-12-25T00:00:00Z'), { left: 10 })
      // Revealed in the help channel, one edit, and not again next run.
      await revealSentFeedNotes(h.env, new Date('2026-12-25T00:01:00Z'), { left: 10 })
      expect(h.calls.filter((c) => c.method === 'chat.update')).toHaveLength(1)
      expect(note(h.sqlite, lon1).feed_ts).toBeNull()
      const feedEdit = h.calls.find((c) => c.method === 'chat.update')
      expect(feedEdit?.body.channel).toBe('C_HELP')
      expect(feedEdit?.body.ts).toBe('FEEDLON')

      // New York delivers at its own 05:00Z.
      await scheduleChristmas(h.env, new Date('2026-12-25T05:00:00Z'), { left: 20 })
      setSystemTime(new Date('2026-12-25T05:00:00Z'))
      await deliverAll(h.env, new Date('2026-12-25T05:00:00Z'), { left: 30 })
      expect(note(h.sqlite, ny).status).toBe('sent')
    } finally {
      h.restore()
    }
  })

  test('a failed timezone lookup waits for the last midnight before falling back to UTC', async () => {
    const h = setup()
    try {
      h.failUsers.add('RFAIL')
      const id = addNote(h.sqlite, { sender: 'S1', recipient: 'RFAIL' })
      await warmTimezones(h.env, new Date(), { left: 5 })
      expect((h.sqlite.query('SELECT COUNT(*) AS n FROM user_tz').get() as any).n).toBe(0)

      // 25 Dec 00:00Z is someone's midnight, but not the last one yet.
      await scheduleChristmas(h.env, new Date('2026-12-25T06:00:00Z'), { left: 20 })
      expect(note(h.sqlite, id).send_at).toBeNull()

      // After the last timezone's midnight, UTC is good enough and it goes out.
      await scheduleChristmas(h.env, new Date(LAST_MIDNIGHT_MS), { left: 20 })
      expect(note(h.sqlite, id).send_at).toBe('2026-12-25T00:00:00.000Z')
      setSystemTime(new Date(LAST_MIDNIGHT_MS))
      await deliverAll(h.env, new Date(LAST_MIDNIGHT_MS), { left: 20 })
      expect(note(h.sqlite, id).status).toBe('sent')
    } finally {
      h.restore()
    }
  })

  test('delivery spends a bounded budget per tick and resumes the rest next minute', async () => {
    const h = setup()
    try {
      const ids = ['RA', 'RB', 'RC', 'RD', 'RE'].map((r) =>
        addNote(h.sqlite, {
          sender: 'S1',
          recipient: r,
          sendAt: '2026-12-25T00:00:00.000Z',
        })
      )
      const now = new Date('2026-12-25T00:00:30Z')
      setSystemTime(now)
      // Each recipient costs 2 fetches (openDm + DM): budget 4 = two people.
      await deliverAll(h.env, now, { left: 4 })
      const afterOne = ids.map((id) => note(h.sqlite, id).status)
      expect(afterOne.filter((s) => s === 'sent')).toHaveLength(2)
      expect(afterOne.filter((s) => s === 'approved')).toHaveLength(3)

      await deliverAll(h.env, now, { left: 4 })
      await deliverAll(h.env, now, { left: 4 })
      expect(ids.map((id) => note(h.sqlite, id).status)).toEqual(['sent', 'sent', 'sent', 'sent', 'sent'])
      const posts = h.calls.filter((c) => c.method === 'chat.postMessage')
      expect(posts).toHaveLength(5)
      // Each person got exactly one DM.
      expect(new Set(posts.map((p) => p.body.channel)).size).toBe(5)
    } finally {
      h.restore()
    }
  })

  test('accounts whose timezone lookup always fails do not stall warming for everyone else', async () => {
    const h = setup()
    try {
      for (const r of ['RA1', 'RA2', 'RA3', 'RA4']) {
        h.failUsers.add(r)
        addNote(h.sqlite, { sender: 'S1', recipient: r })
      }
      // Sorted last by id, so a fixed order would never reach it.
      addNote(h.sqlite, { sender: 'S1', recipient: 'RZZ' })
      for (let i = 0; i < 25; i++) await warmTimezones(h.env, new Date(), { left: 4 })
      const row = h.sqlite.query("SELECT tz FROM user_tz WHERE user_id = 'RZZ'").get() as any
      expect(row?.tz).toBe('UTC')
    } finally {
      h.restore()
    }
  })

  test('scheduling caps live timezone lookups so the deliveries keep their budget', async () => {
    const h = setup()
    try {
      for (let i = 0; i < 20; i++) addNote(h.sqlite, { sender: 'S1', recipient: `RMISS${i}` })
      const budget = { left: 36 }
      await scheduleChristmas(h.env, new Date('2026-12-25T00:00:00Z'), budget)
      const lookups = h.calls.filter((c) => c.method === 'users.info').length
      expect(lookups).toBeLessThanOrEqual(6)
      expect(budget.left).toBe(36 - lookups)
      // The ones looked up are scheduled; the rest wait for the next run.
      const scheduled = (h.sqlite.query('SELECT COUNT(*) AS n FROM notes WHERE send_at IS NOT NULL').get() as any).n
      expect(scheduled).toBe(lookups)
    } finally {
      h.restore()
    }
  })

  test('a real note claimed while the demo clock runs behind is not due again at once', async () => {
    const h = setup()
    try {
      const now = new Date('2026-12-25T01:00:00Z')
      setSystemTime(now)
      h.sqlite.exec(
        `INSERT OR REPLACE INTO settings (key, value) VALUES ('demo_on', '1'), ('demo_now', '2026-12-20T00:00:00.000Z'), ('demo_set_at', '${now.toISOString()}')`
      )
      const id = addNote(h.sqlite, { sender: 'S1', recipient: 'RGONE', sendAt: '2026-12-25T00:00:00.000Z' })
      // Opening the DM fails: the note backs off on the real clock.
      h.failMethods.add('conversations.open')
      // runCron hands deliverAll the demo clock as its "now".
      await deliverAll(h.env, new Date('2026-12-20T00:00:00Z'), { left: 10 })
      expect(note(h.sqlite, id).status).toBe('approved')
      expect(Date.parse(note(h.sqlite, id).send_at)).toBeGreaterThan(now.getTime())
    } finally {
      h.restore()
    }
  })
})
