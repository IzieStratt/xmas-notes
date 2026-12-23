// Node HTTP entrypoint for Orchard. Adapts Node's req/res to the Worker's
// fetch(Request, Env, ExecutionContext) handler so the whole bot runs
// unchanged on Orchard's container runtime.

import http from 'node:http'
import os from 'node:os'
import { Readable } from 'node:stream'
import worker from '../src/index'
import { createOrchardRuntime } from './env'
import { handleSiteRequest } from './site'
import { setSettings } from '../src/settings'

// Slack payloads and the site's JSON bodies are kilobytes. Nothing this server
// accepts is larger, so a bigger body is refused while it is still arriving
// instead of being buffered whole before anyone checks its size.
const MAX_BODY_BYTES = 2_000_000

class BodyTooLarge extends Error {}

// Treat `/foo/` the same as `/foo` for every route, method and query string.
// This keeps trailing slashes from breaking API/static/PDF links without
// redirecting POST bodies (Slack signs the exact body but not the path).
function normalizeRequestPath(raw: string): string {
  if (!raw) return '/'
  const qIdx = raw.indexOf('?')
  const pathname = qIdx >= 0 ? raw.slice(0, qIdx) : raw
  const query = qIdx >= 0 ? raw.slice(qIdx) : ''
  if (pathname.length <= 1) return pathname + query
  return (pathname.replace(/\/+$/, '') || '/') + query
}

function headerValue(value: string | string[] | undefined): string {
  if (Array.isArray(value)) return value[0] ?? ''
  return value ?? ''
}

function isLocalHost(host: string): boolean {
  const h = host.trim().toLowerCase().replace(/:\d+$/, '')
  if (!h || h === 'localhost' || h === '127.0.0.1' || h.endsWith('.localhost') || h === '::1' || h === '[::1]' || h === '0.0.0.0') return true
  if (h.startsWith('127.')) return true
  // Container/pod short names have no dot (orchard service probes etc.).
  if (!h.includes('.')) return true
  if (/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(h)) return true
  return false
}

function readBody(req: http.IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    req.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        reject(new BodyTooLarge())
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', reject)
  })
}

// Work handed to waitUntil has already been acknowledged to Slack. It is
// tracked so a shutdown (every redeploy) can let it finish instead of
// dropping a note's DM or review card on the floor.
const background = new Set<Promise<unknown>>()
const SHUTDOWN_GRACE_MS = 20_000

function makeContext(): ExecutionContext {
  return {
    waitUntil(promise: Promise<unknown>) {
      const tracked = Promise.resolve(promise)
        .catch((err) => console.error('waitUntil failed', String(err)))
        .finally(() => background.delete(tracked))
      background.add(tracked)
    },
    passThroughOnException() {
      // Node has no fallback origin; swallow so the server keeps running.
    },
  } as unknown as ExecutionContext
}

