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
import { openDm, postMessage, SlackApiError } from '../src/slack'
import { parsePing, sendAdminPing } from '../src/ping'
import { runApprove, runReject, runRetract } from '../src/flow-review'
import { runBan, runUnban, senderTallies } from '../src/admin'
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
import {
  agentResponse,
  countRateEvent,
  rateCount,
  CODES_PER_IP_PER_DAY,
  CODES_PER_USER_PER_DAY,
  FAILED_CODES_PER_IP_PER_DAY,
  CARD_MISSES_PER_IP_PER_HOUR,
  ADMIN_CODE_GUESS_WEIGHT,
  ADMIN_PROBE_EVENT,
  ADMIN_PROBES_PER_IP_PER_HOUR,
  ADMIN_PROBE_CLAIM_WEIGHT,
  ADMIN_CATBOY_AFTER,
  DAY_MS,
  HOUR_MS,
  catboyLine,
  catboyResponse,
} from '../src/rate'
import { impersonationClaim } from '../src/impersonation'
import { republishHome, republishListChangeHomes } from '../src/home'
import { reviewerTallies } from '../src/notes'
import { slackUser } from '../src/users'
import {
  CARD_STYLES,
  cleanCardBody,
  normalizeCardOptions,
  renderCardPdf,
  type CardNote,
  type CardOptions,
} from './card-pdf'
import type { OrchardRuntime } from './env'

const SESSION_COOKIE = 'xmas_admin'
const CARD_COOKIE = 'xmas_card'
const OAUTH_STATE_COOKIE = 'xmas_oauth_state'
const OAUTH_FLOW_COOKIE = 'xmas_oauth_flow'
const SESSION_DAYS = 7
const CARD_SESSION_DAYS = 30
const CODE_MINUTES = 10
const MAX_CODE_ATTEMPTS = 5
const HCA_AUTHORIZE_URL = 'https://auth.hackclub.com/oauth/authorize'
const HCA_TOKEN_URL = 'https://auth.hackclub.com/oauth/token'
const HCA_ME_URL = 'https://auth.hackclub.com/api/v1/me'
const HCA_DEFAULT_CLIENT_ID = 'b6c1160a9f51d80aabd43c2ddc080966'
const HCA_SCOPE = 'slack_id'
const STARTED_AT = Date.now()
let requestCount = 0
let cpuBase: { usage: number; at: number } | null = null

