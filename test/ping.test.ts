import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { composePing, parsePing, sendAdminPing, adminPingModal, submitAdminPing, pingDefaults, type PingOptions } from '../src/ping'
import { homeBlocks } from '../src/home'
import { handleSiteRequest } from '../orchard/site'
import { clearSettingsCache } from '../src/settings'
import { clearReviewerCache } from '../src/roles'
import { M } from '../src/messages'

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

const ADMIN = 'UPINGADMIN'
const PUBLIC_CHANNEL = 'C_PUBLIC01'

// Captures every chat.postMessage the code sends, in order.
let posted: { channel: string; text: string }[] = []
let slackFails = false

function stubFetch(): typeof fetch {
  return (async (input: any, init?: any) => {
    const url = new URL(String(input))
    const method = url.pathname.split('/api/')[1] ?? ''
    let data: any = { ok: true }
    if (method === 'chat.postMessage') {
      if (slackFails) data = { ok: false, error: 'channel_not_found' }
      else {
        const body = JSON.parse(init?.body ?? '{}')
        posted.push({ channel: body.channel, text: body.text })
      }
    } else if (method === 'users.info') {
      data = {
        ok: true,
        user: { id: url.searchParams.get('user'), name: 'someone', profile: {}, tz: 'UTC' },
      }
    }
    return new Response(JSON.stringify(data), { status: 200 })
  }) as unknown as typeof fetch
}

function setup(overrides: Record<string, string> = {}) {
  const sqlite = new Database(':memory:')
  const dir = path.join(import.meta.dir, '..', 'migrations')
  for (const file of fs.readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
    sqlite.exec(fs.readFileSync(path.join(dir, file), 'utf8'))
  }
  sqlite
    .prepare("INSERT INTO people (user_id, first_seen, is_admin) VALUES (?, '2026-12-01T00:00:00.000Z', 1)")
    .run(ADMIN)
  for (const [key, value] of Object.entries(overrides)) {
    sqlite.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run(key, value)
  }
  const env = {
    DB: d1Shim(sqlite),
    OWNER_ID: ADMIN,
    HELP_CHANNEL_ID: PUBLIC_CHANNEL,
    REVIEW_CHANNEL_ID: 'C_REV',
  } as any
  return { sqlite, env }
}

const opts = (over: Partial<PingOptions> = {}): PingOptions => ({
  message: 'notes close soon!',
  mention: 'channel',
  style: 'inline',
  threadEmoji: false,
  ...over,
})

beforeEach(() => {
  posted = []
  slackFails = false
  globalThis.fetch = stubFetch()
  clearSettingsCache()
  clearReviewerCache()
})

afterEach(() => {
  clearSettingsCache()
  clearReviewerCache()
})

describe('composePing', () => {
  test('inline puts the @ping at the end of the message', () => {
    expect(composePing(opts())).toEqual(['notes close soon!\n\n<!channel>'])
  })

  test('separate posts the @ping as its own message right after', () => {
    expect(composePing(opts({ style: 'separate' }))).toEqual(['notes close soon!', '<!channel>'])
  })

  test('no @ping means the message goes out alone', () => {
    expect(composePing(opts({ mention: '' }))).toEqual(['notes close soon!'])
  })

  test('the :thread: emoji always comes after everything else', () => {
    expect(composePing(opts({ style: 'separate', threadEmoji: true }))).toEqual([
      'notes close soon!',
      '<!channel>',
      ':thread:',
    ])
    expect(composePing(opts({ mention: '', threadEmoji: true }))).toEqual([
      'notes close soon!',
      ':thread:',
    ])
  })

  test('@here maps to the here broadcast token', () => {
    expect(composePing(opts({ mention: 'here', style: 'separate' }))[1]).toBe('<!here>')
  })
})

describe('parsePing', () => {
  test('an empty message is refused', () => {
    expect(parsePing({ message: '   ', mention: 'channel', style: 'inline', threadEmoji: false })).toEqual({
      error: M.pingErrEmpty,
    })
  })

  test('an over-long message is refused', () => {
    const r = parsePing({ message: 'x'.repeat(2001), mention: 'channel', style: 'inline', threadEmoji: false })
    expect('error' in r && r.error).toContain('2000')
  })

  test('unknown mention and style values are refused', () => {
    expect('error' in parsePing({ message: 'hi', mention: 'everyone', style: 'inline', threadEmoji: false })).toBe(true)
    expect('error' in parsePing({ message: 'hi', mention: 'channel', style: 'thread', threadEmoji: false })).toBe(true)
  })

  test('defaults fill in and the message is trimmed', () => {
    const r = parsePing({ message: '  hi there  ', mention: undefined, style: undefined, threadEmoji: false })
    expect('options' in r && r.options).toEqual({
      message: 'hi there',
      mention: 'channel',
      style: 'inline',
      threadEmoji: false,
    })
  })
})

