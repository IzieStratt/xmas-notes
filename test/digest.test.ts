import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import fs from 'node:fs'
import path from 'node:path'
import { refreshDigest } from '../src/digest'
import { M, fmt } from '../src/messages'
import { clearSettingsCache } from '../src/settings'

function d1Shim(sqlite: Database): any {
  const make = (sql: string, params: unknown[] = []): any => ({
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
      return { meta: { changes: r?.changes ?? 0, last_row_id: Number(r?.lastInsertRowid ?? 0) } }
    },
  })
  return {
    prepare: (sql: string) => make(sql),
    async batch(stmts: any[]) {
      const out = []
      for (const s of stmts) out.push(await s.run())
      return out
    },
  }
}

let realFetch: typeof fetch
beforeEach(() => {
  realFetch = globalThis.fetch
  clearSettingsCache()
})
afterEach(() => {
  globalThis.fetch = realFetch
  clearSettingsCache()
})

function setup() {
  const sqlite = new Database(':memory:')
  const dir = path.join(import.meta.dir, '..', 'migrations')
  for (const file of fs.readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
    sqlite.exec(fs.readFileSync(path.join(dir, file), 'utf8'))
  }
  const calls: { method: string; body: any }[] = []
  let ts = 100
  globalThis.fetch = (async (input: any, init?: any) => {
    const url = String(input)
    const method = url.split('/api/')[1]?.split('?')[0] ?? url
    const body = init?.body
      ? JSON.parse(String(init.body))
      : Object.fromEntries(new URL(url).searchParams)
    calls.push({ method, body })
    let data: any = { ok: true }
    if (method === 'chat.postMessage' || method === 'chat.update') {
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
  const note = (reviewTs: string, redacted = 0) =>
    sqlite
      .prepare(
        `INSERT INTO notes (sender_id, recipient_id, body, status, review_ts, review_channel, review_redacted, created_at)
         VALUES ('US', 'UR', 'merry', 'pending', ?, 'C_REV', ?, '2026-12-19T00:00:00.000Z')`
      )
      .run(reviewTs, redacted)
  return { sqlite, env, calls, note }
}

describe('the pinned review digest', () => {
  test('posts once, edits in place on changes, skips redacted cards for the link', async () => {
    const h = setup()
    h.note('CARD1')
    h.note('NOTICE_REDACTED', 1)
    h.note('CARD2')

    await refreshDigest(h.env)

    const posts1 = h.calls.filter((c) => c.method === 'chat.postMessage')
    expect(posts1).toHaveLength(1)
    expect(posts1[0]!.body.channel).toBe('C_REV')
    expect(posts1[0]!.body.text).toBe(fmt(M.digestN, { n: 3 }))
    const url1 = posts1[0]!.body.blocks[1].elements[0].url as string
    expect(url1).toContain('pCARD1')
    expect(url1).not.toContain('NOTICE_REDACTED')
    const digestTs = (h.sqlite.query("SELECT value FROM settings WHERE key = 'digest_ts'").get() as any)
      .value as string
    expect(h.calls.filter((c) => c.method === 'pins.add')).toHaveLength(1)

    // Same queue: a second refresh is a no-op.
    const before = h.calls.length
    await refreshDigest(h.env)
    expect(h.calls.length).toBe(before)

    // One card decided: the same digest message is edited, not reposted or
    // re-pinned.
    h.sqlite.prepare("UPDATE notes SET status = 'approved' WHERE review_ts = 'CARD1'").run()
    await refreshDigest(h.env)
    const posts2 = h.calls.filter((c) => c.method === 'chat.postMessage')
    expect(posts2).toHaveLength(1)
    const updates = h.calls.filter((c) => c.method === 'chat.update')
    expect(updates).toHaveLength(1)
    expect(updates[0]!.body.ts).toBe(digestTs)
    expect(updates[0]!.body.text).toBe(fmt(M.digestN, { n: 2 }))
    const url2 = updates[0]!.body.blocks[1].elements[0].url as string
    expect(url2).toContain('pCARD2')
    expect(h.calls.filter((c) => c.method === 'pins.add')).toHaveLength(1)
  })
})
