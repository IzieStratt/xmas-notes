import { describe, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { adminOptedOutModal, senderLeaderboardModal } from '../src/admin'
import { M, fmt } from '../src/messages'

function d1Shim(sqlite: Database): any {
  return {
    prepare(sql: string) {
      let params: unknown[] = []
      const stmt: any = {
        bind(...p: unknown[]) {
          params = p
          return stmt
        },
        async all() {
          return { results: sqlite.query(sql).all(...(params as any[])) }
        },
        async first() {
          return sqlite.query(sql).get(...(params as any[])) ?? null
        },
        async run() {
          sqlite.query(sql).run(...(params as any[]))
          return { meta: {} }
        },
      }
      return stmt
    },
  }
}

function setup() {
  const sqlite = new Database(':memory:')
  sqlite.run(`CREATE TABLE people (
    user_id TEXT PRIMARY KEY,
    first_seen TEXT NOT NULL DEFAULT '',
    opted_out INTEGER NOT NULL DEFAULT 0,
    opted_out_at TEXT,
    banned INTEGER NOT NULL DEFAULT 0,
    banned_at TEXT,
    banned_by TEXT,
    banned_reason TEXT,
    is_admin INTEGER NOT NULL DEFAULT 0,
    home_tab TEXT NOT NULL DEFAULT 'notes',
    demo INTEGER NOT NULL DEFAULT 0,
    demo_by TEXT,
    demo_at TEXT
  )`)
  const env = { DB: d1Shim(sqlite) } as any
  return { sqlite, env }
}

describe('the opted-out list modal', () => {
  test('says so when nobody has opted out', async () => {
    const { env } = setup()
    const view: any = await adminOptedOutModal(env)
    expect(view.title.text).toBe(M.optedOutModalTitle)
    expect(view.blocks).toHaveLength(1)
    expect(view.blocks[0].text.text).toBe(M.optedOutNone)
  })

  test('lists everyone who opted out as a mention with when, newest first', async () => {
    const { sqlite, env } = setup()
    sqlite
      .prepare('INSERT INTO people (user_id, opted_out, opted_out_at) VALUES (?, 1, ?)')
      .run('UOLD', '2026-12-18T10:30:00.000Z')
    sqlite
      .prepare('INSERT INTO people (user_id, opted_out, opted_out_at) VALUES (?, 1, ?)')
      .run('UNEW', '2026-12-19T16:05:00.000Z')
    sqlite.prepare('INSERT INTO people (user_id, opted_out) VALUES (?, 0)').run('USTAY')
    const view: any = await adminOptedOutModal(env)
    const text = view.blocks.map((b: any) => b.text.text).join('\n')
    expect(text).toContain(M.optedOutListTitle)
    expect(text).toContain(
      fmt(M.optedOutRow, { user: 'UNEW', when: '2026-12-19 16:05' })
    )
    expect(text).toContain(
      fmt(M.optedOutRow, { user: 'UOLD', when: '2026-12-18 10:30' })
    )
    expect(text).not.toContain('USTAY')
    expect(text.indexOf('UNEW')).toBeLessThan(text.indexOf('UOLD'))
  })

  test('a long list wraps into more sections without losing anyone', async () => {
    const { sqlite, env } = setup()
    const ins = sqlite.prepare(
      'INSERT INTO people (user_id, opted_out, opted_out_at) VALUES (?, 1, ?)'
    )
    for (let i = 0; i < 300; i++) ins.run(`U${String(i).padStart(9, '0')}`, '2026-12-19T10:00:00.000Z')
    const view: any = await adminOptedOutModal(env)
    const text = view.blocks.map((b: any) => b.text.text).join('\n')
    for (let i = 0; i < 300; i++) {
      expect(text).toContain(`<@U${String(i).padStart(9, '0')}>`)
    }
    for (const b of view.blocks) expect(b.text.text.length).toBeLessThanOrEqual(3000)
  })
})

describe('the sender leaderboard modal', () => {
  const setupNotes = () => {
    const sqlite = new Database(':memory:')
    sqlite.run(`CREATE TABLE notes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      sender_id TEXT NOT NULL,
      recipient_id TEXT NOT NULL,
      body TEXT NOT NULL,
      status TEXT NOT NULL,
      demo INTEGER NOT NULL DEFAULT 0,
      anonymous INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    )`)
    const add = (
      sender: string,
      status: string,
      created = '2026-12-19T00:00:00.000Z',
      demo = 0,
      anonymous = 0
    ) =>
      sqlite
        .prepare(
          'INSERT INTO notes (sender_id, recipient_id, body, status, demo, anonymous, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
        )
        .run(sender, 'URECIP', 'x', status, demo, anonymous, created)
    add('U1', 'approved')
    add('U1', 'pending')
    add('U1', 'sent')
    add('U1', 'rejected')
    add('U1', 'withdrawn')
    add('U1', 'approved', '2026-12-19T00:00:00.000Z', 1) // demo: excluded
    add('U1', 'approved', '2026-12-19T00:00:00.000Z', 0, 1) // anonymous: excluded
    add('U2', 'approved')
    add('U2', 'approved')
    add('U3', 'pending')
    add('U4', 'sent')
    return { sqlite, env: { DB: d1Shim(sqlite) } as any }
  }

  test('ranks senders by live named notes with a breakdown, viewer marked, demo/anonymous excluded out', async () => {
    const { env } = setupNotes()
    const view: any = await senderLeaderboardModal(env, 'U2')
    expect(view.title.text).toBe(M.senderLeaderboardModalTitle)
    const text = view.blocks
      .map((b: any) => b.text?.text ?? (b.elements ?? []).map((e: any) => e.text).join(' '))
      .join('\n')
    expect(text).toContain('7 notes from 4 senders: 3 approved, 2 waiting, 2 sent.')
    expect(text).toContain(
      fmt(M.senderLeaderboardRow, { total: 3, approved: 1, pending: 1, sent: 1 })
    )
    expect(text.indexOf('<@U1>')).toBeLessThan(text.indexOf('<@U2>'))
    expect(text).toContain('<@U2> (you)')
    expect(text).toContain('<@U4>')
    expect(text).not.toContain('rejected')
    expect(text).not.toContain('withdrawn')
    expect(text).not.toContain('demo')
  })

  test('says so when nobody has sent a note', async () => {
    const sqlite = new Database(':memory:')
    sqlite.run(`CREATE TABLE notes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      sender_id TEXT NOT NULL, recipient_id TEXT NOT NULL, body TEXT NOT NULL,
      status TEXT NOT NULL, demo INTEGER NOT NULL DEFAULT 0,
      anonymous INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL
    )`)
    const view: any = await senderLeaderboardModal({ DB: d1Shim(sqlite) } as any, 'U1')
    expect(view.blocks).toHaveLength(1)
    expect(view.blocks[0].text.text).toBe(M.senderLeaderboardNone)
  })
})
