import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import fs from 'node:fs'
import path from 'node:path'
import { releaseStuckRequests, scheduleChristmas } from '../src/cron'
import { submitWithdraw } from '../src/flow-withdraw'
import { runOptIn, runOptOut } from '../src/flow-optout'
import { postCardToReview, requestedReviewerError } from '../src/flow-send'
import { M } from '../src/messages'
import { getNote, setRequestedReviewer } from '../src/notes'
import { clearReviewerCache } from '../src/roles'
import { clearSettingsCache } from '../src/settings'

const SENDER = 'USENDER001'
const RECIPIENT = 'URECIPIENT'
const REVIEWER = 'UREVIEWER1'
const OUTSIDER = 'UOUTSIDER1'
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
  clearReviewerCache()
  clearSettingsCache()
})
afterEach(() => {
  globalThis.fetch = realFetch
  clearReviewerCache()
  clearSettingsCache()
})

// skip: migration files left out, to stand in for a database that predates them.
function setup(opts: { reviewers?: string[]; skip?: string[] } = {}) {
  const sqlite = new Database(':memory:')
  const dir = path.join(import.meta.dir, '..', 'migrations')
  for (const file of fs.readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
    if (opts.skip?.some((s) => file.startsWith(s))) continue
    sqlite.exec(fs.readFileSync(path.join(dir, file), 'utf8'))
  }
  const reviewers = opts.reviewers ?? [REVIEWER]
  const calls: { method: string; body: any }[] = []
  let ts = 100
  globalThis.fetch = (async (input: any, init?: any) => {
    const url = String(input)
    const method = url.split('/api/')[1]?.split('?')[0] ?? url
    const body = init?.body
      ? JSON.parse(String(init.body))
      : Object.fromEntries(new URL(url).searchParams)
    calls.push({ method, body })
    let data: any = { ok: true }
    if (method === 'conversations.members') {
      data = { ok: true, members: reviewers, response_metadata: { next_cursor: '' } }
    } else if (method === 'users.info') {
      data = { ok: true, user: { id: body.user, name: body.user, profile: {}, tz: 'UTC' } }
    } else if (method === 'conversations.open') {
      data = { ok: true, channel: { id: `D-${body.users ?? body.user}` } }
    } else if (method === 'chat.postMessage' || method === 'chat.update') {
      ts += 1
      data = { ok: true, ts: String(ts) }
    }
    return new Response(JSON.stringify(data), { status: 200 })
  }) as any
  const env = {
    DB: d1Shim(sqlite),
    OWNER_ID: OWNER,
    SLACK_BOT_TOKEN: 'x',
    REVIEW_CHANNEL_ID: 'C_REV',
    HELP_CHANNEL_ID: 'C_HELP',
    DEMO_CHANNEL_ID: 'C_DEMO',
  } as any
  return { sqlite, env, calls }
}

function addPending(sqlite: Database, reviewer: string | null): number {
  const r = sqlite
    .prepare(
      `INSERT INTO notes (sender_id, recipient_id, body, status, created_at)
       VALUES (?, ?, 'merry christmas', 'pending', '2026-12-19T00:00:00.000Z')`
    )
    .run(SENDER, RECIPIENT)
  const id = Number(r.lastInsertRowid)
  if (reviewer) sqlite.prepare('UPDATE notes SET reviewer_id = ? WHERE id = ?').run(reviewer, id)
  return id
}

// Every post but the pinned queue digest, which refreshDigest reposts in the
// review channel after any card.
const posts = (calls: { method: string; body: any }[]) =>
  calls
    .filter((c) => c.method === 'chat.postMessage')
    .map((c) => c.body)
    .filter(
      (b) =>
        !(
          b.channel === 'C_REV' &&
          typeof b.text === 'string' &&
          (b.text === M.digestZero ||
            /^\d+ notes? waiting for review$/.test(b.text) ||
            /^\d+ notes waiting for review$/.test(b.text))
        )
    )

