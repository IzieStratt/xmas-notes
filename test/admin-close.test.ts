import { describe, expect, test, beforeEach } from 'bun:test'
import { submissionsGate } from '../src/home'
import { clearSettingsCache } from '../src/settings'
import type { Person } from '../src/people'

// Settings live in a plain map behind a D1-shaped stub: everything the gate
// touches (settings, and nothing else) comes from this table.
function makeEnv(overrides: Record<string, string> = {}) {
  const values: Record<string, string> = {
    submissions_open: '2026-12-01T00:00:00Z',
    submissions_close: '2026-12-23T12:00:00Z',
    review_close: '2026-12-23T12:00:00Z',
    submissions_paused: '0',
    sender_allowlist: '',
    demo_on: '0',
    admin_close: '',
    ...overrides,
  }
  return {
    OWNER_ID: 'U_OWNER000',
    DB: {
      prepare(_sql: string) {
        return {
          async all() {
            return { results: Object.entries(values).map(([key, value]) => ({ key, value })) }
          },
        }
      },
    },
  }
}

function person(isAdmin: number): Person {
  return {
    user_id: 'U_SENDER01',
    first_seen: '2026-12-01T00:00:00Z',
    opted_out: 0,
    opted_out_at: null,
    banned: 0,
    banned_at: null,
    banned_by: null,
    banned_reason: null,
    is_admin: isAdmin,
    home_tab: 'notes',
    demo: 0,
    demo_by: null,
    demo_at: null,
    ai_opt_in: 0,
    ai_asked: 0,
  } as Person
}

// The fixture runs "after the public close": submissions closed yesterday,
// the admin window (when set) ends tomorrow.
const CLOSED = '2020-01-01T12:00:00Z'
const ADMIN_CLOSE = '2099-01-01T12:00:00Z'

describe('admin extended submissions window', () => {
  beforeEach(() => clearSettingsCache())

  test('after the public close, a normal sender is shut out', async () => {
    const env = makeEnv({ submissions_close: CLOSED })
    const gate = await submissionsGate(env as any, person(0))
    expect(gate.open).toBe(false)
  })

  test('after the public close, an admin with a later window can still write', async () => {
    const env = makeEnv({ submissions_close: CLOSED, admin_close: ADMIN_CLOSE })
    const gate = await submissionsGate(env as any, person(1))
    expect(gate.open).toBe(true)
  })

  test('an admin without an extension closes with everyone else', async () => {
    const env = makeEnv({ submissions_close: CLOSED })
    const gate = await submissionsGate(env as any, person(1))
    expect(gate.open).toBe(false)
  })

  test('once the admin window passes, admins close too', async () => {
    const env = makeEnv({ submissions_close: CLOSED, admin_close: CLOSED })
    const gate = await submissionsGate(env as any, person(1))
    expect(gate.open).toBe(false)
  })

  test('before the public close nothing changes for anyone', async () => {
    const env = makeEnv({ submissions_close: ADMIN_CLOSE, admin_close: ADMIN_CLOSE })
    for (const isAdmin of [0, 1]) {
      const gate = await submissionsGate(env as any, person(isAdmin))
      expect(gate.open).toBe(true)
    }
  })

  test('a pause still stops admins during their extended window', async () => {
    const env = makeEnv({
      submissions_close: CLOSED,
      admin_close: ADMIN_CLOSE,
      submissions_paused: '1',
    })
    const gate = await submissionsGate(env as any, person(1))
    expect(gate.open).toBe(false)
  })

  test('the allow-list still binds an admin with an extension', async () => {
    const env = makeEnv({
      submissions_close: CLOSED,
      admin_close: ADMIN_CLOSE,
      sender_allowlist: 'U_OTHER001',
    })
    const gate = await submissionsGate(env as any, person(1))
    expect(gate.open).toBe(false)
  })
})