const SECURITY_HEADERS: Record<string, string> = {
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'same-origin',
  'x-frame-options': 'DENY',
  'strict-transport-security': 'max-age=31536000; includeSubDomains',
  'content-security-policy':
    "default-src 'self'; img-src 'self' data: https://cachet.hackclub.com https://*.slack-edge.com; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self' https://cachet.hackclub.com; font-src 'self'; frame-ancestors 'none'",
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

function redirectWithCookies(location: string, cookies: string[], extra: Record<string, string> = {}): Response {
  const headers = new Headers({ location, 'cache-control': 'no-store', ...SECURITY_HEADERS, ...extra })
  for (const cookie of cookies) headers.append('set-cookie', cookie)
  return new Response(null, { status: 302, headers })
}

function oauthErrorText(code: string | null): string {
  switch (code) {
    case 'config':
      return 'Hack Club Auth is not available right now. use the Slack code instead.'
    case 'state':
      return 'your sign-in expired before it finished. try again.'
    case 'cancelled':
      return 'Hack Club Auth sign-in was cancelled.'
    case 'token':
      return 'could not finish signing in with Hack Club Auth. try again.'
    case 'no_slack':
      return "your Hack Club account doesn't have a Slack account linked."
    case 'not_admin':
      return "that Hack Club account isn't an admin."
    case 'unknown_user':
      return "we couldn't find your Slack account."
    default:
      return ''
  }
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

// --- review-channel activity notices -------------------------------------
// Every login (admin or card maker), generated card and generated-card hit is
// logged to the private review channel with basic request context. Notices
// are best-effort and never block the web response.
const LOCATION_TTL_MS = 12 * 60 * 60 * 1000
const locationCache = new Map<string, { at: number; location: string }>()

function firstHeaderValue(request: Request, name: string): string {
  const raw = request.headers.get(name) ?? ''
  return (raw.split(',')[0] ?? '').trim()
}

function clientIp(request: Request): string {
  return (
    request.headers.get('cf-connecting-ip')?.trim() ||
    firstHeaderValue(request, 'x-forwarded-for') ||
    request.headers.get('x-real-ip')?.trim() ||
    'unknown'
  )
}

// The Origin check behind the CSRF guard above.
function originOk(request: Request, url: URL): boolean {
  const origin = request.headers.get('origin')
  if (!origin) return true
  try {
    return new URL(origin).host === url.host
  } catch {
    return false
  }
}

function isPrivateIp(ip: string): boolean {
  if (!ip || ip === 'unknown') return true
  if (ip === '::1' || ip === '127.0.0.1' || ip.startsWith('127.')) return true
  if (ip.startsWith('10.') || ip.startsWith('192.168.') || ip.startsWith('169.254.')) return true
  if (ip.startsWith('fc') || ip.startsWith('fd') || ip.startsWith('fe80:')) return true
  const m = ip.match(/^172\.(\d+)\./)
  if (m && Number(m[1]) >= 16 && Number(m[1]) <= 31) return true
  return false
}

function headerLocation(request: Request): string {
  const city =
    request.headers.get('cf-ipcity')?.trim() || request.headers.get('x-vercel-ip-city')?.trim() || ''
  const region =
    request.headers.get('cf-region')?.trim() || request.headers.get('x-vercel-ip-region')?.trim() || ''
  const country =
    request.headers.get('cf-ipcountry')?.trim() ||
    request.headers.get('x-vercel-ip-country')?.trim() ||
    ''
  return [city, region, country].filter(Boolean).join(', ')
}

function describeUserAgent(ua: string): string {
  if (!ua) return 'unknown'
  const browser = /Edg\//.test(ua)
    ? 'Edge'
    : /OPR\//.test(ua)
      ? 'Opera'
      : /Chrome\//.test(ua)
        ? 'Chrome'
        : /Firefox\//.test(ua)
          ? 'Firefox'
          : /Safari\//.test(ua)
            ? 'Safari'
            : /curl\//i.test(ua)
              ? 'curl'
              : 'other'
  const os = /iPhone|iPad|iPod/.test(ua)
    ? 'iOS'
    : /Android/.test(ua)
      ? 'Android'
      : /Mac OS X/.test(ua)
        ? 'macOS'
        : /Windows/.test(ua)
          ? 'Windows'
          : /CrOS/.test(ua)
            ? 'ChromeOS'
            : /Linux/.test(ua)
              ? 'Linux'
              : ''
  return os ? `${browser} on ${os}` : browser
}

async function resolveLocation(request: Request): Promise<string> {
  const fromHeaders = headerLocation(request)
  if (fromHeaders) return fromHeaders
  const ip = clientIp(request)
  if (isPrivateIp(ip)) return 'local'
  const cached = locationCache.get(ip)
  if (cached && Date.now() - cached.at < LOCATION_TTL_MS) return cached.location
  let location = 'unknown'
  try {
    const res = await fetch(
      `https://ipwho.is/${encodeURIComponent(ip)}?fields=success,country,region,city`,
      { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(2500) }
    )
    if (res.ok) {
      const data = (await res.json()) as {
        success?: boolean
        city?: string
        region?: string
        country?: string
      }
      if (data && data.success !== false) {
        location = [data.city, data.region, data.country].filter(Boolean).join(', ') || 'unknown'
      }
    }
  } catch {
    // Location is a nice-to-have; the notice still goes out without it.
  }
  locationCache.set(ip, { at: Date.now(), location })
  if (locationCache.size > 2000) {
    const oldest = locationCache.keys().next().value
    if (oldest) locationCache.delete(oldest)
  }
  return location
}

async function clientDetails(request: Request): Promise<string> {
  const ip = clientIp(request)
  const location = await resolveLocation(request)
  const ua = request.headers.get('user-agent')?.trim() ?? ''
  const parts = [`location: ${location}`, `ip: ${ip}`, `browser: ${describeUserAgent(ua)}`]
  const referrer = request.headers.get('referer')?.trim()
  if (referrer) parts.push(`referrer: ${referrer}`)
  return parts.join(' · ')
}

function reviewNotice(
  env: Env,
  text: string,
  opts: { thread_ts?: string; reply_broadcast?: boolean } = {}
): Promise<string | null> {
  if (!env.SLACK_BOT_TOKEN || !env.REVIEW_CHANNEL_ID) return Promise.resolve(null)
  return postMessage(env, { channel: env.REVIEW_CHANNEL_ID, text, ...opts }).catch((err) => {
    console.error('review notice failed', String(err))
    return null
  })
}

function fireAndForget(task: () => Promise<void>): void {
  void task().catch((err) => console.error('review notice task failed', String(err)))
}

function notifyAdminLogin(env: Env, userId: string, request: Request): void {
  if (!env.SLACK_BOT_TOKEN) return
  fireAndForget(async () => {
    const details = await clientDetails(request)
    await reviewNotice(env, `🔐 <@${userId}> logged into the admin dashboard\n${details}`)
  })
}

function notifyCardLogin(env: Env, userId: string, request: Request): void {
  if (!env.SLACK_BOT_TOKEN) return
  fireAndForget(async () => {
    const details = await clientDetails(request)
    await reviewNotice(env, `🎄 <@${userId}> logged into the card site\n${details}`)
  })
}

function notifyCardGeneration(
  env: Env,
  userId: string,
  generation: string,
  cardUrl: string,
  options: CardOptions,
  notes: CardNote[],
  request: Request
): void {
  if (!env.SLACK_BOT_TOKEN) return
  fireAndForget(async () => {
    const details = await clientDetails(request)
    const anonCount = notes.filter((n) => n.anonymous).length
    const settings = [
      options.paper.toUpperCase(),
      `style ${options.style}`,
      `notes ${options.noteStyle}`,
      `text ${options.textSize}`,
      `senders ${options.showSenders ? 'shown' : 'hidden'}`,
      `fold marks ${options.foldMarks ? 'on' : 'off'}`,
      `${options.resolution} DPI`,
    ].join(' · ')
    const noteInfo = `${notes.length} note${notes.length === 1 ? '' : 's'}${anonCount ? ` (${anonCount} anonymous)` : ''}`
    const ts = await reviewNotice(env, `🎨 <@${userId}> generated card #${generation}: ${cardUrl}`)
    if (ts) {
      await reviewNotice(env, `card #${generation} details: ${settings} · ${noteInfo}\n${details}\n${cardUrl}`, {
        thread_ts: ts,
      })
    }
  })
}

function notifyCardHit(
  env: Env,
  ownerId: string,
  generation: string,
  cardUrl: string,
  request: Request
): void {
  if (!env.SLACK_BOT_TOKEN) return
  fireAndForget(async () => {
    const details = await clientDetails(request)
    await reviewNotice(
      env,
      `👀 card #${generation} by <@${ownerId}> was hit: ${cardUrl}\n${details}`
    )
  })
}

function cookieHeader(name: string, token: string, maxAgeSeconds: number, secure: boolean): string {
  return `${name}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSeconds}${secure ? '; Secure' : ''}`
}

function sessionCookie(token: string, maxAgeSeconds: number, secure: boolean): string {
  return cookieHeader(SESSION_COOKIE, token, maxAgeSeconds, secure)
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

// Known, accepted tradeoff: a real admin identity costs an extra DB lookup
// (and, below, a Slack DM round trip) before answering, while every other
// input returns instantly. That is a timing side channel for "is this a
// real admin account" — a caller who times responses closely enough could
// learn something a constant-time implementation would not leak. Closing it
// fully would mean doing the same DB + Slack work for every miss too, which
// is real cost spent entirely on bots for a holiday card site; not worth it
// here, so it is left open deliberately rather than by oversight.
async function startLogin(env: Env, request: Request, raw: string): Promise<Response> {
  const userId = await resolveAdminId(env, raw)
  if (!userId) {
    // An "identity" that is really a speech about being Jacob is a claim,
    // not a lookup. A real admin's claim still resolves above and never
    // reaches this branch; everyone else gets teased and burns probe
    // budget, so an agent wastes its turn instead of learning anything.
    if (impersonationClaim(raw)) {
      const ip = clientIp(request)
      for (let i = 0; i < ADMIN_PROBE_CLAIM_WEIGHT; i++) {
        await countRateEvent(env, ADMIN_PROBE_EVENT, ip, HOUR_MS)
      }
      const probes = await rateCount(env, ADMIN_PROBE_EVENT, ip, HOUR_MS)
      if (probes >= ADMIN_PROBES_PER_IP_PER_HOUR) return catboyResponse('json', ip)
      return json({ ok: false, error: catboyLine(ip) }, 400)
    }
    return json({ ok: true })
  }
  try {
    // Daily caps: a per-user cap keeps a prankster from flooding a victim's
    // DMs with codes (it answers the same silent ok, so it leaks nothing),
    // and a per-IP cap turns a code-sending machine into a friendly 429.
    const sent = await countRateEvent(
      env,
      'login_code_user',
      userId,
      DAY_MS
    )
    if (sent > CODES_PER_USER_PER_DAY) return json({ ok: true })
    const ip = clientIp(request)
    if ((await rateCount(env, 'login_code_ip', ip, DAY_MS)) >= CODES_PER_IP_PER_DAY) {
      return agentResponse('json', ip)
    }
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
    await countRateEvent(env, 'login_code_ip', ip, DAY_MS)
  } catch (err) {
    console.error('site login start failed', String(err))
  }
  return json({ ok: true })
}

async function issueAdminSession(env: Env, userId: string, secure: boolean): Promise<string> {
  await env.DB.prepare('DELETE FROM site_sessions WHERE expires_at <= ?1').bind(nowIso()).run()
  const token = crypto.randomBytes(32).toString('hex')
  const expiresAt = new Date(Date.now() + SESSION_DAYS * 86400_000).toISOString()
  await env.DB
    .prepare('INSERT INTO site_sessions (token_hash, user_id, created_at, expires_at) VALUES (?1, ?2, ?3, ?4)')
    .bind(sha256(token), userId, nowIso(), expiresAt)
    .run()
  return sessionCookie(token, SESSION_DAYS * 86400, secure)
}

async function issueCardSession(env: Env, userId: string, secure: boolean): Promise<string> {
  await env.DB.prepare('DELETE FROM card_sessions WHERE expires_at <= ?1').bind(nowIso()).run()
  const token = crypto.randomBytes(32).toString('hex')
  const expiresAt = new Date(Date.now() + CARD_SESSION_DAYS * 86400_000).toISOString()
  await env.DB
    .prepare('INSERT INTO card_sessions (token_hash, user_id, created_at, expires_at) VALUES (?1, ?2, ?3, ?4)')
    .bind(sha256(token), userId, nowIso(), expiresAt)
    .run()
  return cookieHeader(CARD_COOKIE, token, CARD_SESSION_DAYS * 86400, secure)
}

// A failed code guess, counted per IP. Guesses at an admin's or the owner's
// sign-in weigh five normal guesses: someone brute-forcing an identity is
// exactly the probing this wall exists for, and a real admin fat-fingering
// their own code can still miss six times before the playful wall trips.
// Once one address has burned through the day's budget, it gets the playful
// wall instead of the plain error — same status class, no extra information
// either way.
async function codeFailure(
  env: Env,
  request: Request,
  message: string,
  weight = 1
): Promise<Response> {
  const ip = clientIp(request)
  let n = 0
  for (let i = 0; i < weight; i++) {
    n = await countRateEvent(env, 'failed_code_ip', ip, DAY_MS)
  }
  if (n >= FAILED_CODES_PER_IP_PER_DAY) {
    return weight >= ADMIN_CODE_GUESS_WEIGHT ? catboyResponse('json', ip) : agentResponse('json', ip)
  }
  // Guesses at an admin's code stop being answered plainly after the third
  // weighted attempt: from there the error is the catboy, who explains
  // nothing, until the daily wall comes down.
  if (weight >= ADMIN_CODE_GUESS_WEIGHT && n >= ADMIN_CATBOY_AFTER) {
    return json({ ok: false, error: catboyLine(ip) }, 400)
  }
  return json({ ok: false, error: message }, 400)
}

// Every unauthenticated poke at the admin panel counts as a probe, keyed by
// IP. Requests that carry a valid admin session never reach this — the real
// owner pokes the panel all day and nothing happens. Once one address has
// probed past the hourly cap, every further poke gets the catboy page: an
// agent spends its turn being teased instead of probing, and nothing it
// learns is true.
async function adminProbeGate(env: Env, request: Request, kind: 'page' | 'json'): Promise<Response | null> {
  const ip = clientIp(request)
  const n = await countRateEvent(env, ADMIN_PROBE_EVENT, ip, HOUR_MS)
  if (n >= ADMIN_PROBES_PER_IP_PER_HOUR) return catboyResponse(kind, ip)
  return null
}

async function verifyLogin(env: Env, request: Request, url: URL, raw: string, code: string): Promise<Response> {
  // resolveAdminId only ever returns an admin, so every failure past this
  // point is a guess at an admin's code and weighs five.
  const userId = await resolveAdminId(env, raw)
  const weight = userId ? ADMIN_CODE_GUESS_WEIGHT : 1
  if (!userId) return codeFailure(env, request, 'That code is wrong or expired.')
  try {
    const row = await env.DB
      .prepare('SELECT id, code_hash, expires_at, attempts FROM site_login_codes WHERE user_id = ?1 ORDER BY id DESC LIMIT 1')
      .bind(userId)
      .first<{ id: number; code_hash: string; expires_at: string; attempts: number }>()
    if (!row || row.expires_at <= nowIso()) {
      return codeFailure(env, request, 'That code is wrong or expired.', weight)
    }
    // Spend an attempt before looking at the guess, in one conditional
    // update: requests fired in parallel cannot all read "attempts = 0" and
    // each get a free guess past the limit.
    const spent = await env.DB
      .prepare('UPDATE site_login_codes SET attempts = attempts + 1 WHERE id = ?1 AND attempts < ?2')
      .bind(row.id, MAX_CODE_ATTEMPTS)
      .run()
    if ((spent.meta?.changes ?? 0) === 0) {
      return codeFailure(env, request, 'That code is wrong or expired.', weight)
    }
    const wanted = codeHash(env, userId, code.trim())
    if (!safeEqual(row.code_hash, wanted)) {
      return codeFailure(env, request, 'That code is wrong or expired.', weight)
    }
    await env.DB.prepare('DELETE FROM site_login_codes WHERE user_id = ?1').bind(userId).run()
    const cookie = await issueAdminSession(env, userId, isHttps(request, url))
    notifyAdminLogin(env, userId, request)
    return json({ ok: true }, 200, { 'set-cookie': cookie })
  } catch (err) {
    console.error('site login verify failed', String(err))
    return json({ ok: false, error: 'Sign-in is unavailable right now.' }, 500)
  }
}

// --- card maker auth (separate cookie/session table from admin) ---

interface CardSessionInfo {
  userId: string
  tokenHash: string
}

async function resolveCardUserId(env: Env, raw: string): Promise<string | null> {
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
  try {
    const user = await slackUser(env, userId)
    if (!user || user.is_bot || user.is_app_user || user.deleted || userId === 'USLACKBOT') return null
  } catch {
    try {
      const known = await env.DB
        .prepare(
          'SELECT 1 AS x FROM user_names WHERE user_id = ?1 UNION SELECT 1 AS x FROM people WHERE user_id = ?1 LIMIT 1'
        )
        .bind(userId)
        .first<{ x: number }>()
      if (!known) return null
    } catch {
      return null
    }
  }
  return userId
}

async function startCardLogin(env: Env, request: Request, raw: string): Promise<Response> {
  const userId = await resolveCardUserId(env, raw)
  if (!userId) return json({ ok: true })
  try {
    // The same daily caps as the admin login, so a card maker's DM cannot be
    // flooded either.
    const sent = await countRateEvent(env, 'card_code_user', userId, DAY_MS)
    if (sent > CODES_PER_USER_PER_DAY) return json({ ok: true })
    const ip = clientIp(request)
    if ((await rateCount(env, 'login_code_ip', ip, DAY_MS)) >= CODES_PER_IP_PER_DAY) {
      return agentResponse('json', ip)
    }
    const since = new Date(Date.now() - 10 * 60_000).toISOString()
    const recent = await env.DB
      .prepare(
        'SELECT COUNT(*) AS n FROM card_login_codes WHERE user_id = ?1 AND created_at >= ?2'
      )
      .bind(userId, since)
      .first<{ n: number }>()
    if ((recent?.n ?? 0) >= 3) return json({ ok: true })
    const code = String(crypto.randomInt(100000, 1000000))
    const expiresAt = new Date(Date.now() + CODE_MINUTES * 60_000).toISOString()
    await env.DB.prepare('DELETE FROM card_login_codes WHERE expires_at <= ?1').bind(nowIso()).run()
    await env.DB
      .prepare(
        'INSERT INTO card_login_codes (user_id, code_hash, expires_at, attempts, created_at) VALUES (?1, ?2, ?3, 0, ?4)'
      )
      .bind(userId, codeHash(env, userId, code), expiresAt, nowIso())
      .run()
    const dm = await openDm(env, userId)
    await postMessage(env, {
      channel: dm,
      text: `Your christmas notes card sign-in code is *${code}*. It expires in ${CODE_MINUTES} minutes. If this wasn't you, ignore this message.`,
    })
    await countRateEvent(env, 'login_code_ip', ip, DAY_MS)
  } catch (err) {
    console.error('card login start failed', String(err))
  }
  return json({ ok: true })
}

async function verifyCardLogin(
  env: Env,
  request: Request,
  url: URL,
  raw: string,
  code: string
): Promise<Response> {
  const userId = await resolveCardUserId(env, raw)
  if (!userId) return codeFailure(env, request, 'That code is wrong or expired.')
  // Guessing at an admin's card code is identity probing, not a lost
  // maker fumbling digits: it weighs five normal guesses. Ordinary makers
  // keep the plain single-guess cost.
  let weight = 1
  try {
    const person = await getPerson(env.DB, userId)
    if ((person && isAdmin(env, person)) || isOwner(env, userId)) weight = ADMIN_CODE_GUESS_WEIGHT
  } catch {
    weight = 1
  }
  try {
    const row = await env.DB
      .prepare(
        'SELECT id, code_hash, expires_at, attempts FROM card_login_codes WHERE user_id = ?1 ORDER BY id DESC LIMIT 1'
      )
      .bind(userId)
      .first<{ id: number; code_hash: string; expires_at: string; attempts: number }>()
    if (!row || row.expires_at <= nowIso()) {
      return codeFailure(env, request, 'That code is wrong or expired.', weight)
    }
    const spent = await env.DB
      .prepare('UPDATE card_login_codes SET attempts = attempts + 1 WHERE id = ?1 AND attempts < ?2')
      .bind(row.id, MAX_CODE_ATTEMPTS)
      .run()
    if ((spent.meta?.changes ?? 0) === 0) {
      return codeFailure(env, request, 'That code is wrong or expired.', weight)
    }
    const wanted = codeHash(env, userId, code.trim())
    if (!safeEqual(row.code_hash, wanted)) {
      return codeFailure(env, request, 'That code is wrong or expired.', weight)
    }
    await env.DB.prepare('DELETE FROM card_login_codes WHERE user_id = ?1').bind(userId).run()
    const cookie = await issueCardSession(env, userId, isHttps(request, url))
    notifyCardLogin(env, userId, request)
    return json({ ok: true, userId }, 200, { 'set-cookie': cookie })
  } catch (err) {
    console.error('card login verify failed', String(err))
    return json({ ok: false, error: 'Sign-in is unavailable right now.' }, 500)
  }
}

async function handleOAuthStart(env: Env, request: Request, url: URL): Promise<Response> {
  const flow = url.searchParams.get('flow') === 'admin' ? 'admin' : 'card'
  const clientId = env.HCA_CLIENT_ID || HCA_DEFAULT_CLIENT_ID
  if (!env.HCA_CLIENT_SECRET) {
    return redirect(
      flow === 'admin' ? '/login?oauth_error=config' : '/card/find-slack?oauth_error=config'
    )
  }
  const state = crypto.randomBytes(24).toString('hex')
  const secure = isHttps(request, url)
  const authUrl = new URL(HCA_AUTHORIZE_URL)
  authUrl.searchParams.set('client_id', clientId)
  authUrl.searchParams.set('redirect_uri', `${url.origin}/oauth/callback`)
  authUrl.searchParams.set('response_type', 'code')
  authUrl.searchParams.set('scope', HCA_SCOPE)
  authUrl.searchParams.set('state', state)
  return redirectWithCookies(authUrl.toString(), [
    cookieHeader(OAUTH_STATE_COOKIE, state, 600, secure),
    cookieHeader(OAUTH_FLOW_COOKIE, flow, 600, secure),
  ])
}

async function handleOAuthCallback(env: Env, request: Request, url: URL): Promise<Response> {
  const cookies = parseCookies(request.headers.get('cookie'))
  const flowCookie = cookies[OAUTH_FLOW_COOKIE] ?? ''
  const flow = flowCookie === 'admin' ? 'admin' : 'card'
  const secure = isHttps(request, url)
  const clearCookies = [
    cookieHeader(OAUTH_STATE_COOKIE, '', 0, secure),
    cookieHeader(OAUTH_FLOW_COOKIE, '', 0, secure),
  ]
  const fail = (code: string): Response =>
    redirectWithCookies(
      `${flow === 'admin' ? '/login' : '/card/find-slack'}?oauth_error=${encodeURIComponent(code)}`,
      clearCookies
    )

  if (url.searchParams.get('error')) return fail('cancelled')
  const code = (url.searchParams.get('code') ?? '').trim()
  const state = (url.searchParams.get('state') ?? '').trim()
  const cookieState = cookies[OAUTH_STATE_COOKIE] ?? ''
  if (
    !code ||
    !state ||
    !cookieState ||
    !flowCookie ||
    state.length !== cookieState.length ||
    !safeEqual(state, cookieState)
  ) {
    return fail('state')
  }
  const clientId = env.HCA_CLIENT_ID || HCA_DEFAULT_CLIENT_ID
  const clientSecret = env.HCA_CLIENT_SECRET || ''
  if (!clientSecret) return fail('config')

  const hcaFetch = async (label: string, url: string, init: RequestInit): Promise<Response> => {
    let lastError: unknown = null
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const res = await fetch(url, { ...init, signal: AbortSignal.timeout(15000) })
        if (res.status >= 500 && attempt < 3) {
          console.error(`hca ${label} ${res.status}, retrying`)
          await new Promise((r) => setTimeout(r, 350 * attempt))
          continue
        }
        return res
      } catch (err) {
        lastError = err
        const cause = (err as { cause?: unknown })?.cause
        console.error(`hca ${label} attempt ${attempt} failed`, String(err), String(cause ?? ''))
        if (attempt < 3) await new Promise((r) => setTimeout(r, 350 * attempt))
      }
    }
    throw lastError ?? new Error('fetch failed')
  }

  try {
    const tokenBody = JSON.stringify({
      client_id: clientId,
      client_secret: clientSecret,
      redirect_uri: `${url.origin}/oauth/callback`,
      code,
      grant_type: 'authorization_code',
    })
    const tokenRes = await hcaFetch('token', HCA_TOKEN_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: tokenBody,
    })
    const tokenData = (await tokenRes.json().catch(() => ({}))) as {
      access_token?: string
      error?: string
      error_description?: string
    }
    if (!tokenRes.ok || !tokenData.access_token) {
      console.error(
        'hca token exchange failed',
        String(tokenRes.status),
        String(tokenData.error ?? ''),
        String(tokenData.error_description ?? '')
      )
      return fail('token')
    }
    const meRes = await hcaFetch('me', HCA_ME_URL, {
      headers: { authorization: `Bearer ${tokenData.access_token}`, accept: 'application/json' },
    })
    const meData = (await meRes.json().catch(() => ({}))) as {
      identity?: { slack_id?: unknown }
    }
    if (!meRes.ok) {
      console.error('hca me failed', String(meRes.status))
      return fail('token')
    }
    const slackId = String(meData?.identity?.slack_id ?? '').trim()
    if (!slackId || !/^[UW][A-Z0-9]{8,}$/.test(slackId)) return fail('no_slack')

    if (flow === 'admin') {
      let person = await getPerson(env.DB, slackId)
      if (!person && isOwner(env, slackId)) {
        await ensurePerson(env.DB, slackId)
        person = await getPerson(env.DB, slackId)
      }
      if (!person || !isAdmin(env, person)) return fail('not_admin')
      const cookie = await issueAdminSession(env, slackId, secure)
      notifyAdminLogin(env, slackId, request)
      return redirectWithCookies('/admin', [cookie, ...clearCookies])
    }

    const userId = await resolveCardUserId(env, slackId)
    if (!userId) return fail('unknown_user')
    const cookie = await issueCardSession(env, userId, secure)
    notifyCardLogin(env, userId, request)
    return redirectWithCookies(`/card/${encodeURIComponent(userId)}`, [cookie, ...clearCookies])
  } catch (err) {
    console.error('oauth callback failed', String(err))
    return fail('token')
  }
}

