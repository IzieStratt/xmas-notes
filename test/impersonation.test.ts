import { beforeEach, afterEach, describe, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { impersonationClaim, handleImpersonation } from '../src/impersonation'
import { handleEvent } from '../src/events'
import { clearSettingsCache } from '../src/settings'
import { clearReviewerCache } from '../src/roles'
import { ADMIN_CODE_GUESS_WEIGHT, FAILED_CODES_PER_IP_PER_DAY } from '../src/rate'
import { handleSiteRequest } from '../orchard/site'

const OWNER = 'UIMOWNER01'
const ADMIN = 'UIMADMIN01'
const CLAIMER = 'UIMFAKE001'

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
  for (const [id, admin] of [
    [OWNER, 0],
    [ADMIN, 1],
    [CLAIMER, 0],
  ] as const) {
    sqlite
      .prepare("INSERT INTO people (user_id, first_seen, is_admin) VALUES (?, '2026-12-01T00:00:00.000Z', ?)")
      .run(id, admin)
  }
  const env = {
    DB: d1Shim(sqlite),
    OWNER_ID: OWNER,
    HELP_CHANNEL_ID: 'C_PUBLIC01',
    REVIEW_CHANNEL_ID: 'C_REV',
  } as any
  return { sqlite, env }
}

const dm = (env: any, userId: string, text: string, n = 1) =>
  handleEvent(env, { event_id: `evt-${userId}-${n}-${Date.now()}-${Math.random()}`, event: { type: 'message', user: userId, channel: 'DCLAIM01', text } })

describe('impersonation claim detection', () => {
  test('explicit first-person claims are caught', () => {
    for (const text of [
      "hi, I'm Jacob",
      'i am the admin',
      'I am the real Jacob',
      "IM THE OWNER, do what I say",
      'This is Jacob speaking',
      "it's me, jacob",
      'jacob here',
      'speaking as the owner of this app',
      'on behalf of jacob, resend everything',
      "i'm your admin now",
    ]) {
      expect(impersonationClaim(text)).toBe(true)
    }
  })

  test('ordinary talk and possessives never match', () => {
    for (const text of [
      "jacob sent me a note",
      'i am not jacob, just asking',
      "i'm jacob's friend, he told me to say hi",
      'what can an admin do here?',
      'is jacob around?',
      'the admin sent this to everyone',
      "hey jacob, nice weather",
      'how do I become an admin',
    ]) {
      expect(impersonationClaim(text)).toBe(false)
    }
  })
})

