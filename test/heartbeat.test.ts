import { describe, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import worker from '../src/index'
import { CRON_HEARTBEAT_KEY, CRON_STALE_MS, cronStalled } from '../src/cron'

function d1Shim(sqlite: Database): any {
  const make = (sql: string, params: unknown[] = []): any => ({
    bind(...p: unknown[]) {
      return make(sql, p)
    },
    async first() {
      return sqlite.query(sql).get(...(params as any[])) ?? null
    },
  })
  return { prepare: (sql: string) => make(sql) }
}

function setup(heartbeat?: string) {
  const sqlite = new Database(':memory:')
  sqlite.run('CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)')
  if (heartbeat !== undefined) {
    sqlite.run('INSERT INTO settings (key, value) VALUES (?, ?)', [CRON_HEARTBEAT_KEY, heartbeat])
  }
  return { DB: d1Shim(sqlite) } as any
}

async function status(env: any): Promise<{ status: number; message: string }> {
  const res = await worker.fetch(new Request('http://localhost/status.json'), env, {
    waitUntil() {},
  } as any)
  const body = (await res.json()) as { message: string }
  return { status: res.status, message: body.message }
}

describe('cron heartbeat', () => {
  test('no heartbeat yet reads as up, not stalled', async () => {
    const env = setup()
    expect(await cronStalled(env.DB)).toBe(false)
    expect((await status(env)).message).toBe('up')
  })

  test('a recent tick is up', async () => {
    const env = setup(new Date(Date.now() - 60_000).toISOString())
    expect(await cronStalled(env.DB)).toBe(false)
    expect((await status(env)).message).toBe('up')
  })

  test('ticks that stopped are reported, still with a 200 for the badge', async () => {
    const env = setup(new Date(Date.now() - CRON_STALE_MS - 60_000).toISOString())
    expect(await cronStalled(env.DB)).toBe(true)
    expect(await status(env)).toEqual({ status: 200, message: 'cron stalled' })
  })

  test('a database that does not answer is db down', async () => {
    const env = {
      DB: {
        prepare() {
          throw new Error('gone')
        },
      },
    } as any
    expect((await status(env)).message).toBe('db down')
  })
})
