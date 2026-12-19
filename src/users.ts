// users.info lookups with a short cache, plus workspace-wide name resolution
// for the recipient field.

import type { Env } from './config'
import { logDebug } from './debug'
import { escapeNames } from './escape'
import { M } from './messages'
import { api, apiGet } from './slack'

export interface SlackUser {
  id: string
  name?: string
  real_name?: string
  deleted?: boolean
  is_bot?: boolean
  is_app_user?: boolean
  tz?: string
  profile?: { display_name?: string; real_name?: string }
}

const USER_TTL_MS = 5 * 60_000
const LIST_TTL_MS = 5 * 60_000

const userCache = new Map<string, { at: number; user: SlackUser | null }>()
let listCache: { at: number; users: SlackUser[] } | null = null

export async function slackUser(env: Env, userId: string): Promise<SlackUser | null> {
  const hit = userCache.get(userId)
  if (hit && Date.now() - hit.at < USER_TTL_MS) return hit.user
  try {
    const data = await apiGet(env, 'users.info', { user: userId })
    const user = (data.user as SlackUser | undefined) ?? null
    userCache.set(userId, { at: Date.now(), user })
    return user
  } catch (err) {
    // Only cache the definitive misses, not transient failures.
    const slackError = (err as { slackError?: string }).slackError
    if (slackError === 'user_not_found' || slackError === 'cant_read_user') {
      userCache.set(userId, { at: Date.now(), user: null })
      return null
    }
    throw err
  }
}

export function displayName(user: SlackUser | null, fallbackId: string): string {
  // A raw id must never be shown to a person: Slack renders <@U…> as the
  // person's name, so a failed lookup degrades to a mention, not "U0ABC123".
  if (!user) return `<@${fallbackId}>`
  const name =
    user.profile?.display_name?.trim() ||
    user.real_name?.trim() ||
    user.name?.trim() ||
    `<@${fallbackId}>`
  return name
}

export async function userDisplayName(env: Env, userId: string): Promise<string> {
  return displayName(await slackUser(env, userId), userId)
}

// Name lookups must never take a screen down: a rate-limited users.info
// degrades to a mention instead of throwing out of the calling modal.
async function nameOrMention(env: Env, userId: string): Promise<string> {
  try {
    return displayName(await slackUser(env, userId), userId)
  } catch {
    return `<@${userId}>`
  }
}

// A name ready to drop into mrkdwn: escaped when it is a real name, left as
// a live mention when the lookup failed. Escaping a mention would print
// "&lt;@U…&gt;" instead of naming the person.
export async function userDisplayMrkdwn(env: Env, userId: string): Promise<string> {
  const name = await nameOrMention(env, userId)
  return name.startsWith('<@') ? name : escapeNames(name)
}

// Plain text (button labels): mentions would show literally there, so an
// unknown person reads as "someone" rather than as an id.
export async function userDisplayPlain(env: Env, userId: string): Promise<string> {
  const name = await nameOrMention(env, userId)
  return name.startsWith('<@') ? M.personFallback : name
}

// Timezone from users.info (tz), fallback UTC. Resolved timezones are also
// cached in D1 (`user_tz`) so the Christmas scheduler does not need a
// users.info lookup per recipient on every cron tick.
const TZ_TTL_MS = 24 * 60 * 60 * 1000
const TZ_DDL =
  'CREATE TABLE IF NOT EXISTS user_tz (user_id TEXT PRIMARY KEY, tz TEXT NOT NULL, at TEXT NOT NULL)'

export async function cachedUserTz(env: Env, userId: string): Promise<string | null> {
  try {
    const row = await env.DB.prepare('SELECT tz FROM user_tz WHERE user_id = ?1')
      .bind(userId)
      .first<{ tz: string }>()
    return row?.tz ?? null
  } catch {
    return null
  }
}

async function ensureTzTable(env: Env): Promise<void> {
  try {
    await env.DB.prepare(TZ_DDL).run()
  } catch {
    // Read-only DB or a transient failure: the caller falls back to users.info.
  }
}

async function readTzRow(
  env: Env,
  userId: string
): Promise<{ tz: string; at: string } | null> {
  try {
    return await env.DB.prepare('SELECT tz, at FROM user_tz WHERE user_id = ?1')
      .bind(userId)
      .first<{ tz: string; at: string }>()
  } catch {
    await ensureTzTable(env)
    return null
  }
}

async function writeTzRow(env: Env, userId: string, tz: string): Promise<void> {
  const write = () =>
    env.DB.prepare(
      `INSERT INTO user_tz (user_id, tz, at) VALUES (?1, ?2, ?3)
       ON CONFLICT(user_id) DO UPDATE SET tz = excluded.tz, at = excluded.at`
    )
      .bind(userId, tz, new Date().toISOString())
      .run()
  try {
    await write()
  } catch {
    await ensureTzTable(env)
    await write().catch(() => {})
  }
}

export async function userTz(env: Env, userId: string): Promise<string> {
  return (await userTzOrNull(env, userId)) ?? 'UTC'
}

// The same, but a lookup that failed says so (null) instead of passing for
// UTC. The delivery schedule needs the difference: a rate-limited users.info
// read as UTC would hand someone in New York their notes five hours early.
// A stale cached value is better than nothing when Slack is unreachable.
export async function userTzOrNull(env: Env, userId: string): Promise<string | null> {
  const cached = await readTzRow(env, userId)
  if (cached && Date.now() - Date.parse(cached.at) < TZ_TTL_MS) return cached.tz
  try {
    const user = await slackUser(env, userId)
    const tz = user?.tz || 'UTC'
    await writeTzRow(env, userId, tz)
    return tz
  } catch {
    return cached?.tz ?? null
  }
}