describe('sendAdminPing', () => {
  test('posts every message to the public channel, in order, and saves the format', async () => {
    const { sqlite, env } = setup()
    const r = await sendAdminPing(env, ADMIN, opts({ style: 'separate', threadEmoji: true }))
    expect(r.channel).toBe(PUBLIC_CHANNEL)
    expect(posted.map((p) => p.text)).toEqual(['notes close soon!', '<!channel>', ':thread:'])
    expect(posted.every((p) => p.channel === PUBLIC_CHANNEL)).toBe(true)
    const saved = (k: string) =>
      (sqlite.query('SELECT value FROM settings WHERE key = ?').get(k) as any)?.value
    expect(saved('ping_mention')).toBe('channel')
    expect(saved('ping_style')).toBe('separate')
    expect(saved('ping_thread_emoji')).toBe('1')
    const audit = sqlite.query('SELECT action, target FROM audit').all() as any[]
    expect(audit.some((a) => a.action === 'ping' && a.target === PUBLIC_CHANNEL)).toBe(true)
  })

  test('a Slack failure propagates and posts nothing partial quietly', async () => {
    const { env } = setup()
    slackFails = true
    await expect(sendAdminPing(env, ADMIN, opts({ style: 'separate' }))).rejects.toThrow(
      'slack chat.postMessage: channel_not_found'
    )
    expect(posted).toHaveLength(0)
  })
})

describe('adminPingModal', () => {
  test('prefills the format from the saved settings', async () => {
    const { env } = setup({ ping_mention: 'here', ping_style: 'separate', ping_thread_emoji: '1' })
    const view: any = await adminPingModal(env)
    expect(view.callback_id).toBe('admin_ping')
    expect(view.title.text).toBe(M.pingModalTitle)
    expect(view.title.text.length).toBeLessThanOrEqual(24)
    const byBlock = (id: string) => view.blocks.find((b: any) => b.block_id === id)
    expect(byBlock('block_ping_mention').element.initial_option.value).toBe('here')
    expect(byBlock('block_ping_style').element.initial_option.value).toBe('separate')
    expect(byBlock('block_ping_emoji').element.initial_option.value).toBe('1')
    expect(byBlock('block_ping_message').element.max_length).toBe(2000)
  })

  test('defaults when nothing was saved yet', async () => {
    const { env } = setup()
    const d = await pingDefaults(env)
    expect(d.mention).toBe('channel')
    expect(d.style).toBe('inline')
    expect(d.threadEmoji).toBe(false)
  })
})

describe('submitAdminPing', () => {
  const viewPayload = (over: Record<string, any> = {}) => ({
    user: { id: ADMIN },
    view: {
      state: {
        values: {
          block_ping_message: { message: { value: 'hi everyone' } },
          block_ping_mention: { mention: { selected_option: { value: 'channel' } } },
          block_ping_style: { style: { selected_option: { value: 'inline' } } },
          block_ping_emoji: { emoji: { selected_option: { value: '0' } } },
        },
      },
    },
    ...over,
  })

  test('an admin submission posts the ping and closes cleanly', async () => {
    const { env } = setup()
    const r = await submitAdminPing(env, viewPayload())
    expect(r).toEqual({})
    expect(posted.map((p) => p.text)).toEqual(['hi everyone\n\n<!channel>'])
  })

  test('an empty message comes back as an inline error, posting nothing', async () => {
    const { env } = setup()
    const payload = viewPayload()
    payload.view.state.values.block_ping_message.message.value = '  '
    const r: any = await submitAdminPing(env, payload)
    expect(r.response_action).toBe('errors')
    expect(r.errors.block_ping_message).toBe(M.pingErrEmpty)
    expect(posted).toHaveLength(0)
  })

  test('a non-admin submission is ignored', async () => {
    const { sqlite, env } = setup()
    const other = 'UNOTALLOW1'
    sqlite
      .prepare("INSERT INTO people (user_id, first_seen, is_admin) VALUES (?, '2026-12-01T00:00:00.000Z', 0)")
      .run(other)
    const payload: any = {
      user: { id: other },
      view: {
        state: {
          values: {
            block_ping_message: { message: { value: 'hi everyone' } },
            block_ping_mention: { mention: { selected_option: { value: 'channel' } } },
            block_ping_style: { style: { selected_option: { value: 'inline' } } },
            block_ping_emoji: { emoji: { selected_option: { value: '0' } } },
          },
        },
      },
    }
    const r = await submitAdminPing(env, payload)
    expect(r).toEqual({})
    expect(posted).toHaveLength(0)
  })
})

