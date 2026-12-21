// Public website + admin dashboard served by the Orchard Node server.
// The bot's existing Slack/Worker routes are untouched: orchard/server.ts
// asks this module first, and anything it doesn't handle falls through to the
// original fetch handler.
//
// Public part: / (stats + Orchard runtime), /api/public/stats, /login.
// Admin part: Slack DM one-time code login (cookie session), /admin dashboard,
// admin APIs for moderation, bulk groups, people, settings and backups.

import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { Env } from '../src/config'
import { nowIso } from '../src/config'
import { allSettings, clearSettingsCache, setSettings } from '../src/settings'
import { ensurePerson, getPerson, setIsAdmin } from '../src/people'
import { clearReviewerCache, isAdmin, isOwner } from '../src/roles'
import { openDm, postMessage } from '../src/slack'
import { runApprove, runReject, runRetract } from '../src/flow-review'
import { runBan, runUnban } from '../src/admin'
import { runOptOut, runOptIn } from '../src/flow-optout'
import {
  bulkGroupStatusLabel,
  getBulkGroup,
  listRecentBulkGroups,
  runAiToManual,
  runBulkAiToManual,
  runBulkApprove,
  runBulkRejectDirect,
} from '../src/bulk'
import { runCron } from '../src/cron'
import { setDemoMode } from '../src/demo'
import { writeAudit, recentAudit } from '../src/audit'
import { republishHome } from '../src/home'
import type { OrchardRuntime } from './env'

const SESSION_COOKIE = 'xmas_admin'
const SESSION_DAYS = 7
const CODE_MINUTES = 10
const MAX_CODE_ATTEMPTS = 5
const STARTED_AT = Date.now()
let requestCount = 0
let cpuBase: { usage: number; at: number } | null = null

const SECURITY_HEADERS: Record<string, string> = {
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'same-origin',
  'x-frame-options': 'DENY',
  'content-security-policy':
    "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; font-src 'self'; frame-ancestors 'none'",
}

function json(data: unknown, status = 200, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      ...SECURITY_HEADERS,
      ...extra,
    },
  })
}

function html(body: string, status = 200, extra: Record<string, string> = {}): Response {
  return new Response(body, {
    status,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      ...SECURITY_HEADERS,
      ...extra,
    },
  })
}

function redirect(location: string, extra: Record<string, string> = {}): Response {
  return new Response(null, {
    status: 302,
    headers: { location, 'cache-control': 'no-store', ...SECURITY_HEADERS, ...extra },
  })
}

function sha256(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex')
}

function codeHash(env: Env, userId: string, code: string): string {
  const key = env.SLACK_SIGNING_SECRET || 'xmas-notes-site'
  return crypto.createHmac('sha256', key).update(`${userId}:${code}`).digest('hex')
}

function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a)
  const bb = Buffer.from(b)
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb)
}

function parseCookies(header: string | null): Record<string, string> {
  const out: Record<string, string> = {}
  for (const part of (header ?? '').split(';')) {
    const idx = part.indexOf('=')
    if (idx < 0) continue
    const key = part.slice(0, idx).trim()
    const value = part.slice(idx + 1).trim()
    if (key) out[key] = decodeURIComponent(value)
  }
  return out
}

function isHttps(request: Request, url: URL): boolean {
  const proto = request.headers.get('x-forwarded-proto')?.split(',')[0]?.trim()
  if (proto) return proto === 'https'
  if (url.protocol === 'https:') return true
  const host = url.hostname
  return host !== 'localhost' && host !== '127.0.0.1' && host !== '::1'
}

function sessionCookie(token: string, maxAgeSeconds: number, secure: boolean): string {
  return `${SESSION_COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSeconds}${secure ? '; Secure' : ''}`
}

function readJsonBody<T = Record<string, unknown>>(request: Request): Promise<T | null> {
  return request
    .text()
    .then((raw) => {
      if (!raw || raw.length > 200_000) return null
      const parsed = JSON.parse(raw)
      return parsed && typeof parsed === 'object' ? (parsed as T) : null
    })
    .catch(() => null)
}

interface SessionInfo {
  userId: string
  tokenHash: string
  isOwner: boolean
}

async function currentSession(env: Env, request: Request): Promise<SessionInfo | null> {
  const cookies = parseCookies(request.headers.get('cookie'))
  const token = cookies[SESSION_COOKIE]
  if (!token) return null
  const tokenHash = sha256(token)
  try {
    const row = await env.DB
      .prepare('SELECT user_id, expires_at FROM site_sessions WHERE token_hash = ?1')
      .bind(tokenHash)
      .first<{ user_id: string; expires_at: string }>()
    if (!row || row.expires_at <= nowIso()) return null
    const person = await getPerson(env.DB, row.user_id)
    if (!person || !isAdmin(env, person)) return null
    return { userId: row.user_id, tokenHash, isOwner: isOwner(env, row.user_id) }
  } catch {
    return null
  }
}

async function resolveAdminId(env: Env, raw: string): Promise<string | null> {
  let value = raw.trim()
  if (!value) return null
  if (/^@/.test(value)) value = value.slice(1).trim()
  let userId = ''
  if (/^[UW][A-Z0-9]{8,}$/.test(value)) {
    userId = value
  } else {
    try {
      const row = await env.DB
        .prepare(
          `SELECT user_id FROM user_names
           WHERE lower(name) = lower(?1) OR lower(display) = lower(?1) OR lower(real) = lower(?1)
           LIMIT 1`
        )
        .bind(value)
        .first<{ user_id: string }>()
      if (row?.user_id) userId = row.user_id
    } catch {
      return null
    }
  }
  if (!userId) return null
  const person = await getPerson(env.DB, userId)
  if (!person || !isAdmin(env, person)) return null
  return userId
}

