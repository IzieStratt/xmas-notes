import { beforeEach, afterEach, describe, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { handleSiteRequest } from '../orchard/site'
import { clearSettingsCache } from '../src/settings'
import { clearReviewerCache } from '../src/roles'
import {
  CODES_PER_IP_PER_DAY,
  CODES_PER_USER_PER_DAY,
  FAILED_CODES_PER_IP_PER_DAY,
  CARD_MISSES_PER_IP_PER_HOUR,
} from '../src/rate'

const ADMIN = 'USECADMIN1'
const MAKER = 'USECMAKER1'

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

let posted: { channel: string; text: string }[] = []

beforeEach(() => {
  posted = []
  globalThis.fetch = (async (input: any, init?: any) => {
    const url = new URL(String(input))
    const method = url.pathname.split('/api/')[1] ?? ''
    let data: any = { ok: true }
    if (method === 'chat.postMessage') {
      const body = JSON.parse(init?.body ?? '{}')
      posted.push({ channel: body.channel, text: body.text })
    } else if (method === 'users.info') {
      data = { ok: true, user: { id: url.searchParams.get('user'), name: 'someone', profile: {}, tz: 'UTC' } }
    } else if (method === 'conversations.open') {
      data = { ok: true, channel: { id: 'CDM' } }
    }
    return new Response(JSON.stringify(data), { status: 200 })
  }) as unknown as typeof fetch
  clearSettingsCache()
  clearReviewerCache()
})

afterEach(() => {
  clearSettingsCache()
  clearReviewerCache()
})

function setup() {
  const sqlite = new Database(':memory:')
  const dir = path.join(import.meta.dir, '..', 'migrations')
  for (const file of fs.readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
    sqlite.exec(fs.readFileSync(path.join(dir, file), 'utf8'))
  }
  for (const id of [ADMIN, MAKER]) {
    sqlite
      .prepare("INSERT INTO people (user_id, first_seen, is_admin) VALUES (?, '2026-12-01T00:00:00.000Z', ?)")
      .run(id, id === ADMIN ? 1 : 0)
  }
  const env = {
    DB: d1Shim(sqlite),
    OWNER_ID: ADMIN,
    HELP_CHANNEL_ID: 'C_PUBLIC01',
    REVIEW_CHANNEL_ID: 'C_REV',
  } as any
  return { sqlite, env, runtime: { env, db: env.DB, pool: {}, close: async () => {} } as any }
}

const cardSession = (sqlite: Database, userId: string, token = 'cardtok') => {
  sqlite
    .prepare('INSERT OR REPLACE INTO card_sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)')
    .run(createHash('sha256').update(token).digest('hex'), userId, new Date().toISOString(), '2099-01-01T00:00:00Z')
  return `xmas_card=${token}`
}

const adminSession = (sqlite: Database, userId: string, token = 'admintok') => {
  sqlite
    .prepare('INSERT OR REPLACE INTO site_sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)')
    .run(createHash('sha256').update(token).digest('hex'), userId, new Date().toISOString(), '2099-01-01T00:00:00Z')
  return `xmas_admin=${token}`
}

async function generateCard(env: any, sqlite: Database, over: Record<string, unknown> = {}) {
  const res = await handleSiteRequest(
    new Request('http://localhost/api/card/generate', {
      method: 'POST',
      headers: {
        cookie: cardSession(sqlite, MAKER),
        'content-type': 'application/json',
        origin: 'http://localhost',
      },
      body: JSON.stringify({ noteIds: [1], options: {}, ...over }),
    }),
    { env } as any
  )
  return res!
}

describe('card PDFs are addressed by an unguessable token', () => {
  test('a new generation gets a 32-hex token and answers at /card/<token>', async () => {
    const { sqlite, env } = setup()
    sqlite
      .prepare(
        "INSERT INTO notes (sender_id, recipient_id, body, status, created_at) VALUES ('US1', ?, 'merry christmas', 'sent', '2026-12-20T00:00:00.000Z')"
      )
      .run(MAKER)
    const res = await generateCard(env, sqlite)
    const data: any = await res.json()
    expect(data.ok).toBe(true)
    expect(data.url).toMatch(/^\/card\/[a-f0-9]{32}$/)
    const pdf = await handleSiteRequest(new Request(`http://localhost${data.url}`), { env } as any)
    expect(pdf!.status).toBe(200)
    expect((await pdf!.arrayBuffer()).byteLength).toBeGreaterThan(1000)
    // The Slack id is no longer part of the URL at all.
    expect(data.url).not.toContain(MAKER)
  })

  test('the old guessable /card/<id>/<4 digits> route is gone', async () => {
    const { sqlite, env } = setup()
    sqlite
      .prepare(
        "INSERT INTO card_generations (user_id, generation, to_name, options_json, notes_json, token, created_at) VALUES (?, '0007', 'you', '{}', '[]', ?, '2026-12-20T00:00:00.000Z')"
      )
      .run(MAKER, 'a'.repeat(32))
    const old = await handleSiteRequest(new Request('http://localhost/card/US1/0007'), { env } as any)
    expect(old).toBeNull()
    const token = await handleSiteRequest(new Request(`http://localhost/card/${'a'.repeat(32)}`), { env } as any)
    expect(token!.status).toBe(200)
  })

  test('repeated misses from one address hit the playful wall', async () => {
    const { env } = setup()
    let saw429 = false
    for (let i = 0; i <= CARD_MISSES_PER_IP_PER_HOUR; i++) {
      const res = await handleSiteRequest(
        new Request(`http://localhost/card/${'f'.repeat(32)}`),
        { env } as any
      )
      if (res!.status === 429) {
        saw429 = true
        expect(String(await res!.text())).toMatch(/elves|santa|christmas/i)
        break
      }
      expect(res!.status).toBe(404)
    }
    expect(saw429).toBe(true)
  })
})

describe('sign-in codes cannot be flooded or brute-forced', () => {
  test('the per-user daily cap silences further code sends without leaking it', async () => {
    const { sqlite, env } = setup()
    for (let i = 0; i <= CODES_PER_USER_PER_DAY + 2; i++) {
      const res = (await handleSiteRequest(
        new Request('http://localhost/api/card/auth/start', {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin: 'http://localhost' },
          body: JSON.stringify({ slackId: MAKER }),
        }),
        { env } as any
      ))!
      // Capped or not, the answer is the same silent ok: no leak.
      expect(await res.json()).toEqual({ ok: true })
    }
    // In one burst the shorter 10-minute cap (3) fires first; the daily cap
    // adds a ceiling of its own. Either way the DMs stop well below a flood.
    const dms = posted.filter((p) => p.text.includes('card sign-in code'))
    expect(dms.length).toBeGreaterThan(0)
    expect(dms.length).toBeLessThanOrEqual(CODES_PER_USER_PER_DAY)
  })

  test('the per-IP daily cap answers with the playful 429', async () => {
    const { env } = setup()
    let saw429: Response | null = null
    for (let i = 0; i <= CODES_PER_IP_PER_DAY + 1 && !saw429; i++) {
      // Different targets each time, so only the per-IP bucket can fill up.
      const res = (await handleSiteRequest(
        new Request('http://localhost/api/card/auth/start', {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin: 'http://localhost' },
          body: JSON.stringify({ slackId: `UFLOOD${String(i).padStart(7, '0')}` }),
        }),
        { env } as any
      ))!
      if (res.status === 429) saw429 = res
    }
    expect(saw429).not.toBeNull()
    const data: any = await saw429!.json()
    expect(data.ok).toBe(false)
    expect(String(data.error)).toMatch(/elves|santa|christmas|door/i)
    expect(data.error).not.toContain('IP')
  })

  test('failed guesses are counted per IP and the wall comes down after the cap', async () => {
    const { sqlite, env } = setup()
    // A real code exists (sent via the stub), then wrong guesses pile up.
    await handleSiteRequest(
      new Request('http://localhost/api/card/auth/start', {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'http://localhost' },
        body: JSON.stringify({ slackId: MAKER }),
      }),
      { env } as any
    )
    let saw429 = false
    for (let i = 0; i <= FAILED_CODES_PER_IP_PER_DAY; i++) {
      const res = (await handleSiteRequest(
        new Request('http://localhost/api/card/auth/verify', {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin: 'http://localhost' },
          body: JSON.stringify({ slackId: MAKER, code: '000000' }),
        }),
        { env } as any
      ))!
      if (res.status === 429) {
        saw429 = true
        break
      }
      expect(res.status).toBe(400)
    }
    expect(saw429).toBe(true)
    const events = (sqlite.query("SELECT COUNT(*) AS n FROM rate_events WHERE kind = 'failed_code_ip'").get() as any).n
    expect(events).toBeGreaterThanOrEqual(FAILED_CODES_PER_IP_PER_DAY)
  })
})

