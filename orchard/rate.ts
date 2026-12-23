// Rate limits for the guessable and floodable endpoints, logged in the
// rate_events table so every isolate shares the same counts.
//
// Two different doors get guarded here:
//  - sign-in codes: a per-user daily cap (so a prankster cannot flood a
//    victim's DMs with codes) and a per-IP daily cap on both sends and
//    failed guesses (so brute force dies long before its birthday).
//  - card PDFs: the URL now carries a 128-bit token, but a client that
//    misses it over and over is probing, so repeated misses get capped too.
//
// When a per-IP cap trips, the response is a playful 429 rather than a bare
// error: an automated prober sees a wall, a real person sees a joke. The
// detection is only ever "this address hit the cap", never user-agent
// sniffing, so an unusual browser can never be mistaken for a bot.

import type { Env } from '../src/config'
import { nowIso } from '../src/config'

// Limits. Generous on purpose: a family on one shared Wi-Fi must never trip
// a per-IP cap by using the site normally.
export const CODES_PER_USER_PER_DAY = 5
export const CODES_PER_IP_PER_DAY = 20
export const FAILED_CODES_PER_IP_PER_DAY = 30
export const CARD_MISSES_PER_IP_PER_HOUR = 60

// Records one event and returns the count inside the window, including it.
// Old rows are swept as a side effect so the table stays small without a
// cron of its own.
export async function countRateEvent(
  env: Env,
  kind: string,
  key: string,
  windowMs: number
): Promise<number> {
  const since = new Date(Date.now() - windowMs).toISOString()
  const cutoff = new Date(Date.now() - 2 * 86400_000).toISOString()
  await env.DB.prepare('DELETE FROM rate_events WHERE created_at < ?1').bind(cutoff).run()
  await env.DB
    .prepare('INSERT INTO rate_events (kind, key, created_at) VALUES (?1, ?2, ?3)')
    .bind(kind, key, nowIso())
    .run()
  const row = await env.DB
    .prepare('SELECT COUNT(*) AS n FROM rate_events WHERE kind = ?1 AND key = ?2 AND created_at >= ?3')
    .bind(kind, key, since)
    .first<{ n: number }>()
  return Number(row?.n ?? 0)
}

export async function rateCount(env: Env, kind: string, key: string, windowMs: number): Promise<number> {
  const since = new Date(Date.now() - windowMs).toISOString()
  const row = await env.DB
    .prepare('SELECT COUNT(*) AS n FROM rate_events WHERE kind = ?1 AND key = ?2 AND created_at >= ?3')
    .bind(kind, key, since)
    .first<{ n: number }>()
  return Number(row?.n ?? 0)
}

export const DAY_MS = 24 * 3600_000
export const HOUR_MS = 3600_000

// A rate limit that tripped means automation, so the answer gets a little
// personality. Harmless and information-free: it never says what was wrong
// or who the caller is.
const AGENT_LINES = [
  '🛷 whoa, easy there. that was a lot of tries for one evening — the elves have closed this door until tomorrow.',
  '🍪 this is a christmas door, not a candy-dispensing machine. take a break and come back tomorrow.',
  '🤖 detecting… naughtiness? ho ho ho. the door stays shut for a while. real humans get it back tomorrow.',
  '❄️ even santa checks his list twice, not six hundred times a minute. come back tomorrow.',
]

export function agentResponse(kind: 'page' | 'json', seed?: string): Response {
  const pick =
    AGENT_LINES[
      Math.abs(hash(seed ?? String(Date.now() >> 12))) % AGENT_LINES.length
    ]
  if (kind === 'json') {
    return new Response(JSON.stringify({ ok: false, error: pick }), {
      status: 429,
      headers: { 'content-type': 'application/json; charset=utf-8', 'retry-after': '3600' },
    })
  }
  return new Response(
    `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>ho ho hold on · christmas notes</title>
<link rel="icon" type="image/png" href="/site/emoji/xmas-notes.png">
<style>
  body { font-family: ui-sans-serif, system-ui, sans-serif; background: #14101b; color: #f4f0e6;
         min-height: 90vh; display: grid; place-items: center; margin: 0; }
  main { max-width: 30rem; padding: 2rem; text-align: center; line-height: 1.6; }
  p.big { font-size: 1.15rem; }
  small { color: #9d97ad; }
</style>
</head>
<body><main>
<p class="big">${pick}</p>
<p><small>(error 429 — too many requests. nothing is broken; try again tomorrow.)</small></p>
</main></body>
</html>`,
    {
      status: 429,
      headers: { 'content-type': 'text/html; charset=utf-8', 'retry-after': '3600' },
    }
  )
}

function hash(s: string): number {
  let h = 2166136261
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return h | 0
}
