import { afterEach, beforeEach, describe, expect, setSystemTime, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import fs from 'node:fs'
import path from 'node:path'
import { bodyTag, parseReviewValue } from '../src/cards'
import { openEditModal, submitEdit } from '../src/flow-edit'
import { runApprove, runReject } from '../src/flow-review'
import { postToReview } from '../src/flow-send'
import { homeBlocks } from '../src/home'
import { M } from '../src/messages'
import { EDIT_MARKER, approveNote, countCaps, countPair, getNote } from '../src/notes'
import { clearReviewerCache } from '../src/roles'
import { clearSettingsCache } from '../src/settings'

const SENDER = 'USENDER001'
const RECIPIENT = 'URECIPIENT'
const REVIEWER = 'UREVIEWER1'
const OUTSIDER = 'UOUTSIDER1'
const OWNER = 'UOWNER0001'

// Inside the event: submissions and reviews close on 23 December at noon.
const NOW = new Date('2026-12-19T12:00:00.000Z')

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
  setSystemTime(NOW)
  clearReviewerCache()
  clearSettingsCache()
})
afterEach(() => {
  globalThis.fetch = realFetch
  setSystemTime()
  clearReviewerCache()
  clearSettingsCache()
})

// ai: the JSON Hack Club AI answers with; left out, there is no API key and
// every note takes the human path.
function setup(opts: { reviewers?: string[]; ai?: string } = {}) {
  const sqlite = new Database(':memory:')
  const dir = path.join(import.meta.dir, '..', 'migrations')
  for (const file of fs.readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
    sqlite.exec(fs.readFileSync(path.join(dir, file), 'utf8'))
  }
  const reviewers = opts.reviewers ?? [REVIEWER]
  const calls: { method: string; body: any }[] = []
  let ts = 100
  globalThis.fetch = (async (input: any, init?: any) => {
    const url = String(input)
    if (url.includes('ai.hackclub.com')) {
      const body = init?.body ? JSON.parse(String(init.body)) : {}
      calls.push({ method: 'ai', body })
      return new Response(
        JSON.stringify({ choices: [{ message: { content: opts.ai } }], model: body.model }),
        { status: 200 }
      )
    }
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
      data = { ok: true, channel: { id: `D-${(body.users ?? [body.user])[0]}` } }
    } else if (method === 'chat.postMessage' || method === 'chat.update') {
      ts += 1
      data = { ok: true, ts: String(ts) }
    }
    return new Response(JSON.stringify(data), { status: 200 })
  }) as any
  if (opts.ai) {
    sqlite
      .prepare(
        "INSERT OR IGNORE INTO people (user_id, first_seen, ai_opt_in, ai_asked) VALUES (?, '2026-12-01T00:00:00Z', 1, 1)"
      )
      .run(SENDER)
  }
  const env = {
    DB: d1Shim(sqlite),
    OWNER_ID: OWNER,
    SLACK_BOT_TOKEN: 'x',
    REVIEW_CHANNEL_ID: 'C_REV',
    HELP_CHANNEL_ID: 'C_HELP',
    DEMO_CHANNEL_ID: 'C_DEMO',
    ...(opts.ai ? { HACKCLUB_AI_API_KEY: 'sk-test' } : {}),
  } as any
  return { sqlite, env, calls }
}

const row = (sqlite: Database, id: number) =>
  sqlite.query('SELECT * FROM notes WHERE id = ?').get(id) as any

// A note that has been through the normal path: card posted, waiting.
async function sentIn(env: any, sqlite: Database, body = 'merry christmas'): Promise<number> {
  const r = sqlite
    .prepare(
      `INSERT INTO notes (sender_id, recipient_id, body, status, created_at)
       VALUES (?, ?, ?, 'pending', '2026-12-19T00:00:00.000Z')`
    )
    .run(SENDER, RECIPIENT, body)
  const id = Number(r.lastInsertRowid)
  await postToReview(env, id)
  return id
}

function richText(text: string) {
  return {
    type: 'rich_text_input',
    rich_text_value: {
      type: 'rich_text',
      elements: [{ type: 'rich_text_section', elements: [{ type: 'text', text }] }],
    },
  }
}

