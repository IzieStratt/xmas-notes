import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import fs from 'node:fs'
import path from 'node:path'
import { repairDirtyCards } from '../src/cron'
import { approvedCard } from '../src/cards'
import { editCard } from '../src/flow-review'
import { M } from '../src/messages'
import { getNote } from '../src/notes'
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

describe('cards left stale by a failed edit', () => {
  test('the note is flagged card_dirty and the cron rebuilds the approved card', async () => {
    const sqlite = new Database(':memory:')
    const dir = path.join(import.meta.dir, '..', 'migrations')
    for (const file of fs.readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
      sqlite.exec(fs.readFileSync(path.join(dir, file), 'utf8'))
    }
    const r = sqlite
      .prepare(
        `INSERT INTO notes (sender_id, recipient_id, body, status, reviewed_by, reviewed_at, review_ts, review_channel, created_at)
         VALUES ('US', 'UR', 'merry christmas', 'approved', 'UREV', '2026-12-20T00:00:00.000Z', 'CARD1', 'C_REV', '2026-12-19T00:00:00.000Z')`
      )
      .run()
    const id = Number(r.lastInsertRowid)
    const env = {
      DB: d1Shim(sqlite),
      OWNER_ID: 'UOWN',
      SLACK_BOT_TOKEN: 'x',
      REVIEW_CHANNEL_ID: 'C_REV',
      HELP_CHANNEL_ID: 'C_HELP',
      DEMO_CHANNEL_ID: 'C_DEMO',
    } as any

    const calls: { method: string; body: any }[] = []
    let failUpdate = true
    globalThis.fetch = (async (input: any, init?: any) => {
      const url = String(input)
      const method = url.split('/api/')[1]?.split('?')[0] ?? url
      const body = init?.body
        ? JSON.parse(String(init.body))
        : Object.fromEntries(new URL(url).searchParams)
      calls.push({ method, body })
      if (method === 'users.info') {
        return new Response(
          JSON.stringify({ ok: true, user: { id: body.user, name: 'x', tz: 'UTC' } }),
          { status: 200 }
        )
      }
      if (method === 'chat.update' && failUpdate) {
        return new Response('down', { status: 500 })
      }
      return new Response(JSON.stringify({ ok: true, ts: '999.1' }), { status: 200 })
    }) as any

    const note = (await getNote(env.DB, id))!
    await expect(
      editCard(env, note, approvedCard(note, { n: 1, cap: 50, recipientName: '<@UR>', images: [] }))
    ).rejects.toThrow()
    const dirty = sqlite.query('SELECT card_dirty FROM notes WHERE id = ?').get(id) as any
    expect(dirty.card_dirty).toBe(1)

    // Slack recovers: the repair step rebuilds the card from the real status.
    failUpdate = false
    calls.length = 0
    await repairDirtyCards(env, new Date(), { left: 20 })
    const updates = calls.filter((c) => c.method === 'chat.update')
    expect(updates).toHaveLength(1)
    expect(updates[0]!.body.channel).toBe('C_REV')
    expect(updates[0]!.body.ts).toBe('CARD1')
    const blocks = JSON.stringify(updates[0]!.body.blocks)
    expect(blocks).toContain(M.btnRetract)
    expect(blocks).not.toContain('review_approve')
    expect(blocks).not.toContain('review_reject')
    const clean = sqlite.query('SELECT card_dirty FROM notes WHERE id = ?').get(id) as any
    expect(clean.card_dirty).toBe(0)
  })
})
