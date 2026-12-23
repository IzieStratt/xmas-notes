// Settings with a 60s cache. Cleared on every write so the admin modal and
// the cron never disagree for longer than a minute.

const DEFAULTS: Record<string, string> = {
  submissions_open: '2026-12-01T00:00:00Z',
  submissions_close: '2026-12-23T12:00:00Z',
  // Optional later close time for admins only: empty means admins stop when
  // everyone does. Lets an admin keep submitting after the public close.
  admin_close: '',
  review_close: '2026-12-23T12:00:00Z',
  heads_up_at: '2026-12-23T18:00:00Z',
  submissions_paused: '0',
  allow_anonymous: '1',
  allow_withdraw: '1',
  allow_edit: '1',
  sender_allowlist: '',
  cap_pair: '3',
  cap_sender: '10',
  cap_recipient: '25',
  demo_on: '0',
  demo_now: '',
  demo_set_at: '',
  last_deploy: '',
  orchard_boot_at: '',
  orchard_boot_pod: '',
  orchard_boot_node: '',
  orchard_boot_announced: '',
  digest_ts: '',
  digest_channel: '',
  digest_pinned: '',
  digest_sig: '',
  stats_canvas_url: '',
  queue_nudge: '1',
  nudge_last_at: '',
  nudge_close_for: '',
  users_cursor: '',
  bulk_access: '',
  // Admin channel ping format: which @ping to use, whether it rides in the
  // message text or posts separately, and whether a :thread: emoji line
  // follows the message.
  ping_mention: 'channel',
  ping_style: 'inline',
  ping_thread_emoji: '0',
  public_url: 'https://xmas.dino.icu',
  ai_review_enabled: '1',
  ai_model: 'mistralai/mistral-nemo',
  ai_auto_approve_max: '4',
  ai_auto_reject_min: '9',
  milestone_last: '',
  stats_canvas_hash: '',
  stats_canvas_attempt_hash: '',
  stats_canvas_attempt_at: '',
}

export function isOn(value: string | undefined): boolean {
  return value === '1'
}

// The sender allow-list is stored as space separated user ids. Empty means
// everyone may send.
export function parseAllowList(raw: string | undefined): string[] {
  return (raw ?? '')
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0)
}

const TTL_MS = 60_000
let cache: { at: number; values: Record<string, string> } | null = null

export function clearSettingsCache(): void {
  cache = null
}

export async function allSettings(db: D1Database): Promise<Record<string, string>> {
  if (cache && Date.now() - cache.at < TTL_MS) return cache.values
  const rows = await db
    .prepare('SELECT key, value FROM settings')
    .all<{ key: string; value: string }>()
  const values: Record<string, string> = { ...DEFAULTS }
  for (const row of rows.results ?? []) values[row.key] = row.value
  cache = { at: Date.now(), values }
  return values
}

export async function getSetting(db: D1Database, key: string): Promise<string> {
  const values = await allSettings(db)
  return values[key] ?? DEFAULTS[key] ?? ''
}

export async function getNumberSetting(db: D1Database, key: string): Promise<number> {
  const raw = await getSetting(db, key)
  const n = Number.parseInt(raw, 10)
  return Number.isFinite(n) ? n : Number.parseInt(DEFAULTS[key] ?? '0', 10)
}

export async function getIsoSetting(db: D1Database, key: string): Promise<Date | null> {
  const raw = await getSetting(db, key)
  const t = Date.parse(raw)
  return Number.isNaN(t) ? null : new Date(t)
}

export async function setSettings(db: D1Database, updates: Record<string, string>): Promise<void> {
  const entries = Object.entries(updates)
  if (entries.length === 0) return
  const statements = entries.map(([key, value]) =>
    db
      .prepare(
        'INSERT INTO settings (key, value) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
      )
      .bind(key, value)
  )
  await db.batch(statements)
  clearSettingsCache()
}