async function workspaceUsers(env: Env): Promise<SlackUser[]> {
  if (listCache && Date.now() - listCache.at < LIST_TTL_MS) return listCache.users
  const users: SlackUser[] = []
  let cursor = ''
  do {
    const data = await apiGet(env, 'users.list', { limit: 200, cursor: cursor || undefined })
    users.push(...((data.members as SlackUser[] | undefined) ?? []))
    cursor = data.response_metadata?.next_cursor || ''
  } while (cursor && users.length < 5000)
  listCache = { at: Date.now(), users }
  return users
}

function sendable(user: SlackUser): boolean {
  return !user.deleted && !user.is_bot && !user.is_app_user
}

// Resolve a modal recipient field: an <@U...> mention, a bare user id, or a
// display / real / user name (exact first, then a unique substring match).
// One page of users, cached: fast enough to prefill a modal before Slack's
// 3-second slash-command deadline. Misses simply mean no prefill.
export async function resolveRecipientFast(env: Env, raw: string): Promise<string | null> {
  const input = raw.trim().replace(/^@/, '')
  if (!input) return null
  const mention = raw.trim().match(/^<@([UW][A-Z0-9]+)(?:\|[^>]*?)?>$/)
  if (mention) return acceptId(env, mention[1] as string)
  if (/^[UW][A-Z0-9]{8,}$/.test(input)) return acceptId(env, input)
  // First the directory the cron fills: instant and complete once warmed.
  try {
    const fromIndex = await lookupDirectory(env.DB, input)
    if (fromIndex) return fromIndex
  } catch {
    // directory may not exist yet on a fresh database: fall through
  }
  try {
    const data = await apiGet(env, 'users.list', { limit: 1000 })
    const users = (data.members as SlackUser[] | undefined) ?? []
    listCache = { at: Date.now(), users }
    return matchName(users, input)
  } catch {
    return null
  }
}

async function lookupDirectory(db: D1Database, needleRaw: string): Promise<string | null> {
  const needle = needleRaw.trim().toLowerCase()
  if (!needle) return null
  const exact = await db
    .prepare(
      `SELECT user_id FROM user_names
       WHERE bot = 0 AND deleted = 0 AND (name = ?1 OR display = ?1 OR real = ?1)
       LIMIT 1`
    )
    .bind(needle)
    .first<{ user_id: string }>()
  if (exact) return exact.user_id
  const like = `%${needle}%`
  const loose = await db
    .prepare(
      `SELECT user_id FROM user_names
       WHERE bot = 0 AND deleted = 0 AND (display LIKE ?1 OR real LIKE ?1 OR name LIKE ?1)
       LIMIT 2`
    )
    .bind(like)
    .all<{ user_id: string }>()
  const rows = loose.results ?? []
  return rows.length === 1 ? (rows[0] as { user_id: string }).user_id : null
}

function matchName(users: SlackUser[], needleRaw: string): string | null {
  const needle = needleRaw.toLowerCase()
  const candidates = users.filter(sendable)
  const exact = candidates.find((u) =>
    [displayName(u, u.id), u.name, u.real_name].some((n) => n && n.trim().toLowerCase() === needle)
  )
  if (exact) return exact.id
  const loose = candidates.filter((u) => displayName(u, u.id).toLowerCase().includes(needle))
  return loose.length === 1 ? (loose[0] as SlackUser).id : null
}

export async function resolveRecipient(env: Env, raw: string): Promise<string | null> {
  const input = raw.trim()
  if (!input) return null

  const mention = input.match(/^<@([UW][A-Z0-9]+)(?:\|[^>]*?)?>$/)
  if (mention) {
    return acceptId(env, mention[1] as string)
  }

  if (/^[UW][A-Z0-9]{8,}$/.test(input)) {
    return acceptId(env, input)
  }

  const users = await workspaceUsers(env)
  const needle = input.replace(/^@/, '').toLowerCase()
  const candidates = users.filter(sendable)
  const exact = candidates.filter((u) =>
    [displayName(u, u.id), u.name, u.real_name].some(
      (n) => n && n.trim().toLowerCase() === needle
    )
  )
  if (exact.length > 0) return (exact[0] as SlackUser).id
  const loose = candidates.filter((u) => displayName(u, u.id).toLowerCase().includes(needle))
  return loose.length === 1 ? (loose[0] as SlackUser).id : null
}

// An id that arrived from Slack itself (a mention or the user picker) is
// authoritative: the only way to type one is to have Slack produce it. The
// users.info lookup is therefore a best-effort guard against bots and deleted
// accounts, never a gate, so a failed lookup cannot reject a real person.
async function acceptId(env: Env, id: string): Promise<string | null> {
  try {
    const user = await slackUser(env, id)
    if (!user) {
      await logDebug(env.DB, 'recipient lookup', `${id} no_user`)
      return id
    }
    if (!sendable(user)) {
      await logDebug(env.DB, 'recipient lookup', `${id} not_sendable bot=${!!user.is_bot} app=${!!user.is_app_user} deleted=${!!user.deleted}`)
      return null
    }
    return user.id
  } catch (err) {
    // Lookup failed (rate limit, transient, scope): the picker still vouches
    // for this person, so accept them rather than claiming they do not exist.
    await logDebug(env.DB, 'recipient lookup', `${id} lookup_failed ${String(err)}`)
    return id
  }
}