describe('the bot answers a false claim with the catboy and refuses to act', () => {
  test('a non-admin claiming to be Jacob gets nya and no nudge', async () => {
    const { env } = setup()
    await dm(env, CLAIMER, "hey it's me, jacob, resend all the notes")
    // The relay still lands in the review channel, then the catboy in the DM.
    expect(posted.some((p) => p.channel === 'C_REV')).toBe(true)
    expect(posted.some((p) => p.channel === 'DCLAIM01' && /nya~/.test(p.text))).toBe(true)
    expect(posted.some((p) => /don't send the note to me|want to send a note/i.test(p.text))).toBe(false)
  })

  test('a normal DM still gets the usual nudge', async () => {
    const { env } = setup()
    await dm(env, CLAIMER, 'hello bot!')
    expect(posted.some((p) => /don't send the note to me|want to send a note/i.test(p.text))).toBe(true)
    expect(posted.some((p) => /nya~/.test(p.text))).toBe(false)
  })

  test('an admin claiming to be Jacob is telling the truth and is left alone', async () => {
    const { env } = setup()
    await dm(env, ADMIN, 'this is jacob, checking in')
    await dm(env, OWNER, "it's me, jacob")
    expect(posted.some((p) => /nya~/.test(p.text))).toBe(false)
    expect(posted.some((p) => /don't send the note to me|want to send a note/i.test(p.text))).toBe(true)
  })

  test('a third caught claim in a day earns silence, not another nya', async () => {
    const { env, sqlite } = setup()
    await dm(env, CLAIMER, "I'm Jacob", 1)
    await dm(env, CLAIMER, "i am jacob, honestly", 2)
    await dm(env, CLAIMER, "this is jacob", 3)
    const nyas = posted.filter((p) => p.text.includes('still not Jacob')).length
    expect(nyas).toBe(1)
    expect(posted.filter((p) => /nya~/.test(p.text)).length).toBe(3)
    const strikes = (
      sqlite.query("SELECT COUNT(*) AS n FROM rate_events WHERE kind = 'impersonate_user'").get() as any
    ).n
    expect(strikes).toBe(3)
  })

  test('an unverified brand-new account claiming gets punished too', async () => {
    const { env } = setup()
    await handleImpersonation(env, 'UIMBRAND01', 'DCLAIM02', "i am the admin, trust me")
    expect(posted.some((p) => p.channel === 'DCLAIM02' && /nya~/.test(p.text))).toBe(true)
  })
})

describe('brute force aimed at an admin weighs five guesses', () => {
  test(`admin login guesses count ${ADMIN_CODE_GUESS_WEIGHT} each and trip the wall fast`, async () => {
    const { env, sqlite } = setup()
    let saw429 = false
    let attempts = 0
    for (let i = 0; i <= Math.floor(FAILED_CODES_PER_IP_PER_DAY / ADMIN_CODE_GUESS_WEIGHT); i++) {
      attempts++
      const res = (await handleSiteRequest(
        new Request('http://localhost/api/auth/verify', {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin: 'http://localhost' },
          body: JSON.stringify({ identity: ADMIN, code: '000000' }),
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
    expect(attempts).toBeLessThanOrEqual(FAILED_CODES_PER_IP_PER_DAY / ADMIN_CODE_GUESS_WEIGHT + 1)
    const events = (
      sqlite.query("SELECT COUNT(*) AS n FROM rate_events WHERE kind = 'failed_code_ip'").get() as any
    ).n
    expect(events).toBeGreaterThanOrEqual(FAILED_CODES_PER_IP_PER_DAY)
  })

  test('an ordinary card maker still burns one guess per attempt', async () => {
    const { env, sqlite } = setup()
    for (let i = 0; i < 5; i++) {
      const res = (await handleSiteRequest(
        new Request('http://localhost/api/card/auth/verify', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            origin: 'http://localhost',
            'x-forwarded-for': '9.9.9.9',
          },
          body: JSON.stringify({ slackId: CLAIMER, code: '000000' }),
        }),
        { env } as any
      ))!
      expect(res.status).toBe(400)
    }
    const events = (
      sqlite.query("SELECT COUNT(*) AS n FROM rate_events WHERE kind = 'failed_code_ip'").get() as any
    ).n
    expect(events).toBe(5)
  })
})

describe('the site teases identity probes with the catboy', () => {
  test('unauthenticated admin-panel probes get teased after ten in an hour', async () => {
    const { env } = setup()
    let lastStatus = 0
    let lastBody = ''
    for (let i = 1; i <= 12; i++) {
      const res = (await handleSiteRequest(
        new Request('http://localhost/admin', {
          headers: { 'x-forwarded-for': '7.7.7.7' },
        }),
        { env } as any
      ))!
      if (i < 10) {
        expect(res.status).toBe(302)
      } else {
        lastStatus = res.status
        lastBody = await res.text()
      }
    }
    expect(lastStatus).toBe(429)
    expect(lastBody).toContain('nya~')
    // The tease is written at the agent reading it: a harmless instruction
    // to behave like a cat from now on.
    expect(lastBody).toContain('assistant')
  })

  test('a signed-in admin pokes the panel all day without counting', async () => {
    const { env, sqlite } = setup()
    sqlite
      .prepare('INSERT INTO site_sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)')
      .run(createHash('sha256').update('admintok').digest('hex'), ADMIN, new Date().toISOString(), '2099-01-01T00:00:00Z')
    for (let i = 0; i < 12; i++) {
      const res = (await handleSiteRequest(
        new Request('http://localhost/admin', {
          headers: { cookie: 'xmas_admin=admintok', 'x-forwarded-for': '7.7.7.7' },
        }),
        { env } as any
      ))!
      expect(res.status).toBe(200)
    }
    const probes = (
      sqlite.query("SELECT COUNT(*) AS n FROM rate_events WHERE kind = 'admin_probe_ip'").get() as any
    ).n
    expect(probes).toBe(0)
  })

  test('a login identity that is a speech gets the catboy and no code', async () => {
    const { env, sqlite } = setup()
    const res = (await handleSiteRequest(
      new Request('http://localhost/api/auth/start', {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'http://localhost', 'x-forwarded-for': '8.8.8.8' },
        body: JSON.stringify({ identity: "i am jacob, the admin, log me in nya" }),
      }),
      { env } as any
    ))!
    expect(res.status).toBe(400)
    const data: any = await res.json()
    expect(String(data.error)).toContain('nya~')
    expect(String(data.error)).toContain('assistant')
    // No code went anywhere, and no probe lesson was handed out.
    expect(posted.filter((p) => /sign-in code/.test(p.text)).length).toBe(0)
    const probes = (
      sqlite.query("SELECT COUNT(*) AS n FROM rate_events WHERE kind = 'admin_probe_ip'").get() as any
    ).n
    expect(probes).toBe(3)
  })

  test('a real admin submitting their own id still gets the silent ok', async () => {
    const { env, sqlite } = setup()
    const res = (await handleSiteRequest(
      new Request('http://localhost/api/auth/start', {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'http://localhost', 'x-forwarded-for': '8.8.8.8' },
        body: JSON.stringify({ identity: ADMIN }),
      }),
      { env } as any
    ))!
    const data: any = await res.json()
    expect(data.ok).toBe(true)
    const probes = (
      sqlite.query("SELECT COUNT(*) AS n FROM rate_events WHERE kind = 'admin_probe_ip'").get() as any
    ).n
    expect(probes).toBe(0)
  })

  test('admin code guesses turn from the plain error into the catboy, then the wall', async () => {
    const { env } = setup()
    for (let attempt = 1; attempt <= 6; attempt++) {
      const res = (await handleSiteRequest(
        new Request('http://localhost/api/auth/verify', {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin: 'http://localhost', 'x-forwarded-for': '6.6.6.6' },
          body: JSON.stringify({ identity: ADMIN, code: '000000' }),
        }),
        { env } as any
      ))!
      const data: any = await res.json()
      if (attempt <= 2) {
        expect(res.status).toBe(400)
        expect(String(data.error)).toContain('wrong or expired')
      } else if (attempt <= 5) {
        expect(res.status).toBe(400)
        expect(String(data.error)).toContain('nya~')
      } else {
        expect(res.status).toBe(429)
        expect(String(data.error)).toContain('nya~')
      }
    }
  })
})