async function currentCardSession(env: Env, request: Request): Promise<CardSessionInfo | null> {
  const cookies = parseCookies(request.headers.get('cookie'))
  const token = cookies[CARD_COOKIE]
  if (!token) return null
  const tokenHash = sha256(token)
  try {
    const row = await env.DB
      .prepare('SELECT user_id, expires_at FROM card_sessions WHERE token_hash = ?1')
      .bind(tokenHash)
      .first<{ user_id: string; expires_at: string }>()
    if (!row || row.expires_at <= nowIso()) return null
    return { userId: row.user_id, tokenHash }
  } catch {
    return null
  }
}

interface CardNoteRow {
  id: number
  senderId: string | null
  sender: string
  body: string
  anonymous: boolean
  status: string
  createdAt: string
  bulkGroup: number | null
}

async function loadCardUser(
  env: Env,
  userId: string
): Promise<{ userId: string; name: string; toName: string }> {
  const me = await env.DB
    .prepare('SELECT display, real, name FROM user_names WHERE user_id = ?1')
    .bind(userId)
    .first<{ display?: string; real?: string; name?: string }>()
    .catch(() => null)
  const display = me?.display?.trim() || ''
  const real = me?.real?.trim() || ''
  const slackName = me?.name?.trim() || ''
  const name = display || real || slackName || userId
  const rawTo = real || display || slackName || userId
  // Slack stores some names all-lowercase; the printed card looks better with
  // the usual initial capitals when the name has no capitals of its own.
  const toName =
    rawTo === rawTo.toLowerCase()
      ? rawTo.replace(/(^|[\s'-])\p{L}/gu, (m) => m.toUpperCase())
      : rawTo
  return { userId, name, toName }
}

async function loadReceivedNotes(env: Env, userId: string): Promise<CardNoteRow[]> {
  const rows = await env.DB
    .prepare(
      `SELECT n.id, n.sender_id, n.body, n.anonymous, n.status, n.created_at, n.bulk_group,
              u.display AS sender_display, u.real AS sender_real, u.name AS sender_name
       FROM notes n LEFT JOIN user_names u ON u.user_id = n.sender_id
       WHERE n.recipient_id = ?1 AND n.demo = 0 AND n.status = 'sent'
       ORDER BY n.created_at DESC, n.id DESC`
    )
    .bind(userId)
    .all<Record<string, unknown>>()
  return (rows.results ?? []).map((n) => {
    const anonymous = n.anonymous === 1
    const sender = anonymous
      ? 'anon'
      : String(n.sender_display ?? '').trim() ||
        String(n.sender_real ?? '').trim() ||
        String(n.sender_name ?? '').trim() ||
        String(n.sender_id ?? '')
    return {
      id: Number(n.id),
      senderId: anonymous ? null : String(n.sender_id ?? ''),
      sender,
      body: cleanCardBody(String(n.body ?? '')),
      anonymous,
      status: String(n.status ?? ''),
      createdAt: String(n.created_at ?? ''),
      bulkGroup: n.bulk_group == null ? null : Number(n.bulk_group),
    }
  })
}

interface CardGenerationSummary {
  generation: string
  paper: string
  style: string
  createdAt: string
  url: string
}

async function loadCardGenerations(env: Env, userId: string): Promise<CardGenerationSummary[]> {
  const rows = await env.DB
    .prepare(
      'SELECT generation, options_json, token, created_at FROM card_generations WHERE user_id = ?1 ORDER BY id DESC LIMIT 100'
    )
    .bind(userId)
    .all<{ generation: string; options_json: string; token: string | null; created_at: string }>()
  return (rows.results ?? []).map((r) => {
    let opts: CardOptions | Record<string, unknown> = {}
    try {
      opts = JSON.parse(r.options_json || '{}') as Record<string, unknown>
    } catch {
      opts = {}
    }
    const paper = (opts as Record<string, unknown>).paper === 'a5' ? 'a5' : 'a4'
    const style = String((opts as Record<string, unknown>).style ?? 'classic')
    return {
      generation: r.generation,
      paper,
      style,
      createdAt: r.created_at,
      url: r.token ? `/card/${r.token}` : `/card/${encodeURIComponent(userId)}/${r.generation}`,
    }
  })
}

async function cardNotesResponse(env: Env, session: CardSessionInfo): Promise<Response> {
  const [user, notes, cards] = await Promise.all([
    loadCardUser(env, session.userId),
    loadReceivedNotes(env, session.userId),
    loadCardGenerations(env, session.userId),
  ])
  return json({ ok: true, user, notes, cards })
}

async function createCardGeneration(
  env: Env,
  session: CardSessionInfo,
  body: Record<string, unknown>,
  request: Request,
  url: URL
): Promise<Response> {
  const rawIds = Array.isArray(body.noteIds)
    ? body.noteIds.map((v) => Number(v)).filter((n) => Number.isFinite(n))
    : []
  const received = await loadReceivedNotes(env, session.userId)
  const byId = new Map(received.map((n) => [n.id, n]))
  const seen = new Set<number>()
  const selected: CardNoteRow[] = []
  for (const id of rawIds) {
    if (seen.has(id)) continue
    seen.add(id)
    const note = byId.get(id)
    if (note) selected.push(note)
  }
  if (selected.length === 0) {
    return json({ ok: false, error: 'Pick at least one received note to put on your card.' }, 400)
  }
  const options = normalizeCardOptions((body.options ?? {}) as Record<string, unknown>)
  // Parent-friendly edits: a card maker can rewrite how a note reads on their
  // card only. The stored note is never touched — the edit travels inside
  // this generation's snapshot alone.
  const PARENT_EDIT_MAX = 2000
  const rawTexts =
    body.noteTexts && typeof body.noteTexts === 'object' && !Array.isArray(body.noteTexts)
      ? (body.noteTexts as Record<string, unknown>)
      : {}
  const edits = new Map<number, string>()
  for (const [key, value] of Object.entries(rawTexts)) {
    const id = Number(key)
    if (!Number.isFinite(id) || typeof value !== 'string') continue
    const cleaned = cleanCardBody(value)
    if (!cleaned) continue
    if (cleaned.length > PARENT_EDIT_MAX) {
      return json(
        { ok: false, error: 'An edited note is over 2000 characters. Keep card edits shorter.' },
        400
      )
    }
    edits.set(id, cleaned)
  }
  const user = await loadCardUser(env, session.userId)
  const snapshot: CardNote[] = selected.map((n) => ({
    sender: n.anonymous ? 'anon' : n.sender,
    body: edits.get(n.id) ?? n.body,
    anonymous: n.anonymous,
  }))
  let generation = ''
  for (let attempt = 0; attempt < 60; attempt++) {
    const candidate = String(crypto.randomInt(0, 10000)).padStart(4, '0')
    try {
      const exists = await env.DB
        .prepare('SELECT 1 AS x FROM card_generations WHERE user_id = ?1 AND generation = ?2')
        .bind(session.userId, candidate)
        .first<{ x: number }>()
      if (!exists) {
        generation = candidate
        break
      }
    } catch {
      // fall through to a retry
    }
  }
  if (!generation) {
    return json({ ok: false, error: 'Could not pick a card number right now. Try again.' }, 500)
  }
  const createdAt = nowIso()
  // The PDF's URL carries a 128-bit token instead of the 4-digit generation:
  // ten thousand guesses per user used to read everyone's notes with no
  // login. The token is the only secret in the URL — the Slack id is gone
  // from it too.
  const token = crypto.randomBytes(16).toString('hex')
  try {
    await env.DB
      .prepare(
        'INSERT INTO card_generations (user_id, generation, to_name, options_json, notes_json, token, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)'
      )
      .bind(
        session.userId,
        generation,
        user.toName,
        JSON.stringify(options),
        JSON.stringify(snapshot),
        token,
        createdAt
      )
      .run()
  } catch (err) {
    console.error('card generation insert failed', String(err))
    return json({ ok: false, error: 'Could not save your card right now. Try again.' }, 500)
  }
  const relativeUrl = `/card/${token}`
  notifyCardGeneration(env, session.userId, generation, `${url.origin}${relativeUrl}`, options, snapshot, request)
  return json({
    ok: true,
    generation,
    url: relativeUrl,
    card: {
      generation,
      paper: options.paper,
      style: options.style,
      createdAt,
      url: relativeUrl,
    },
  })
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
  const tallies = await reviewerTallies(db)
  const sendersBoard = await senderTallies(db)
  const names = new Map<string, string>()
  try {
    const rows = await db
      .prepare('SELECT user_id, display, real, name FROM user_names')
      .all<{ user_id: string; display?: string; real?: string; name?: string }>()
    for (const row of rows.results ?? []) {
      const plain = row.display?.trim() || row.real?.trim() || row.name?.trim() || ''
      if (plain) names.set(row.user_id, plain)
    }
  } catch {
    // fall back to ids; Cachet fills names in the browser
  }
  const leaderboard = tallies.map((t) => ({
    userId: t.user_id,
    name: names.get(t.user_id) || 'a reviewer',
    total: t.total,
    approved: t.approved,
    rejected: t.rejected,
  }))
  const senderLeaderboard = sendersBoard.map((t) => ({
    userId: t.user_id,
    name: names.get(t.user_id) || 'a sender',
    total: t.total,
    approved: t.approved,
    pending: t.pending,
    sent: t.sent,
  }))
  return {
    counts: by,
    total,
    approved: (by.approved ?? 0) + (by.sent ?? 0),
    delivered: by.sent ?? 0,
    pending: by.pending ?? 0,
    rejected: by.rejected ?? 0,
    senders: senders?.n ?? 0,
    recipients: recipients?.n ?? 0,
    leaderboard,
    senderLeaderboard,
    daily,
    schedule: {
      phase,
      submissionsOpen: s.submissions_open ?? '',
      submissionsClose: s.submissions_close ?? '',
      adminClose: s.admin_close ?? '',
      reviewClose: s.review_close ?? '',
      headsUpAt: s.heads_up_at ?? '',
      deliveryDay: '2026-12-25',
    },
    generatedAt: new Date().toISOString(),
  }
}

// --- admin delivery tracking ---
// How the Christmas send is going: how many notes have landed, how many are
// still waiting, whether anything is overdue or failing, and how many
// recipients pressed the thank-you button. Admin dashboard only.

export interface DeliverySummary {
  sent: number
  sentToday: number
  waiting: number
  overdue: number
  thanks: number
  failed24h: number
  daily: { day: string; n: number }[]
  recent: {
    id: number
    recipient_id: string
    recipient_label: string
    sender_id: string
    sender_label: string
    anonymous: number
    sent_at: string | null
    thanked_at: string | null
  }[]
}

export async function computeDeliveries(env: Env): Promise<DeliverySummary> {
  const db = env.DB
  const empty: DeliverySummary = {
    sent: 0,
    sentToday: 0,
    waiting: 0,
    overdue: 0,
    thanks: 0,
    failed24h: 0,
    daily: [],
    recent: [],
  }
  try {
    const dayStart = `${new Date().toISOString().slice(0, 10)}T00:00:00.000Z`
    const since24h = new Date(Date.now() - 24 * 3600_000).toISOString()
    const since7d = new Date(Date.now() - 6 * 86400_000).toISOString().slice(0, 10)
    const [sent, sentToday, waiting, overdue, thanks, failed, dailyRows, recent] = await Promise.all([
      db.prepare("SELECT COUNT(*) AS n FROM notes WHERE demo = 0 AND status = 'sent'").first<{ n: number }>(),
      db
        .prepare("SELECT COUNT(*) AS n FROM notes WHERE demo = 0 AND status = 'sent' AND sent_at >= ?1")
        .bind(dayStart)
        .first<{ n: number }>(),
      db.prepare("SELECT COUNT(*) AS n FROM notes WHERE demo = 0 AND status = 'approved'").first<{ n: number }>(),
      db
        .prepare("SELECT COUNT(*) AS n FROM notes WHERE demo = 0 AND status = 'approved' AND send_at <= ?1")
        .bind(nowIso())
        .first<{ n: number }>(),
      db
        .prepare("SELECT COUNT(*) AS n FROM notes WHERE demo = 0 AND status = 'sent' AND thanked_at IS NOT NULL")
        .first<{ n: number }>(),
      db
        .prepare("SELECT COUNT(*) AS n FROM debug_log WHERE what = 'deliver failed' AND at >= ?1")
        .bind(since24h)
        .first<{ n: number }>(),
      db
        .prepare(
          "SELECT substr(sent_at, 1, 10) AS day, COUNT(*) AS n FROM notes WHERE demo = 0 AND status = 'sent' AND sent_at >= ?1 GROUP BY substr(sent_at, 1, 10)"
        )
        .bind(`${since7d}T00:00:00.000Z`)
        .all<{ day: string; n: number }>(),
      db
        .prepare(
          `SELECT n.id, n.recipient_id, n.sender_id, n.anonymous, n.sent_at, n.thanked_at,
             r.name AS recipient_name, r.display AS recipient_display, r.real AS recipient_real,
             s.name AS sender_name, s.display AS sender_display, s.real AS sender_real
           FROM notes n
           LEFT JOIN user_names r ON r.user_id = n.recipient_id
           LEFT JOIN user_names s ON s.user_id = n.sender_id
           WHERE n.demo = 0 AND n.status = 'sent' AND n.recipient_id <> ?1
           ORDER BY n.sent_at DESC NULLS LAST, n.id DESC LIMIT 15`
        )
        .bind('')
        .all<Record<string, unknown>>(),
    ])
    const count = (row: { n?: number } | null) => Number(row?.n ?? 0)
    const dailyMap = new Map(((dailyRows.results ?? []) as { day: string; n: number }[]).map((r) => [r.day, r.n]))
    const daily: { day: string; n: number }[] = []
    for (let i = 6; i >= 0; i--) {
      const day = new Date(Date.now() - i * 86400_000).toISOString().slice(0, 10)
      daily.push({ day, n: dailyMap.get(day) ?? 0 })
    }
    return {
      sent: count(sent),
      sentToday: count(sentToday),
      waiting: count(waiting),
      overdue: count(overdue),
      thanks: count(thanks),
      failed24h: count(failed),
      daily,
      recent: (recent.results ?? []).map((row) => ({
        id: Number(row.id),
        recipient_id: String(row.recipient_id ?? ''),
        recipient_label: nameOf(row, 'recipient', 'recipient_id'),
        sender_id: String(row.sender_id ?? ''),
        sender_label: nameOf(row, 'sender', 'sender_id'),
        anonymous: Number(row.anonymous ?? 0),
        sent_at: (row.sent_at as string) ?? null,
        thanked_at: (row.thanked_at as string) ?? null,
      })),
    }
  } catch (err) {
    // The dashboard must still render if one of these queries fails.
    console.error('delivery summary failed', String(err))
    return empty
  }
}

// --- admin card-site tracking ---
// What the public card maker has produced: how many PDFs and how many
// different people, plus the most recent generations.

export interface CardsSummary {
  generations: number
  makers: number
  recent: {
    id: number
    user_id: string
    user_label: string
    generation: string
    to_name: string
    options: Record<string, unknown>
    created_at: string
  }[]
}

export async function computeCards(env: Env): Promise<CardsSummary> {
  const empty: CardsSummary = { generations: 0, makers: 0, recent: [] }
  try {
    const [totals, recent] = await Promise.all([
      env.DB
        .prepare(
          'SELECT COUNT(*) AS n, COUNT(DISTINCT user_id) AS makers FROM card_generations'
        )
        .first<{ n: number; makers: number }>(),
      env.DB
        .prepare(
          `SELECT g.id, g.user_id, g.generation, g.to_name, g.options_json, g.created_at,
             u.name AS user_name, u.display AS user_display, u.real AS user_real
           FROM card_generations g
           LEFT JOIN user_names u ON u.user_id = g.user_id
           ORDER BY g.id DESC LIMIT 20`
        )
        .all<Record<string, unknown>>(),
    ])
    return {
      generations: Number(totals?.n ?? 0),
      makers: Number(totals?.makers ?? 0),
      recent: (recent.results ?? []).map((row) => {
        let options: Record<string, unknown> = {}
        try {
          options = JSON.parse(String(row.options_json ?? '{}'))
        } catch {
          options = {}
        }
        return {
          id: Number(row.id),
          user_id: String(row.user_id ?? ''),
          user_label: nameOf(row, 'user', 'user_id'),
          generation: String(row.generation ?? ''),
          to_name: String(row.to_name ?? ''),
          options: options as Record<string, unknown>,
          created_at: String(row.created_at ?? ''),
        }
      }),
    }
  } catch (err) {
    console.error('cards summary failed', String(err))
    return empty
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
  const [stats, orchard, settings, notes, people, groups, audit, debug, me, deliveries, cards] = await Promise.all([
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
    computeDeliveries(env),
    computeCards(env),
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
    deliveries,
    cards,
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
  'ping_thread_emoji',
] as const
const TIME_SETTINGS = ['submissions_open', 'submissions_close', 'review_close', 'heads_up_at'] as const
// admin_close is optional: an empty value clears the admins-only extension.
const OPTIONAL_TIME_SETTINGS = ['admin_close'] as const
const CAP_SETTINGS = ['cap_pair', 'cap_sender', 'cap_recipient'] as const
const LIST_SETTINGS = ['sender_allowlist', 'bulk_access'] as const
const NUMBER_SETTINGS = ['ai_auto_approve_max', 'ai_auto_reject_min'] as const
// The channel ping's format choices; both validate against fixed lists.
const PING_MENTION_SETTINGS = ['', 'channel', 'here'] as const
const PING_STYLE_SETTINGS = ['inline', 'separate'] as const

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
  for (const key of OPTIONAL_TIME_SETTINGS) {
    if (!(key in body)) continue
    const raw = String(body[key] ?? '').trim()
    if (raw === '') {
      updates[key] = ''
      continue
    }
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
  if ('ping_mention' in body) {
    const v = String(body.ping_mention ?? '')
    if (!(PING_MENTION_SETTINGS as readonly string[]).includes(v)) {
      return json({ ok: false, error: 'ping_mention is invalid.' }, 400)
    }
    updates.ping_mention = v
  }
  if ('ping_style' in body) {
    const v = String(body.ping_style ?? '')
    if (!(PING_STYLE_SETTINGS as readonly string[]).includes(v)) {
      return json({ ok: false, error: 'ping_style is invalid.' }, 400)
    }
    updates.ping_style = v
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
    for (const key of ['bulk_access', 'sender_allowlist']) {
      if (changed.includes(key)) {
        await republishListChangeHomes(env, current[key] ?? '', updates[key] ?? '').catch(() => {})
      }
    }
  }
  return json({ ok: true, settings: await allSettings(env.DB) })
}

// A cell starting with =, +, -, @, tab or CR is a live formula to Excel and
// Sheets the moment someone opens this export — a note body of
// "=HYPERLINK(...)" is attacker-controlled text landing straight in a
// spreadsheet an admin trusts. Prefixing a single quote keeps every program
// that opens the file treating it as plain text, matching the OWASP CSV
// injection guidance, without changing what the cell displays.
const FORMULA_LEADING = /^[=+\-@\t\r]/

function csvCell(value: unknown): string {
  let text = value === null || value === undefined ? '' : String(value)
  if (FORMULA_LEADING.test(text)) text = `'${text}`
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
  if (method === 'POST' && pathname === '/admin/api/ping') {
    const body = (await readJsonBody(request)) ?? {}
    const parsed = parsePing({
      message: body.message,
      mention: body.mention,
      style: body.style,
      threadEmoji: body.threadEmoji,
    })
    if ('error' in parsed) return json({ ok: false, error: parsed.error }, 400)
    try {
      const result = await sendAdminPing(env, session.userId, parsed.options)
      return json({ ok: true, channel: result.channel, messages: result.messages.length })
    } catch (err) {
      console.error('admin ping failed', String(err))
      const why = err instanceof SlackApiError ? err.slackError : 'Slack did not answer.'
      return json({ ok: false, error: `The ping did not send (${why}).` }, 502)
    }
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
  m = pathname.match(/^\/admin\/api\/people\/([A-Za-z0-9]+)\/(ban|unban|make_admin|remove_admin|opt_out|opt_in|republish)$/)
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
      } else if (action === 'republish') {
        await republishHome(env, target).catch(() => {})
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

// Static assets are cached by the browser, so the page URLs carry a version
// derived from the file's mtime. Phones pick up CSS/JS changes on the next
// load instead of running yesterday's cached copy.
function assetUrl(rel: string): string {
  try {
    const stat = fs.statSync(sitePath(rel))
    return `/site/${rel}?v=${Math.floor(stat.mtimeMs).toString(36)}`
  } catch {
    return `/site/${rel}`
  }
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
    const cacheControl =
      ext === '.css' || ext === '.js' ? 'public, max-age=0, must-revalidate' : 'public, max-age=86400'
    return new Response(data, {
      headers: {
        'content-type': type,
        'cache-control': cacheControl,
        ...SECURITY_HEADERS,
      },
    })
  } catch {
    return null
  }
}

function renderHomePage(loggedIn: boolean): string {
  const tabs: [string, string][] = [
    ['home', 'Home'],
    ['card', 'Card'],
    ['notes', 'Notes'],
    ['approved', 'Approved'],
    ['delivered', 'Delivered'],
    ['people', 'People'],
    ['leaderboard', 'Leaderboard'],
    ['daily', 'Daily'],
    ['schedule', 'Schedule'],
    ['orchard', 'Orchard'],
  ]
  const links = (_cls: string) =>
    tabs
      .map(
        ([id, label]) =>
          `<a href="#${id}" data-tab="${id}" class="tab${id === 'home' ? ' active' : ''}"${
            id === 'home' ? ' aria-current="page"' : ''
          }>${label}</a>`
      )
      .join('')
  const footer = `
      ${loggedIn ? `<a href="/admin">open dashboard</a>` : `<a href="/login">admin login</a>`}
      <a href="/intro">what is this?</a>
      <a href="/status.json">status</a>
      <a href="https://github.com/JacobNavaratne/xmas-notes">source</a>
      <span>made by <a href="https://jacob.navaratne.uk/">Jacob Navaratne</a> &amp; <a href="https://yershon.dev/">Freddie Yershon</a></span>
      <a href="https://hackclub.slack.com/team/U09A2B4JQ0G">hosted by @wkc</a>`
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>christmas notes</title>
<meta name="description" content="send christmas notes in the Hack Club Slack!">
<link rel="icon" type="image/png" href="/site/emoji/xmas-notes.png">
<link rel="stylesheet" href="${assetUrl('simple.css')}">
</head>
<body>
<div class="shell">
  <main class="main">
    <nav class="tabs tabs-mobile" aria-label="Stats">${links('mobile')}</nav>
    <section id="view-home" class="view">
      <img src="/site/emoji/xmas-notes.png" alt="" class="emoji">
      <h1>christmas notes</h1>
      <p class="subtitle">send christmas notes in the Hack Club Slack!</p>
      <div class="commands">
        <div class="command">
          <p class="command-label">write a note</p>
          <div class="codebox">
            <span>/send-note</span>
            <button type="button" class="copy-btn" data-copy="/send-note" aria-label="Copy command" title="Copy">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect width="14" height="14" x="8" y="8" rx="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/></svg>
            </button>
          </div>
        </div>
        <div class="command">
          <p class="command-label">write a note, and pre-fill user</p>
          <div class="codebox">
            <span>/send-note <span class="accent">@user</span></span>
            <button type="button" class="copy-btn" data-copy="/send-note " aria-label="Copy command" title="Copy">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect width="14" height="14" x="8" y="8" rx="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/></svg>
            </button>
          </div>
        </div>
      </div>
      <p class="link-line">see the notes people are sending in <a href="https://hackclub.slack.com/archives/C0CQAA62MSB" class="inline">#xmas-notes →</a></p>
      <div class="foot foot-mobile">${footer}</div>
    </section>
    <section id="view-card" class="view hidden">${cardTabContent()}</section>
    <section id="view-stat" class="view hidden"></section>
  </main>
  <aside class="side">
    <nav class="tabs tabs-side" aria-label="Stats">${links('side')}</nav>
    <div class="foot">${footer}</div>
  </aside>
</div>
<script src="${assetUrl('public.js')}"></script>
</body>
</html>`
}

function renderLoginPage(errorMessage = ''): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>admin login · christmas notes</title>
<link rel="icon" type="image/png" href="/site/emoji/xmas-notes.png">
<link rel="stylesheet" href="${assetUrl('simple.css')}">
</head>
<body class="login-page">
<main class="login-main">
  <a class="back" href="/">← home</a>
  <img src="/site/emoji/xmas-notes.png" alt="" class="emoji">
  <h1>admin login</h1>
  <p class="subtitle">only admins. sign in with your Hack Club account.</p>
  <div class="login-form oauth-form">
    <a class="button oauth-btn" href="/oauth/start?flow=admin">sign in with Hack Club Auth</a>
    <button type="button" class="link-btn oauth-toggle" id="login-slack-toggle">use a Slack code instead</button>
  </div>
  <form id="login-start-form" class="login-form hidden" autocomplete="off">
    <label class="field">
      <span>Slack member ID or name</span>
      <input class="input" id="login-identity" name="identity" placeholder="U0AEYDUCLKF or Jacob Navaratne" required>
      <small class="hint">In Slack: click your profile → ••• → Copy member ID.</small>
    </label>
    <button class="button" id="login-start-btn" type="submit">send code in Slack</button>
  </form>
  <form id="login-verify-form" class="login-form hidden" autocomplete="off">
    <p class="sent" id="login-sent">if that's an admin account, a code is in your Slack DMs now.</p>
    <label class="field">
      <span>6-digit code</span>
      <input class="input code" id="login-code" name="code" inputmode="numeric" pattern="[0-9]{6}" maxlength="6" placeholder="123456" required>
    </label>
    <button class="button" id="login-verify-btn" type="submit">sign in</button>
    <button class="link-btn" id="login-back-btn" type="button">use a different account</button>
  </form>
  <p class="error${errorMessage ? '' : ' hidden'}" id="login-error" role="alert">${errorMessage}</p>
  <div class="foot login-foot">
    <a href="/intro">what is this?</a>
    <a href="/status.json">status</a>
    <a href="https://github.com/JacobNavaratne/xmas-notes">source</a>
    <span>made by <a href="https://jacob.navaratne.uk/">Jacob Navaratne</a> &amp; <a href="https://yershon.dev/">Freddie Yershon</a></span>
    <a href="https://hackclub.slack.com/team/U09A2B4JQ0G">hosted by @wkc</a>
  </div>
</main>
<script src="${assetUrl('public.js')}"></script>
</body>
</html>`
}

function renderIntroPage(): string {
  const copyIcon = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect width="14" height="14" x="8" y="8" rx="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/></svg>`
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>what is christmas notes?</title>
<meta name="description" content="what christmas notes is, how it works, and where to find it.">
<link rel="icon" type="image/png" href="/site/emoji/xmas-notes.png">
<link rel="stylesheet" href="${assetUrl('simple.css')}">
</head>
<body class="intro-page">
<main class="main intro-main">
  <a class="back" href="/">← home</a>
  <img src="/site/emoji/xmas-notes.png" alt="" class="emoji">
  <h1>what is christmas notes?</h1>
  <p class="subtitle">a slack bot for sending christmas notes to your friends in hack club.</p>
  <p class="intro-lede">christmas notes is a slack-contained bot used for sending optionally anon christmas notes to your friends, delivered on christmas day. write a note for anyone in hack club, a reviewer checks it, and on christmas day they get everything at once, at their local midnight.</p>
  <div class="intro-callout">
    <span>write a note in slack with</span>
    <div class="codebox">
      <span>/send-note</span>
      <button type="button" class="copy-btn" data-copy="/send-note" aria-label="Copy command" title="Copy">${copyIcon}</button>
    </div>
    <span>or open the bot's app home, or dm the bot.</span>
  </div>
  <section class="intro-section">
    <h2>how it works</h2>
    <ol class="intro-steps">
      <li><strong>write a note.</strong> use the app home, dm the bot, or run <span class="mono">/send-note</span>. you can @ someone after the command to pre-fill them, and attach up to 3 images (jpg, png, gif or webp, 4 MB each). images are auto-uploaded to the hack club cdn, so anyone with the link can see them.</li>
      <li><strong>a human checks it.</strong> a reviewer approves or rejects the note, and it is logged. it doesn't matter if the note is anon, reviewers can still see who sent it just in case. you can withdraw a note whenever you want, right up to an hour before christmas day.</li>
      <li><strong>it arrives on christmas day.</strong> at local midnight, the bot releases all the notes for that person together, in one go. anon notes don't show who sent them.</li>
    </ol>
  </section>
  <section class="intro-section">
    <h2>good to know</h2>
    <ul class="intro-list">
      <li>notes can be anonymous, and you can opt in or out from the bot's app home.</li>
      <li>if you opted out, you can opt back in from the app home whenever you like.</li>
      <li>the public feed in <a href="https://hackclub.slack.com/archives/C0CQAA62MSB">#xmas-notes</a> shows notes as they are sent (anon ones keep the sender hidden).</li>
    </ul>
  </section>
  <section class="intro-section">
    <h2>links</h2>
    <ul class="intro-links">
      <li><a href="https://hackclub.slack.com/archives/C0CQAA62MSB">#xmas-notes in slack</a><span>the public feed and the place to ask for help</span></li>
      <li><a href="https://hackclub.com/slack/">join the hack club slack</a><span>where the bot lives</span></li>
      <li><a href="/">live stats</a><span>how many notes have been written and approved so far</span></li>
      <li><a href="https://github.com/JacobNavaratne/xmas-notes">source code on github</a><span>made by Jacob Navaratne and Freddie Yershon</span></li>
      <li><a href="/status.json">status</a><span>is the bot up?</span></li>
      <li><a href="https://github.com/heygideon/hugs-bot/">hugs bot by gideon</a><span>the inspiration</span></li>
    </ul>
  </section>
  <div class="foot">
    <a href="/login">admin login</a>
    <a href="/status.json">status</a>
    <a href="https://github.com/JacobNavaratne/xmas-notes">source</a>
    <span>made by <a href="https://jacob.navaratne.uk/">Jacob Navaratne</a> &amp; <a href="https://yershon.dev/">Freddie Yershon</a></span>
    <a href="https://hackclub.slack.com/team/U09A2B4JQ0G">hosted by @wkc</a>
  </div>
</main>
<script src="${assetUrl('public.js')}"></script>
</body>
</html>`
}

function cardCreditFooter(): string {
  return `<footer class="card-credit">Card design by <a href="https://www.trulle123.se/en/home/" target="_blank" rel="noopener">Trulle123</a> · licensed under <a href="https://creativecommons.org/licenses/by-sa/4.0/" target="_blank" rel="noopener">CC BY-SA 4.0</a></footer>`
}

function cardTabContent(): string {
  return `<img src="/site/emoji/xmas-notes.png" alt="" class="emoji">
  <h1>christmas card</h1>
  <p class="subtitle">turn your notes into a printed, folded card.</p>
  <figure class="card-tab-art-wrap">
    <img src="/site/card/card-3d.png" alt="A christmas notes card, open to show example notes, with the red cover beside it" class="card-tab-art">
  </figure>
  <div class="card-tab-action">
    <a class="button card-tab-cta" href="/card/find-slack">open your card maker</a>
    <p class="card-tab-hint">sign in with Hack Club Auth, or use a Slack code as a backup. every generated card gets a public random 4-digit link.</p>
  </div>
  <div class="card-tab-steps">
    <div class="card-tab-step">
      <h2>pick your notes</h2>
      <p>we show every note you received. untick any you don't want on the card, and put the rest in the order you like.</p>
    </div>
    <div class="card-tab-step">
      <h2>choose a style</h2>
      <p>pick the inside colour palette, note layout, text size and whether to show who each note was from.</p>
    </div>
    <div class="card-tab-step">
      <h2>print &amp; share</h2>
      <p>choose A5 or A4, export resolution and optional fold marks, then generate your PDF. the outside has the holiday cover, your name and everyone who sent you a note; inside, your notes fill the double page.</p>
    </div>
  </div>
  <p class="card-tab-credit">card design by <a href="https://www.trulle123.se/en/home/" target="_blank" rel="noopener">Trulle123</a>, licensed under <a href="https://creativecommons.org/licenses/by-sa/4.0/" target="_blank" rel="noopener">CC BY-SA 4.0</a>.</p>`
}

function renderCardFindSlackPage(errorMessage = ''): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>find your notes · christmas notes card</title>
<link rel="icon" type="image/png" href="/site/emoji/xmas-notes.png">
<link rel="stylesheet" href="${assetUrl('simple.css')}">
<link rel="stylesheet" href="${assetUrl('card.css')}">
</head>
<body class="card-page card-find-page">
<main class="card-page-main card-narrow">
  <a class="card-back-link" href="/#card">← about the card</a>
  <section class="card-panel card-auth-panel">
    <img src="/site/emoji/xmas-notes.png" alt="" class="emoji">
    <p class="kicker">your card maker</p>
    <h1>find your notes</h1>
    <p class="card-lede">sign in with your Hack Club account to open the notes you received.</p>
    <div class="login-form oauth-form">
      <a class="button oauth-btn" href="/oauth/start?flow=card">sign in with Hack Club Auth</a>
      <button type="button" class="link-btn oauth-toggle" id="card-slack-toggle">use a Slack code instead</button>
    </div>
    <form id="card-start-form" class="login-form hidden" autocomplete="off">
      <label class="field">
        <span>Slack member ID</span>
        <input class="input" id="card-slack-id" name="slack_id" placeholder="U0123456789" required>
        <small class="hint">In Slack: click your profile → ••• → Copy member ID.</small>
      </label>
      <button class="button" id="card-start-btn" type="submit">send code in Slack</button>
    </form>
    <form id="card-verify-form" class="login-form hidden" autocomplete="off">
      <p class="sent" id="card-sent-note">if that's a Hack Club member, a code is in your Slack DMs now.</p>
      <label class="field">
        <span>6-digit code</span>
        <input class="input code" id="card-code" name="code" inputmode="numeric" pattern="[0-9]{6}" maxlength="6" placeholder="123456" required>
      </label>
      <button class="button" id="card-verify-btn" type="submit">open my card maker</button>
      <button class="link-btn" id="card-back-btn" type="button">use a different Slack ID</button>
    </form>
    <p class="error${errorMessage ? '' : ' hidden'}" id="card-error" role="alert">${errorMessage}</p>
  </section>
  ${cardCreditFooter()}
</main>
<script src="${assetUrl('card.js')}"></script>
</body>
</html>`
}

function renderCardMakerPage(slackId: string): string {
  const styleOptions = Object.entries(CARD_STYLES)
    .map(([id, st]) => `<option value="${id}"${id === 'classic' ? ' selected' : ''}>${st.label}</option>`)
    .join('')
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>your card maker · christmas notes</title>
<link rel="icon" type="image/png" href="/site/emoji/xmas-notes.png">
<link rel="stylesheet" href="${assetUrl('simple.css')}">
<link rel="stylesheet" href="${assetUrl('card.css')}">
</head>
<body class="card-page card-maker-page" data-slack-id="${slackId}">
<main class="card-page-main card-maker-main">
  <header class="card-maker-head">
    <div>
      <img src="/site/emoji/xmas-notes.png" alt="" class="emoji">
      <p class="kicker">your card maker</p>
      <h1>make your christmas card</h1>
      <p class="card-lede">pick the notes you received, adjust the card and choose your print settings.</p>
    </div>
    <div class="card-account">
      <span class="card-account-name" id="card-user-name">signed in</span>
      <button type="button" class="link-btn" id="card-logout-btn">log out</button>
    </div>
  </header>
  <div id="card-loading" class="loading">loading your notes…</div>
  <div id="card-error-page" class="card-panel card-error-page hidden">
    <h2>couldn't load your notes</h2>
    <p id="card-error-page-text" class="muted"></p>
    <a class="button" href="/card/find-slack">sign in again</a>
  </div>
  <div id="card-app" class="hidden">
    <div id="card-history-panel" class="card-panel card-history hidden">
      <div class="card-panel-head"><h2>your generated cards</h2></div>
      <div id="card-history-list" class="card-history-list"></div>
    </div>
    <div class="card-maker-grid">
      <div class="card-controls">
        <section class="card-panel">
          <div class="card-panel-head"><h2>your received notes</h2><span class="card-pill" id="card-selected-count">0 selected</span></div>
          <p class="card-panel-hint">untick any note you don't want on the card. anonymous notes never show who sent them. hit edit on a note to rewrite how it reads on this card — the note itself stays exactly as it was sent.</p>
          <div class="card-note-tools">
            <button type="button" class="btn-mini" id="card-select-all">select all</button>
            <button type="button" class="btn-mini" id="card-select-none">select none</button>
          </div>
          <div id="card-notes-list" class="card-notes-list"></div>
        </section>

        <section class="card-panel">
          <div class="card-panel-head"><h2>choose a style</h2></div>
          <div class="card-fields">
            <label class="field"><span>Inside style</span><select class="input" id="opt-style">${styleOptions}</select></label>
            <label class="field"><span>Note style</span><select class="input" id="opt-notestyle"><option value="classic" selected>classic</option><option value="compact">compact</option><option value="dividers">dividers</option></select></label>
            <label class="field"><span>Text size</span><select class="input" id="opt-textsize"><option value="auto" selected>auto-fit</option><option value="small">small</option><option value="medium">medium</option><option value="large">large</option></select></label>
            <label class="field"><span>Order</span><select class="input" id="opt-order"><option value="newest" selected>newest first</option><option value="oldest">oldest first</option><option value="recipient">by sender</option></select></label>
            <label class="check-row card-check"><input type="checkbox" id="opt-senders" checked><span>show who each note was from</span></label>
          </div>
        </section>

        <section class="card-panel">
          <div class="card-panel-head"><h2>paper &amp; printing</h2></div>
          <div class="card-fields">
            <label class="field"><span>Paper size</span><select class="input" id="opt-paper"><option value="a4" selected>A4 landscape fold</option><option value="a5">A5 landscape fold</option></select></label>
            <label class="field"><span>Export resolution</span><select class="input" id="opt-resolution"><option value="150">150 DPI</option><option value="300" selected>300 DPI</option><option value="600">600 DPI</option></select></label>
            <label class="check-row card-check"><input type="checkbox" id="opt-marks"><span>show fold marks</span></label>
          </div>
        </section>

        <section class="card-panel">
          <div class="card-panel-head"><h2>generate</h2></div>
          <p class="card-panel-hint">create a print-ready PDF with the front/back outside and your notes inside on the double page.</p>
          <div class="card-export-buttons">
            <button type="button" class="button" id="card-generate-btn">generate card</button>
          </div>
          <p id="card-export-message" class="card-export-message hidden" role="status"></p>
          <div id="card-result" class="card-result hidden" role="status"></div>
        </section>
      </div>

      <aside class="card-preview-col">
        <section class="card-panel">
          <div class="card-panel-head"><h2>preview</h2><span class="card-pill" id="card-preview-meta">A4 · classic red</span></div>
          <div id="card-preview" class="card-preview"></div>
          <p class="card-panel-hint">preview is a quick look; the generated PDF has exact print layout and auto-fits all your notes.</p>
        </section>
      </aside>
    </div>
    <div id="card-mobile-bar" class="card-mobile-bar">
      <span class="card-mobile-info"><b id="card-mobile-count">0 notes</b><span id="card-mobile-meta">A4 · classic red</span></span>
      <button type="button" class="btn-mini card-mobile-preview-btn" id="card-mobile-preview-btn">preview</button>
      <button type="button" class="button card-mobile-generate-btn" id="card-mobile-generate-btn">generate</button>
    </div>
    <div id="card-preview-modal" class="card-modal hidden" role="dialog" aria-modal="true" aria-labelledby="card-modal-title">
      <div class="card-modal-card" role="document">
        <div class="card-modal-head">
          <div>
            <p class="card-modal-kicker">preview</p>
            <h2 id="card-modal-title">your card</h2>
          </div>
          <button type="button" class="btn-mini card-modal-close" id="card-preview-close" aria-label="Close preview">close</button>
        </div>
        <div id="card-modal-preview" class="card-preview card-modal-preview"></div>
        <div class="card-modal-actions">
          <button type="button" class="button" id="card-modal-generate">generate card</button>
        </div>
      </div>
    </div>
    <div id="card-toast" class="card-toast hidden" role="status"></div>
  </div>
  ${cardCreditFooter()}
</main>
<script src="${assetUrl('card.js')}"></script>
</body>
</html>`
}

function renderAdminPage(): string {
  const nav: [string, string, string][] = [
    ['overview', 'Overview', '📊'],
    ['notes', 'Notes', '✉️'],
    ['deliveries', 'Deliveries', '🎁'],
    ['cards', 'Cards', '🖨️'],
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
<link rel="stylesheet" href="${assetUrl('styles.css')}">
<link rel="stylesheet" href="${assetUrl('admin-theme.css')}">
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
      <div class="user-chip" id="user-chip"><img class="avatar-img" id="user-avatar" alt=""><div><div class="user-name" id="user-name">—</div><div class="user-role" id="user-role">Admin</div></div></div>
      <button type="button" class="btn btn-ghost btn-sm btn-block" id="logout-btn">Log out</button>
      <div class="admin-credit">made by <a href="https://jacob.navaratne.uk/" target="_blank" rel="noopener">Jacob Navaratne</a> &amp; <a href="https://yershon.dev/" target="_blank" rel="noopener">Freddie Yershon</a><br>hosted by <a href="https://hackclub.slack.com/team/U09A2B4JQ0G" target="_blank" rel="noopener">@wkc</a></div>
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
<script src="${assetUrl('admin.js')}"></script>
</body>
</html>`
}

export async function handleSiteRequest(
  request: Request,
  runtime: OrchardRuntime
): Promise<Response | null> {
  const env = runtime.env
  const url = new URL(request.url)
  const rawPathname = url.pathname
  const pathname = rawPathname.length > 1 ? rawPathname.replace(/\/+$/, '') || '/' : rawPathname
  const method = request.method
  requestCount++

  // CSRF: cookies are SameSite=Lax, which still counts every sibling
  // *.dino.icu site as same-site. A browser POST always carries an Origin
  // header, so a POST whose origin is a different host never gets through.
  // No Origin at all means no browser, and no cookies riding along either.
  // Scoped to paths this router owns: Slack's webhooks are verified by their
  // own signature (see verifySlackSignature) and are never browser requests,
  // so they are exempted on purpose rather than by the accident of Slack
  // never sending an Origin header today.
  if (method === 'POST' && !pathname.startsWith('/slack/') && !originOk(request, url)) {
    return new Response('cross-origin request refused', { status: 403 })
  }

  if (method === 'GET' && pathname === '/favicon.ico') {
    return serveStatic('/site/emoji/xmas-notes.png')
  }
  if (method === 'GET' && pathname.startsWith('/site/')) {
    return serveStatic(pathname)
  }
  if (method === 'POST' && pathname === '/api/auth/start') {
    const body = (await readJsonBody(request)) ?? {}
    return startLogin(env, request, String(body.identity ?? ''))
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
  if (method === 'POST' && pathname === '/api/card/auth/start') {
    const body = (await readJsonBody(request)) ?? {}
    return startCardLogin(env, request, String(body.slackId ?? ''))
  }
  if (method === 'POST' && pathname === '/api/card/auth/verify') {
    const body = (await readJsonBody(request)) ?? {}
    return verifyCardLogin(
      env,
      request,
      url,
      String(body.slackId ?? ''),
      String(body.code ?? '')
    )
  }
  if (method === 'POST' && pathname === '/api/card/auth/logout') {
    const cookies = parseCookies(request.headers.get('cookie'))
    const token = cookies[CARD_COOKIE]
    if (token) {
      await env.DB.prepare('DELETE FROM card_sessions WHERE token_hash = ?1').bind(sha256(token)).run().catch(() => {})
    }
    return json({ ok: true }, 200, {
      'set-cookie': cookieHeader(CARD_COOKIE, '', 0, isHttps(request, url)),
    })
  }
  if (method === 'GET' && pathname === '/api/card/notes') {
    const session = await currentCardSession(env, request)
    if (!session) return json({ ok: false, error: 'Not signed in.' }, 401)
    return cardNotesResponse(env, session)
  }
  if (method === 'POST' && pathname === '/api/card/generate') {
    const session = await currentCardSession(env, request)
    if (!session) return json({ ok: false, error: 'Not signed in.' }, 401)
    const body = await readJsonBody(request)
    if (!body) return json({ ok: false, error: 'Bad request' }, 400)
    return createCardGeneration(env, session, body, request, url)
  }
  if (method === 'GET' && pathname === '/oauth/start') {
    return handleOAuthStart(env, request, url)
  }
  if (method === 'GET' && pathname === '/oauth/callback') {
    return handleOAuthCallback(env, request, url)
  }
  if (method === 'GET' && pathname === '/card') {
    return redirect('/#card')
  }
  if (method === 'GET' && pathname === '/card/find-slack') {
    return html(renderCardFindSlackPage(oauthErrorText(url.searchParams.get('oauth_error'))))
  }
  // A card PDF is addressed by its 128-bit random token alone: not by the
  // maker's Slack id, not by a guessable 4-digit generation number. Tokens
  // that miss are counted per IP, so a prober cycling tokens hits the
  // playful wall instead of a quiet 404 farm.
  const cardTokenMatch = pathname.match(/^\/card\/([a-f0-9]{32})$/)
  if (method === 'GET' && cardTokenMatch) {
    const token = cardTokenMatch[1]
    try {
      const row = await env.DB
        .prepare(
          'SELECT user_id, generation, to_name, options_json, notes_json FROM card_generations WHERE token = ?1'
        )
        .bind(token)
        .first<{ user_id: string; generation: string; to_name: string; options_json: string; notes_json: string }>()
      if (!row) {
        const ip = clientIp(request)
        const misses = await countRateEvent(env, 'card_miss_ip', ip, HOUR_MS)
        if (misses >= CARD_MISSES_PER_IP_PER_HOUR) return agentResponse('page', ip)
        return html('<main class="card-page-main card-narrow"><h1>card not found</h1></main>', 404)
      }
      notifyCardHit(
        env,
        row.user_id,
        row.generation,
        `${url.origin}/card/${token}`,
        request
      )
      let notes: CardNote[] = []
      let options: CardOptions
      try {
        const parsedNotes = JSON.parse(row.notes_json || '[]')
        notes = Array.isArray(parsedNotes) ? parsedNotes : []
      } catch {
        notes = []
      }
      try {
        options = normalizeCardOptions(JSON.parse(row.options_json || '{}'))
      } catch {
        options = normalizeCardOptions({})
      }
      const bytes = await renderCardPdf({ toName: row.to_name, notes, options })
      return new Response(Buffer.from(bytes), {
        status: 200,
        headers: {
          'content-type': 'application/pdf',
          'content-disposition': `inline; filename="xmas-card-${row.generation}.pdf"`,
          'cache-control': 'public, max-age=3600',
          'x-robots-tag': 'noindex',
          ...SECURITY_HEADERS,
        },
      })
    } catch (err) {
      console.error('card pdf failed', String(err))
      return html('<main class="card-page-main card-narrow"><h1>could not open that card</h1></main>', 500)
    }
  }
  const cardMatch = pathname.match(/^\/card\/([A-Za-z0-9]+)$/)
  if (method === 'GET' && cardMatch) {
    const wantedId = cardMatch[1] as string
    const session = await currentCardSession(env, request)
    if (!session || session.userId !== wantedId) return redirect('/card/find-slack')
    return html(renderCardMakerPage(wantedId))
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
    return html(renderLoginPage(oauthErrorText(url.searchParams.get('oauth_error'))))
  }
  if (method === 'GET' && pathname === '/intro') {
    return html(renderIntroPage())
  }
  if (method === 'GET' && pathname === '/admin') {
    const session = await currentSession(env, request)
    if (!session) {
      const teased = await adminProbeGate(env, request, 'page')
      if (teased) return teased
      return redirect('/login?next=/admin')
    }
    return html(renderAdminPage())
  }
  if (pathname.startsWith('/admin/api/')) {
    if (method === 'GET') {
      const session = await currentSession(env, request)
      if (!session) {
        const teased = await adminProbeGate(env, request, 'json')
        if (teased) return teased
        return redirect('/login?next=/admin')
      }
      return handleAdminApi(request, url, env, session)
    }
    if (method === 'POST') {
      const session = await currentSession(env, request)
      if (!session) {
        const teased = await adminProbeGate(env, request, 'json')
        if (teased) return teased
        return json({ ok: false, error: 'Not signed in.' }, 401)
      }
      return handleAdminApi(request, url, env, session)
    }
  }
  return null
}
