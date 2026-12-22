import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import fs from 'node:fs'
import path from 'node:path'
import { decisionForScore, parseAiResponse, reviewBody } from '../src/ai'
import { aiOptInModal, postToReview, submitAiOptIn } from '../src/flow-send'
import { runApprove, runSenderRequestReview } from '../src/flow-review'
import { insertNote, getNote } from '../src/notes'
import { claimAiPrompt, getPerson } from '../src/people'
import { homeBlocks } from '../src/home'
import { clearReviewerCache } from '../src/roles'
import { clearSettingsCache } from '../src/settings'

const SENDER = 'USENDER001'
const RECIPIENT = 'URECIP001'
const REVIEWER = 'UREVIEW001'
const OWNER = 'UOWNER0001'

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

describe('AI verdict parsing', () => {
  test('thresholds: <=4 approve, 5-8 flag, >=9 reject', () => {
    const cfg = { autoApproveMax: 4, autoRejectMin: 9 }
    expect(decisionForScore(1, cfg)).toBe('approved')
    expect(decisionForScore(4, cfg)).toBe('approved')
    expect(decisionForScore(5, cfg)).toBe('flagged')
    expect(decisionForScore(8, cfg)).toBe('flagged')
    expect(decisionForScore(9, cfg)).toBe('rejected')
    expect(decisionForScore(10, cfg)).toBe('rejected')
  })

  test('parses bare and fenced JSON with clamped score', () => {
    const cfg = { autoApproveMax: 4, autoRejectMin: 9 }
    const a = parseAiResponse('{"badness": 3, "reason": "kind and cheerful"}', 'm', cfg)
    expect(a).toMatchObject({ score: 3, decision: 'approved', note: 'kind and cheerful', model: 'm' })
    const b = parseAiResponse('```json\n{"score": 12, "reason": "threat"}\n```', 'm', cfg)
    expect(b).toMatchObject({ score: 10, decision: 'rejected', note: 'threat' })
    const c = parseAiResponse('{"badness": 6, "review_note": "mildly rude, human should decide"}', 'm', cfg)
    expect(c?.decision).toBe('flagged')
    expect(c?.note).toBe('mildly rude, human should decide')
    expect(parseAiResponse('not json', 'm', cfg)).toBeNull()
  })
})

describe('reviewBody', () => {
  test('without an API key it skips cleanly', async () => {
    const sqlite = new Database(':memory:')
    sqlite.run('CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)')
    const env = { DB: d1Shim(sqlite) } as any
    expect(await reviewBody(env, 'merry christmas')).toBeNull()
  })
})

function setup(aiContent: string, opts: { optIn?: number; asked?: number; reviewers?: string[] } = {}) {
  const sqlite = new Database(':memory:')
  const dir = path.join(import.meta.dir, '..', 'migrations')
  for (const file of fs.readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
    sqlite.exec(fs.readFileSync(path.join(dir, file), 'utf8'))
  }
  const calls: { method: string; body: any; url: string }[] = []
  let ts = 100
  globalThis.fetch = (async (input: any, init?: any) => {
    const url = String(input)
    if (url.includes('ai.hackclub.com')) {
      const body = init?.body ? JSON.parse(String(init.body)) : {}
      calls.push({ method: 'ai', body, url })
      return new Response(
        JSON.stringify({ choices: [{ message: { content: aiContent } }], model: body.model }),
        { status: 200 }
      )
    }
    const method = url.split('/api/')[1]?.split('?')[0] ?? url
    const body = init?.body ? JSON.parse(String(init.body)) : Object.fromEntries(new URL(url).searchParams)
    calls.push({ method, body, url })
    let data: any = { ok: true }
    if (method === 'conversations.members') data = { ok: true, members: opts.reviewers ?? [REVIEWER], response_metadata: { next_cursor: '' } }
    else if (method === 'users.info') data = { ok: true, user: { id: body.user, name: body.user, profile: {}, tz: 'UTC' } }
    else if (method === 'conversations.open') data = { ok: true, channel: { id: `D-${(body.users ?? [body.user])[0]}` } }
    else if (method === 'chat.postMessage' || method === 'chat.update') { ts++; data = { ok: true, ts: String(ts) } }
    return new Response(JSON.stringify(data), { status: 200 })
  }) as any
  sqlite
    .prepare("INSERT INTO people (user_id, first_seen, ai_opt_in, ai_asked) VALUES (?, '2026-12-01T00:00:00Z', ?, ?)")
    .run(SENDER, opts.optIn ?? 1, opts.asked ?? 1)
  const env = {
    DB: d1Shim(sqlite),
    OWNER_ID: OWNER,
    SLACK_BOT_TOKEN: 'x',
    SLACK_SIGNING_SECRET: 's',
    REVIEW_CHANNEL_ID: 'C_REV',
    HELP_CHANNEL_ID: 'C_HELP',
    DEMO_CHANNEL_ID: 'C_DEMO',
    HACKCLUB_AI_API_KEY: 'sk-test',
  } as any
  return { sqlite, env, calls }
}

