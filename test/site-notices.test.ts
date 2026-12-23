import { describe, expect, test } from 'bun:test'
import crypto from 'node:crypto'
import { handleSiteRequest } from '../orchard/site'
import { handleEvent } from '../src/events'

type Row = Record<string, unknown> | null

function fakeDb(resolve: (sql: string, binds: unknown[]) => Row | Row[] | { changes: number }) {
  return {
    prepare(sql: string) {
      let binds: unknown[] = []
      const run = () => resolve(sql, binds)
      const stmt = {
        bind(...args: unknown[]) {
          binds = args
          return stmt
        },
        async first() {
          const result = run()
          return Array.isArray(result) ? (result[0] ?? null) : result
        },
        async all() {
          const result = run()
          return { results: Array.isArray(result) ? result : result ? [result] : [] }
        },
        async run() {
          const result = run()
          return { meta: { changes: result && typeof result === 'object' && 'changes' in result ? result.changes : 1 } }
        },
      }
      return stmt
    },
  }
}

function slackCalls(calls: any[]) {
  const realFetch = globalThis.fetch
  globalThis.fetch = (async (input: any, init?: any) => {
    const url = String(input)
    if (url.includes('ipwho.is')) {
      return new Response(JSON.stringify({ success: true, country: 'United States', region: 'California', city: 'San Jose' }))
    }
    if (url.includes('slack.com/api/users.info')) {
      return new Response(JSON.stringify({ ok: true, user: { id: 'U1', name: 'snowy', profile: {} } }))
    }
    if (url.includes('slack.com/api/chat.postMessage')) {
      calls.push(JSON.parse(String(init?.body ?? '{}')))
      return new Response(JSON.stringify({ ok: true, ts: '111.222' }))
    }
    if (url.includes('slack.com/api/conversations.open')) {
      return new Response(JSON.stringify({ ok: true, channel: { id: 'D1' } }))
    }
    return new Response(JSON.stringify({ ok: true }))
  }) as any
  return () => {
    globalThis.fetch = realFetch
  }
}

async function waitFor(check: () => boolean) {
  for (let i = 0; i < 60 && !check(); i++) await new Promise((r) => setTimeout(r, 50))
}

function getSetCookies(res: Response): string {
  const h = res.headers as Headers & { getSetCookie?: () => string[] }
  return typeof h.getSetCookie === 'function' ? h.getSetCookie().join('\n') : (res.headers.get('set-cookie') ?? '')
}


