// Admin channel ping: one announcement from the bot to the public channel
// (#xmas-notes), with a configurable @ping format. Shared by the App Home
// admin panel and the web dashboard, so both surfaces post exactly the same
// way and save the same settings.

import type { Env } from './config'
import { input, modal, plainTextInput, staticSelect, type Block } from './blocks'
import { M, fmt } from './messages'
import { ensurePerson } from './people'
import { isAdmin } from './roles'
import { allSettings, setSettings } from './settings'
import { postMessage } from './slack'
import { writeAudit } from './audit'

export type PingMention = '' | 'channel' | 'here'
export type PingStyle = 'inline' | 'separate'

export interface PingOptions {
  message: string
  mention: PingMention
  style: PingStyle
  threadEmoji: boolean
}

// Slack's plain text posts read fine far past this, but a cap keeps a ping
// from turning into a wall: the same ceiling notes carry.
export const PING_MAX_LENGTH = 2000

// The Slack broadcast token for each mention choice. Empty means no @ping:
// the message posts on its own.
function mentionToken(mention: PingMention): string {
  if (mention === 'channel') return '<!channel>'
  if (mention === 'here') return '<!here>'
  return ''
}

// The messages to post, in order. Inline puts the @ping at the end of the
// message text; separate posts it as its own message right after. The
// :thread: emoji, when on, comes last so the announcement visibly ends
// before thread replies start.
export function composePing(options: PingOptions): string[] {
  const texts: string[] = []
  const token = mentionToken(options.mention)
  if (token && options.style === 'inline') {
    texts.push(`${options.message}\n\n${token}`)
  } else {
    texts.push(options.message)
  }
  if (token && options.style === 'separate') texts.push(token)
  if (options.threadEmoji) texts.push(':thread:')
  return texts
}

export type ParsedPing = { options: PingOptions } | { error: string }

// Accepts the raw field values from either surface (modal state or the
// dashboard's JSON body) and validates them in one place.
export function parsePing(raw: {
  message: unknown
  mention: unknown
  style: unknown
  threadEmoji: unknown
}): ParsedPing {
  const message = String(raw.message ?? '').trim()
  if (!message) return { error: M.pingErrEmpty }
  if (message.length > PING_MAX_LENGTH) {
    return { error: fmt(M.pingErrTooLong, { max: PING_MAX_LENGTH }) }
  }
  const mention = String(raw.mention ?? 'channel')
  if (!['', 'channel', 'here'].includes(mention)) return { error: M.pingErrMention }
  const style = String(raw.style ?? 'inline')
  if (!['inline', 'separate'].includes(style)) return { error: M.pingErrStyle }
  const threadEmoji =
    raw.threadEmoji === true || raw.threadEmoji === '1' || raw.threadEmoji === 'on'
  return {
    options: {
      message,
      mention: mention as PingMention,
      style: style as PingStyle,
      threadEmoji,
    },
  }
}

// Posts the ping to the public channel and records the chosen format as the
// new defaults, so the next ping (and the settings forms) start from it.
export async function sendAdminPing(env: Env, actorId: string, options: PingOptions) {
  const channel = env.HELP_CHANNEL_ID
  const texts = composePing(options)
  for (const text of texts) {
    await postMessage(env, { channel, text })
  }
  await setSettings(env.DB, {
    ping_mention: options.mention,
    ping_style: options.style,
    ping_thread_emoji: options.threadEmoji ? '1' : '0',
  })
  await writeAudit(
    env.DB,
    actorId,
    'ping',
    channel,
    texts.length === 1 ? 'one message' : `${texts.length} messages`
  )
  return { channel, messages: texts }
}

// The saved ping format, for prefilling both forms.
export async function pingDefaults(env: Env): Promise<PingOptions> {
  const s = await allSettings(env.DB)
  const mention = ['channel', 'here'].includes(s.ping_mention ?? '')
    ? (s.ping_mention as PingMention)
    : 'channel'
  const style = s.ping_style === 'separate' ? 'separate' : 'inline'
  return {
    message: '',
    mention,
    style,
    threadEmoji: s.ping_thread_emoji === '1',
  }
}

// The App Home admin panel's ping form: the message, then the three format
// choices, prefilled from the saved settings.
export async function adminPingModal(env: Env): Promise<Record<string, unknown>> {
  const d = await pingDefaults(env)
  return modal({
    callback_id: 'admin_ping',
    title: M.pingModalTitle,
    submit: M.pingSend,
    close: M.cancel,
    blocks: [
      input({
        block_id: 'block_ping_message',
        label: M.pingMessageLabel,
        hint: M.pingIntro,
        element: plainTextInput({ action_id: 'message', multiline: true, max_length: PING_MAX_LENGTH }),
      }),
      selectBlock('block_ping_mention', M.pingMentionLabel, 'mention', [
        { text: M.pingMentionNone, value: '' },
        { text: M.pingMentionChannel, value: 'channel' },
        { text: M.pingMentionHere, value: 'here' },
      ], d.mention),
      selectBlock('block_ping_style', M.pingStyleLabel, 'style', [
        { text: M.pingStyleInline, value: 'inline' },
        { text: M.pingStyleSeparate, value: 'separate' },
      ], d.style),
      selectBlock('block_ping_emoji', M.pingEmojiLabel, 'emoji', [
        { text: M.pingEmojiOff, value: '0' },
        { text: M.pingEmojiOn, value: '1' },
      ], d.threadEmoji ? '1' : '0'),
    ],
  })
}

function selectBlock(
  blockId: string,
  label: string,
  actionId: string,
  options: { text: string; value: string }[],
  initial: string
): Block {
  return input({
    block_id: blockId,
    label,
    element: staticSelect({ action_id: actionId, options, initial }),
  })
}

// A view submission from the App Home modal. Posts synchronously so a Slack
// failure comes back as an inline error instead of a silent nothing.
export async function submitAdminPing(
  env: Env,
  payload: any
): Promise<{ response_action: 'errors'; errors: Record<string, string> } | Record<string, never>> {
  // View submissions bypass the action-id guard, so admins only, again here.
  const { person } = await ensurePerson(env.DB, payload.user.id)
  if (!isAdmin(env, person)) return {}
  const values = payload.view?.state?.values ?? {}
  const pick = (block: string, action: string) => values[block]?.[action]
  const parsed = parsePing({
    message: pick('block_ping_message', 'message')?.value,
    mention: pick('block_ping_mention', 'mention')?.selected_option?.value,
    style: pick('block_ping_style', 'style')?.selected_option?.value,
    threadEmoji: pick('block_ping_emoji', 'emoji')?.selected_option?.value === '1',
  })
  if ('error' in parsed) {
    return { response_action: 'errors', errors: { block_ping_message: parsed.error } }
  }
  try {
    await sendAdminPing(env, payload.user.id, parsed.options)
  } catch (err) {
    console.error('admin ping failed', String(err))
    return { response_action: 'errors', errors: { block_ping_message: M.errActionFailed } }
  }
  return {}
}