async function startLogin(env: Env, raw: string): Promise<Response> {
  const userId = await resolveAdminId(env, raw)
  if (!userId) return json({ ok: true })
  try {
    const since = new Date(Date.now() - 10 * 60_000).toISOString()
    const recent = await env.DB
      .prepare('SELECT COUNT(*) AS n FROM site_login_codes WHERE user_id = ?1 AND created_at >= ?2')
      .bind(userId, since)
      .first<{ n: number }>()
    if ((recent?.n ?? 0) >= 3) return json({ ok: true })
    const code = String(crypto.randomInt(100000, 1000000))
    const expiresAt = new Date(Date.now() + CODE_MINUTES * 60_000).toISOString()
    await env.DB.prepare('DELETE FROM site_login_codes WHERE expires_at <= ?1').bind(nowIso()).run()
    await env.DB
      .prepare('INSERT INTO site_login_codes (user_id, code_hash, expires_at, attempts, created_at) VALUES (?1, ?2, ?3, 0, ?4)')
      .bind(userId, codeHash(env, userId, code), expiresAt, nowIso())
      .run()
    const dm = await openDm(env, userId)
    await postMessage(env, {
      channel: dm,
      text: `Your christmas notes admin sign-in code is *${code}*. It expires in ${CODE_MINUTES} minutes. If this wasn't you, ignore this message.`,
    })
  } catch (err) {
    console.error('site login start failed', String(err))
  }
  return json({ ok: true })
}

async function verifyLogin(env: Env, request: Request, url: URL, raw: string, code: string): Promise<Response> {
  const userId = await resolveAdminId(env, raw)
  if (!userId) return json({ ok: false, error: 'That code is wrong or expired.' }, 400)
  try {
    const row = await env.DB
      .prepare('SELECT id, code_hash, expires_at, attempts FROM site_login_codes WHERE user_id = ?1 ORDER BY id DESC LIMIT 1')
      .bind(userId)
      .first<{ id: number; code_hash: string; expires_at: string; attempts: number }>()
    if (!row || row.expires_at <= nowIso()) {
      return json({ ok: false, error: 'That code is wrong or expired.' }, 400)
    }
    // Spend an attempt before looking at the guess, in one conditional
    // update: requests fired in parallel cannot all read "attempts = 0" and
    // each get a free guess past the limit.
    const spent = await env.DB
      .prepare('UPDATE site_login_codes SET attempts = attempts + 1 WHERE id = ?1 AND attempts < ?2')
      .bind(row.id, MAX_CODE_ATTEMPTS)
      .run()
    if ((spent.meta?.changes ?? 0) === 0) {
      return json({ ok: false, error: 'That code is wrong or expired.' }, 400)
    }
    const wanted = codeHash(env, userId, code.trim())
    if (!safeEqual(row.code_hash, wanted)) {
      return json({ ok: false, error: 'That code is wrong or expired.' }, 400)
    }
    await env.DB.prepare('DELETE FROM site_login_codes WHERE user_id = ?1').bind(userId).run()
    await env.DB.prepare('DELETE FROM site_sessions WHERE expires_at <= ?1').bind(nowIso()).run()
    const token = crypto.randomBytes(32).toString('hex')
    const expiresAt = new Date(Date.now() + SESSION_DAYS * 86400_000).toISOString()
    await env.DB
      .prepare('INSERT INTO site_sessions (token_hash, user_id, created_at, expires_at) VALUES (?1, ?2, ?3, ?4)')
      .bind(sha256(token), userId, nowIso(), expiresAt)
      .run()
    return json(
      { ok: true },
      200,
      { 'set-cookie': sessionCookie(token, SESSION_DAYS * 86400, isHttps(request, url)) }
    )
  } catch (err) {
    console.error('site login verify failed', String(err))
    return json({ ok: false, error: 'Sign-in is unavailable right now.' }, 500)
  }
}

// --- public stats + Orchard runtime stats ---

// The home page polls this without signing in. The numbers move a few times
// an hour, so one set of queries serves everyone for half a minute.
const PUBLIC_STATS_TTL_MS = 30_000
let publicStatsCache: { at: number; value: Record<string, unknown> } | null = null

export async function publicStats(env: Env): Promise<Record<string, unknown>> {
  if (publicStatsCache && Date.now() - publicStatsCache.at < PUBLIC_STATS_TTL_MS) {
    return publicStatsCache.value
  }
  const value = await computePublicStats(env)
  publicStatsCache = { at: Date.now(), value }
  return value
}

async function computePublicStats(env: Env): Promise<Record<string, unknown>> {
  const db = env.DB
  const countsRows = await db
    .prepare('SELECT status, COUNT(*) AS n FROM notes WHERE demo = 0 GROUP BY status')
    .all<{ status: string; n: number }>()
  const by: Record<string, number> = {}
  let total = 0
  for (const row of countsRows.results ?? []) {
    by[row.status] = row.n
    total += row.n
  }
  const senders = await db
    .prepare('SELECT COUNT(DISTINCT sender_id) AS n FROM notes WHERE demo = 0')
    .first<{ n: number }>()
  const recipients = await db
    .prepare('SELECT COUNT(DISTINCT recipient_id) AS n FROM notes WHERE demo = 0')
    .first<{ n: number }>()
  const sinceDay = new Date(Date.now() - 13 * 86400_000).toISOString().slice(0, 10)
  const dailyRows = await db
    .prepare(
      "SELECT substr(created_at, 1, 10) AS day, COUNT(*) AS n FROM notes WHERE demo = 0 AND created_at >= ?1 GROUP BY substr(created_at, 1, 10)"
    )
    .bind(`${sinceDay}T00:00:00.000Z`)
    .all<{ day: string; n: number }>()
  const dailyMap = new Map((dailyRows.results ?? []).map((r) => [r.day, r.n]))
  const daily: { day: string; n: number }[] = []
  for (let i = 13; i >= 0; i--) {
    const day = new Date(Date.now() - i * 86400_000).toISOString().slice(0, 10)
    daily.push({ day, n: dailyMap.get(day) ?? 0 })
  }
  const s = await allSettings(db)
  const now = Date.now()
  const openAt = Date.parse(s.submissions_open ?? '')
  const closeAt = Date.parse(s.submissions_close ?? '')
  let phase = 'open'
  if (s.submissions_paused === '1') phase = 'paused'
  else if (!Number.isNaN(openAt) && now < openAt) phase = 'upcoming'
  else if (!Number.isNaN(closeAt) && now >= closeAt) phase = 'closed'
  return {
    counts: by,
    total,
    approved: (by.approved ?? 0) + (by.sent ?? 0),
    delivered: by.sent ?? 0,
    pending: by.pending ?? 0,
    rejected: by.rejected ?? 0,
    senders: senders?.n ?? 0,
    recipients: recipients?.n ?? 0,
    daily,
    schedule: {
      phase,
      submissionsOpen: s.submissions_open ?? '',
      submissionsClose: s.submissions_close ?? '',
      reviewClose: s.review_close ?? '',
      headsUpAt: s.heads_up_at ?? '',
      deliveryDay: '2026-12-25',
    },
    generatedAt: new Date().toISOString(),
  }
}