describe('Hack Club Auth login', () => {
  test('card and admin login pages show Hack Club Auth first and hide the Slack code form', async () => {
    const env: any = {
      SLACK_BOT_TOKEN: '',
      REVIEW_CHANNEL_ID: 'C_REV',
      DB: fakeDb(() => null),
    }
    const login = await handleSiteRequest(new Request('https://xmas.dino.icu/login'), { env } as any)
    const loginHtml = await login!.text()
    expect(loginHtml).toContain('sign in with Hack Club Auth')
    expect(loginHtml).toContain('/oauth/start?flow=admin')
    expect(loginHtml).toContain('use a Slack code instead')
    expect(loginHtml).toContain('id="login-start-form" class="login-form hidden"')

    const card = await handleSiteRequest(new Request('https://xmas.dino.icu/card/find-slack'), {
      env,
    } as any)
    const cardHtml = await card!.text()
    expect(cardHtml).toContain('sign in with Hack Club Auth')
    expect(cardHtml).toContain('/oauth/start?flow=card')
    expect(cardHtml).toContain('use a Slack code instead')
    expect(cardHtml).toContain('id="card-start-form" class="login-form hidden"')
  })

  test('oauth start redirects to Hack Club Auth with state cookies', async () => {
    for (const flow of ['card', 'admin']) {
      const env: any = {
        HCA_CLIENT_ID: 'client-123',
        HCA_CLIENT_SECRET: 'secret-123',
        DB: fakeDb(() => null),
      }
      const res = await handleSiteRequest(
        new Request(`https://xmas.dino.icu/oauth/start?flow=${flow}`),
        { env } as any
      )
      expect(res?.status).toBe(302)
      const loc = new URL(res!.headers.get('location')!)
      expect(loc.origin + loc.pathname).toBe('https://auth.hackclub.com/oauth/authorize')
      expect(loc.searchParams.get('client_id')).toBe('client-123')
      expect(loc.searchParams.get('redirect_uri')).toBe('https://xmas.dino.icu/oauth/callback')
      expect(loc.searchParams.get('response_type')).toBe('code')
      expect(loc.searchParams.get('scope')).toBe('slack_id')
      expect(loc.searchParams.get('state')).toBeTruthy()
      const cookies = getSetCookies(res!)
      expect(cookies).toContain('xmas_oauth_state=')
      expect(cookies).toContain(`xmas_oauth_flow=${flow}`)
      expect(cookies).toContain('HttpOnly')
    }
  })

  test('oauth callback swaps the code, reads the Slack ID and signs in to the card maker', async () => {
    const chatCalls: any[] = []
    let tokenBody = ''
    let meAuth = ''
    const realFetch = globalThis.fetch
    globalThis.fetch = (async (input: any, init?: any) => {
      const url = String(input)
      if (url === 'https://auth.hackclub.com/oauth/token') {
        tokenBody = String(init?.body ?? '')
        return new Response(JSON.stringify({ access_token: 'idntk.test', token_type: 'Bearer' }))
      }
      if (url === 'https://auth.hackclub.com/api/v1/me') {
        meAuth = String(new Headers(init?.headers).get('authorization'))
        return new Response(JSON.stringify({ identity: { id: 'ident!1', slack_id: 'U0AEYDUCLKF' } }))
      }
      if (url.includes('slack.com/api/users.info')) {
        return new Response(JSON.stringify({ ok: true, user: { id: 'U0AEYDUCLKF', name: 'sample', profile: {} } }))
      }
      if (url.includes('slack.com/api/chat.postMessage')) {
        chatCalls.push(JSON.parse(String(init?.body ?? '{}')))
        return new Response(JSON.stringify({ ok: true, ts: '1.1' }))
      }
      if (url.includes('ipwho.is')) {
        return new Response(JSON.stringify({ success: true, country: 'United Kingdom', region: 'England', city: 'London' }))
      }
      return new Response('{}', { status: 404 })
    }) as any
    try {
      const env: any = {
        SLACK_BOT_TOKEN: 'xoxb-test',
        REVIEW_CHANNEL_ID: 'C_REV',
        HCA_CLIENT_ID: 'client-123',
        HCA_CLIENT_SECRET: 'secret-123',
        DB: fakeDb((sql) => {
          if (sql.startsWith('INSERT INTO card_sessions')) return { changes: 1 }
          if (sql.startsWith('DELETE FROM card_sessions')) return { changes: 0 }
          return null
        }),
      }
      const res = await handleSiteRequest(
        new Request('https://xmas.dino.icu/oauth/callback?code=abc&state=state-1', {
          headers: {
            cookie: 'xmas_oauth_state=state-1; xmas_oauth_flow=card',
            'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/120.0 Safari/537.36',
            'x-forwarded-for': '8.8.8.8',
          },
        }),
        { env } as any
      )
      expect(res?.status).toBe(302)
      expect(res?.headers.get('location')).toBe('/card/U0AEYDUCLKF')
      const setCookies = getSetCookies(res!)
      expect(setCookies).toContain('xmas_card=')
      expect(setCookies).toContain('xmas_oauth_state=;')
      expect(setCookies).toContain('xmas_oauth_flow=;')
      const tokenJson = JSON.parse(tokenBody)
      expect(tokenJson.client_id).toBe('client-123')
      expect(tokenJson.client_secret).toBe('secret-123')
      expect(tokenJson.code).toBe('abc')
      expect(tokenJson.grant_type).toBe('authorization_code')
      expect(tokenJson.redirect_uri).toBe('https://xmas.dino.icu/oauth/callback')
      expect(meAuth).toBe('Bearer idntk.test')
      await waitFor(() => chatCalls.length > 0)
      expect(chatCalls[0].channel).toBe('C_REV')
      expect(chatCalls[0].text).toContain('<@U0AEYDUCLKF>')
      expect(chatCalls[0].text).toContain('card site')
      expect(chatCalls[0].text).toContain('London')
    } finally {
      globalThis.fetch = realFetch
    }
  })

  test('oauth callback signs in an admin and rejects non-admins', async () => {
    const chatCalls: any[] = []
    const realFetch = globalThis.fetch
    let admin = true
    globalThis.fetch = (async (input: any, init?: any) => {
      const url = String(input)
      if (url === 'https://auth.hackclub.com/oauth/token') {
        return new Response(JSON.stringify({ access_token: 'idntk.test' }))
      }
      if (url === 'https://auth.hackclub.com/api/v1/me') {
        return new Response(JSON.stringify({ identity: { id: 'ident!1', slack_id: 'U0AEYDUCLKF' } }))
      }
      if (url.includes('slack.com/api/chat.postMessage')) {
        chatCalls.push(JSON.parse(String(init?.body ?? '{}')))
        return new Response(JSON.stringify({ ok: true, ts: '2.2' }))
      }
      if (url.includes('ipwho.is')) {
        return new Response(JSON.stringify({ success: true, country: 'United Kingdom', city: 'London' }))
      }
      return new Response('{}', { status: 404 })
    }) as any
    try {
      const env: any = {
        SLACK_BOT_TOKEN: 'xoxb-test',
        REVIEW_CHANNEL_ID: 'C_REV',
        HCA_CLIENT_ID: 'client-123',
        HCA_CLIENT_SECRET: 'secret-123',
        DB: fakeDb((sql) => {
          if (sql.includes('FROM people WHERE user_id')) {
            return admin ? { user_id: 'U0AEYDUCLKF', is_admin: 1 } : { user_id: 'U0AEYDUCLKF', is_admin: 0 }
          }
          if (sql.startsWith('INSERT INTO site_sessions')) return { changes: 1 }
          if (sql.startsWith('DELETE FROM site_sessions')) return { changes: 0 }
          return null
        }),
      }
      const request = () =>
        new Request('https://xmas.dino.icu/oauth/callback?code=abc&state=state-2', {
          headers: {
            cookie: 'xmas_oauth_state=state-2; xmas_oauth_flow=admin',
            'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/120.0 Safari/537.36',
          },
        })
      const ok = await handleSiteRequest(request(), { env } as any)
      expect(ok?.status).toBe(302)
      expect(ok?.headers.get('location')).toBe('/admin')
      expect(getSetCookies(ok!)).toContain('xmas_admin=')
      await waitFor(() => chatCalls.length > 0)
      expect(chatCalls[0].text).toContain('admin dashboard')

      admin = false
      const no = await handleSiteRequest(request(), { env } as any)
      expect(no?.status).toBe(302)
      expect(no?.headers.get('location')).toBe('/login?oauth_error=not_admin')
    } finally {
      globalThis.fetch = realFetch
    }
  })

  test('oauth callback rejects a mismatched state', async () => {
    let called = false
    const realFetch = globalThis.fetch
    globalThis.fetch = (async () => {
      called = true
      return new Response('{}')
    }) as any
    try {
      const env: any = {
        HCA_CLIENT_ID: 'client-123',
        HCA_CLIENT_SECRET: 'secret-123',
        DB: fakeDb(() => null),
      }
      const res = await handleSiteRequest(
        new Request('https://xmas.dino.icu/oauth/callback?code=abc&state=bad', {
          headers: { cookie: 'xmas_oauth_state=good; xmas_oauth_flow=card' },
        }),
        { env } as any
      )
      expect(res?.status).toBe(302)
      expect(res?.headers.get('location')).toBe('/card/find-slack?oauth_error=state')
      expect(called).toBe(false)
    } finally {
      globalThis.fetch = realFetch
    }
  })
})

