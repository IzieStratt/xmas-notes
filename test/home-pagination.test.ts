import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import fs from 'node:fs'
import path from 'node:path'
import { homeBlocks } from '../src/home'
import { clearReviewerCache } from '../src/roles'
import { clearSettingsCache } from '../src/settings'

const SENDER = 'UPAGESEND1'
const RECIPIENT = 'UPAGEREC1'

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
  clearReviewerCache()
})
afterEach(() => {
  globalThis.fetch = realFetch
  clearSettingsCache()
  clearReviewerCache()
})

function setup(count: number) {
  const sqlite = new Database(':memory:')
  const dir = path.join(import.meta.dir, '..', 'migrations')
  for (const file of fs.readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
    sqlite.exec(fs.readFileSync(path.join(dir, file), 'utf8'))
  }
  const add = sqlite.prepare(
    "INSERT INTO notes (sender_id, recipient_id, body, status, created_at) VALUES (?, ?, ?, 'approved', ?)"
  )
  for (let i = 1; i <= count; i++) {
    const body = `note-${String(i).padStart(2, '0')}`
    add.run(SENDER, RECIPIENT, body, `2026-12-19T00:${String(i).padStart(2, '0')}:00.000Z`)
  }
  globalThis.fetch = (async (input: any) => {
    const url = new URL(String(input))
    const method = url.pathname.split('/api/')[1] ?? ''
    let data: any = { ok: true }
    if (method === 'users.info') {
      data = { ok: true, user: { id: url.searchParams.get('user'), name: 'recipient', profile: {}, tz: 'UTC' } }
    } else if (method === 'conversations.members') {
      data = { ok: true, members: [], response_metadata: { next_cursor: '' } }
    }
    return new Response(JSON.stringify(data), { status: 200 })
  }) as any
  const env = {
    DB: d1Shim(sqlite),
    OWNER_ID: SENDER, // owner can review, so no extra Slack lookups
    SLACK_BOT_TOKEN: 'x',
    REVIEW_CHANNEL_ID: 'C_REV',
    HELP_CHANNEL_ID: 'C_HELP',
    DEMO_CHANNEL_ID: 'C_DEMO',
  } as any
  return { env }
}

function textOf(blocks: any[]): string {
  return JSON.stringify(blocks)
}

describe('App Home notes pagination', () => {
  test('shows 20 latest notes and pages through the rest', async () => {
    const { env } = setup(25)
    const page1 = await homeBlocks(env, SENDER, 'notes', 1)
    expect(textOf(page1)).toContain('note-25')
    expect(textOf(page1)).toContain('note-06')
    expect(textOf(page1)).not.toContain('note-05')
    expect(textOf(page1)).toContain('showing 1-20 of 25 notes · page 1 of 2')
    const next = page1.find((b: any) => b.type === 'actions' && b.elements?.some((e: any) => e.action_id === 'home_notes_next'))
    expect(JSON.stringify(next)).toContain('"value":"2"')

    const page2 = await homeBlocks(env, SENDER, 'notes', 2)
    expect(textOf(page2)).toContain('note-05')
    expect(textOf(page2)).toContain('note-01')
    expect(textOf(page2)).not.toContain('note-06')
    expect(textOf(page2)).toContain('showing 21-25 of 25 notes · page 2 of 2')
    const prev = page2.find((b: any) => b.type === 'actions' && b.elements?.some((e: any) => e.action_id === 'home_notes_prev'))
    expect(JSON.stringify(prev)).toContain('"value":"1"')
  })

  test('17 notes all fit on one page with no pager', async () => {
    const { env } = setup(17)
    const page = await homeBlocks(env, SENDER, 'notes', 1)
    expect(textOf(page)).toContain('note-01')
    expect(textOf(page)).toContain('note-17')
    expect(textOf(page)).toContain('showing 1-17 of 17 notes · page 1 of 1')
    expect(textOf(page)).not.toContain('home_notes_prev')
    expect(textOf(page)).not.toContain('home_notes_next')
  })
})
