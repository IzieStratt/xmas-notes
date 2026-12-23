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
              to_name: 'Sample Person',
              options_json: '{"paper":"a4","style":"classic"}',
              notes_json: '[{"sender":"cocoa","body":"merry christmas","anonymous":false}]',
            }
          }
          return null
        }),
      }
      const request = new Request('https://xmas.dino.icu/card/U0AEYDUCLKF/1234', {
        headers: {
          'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/120.0 Safari/537.36',
          'x-forwarded-for': '8.8.8.8',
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
      expect(calls[0].text).toContain('https://xmas.dino.icu/card/U0AEYDUCLKF/1234')
      expect(calls[0].text).toContain('San Jose, California, United States')
      expect(calls[0].text).toContain('8.8.8.8')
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
        DB: fakeDb((sql, binds) => {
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
      expect(data.url).toMatch(/^\/card\/U0AEYDUCLKF\/\d{4}$/)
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