describe('review-channel activity notices', () => {
  test('a generated card hit posts the link and basic request details', async () => {
    const calls: any[] = []
    const restore = slackCalls(calls)
    try {
      const env: any = {
        SLACK_BOT_TOKEN: 'xoxb-test',
        REVIEW_CHANNEL_ID: 'C_REV',
        DB: fakeDb((sql) => {
          if (sql.includes('FROM card_generations')) {
            return {
              user_id: 'U0AEYDUCLKF',
              generation: '1234',
              to_name: 'Sample Person',
              options_json: '{"paper":"a4","style":"classic"}',
              notes_json: '[{"sender":"cocoa","body":"merry christmas","anonymous":false}]',
            }
          }
          return null
        }),
      }
      const cardToken = 'a1b2c3d4e5f60718293a4b5c6d7e8f90'
      const request = new Request(`https://xmas.dino.icu/card/${cardToken}`, {
        headers: {
          'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/120.0 Safari/537.36',
          'x-forwarded-for': '1.1.1.1',
        },
      })
      const response = await handleSiteRequest(request, { env } as any)
      expect(response?.status).toBe(200)
      expect(response?.headers.get('content-type')).toBe('application/pdf')
      await waitFor(() => calls.length >= 1)
      expect(calls.length).toBeGreaterThanOrEqual(1)
      expect(calls[0].channel).toBe('C_REV')
      expect(calls[0].text).toContain('card #1234')
      expect(calls[0].text).toContain('<@U0AEYDUCLKF>')
      expect(calls[0].text).toContain(`https://xmas.dino.icu/card/${cardToken}`)
      expect(calls[0].text).toContain('San Jose, California, United States')
      expect(calls[0].text).toContain('1.1.1.1')
      expect(calls[0].text).toContain('Chrome on macOS')
    } finally {
      restore()
    }
  })

  test('generating a card posts the link and puts details in the thread', async () => {
    const calls: any[] = []
    const restore = slackCalls(calls)
    try {
      const token = 'session-token'
      const env: any = {
        SLACK_BOT_TOKEN: 'xoxb-test',
        REVIEW_CHANNEL_ID: 'C_REV',
        DB: fakeDb((sql) => {
          if (sql.includes('FROM card_sessions')) {
            return { user_id: 'U0AEYDUCLKF', expires_at: '2099-01-01T00:00:00.000Z' }
          }
          if (sql.includes('FROM user_names')) return { display: 'Sample Person', real: 'Sample Person', name: 'sample' }
          if (sql.includes('FROM notes n')) {
            return [
              {
                id: 1,
                sender_id: 'U_SENDER',
                body: 'merry christmas',
                anonymous: 0,
                status: 'sent',
                created_at: '2026-12-21T00:00:00.000Z',
                bulk_group: null,
                sender_display: 'cocoa',
                sender_real: 'cocoa',
                sender_name: 'cocoa',
              },
            ]
          }
          if (sql.includes('FROM card_generations WHERE user_id')) return null
          if (sql.startsWith('INSERT INTO card_generations')) return { changes: 1 }
          return null
        }),
      }
      const hash = crypto.createHash('sha256').update(token).digest('hex')
      const request = new Request('https://xmas.dino.icu/api/card/generate', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          cookie: `xmas_card=${token}`,
          'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/120.0 Safari/537.36',
          'x-forwarded-for': '8.8.4.4',
        },
        body: JSON.stringify({
          noteIds: [1],
          options: { paper: 'a5', style: 'snow', noteStyle: 'compact', textSize: 'large', showSenders: false, foldMarks: true, resolution: 600 },
        }),
      })
      const response = await handleSiteRequest(request, { env } as any)
      const data = (await response!.json()) as any
      expect(data.ok).toBe(true)
      expect(data.url).toMatch(/^\/card\/[a-f0-9]{32}$/)
      expect(hash.length).toBe(64)
      await waitFor(() => calls.length >= 2)
      expect(calls.length).toBeGreaterThanOrEqual(2)
      expect(calls[0].text).toContain('generated card #')
      expect(calls[0].text).toContain(`https://xmas.dino.icu${data.url}`)
      expect(calls[1].thread_ts).toBe('111.222')
      expect(calls[1].text).toContain('A5')
      expect(calls[1].text).toContain('style snow')
      expect(calls[1].text).toContain('600 DPI')
      expect(calls[1].text).toContain('1 note')
      expect(calls[1].text).toContain('San Jose, California, United States')
    } finally {
      restore()
    }
  })
})

