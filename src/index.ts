// xmas notes: GET / health text, POST /slack/events, POST /slack/interactivity,
// plus scheduled. Every request is verified before any JSON parsing, and all
// Slack work goes through ctx.waitUntil so we acknowledge in under 3 seconds.

import { parseSlackBody } from './body'
import { BULK_TEMPLATE_CSV } from './bulk'
import { handleSlashCommand } from './slash-command'
import type { Env } from './config'
import { runCron } from './cron'
import { handleEvent } from './events'
import { handleInteractivity } from './interactivity'
import { getImageUrl } from './images'
import { M } from './messages'
import { verifySlackSignature } from './verify'

const JSON_HEADERS = { 'content-type': 'application/json; charset=utf-8' }
// Slack payloads are kilobytes. Anything far larger is not Slack, and reading
// it into memory to find that out is the attack.
const MAX_BODY_BYTES = 1_000_000

async function verifyRequest(request: Request, env: Env, raw: string): Promise<boolean> {
  return verifySlackSignature(
    env.SLACK_SIGNING_SECRET,
    request.headers.get('x-slack-signature'),
    request.headers.get('x-slack-request-timestamp'),
    raw
  )
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url)

    if (request.method === 'GET' && url.pathname === '/') {
      // A health check that cannot fail is not a health check: touch D1 so a
      // monitor (and anyone opening the URL) sees a real 503 when the bot's
      // database is gone.
      try {
        await env.DB.prepare('SELECT 1').first()
      } catch {
        return new Response('database unavailable', {
          status: 503,
          headers: { 'content-type': 'text/plain; charset=utf-8' },
        })
      }
      return new Response(M.health, {
        headers: { 'content-type': 'text/plain; charset=utf-8' },
      })
    }

    // Machine-readable status for a shields.io endpoint badge: the same D1
    // check as `/`, in JSON.
    if (request.method === 'GET' && url.pathname === '/bulk-template.csv') {
      return new Response(BULK_TEMPLATE_CSV, {
        headers: {
          'content-type': 'text/csv; charset=utf-8',
          'content-disposition': 'attachment; filename="bulk-notes-template.csv"',
          'cache-control': 'no-store',
        },
      })
    }

    if (request.method === 'GET' && url.pathname === '/status.json') {
      let ok = true
      try {
        await env.DB.prepare('SELECT 1').first()
      } catch {
        ok = false
      }
      return new Response(
        JSON.stringify({
          schemaVersion: 1,
          label: 'bot',
          message: ok ? 'up' : 'db down',
          color: ok ? 'brightgreen' : 'red',
        }),
        {
          headers: {
            'content-type': 'application/json; charset=utf-8',
            'cache-control': 'no-store',
            'access-control-allow-origin': '*',
          },
        }
      )
    }

    // Attached images live on the Hack Club CDN now. Old /img/<id> links
    // (there are none in the wild) just redirect to the stored CDN url.
    if (request.method === 'GET' && url.pathname.startsWith('/img/')) {
      const id = url.pathname.slice('/img/'.length)
      if (!/^[a-f0-9-]{24,64}$/.test(id)) return new Response('not found', { status: 404 })
      let target: string | null
      try {
        target = await getImageUrl(env, id)
      } catch {
        return new Response('database unavailable', { status: 503 })
      }
      if (!target) return new Response('not found', { status: 404 })
      return new Response(null, {
        status: 302,
        headers: { location: target, 'cache-control': 'no-store' },
      })
    }

    // Temporary signed audit route: launch-critical state for a health check.
    if (request.method === 'POST' && url.pathname === '/internal/audit-info') {
      const raw = await request.text()
      if (!(await verifyRequest(request, env, raw))) {
        return new Response('invalid signature', { status: 401 })
      }
      const statuses = await env.DB.prepare('SELECT status, COUNT(*) AS n FROM notes GROUP BY status').all()
      const approvedRecipients = await env.DB.prepare("SELECT COUNT(DISTINCT recipient_id) AS n FROM notes WHERE status = 'approved'").first()
      const scheduledRecipients = await env.DB.prepare("SELECT COUNT(DISTINCT recipient_id) AS n FROM notes WHERE status = 'approved' AND send_at IS NOT NULL").first()
      const tzCount = await env.DB.prepare('SELECT COUNT(*) AS n FROM user_tz').first()
      const tzMissing = await env.DB.prepare("SELECT COUNT(DISTINCT n.recipient_id) AS n FROM notes n WHERE n.status = 'approved' AND NOT EXISTS (SELECT 1 FROM user_tz t WHERE t.user_id = n.recipient_id)").first()
      const tzGroups = await env.DB.prepare('SELECT tz, COUNT(*) AS n FROM user_tz GROUP BY tz ORDER BY n DESC').all()
      const people = await env.DB.prepare('SELECT SUM(opted_out) AS opted_out, SUM(banned) AS banned FROM people').first()
      const settings = await env.DB.prepare("SELECT key, value FROM settings WHERE key IN ('review_close','submissions_open','submissions_close','submissions_paused','allow_anonymous','allow_withdraw','demo_on','last_deploy','milestone_last')").all()
      return new Response(JSON.stringify({ statuses: statuses.results, approvedRecipients, scheduledRecipients, tzCount, tzMissing, tzGroups: tzGroups.results, people, settings: settings.results }), { headers: JSON_HEADERS })
    }

    // Slash commands post a plain form, not the JSON payload envelope.
    if (request.method === 'POST' && url.pathname === '/slack/commands') {
      const raw = await request.text()
      if (!(await verifyRequest(request, env, raw))) {
        return new Response('invalid signature', { status: 401 })
      }
      return handleSlashCommand(env, new URLSearchParams(raw), ctx)
    }

    if (
      request.method === 'POST' &&
      (url.pathname === '/slack/events' || url.pathname === '/slack/interactivity')
    ) {
      const declared = Number(request.headers.get('content-length') ?? '0')
      if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
        return new Response('payload too large', { status: 413 })
      }
      const raw = await request.text()
      if (raw.length > MAX_BODY_BYTES) return new Response('payload too large', { status: 413 })
      if (!(await verifyRequest(request, env, raw))) {
        return new Response('invalid signature', { status: 401 })
      }
      let payload: any
      try {
        payload = parseSlackBody(raw, request.headers.get('content-type'))
      } catch {
        return new Response('bad json', { status: 400 })
      }

      if (url.pathname === '/slack/events') {
        if (payload.type === 'url_verification') {
          return new Response(JSON.stringify({ challenge: payload.challenge }), {
            headers: JSON_HEADERS,
          })
        }
        ctx.waitUntil(
          handleEvent(env, payload).catch((err) => console.error('event failed', String(err)))
        )
        return new Response('ok')
      }

      const result = await handleInteractivity(env, payload, ctx)
      return new Response(JSON.stringify(result), { headers: JSON_HEADERS })
    }

    return new Response('not found', { status: 404 })
  },

  async scheduled(_event: ScheduledEvent, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(runCron(env).catch((err) => console.error('cron failed', String(err))))
  },
}