describe('AI first pass on a single note', () => {
  test('1-4 auto-approves and posts an approved card with a return button', async () => {
    const { env, calls } = setup('{"badness": 2, "reason": "lovely festive note"}')
    const id = await insertNote(env.DB, { sender_id: SENDER, recipient_id: RECIPIENT, body: 'merry christmas!', anonymous: false })
    await postToReview(env, id)
    const note = await getNote(env.DB, id)
    expect(note?.status).toBe('approved')
    expect(note?.reviewed_by).toBe('ai')
    expect(note?.ai_score).toBe(2)
    expect(note?.ai_decision).toBe('approved')
    const posts = calls.filter((c) => c.method === 'chat.postMessage').map((c) => c.body)
    const reviewCard = posts.find((b) => b.channel === 'C_REV' && JSON.stringify(b.blocks ?? []).includes('Hack Club AI review'))
    expect(reviewCard).toBeTruthy()
    expect(JSON.stringify(reviewCard.blocks)).not.toContain('ai_to_manual')
    expect(posts.some((b) => b.channel === 'C_HELP')).toBe(true)
  })

  test('AI auto-approval for a reviewer posts an approved notice, not pending', async () => {
    const { env, calls } = setup('{"badness": 2, "reason": "lovely festive note"}', {
      reviewers: [RECIPIENT, REVIEWER],
    })
    const id = await insertNote(env.DB, { sender_id: SENDER, recipient_id: RECIPIENT, body: 'merry christmas!', anonymous: false })
    await postToReview(env, id)
    const note = await getNote(env.DB, id)
    expect(note?.status).toBe('approved')
    expect(note?.reviewed_by).toBe('ai')
    expect(note?.review_redacted).toBe(1)
    const posts = calls.filter((c) => c.method === 'chat.postMessage').map((c) => c.body)
    const notice = posts.find(
      (b) => b.channel === 'C_REV' && typeof b.text === 'string' && b.text.includes('addressed to a reviewer')
    )
    expect(notice).toBeTruthy()
    expect(String(notice.text).toLowerCase()).toContain('approved')
    expect(String(notice.text)).not.toContain('waiting for review')
    const dm = posts.find((b) => b.channel === 'D-UREVIEW001')
    expect(dm).toBeTruthy()
    expect(JSON.stringify(dm.blocks)).toContain('review_retract')
  })

  test('a requested reviewer bypasses AI and gets the card by DM, not the channel', async () => {
    const { env, calls } = setup('{"badness": 1, "reason": "fine"}', { reviewers: [REVIEWER] })
    const id = await insertNote(env.DB, {
      sender_id: SENDER,
      recipient_id: RECIPIENT,
      body: 'for freddie only',
      anonymous: false,
    })
    await env.DB.prepare('UPDATE notes SET reviewer_id = ? WHERE id = ?').bind(REVIEWER, id).run()
    await postToReview(env, id)
    const note = await getNote(env.DB, id)
    expect(note?.status).toBe('pending')
    expect(note?.reviewer_id).toBe(REVIEWER)
    expect(note?.ai_score).toBeNull()
    expect(note?.review_redacted).toBe(1)
    expect(calls.some((c) => c.method === 'ai')).toBe(false)
    const posts = calls.filter((c) => c.method === 'chat.postMessage').map((c) => c.body)
    const dm = posts.find((b) => b.channel === 'D-UREVIEW001')
    expect(dm).toBeTruthy()
    expect(JSON.stringify(dm.blocks)).toContain('review_approve')
    expect(JSON.stringify(dm.blocks)).toContain('for freddie only')
    const channelCard = posts.find(
      (b) => b.channel === 'C_REV' && JSON.stringify(b.blocks ?? []).includes('for freddie only')
    )
    expect(channelCard).toBeFalsy()
    const channelNotice = posts.find(
      (b) => b.channel === 'C_REV' && String(b.text ?? '').includes(`waiting for <@${REVIEWER}>`)
    )
    expect(channelNotice).toBeTruthy()
  })

  test('5-8 leaves it pending with the AI note for a human reviewer', async () => {
    const { env, calls } = setup('{"badness": 7, "reason": "mildly rude", "review_note": "maybe a bit mean, human should decide"}')
    const id = await insertNote(env.DB, { sender_id: SENDER, recipient_id: RECIPIENT, body: 'hmm', anonymous: false })
    await postToReview(env, id)
    const note = await getNote(env.DB, id)
    expect(note?.status).toBe('pending')
    expect(note?.ai_score).toBe(7)
    expect(note?.ai_decision).toBe('flagged')
    const posts = calls.filter((c) => c.method === 'chat.postMessage').map((c) => c.body)
    const reviewCard = posts.find((b) => b.channel === 'C_REV' && JSON.stringify(b.blocks ?? []).includes('review_approve'))
    expect(JSON.stringify(reviewCard.blocks)).toContain('maybe a bit mean')
    expect(JSON.stringify(reviewCard.blocks)).toContain('needs a human reviewer')
  })

  test('human approval of a flagged note replaces the stale needs-a-human AI line', async () => {
    const { env, calls } = setup('{"badness": 6, "reason": "borderline", "review_note": "mildly rude"}')
    const id = await insertNote(env.DB, { sender_id: SENDER, recipient_id: RECIPIENT, body: 'hmm', anonymous: false })
    await postToReview(env, id)
    expect((await getNote(env.DB, id))?.status).toBe('pending')
    await runApprove(env, REVIEWER, id)
    const note = await getNote(env.DB, id)
    expect(note?.status).toBe('approved')
    const updates = calls.filter((c) => c.method === 'chat.update').map((c) => c.body)
    expect(updates.length).toBeGreaterThan(0)
    const card = updates.find((b) => JSON.stringify(b.blocks ?? []).includes('Approved by'))
    expect(card).toBeTruthy()
    expect(JSON.stringify(card.blocks)).not.toContain('needs a human reviewer')
  })

  test('9-10 auto-rejects with a short AI reason and a return button', async () => {
    const { env, calls } = setup('{"badness": 10, "reason": "explicit threat of violence"}')
    const id = await insertNote(env.DB, { sender_id: SENDER, recipient_id: RECIPIENT, body: 'bad', anonymous: false })
    await postToReview(env, id)
    const note = await getNote(env.DB, id)
    expect(note?.status).toBe('rejected')
    expect(note?.reviewed_by).toBe('ai')
    expect(note?.reject_reason).toBe('Hack Club AI: explicit threat of violence')
    expect(note?.ai_decision).toBe('rejected')
    const posts = calls.filter((c) => c.method === 'chat.postMessage').map((c) => c.body)
    const reviewCard = posts.find((b) => b.channel === 'C_REV' && JSON.stringify(b.blocks ?? []).includes('Hack Club AI review'))
    expect(reviewCard).toBeTruthy()
    expect(JSON.stringify(reviewCard.blocks)).toContain('auto-rejected')
    expect(JSON.stringify(reviewCard.blocks)).not.toContain('ai_to_manual')
    const senderDm = posts.find((b) => b.channel === 'D-USENDER001' && JSON.stringify(b.blocks ?? []).slice(0, 20000).includes('sender_request_review'))
    expect(senderDm).toBeTruthy()
    // The sender can appeal an AI rejection back into the human queue.
    await runSenderRequestReview(env, SENDER, id)
    const appealed = await getNote(env.DB, id)
    expect(appealed?.status).toBe('pending')
    expect(appealed?.ai_decision).toBe('returned')
    expect(appealed?.reviewed_by).toBeNull()
  })

  const addImage = (sqlite: Database, noteId: number) =>
    sqlite.run(
      "INSERT INTO note_images (id, note_id, mime, size, created_at, url) VALUES ('img-1', ?, 'image/png', 10, '2026-12-21T00:00:00.000Z', 'https://cdn.example/img-1.png')",
      [noteId]
    )

  test('a note with pictures is never auto-approved: the AI cannot see them', async () => {
    const { env, sqlite, calls } = setup('{"badness": 1, "reason": "lovely festive note"}')
    const id = await insertNote(env.DB, { sender_id: SENDER, recipient_id: RECIPIENT, body: 'merry christmas!', anonymous: false })
    addImage(sqlite, id)
    await postToReview(env, id)
    const note = await getNote(env.DB, id)
    expect(note?.status).toBe('pending')
    expect(note?.reviewed_by).toBeNull()
    expect(note?.ai_decision).toBe('flagged')
    const posts = calls.filter((c) => c.method === 'chat.postMessage').map((c) => c.body)
    const reviewCard = posts.find((b) => b.channel === 'C_REV' && JSON.stringify(b.blocks ?? []).includes('review_approve'))
    expect(JSON.stringify(reviewCard.blocks)).toContain('cannot see the attached pictures')
    // Nothing public until a human has approved it.
    expect(posts.some((b) => b.channel === 'C_HELP')).toBe(false)
  })

  test('an AI rejection keeps the pictures, so an appeal still has them', async () => {
    const { env, sqlite } = setup('{"badness": 10, "reason": "explicit threat of violence"}')
    const id = await insertNote(env.DB, { sender_id: SENDER, recipient_id: RECIPIENT, body: 'bad', anonymous: false })
    addImage(sqlite, id)
    await postToReview(env, id)
    expect((await getNote(env.DB, id))?.status).toBe('rejected')
    await runSenderRequestReview(env, SENDER, id)
    expect((await getNote(env.DB, id))?.status).toBe('pending')
    const left = sqlite.query('SELECT COUNT(*) AS n FROM note_images WHERE note_id = ?').get(id) as { n: number }
    expect(left.n).toBe(1)
  })
})


