import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import fs from 'node:fs'
import path from 'node:path'
import {
  bulkComposeModal,
  bulkGroupStatusLabel,
  checkBulkRecipients,
  getBulkGroup,
  isBulkAllowed,
  listBulkGroupNotes,
  listSenderBulkGroups,
  repairBulkGroupCards,
  runBulkAiToManual,
  runBulkApprove,
  runBulkRejectDirect,
  submitBulkCompose,
  submitBulkConfirm,
  submitBulkRecipients,
} from '../src/bulk'
import { clearReviewerCache } from '../src/roles'
import { clearSettingsCache } from '../src/settings'

const SENDER = 'USENDER001'
const RECIPIENT = 'URECIP001'
const RECIPIENT2 = 'URECIP002'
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

function setup() {
  const sqlite = new Database(':memory:')
  const dir = path.join(import.meta.dir, '..', 'migrations')
  for (const file of fs.readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
    sqlite.exec(fs.readFileSync(path.join(dir, file), 'utf8'))
  }
  sqlite.prepare("INSERT INTO settings (key, value) VALUES ('bulk_access', ?)").run(`${SENDER} ${REVIEWER}`)
  // The gate must be open regardless of the real date: the shipped default
  // close time passes, which would close submissions under these tests.
  for (const [key, value] of [
    ['submissions_open', '2026-12-01T00:00:00Z'],
    ['submissions_close', '2099-01-01T00:00:00Z'],
    ['review_close', '2099-01-01T00:00:00Z'],
  ] as const) {
    sqlite.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run(key, value)
  }
  sqlite.prepare("INSERT INTO people (user_id, first_seen, opted_out) VALUES (?, '2026-12-01T00:00:00Z', 1)").run('UOPTED0001')
  const calls: { method: string; body: any }[] = []
  let ts = 100
  globalThis.fetch = (async (input: any, init?: any) => {
    const url = String(input)
    const method = url.split('/api/')[1]?.split('?')[0] ?? url
    const body = init?.body ? JSON.parse(String(init.body)) : {}
    calls.push({ method, body })
    let data: any = { ok: true }
    if (method === 'conversations.members') {
      data = { ok: true, members: [REVIEWER], response_metadata: { next_cursor: '' } }
    } else if (method === 'users.info') {
      data = { ok: true, user: { id: body.user, name: body.user, profile: {}, tz: 'UTC' } }
    } else if (method === 'conversations.open') {
      data = { ok: true, channel: { id: `D-${(body.users ?? [body.user])[0]}` } }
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
    HACKCLUB_AI_API_KEY: '',
  } as any
  return { sqlite, env, calls }
}

function ctxStub() {
  const pending: Promise<unknown>[] = []
  return {
    ctx: {
      waitUntil(p: Promise<unknown>) {
        pending.push(p)
      },
    } as any,
    async flush() {
      while (pending.length) await pending.shift()
    },
  }
}

const viewPayload = (userId: string, metadata: string, values: Record<string, any>) => ({
  user: { id: userId },
  view: { private_metadata: metadata, state: { values } },
})

async function compose(env: any, body = 'merry christmas to all of you') {
  const res: any = await submitBulkCompose(env, {
    user: { id: SENDER },
    view: {
      state: {
        values: {
          block_bulk_body: { body: { value: body } },
        },
      },
    },
  })
  expect(res.response_action).toBe('update')
  return Number(res.view.private_metadata)
}

describe('bulk private access', () => {
  test('only people on the access list can use bulk', () => {
    expect(isBulkAllowed({ bulk_access: 'U1 U2' }, 'U2')).toBe(true)
    expect(isBulkAllowed({ bulk_access: 'U1 U2' }, 'U3')).toBe(false)
    expect(isBulkAllowed({ bulk_access: '' }, 'U1')).toBe(false)
  })

  test('non-members do not get the compose modal submitted', async () => {
    const { env } = setup()
    expect(await submitBulkCompose(env, viewPayload('UOTHER001', '', {
      block_bulk_body: { body: { value: 'hi' } },
    }))).toEqual({})
  })

  test('the compose modal includes the private note', async () => {
    const { env } = setup()
    const view: any = await bulkComposeModal(env, SENDER)
    const text = JSON.stringify(view)
    expect(text).toContain('Only people added in Admin')
  })
})

describe('bulk recipient checks', () => {
  test('skips self, invalid ids and opted-out people', async () => {
    const { env } = setup()
    const checks = await checkBulkRecipients(env, SENDER, [SENDER, 'bad', 'UOPTED0001', RECIPIENT, RECIPIENT])
    expect(checks).toEqual([
      { recipient: SENDER, ok: false, reason: expect.any(String) },
      { recipient: 'bad', ok: false, reason: expect.any(String) },
      { recipient: 'UOPTED0001', ok: false, reason: expect.any(String) },
      { recipient: RECIPIENT, ok: true, reason: undefined },
    ])
  })
})

describe('bulk compose -> pick -> check -> send', () => {
  test('creates individual notes and one grouped review card', async () => {
    const { env, calls } = setup()
    const { ctx, flush } = ctxStub()
    const groupId = await compose(env)

    const step2: any = await submitBulkRecipients(
      env,
      viewPayload(SENDER, String(groupId), {
        block_bulk_recipients: { recipients: { selected_users: [RECIPIENT, RECIPIENT2] } },
      })
    )
    expect(step2.response_action).toBe('update')
    expect(step2.view.callback_id).toBe('bulk_confirm')
    expect(JSON.stringify(step2.view.blocks)).toContain('<@URECIP001>')
    expect(JSON.stringify(step2.view.blocks)).toContain('<@URECIP002>')

    await submitBulkConfirm(env, viewPayload(SENDER, String(groupId), {}), ctx)
    await flush()

    const notes = await listBulkGroupNotes(env.DB, groupId)
    expect(notes).toHaveLength(2)
    expect(notes.map((n) => n.recipient_id)).toEqual([RECIPIENT, RECIPIENT2])
    expect(notes.every((n) => n.body === 'merry christmas to all of you' && n.bulk === 1)).toBe(true)
    expect(notes.every((n) => n.status === 'pending')).toBe(true)

    const group = await getBulkGroup(env.DB, groupId)
    expect(group?.status).toBe('pending_review')
    expect(group?.review_ts).toBeTruthy()
    expect(bulkGroupStatusLabel(group!)).toBe('Waiting for review')

    const posts = calls.filter((c) => c.method === 'chat.postMessage').map((c) => c.body)
    const card = posts.find((b) => b.channel === 'C_REV' && Array.isArray(b.blocks))
    expect(card).toBeTruthy()
    expect(JSON.stringify(card.blocks)).toContain('bulk_review_approve:')
    expect(JSON.stringify(card.blocks)).toContain('Approve all 2')
    expect(JSON.stringify(card.blocks)).toContain('merry christmas to all of you')
    expect(posts.filter((b) => b.channel === 'C_REV' && JSON.stringify(b.blocks ?? []).includes('bulk_review_approve:'))).toHaveLength(1)

    const recent = await listSenderBulkGroups(env.DB, SENDER)
    expect(recent[0]?.note_count).toBe(2)
  })

  test('fills {user.name} and {user.slack} per recipient and previews one person', async () => {
    const { env, calls } = setup()
    const { ctx, flush } = ctxStub()
    const groupId = await compose(env, 'hello {user.name}! {user.slack}')

    const step2: any = await submitBulkRecipients(
      env,
      viewPayload(SENDER, String(groupId), {
        block_bulk_recipients: { recipients: { selected_users: [RECIPIENT, RECIPIENT2] } },
      })
    )
    const checkJson = JSON.stringify(step2.view.blocks)
    expect(checkJson).toContain('filled in for ')
    expect(checkJson).toContain('<@URECIP001>')

    await submitBulkConfirm(env, viewPayload(SENDER, String(groupId), {}), ctx)
    await flush()

    const notes = await listBulkGroupNotes(env.DB, groupId)
    expect(notes[0]?.body).toMatch(/^hello (?:URECIP001|<@URECIP001>)! <@URECIP001>$/)
    expect(notes[1]?.body).toMatch(/^hello (?:URECIP002|<@URECIP002>)! <@URECIP002>$/)
    expect(notes[0]?.body).not.toBe(notes[1]?.body)
    const group = await getBulkGroup(env.DB, groupId)
    expect(group?.body).toBe('hello {user.name}! {user.slack}')

    const posts = calls.filter((c) => c.method === 'chat.postMessage').map((c) => c.body)
    const card = posts.find((b) => b.channel === 'C_REV' && Array.isArray(b.blocks))
    expect(JSON.stringify(card?.blocks)).toContain('filled in for ')
    expect(JSON.stringify(card?.blocks)).toContain('<@URECIP001>')
  })

  test('rejects a mistyped user placeholder', async () => {
    const { env } = setup()
    const res: any = await submitBulkCompose(
      env,
      viewPayload(SENDER, '', {
        block_bulk_body: { body: { value: 'hello (user.name}' } },
      })
    )
    expect(res.response_action).toBe('errors')
    expect(res.errors.block_bulk_body).toContain('placeholder')
  })

  test('anonymous flag carries to every note', async () => {
    const { env } = setup()
    const res: any = await submitBulkCompose(env, {
      user: { id: SENDER },
      view: {
        state: {
          values: {
            block_bulk_body: { body: { value: 'secret santa' } },
            block_bulk_anon: { anon: { selected_options: [{ value: '1' }] } },
          },
        },
      },
    })
    const groupId = Number(res.view.private_metadata)
    const { ctx, flush } = ctxStub()
    await submitBulkRecipients(
      env,
      viewPayload(SENDER, String(groupId), {
        block_bulk_recipients: { recipients: { selected_users: [RECIPIENT] } },
      })
    )
    await submitBulkConfirm(env, viewPayload(SENDER, String(groupId), {}), ctx)
    await flush()
    const notes = await listBulkGroupNotes(env.DB, groupId)
    expect(notes[0]?.anonymous).toBe(1)
  })
})

describe('bulk grouped review', () => {
  async function sentGroup() {
    const s = setup()
    const groupId = await compose(s.env)
    const { ctx, flush } = ctxStub()
    await submitBulkRecipients(
      s.env,
      viewPayload(SENDER, String(groupId), {
        block_bulk_recipients: { recipients: { selected_users: [RECIPIENT, RECIPIENT2] } },
      })
    )
    await submitBulkConfirm(s.env, viewPayload(SENDER, String(groupId), {}), ctx)
    await flush()
    s.calls.length = 0
    return { ...s, groupId }
  }

  test('one click approves every note in the group, but the sender cannot do it', async () => {
    const { env, calls, groupId } = await sentGroup()
    await runBulkApprove(env, SENDER, groupId)
    expect((await getBulkGroup(env.DB, groupId))?.status).toBe('pending_review')

    await runBulkApprove(env, REVIEWER, groupId)
    const group = await getBulkGroup(env.DB, groupId)
    expect(group?.status).toBe('approved')
    expect(group?.approved_by).toBe(REVIEWER)
    const notes = await listBulkGroupNotes(env.DB, groupId)
    expect(notes.every((n) => n.status === 'approved' && n.reviewed_by === REVIEWER)).toBe(true)
    const update = calls.find((c) => c.method === 'chat.update')
    expect(JSON.stringify(update?.body)).toContain('Approved all 2')
  })

  test('one click rejects every pending note in the group', async () => {
    const { env, groupId } = await sentGroup()
    await runBulkRejectDirect(env, REVIEWER, groupId, 'spam')
    const group = await getBulkGroup(env.DB, groupId)
    expect(group?.status).toBe('rejected')
    const notes = await listBulkGroupNotes(env.DB, groupId)
    expect(notes.every((n) => n.status === 'rejected' && n.reject_reason === 'spam')).toBe(true)
  })

  test('AI auto-approved groups can be returned to manual review together', async () => {
    const { env, groupId } = await sentGroup()
    const notes = await listBulkGroupNotes(env.DB, groupId)
    for (const n of notes) {
      await env.DB
        .prepare(
          "UPDATE notes SET status = 'approved', reviewed_by = 'ai', reviewed_at = '2026-12-21T00:00:00Z', ai_score = 2, ai_note = 'kind', ai_decision = 'approved', ai_model = 'test' WHERE id = ?1"
        )
        .bind(n.id)
        .run()
    }
    await env.DB
      .prepare("UPDATE bulk_groups SET status = 'approved', approved_by = 'ai', approved_at = '2026-12-21T00:00:00Z' WHERE id = ?1")
      .bind(groupId)
      .run()
    await runBulkAiToManual(env, REVIEWER, groupId)
    const group = await getBulkGroup(env.DB, groupId)
    expect(group?.status).toBe('pending_review')
    const after = await listBulkGroupNotes(env.DB, groupId)
    expect(after.every((n) => n.status === 'pending' && n.ai_decision === 'returned')).toBe(true)
  })

  test('a failed card post is repaired by the cron helper', async () => {
    const { env, sqlite, groupId } = await sentGroup()
    sqlite.prepare("UPDATE bulk_groups SET review_ts = NULL WHERE id = ?").run(groupId)
    sqlite
      .prepare("UPDATE bulk_groups SET created_at = '2020-01-01T00:00:00Z' WHERE id = ?")
      .run(groupId)
    await repairBulkGroupCards(env)
    const group = await getBulkGroup(env.DB, groupId)
    expect(group?.review_ts).toBeTruthy()
    expect(group?.review_ts?.startsWith('posting:')).toBe(false)
  })
})
