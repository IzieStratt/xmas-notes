import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import fs from 'node:fs'
import path from 'node:path'
import { syncStatsCanvas } from '../src/admin'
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

describe('the stats canvas under concurrent callers', () => {
  test('two simultaneous syncs create one canvas, later changes edit it in place', async () => {
    const sqlite = new Database(':memory:')
    const dir = path.join(import.meta.dir, '..', 'migrations')
    for (const file of fs.readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
      sqlite.exec(fs.readFileSync(path.join(dir, file), 'utf8'))
    }
    const calls: { method: string; body: any }[] = []
    globalThis.fetch = (async (input: any, init?: any) => {
      const url = String(input)
      const method = url.split('/api/')[1]?.split('?')[0] ?? url
      const body = init?.body
        ? JSON.parse(String(init.body))
        : Object.fromEntries(new URL(url).searchParams)
      calls.push({ method, body })
      if (method === 'canvases.create') {
        return new Response(JSON.stringify({ ok: true, canvas_id: 'F123' }), { status: 200 })
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    }) as any
    const env = { DB: d1Shim(sqlite) } as any

    const [a, b] = await Promise.all([
      syncStatsCanvas(env),
      syncStatsCanvas(env, { waitMs: 1000 }),
    ])
    expect(a).toBeTruthy()
    expect(b).toBeTruthy()
    expect(a!.url).toBe('https://app.slack.com/docs/F123')
    expect(b!.url).toBe('https://app.slack.com/docs/F123')
    expect(calls.filter((c) => c.method === 'canvases.create')).toHaveLength(1)
    expect(calls.filter((c) => c.method === 'canvases.edit')).toHaveLength(0)

    // A change in the numbers edits the same canvas, never creates another.
    sqlite
      .prepare(
        "INSERT INTO notes (sender_id, recipient_id, body, status, created_at) VALUES ('US','UR','x','pending','2026-12-20T00:00:00.000Z')"
      )
      .run()
    const c = await syncStatsCanvas(env)
    expect(c!.created).toBe(false)
    expect(c!.changed).toBe(true)
    const edits = calls.filter((x) => x.method === 'canvases.edit')
    expect(edits).toHaveLength(1)
    expect(edits[0]!.body.canvas_id).toBe('F123')
    expect(calls.filter((x) => x.method === 'canvases.create')).toHaveLength(1)

    // Same numbers again: no Slack call at all.
    const before = calls.length
    const d = await syncStatsCanvas(env)
    expect(d!.changed).toBe(false)
    expect(calls.length).toBe(before)
  })
})