describe('who the sender may ask to review', () => {
  test('the sender themselves is fine', async () => {
    const { env } = setup()
    expect(await requestedReviewerError(env, SENDER, SENDER, RECIPIENT)).toBeNull()
  })

  test('the recipient is never allowed', async () => {
    const { env } = setup({ reviewers: [RECIPIENT] })
    expect(await requestedReviewerError(env, SENDER, RECIPIENT, RECIPIENT)).toBe(
      M.errReviewerIsRecipient
    )
  })

  test('a review-channel member, an admin and the owner are allowed', async () => {
    const { env, sqlite } = setup()
    sqlite.prepare("INSERT INTO people (user_id, first_seen, is_admin) VALUES (?, '2026-12-01', 1)").run('UADMIN0001')
    expect(await requestedReviewerError(env, SENDER, REVIEWER, RECIPIENT)).toBeNull()
    expect(await requestedReviewerError(env, SENDER, 'UADMIN0001', RECIPIENT)).toBeNull()
    expect(await requestedReviewerError(env, SENDER, OWNER, RECIPIENT)).toBeNull()
  })

  test('anyone else, or text that is not a user id, is refused', async () => {
    const { env } = setup()
    expect(await requestedReviewerError(env, SENDER, OUTSIDER, RECIPIENT)).toBe(
      M.errReviewerNotReviewer
    )
    expect(await requestedReviewerError(env, SENDER, 'santa', RECIPIENT)).toBe(
      M.errReviewerNotReviewer
    )
  })
})

describe('storing the requested reviewer', () => {
  test('adds the column itself when migration 0016 never ran', async () => {
    const { env, sqlite } = setup({ skip: ['0016'] })
    const r = sqlite
      .prepare(
        `INSERT INTO notes (sender_id, recipient_id, body, status, created_at)
         VALUES (?, ?, 'hi', 'pending', '2026-12-19T00:00:00.000Z')`
      )
      .run(SENDER, RECIPIENT)
    const id = Number(r.lastInsertRowid)
    await setRequestedReviewer(env.DB, id, REVIEWER)
    expect((await getNote(env.DB, id))?.reviewer_id).toBe(REVIEWER)
  })
})

describe('routing the card', () => {
  test('only the requested reviewer gets the card; the channel gets a notice naming them', async () => {
    const { env, sqlite, calls } = setup()
    const id = addPending(sqlite, REVIEWER)
    await postCardToReview(env, (await getNote(env.DB, id))!)

    const sent = posts(calls)
    const dm = sent.filter((b) => b.channel === `D-${REVIEWER}`)
    expect(dm.length).toBe(1)
    expect(JSON.stringify(dm[0].blocks)).toContain('merry christmas')
    expect(JSON.stringify(dm[0].blocks)).toContain(`<@${REVIEWER}>`)

    const channel = sent.filter((b) => b.channel === 'C_REV')
    expect(channel.length).toBe(1)
    expect(channel[0].text).toContain(`<@${REVIEWER}>`)
    expect(channel[0].blocks).toBeUndefined()
    expect(JSON.stringify(channel[0])).not.toContain('merry christmas')

    const note = sqlite.query('SELECT * FROM notes WHERE id = ?').get(id) as any
    expect(note.review_redacted).toBe(1)
    expect(note.review_channel).toBe('C_REV')
    const copies = sqlite.query('SELECT * FROM review_dms WHERE note_id = ?').all(id) as any[]
    expect(copies.map((c) => c.channel)).toEqual([`D-${REVIEWER}`])
  })

  test('the sender can be their own reviewer', async () => {
    const { env, sqlite, calls } = setup({ reviewers: [REVIEWER, SENDER] })
    const id = addPending(sqlite, SENDER)
    await postCardToReview(env, (await getNote(env.DB, id))!)
    const sent = posts(calls)
    expect(sent.filter((b) => b.channel === `D-${SENDER}`).length).toBe(1)
    expect(sent.filter((b) => b.channel === 'C_REV' && b.blocks).length).toBe(0)
  })

  test('a reviewer removed since the note was written: the usual channel card instead', async () => {
    const { env, sqlite, calls } = setup({ reviewers: [] })
    const id = addPending(sqlite, REVIEWER)
    await postCardToReview(env, (await getNote(env.DB, id))!)
    const sent = posts(calls)
    expect(sent.filter((b) => b.channel === `D-${REVIEWER}`).length).toBe(0)
    const card = sent.filter((b) => b.channel === 'C_REV')
    expect(card.length).toBe(1)
    expect(JSON.stringify(card[0].blocks)).toContain('merry christmas')
    // The request is forgotten, so no later edit names someone without the card.
    expect(JSON.stringify(card[0].blocks)).not.toContain(`<@${REVIEWER}>`)
    expect((sqlite.query('SELECT reviewer_id FROM notes WHERE id = ?').get(id) as any).reviewer_id).toBeNull()
  })

  test('a sender who picked themselves and is no longer a reviewer: usual route', async () => {
    const { env, sqlite, calls } = setup({ reviewers: [REVIEWER] })
    const id = addPending(sqlite, SENDER)
    await postCardToReview(env, (await getNote(env.DB, id))!)
    const sent = posts(calls)
    expect(sent.filter((b) => b.channel === `D-${SENDER}`).length).toBe(0)
    expect(sent.filter((b) => b.channel === 'C_REV' && b.blocks).length).toBe(1)
  })

  test('no requested reviewer: unchanged, the card goes in the channel', async () => {
    const { env, sqlite, calls } = setup()
    const id = addPending(sqlite, null)
    await postCardToReview(env, (await getNote(env.DB, id))!)
    const sent = posts(calls)
    expect(sent.length).toBe(1)
    expect(sent[0].channel).toBe('C_REV')
    expect(JSON.stringify(sent[0].blocks)).not.toContain(M.cardRequestedReviewer.slice(0, 15))
  })
})

