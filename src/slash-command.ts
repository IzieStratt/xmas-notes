// POST /slack/commands: `/send-note` opens the write modal, with the
// recipient pre-filled when the command carried a user.

import type { Env } from './config'
import { openWriteModal } from './flow-send'
import { submissionsGate } from './home'
import { M } from './messages'
import { ensurePerson } from './people'
import { parseSlashRecipient } from './slash'
import { resolveRecipient } from './users'

const JSON_HEADERS = { 'content-type': 'application/json; charset=utf-8' }

function ephemeral(text: string): Response {
  return new Response(JSON.stringify({ response_type: 'ephemeral', text }), {
    headers: JSON_HEADERS,
  })
}

export async function handleSlashCommand(
  env: Env,
  params: URLSearchParams,
  _ctx: ExecutionContext
): Promise<Response> {
  const userId = params.get('user_id') ?? ''
  const triggerId = params.get('trigger_id') ?? ''
  if (!userId || !triggerId) return ephemeral(M.slashRetry)

  const { person } = await ensurePerson(env.DB, userId)
  const gate = await submissionsGate(env, person)
  if (!gate.open) return ephemeral(gate.reason)

  // Slack sends a picked mention as <@U…>, but a typed "@name" arrives as
  // plain text: resolve it like the old free-text recipient field did.
  const text = (params.get('text') ?? '').trim()
  let recipient: string | undefined = parseSlashRecipient(text)
  if (!recipient && text !== '') {
    recipient = (await resolveRecipient(env, text).catch(() => null)) ?? undefined
  }

  try {
    await openWriteModal(env, userId, triggerId, recipient)
  } catch (err) {
    console.error('slash command failed', String(err))
    return ephemeral(M.slashRetry)
  }
  return new Response('', { status: 200 })
}
