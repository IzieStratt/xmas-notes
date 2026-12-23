import { describe, expect, test, beforeEach, afterEach } from 'bun:test'
import Database from 'bun:sqlite'
import fs from 'node:fs'
import path from 'node:path'
import { handleEvent } from '../src/events'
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

function setup() {
  const sqlite = new Database(':memory:')
  const dir = path.join(import.meta.dir, '..', 'migrations')
  for (const file of fs.readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
    sqlite.exec(fs.readFileSync(path.join(dir, file), 'utf8'))
  }
  const posts: { channel?: string; text?: string; thread_ts?: string }[] = []
  const realFetch = globalThis.fetch
  globalThis.fetch = (async (input: any, init?: any) => {
    const url = String(input)
    const method = url.split('/api/')[1]?.split('?')[0] ?? url
    if (method === 'chat.postMessage') {
      const body = JSON.parse(String(init?.body ?? '{}'))
      posts.push(body)
      return new Response(JSON.stringify({ ok: true, ts: '999.001' }), { status: 200 })
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 })
  }) as any
  const env = {
    DB: d1Shim(sqlite),
    OWNER_ID: 'UOWNER0001',
    SLACK_BOT_TOKEN: 'x',
    REVIEW_CHANNEL_ID: 'C_REV',
    HELP_CHANNEL_ID: 'C_HELP',
    DEMO_CHANNEL_ID: 'C_DEMO',
  } as any
  return { env, posts, restore: () => (globalThis.fetch = realFetch) }
}

let harness: ReturnType<typeof setup>
beforeEach(() => {
  clearSettingsCache()
  harness = setup()
})
afterEach(() => harness.restore())

function dm(overrides: Record<string, unknown> = {}) {
  return {
    type: 'event_callback',
    event_id: `EV-${Math.random()}`,
    event: {
      type: 'message',
      channel: 'D0PEN0001',
      user: 'U_HUMAN001',
      text: 'hello bot',
      ...overrides,
    },
  }
}

describe('dm relay to the review channel', () => {
  test('a direct DM is relayed to the review channel', async () => {
    await handleEvent(harness.env, dm({ text: 'hey, question about notes' }))
    const relay = harness.posts.find((p) => p.channel === 'C_REV')
    expect(relay?.text).toContain('<@U_HUMAN001> sent the bot a DM')
    expect(relay?.text).toContain('> hey, question about notes')
    expect(relay?.thread_ts).toBeUndefined()
    // The usual nudge reply still goes to the DM.
    expect(harness.posts.some((p) => p.channel === 'D0PEN0001')).toBe(true)
  })

  test('a thread reply in an existing bot thread is relayed as a reply', async () => {
    await handleEvent(harness.env, dm({ thread_ts: '123.456', text: 'replying in the thread' }))
    const relay = harness.posts.find((p) => p.channel === 'C_REV')
    expect(relay?.text).toContain('<@U_HUMAN001> replied in a bot thread')
    expect(relay?.text).toContain('> replying in the thread')
  })

  test('multi-line DMs keep their lines', async () => {
    await handleEvent(harness.env, dm({ text: 'line one\nline two' }))
    const relay = harness.posts.find((p) => p.channel === 'C_REV')!
    expect(relay?.text).toContain('> line one')
    expect(relay?.text).toContain('> line two')
  })

  test('the bot itself is never relayed, so replies and deliveries stay quiet', async () => {
    await handleEvent(harness.env, dm({ bot_id: 'B0TBOT000', user: undefined, text: 'automated line' }))
    expect(harness.posts.some((p) => p.channel === 'C_REV')).toBe(false)
  })

  test('edits and deletions are not relayed', async () => {
    await handleEvent(harness.env, dm({ subtype: 'message_changed', text: 'edited' }))
    await handleEvent(harness.env, dm({ subtype: 'message_deleted', text: 'deleted' }))
    expect(harness.posts.some((p) => p.channel === 'C_REV')).toBe(false)
  })

  test('an empty text with no files relays nothing', async () => {
    await handleEvent(harness.env, dm({ text: '' }))
    expect(harness.posts.some((p) => p.channel === 'C_REV')).toBe(false)
  })

  test('a files-only DM relays an attachment note', async () => {
    await handleEvent(harness.env, dm({ text: '', files: [{ id: 'F1' }, { id: 'F2' }] }))
    const relay = harness.posts.find((p) => p.channel === 'C_REV')
    expect(relay?.text).toContain('sent the bot a DM')
    expect(relay?.text).toContain('2 attachments')
  })

  test('a relay failure never blocks the nudge reply', async () => {
    const realPost = harness.env
    harness.env.REVIEW_CHANNEL_ID = undefined
    await handleEvent(harness.env, dm())
    harness.env.REVIEW_CHANNEL_ID = (realPost as any).REVIEW_CHANNEL_ID
    expect(harness.posts.some((p) => p.channel === 'D0PEN0001')).toBe(true)
  })

  test('the same event id relays only once', async () => {
    const payload = { type: 'event_callback', event_id: 'EV-SAME', event: { type: 'message', channel: 'D0PEN0001', user: 'U_HUMAN001', text: 'once only' } }
    await handleEvent(harness.env, payload)
    await handleEvent(harness.env, payload)
    expect(harness.posts.filter((p) => p.channel === 'C_REV' && p.text?.includes('once only')).length).toBe(1)
  })
})
