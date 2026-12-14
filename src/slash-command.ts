// POST /slack/commands: `/send-note` opens the write modal, with the
// recipient pre-filled when the command carried a user.

import type { Env } from './config'
import { logDebug } from './debug'
import { openWriteModal } from './flow-send'
import { submissionsGate } from './home'
import { M } from './messages'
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

  // Slack's slash-command deadline is 3 seconds. Answer at once and open the
  // modal from waitUntil; a mention is immediate, a typed "@name" gets 1.5s
  // (one cached users page) and falls back to an empty picker rather than
  // risking operation_timeout.
  const text = (params.get('text') ?? '').trim()
  ctx.waitUntil(
    (async () => {
      let recipient: string | undefined = parseSlashRecipient(text)
      if (!recipient && text !== '') {
        const timeout = new Promise<null>((resolve) => setTimeout(() => resolve(null), 1500))
        recipient = (await Promise.race([resolveRecipientFast(env, text), timeout])) ?? undefined
      }
      await logDebug(env.DB, 'slash command', `text=${text.length}ch rec=${recipient ? 'yes' : 'no'}`)
      try {
        await openWriteModal(env, userId, triggerId, recipient)
      } catch (err) {
        console.error('slash command failed', String(err))
      }
    })()
  )
  return new Response('', { status: 200 })
}
