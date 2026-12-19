import { describe, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { adminOptedOutModal } from '../src/admin'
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