// Submits the edit modal and waits for everything it started.
async function edit(env: any, id: number, text: string, user = SENDER) {
  const pending: Promise<unknown>[] = []
  const ctx = { waitUntil: (p: Promise<unknown>) => pending.push(p) } as any
  const payload = {
    user: { id: user },
    view: {
      private_metadata: String(id),
      state: { values: { block_body: { body: richText(text) } } },
    },
  }
  const res = await submitEdit(env, payload, ctx)
  await Promise.all(pending)
  return res as any
}

const cards = (calls: { method: string; body: any }[], method = 'chat.postMessage') =>
  calls.filter((c) => c.method === method && JSON.stringify(c.body.blocks ?? []).includes('review_approve'))

function approveValue(call: { body: any } | undefined): string {
  const buttons = (call?.body.blocks ?? []).flatMap((b: any) => b.elements ?? [])
  return buttons.find((b: any) => b.action_id === 'review_approve').value
}

describe('who can edit', () => {
  test('only the sender: someone else changes nothing and sees nothing', async () => {
    const { env, sqlite, calls } = setup()
    const id = await sentIn(env, sqlite)
    const before = calls.length
    expect(await edit(env, id, 'not my note', OUTSIDER)).toEqual({})
    await openEditModal(env, OUTSIDER, id, 'trigger')
    expect(calls.slice(before)).toHaveLength(0)
    expect(row(sqlite, id).body).toBe('merry christmas')
  })

  test('the sender gets the modal with the note as it stands', async () => {
    const { env, sqlite, calls } = setup()
    const id = await sentIn(env, sqlite, 'merry *christmas*')
    await openEditModal(env, SENDER, id, 'trigger')
    const view = calls.filter((c) => c.method === 'views.open').at(-1)!.body.view
    expect(view.callback_id).toBe('edit_note')
    expect(view.private_metadata).toBe(String(id))
    expect(JSON.stringify(view.blocks)).toContain('merry *christmas*')
  })
})

describe('which notes can be edited', () => {
  for (const status of ['sent', 'rejected', 'withdrawn', 'held', 'cancelled']) {
    test(`a ${status} note cannot`, async () => {
      const { env, sqlite, calls } = setup()
      const id = await sentIn(env, sqlite)
      sqlite.prepare('UPDATE notes SET status = ? WHERE id = ?').run(status, id)
      const before = calls.length
      const res = await edit(env, id, 'something else')
      expect(res.response_action).toBe('update')
      expect(JSON.stringify(res.view)).toContain(M.errEditState)
      expect(row(sqlite, id).body).toBe('merry christmas')
      expect(row(sqlite, id).status).toBe(status)
      expect(calls.slice(before).filter((c) => c.method.startsWith('chat.'))).toHaveLength(0)
    })
  }

  test('a note from a bulk group cannot, even past the checks', async () => {
    const { env, sqlite } = setup()
    const id = await sentIn(env, sqlite)
    sqlite.prepare('UPDATE notes SET bulk_group = 7 WHERE id = ?').run(id)
    const res = await edit(env, id, 'something else')
    expect(JSON.stringify(res.view)).toContain(M.errEditState)
    expect(row(sqlite, id).body).toBe('merry christmas')
  })

  test('a note with no card yet is still on its way in', async () => {
    const { env, sqlite } = setup()
    const id = await sentIn(env, sqlite)
    sqlite.prepare('UPDATE notes SET review_ts = NULL WHERE id = ?').run(id)
    const res = await edit(env, id, 'something else')
    expect(JSON.stringify(res.view)).toContain(M.errEditBusy)
    expect(row(sqlite, id).body).toBe('merry christmas')
  })

  test('turning withdrawing off leaves editing on', async () => {
    const { env, sqlite } = setup()
    const id = await sentIn(env, sqlite)
    sqlite.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('allow_withdraw', '0')").run()
    clearSettingsCache()
    expect(await edit(env, id, 'something else')).toEqual({})
    expect(row(sqlite, id).body).toBe('something else')
  })

  test('its own switch, and the same clocks as writing', async () => {
    const { env, sqlite } = setup()
    const id = await sentIn(env, sqlite)
    const refused = async () => JSON.stringify((await edit(env, id, 'something else')).view ?? {})

    sqlite.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('allow_edit', '0')").run()
    clearSettingsCache()
    expect(await refused()).toContain(M.errEditDisabled)
    sqlite.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('allow_edit', '1')").run()

    sqlite.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('submissions_paused', '1')").run()
    clearSettingsCache()
    expect(await refused()).toContain(M.errEditClosed)
    sqlite.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('submissions_paused', '0')").run()

    // Submissions and reviews have closed.
    clearSettingsCache()
    setSystemTime(new Date('2026-12-23T12:00:01.000Z'))
    expect(await refused()).toContain(M.errEditClosed)

    // Reviews closed while submissions were left open: an edit could never be
    // approved again.
    sqlite
      .prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('submissions_close', '2026-12-26T00:00:00Z')")
      .run()
    clearSettingsCache()
    expect(await refused()).toContain(M.errEditClosed)

    // Everything left open, but under an hour to the recipient's midnight.
    sqlite
      .prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('review_close', '2026-12-26T00:00:00Z')")
      .run()
    clearSettingsCache()
    setSystemTime(new Date('2026-12-24T23:30:00.000Z'))
    expect(await refused()).toContain(M.errEditTooLate)

    expect(row(sqlite, id).body).toBe('merry christmas')
  })

  test('a banned sender cannot', async () => {
    const { env, sqlite } = setup()
    const id = await sentIn(env, sqlite)
    sqlite.prepare('UPDATE people SET banned = 1 WHERE user_id = ?').run(SENDER)
    expect(JSON.stringify((await edit(env, id, 'something else')).view)).toContain(M.errSenderBanned)
    expect(row(sqlite, id).body).toBe('merry christmas')
  })
})

