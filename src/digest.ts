// The review channel keeps one pinned digest message: the number of notes
// waiting and a link to the oldest actionable card. It is edited in place
// with chat.update on every queue change (one Slack call, the pin stays put)
// instead of being deleted and reposted, which used to pile up pins and blow
// through Slack's per-channel rate limit during a rush of approvals.
//
// Refreshes are chained on a module-level promise so two queue changes in the
// same isolate cannot interleave; a short D1 lock keeps other isolates out.

import type { Env } from './config'
import { actions, button, section, type Block } from './blocks'
import { M, fmt } from './messages'
import { listPendingNotes, type Note } from './notes'
import { allSettings, clearSettingsCache, setSettings } from './settings'
import { SlackApiError, addPin, postMessage, updateMessage } from './slack'

export function permalink(channel: string, ts: string): string {
  return `https://slack.com/archives/${channel}/p${ts.replace('.', '')}`
}

function digestText(count: number): string {
  if (count === 0) return M.digestZero
  if (count === 1) return M.digestOne
  return fmt(M.digestN, { n: count })
}

// The oldest note with a real, clickable card in the review channel. Skips
// a repair still in flight ('posting:...'), a DM card (no channel link) and
// a redacted status line (the note's card lives in reviewers' DMs).
function oldestCard(pending: Note[], env: Env): Note | undefined {
  return pending.find(
    (note) =>
      !!note.review_ts &&
      !note.review_ts.startsWith('posting:') &&
      note.review_redacted !== 1 &&
      (note.review_channel ?? env.REVIEW_CHANNEL_ID) === env.REVIEW_CHANNEL_ID
  )
}

function digestBlocks(pending: Note[], env: Env): Block[] {
  const blocks: Block[] = [section(digestText(pending.length))]
  const oldest = oldestCard(pending, env)
  if (oldest?.review_ts) {
    blocks.push(
      actions(
        button({
          action_id: 'digest_open',
          text: M.digestButton,
          url: permalink(env.REVIEW_CHANNEL_ID, oldest.review_ts),
        })
      )
    )
  }
  return blocks
}

// A D1-backed lock: only one isolate may rebuild the digest at a time, so two
// of them cannot both post.
const LOCK_KEY = 'digest_lock'
const LOCK_MS = 30_000

async function takeLock(env: Env): Promise<boolean> {
  const now = new Date().toISOString()
  const stale = new Date(Date.now() - LOCK_MS).toISOString()
  const res = await env.DB
    .prepare(
      `INSERT INTO settings (key, value) VALUES ('${LOCK_KEY}', ?1)
       ON CONFLICT(key) DO UPDATE SET value = ?1 WHERE settings.value < ?2 OR settings.value = ''`
    )
    .bind(now, stale)
    .run()
  return (res.meta?.changes ?? 0) > 0
}

async function releaseLock(env: Env): Promise<void> {
  await env.DB.prepare("UPDATE settings SET value = '' WHERE key = ?1").bind(LOCK_KEY).run()
}

async function pinDigest(env: Env, channel: string, ts: string): Promise<string> {
  try {
    await addPin(env, channel, ts)
    return '1'
  } catch (err) {
    console.error('digest pin failed', String(err))
    return ''
  }
}

async function buildDigest(env: Env): Promise<void> {
  // Read past the cache: another isolate may have moved the digest since this
  // one last looked.
  clearSettingsCache()
  const settings = await allSettings(env.DB)
  const pending = await listPendingNotes(env.DB)
  const blocks = digestBlocks(pending, env)
  const text = digestText(pending.length)
  const oldest = oldestCard(pending, env)
  const sig = `${pending.length}|${oldest?.review_ts ?? ''}`
  const oldTs = settings.digest_ts
  const oldChannel = settings.digest_channel

  if (oldTs && oldChannel) {
    if (settings.digest_sig === sig && settings.digest_pinned === '1') return
    try {
      await updateMessage(env, oldChannel, oldTs, { text, blocks })
      await setSettings(env.DB, { digest_sig: sig })
      if (settings.digest_pinned !== '1') {
        const pinned = await pinDigest(env, oldChannel, oldTs)
        await setSettings(env.DB, { digest_pinned: pinned })
      }
      return
    } catch (err) {
      const code = err instanceof SlackApiError ? err.slackError : ''
      // A transient failure (rate limit, outage): keep the old digest and let
      // the next refresh or the cron retry. Only a deleted/stale message is
      // replaced with a fresh post.
      if (code !== 'message_not_found' && code !== 'channel_not_found') throw err
    }
  }

  const ts = await postMessage(env, { channel: env.REVIEW_CHANNEL_ID, text, blocks })
  const pinned = await pinDigest(env, env.REVIEW_CHANNEL_ID, ts)
  await setSettings(env.DB, {
    digest_ts: ts,
    digest_channel: env.REVIEW_CHANNEL_ID,
    digest_pinned: pinned,
    digest_sig: sig,
  })
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

let chain: Promise<void> = Promise.resolve()

export function refreshDigest(env: Env): Promise<void> {
  chain = chain
    .then(async () => {
      let locked = false
      for (let attempt = 0; attempt < 4 && !locked; attempt++) {
        locked = await takeLock(env)
        if (!locked) await sleep(120)
      }
      if (!locked) return
      try {
        await buildDigest(env)
      } finally {
        await releaseLock(env).catch(() => {})
      }
    })
    .catch((err) => {
      console.error('digest refresh failed', String(err))
    })
  return chain
}