describe('the admin home page carries the ping button', () => {
  test('the admin actions row includes admin_ping', async () => {
    const { env } = setup()
    const blocks = await homeBlocks(env, ADMIN, 'admin')
    const actionIds = blocks
      .flatMap((b: any) => (b.type === 'actions' ? b.elements : []))
      .map((e: any) => e.action_id)
    expect(actionIds).toContain('admin_ping')
  })
})

describe('the dashboard ping API, end to end', () => {
  let runtime: any
  let sqlite: Database

  const cookieFor = (userId: string) => {
    const token = 'testtoken123'
    sqlite
      .prepare('INSERT OR REPLACE INTO site_sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)')
      .run(createHash('sha256').update(token).digest('hex'), userId, new Date().toISOString(), '2099-01-01T00:00:00Z')
    return `xmas_admin=${token}`
  }

  const post = async (
    body: Record<string, unknown>,
    userId = ADMIN,
    path = '/admin/api/ping'
  ): Promise<Response> => {
    const res = await handleSiteRequest(
      new Request(`http://localhost${path}`, {
        method: 'POST',
        headers: { cookie: cookieFor(userId), 'content-type': 'application/json' },
        body: JSON.stringify(body),
      }),
      runtime
    )
    if (!res) throw new Error('no route matched')
    return res
  }

  const saved = (k: string) =>
    (sqlite.query('SELECT value FROM settings WHERE key = ?').get(k) as any)?.value

  beforeEach(() => {
    const s = setup()
    sqlite = s.sqlite
    runtime = { env: s.env, db: s.env.DB, pool: {}, close: async () => {} }
  })

  test('a signed-in admin posts through the real site handler to Slack', async () => {
    const res = await post({
      message: 'the event is live!',
      mention: 'channel',
      style: 'separate',
      threadEmoji: true,
    })
    expect(res.status).toBe(200)
    const data: any = await res.json()
    expect(data.ok).toBe(true)
    expect(data.messages).toBe(3)
    expect(posted.map((p) => p.text)).toEqual(['the event is live!', '<!channel>', ':thread:'])
    expect(posted.every((p) => p.channel === PUBLIC_CHANNEL)).toBe(true)
    const audit = sqlite.query('SELECT action FROM audit').all() as any[]
    expect(audit.some((a) => a.action === 'ping')).toBe(true)
  })

  test('an empty message is a 400, sending nothing', async () => {
    const res = await post({ message: '  ' })
    expect(res.status).toBe(400)
    expect(posted).toHaveLength(0)
  })

  test('a Slack failure comes back as a 502 with the Slack error named', async () => {
    slackFails = true
    const res = await post({ message: 'hi' })
    expect(res.status).toBe(502)
    const data: any = await res.json()
    expect(data.error).toContain('channel_not_found')
  })

  test('settings saves and validates the ping format keys', async () => {
    const good = await post(
      { ping_mention: 'here', ping_style: 'separate', ping_thread_emoji: true },
      ADMIN,
      '/admin/api/settings'
    )
    expect(good.status).toBe(200)
    expect(saved('ping_mention')).toBe('here')
    expect(saved('ping_style')).toBe('separate')
    expect(saved('ping_thread_emoji')).toBe('1')
    const bad = await post({ ping_mention: 'everyone' }, ADMIN, '/admin/api/settings')
    expect(bad.status).toBe(400)
    const badStyle = await post({ ping_style: 'shout' }, ADMIN, '/admin/api/settings')
    expect(badStyle.status).toBe(400)
  })

  test('a cross-origin POST is refused before it touches anything', async () => {
    const res = await handleSiteRequest(
      new Request('http://localhost/admin/api/ping', {
        method: 'POST',
        headers: {
          cookie: cookieFor(ADMIN),
          'content-type': 'application/json',
          origin: 'https://evil.dino.icu',
        },
        body: JSON.stringify({ message: 'hello' }),
      }),
      runtime
    )
    expect(res?.status).toBe(403)
    expect(posted).toHaveLength(0)
  })
})