describe('what is accepted', () => {
  test('empty, too long and the rehearsal phrase come back as errors on the field', async () => {
    const { env, sqlite } = setup()
    const id = await sentIn(env, sqlite)
    expect((await edit(env, id, '   ')).errors.block_body).toBe(M.errEmpty)
    expect((await edit(env, id, 'x'.repeat(2001))).errors.block_body).toBe(M.errTooLong)
    expect((await edit(env, id, 'a phantom review please')).errors.block_body).toBe(M.errEditPhantom)
    expect(row(sqlite, id).body).toBe('merry christmas')
  })

  test('saving it unchanged does nothing at all', async () => {
    const { env, sqlite, calls } = setup()
    const id = await sentIn(env, sqlite)
    const was = row(sqlite, id)
    const before = calls.length
    expect(await edit(env, id, ' merry christmas ')).toEqual({})
    expect(calls.slice(before).filter((c) => c.method.startsWith('chat.'))).toHaveLength(0)
    expect(row(sqlite, id)).toEqual(was)
  })
})

describe('editing a note that is waiting', () => {
  test('the text changes, the old card is deleted and a new card carries the new text', async () => {
    const { env, sqlite, calls } = setup()
    const id = await sentIn(env, sqlite)
    const oldTs = row(sqlite, id).review_ts
    const before = calls.length

    expect(await edit(env, id, 'happy christmas!')).toEqual({})
    const after = calls.slice(before)
    const note = row(sqlite, id)
    expect(note.body).toBe('happy christmas!')
    expect(note.status).toBe('pending')

    const retired = after.filter((c) => c.method === 'chat.delete' && c.body.ts === oldTs)
    expect(retired).toHaveLength(1)
    expect(retired[0]!.body.channel).toBe('C_REV')
    // Deleted, not rewritten: the old text does not stay in the channel.
    expect(after.some((c) => c.method === 'chat.update' && c.body.ts === oldTs)).toBe(false)

    const fresh = cards(after)
    expect(fresh).toHaveLength(1)
    expect(JSON.stringify(fresh[0]!.body.blocks)).toContain('happy christmas!')
    expect(JSON.stringify(fresh[0]!.body.blocks)).not.toContain('merry christmas')
    expect(note.review_ts).not.toBe(oldTs)
    expect(note.review_ts).not.toBe(EDIT_MARKER)
    expect(note.review_channel).toBe('C_REV')

    // The sender's home tab is redrawn.
    expect(after.some((c) => c.method === 'views.publish' && c.body.user_id === SENDER)).toBe(true)
  })

  test('it is the same note: nothing is added against the caps', async () => {
    const { env, sqlite } = setup()
    const id = await sentIn(env, sqlite)
    await edit(env, id, 'happy christmas!')
    expect((sqlite.query('SELECT COUNT(*) AS n FROM notes').get() as any).n).toBe(1)
    expect(await countCaps(env.DB, 'sender', SENDER)).toBe(1)
    expect(await countCaps(env.DB, 'recipient', RECIPIENT)).toBe(1)
    expect(await countPair(env.DB, SENDER, RECIPIENT)).toBe(1)
    const note = row(sqlite, id)
    expect(note.recipient_id).toBe(RECIPIENT)
    expect(note.anonymous).toBe(0)
  })

  test('copies in reviewers\' DMs are retired and replaced when the recipient reads the channel', async () => {
    const { env, sqlite, calls } = setup({ reviewers: [REVIEWER, RECIPIENT] })
    const id = await sentIn(env, sqlite)
    const was = row(sqlite, id)
    expect(was.review_redacted).toBe(1)
    const oldCopies = sqlite.query('SELECT * FROM review_dms WHERE note_id = ?').all(id) as any[]
    expect(oldCopies.length).toBeGreaterThan(0)
    const before = calls.length

    await edit(env, id, 'happy christmas!')
    const after = calls.slice(before)
    // The old status line goes; the note itself never reaches the channel.
    expect(after.some((c) => c.method === 'chat.delete' && c.body.ts === was.review_ts)).toBe(true)
    expect(JSON.stringify(after.filter((c) => c.body?.channel === 'C_REV'))).not.toContain('christmas!')
    for (const copy of oldCopies) {
      expect(after.some((c) => c.method === 'chat.delete' && c.body.ts === copy.ts)).toBe(true)
    }
    const copies = sqlite.query('SELECT * FROM review_dms WHERE note_id = ?').all(id) as any[]
    expect(copies.length).toBe(oldCopies.length)
    expect(copies.map((c) => c.ts)).not.toEqual(oldCopies.map((c) => c.ts))
    expect(row(sqlite, id).review_redacted).toBe(1)
  })
})