describe('AI review opt-in', () => {
  test('senders who have not opted in go to human review and never call AI', async () => {
    const { env, calls } = setup('{"badness": 2, "reason": "lovely"}', { optIn: 0, asked: 1 })
    const id = await insertNote(env.DB, { sender_id: SENDER, recipient_id: RECIPIENT, body: 'merry christmas', anonymous: false })
    await postToReview(env, id)
    const note = await getNote(env.DB, id)
    expect(note?.status).toBe('pending')
    expect(note?.ai_score).toBeNull()
    expect(calls.filter((c) => c.method === 'ai')).toHaveLength(0)
    const posts = calls.filter((c) => c.method === 'chat.postMessage').map((c) => c.body)
    const card = posts.find((b) => b.channel === 'C_REV' && JSON.stringify(b.blocks ?? []).includes('review_approve'))
    expect(card).toBeTruthy()
  })

  test('the one-time prompt is claimed once and the modal says humans still check', async () => {
    const { env, sqlite } = setup('{}', { optIn: 0, asked: 0 })
    expect(await claimAiPrompt(env.DB, SENDER)).toBe(true)
    expect(await claimAiPrompt(env.DB, SENDER)).toBe(false)
    const modal = JSON.stringify(aiOptInModal())
    expect(modal).toContain('still checked by humans')
    expect(modal).toContain('app home')
    expect(modal).toContain('Yes, use AI review')
    expect(modal).toContain('No, human review only')
    expect(modal).toContain('block_ai_opt_in')
    // Choosing yes stores the pref.
    const pending: Promise<unknown>[] = []
    const res = await submitAiOptIn(
      env,
      {
        user: { id: SENDER },
        view: {
          state: { values: { block_ai_opt_in: { choice: { selected_option: { value: '1' } } } } },
        },
      },
      { waitUntil: (p: Promise<unknown>) => pending.push(p) } as any
    )
    expect(res).toEqual({})
    await Promise.all(pending)
    const person = await getPerson(env.DB, SENDER)
    expect(person?.ai_opt_in).toBe(1)
    expect(person?.ai_asked).toBe(1)
    expect(sqlite).toBeTruthy()
  })

  test('App Home shows the AI toggle and can be used to pull out / back in', async () => {
    const { env } = setup('{}', { optIn: 0, asked: 1 })
    let blocks = JSON.stringify(await homeBlocks(env, SENDER))
    expect(blocks).toContain('ai_opt_in')
    expect(blocks).toContain('turn on AI review')
    await submitAiOptIn(
      env,
      {
        user: { id: SENDER },
        view: { state: { values: { block_ai_opt_in: { choice: { selected_option: { value: '1' } } } } } },
      },
      { waitUntil: () => {} } as any
    )
    blocks = JSON.stringify(await homeBlocks(env, SENDER))
    expect(blocks).toContain('ai_opt_out')
    expect(blocks).toContain('turn off AI review')
  })
})