describe('member_joined_channel notices', () => {
  test('a bot-added help-channel join replies in the note thread and broadcasts', async () => {
    const calls: any[] = []
    const restore = slackCalls(calls)
    try {
      const env: any = {
        SLACK_BOT_TOKEN: 'xoxb-test',
        REVIEW_CHANNEL_ID: 'C_REV',
        HELP_CHANNEL_ID: 'C_HELP',
        DEMO_CHANNEL_ID: 'C_DEMO',
        DB: fakeDb((sql) => {
          if (sql.startsWith('INSERT INTO events_seen')) return { changes: 1 }
          if (sql.includes('FROM channel_invites')) return { id: 5, note_id: 42 }
          if (sql.includes('FROM notes WHERE id')) return { review_ts: '999.111', review_channel: 'C_REV' }
          if (sql.startsWith('UPDATE channel_invites')) return { changes: 1 }
          return null
        }),
      }
      await handleEvent(env, {
        event_id: 'Ev1',
        event: { type: 'member_joined_channel', user: 'U1', channel: 'C_HELP' },
      })
      expect(calls.length).toBe(1)
      expect(calls[0].channel).toBe('C_REV')
      expect(calls[0].thread_ts).toBe('999.111')
      expect(calls[0].reply_broadcast).toBe(true)
      expect(calls[0].text).toBe('👋 <@U1> joined <#C_HELP>')
    } finally {
      restore()
    }
  })

  test('a normal join posts a basic line in the review channel', async () => {
    const calls: any[] = []
    const restore = slackCalls(calls)
    try {
      const env: any = {
        SLACK_BOT_TOKEN: 'xoxb-test',
        REVIEW_CHANNEL_ID: 'C_REV',
        HELP_CHANNEL_ID: 'C_HELP',
        DEMO_CHANNEL_ID: 'C_DEMO',
        DB: fakeDb((sql) => {
          if (sql.startsWith('INSERT INTO events_seen')) return { changes: 1 }
          if (sql.includes('FROM channel_invites')) return null
          return null
        }),
      }
      await handleEvent(env, {
        event_id: 'Ev2',
        event: { type: 'member_joined_channel', user: 'U1', channel: 'C_HELP' },
      })
      expect(calls.length).toBe(1)
      expect(calls[0].channel).toBe('C_REV')
      expect(calls[0].thread_ts).toBeUndefined()
      expect(calls[0].text).toBe('👋 <@U1> joined <#C_HELP>')
    } finally {
      restore()
    }
  })
})