describe('editing a note that was already approved', () => {
  test('it goes back to pending with the approval, the send time and the feed line gone', async () => {
    const { env, sqlite, calls } = setup()
    const id = await sentIn(env, sqlite)
    await runApprove(env, REVIEWER, id)
    sqlite.prepare("UPDATE notes SET send_at = '2026-12-25T00:00:00.000Z' WHERE id = ?").run(id)
    const approved = row(sqlite, id)
    expect(approved.status).toBe('approved')
    expect(approved.reviewed_by).toBe(REVIEWER)
    expect(approved.feed_ts).toBeTruthy()
    const before = calls.length

    expect(await edit(env, id, 'something nobody has read yet')).toEqual({})
    const after = calls.slice(before)
    const note = row(sqlite, id)
    expect(note.body).toBe('something nobody has read yet')
    expect(note.status).toBe('pending')
    expect(note.reviewed_by).toBeNull()
    expect(note.reviewed_at).toBeNull()
    expect(note.send_at).toBeNull()
    expect(note.feed_ts).toBeNull()

    // The help-channel line for the approval is taken down.
    const dropped = after.filter((c) => c.method === 'chat.delete' && c.body.channel === 'C_HELP')
    expect(dropped.map((c) => c.body.ts)).toEqual([approved.feed_ts])

    // The approved card (with its Retract button) is retired, and a card with
    // approve and reject buttons is back in the queue.
    expect(after.some((c) => c.method === 'chat.delete' && c.body.ts === approved.review_ts)).toBe(true)
    const fresh = cards(after)
    expect(fresh).toHaveLength(1)
    expect(JSON.stringify(fresh[0]!.body.blocks)).toContain('something nobody has read yet')

    // The pinned queue digest counts it again.
    const digest = sqlite.query("SELECT value FROM settings WHERE key = 'digest_sig'").get() as any
    expect(String(digest?.value ?? '')).not.toBe('')

    // Nothing is due for delivery.
    const due = sqlite
      .query("SELECT COUNT(*) AS n FROM notes WHERE status = 'approved' AND send_at IS NOT NULL")
      .get() as any
    expect(due.n).toBe(0)
  })

  test('the new text takes the Hack Club AI first pass again, and the old verdict is not kept', async () => {
    const { env, sqlite, calls } = setup({
      ai: '{"badness": 7, "reason": "unclear", "review_note": "second look needed"}',
    })
    const id = await sentIn(env, sqlite)
    // As if the first pass had waved the original through.
    sqlite
      .prepare(
        "UPDATE notes SET status = 'approved', reviewed_by = 'ai', reviewed_at = '2026-12-19T01:00:00.000Z', ai_score = 1, ai_note = 'lovely', ai_decision = 'approved' WHERE id = ?"
      )
      .run(id)
    const before = calls.length

    await edit(env, id, 'a rewritten note')
    const after = calls.slice(before)
    const asked = after.filter((c) => c.method === 'ai')
    expect(asked).toHaveLength(1)
    expect(JSON.stringify(asked[0]!.body)).toContain('a rewritten note')

    const note = row(sqlite, id)
    expect(note.status).toBe('pending')
    expect(note.reviewed_by).toBeNull()
    expect(note.ai_score).toBe(7)
    expect(note.ai_decision).toBe('flagged')
    expect(note.ai_note).toBe('second look needed')
    expect(cards(after)).toHaveLength(1)
  })
})