function readTextFile(file: string): string {
  try {
    return fs.readFileSync(file, 'utf8').trim()
  } catch {
    return ''
  }
}

export async function orchardStats(env: Env): Promise<Record<string, unknown>> {
  let memBytes = 0
  let memMax = 0
  const memCurrent = readTextFile('/sys/fs/cgroup/memory.current')
  const memLimit = readTextFile('/sys/fs/cgroup/memory.max')
  if (memCurrent) memBytes = Number(memCurrent) || 0
  if (memLimit && memLimit !== 'max') memMax = Number(memLimit) || 0
  if (!memBytes) memBytes = process.memoryUsage().rss
  if (!memMax) memMax = 512 * 1024 * 1024
  let cpuPct = 0
  const cpuStat = readTextFile('/sys/fs/cgroup/cpu.stat')
  const usageLine = cpuStat.split('\n').find((l) => l.startsWith('usage_usec '))
  if (usageLine) {
    const usage = Number(usageLine.split(' ')[1]) || 0
    const now = Date.now()
    if (!cpuBase) cpuBase = { usage, at: now }
    const dU = usage - cpuBase.usage
    const dT = (now - cpuBase.at) * 1000
    if (dT > 0) cpuPct = (dU / dT) * 100
    if (now - cpuBase.at > 60_000) cpuBase = { usage, at: now }
  }
  let dbSizeMB = 0
  let dbLatencyMs = 0
  try {
    const t0 = Date.now()
    await env.DB.prepare('SELECT 1').first()
    dbLatencyMs = Date.now() - t0
    const row = await env.DB
      .prepare('SELECT pg_database_size(current_database()) AS bytes')
      .first<{ bytes: number }>()
    if (row?.bytes) dbSizeMB = Math.round((row.bytes / 1048576) * 10) / 10
  } catch {
    // runtime stats are best effort
  }
  return {
    status: 'Running',
    deployment: 'xmas-notes',
    buildTag: env.BUILD_TAG || 'dev',
    pod: os.hostname(),
    node: process.version,
    uptimeSeconds: Math.floor((Date.now() - STARTED_AT) / 1000),
    memoryMB: Math.round(memBytes / 1048576),
    memoryLimitMB: Math.round(memMax / 1048576),
    memoryPct: Math.round((memBytes / memMax) * 100),
    cpuPct: Math.round(cpuPct * 10) / 10,
    cpuRequestMilli: 100,
    dbSizeMB,
    dbLatencyMs,
    requestsSinceStart: requestCount,
  }
}

function nameOf(row: Record<string, unknown>, prefix: string, idKey: string): string {
  for (const key of ['display', 'real', 'name']) {
    const value = row[`${prefix}_${key}`]
    if (typeof value === 'string' && value.trim()) return value.trim()
  }
  return String(row[idKey] ?? '')
}

async function adminData(env: Env, session: SessionInfo): Promise<Record<string, unknown>> {
  // Same rule as the review channel: nobody reads their own surprise. Notes
  // addressed to the admin who is looking are left out of the list.
  const [stats, orchard, settings, notes, people, groups, audit, debug, me] = await Promise.all([
    computePublicStats(env),
    orchardStats(env),
    allSettings(env.DB),
    env.DB
      .prepare(
        `SELECT n.*,
           s.name AS sender_name, s.display AS sender_display, s.real AS sender_real,
           r.name AS recipient_name, r.display AS recipient_display, r.real AS recipient_real
         FROM notes n
         LEFT JOIN user_names s ON s.user_id = n.sender_id
         LEFT JOIN user_names r ON r.user_id = n.recipient_id
         WHERE n.recipient_id <> ?1
         ORDER BY n.id DESC LIMIT 500`
      )
      .bind(session.userId)
      .all<Record<string, unknown>>(),
    env.DB
      .prepare(
        `SELECT p.*, u.name AS slack_name, u.display AS slack_display, u.real AS slack_real
         FROM people p LEFT JOIN user_names u ON u.user_id = p.user_id
         ORDER BY p.first_seen DESC LIMIT 500`
      )
      .all<Record<string, unknown>>(),
    listRecentBulkGroups(env.DB, 60),
    recentAudit(env.DB, 80),
    env.DB.prepare('SELECT * FROM debug_log ORDER BY id DESC LIMIT 80').all<Record<string, unknown>>(),
    env.DB
      .prepare('SELECT name, display, real FROM user_names WHERE user_id = ?1')
      .bind(session.userId)
      .first<Record<string, unknown>>(),
  ])
  const noteRows = (notes.results ?? []).map((n) => ({
    ...n,
    sender_label: nameOf(n, 'sender', 'sender_id'),
    recipient_label: nameOf(n, 'recipient', 'recipient_id'),
  }))
  const peopleRows = (people.results ?? []).map((p) => ({
    ...p,
    label: nameOf(p, 'slack', 'user_id'),
  }))
  return {
    user: {
      userId: session.userId,
      label: me ? nameOf({ ...me, slack_user_id: session.userId }, 'slack', 'slack_user_id') : session.userId,
      isOwner: session.isOwner,
    },
    stats,
    orchard,
    settings,
    notes: noteRows,
    people: peopleRows,
    bulkGroups: groups.map((g) => ({ ...g, statusLabel: bulkGroupStatusLabel(g) })),
    audit: audit ?? [],
    debug: debug.results ?? [],
    generatedAt: nowIso(),
  }
}

