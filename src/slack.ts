// Plain fetch to https://slack.com/api/<method>. No SDK.
// Errors carry the method and the Slack error code only: never a payload,
// because payloads can contain note bodies.

import type { Env } from './config'
import { logDebug } from './debug'

export class SlackApiError extends Error {
  constructor(
    readonly method: string,
    readonly slackError: string,
    // Set when Slack answered 429: the number of seconds it asked us to wait.
    readonly retryAfter?: number
  ) {
    super(`slack ${method}: ${slackError}`)
    this.name = 'SlackApiError'
  }
}

async function read(method: string, _token: string, res: Response): Promise<any> {
  if (!res.ok) {
    const retryAfter = Number(res.headers.get('retry-after') ?? '')
    throw new SlackApiError(
      method,
      `http_${res.status}`,
      Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : undefined
    )
  }
  const data = (await res.json()) as { ok?: boolean; error?: string }
  if (!data.ok) throw new SlackApiError(method, String(data.error ?? 'unknown_error'))
  return data
}

const RETRY_LIMIT = 3
const RETRY_MAX_WAIT_S = 4

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

// Slack answers HTTP 429 with Retry-After when a channel takes messages or
// edits faster than its limit. A short retry rides out the normal per-channel
// throttle (approvals arriving in a burst, a digest refresh); a long wait is
// handed back to the caller so a waitUntil cannot be pinned open.
async function fetchWithRetry(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(input, init)
    if (res.status !== 429 || attempt >= RETRY_LIMIT) return res
    const retryAfter = Number(res.headers.get('retry-after') ?? '')
    const wait = Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : 1
    if (wait > RETRY_MAX_WAIT_S) return res
    await sleep(wait * 1000)
  }
}

async function call(method: string, token: string, body: Record<string, unknown>): Promise<any> {
  const res = await fetchWithRetry(`https://slack.com/api/${method}`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json; charset=utf-8',
    },
    body: JSON.stringify(body),
  })
  return read(method, token, res)
}

// Some Slack methods are GET-only; sending them a JSON POST body answers
// `invalid_arguments`, which is how the reviewer membership check was silently
// failing for every non-admin reviewer.
export async function apiGet(
  env: Env,
  method: string,
  params: Record<string, string | number | undefined> = {}
): Promise<any> {
  const url = new URL(`https://slack.com/api/${method}`)
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) url.searchParams.set(key, String(value))
  }
  const res = await fetchWithRetry(url, {
    headers: { authorization: `Bearer ${env.SLACK_BOT_TOKEN}` },
  })
  return read(method, env.SLACK_BOT_TOKEN, res)
}

export function api(env: Env, method: string, body: Record<string, unknown>): Promise<any> {
  return call(method, env.SLACK_BOT_TOKEN, body)
}

export async function postMessage(
  env: Env,
  msg: {
    channel: string
    text?: string
    blocks?: Record<string, unknown>[]
    thread_ts?: string
    reply_broadcast?: boolean
    unfurl_links?: boolean
    unfurl_media?: boolean
  }
): Promise<string> {
  const data = await call('chat.postMessage', env.SLACK_BOT_TOKEN, {
    ...msg,
    unfurl_links: false,
    unfurl_media: false,
  })
  return data.ts as string
}

export async function updateMessage(
  env: Env,
  channel: string,
  ts: string,
  msg: { text?: string; blocks?: Record<string, unknown>[] }
): Promise<void> {
  await call('chat.update', env.SLACK_BOT_TOKEN, { channel, ts, ...msg })
}

export async function deleteMessage(env: Env, channel: string, ts: string): Promise<void> {
  await call('chat.delete', env.SLACK_BOT_TOKEN, { channel, ts })
}

export async function openDm(env: Env, userId: string): Promise<string> {
  const data = await call('conversations.open', env.SLACK_BOT_TOKEN, { users: [userId] })
  return data.channel.id as string
}

export async function publishHome(
  env: Env,
  userId: string,
  blocks: Record<string, unknown>[]
): Promise<void> {
  await call('views.publish', env.SLACK_BOT_TOKEN, { user_id: userId, view: { type: 'home', blocks } })
}

// Slack refuses views.open without the trigger_id (or interactivity_pointer)
// from the click that asked for the modal, so it is threaded from the payload
// through every open*Modal helper into here.
export async function openView(
  env: Env,
  userId: string,
  view: Record<string, unknown>,
  triggerId?: string
): Promise<void> {
  const body: Record<string, unknown> = { user_id: userId, view }
  if (triggerId) body.trigger_id = triggerId
  const title = (view.title as { text?: string } | undefined)?.text ?? String(view.callback_id ?? '')
  const started = Date.now()
  try {
    await call('views.open', env.SLACK_BOT_TOKEN, body)
    await logDebug(
      env.DB,
      'views.open ok',
      `${title} trigger=${triggerId ? 'yes' : 'no'} ${Date.now() - started}ms`
    )
  } catch (err) {
    await logDebug(
      env.DB,
      'views.open failed',
      `${title} trigger=${triggerId ? 'yes' : 'no'} ${Date.now() - started}ms ${String(err)}`
    )
    throw err
  }
}

export async function updateView(
  env: Env,
  viewId: string,
  view: Record<string, unknown>
): Promise<void> {
  await call('views.update', env.SLACK_BOT_TOKEN, { view_id: viewId, view })
}

// Replace a canvas's whole document. Needs canvases:write.
export async function editCanvas(env: Env, canvasId: string, markdown: string): Promise<void> {
  await call('canvases.edit', env.SLACK_BOT_TOKEN, {
    canvas_id: canvasId,
    changes: [{ operation: 'replace', document_content: { type: 'markdown', markdown } }],
  })
}

// A Slack Canvas, used for the admin stats board. Needs canvases:write.
export async function createCanvas(env: Env, title: string, markdown: string): Promise<string> {
  const data = await call('canvases.create', env.SLACK_BOT_TOKEN, {
    title,
    document_content: { type: 'markdown', markdown },
  })
  return data.canvas_id as string
}

export async function addPin(env: Env, channel: string, ts: string): Promise<void> {
  // pins.add wants the message's `timestamp`, not `ts`.
  await call('pins.add', env.SLACK_BOT_TOKEN, { channel, timestamp: ts })
}

export async function postEphemeral(
  env: Env,
  channel: string,
  userId: string,
  text: string
): Promise<void> {
  await call('chat.postEphemeral', env.SLACK_BOT_TOKEN, { channel, user: userId, text })
}

export async function inviteToChannel(
  env: Env,
  channel: string,
  userId: string
): Promise<void> {
  await call('conversations.invite', env.SLACK_BOT_TOKEN, { channel, users: userId })
}

export async function kickFromChannel(
  env: Env,
  channel: string,
  userId: string
): Promise<void> {
  await call('conversations.kick', env.SLACK_BOT_TOKEN, { channel, user: userId })
}