describe('races', () => {
  // Runs `between` in the instant after the checks pass and before the edit
  // is written, the way a delivery or a second window would land.
  function racing(env: any, between: () => void) {
    const db = env.DB
    return {
      ...env,
      DB: {
        ...db,
        prepare(sql: string) {
          if (/UPDATE notes SET body/.test(sql)) between()
          return db.prepare(sql)
        },
      },
    }
  }

  for (const status of ['sent', 'withdrawn', 'rejected']) {
    test(`the note is ${status} first: the edit changes nothing and says so`, async () => {
      const { env, sqlite, calls } = setup()
      const id = await sentIn(env, sqlite)
      await runApprove(env, REVIEWER, id)
      const was = row(sqlite, id)
      const before = calls.length
      const raced = racing(env, () =>
        sqlite.prepare('UPDATE notes SET status = ? WHERE id = ?').run(status, id)
      )

      const res = await edit(raced, id, 'too late')
      expect(res.response_action).toBe('update')
      expect(JSON.stringify(res.view)).toContain(M.errEditState)
      expect(row(sqlite, id)).toEqual({ ...was, status })
      // No card, no feed change, no DM: only the sender's home tab is redrawn.
      expect(calls.slice(before).filter((c) => c.method.startsWith('chat.'))).toHaveLength(0)
    })
  }

  test('two windows saving at once: the second loses instead of starting a second review', async () => {
    const { env, sqlite, calls } = setup()
    const id = await sentIn(env, sqlite)
    const before = calls.length
    const raced = racing(env, () =>
      sqlite.prepare("UPDATE notes SET body = 'the other window' WHERE id = ?").run(id)
    )
    const res = await edit(raced, id, 'this window')
    expect(JSON.stringify(res.view)).toContain(M.errEditState)
    expect(row(sqlite, id).body).toBe('the other window')
    expect(cards(calls.slice(before))).toHaveLength(0)
  })

  test('an approval landing in the same moment cannot approve the new text', async () => {
    const { env, sqlite } = setup()
    const id = await sentIn(env, sqlite)
    // The reviewer's click was checked against the old text; the edit is
    // written before the approval is.
    await edit(env, id, 'something nobody has read yet')
    expect(await approveNote(env.DB, id, REVIEWER, 'merry christmas')).toBe(false)
    expect(row(sqlite, id).status).toBe('pending')
    expect(row(sqlite, id).reviewed_by).toBeNull()
  })
})