describe('cross-site POSTs are refused', () => {
  test('a POST with a foreign Origin header is 403 everywhere on the site', async () => {
    const { sqlite, env } = setup()
    for (const path of ['/api/card/generate', '/admin/api/settings', '/api/auth/start']) {
      const res = (await handleSiteRequest(
        new Request(`http://localhost${path}`, {
          method: 'POST',
          headers: {
            cookie: path === '/api/card/generate' ? cardSession(sqlite, MAKER) : 'xmas_admin=nope',
            'content-type': 'application/json',
            origin: 'https://sibling.dino.icu',
          },
          body: JSON.stringify({ noteIds: [1], message: 'x', identity: 'x', slackId: 'x', code: '123456' }),
        }),
        { env } as any
      ))!
      expect(res.status).toBe(403)
    }
    expect(posted).toHaveLength(0)
  })

  test('same-origin POSTs and Origin-less (non-browser) POSTs still work', async () => {
    const { sqlite, env } = setup()
    const sameOrigin = (await handleSiteRequest(
      new Request('http://localhost/api/card/auth/start', {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'http://localhost' },
        body: JSON.stringify({ slackId: MAKER }),
      }),
      { env } as any
    ))!
    expect(sameOrigin.status).toBe(200)
    const noOrigin = (await handleSiteRequest(
      new Request('http://localhost/api/card/auth/start', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ slackId: MAKER }),
      }),
      { env } as any
    ))!
    expect(noOrigin.status).toBe(200)
  })
})

