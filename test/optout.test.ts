import { afterEach, describe, expect, test, setSystemTime } from 'bun:test'
import { Database } from 'bun:sqlite'
import fs from 'node:fs'
import path from 'node:path'
import { runOptIn, runOptOut } from '../src/flow-optout'
import { M, fmt } from '../src/messages'

const REAL_NOW = new Date('2026-12-19T12:00:00.000Z')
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
  setSystemTime(REAL_NOW)
  const sqlite = new Database(':memory:')
  const dir = path.join(import.meta.dir, '..', 'migrations')
  for (const file of fs.readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
    sqlite.exec(fs.readFileSync(path.join(dir, file), 'utf8'))
  }
  const calls: { method: string; body: any }[] = []
  let ts = 100
  const realFetch = globalThis.fetch
  globalThis.fetch = (async (input: any, init?: any) => {
    const url = String(input)
    const method = url.split('/api/')[1]?.split('?')[0] ?? url
    const body = init?.body
      ? JSON.parse(String(init.body))
      : Object.fromEntries(new URL(url).searchParams)
    calls.push({ method, body })
    let data: any = { ok: true }
    if (method === 'users.info') {
      const u = body.user
      data = {
        ok: true,
        user: {
          id: u,
          name: `user_${u}`,
          real_name: `User ${u}`,
          profile: { display_name: `User ${u}` },
          tz: 'UTC',
        },
      }
    } else if (method === 'conversations.open') {
      data = { ok: true, channel: { id: `D-${body.users[0]}` } }
    } else if (method === 'chat.postMessage' || method === 'chat.update') {
      ts += 1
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
  return { sqlite, env, calls, restore: () => (globalThis.fetch = realFetch) }
}

function addNote(
  sqlite: Database,
  row: {
    sender: string
    recipient: string
    status?: string
    reviewTs?: string | null
    senderTs?: string | null
    feedTs?: string | null
    rejectReason?: string | null
    rejectDetail?: string | null
  }
): number {
  const r = sqlite
    .prepare(
      `INSERT INTO notes (sender_id, recipient_id, body, status, review_ts, sender_ts, feed_ts,
                          reject_reason, reject_detail, created_at)
       VALUES (?, ?, 'merry christmas', ?, ?, ?, ?, ?, ?, '2026-12-19T00:00:00.000Z')`
    )
    .run(
      row.sender,
      row.recipient,
      row.status ?? 'approved',
      row.reviewTs ?? null,
      row.senderTs ?? null,
      row.feedTs ?? null,
      row.rejectReason ?? null,
      row.rejectDetail ?? null
    )
  return Number(r.lastInsertRowid)
}

const note = (sqlite: Database, id: number): any =>
  sqlite.query('SELECT * FROM notes WHERE id = ?').get(id)

describe('opting out and back in', () => {
  test('opt out cancels waiting notes only, tells senders, and opt in restores them', async () => {
    const h = setup()
    try {
      const approved = addNote(h.sqlite, {
        sender: 'U_S1',
        recipient: 'U_OPT',
        status: 'approved',
        reviewTs: 'REV1',
        senderTs: 'TS_S1',
        feedTs: 'FEED1',
      })
      const pending = addNote(h.sqlite, {
        sender: 'U_S2',
        recipient: 'U_OPT',
        status: 'pending',
        reviewTs: 'REV2',
        senderTs: null,
      })
      const sent = addNote(h.sqlite, {
        sender: 'U_S3',
        recipient: 'U_OPT',
        status: 'sent',
      })
      const outgoing = addNote(h.sqlite, {
        sender: 'U_OPT',
        recipient: 'U_OTHER',
        status: 'pending',
      })

      await runOptOut(h.env, 'U_OPT')

      expect(note(h.sqlite, approved).status).toBe('cancelled')
      expect(note(h.sqlite, approved).reject_reason).toBe('opted out')
      expect(note(h.sqlite, approved).reject_detail).toBe('approved')
      expect(note(h.sqlite, approved).feed_ts).toBeNull()
      expect(note(h.sqlite, pending).status).toBe('cancelled')
      expect(note(h.sqlite, pending).reject_detail).toBe('pending')
      // Already delivered and outgoing notes are not touched.
      expect(note(h.sqlite, sent).status).toBe('sent')
      expect(note(h.sqlite, outgoing).status).toBe('pending')
      const person = h.sqlite.query('SELECT opted_out, opted_out_at FROM people WHERE user_id = ?').get('U_OPT') as any
      expect(person.opted_out).toBe(1)
      expect(person.opted_out_at).toBeTruthy()

      const posts = h.calls.filter((c) => c.method === 'chat.postMessage')
      // Opted-out person gets the count; only the sender with a thread is DMed.
      expect(
        posts.some(
          (p) =>
            p.body.channel === 'D-U_OPT' &&
            p.body.text === fmt(M.optOutDoneN, { n: 2 })
        )
      ).toBe(true)
      const senderDms = posts.filter((p) => p.body.channel === 'D-U_S1')
      expect(senderDms).toHaveLength(1)
      expect(senderDms[0]!.body.thread_ts).toBe('TS_S1')
      expect(senderDms[0]!.body.text).toContain('opted out of xmas notes')
      expect(posts.some((p) => p.body.channel === 'D-U_S2')).toBe(false)
      expect(
        posts.some(
          (p) =>
            p.body.channel === 'C_REV' &&
            p.body.text === fmt(M.reviewOptOutCancelled, { user: 'U_OPT', n: 2 })
        )
      ).toBe(true)
      // The approved note's help-channel line was taken down.
      expect(
        h.calls.some((c) => c.method === 'chat.delete' && c.body.channel === 'C_HELP' && c.body.ts === 'FEED1')
      ).toBe(true)
      // Both review cards were rewritten as cancelled.
      const cardEdits = h.calls.filter(
        (c) => c.method === 'chat.update' && c.body.channel === 'C_REV'
      )
      expect(cardEdits.some((c) => c.body.ts === 'REV1')).toBe(true)
      expect(cardEdits.some((c) => c.body.ts === 'REV2')).toBe(true)

      const callsBefore = h.calls.length
      await runOptIn(h.env, 'U_OPT')

      expect(note(h.sqlite, approved).status).toBe('approved')
      expect(note(h.sqlite, approved).reject_reason).toBeNull()
      expect(note(h.sqlite, approved).reject_detail).toBeNull()
      expect(note(h.sqlite, approved).feed_ts).toBeTruthy()
      expect(note(h.sqlite, pending).status).toBe('pending')
      expect(note(h.sqlite, outgoing).status).toBe('pending')
      const back = h.sqlite.query('SELECT opted_out, opted_out_at FROM people WHERE user_id = ?').get('U_OPT') as any
      expect(back.opted_out).toBe(0)
      expect(back.opted_out_at).toBeNull()

      const after = h.calls.slice(callsBefore)
      const inPosts = after.filter((c) => c.method === 'chat.postMessage')
      expect(
        inPosts.some(
          (p) =>
            p.body.channel === 'D-U_OPT' &&
            p.body.text === fmt(M.optInDoneN, { n: 2 })
        )
      ).toBe(true)
      expect(
        inPosts.some(
          (p) =>
            p.body.channel === 'C_REV' &&
            p.body.text === fmt(M.reviewOptInRestored, { user: 'U_OPT', n: 2 })
        )
      ).toBe(true)
      // Approved note's feed line is back; sender is told in their thread.
      expect(inPosts.some((p) => p.body.channel === 'C_HELP')).toBe(true)
      const restoredDm = inPosts.find((p) => p.body.channel === 'D-U_S1')
      expect(restoredDm?.body.thread_ts).toBe('TS_S1')
      expect(restoredDm?.body.text).toContain('opted back in')
    } finally {
      h.restore()
    }
  })

  test('opting out twice is a no-op and opting in late restores nothing', async () => {
    const h = setup()
    try {
      const waiting = addNote(h.sqlite, {
        sender: 'U_S1',
        recipient: 'U_OPT',
        status: 'approved',
        reviewTs: 'REV1',
        senderTs: 'TS_S1',
      })
      await runOptOut(h.env, 'U_OPT')
      const before = h.calls.length
      await runOptOut(h.env, 'U_OPT')
      expect(h.calls.length).toBe(before)

      // Past their local midnight: opting back in clears opted_out but does
      // not put the cancelled notes back.
      setSystemTime(new Date('2026-12-25T00:00:01.000Z'))
      const callsBeforeIn = h.calls.length
      await runOptIn(h.env, 'U_OPT')
      expect(note(h.sqlite, waiting).status).toBe('cancelled')
      const back = h.sqlite.query('SELECT opted_out FROM people WHERE user_id = ?').get('U_OPT') as any
      expect(back.opted_out).toBe(0)
      const after = h.calls.slice(callsBeforeIn)
      const posts = after.filter((c) => c.method === 'chat.postMessage')
      expect(posts.some((p) => p.body.channel === 'D-U_OPT' && p.body.text === M.optInTooLate)).toBe(true)
      expect(
        posts.some(
          (p) =>
            p.body.channel === 'C_REV' &&
            p.body.text === fmt(M.reviewOptInLate, { user: 'U_OPT' })
        )
      ).toBe(true)
    } finally {
      h.restore()
    }
  })
})