describe('a card left over from before the edit', () => {
  test('its buttons carry the old text and are refused; the new card works', async () => {
    const { env, sqlite, calls } = setup()
    const id = await sentIn(env, sqlite)
    const oldValue = approveValue(cards(calls)[0])
    expect(parseReviewValue(oldValue)).toEqual({ noteId: id, tag: bodyTag('merry christmas') })
    const before = calls.length
    await edit(env, id, 'something nobody has read yet')
    const newValue = approveValue(cards(calls.slice(before))[0])
    expect(newValue).not.toBe(oldValue)

    const mark = calls.length
    await runApprove(env, REVIEWER, id, { tag: parseReviewValue(oldValue).tag, channel: 'C_REV' })
    expect(row(sqlite, id).status).toBe('pending')
    const told = calls.slice(mark).filter((c) => c.method === 'chat.postEphemeral')
    expect(told).toHaveLength(1)
    expect(told[0]?.body.text).toBe(M.errCardStale)

    await runReject(env, REVIEWER, id, M.rejectReasonSpam, '', { tag: parseReviewValue(oldValue).tag })
    expect(row(sqlite, id).status).toBe('pending')

    await runApprove(env, REVIEWER, id, { tag: parseReviewValue(newValue).tag, channel: 'C_REV' })
    const note = row(sqlite, id)
    expect(note.status).toBe('approved')
    expect(note.body).toBe('something nobody has read yet')
  })

  test('nothing can be decided while the edit is still being re-posted', async () => {
    const { env, sqlite } = setup()
    const id = await sentIn(env, sqlite)
    sqlite.prepare('UPDATE notes SET review_ts = ? WHERE id = ?').run(EDIT_MARKER, id)
    // An old card from before body tags: the id alone.
    await runApprove(env, REVIEWER, id, { channel: 'C_REV' })
    expect(row(sqlite, id).status).toBe('pending')
  })

  test('a card posted before body tags existed still approves an unedited note', async () => {
    const { env, sqlite } = setup()
    const id = await sentIn(env, sqlite)
    expect(parseReviewValue(String(id))).toEqual({ noteId: id, tag: undefined })
    await runApprove(env, REVIEWER, id, { tag: undefined, channel: 'C_REV' })
    expect(row(sqlite, id).status).toBe('approved')
  })
})

describe('the sender\'s home tab', () => {
  const buttons = (blocks: any[]) =>
    blocks.flatMap((b) => b.elements ?? []).map((b: any) => `${b.action_id}:${b.value ?? ''}`)

  test('Edit sits next to Withdraw on a note that can still change, and nowhere else', async () => {
    const { env, sqlite } = setup()
    const open = await sentIn(env, sqlite)
    const delivered = await sentIn(env, sqlite, 'already there')
    sqlite.prepare("UPDATE notes SET status = 'sent' WHERE id = ?").run(delivered)
    const bulk = await sentIn(env, sqlite, 'one of many')
    sqlite.prepare('UPDATE notes SET bulk_group = 3 WHERE id = ?').run(bulk)

    const shown = buttons(await homeBlocks(env, SENDER, 'notes'))
    expect(shown).toContain(`edit_note:${open}`)
    expect(shown).toContain(`withdraw:${open}`)
    expect(shown).not.toContain(`edit_note:${delivered}`)
    expect(shown).not.toContain(`edit_note:${bulk}`)
    expect(shown).toContain(`withdraw:${bulk}`)
  })

  test('no Edit once submissions have closed, though Withdraw stays', async () => {
    const { env, sqlite } = setup()
    const id = await sentIn(env, sqlite)
    setSystemTime(new Date('2026-12-23T13:00:00.000Z'))
    const shown = buttons(await homeBlocks(env, SENDER, 'notes'))
    expect(shown).not.toContain(`edit_note:${id}`)
    expect(shown).toContain(`withdraw:${id}`)
  })
})