describe('releasing a note stuck with its requested reviewer', () => {
  async function posted(env: any, sqlite: Database, reviewer: string, createdAt: string) {
    const id = addPending(sqlite, reviewer)
    sqlite.prepare('UPDATE notes SET created_at = ? WHERE id = ?').run(createdAt, id)
    await postCardToReview(env, (await getNote(env.DB, id))!)
    return id
  }

  test('still a reviewer and under 12 hours: left alone', async () => {
    const { env, sqlite, calls } = setup()
    const id = await posted(env, sqlite, REVIEWER, '2026-12-19T10:00:00.000Z')
    const before = calls.length
    await releaseStuckRequests(env, new Date('2026-12-19T12:00:00.000Z'), { left: 36 })
    expect(calls.slice(before).filter((c) => c.method === 'chat.delete')).toHaveLength(0)
    expect((sqlite.query('SELECT reviewer_id FROM notes WHERE id = ?').get(id) as any).reviewer_id).toBe(REVIEWER)
  })

  test('after 12 hours the DM copy goes and a normal channel card is posted', async () => {
    const { env, sqlite, calls } = setup()
    const id = await posted(env, sqlite, REVIEWER, '2026-12-19T00:00:00.000Z')
    const before = calls.length
    await releaseStuckRequests(env, new Date('2026-12-19T12:30:00.000Z'), { left: 36 })
    const after = calls.slice(before)
    const deleted = after.filter((c) => c.method === 'chat.delete').map((c) => c.body.channel)
    expect(deleted).toContain(`D-${REVIEWER}`)
    expect(deleted).toContain('C_REV')
    const card = posts(after).filter((b) => b.channel === 'C_REV' && b.blocks)
    expect(card).toHaveLength(1)
    expect(JSON.stringify(card[0].blocks)).toContain('merry christmas')
    const note = sqlite.query('SELECT * FROM notes WHERE id = ?').get(id) as any
    expect(note.reviewer_id).toBeNull()
    expect(note.review_redacted).toBe(0)
    expect(note.review_ts).not.toContain('posting')
    expect((sqlite.query('SELECT COUNT(*) AS n FROM review_dms WHERE note_id = ?').get(id) as any).n).toBe(0)
  })

  test('released straight away once the reviewer has lost the role', async () => {
    const { env, sqlite } = setup({ reviewers: [REVIEWER] })
    const id = await posted(env, sqlite, REVIEWER, '2026-12-19T11:00:00.000Z')
    // Removed from the review channel since.
    clearReviewerCache()
    const h2 = setup({ reviewers: [] })
    await releaseStuckRequests({ ...h2.env, DB: env.DB }, new Date('2026-12-19T12:00:00.000Z'), { left: 36 })
    expect((sqlite.query('SELECT reviewer_id FROM notes WHERE id = ?').get(id) as any).reviewer_id).toBeNull()
  })
})

