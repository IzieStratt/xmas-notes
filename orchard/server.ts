// Node HTTP entrypoint for Orchard. Adapts Node's req/res to the Worker's
// fetch(Request, Env, ExecutionContext) handler so the whole bot runs
// unchanged on Orchard's container runtime.

import http from 'node:http'
import { Readable } from 'node:stream'
import worker from '../src/index'
import { createOrchardRuntime } from './env'
import { handleSiteRequest } from './site'

function readBody(req: http.IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', reject)
  })
}

function makeContext(): ExecutionContext {
  return {
    waitUntil(promise: Promise<unknown>) {
      Promise.resolve(promise).catch((err) => console.error('waitUntil failed', String(err)))
    },
    passThroughOnException() {
      // Node has no fallback origin; swallow so the server keeps running.
    },
  } as unknown as ExecutionContext
}

async function main(): Promise<void> {
  const runtime = await createOrchardRuntime()
  const port = Number(process.env.PORT ?? 3000)

  const server = http.createServer(async (req, res) => {
    try {
      const host = (req.headers['x-forwarded-host'] as string | undefined) ?? req.headers.host ?? 'localhost'
      const proto = (req.headers['x-forwarded-proto'] as string | undefined) ?? 'http'
      const url = `${proto}://${host}${req.url ?? '/'}`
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
      const outHeaders: Record<string, string> = {}
      response.headers.forEach((value, key) => {
        outHeaders[key] = value
      })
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
      console.error('http request failed', String(err))
      if (!res.headersSent) res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' })
      res.end('server error')
    }
  })

  server.listen(port, '0.0.0.0', () => {
    console.log(`xmas-notes orchard server listening on :${port}`)
  })

  const shutdown = async () => {
    server.close()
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