// --- admin mutations ---

const BOOL_SETTINGS = [
  'submissions_paused',
  'allow_anonymous',
  'allow_withdraw',
  'allow_edit',
  'queue_nudge',
  'ai_review_enabled',
] as const
const TIME_SETTINGS = ['submissions_open', 'submissions_close', 'review_close', 'heads_up_at'] as const
const CAP_SETTINGS = ['cap_pair', 'cap_sender', 'cap_recipient'] as const
const LIST_SETTINGS = ['sender_allowlist', 'bulk_access'] as const
const NUMBER_SETTINGS = ['ai_auto_approve_max', 'ai_auto_reject_min'] as const

async function updateSettings(env: Env, actorId: string, body: Record<string, unknown>): Promise<Response> {
  const current = await allSettings(env.DB)
  const updates: Record<string, string> = {}
  for (const key of BOOL_SETTINGS) {
    if (key in body) updates[key] = body[key] === true || body[key] === '1' || body[key] === 1 ? '1' : '0'
  }
  for (const key of TIME_SETTINGS) {
    if (!(key in body)) continue
    const raw = String(body[key] ?? '').trim()
    const t = Date.parse(raw)
    if (Number.isNaN(t)) return json({ ok: false, error: `${key} is not a valid date.` }, 400)
    updates[key] = new Date(t).toISOString()
  }
  for (const key of CAP_SETTINGS) {
    if (!(key in body)) continue
    const n = Number.parseInt(String(body[key] ?? ''), 10)
    if (!Number.isFinite(n) || n < 1) return json({ ok: false, error: `${key} must be a positive number.` }, 400)
    updates[key] = String(n)
  }
  for (const key of LIST_SETTINGS) {
    if (!(key in body)) continue
    const value = body[key]
    const ids = (Array.isArray(value) ? value : String(value ?? '').split(/[\s,]+/))
      .map((v) => String(v).trim())
      .filter(Boolean)
    const bad = ids.find((id) => !/^[UW][A-Z0-9]{8,}$/.test(id))
    if (bad) return json({ ok: false, error: `${key}: ${bad} is not a Slack user ID.` }, 400)
    updates[key] = [...new Set(ids)].join(' ')
  }
  for (const key of NUMBER_SETTINGS) {
    if (!(key in body)) continue
    const n = Number.parseInt(String(body[key] ?? ''), 10)
    if (!Number.isFinite(n) || n < 1 || n > 10) return json({ ok: false, error: `${key} must be 1-10.` }, 400)
    updates[key] = String(n)
  }
  if ('ai_model' in body) {
    const model = String(body.ai_model ?? '').trim()
    if (!model || model.length > 120) return json({ ok: false, error: 'AI model is invalid.' }, 400)
    updates.ai_model = model
  }
  const approve = Number(updates.ai_auto_approve_max ?? current.ai_auto_approve_max ?? 4)
  const reject = Number(updates.ai_auto_reject_min ?? current.ai_auto_reject_min ?? 9)
  if (approve >= reject) {
    return json({ ok: false, error: 'AI auto-approve threshold must be below auto-reject.' }, 400)
  }
  let demoOnChanged: boolean | null = null
  if ('demo_on' in body) {
    const on = body.demo_on === true || body.demo_on === '1' || body.demo_on === 1
    if ((on ? '1' : '0') !== (current.demo_on === '1' ? '1' : '0')) demoOnChanged = on
  }
  const changed = Object.keys(updates).filter((k) => current[k] !== updates[k])
  if (demoOnChanged !== null) {
    await setDemoMode(env, actorId, demoOnChanged)
  }
  if (changed.length > 0) {
    const plain: Record<string, string> = {}
    for (const k of changed) plain[k] = updates[k] as string
    await setSettings(env.DB, plain)
    await writeAudit(env.DB, actorId, 'settings', null, changed.join(', '))
    clearSettingsCache()
  }
  return json({ ok: true, settings: await allSettings(env.DB) })
}

