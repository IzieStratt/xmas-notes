// POST /slack/commands: `/send-note` opens the write modal, with the
// recipient pre-filled when the command carried a user.

import type { Env } from './config'
import { logDebug } from './debug'
import { openWriteModal } from './flow-send'
import { submissionsGate } from './home'
import { M, fmt } from './messages'
import { ensurePerson } from './people'
import { parseSlashRecipient } from './slash'
import { resolveRecipientFast } from './users'

const JSON_HEADERS = { 'content-type': 'application/json; charset=utf-8' }

function ephemeral(text: string): Response {
  return new Response(JSON.stringify({ response_type: 'ephemeral', text }), {
    headers: JSON_HEADERS,
  })
}

export async function handleSlashCommand(
  env: Env,
  params: URLSearchParams,
  ctx: ExecutionContext
): Promise<Response> {
  const userId = params.get('user_id') ?? ''
  const triggerId = params.get('trigger_id') ?? ''
  if (!userId || !triggerId) return ephemeral(M.slashRetry)

  const { person } = await ensurePerson(env.DB, userId)
  const gate = await submissionsGate(env, person)
  if (!gate.open) return ephemeral(gate.reason)

  // Slack's slash-command deadline is 3 seconds. A picked mention arrives as
  // <@U…> and is instant; a typed "@name" gets one fast users page (0.6s,
  // cached). If that misses, the modal still opens and an ephemeral line says
  // to use the picker - never a silent no-op and never operation_timeout.
  const text = (params.get('text') ?? '').trim()
  let recipient: string | undefined = parseSlashRecipient(text)
  let notFound: string | null = null
  if (!recipient && text !== '') {
    const timeout = new Promise<null>((resolve) => setTimeout(() => resolve(null), 1000))
    recipient = (await Promise.race([resolveRecipientFast(env, text), timeout])) ?? undefined
    if (!recipient) notFound = text
  }

  ctx.waitUntil(
    (async () => {
      await logDebug(env.DB, 'slash command', `text=${text.length}ch rec=${recipient ? 'yes' : 'no'}`)
      try {
        await openWriteModal(env, userId, triggerId, recipient)
      } catch (err) {
        console.error('slash command failed', String(err))
      }
    })()
  )
  if (notFound) return ephemeral(fmt(M.slashNotFound, { name: notFound }))
  return new Response('', { status: 200 })
}
