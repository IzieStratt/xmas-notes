// Local Orchard smoke test: exercises the shared app modules against a real
// Postgres database through the D1 adapter, with Slack/Canvas HTTP stubbed.
// Run with: DATABASE_URL=... bun orchard/smoke.ts
//
// Not part of `bun test` (CI has no Postgres). It is a development check for
// `npm run orchard:smoke`.

import { applyOrchardSchema } from './schema'
import { createOrchardRuntime } from './env'
import worker from '../src/index'
import { runCron, deliverAll } from '../src/cron'
import { runOptOut, runOptIn } from '../src/flow-optout'
import { refreshDigest } from '../src/digest'
import { syncStatsCanvas } from '../src/admin'
import { approveNote, getNote, insertNote, pendingSummary, reviewerTallies } from '../src/notes'
import { ensurePerson, setOptedOut } from '../src/people'
import { senderTallies } from '../src/admin'
import { clearSettingsCache } from '../src/settings'
import { groupRecipients, runSendDm, drainDmQueue } from '../src/senddm'
import { runApprove } from '../src/flow-review'
import { imageUrlsForNote } from '../src/images'
import { resolveRecipientFast } from '../src/users'

function assert(cond: unknown, message: string): asserts cond {
  if (!cond) throw new Error(`SMOKE FAIL: ${message}`)
}