function csvCell(value: unknown): string {
  const text = value === null || value === undefined ? '' : String(value)
  if (/[",\r\n]/.test(text)) return `"${text.replace(/"/g, '""')}"`
  return text
}

async function csvExport(env: Env, table: string): Promise<Response> {
  if (!['notes', 'people', 'bulk_groups'].includes(table)) return json({ ok: false, error: 'Unknown table' }, 400)
  const res = await env.DB.prepare(`SELECT * FROM ${table}`).all<Record<string, unknown>>()
  const rows = res.results ?? []
  const cols =
    table === 'notes'
      ? ['id','status','created_at','sender_id','recipient_id','anonymous','body','reject_reason','reviewed_by','reviewed_at','sent_at','ai_score','ai_note','ai_decision','bulk','bulk_group']
      : table === 'people'
        ? ['user_id','first_seen','opted_out','opted_out_at','banned','banned_reason','is_admin','home_tab','demo']
        : ['id','sender_id','status','anonymous','created_at','approved_by','reject_reason','body']
  const lines = [cols.join(',')]
  for (const row of rows) lines.push(cols.map((c) => csvCell(row[c])).join(','))
  return new Response(lines.join('\n') + '\n', {
    headers: {
      'content-type': 'text/csv; charset=utf-8',
      'content-disposition': `attachment; filename="xmas-notes-${table}-${new Date().toISOString().slice(0, 10)}.csv"`,
      'cache-control': 'no-store',
      ...SECURITY_HEADERS,
    },
  })
}

const BACKUP_TABLES = [
  'people',
  'notes',
  'announcements',
  'heads_up',
  'settings',
  'audit',
  'debug_log',
  'events_seen',
  'review_dms',
  'user_names',
  'bulk_batches',
  'bulk_groups',
  'note_images',
  'image_chunks',
  'admin_dms',
  'admin_dm_queue',
  'admin_dm_batches',
  'user_tz',
]

async function backupResponse(env: Env): Promise<Response> {
  const encoder = new TextEncoder()
  const pageSize = 5000
  let tableIndex = 0
  let offset = 0
  let headerSent = false
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        if (!headerSent) {
          headerSent = true
          controller.enqueue(
            encoder.encode(
              JSON.stringify({ app: 'xmas-notes', exported_at: nowIso(), tables: BACKUP_TABLES }) + '\n'
            )
          )
          return
        }
        while (tableIndex < BACKUP_TABLES.length) {
          const table = BACKUP_TABLES[tableIndex] as string
          const res = await env.DB
            // Paging needs a fixed order or Postgres may skip or repeat rows
            // between pages. The first two columns cover every table's key.
            .prepare(`SELECT * FROM ${table} ORDER BY 1, 2 LIMIT ?1 OFFSET ?2`)
            .bind(pageSize, offset)
            .all<Record<string, unknown>>()
          const rows = res.results ?? []
          if (rows.length === 0) {
            tableIndex++
            offset = 0
            continue
          }
          offset += rows.length
          let chunk = ''
          for (const row of rows) chunk += JSON.stringify({ table, row }) + '\n'
          controller.enqueue(encoder.encode(chunk))
          return
        }
        controller.close()
      } catch (err) {
        controller.error(err)
      }
    },
  })
  return new Response(stream, {
    headers: {
      'content-type': 'application/x-ndjson; charset=utf-8',
      'content-disposition': `attachment; filename="xmas-notes-backup-${new Date().toISOString().slice(0, 10)}.jsonl"`,
      'cache-control': 'no-store',
      ...SECURITY_HEADERS,
    },
  })
}

async function handleAdminApi(
  request: Request,
  url: URL,
  env: Env,
  session: SessionInfo
): Promise<Response> {
  const pathname = url.pathname
  const method = request.method
  if (method === 'GET' && pathname === '/admin/api/data') {
    return json(await adminData(env, session))
  }
  if (method === 'GET' && pathname === '/admin/api/backup') {
    return backupResponse(env)
  }
  if (method === 'GET' && pathname === '/admin/api/export.csv') {
    return csvExport(env, url.searchParams.get('table') ?? 'notes')
  }
  if (method === 'POST' && pathname === '/admin/api/cron') {
    try {
      await runCron(env)
      await writeAudit(env.DB, session.userId, 'cron.run')
      return json({ ok: true })
    } catch (err) {
      return json({ ok: false, error: String(err).slice(0, 200) }, 500)
    }
  }
  if (method === 'POST' && pathname === '/admin/api/settings') {
    const body = await readJsonBody(request)
    if (!body) return json({ ok: false, error: 'Bad request' }, 400)
    return updateSettings(env, session.userId, body)
  }
  let m = pathname.match(/^\/admin\/api\/notes\/(\d+)\/(approve|reject|retract|return_to_manual)$/)
  if (method === 'POST' && m) {
    const id = Number(m[1])
    const action = m[2]
    const body = (await readJsonBody(request)) ?? {}
    try {
      const note = await env.DB
        .prepare('SELECT id, bulk_group, status, recipient_id FROM notes WHERE id = ?1')
        .bind(id)
        .first<{ id: number; bulk_group: number | null; status: string; recipient_id: string }>()
      if (!note) return json({ ok: false, error: 'Note not found.' }, 404)
      if (note.recipient_id === session.userId) {
        return json({ ok: false, error: "You can't review a note that is addressed to you." }, 400)
      }
      if (note.bulk_group) {
        return json({ ok: false, error: 'This note is part of a bulk group. Review it from Bulk notes.' }, 400)
      }
      if (action === 'approve') {
        await runApprove(env, session.userId, id)
      } else if (action === 'reject') {
        const reason = String(body.reason ?? '').trim()
        if (!reason) return json({ ok: false, error: 'A reason is required.' }, 400)
        const detail = String(body.detail ?? '').trim()
        const mapped =
          reason === 'unkind' || reason === 'spam' || reason === 'other' ? reason : 'other'
        await runReject(env, session.userId, id, mapped, mapped === 'other' ? detail || reason : detail)
      } else if (action === 'retract') {
        const reason = String(body.reason ?? '').trim()
        if (!reason) return json({ ok: false, error: 'A reason is required.' }, 400)
        await runRetract(env, session.userId, id, reason)
      } else if (action === 'return_to_manual') {
        await runAiToManual(env, session.userId, id)
      }
      return json({ ok: true })
    } catch (err) {
      console.error('admin note action failed', String(err))
      return json({ ok: false, error: 'That action failed.' }, 500)
    }
  }
  m = pathname.match(/^\/admin\/api\/bulk\/(\d+)\/(approve|reject|return_to_manual)$/)
  if (method === 'POST' && m) {
    const id = Number(m[1])
    const action = m[2]
    const body = (await readJsonBody(request)) ?? {}
    try {
      const group = await getBulkGroup(env.DB, id)
      if (!group) return json({ ok: false, error: 'Bulk note not found.' }, 404)
      if (group.sender_id === session.userId) {
        return json({ ok: false, error: "You can't review a bulk note you sent." }, 400)
      }
      if (action === 'approve') {
        await runBulkApprove(env, session.userId, id)
      } else if (action === 'reject') {
        const reason = String(body.reason ?? '').trim()
        if (!reason) return json({ ok: false, error: 'A reason is required.' }, 400)
        const detail = String(body.detail ?? '').trim()
        const mapped =
          reason === 'unkind' || reason === 'spam' || reason === 'other' ? reason : 'other'
        await runBulkRejectDirect(env, session.userId, id, mapped, mapped === 'other' ? detail || reason : detail)
      } else if (action === 'return_to_manual') {
        await runBulkAiToManual(env, session.userId, id)
      }
      return json({ ok: true })
    } catch (err) {
      console.error('admin bulk action failed', String(err))
      return json({ ok: false, error: 'That action failed.' }, 500)
    }
  }
  m = pathname.match(/^\/admin\/api\/people\/([A-Za-z0-9]+)\/(ban|unban|make_admin|remove_admin|opt_out|opt_in)$/)
  if (method === 'POST' && m) {
    const target = m[1] as string
    const action = m[2] as string
    const body = (await readJsonBody(request)) ?? {}
    try {
      if (target === env.OWNER_ID) {
        if (action === 'remove_admin' || action === 'ban' || action === 'opt_out') {
          return json({ ok: false, error: "The owner can't be changed here." }, 400)
        }
      }
      await ensurePerson(env.DB, target)
      if (action === 'ban') {
        const reason = String(body.reason ?? '').trim()
        if (!reason) return json({ ok: false, error: 'A ban reason is required.' }, 400)
        await runBan(env, session.userId, target, reason)
      } else if (action === 'unban') {
        await runUnban(env, session.userId, target)
      } else if (action === 'make_admin') {
        await setIsAdmin(env.DB, target, true)
        await writeAudit(env.DB, session.userId, 'admin.add', target)
        clearReviewerCache()
        await republishHome(env, target).catch(() => {})
      } else if (action === 'remove_admin') {
        await setIsAdmin(env.DB, target, false)
        await writeAudit(env.DB, session.userId, 'admin.remove', target)
        clearReviewerCache()
        await republishHome(env, target).catch(() => {})
      } else if (action === 'opt_out') {
        await runOptOut(env, target)
      } else if (action === 'opt_in') {
        await runOptIn(env, target)
      }
      return json({ ok: true })
    } catch (err) {
      console.error('admin people action failed', String(err))
      return json({ ok: false, error: String(err).slice(0, 160) }, 500)
    }
  }
  return json({ ok: false, error: 'Not found' }, 404)
}

// --- pages ---

function sitePath(...parts: string[]): string {
  return path.join(process.cwd(), 'site', ...parts)
}

function serveStatic(pathname: string): Response | null {
  const rel = pathname.replace(/^\/site\//, '')
  if (!rel || rel.includes('..') || !/^[\w./-]+$/.test(rel)) return null
  const full = path.resolve(sitePath(rel))
  const root = path.resolve(sitePath())
  if (!full.startsWith(root + path.sep)) return null
  try {
    const data = fs.readFileSync(full)
    const ext = path.extname(full).toLowerCase()
    const type =
      ext === '.css'
        ? 'text/css; charset=utf-8'
        : ext === '.js'
          ? 'text/javascript; charset=utf-8'
          : ext === '.png'
            ? 'image/png'
            : ext === '.gif'
              ? 'image/gif'
              : ext === '.jpg' || ext === '.jpeg'
                ? 'image/jpeg'
                : ext === '.webp'
                  ? 'image/webp'
                  : ext === '.woff2'
                    ? 'font/woff2'
                    : 'application/octet-stream'
    return new Response(data, {
      headers: {
        'content-type': type,
        'cache-control': 'public, max-age=86400',
        ...SECURITY_HEADERS,
      },
    })
  } catch {
    return null
  }
}

function renderHomePage(loggedIn: boolean): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Christmas Notes</title>
<meta name="description" content="Write a Christmas note for anyone in Hack Club. A human checks it, and it arrives at local midnight on Christmas Day.">
<link rel="icon" type="image/png" href="/site/emoji/xmas-notes.png">
<link rel="stylesheet" href="/site/styles.css">
</head>
<body class="site">
<header class="topbar">
  <a class="brand" href="/"><img src="/site/emoji/xmas-notes.png" alt="" class="brand-emoji"><span>Christmas Notes</span></a>
  <nav class="topnav" aria-label="Main">
    <a href="#how">How it works</a>
    <a href="#stats">Stats</a>
    <a href="#orchard">Orchard</a>
  </nav>
  <div class="topbar-actions">
    <button class="icon-btn" id="theme-toggle" type="button" aria-label="Toggle theme"><span id="theme-icon">◐</span></button>
    ${loggedIn ? `<a class="btn btn-secondary btn-sm" href="/admin">Open dashboard</a>` : `<a class="btn btn-secondary btn-sm" href="/login">Admin login</a>`}
  </div>
</header>

<main class="page">
  <section class="hero">
    <div class="hero-copy">
      <div class="kicker"><img src="/site/emoji/christmas_tree.png" alt="" class="inline-emoji"> 25 December · local midnight</div>
      <h1>Send a little<br><em>Christmas cheer.</em></h1>
      <p class="lede">Write a Christmas note for anyone in the Hack Club Slack. Someone checks it, and it lands in their DMs at midnight on Christmas Day, wherever they are.</p>
      <div class="hero-actions">
        <a class="btn btn-primary" href="https://hackclub.slack.com/app_redirect?app=A0CQV6110KD">Write a note in Slack <span aria-hidden="true">→</span></a>
        <a class="btn btn-secondary" href="#stats">See the stats</a>
      </div>
      <div class="status-row" id="phase-row">
        <span class="dot dot-live"></span><span id="phase-text">Loading status…</span>
      </div>
    </div>
    <div class="hero-art" aria-hidden="true">
      <div class="glow"></div>
      <div class="note-card card-a">
        <div class="note-stamp"><img src="/site/emoji/santa.png" alt=""></div>
        <div class="note-to">To: you</div>
        <p>merry christmas! hope your day is full of good snacks and better people.</p>
        <div class="note-sign">— someone who likes you</div>
      </div>
      <div class="note-card card-b">
        <img src="/site/emoji/gift.png" alt="" class="float-emoji e1">
        <img src="/site/emoji/sparkles.png" alt="" class="float-emoji e2">
        <img src="/site/emoji/snowflake.png" alt="" class="float-emoji e3">
        <img src="/site/emoji/bell.png" alt="" class="float-emoji e4">
      </div>
    </div>
  </section>

  <section id="stats" class="section">
    <div class="section-head">
      <div>
        <div class="eyebrow">Right now</div>
        <h2>The numbers so far</h2>
      </div>
      <span class="muted small" id="stats-updated">Live from Orchard</span>
    </div>
    <div class="metrics-grid">
      <div class="card metric-card">
        <div class="metric-label"><img src="/site/emoji/mailbox_with_mail.png" alt="" class="inline-emoji"> Notes written</div>
        <div class="metric-value" id="m-total">—</div>
        <div class="metric-sub" id="m-total-sub">real notes, not demo</div>
      </div>
      <div class="card metric-card">
        <div class="metric-label"><img src="/site/emoji/white_check_mark.png" alt="" class="inline-emoji"> Approved</div>
        <div class="metric-value" id="m-approved">—</div>
        <div class="metric-sub">checked and ready</div>
      </div>
      <div class="card metric-card">
        <div class="metric-label"><img src="/site/emoji/tada.png" alt="" class="inline-emoji"> Delivered</div>
        <div class="metric-value" id="m-delivered">—</div>
        <div class="metric-sub">arrived on Christmas Day</div>
      </div>
      <div class="card metric-card">
        <div class="metric-label"><img src="/site/emoji/heart.png" alt="" class="inline-emoji"> People</div>
        <div class="metric-value" id="m-recipients">—</div>
        <div class="metric-sub" id="m-people-sub">getting notes</div>
      </div>
    </div>
    <div class="two-col">
      <div class="card chart-card">
        <div class="card-head">
          <div>
            <div class="eyebrow">Last 14 days</div>
            <h3>Notes written per day</h3>
          </div>
        </div>
        <div class="bar-chart" id="daily-chart" aria-label="Notes written per day"></div>
      </div>
      <div class="card timeline-card">
        <div class="card-head">
          <div>
            <div class="eyebrow">Schedule</div>
            <h3>How the season runs</h3>
          </div>
        </div>
        <ul class="timeline" id="timeline">
          <li><span class="tl-label">Submissions open</span><span class="tl-value" id="tl-open">—</span></li>
          <li><span class="tl-label">Submissions close</span><span class="tl-value" id="tl-close">—</span></li>
          <li><span class="tl-label">Review closes</span><span class="tl-value" id="tl-review">—</span></li>
          <li><span class="tl-label">Notes arrive</span><span class="tl-value">25 Dec · local midnight</span></li>
        </ul>
      </div>
    </div>
  </section>

  <section id="how" class="section">
    <div class="section-head">
      <div>
        <div class="eyebrow">The bit that matters</div>
        <h2>How it works</h2>
      </div>
    </div>
    <div class="steps-grid">
      <div class="card step-card">
        <img src="/site/emoji/xmas-notes.png" alt="" class="step-emoji">
        <div class="step-num">01</div>
        <h3>Write it in Slack</h3>
        <p>DM the bot or open its App Home. You can attach pictures, stay anonymous, and withdraw any time before the cutoff.</p>
      </div>
      <div class="card step-card">
        <img src="/site/emoji/robot_face.png" alt="" class="step-emoji">
        <div class="step-num">02</div>
        <h3>Hack Club AI checks it</h3>
        <p>Hack Club AI gives every note a first look. A human reviewer always has the final say and can overrule it.</p>
      </div>
      <div class="card step-card">
        <img src="/site/emoji/gift.png" alt="" class="step-emoji">
        <div class="step-num">03</div>
        <h3>It arrives at midnight</h3>
        <p>On Christmas Day your notes wait for each person's local midnight, then land in their DMs together.</p>
      </div>
    </div>
  </section>

  <section id="orchard" class="section">
    <div class="section-head">
      <div>
        <div class="eyebrow">Powered by Orchard</div>
        <h2>Running on Hack Club Orchard</h2>
      </div>
      <span class="pill pill-green" id="orchard-status">Running</span>
    </div>
    <div class="card orchard-card">
      <div class="orchard-head">
        <div>
          <div class="orchard-title">xmas-notes <span class="muted">· deployment</span></div>
          <div class="orchard-sub" id="orchard-build">build —</div>
        </div>
        <a class="btn btn-ghost btn-sm" href="/status.json" target="_blank" rel="noopener">status.json ↗</a>
      </div>
      <div class="orchard-grid">
        <div class="mini-stat"><span class="mini-label">Container memory</span><span class="mini-value" id="or-mem">—</span><span class="mini-sub" id="or-mem-sub">—</span></div>
        <div class="mini-stat"><span class="mini-label">CPU</span><span class="mini-value" id="or-cpu">—</span><span class="mini-sub">100m request</span></div>
        <div class="mini-stat"><span class="mini-label">Postgres</span><span class="mini-value" id="or-db">—</span><span class="mini-sub" id="or-db-sub">—</span></div>
        <div class="mini-stat"><span class="mini-label">Uptime</span><span class="mini-value" id="or-uptime">—</span><span class="mini-sub" id="or-pod">—</span></div>
      </div>
    </div>
  </section>
</main>

<footer class="footer">
  <div>Made with <img src="/site/emoji/heart.png" alt="" class="inline-emoji"> for the Hack Club Slack.</div>
  <div class="footer-links">
    <a href="/login">Admin login</a>
    <a href="/status.json">Status</a>
    <span>Hosted on Orchard</span>
  </div>
</footer>
<script src="/site/public.js"></script>
</body>
</html>`
}

function renderLoginPage(): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Admin sign in · Christmas Notes</title>
<link rel="icon" type="image/png" href="/site/emoji/xmas-notes.png">
<link rel="stylesheet" href="/site/styles.css">
</head>
<body class="site auth-body">
<header class="topbar">
  <a class="brand" href="/"><img src="/site/emoji/xmas-notes.png" alt="" class="brand-emoji"><span>Christmas Notes</span></a>
  <div class="topbar-actions">
    <button class="icon-btn" id="theme-toggle" type="button" aria-label="Toggle theme"><span id="theme-icon">◐</span></button>
    <a class="btn btn-secondary btn-sm" href="/">Back to stats</a>
  </div>
</header>
<main class="auth-wrap">
  <div class="card auth-card">
    <img src="/site/emoji/bust_in_silhouette.png" alt="" class="auth-emoji">
    <div class="eyebrow">Admins only</div>
    <h1>Admin sign in</h1>
    <p class="muted">Enter your Slack member ID or name. The xmas notes bot will DM you a one-time code, then you'll be signed in on this browser.</p>
    <form id="login-start-form" class="form-stack" autocomplete="off">
      <label class="field">
        <span>Slack member ID or name</span>
        <input class="input" id="login-identity" name="identity" placeholder="U0AEYDUCLKF or Jacob Navaratne" required>
        <small class="hint">In Slack: click your profile → ••• → Copy member ID.</small>
      </label>
      <button class="btn btn-primary btn-block" id="login-start-btn" type="submit">Send code in Slack</button>
    </form>
    <form id="login-verify-form" class="form-stack hidden" autocomplete="off">
      <div class="banner banner-info" id="login-sent">If that's an admin account, a code is in your Slack DMs now.</div>
      <label class="field">
        <span>6-digit code</span>
        <input class="input code-input" id="login-code" name="code" inputmode="numeric" pattern="[0-9]{6}" maxlength="6" placeholder="123456" required>
      </label>
      <button class="btn btn-primary btn-block" id="login-verify-btn" type="submit">Sign in</button>
      <button class="btn btn-ghost btn-block" id="login-back-btn" type="button">Use a different account</button>
    </form>
    <div class="form-error hidden" id="login-error" role="alert"></div>
  </div>
</main>
<script src="/site/public.js"></script>
</body>
</html>`
}

function renderAdminPage(): string {
  const nav: [string, string, string][] = [
    ['overview', 'Overview', '📊'],
    ['notes', 'Notes', '✉️'],
    ['bulk', 'Bulk notes', '📦'],
    ['people', 'People', '👥'],
    ['settings', 'Settings', '⚙️'],
    ['activity', 'Activity', '📜'],
    ['backups', 'Backups', '💾'],
    ['orchard', 'Orchard', '🍊'],
  ]
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Admin · Christmas Notes</title>
<link rel="icon" type="image/png" href="/site/emoji/xmas-notes.png">
<link rel="stylesheet" href="/site/styles.css">
</head>
<body class="admin-body">
<div class="admin-shell">
  <aside class="sidebar">
    <a class="brand" href="/"><img src="/site/emoji/xmas-notes.png" alt="" class="brand-emoji"><span>Christmas Notes</span></a>
    <div class="sidebar-label">Admin</div>
    <nav class="side-nav" id="side-nav">
      ${nav.map(([id, label, icon]) => `<button type="button" class="nav-item" data-section="${id}"><span class="nav-icon">${icon}</span><span>${label}</span></button>`).join('')}
    </nav>
    <div class="sidebar-foot">
      <div class="user-chip" id="user-chip"><span class="avatar-dot">🎅</span><div><div class="user-name" id="user-name">—</div><div class="user-role" id="user-role">Admin</div></div></div>
      <button type="button" class="btn btn-ghost btn-sm btn-block" id="logout-btn">Log out</button>
    </div>
  </aside>
  <main class="admin-main">
    <div class="admin-topbar">
      <div>
        <h1 id="section-title">Overview</h1>
        <p class="muted small" id="section-desc">A quiet snapshot of the whole event.</p>
      </div>
      <div class="topbar-actions">
        <button class="icon-btn" id="theme-toggle" type="button" aria-label="Toggle theme"><span id="theme-icon">◐</span></button>
        <button class="btn btn-secondary btn-sm" id="refresh-btn" type="button">Refresh</button>
      </div>
    </div>
    <div id="toast-root" class="toast-root"></div>
    <div id="content" class="content"><div class="loading-state">Loading dashboard…</div></div>
  </main>
</div>
<div id="modal-root" class="modal-root hidden" role="dialog" aria-modal="true"></div>
<script src="/site/admin.js"></script>
</body>
</html>`
}

export async function handleSiteRequest(
  request: Request,
  runtime: OrchardRuntime
): Promise<Response | null> {
  const env = runtime.env
  const url = new URL(request.url)
  const pathname = url.pathname
  const method = request.method
  requestCount++

  if (method === 'GET' && pathname === '/favicon.ico') {
    return serveStatic('/site/emoji/xmas-notes.png')
  }
  if (method === 'GET' && pathname.startsWith('/site/')) {
    return serveStatic(pathname)
  }
  if (method === 'POST' && pathname === '/api/auth/start') {
    const body = (await readJsonBody(request)) ?? {}
    return startLogin(env, String(body.identity ?? ''))
  }
  if (method === 'POST' && pathname === '/api/auth/verify') {
    const body = (await readJsonBody(request)) ?? {}
    return verifyLogin(
      env,
      request,
      url,
      String(body.identity ?? ''),
      String(body.code ?? '')
    )
  }
  if (method === 'POST' && pathname === '/api/auth/logout') {
    const cookies = parseCookies(request.headers.get('cookie'))
    const token = cookies[SESSION_COOKIE]
    if (token) {
      await env.DB.prepare('DELETE FROM site_sessions WHERE token_hash = ?1').bind(sha256(token)).run().catch(() => {})
    }
    return json({ ok: true }, 200, {
      'set-cookie': sessionCookie('', 0, isHttps(request, url)),
    })
  }
  if (method === 'GET' && pathname === '/api/public/stats') {
    const [stats, orchard] = await Promise.all([publicStats(env), orchardStats(env)])
    return json({ ...stats, orchard })
  }
  if (method === 'GET' && pathname === '/') {
    const session = await currentSession(env, request)
    return html(renderHomePage(Boolean(session)))
  }
  if (method === 'GET' && pathname === '/login') {
    const session = await currentSession(env, request)
    if (session) return redirect('/admin')
    return html(renderLoginPage())
  }
  if (method === 'GET' && pathname === '/admin') {
    const session = await currentSession(env, request)
    if (!session) return redirect('/login?next=/admin')
    return html(renderAdminPage())
  }
  if (pathname.startsWith('/admin/api/')) {
    if (method === 'GET') {
      const session = await currentSession(env, request)
      if (!session) return redirect('/login?next=/admin')
      return handleAdminApi(request, url, env, session)
    }
    if (method === 'POST') {
      const session = await currentSession(env, request)
      if (!session) return json({ ok: false, error: 'Not signed in.' }, 401)
      return handleAdminApi(request, url, env, session)
    }
  }
  return null
}