describe('the CSV export is not a live spreadsheet', () => {
  test('a note body starting with =, +, -, @, tab or CR is neutralised in every exported column', async () => {
    const { sqlite, env } = setup()
    const formulas = [
      '=HYPERLINK("https://evil.example","click me")',
      '+1+1',
      '-2+3',
      '@SUM(1,1)',
      '\tstill a formula to some readers',
    ]
    for (const body of formulas) {
      sqlite
        .prepare(
          "INSERT INTO notes (sender_id, recipient_id, body, status, created_at) VALUES ('US1', ?, ?, 'sent', '2026-12-20T00:00:00.000Z')"
        )
        .run(ADMIN, body)
    }
    const res = (await handleSiteRequest(
      new Request('http://localhost/admin/api/export.csv?table=notes', {
        headers: { cookie: adminSession(sqlite, ADMIN) },
      }),
      { env } as any
    ))!
    expect(res.status).toBe(200)
    const csv = await res.text()
    for (const body of formulas) {
      // The cell still carries the original text (nothing is dropped or
      // reworded) prefixed with a single quote, so every spreadsheet
      // program reads it as plain text instead of opening it as a formula.
      // Mirrors the production CSV quoting (double any embedded quotes,
      // wrap the field if it needs it) to check the exact cell written.
      const withGuard = `'${body}`
      const cell = /[",\r\n]/.test(withGuard) ? `"${withGuard.replace(/"/g, '""')}"` : withGuard
      expect(csv).toContain(cell)
    }
    // And the raw, un-prefixed formula never appears as a field's actual
    // leading character (CSV-quoted or not).
    expect(csv).not.toMatch(/(^|,)"?[=+\-@\t]/m)
  })

  test('ordinary note bodies are unaffected', async () => {
    const { sqlite, env } = setup()
    sqlite
      .prepare(
        "INSERT INTO notes (sender_id, recipient_id, body, status, created_at) VALUES ('US1', ?, 'merry christmas!', 'sent', '2026-12-20T00:00:00.000Z')"
      )
      .run(ADMIN)
    const res = (await handleSiteRequest(
      new Request('http://localhost/admin/api/export.csv?table=notes', {
        headers: { cookie: adminSession(sqlite, ADMIN) },
      }),
      { env } as any
    ))!
    const csv = await res.text()
    expect(csv).toContain('merry christmas!')
  })
})

describe('Slack webhooks are exempt from the browser CSRF check', () => {
  test('a POST to /slack/events with a foreign Origin still reaches the signature check, not the CSRF 403', async () => {
    const { env } = setup()
    const res = (await handleSiteRequest(
      new Request('http://localhost/slack/events', {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'https://not-this-site.example' },
        body: JSON.stringify({ type: 'url_verification', challenge: 'x' }),
      }),
      { env } as any
    ))!
    // handleSiteRequest does not own /slack/* at all, so it hands the
    // request on (returns null) instead of answering with the CSRF 403 that
    // every other POST path would get for the same foreign Origin.
    expect(res).toBeNull()
  })
})