async function withdraw(env: any, id: number) {
  const pending: Promise<unknown>[] = []
  const ctx = { waitUntil: (p: Promise<unknown>) => pending.push(p) } as any
  const payload = { user: { id: SENDER }, view: { private_metadata: String(id) } }
  const first = await submitWithdraw(env, payload, ctx)
  // A double submit: the second must not post anything again.
  await Promise.all(pending)
  await submitWithdraw(env, payload, ctx)
  await Promise.all(pending)
  return first
}

describe('withdrawing', () => {
  test('a redacted note never names the pair in the review channel', async () => {
    const { env, sqlite, calls } = setup()
    const id = addPending(sqlite, REVIEWER)
    await postCardToReview(env, (await getNote(env.DB, id))!)
    const before = calls.length
    await withdraw(env, id)
    const after = calls.slice(before)
    const said = JSON.stringify(after.filter((c) => c.body?.channel === 'C_REV'))
    expect(said).not.toContain(`<@${SENDER}>`)
    expect(said).not.toContain(`<@${RECIPIENT}>`)
    expect((sqlite.query('SELECT status FROM notes WHERE id = ?').get(id) as any).status).toBe('withdrawn')
  })

  test('a normal note still gets exactly one notice, even on a double submit', async () => {
    const { env, sqlite, calls } = setup()
    const id = addPending(sqlite, null)
    await postCardToReview(env, (await getNote(env.DB, id))!)
    const before = calls.length
    await withdraw(env, id)
    const notices = posts(calls.slice(before)).filter((b) => String(b.text).includes('withdrew'))
    expect(notices).toHaveLength(1)
    expect(notices[0].thread_ts).toBeTruthy()
  })
})

describe('demo mode and real notes', () => {
  test('an admin\'s real approved note is not stamped by the demo clock', async () => {
    const { env, sqlite } = setup()
    sqlite.exec(
      `INSERT INTO people (user_id, first_seen, is_admin) VALUES ('${SENDER}', '2026-12-01', 1);
       INSERT OR REPLACE INTO settings (key, value) VALUES ('demo_on', '1'), ('demo_now', '2026-12-25T09:00:00.000Z'), ('demo_set_at', '${new Date().toISOString()}')`
    )
    const real = addPending(sqlite, null)
    const demo = addPending(sqlite, null)
    sqlite.exec(`UPDATE notes SET status = 'approved' WHERE id IN (${real}, ${demo}); UPDATE notes SET demo = 1 WHERE id = ${demo}`)
    clearSettingsCache() // runCron does this at the start of every run
    await scheduleChristmas(env, new Date('2026-12-25T09:00:00.000Z'), { left: 10 })
    expect((sqlite.query('SELECT send_at FROM notes WHERE id = ?').get(real) as any).send_at).toBeNull()
    expect((sqlite.query('SELECT send_at FROM notes WHERE id = ?').get(demo) as any).send_at).not.toBeNull()
  })
})

describe('opting back in', () => {
  test('a note from a sender banned while it was cancelled stays off', async () => {
    const { env, sqlite } = setup()
    const id = addPending(sqlite, null)
    sqlite.exec(`UPDATE notes SET status = 'approved' WHERE id = ${id}`)
    await runOptOut(env, RECIPIENT)
    expect((sqlite.query('SELECT status, reject_detail FROM notes WHERE id = ?').get(id) as any)).toEqual({
      status: 'cancelled',
      reject_detail: 'approved',
    })
    sqlite.exec(`INSERT INTO people (user_id, first_seen, banned) VALUES ('${SENDER}', '2026-12-01', 1)`)
    await runOptIn(env, RECIPIENT)
    expect((sqlite.query('SELECT status FROM notes WHERE id = ?').get(id) as any).status).toBe('cancelled')
  })
})