async function main(): Promise<void> {
  const runtime = await createOrchardRuntime()
  // Stamp this deployment boot so the cron can post one short Orchard
  // deployment line in the review channel (pod, Node version, Postgres size).
  await setSettings(runtime.env.DB, {
    orchard_boot_at: new Date().toISOString(),
    orchard_boot_pod: os.hostname(),
    orchard_boot_node: process.version,
  }).catch((err) => console.error('orchard boot marker failed', String(err)))
  const port = Number(process.env.PORT ?? 3000)

  const server = http.createServer(async (req, res) => {
    try {
      const host =
        headerValue(req.headers['x-forwarded-host'] as string | string[] | undefined) ||
        headerValue(req.headers.host) ||
        'localhost'
      let clientProto = (
        headerValue(req.headers['x-forwarded-proto'] as string | string[] | undefined).split(',')[0] ?? ''
      )
        .trim()
        .toLowerCase()
      if (!clientProto && (req.socket as { encrypted?: boolean }).encrypted) clientProto = 'https'
      if (!clientProto) {
        const cfVisitor = headerValue(req.headers['cf-visitor'] as string | string[] | undefined)
        if (cfVisitor) {
          try {
            const parsed = JSON.parse(cfVisitor) as { scheme?: unknown }
            if (parsed && typeof parsed.scheme === 'string') clientProto = parsed.scheme.toLowerCase()
          } catch {}
        }
      }
      const requestPath = normalizeRequestPath(req.url ?? '/')
      // Enforce https on public hosts (loopback/internal requests stay http).
      if (clientProto === 'http' && !isLocalHost(host)) {
        res.writeHead(308, {
          location: `https://${host}${requestPath}`,
          'cache-control': 'no-store',
          'strict-transport-security': 'max-age=31536000; includeSubDomains',
        })
        res.end()
        return
      }
      const proto = clientProto || (isLocalHost(host) ? 'http' : 'https')
      const url = `${proto}://${host}${requestPath}`
      const headers = new Headers()
      for (const [key, value] of Object.entries(req.headers)) {
        if (value === undefined) continue
        headers.set(key, Array.isArray(value) ? value.join(', ') : value)
      }
      const method = req.method ?? 'GET'
      let body: Buffer | undefined
      if (method !== 'GET' && method !== 'HEAD') body = await readBody(req)
      const request = new Request(url, {
        method,
        headers,
        body: body && body.length > 0 ? body : undefined,
      })
      const response =
        (await handleSiteRequest(request, runtime)) ?? (await worker.fetch(request, runtime.env, makeContext()))
      const outHeaders: Record<string, string | string[]> = {}
      const h = response.headers as Headers & { getSetCookie?: () => string[] }
      const setCookies = typeof h.getSetCookie === 'function' ? h.getSetCookie() : []
      response.headers.forEach((value, key) => {
        if (key.toLowerCase() === 'set-cookie') return
        outHeaders[key] = value
      })
      if (setCookies.length > 0) outHeaders['set-cookie'] = setCookies
      else if (response.headers.get('set-cookie')) outHeaders['set-cookie'] = response.headers.get('set-cookie') as string
      if (!isLocalHost(host) && !outHeaders['strict-transport-security']) {
        outHeaders['strict-transport-security'] = 'max-age=31536000; includeSubDomains'
      }
      res.writeHead(response.status, outHeaders)
      if (!response.body) {
        res.end()
        return
      }
      // Stream the response through so large downloads (backups) do not sit
      // in memory twice. Small responses go through the same path.
      const stream = Readable.fromWeb(response.body as unknown as never)
      stream.on('error', (err) => {
        console.error('response stream failed', String(err))
        res.destroy()
      })
      res.on('close', () => stream.destroy())
      stream.pipe(res)
    } catch (err) {
      if (err instanceof BodyTooLarge) {
        if (!res.headersSent) {
          res.writeHead(413, { 'content-type': 'text/plain; charset=utf-8', connection: 'close' })
        }
        res.end('payload too large')
        return
      }
      console.error('http request failed', String(err))
      if (!res.headersSent) res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' })
      res.end('server error')
    }
  })

  server.listen(port, '0.0.0.0', () => {
    console.log(`xmas-notes orchard server listening on :${port}`)
  })

  let stopping = false
  const shutdown = async () => {
    if (stopping) return
    stopping = true
    // Stop taking requests, then give acknowledged background work a bounded
    // time to finish before the database pool goes away underneath it.
    server.close()
    const deadline = Date.now() + SHUTDOWN_GRACE_MS
    while (background.size > 0 && Date.now() < deadline) {
      await Promise.race([
        Promise.allSettled([...background]),
        new Promise((resolve) => setTimeout(resolve, 250)),
      ])
    }
    if (background.size > 0) console.error(`shutdown: ${background.size} background task(s) abandoned`)
    await runtime.close().catch(() => {})
    process.exit(0)
  }
  process.on('SIGTERM', shutdown)
  process.on('SIGINT', shutdown)
}

main().catch((err) => {
  console.error('orchard server failed to start', String(err))
  process.exit(1)
})
