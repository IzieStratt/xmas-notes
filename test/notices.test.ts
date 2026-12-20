import { describe, expect, test } from 'bun:test'
import { M, fmt } from '../src/messages'
import { postMessage } from '../src/slack'

describe('review-channel notices', () => {
  test('postMessage forwards reply_broadcast so a thread reply also shows in the channel', async () => {
    let body: any = null
    const realFetch = globalThis.fetch
    globalThis.fetch = (async (_url: any, init?: any) => {
      body = JSON.parse(String(init.body))
      return new Response(JSON.stringify({ ok: true, ts: '123.4' }), { status: 200 })
    }) as any
    try {
      await postMessage({ SLACK_BOT_TOKEN: 'x' } as any, {
        channel: 'C1',
        thread_ts: '9.1',
        reply_broadcast: true,
        text: fmt(M.reviewWithdrawn, { sender: 'U1', recipient: 'U2' }),
      })
    } finally {
      globalThis.fetch = realFetch
    }
    expect(body.channel).toBe('C1')
    expect(body.thread_ts).toBe('9.1')
    expect(body.reply_broadcast).toBe(true)
    expect(body.text).toBe('<@U1> withdrew their note to <@U2>.')
  })

  test('opt out and opt in notices name the person and count what changed', () => {
    expect(fmt(M.reviewOptOut, { user: 'U1' })).toBe('<@U1> opted out of xmas notes.')
    expect(fmt(M.reviewOptOutCancelled, { user: 'U1', n: 3 })).toBe(
      '<@U1> opted out of xmas notes - 3 notes waiting for them were cancelled.'
    )
    expect(fmt(M.reviewOptIn, { user: 'U1' })).toBe('<@U1> opted back in to xmas notes.')
    expect(fmt(M.reviewOptInRestored, { user: 'U1', n: 2 })).toBe(
      '<@U1> opted back in to xmas notes - 2 notes restored.'
    )
    expect(fmt(M.reviewOptInLate, { user: 'U1' })).toBe(
      '<@U1> opted back in to xmas notes, too late to restore anything.'
    )
  })
})

describe('Slack rate-limit retry', () => {
  test('rides out a short 429 and returns the retried result', async () => {
    let calls = 0
    const realFetch = globalThis.fetch
    globalThis.fetch = (async () => {
      calls += 1
      if (calls === 1) {
        return new Response('rate limited', {
          status: 429,
          headers: { 'retry-after': '0.01' },
        })
      }
      return new Response(JSON.stringify({ ok: true, ts: '555.1' }), { status: 200 })
    }) as any
    try {
      const ts = await postMessage({ SLACK_BOT_TOKEN: 'x' } as any, {
        channel: 'C1',
        text: 'hello',
      })
      expect(ts).toBe('555.1')
      expect(calls).toBe(2)
    } finally {
      globalThis.fetch = realFetch
    }
  })

  test('a long Retry-After is surfaced instead of sleeping the request open', async () => {
    let calls = 0
    const realFetch = globalThis.fetch
    globalThis.fetch = (async () => {
      calls += 1
      return new Response('rate limited', {
        status: 429,
        headers: { 'retry-after': '30' },
      })
    }) as any
    try {
      await expect(
        postMessage({ SLACK_BOT_TOKEN: 'x' } as any, { channel: 'C1', text: 'hello' })
      ).rejects.toThrow()
      expect(calls).toBe(1)
    } finally {
      globalThis.fetch = realFetch
    }
  })
})