async function main(): Promise<void> {
  const runtime = await createOrchardRuntime()
  const env = runtime.env
  ;(env as any).SLACK_BOT_TOKEN = 'xoxb-test'
  ;(env as any).OWNER_ID = 'UOWNER0001'
  ;(env as any).REVIEW_CHANNEL_ID = 'C_REV'
  ;(env as any).HELP_CHANNEL_ID = 'C_HELP'
  ;(env as any).DEMO_CHANNEL_ID = 'C_DEMO'
  ;(env as any).BUILD_TAG = 'orchard-smoke'

  const calls: { method: string; body: any }[] = []
  let ts = 1000
  globalThis.fetch = (async (input: any, init?: any) => {
    const url = String(input)
    const method = url.split('/api/')[1]?.split('?')[0] ?? url
    const body = init?.body
      ? JSON.parse(String(init.body))
      : Object.fromEntries(new URL(url).searchParams)
    calls.push({ method, body })
    let data: any = { ok: true }
    if (method === 'users.info') {
      data = {
        ok: true,
        user: { id: body.user, name: `user_${body.user}`, real_name: `User ${body.user}`, profile: {}, tz: 'UTC' },
      }
    } else if (method === 'conversations.open') {
      data = { ok: true, channel: { id: `D-${body.users[0]}` } }
    } else if (method === 'conversations.members') {
      data = { ok: true, members: ['UOWNER0001'], response_metadata: { next_cursor: '' } }
    } else if (method === 'chat.postMessage' || method === 'chat.update') {
      ts += 1
      data = { ok: true, ts: String(ts) }
    } else if (method === 'canvases.create') {
      data = { ok: true, canvas_id: 'F_SMOKE' }
    }
    return new Response(JSON.stringify(data), { status: 200 })
  }) as any

  // Fresh state for the smoke run.
  await runtime.pool.query(
    `TRUNCATE people, notes, announcements, heads_up, audit, debug_log, events_seen,
       review_dms, user_names, bulk_batches, note_images, image_chunks, admin_dms,
       admin_dm_queue, admin_dm_batches, user_tz, settings RESTART IDENTITY CASCADE`
  )
  await applyOrchardSchema(runtime.pool)
  clearSettingsCache()

  // HTTP surface
  const health = await worker.fetch(new Request('http://localhost/'), env, { waitUntil() {} } as any)
  assert(health.status === 200, 'health 200')
  const status = await worker.fetch(new Request('http://localhost/status.json'), env, { waitUntil() {} } as any)
  const sj: any = await status.json()
  assert(sj.message === 'up', 'status.json up')

  // People + notes
  await ensurePerson(env.DB, 'UOWNER0001')
  await ensurePerson(env.DB, 'USENDER01')
  await ensurePerson(env.DB, 'URECIP01')
  const noteId = await insertNote(env.DB, {
    sender_id: 'USENDER01',
    recipient_id: 'URECIP01',
    body: 'merry christmas',
    anonymous: false,
    kind: null,
    demo: false,
  })
  assert(noteId > 0, 'insertNote returns id')
  assert((await getNote(env.DB, noteId))?.status === 'pending', 'note pending')
  assert((await pendingSummary(env.DB)).n === 1, 'pending summary')
  const approved = await approveNote(env.DB, noteId, 'UOWNER0001')
  assert(approved, 'approveNote true')
  assert((await getNote(env.DB, noteId))?.status === 'approved', 'note approved')
  assert((await reviewerTallies(env.DB))[0]?.total === 1, 'reviewer tally count')
  assert((await senderTallies(env.DB))[0]?.total === 1, 'sender tally count')
  await runtime.pool.query(
    "INSERT INTO note_images (id, note_id, mime, size, created_at, url) VALUES ('img-1', $1, 'image/png', 10, '2026-12-21T00:00:00Z', 'https://cdn.example/img-1.png')",
    [noteId]
  )
  assert((await imageUrlsForNote(env, noteId))[0] === 'https://cdn.example/img-1.png', 'image url rowid order')
  await runtime.pool.query(
    "INSERT INTO user_names (user_id, name, display, real) VALUES ('URECIP01', 'recip01', 'recip01', 'recip01')"
  )
  assert((await resolveRecipientFast(env, 'recip01')) === 'URECIP01', 'user directory lookup')
  const group = await groupRecipients(env, 'received_no_send', true)
  assert(group.includes('URECIP01'), 'group recipients query')
  const note2 = await insertNote(env.DB, {
    sender_id: 'USENDER01',
    recipient_id: 'URECIP01',
    body: 'review flow note',
    anonymous: false,
    kind: null,
    demo: false,
  })
  await runApprove(env, 'UOWNER0001', note2)
  assert((await getNote(env.DB, note2))?.status === 'approved', 'runApprove flow')

  // Digest (create then update in place)
  await refreshDigest(env)
  const firstDigestTs = (await runtime.pool.query("SELECT value FROM settings WHERE key = 'digest_ts'")).rows[0].value
  assert(firstDigestTs, 'digest ts stored')
  await insertNote(env.DB, {
    sender_id: 'USENDER01',
    recipient_id: 'URECIP01',
    body: 'second note',
    anonymous: false,
    kind: null,
    demo: false,
  })
  await refreshDigest(env)
  const secondDigestTs = (await runtime.pool.query("SELECT value FROM settings WHERE key = 'digest_ts'")).rows[0].value
  assert(firstDigestTs === secondDigestTs, 'digest edited in place')
  assert(calls.some((c) => c.method === 'chat.update' && c.body.ts === firstDigestTs), 'digest update called')

  // Stats canvas (create once, then edit)
  const c1 = await syncStatsCanvas(env)
  assert(c1?.url === 'https://app.slack.com/docs/F_SMOKE', 'canvas created')
  const c2 = await syncStatsCanvas(env)
  assert(c2 && !c2.changed, 'canvas unchanged skip')

  // Opt out / opt in
  await runOptOut(env, 'URECIP01')
  assert((await getNote(env.DB, noteId))?.status === 'cancelled', 'opt out cancels waiting note')
  await runOptIn(env, 'URECIP01')
  assert((await getNote(env.DB, noteId))?.status === 'approved', 'opt in restores note')
  await setOptedOut(env.DB, 'URECIP01', false)

  // Admin DM queue: enqueue + drain
  await runSendDm(env, 'UOWNER0001', {
    mode: 'direct',
    target: 'URECIP01',
    again: false,
    body: 'hello {user.slack}',
  })
  const adminDms = (await runtime.pool.query('SELECT COUNT(*)::int AS n FROM admin_dms')).rows[0].n
  assert(adminDms === 1, 'admin DM recorded')
  await drainDmQueue(env, { budget: 5 })

  // Cron tick + delivery
  await runtime.pool.query(
    'UPDATE notes SET send_at = $1 WHERE id = $2',
    ['2000-01-01T00:00:00.000Z', noteId]
  )
  await deliverAll(env, new Date(), { left: 20 })
  assert((await getNote(env.DB, noteId))?.status === 'sent', 'delivery marks sent')
  await runCron(env)
  await runtime.pool.query('SELECT 1')

  console.log('ORCHARD SMOKE OK', { noteId, adminDms })
  await runtime.close()
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
