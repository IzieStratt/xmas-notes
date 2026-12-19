// The only scheduler: one cron, every minute. Every send is a send_at on a
// row. Order inside a run: hold at review_close, stamp due notes with the
// recipient's christmas midnight, deliver each person's whole pile in one
// message, then the 60-day body blank.

import { heldCard } from './cards'
import type { Env } from './config'
import { revealFeedNote } from './feed'
import { logDebug } from './debug'
import { demoLog, demoState, virtualNow } from './demo'
import { refreshDigest } from './digest'
import { statsHash, statsMarkdown } from './admin'
import { editCard } from './flow-review'
import { cardInfoFor, postCardToReview } from './flow-send'
import { DELIVERY_DAY, FIRST_MIDNIGHT_MS, LAST_MIDNIGHT_MS, localMidnightUTC } from './time'
import { M, fmt } from './messages'
import {
  backOffDue,
  claimDueNote,
  getNote,
  holdNote,
  listNotesDueFor,
  listPendingHeldNotes,
  listPendingWithoutCard,
  listRecipientsDue,
  markSentMany,
  oldestPendingCard,
  pendingSummary,
  statusCounts,
} from './notes'
import { getPerson } from './people'
import { buildDeliveryMessages } from './delivery'
import { imageUrlsForNotes, pruneImages } from './images'
import { allSettings, clearSettingsCache, getIsoSetting, isOn, setSettings } from './settings'
import { addPin, editCanvas, openDm, postMessage } from './slack'
import { drainDmQueue } from './senddm'
import { nudgeDecision, nudgeText } from './reviewers'
import { actions, button, section } from './blocks'
import { permalink } from './digest'
import { cachedUserTz, userTzOrNull } from './users'

// Everything a cron invocation can spend on Slack fetches adds up against
// Workers Free's 50-subrequest cap. The steps that can fan out work through
// this shared budget so a busy midnight cannot starve the one after it.
export interface CronBudget {
  left: number
}

// The admin DM queue goes out a few people per tick (see senddm.ts): a big
// group cannot finish inside one invocation's subrequest budget, so the
// leftovers are drained here every minute.
async function drainDmQueueStep(env: Env, _now: Date, budget: CronBudget): Promise<void> {
  const take = Math.max(0, Math.min(20, budget.left))
  if (take < 4) return
  budget.left -= take
  await drainDmQueue(env, { budget: take, maxMs: 12_000 })
}

export async function runCron(env: Env): Promise<void> {
  // Another isolate may have changed a setting (demo off, a new digest) that
  // this one still has cached: every run starts from what the database says.
  clearSettingsCache()
  // When demo is on the whole run works off the demo clock, so a scheduled
  // release can be tested at any date without touching the real one.
  const now = new Date(await virtualNow(env))
  // Housekeeping compares against real timestamps (created_at, sent_at), so
  // it stays on the real clock whatever the demo says.
  const real = new Date()
  const budget: CronBudget = { left: 36 }
  const steps: [string, (env: Env, now: Date, budget: CronBudget) => Promise<void>, Date][] = [
    ['up', announceUp, real],
    ['repair', repairMissingCards, real],
    ['hold', holdClosedReviews, now],
    ['tz', warmTimezones, real],
    ['schedule', scheduleChristmas, now],
    ['deliver', deliverAll, now],
    ['blank', blankOldBodies, real],
    ['milestone', announceMilestones, real],
    ['nudge', nudgeReviewQueue, real],
    ['canvas', updateStatsCanvas, real],
    ['digest', ensureDigest, real],
    ['dmqueue', drainDmQueueStep, real],
  ]
  for (const [name, fn, at] of steps) {
    try {
      await fn(env, at, budget)
    } catch (err) {
      console.error(`cron ${name} failed`, String(err))
    }
  }
}

// --- one line in the review channel per deploy ---
// A restart should be visible in the channel people are already watching,
// with the queue as it stands. Recorded in last_deploy so it posts once.

async function announceUp(env: Env, now: Date): Promise<void> {
  const settings = await allSettings(env.DB)
  // No tag (a manual wrangler deploy): there is nothing to record, and
  // without this every single run would post the line again.
  if (!env.BUILD_TAG || settings.last_deploy === env.BUILD_TAG) return

  // Record the tag BEFORE posting: if the write fails (e.g. D1 daily write
  // limit) the line is skipped, never repeated every minute.
  try {
    await setSettings(env.DB, { last_deploy: env.BUILD_TAG })
  } catch (err) {
    console.error('deploy line skipped (write failed)', String(err))
    return
  }

  const counts = await statusCounts(env.DB)
  try {
    await postMessage(env, {
      channel: env.REVIEW_CHANNEL_ID,
      text: fmt(M.botUp, {
        build: env.BUILD_TAG,
        when: now.toISOString().slice(11, 16),
        pending: counts.pending ?? 0,
        approved: counts.approved ?? 0,
        sent: counts.sent ?? 0,
      }),
    })
  } catch (err) {
    console.error('deploy line failed', String(err))
  }
}

// --- a card that never posted: the note would sit pending and invisible ---

async function repairMissingCards(env: Env, now: Date): Promise<void> {
  const cutoff = new Date(now.getTime() - 10 * 60_000).toISOString()
  const stuck = await listPendingWithoutCard(env.DB, cutoff, 5)
  for (const note of stuck) {
    try {
      // Claim the repair so two runs cannot both post a card for one note.
      const claimed = await env.DB
        .prepare(
          "UPDATE notes SET review_ts = ?2 WHERE id = ?1 AND status = 'pending' AND review_ts IS NULL"
        )
        .bind(note.id, `posting:${now.toISOString()}`)
        .run()
      if ((claimed.meta?.changes ?? 0) === 0) continue
      await postCardToReview(env, note)
    } catch (err) {
      console.error('card repair failed', String(err))
      await logDebug(env.DB, 'card repair failed', `note ${note.id} ${String(err)}`)
      // Released back to pending-only so the next run can try again.
      await env.DB
        .prepare("UPDATE notes SET review_ts = NULL WHERE id = ?1 AND review_ts LIKE 'posting:%'")
        .bind(note.id)
        .run()
    }
  }
}

// --- review_close: every remaining pending note becomes held ---

async function holdClosedReviews(env: Env, now: Date): Promise<void> {
  // The demo clock can be past review_close while the real event is not:
  // holding real pending notes because of a rehearsal would be a disaster.
  if ((await demoState(env)).on) return
  const closeAt = await getIsoSetting(env.DB, 'review_close')
  if (!closeAt || now < closeAt) return
  // Held in small batches across ticks so one close-night crowd cannot burn
  // the whole invocation's subrequest budget halfway through the notices.
  const pending = (await listPendingHeldNotes(env.DB)).slice(0, 10)
  if (pending.length === 0) return

  for (const note of pending) await holdNote(env.DB, note.id)

  // The sender is told once, one DM per sender, not per note.
  const bySender = new Map<string, number>()
  for (const note of pending) {
    bySender.set(note.sender_id, (bySender.get(note.sender_id) ?? 0) + 1)
  }
  // The notes are held already and this never runs for them again, so one
  // failed DM or card edit must not cost everyone after it theirs.
  for (const [sender, count] of bySender) {
    try {
      const senderPerson = await getPerson(env.DB, sender)
      if (senderPerson?.opted_out) continue
      const dmChannel = await openDm(env, sender)
      const text = count === 1 ? M.heldOne : fmt(M.heldN, { n: count })
      await postMessage(env, { channel: dmChannel, text })
    } catch (err) {
      console.error('held dm failed', String(err))
    }
  }

  for (const note of pending) {
    if (!note.review_ts) continue
    try {
      const fresh = await getNote(env.DB, note.id)
      if (fresh) await editCard(env, fresh, heldCard(fresh, await cardInfoFor(env, fresh)))
    } catch (err) {
      console.error('held card failed', String(err))
    }
  }
  await refreshDigest(env)
}

// --- christmas day: every approved note is stamped with the recipient's own
// midnight, all at the same time. Nothing is staggered any more: everyone's
// notes land together, in one go. ---

// Warm the timezone cache for everyone with an approved note a few people per
// tick, days before the deadline. By the time 25 December starts anywhere,
// scheduleChristmas reads a D1 row instead of calling users.info.
const TZ_WARM_PER_TICK = 4

export async function warmTimezones(env: Env, _now: Date, budget: CronBudget): Promise<void> {
  try {
    await env.DB.prepare(
      'CREATE TABLE IF NOT EXISTS user_tz (user_id TEXT PRIMARY KEY, tz TEXT NOT NULL, at TEXT NOT NULL)'
    ).run()
  } catch (err) {
    console.error('tz table ensure failed', String(err))
    return
  }
  const limit = Math.min(TZ_WARM_PER_TICK, budget.left)
  if (limit <= 0) return
  const rows = await env.DB.prepare(
    `SELECT DISTINCT n.recipient_id AS id FROM notes n
     WHERE n.status = 'approved' AND n.demo = 0
       AND NOT EXISTS (SELECT 1 FROM user_tz t WHERE t.user_id = n.recipient_id)
     ORDER BY n.recipient_id LIMIT ?1`
  )
    .bind(limit)
    .all<{ id: string }>()
  for (const row of rows.results ?? []) {
    budget.left -= 1
    await userTzOrNull(env, row.id)
  }
}

export async function scheduleChristmas(
  env: Env,
  now: Date,
  budget: CronBudget = { left: 16 }
): Promise<void> {
  // Demo wants it now, not on 25 December.
  const demo = await demoState(env)

  // Until 25 December has started somewhere nobody can be due, so the run
  // skips a users.info lookup per recipient, every minute, for weeks.
  if (!demo.on && now.getTime() < FIRST_MIDNIGHT_MS) return

  // Demo only ever touches notes sent by people in the demo. Flipping demo on
  // during the live event must not deliver a single real queued note early.
  if (demo.on) {
    const due = await env.DB
      .prepare(
        `SELECT n.id FROM notes n JOIN people p ON p.user_id = n.sender_id
         WHERE n.status = 'approved' AND n.send_at IS NULL
           AND (p.demo = 1 OR p.is_admin = 1 OR p.user_id = ?1)`
      )
      .bind(env.OWNER_ID)
      .all<{ id: number }>()
    const at = now.toISOString()
    for (const row of due.results ?? []) {
      await env.DB
        .prepare("UPDATE notes SET send_at = ?2 WHERE id = ?1 AND status = 'approved'")
        .bind(row.id, at)
        .run()
    }
    return
  }

  const rows = await env.DB
    .prepare(
      "SELECT DISTINCT recipient_id FROM notes WHERE status = 'approved' AND send_at IS NULL AND demo = 0"
    )
    .all<{ recipient_id: string }>()

  for (const row of rows.results ?? []) {
    const recipientId = row.recipient_id
    // Cached timezone first (no subrequest). Only spend budget on a live
    // lookup when the cache missed, and let the next tick pick up the rest.
    let tz = await cachedUserTz(env, recipientId)
    if (tz === null) {
      if (budget.left <= 0) continue
      budget.left -= 1
      tz = await userTzOrNull(env, recipientId)
    }
    // The lookup failed: guessing UTC could deliver hours before their
    // midnight, so wait for the next run. Once it is 25 December everywhere
    // the timezone no longer matters and nothing is left waiting on it.
    if (tz === null && now.getTime() < LAST_MIDNIGHT_MS) continue
    const midnight = localMidnightUTC(DELIVERY_DAY, tz ?? 'UTC')

    // Not their christmas yet: leave the notes waiting.
    if (now < midnight) continue

    await env.DB
      .prepare(
        "UPDATE notes SET send_at = ?2 WHERE recipient_id = ?1 AND status = 'approved' AND send_at IS NULL"
      )
      .bind(recipientId, midnight.toISOString())
      .run()
  }
}

// --- the delivery: one person, one message, every note at once ---

export async function deliverAll(
  env: Env,
  now: Date,
  budget: CronBudget = { left: 36 }
): Promise<void> {
  // Demo notes are judged on the rehearsal clock, everything else on real
  // time, so a demo running ahead cannot release a real note early.
  const realNow = new Date()
  const demo = await demoState(env)
  const demoNow = new Date(demo.clock ?? realNow.getTime())
  const recipients = await listRecipientsDue(
    env.DB,
    realNow.toISOString(),
    demoNow.toISOString()
  )
  let didOne = false

  for (const recipientId of recipients) {
    const claimed: number[] = []
    try {
      const due = await listNotesDueFor(
        env.DB,
        recipientId,
        realNow.toISOString(),
        demoNow.toISOString()
      )
      if (due.length === 0) continue

      // How many Slack fetches this person will cost: openDm, one post per
      // message chunk, and one help-channel reveal edit per note that has a
      // feed line. Stop before going over this tick's budget: the remaining
      // recipients stay due and go out on the next minute's run.
      const planned = buildDeliveryMessages(due)
      const revealCount = due.filter((n) => n.feed_ts !== null && n.feed_ts !== undefined).length
      const cost = 1 + planned.length + revealCount
      if (budget.left < cost) {
        if (didOne) break
        // A single heavy recipient still has to go out: let it borrow.
        budget.left = cost
      }
      budget.left -= cost

      // Claim each note before sending it: an overlapping run cannot claim the
      // same row, so the same note is never delivered twice.
      const retryAt = new Date(now.getTime() + 30 * 60_000).toISOString()
      const notes: typeof due = []
      for (const note of due) {
        const clock = note.demo === 1 ? demoNow : realNow
        if (await claimDueNote(env.DB, note.id, retryAt, clock.toISOString())) {
          notes.push(note)
          claimed.push(note.id)
        }
      }
      if (notes.length === 0) continue

      let imagesByNote: Map<number, string[]> | undefined
      try {
        imagesByNote = await imageUrlsForNotes(
          env,
          notes.map((n) => n.id)
        )
      } catch (err) {
        console.error('delivery images lookup failed', String(err))
      }
      const dmChannel = await openDm(env, recipientId)
      for (const message of buildDeliveryMessages(notes, imagesByNote)) {
        await postMessage(env, { channel: dmChannel, text: message.text, blocks: message.blocks })
        // Marked as soon as it lands, in one write, before anything else can
        // fail: a note that was delivered is never delivered again.
        await markSentMany(env.DB, message.noteIds)
        // Revealed per message too: a later failure must not leave the lines
        // for notes that did arrive stuck on "added to the list".
        for (const id of message.noteIds) {
          const note = notes.find((n) => n.id === id)
          if (note) await revealFeedNote(env, note)
        }
      }

      if (demo.on) {
        await demoLog(env, fmt(M.demoLogRelease, { recipient: recipientId, n: notes.length }))
      }
      didOne = true
    } catch (err) {
      // Only what actually landed is marked sent, so the next run picks up
      // exactly the rest - but not every minute: an undeliverable recipient
      // (deactivated account) backs off half an hour at a time.
      console.error('delivery failed', String(err))
      await logDebug(env.DB, 'deliver failed', `${recipientId} ${String(err)}`)
      // Back off half an hour, or exactly as long as Slack asked.
      const asked = (err as { retryAfter?: number }).retryAfter
      const waitMs = asked ? asked * 1000 : 30 * 60_000
      const until = new Date(realNow.getTime() + waitMs).toISOString()
      // The claim already moved these out of "due", so they are named here
      // rather than listed again. Notes that did land are sent, not approved,
      // and backOffDue leaves them alone.
      await backOffDue(env.DB, claimed, until).catch(() => {})
    }
  }
}

// --- two weeks after sent_at: blank the body, keep the row ---

const BODY_RETENTION_DAYS = 14

async function blankOldBodies(env: Env, now: Date): Promise<void> {
  // Event ids only matter for a retry window of minutes; keep a month and let
  // the table stay small forever.
  await env.DB
    .prepare('DELETE FROM events_seen WHERE at <= ?1')
    .bind(new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000).toISOString())
    .run()
  const cutoff = new Date(
    now.getTime() - BODY_RETENTION_DAYS * 24 * 60 * 60 * 1000
  ).toISOString()
  await env.DB
    .prepare(
      "UPDATE notes SET body = '' WHERE status = 'sent' AND sent_at IS NOT NULL AND sent_at <= ?1 AND body <> ''"
    )
    .bind(cutoff)
    .run()
  await pruneImages(env, cutoff)
}

// --- milestone announcements in the help channel every 50 notes ---

const MILESTONE_STEP = 50

async function announceMilestones(env: Env): Promise<void> {
  const row = await env.DB
    .prepare("SELECT COUNT(*) AS n FROM notes WHERE status IN ('pending', 'approved', 'sent')")
    .first<{ n: number }>()
  const total = row?.n ?? 0
  const reached = Math.floor(total / MILESTONE_STEP) * MILESTONE_STEP
  if (reached < MILESTONE_STEP) return

  const settings = await allSettings(env.DB)
  const last = Number.parseInt(settings.milestone_last || '0', 10) || 0

  // The premature 50 was recorded before the count was limited to live notes.
  // While the live count is still under 50, clear that marker (the write
  // starts working again after any D1 limit reset) so 50 gets announced once
  // it is real.
  if (last === MILESTONE_STEP && total < MILESTONE_STEP) {
    await env.DB
      .prepare("UPDATE settings SET value = '' WHERE key = 'milestone_last'")
      .run()
      .catch(() => {})
    return
  }
  if (reached <= last) return

  // Claim the milestone first: if the write fails (limit, outage) nothing is
  // posted, so the announcement can never repeat every minute.
  const claim = await env.DB
    .prepare(
      `INSERT INTO settings (key, value) VALUES ('milestone_last', ?1)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value
       WHERE CAST(settings.value AS INTEGER) < ?2`
    )
    .bind(String(reached), reached)
    .run()
  if ((claim.meta?.changes ?? 0) === 0) return

  try {
    await postMessage(env, {
      channel: env.HELP_CHANNEL_ID,
      text: fmt(M.notesMilestone, { n: reached }),
    })
  } catch (err) {
    console.error('milestone post failed', String(err))
  }
}

// --- nudge the review channel when the queue goes stale or review closes ---
// Real clock: demo notes are auto-approved, so they never sit in the queue.

async function claimSetting(env: Env, key: string, from: string, to: string): Promise<boolean> {
  // Compare-and-swap: two isolates running the same minute cannot both win.
  const res = await env.DB
    .prepare(
      `INSERT INTO settings (key, value) VALUES (?1, ?3)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value WHERE settings.value = ?2`
    )
    .bind(key, from, to)
    .run()
  clearSettingsCache()
  return (res.meta?.changes ?? 0) > 0
}

async function nudgeReviewQueue(env: Env, now: Date, budget: CronBudget): Promise<void> {
  const settings = await allSettings(env.DB)
  if (!isOn(settings.queue_nudge)) return
  if (budget.left < 1) return
  const queue = await pendingSummary(env.DB)
  const reviewClose = settings.review_close ?? ''
  const kind = nudgeDecision({
    now: now.getTime(),
    pending: queue.n,
    oldest: queue.oldest,
    reviewClose,
    closeWarnedFor: settings.nudge_close_for ?? '',
    lastNudgeAt: settings.nudge_last_at ?? '',
  })
  if (!kind) return

  // Claim first, post second: a failed write must never mean a post a minute.
  const claimed =
    kind === 'closing'
      ? await claimSetting(env, 'nudge_close_for', settings.nudge_close_for ?? '', reviewClose)
      : await claimSetting(env, 'nudge_last_at', settings.nudge_last_at ?? '', now.toISOString())
  if (!claimed) return
  // A closing warning also counts as the latest nudge.
  if (kind === 'closing') await setSettings(env.DB, { nudge_last_at: now.toISOString() })

  budget.left -= 1
  const text = nudgeText(kind, { now: now.getTime(), pending: queue.n, oldest: queue.oldest, reviewClose })
  const oldest = await oldestPendingCard(env.DB)
  const blocks = [section(text)]
  if (oldest?.review_ts) {
    blocks.push(
      actions(
        button({
          action_id: 'digest_open',
          text: M.adminGlanceReview,
          url: permalink(env.REVIEW_CHANNEL_ID, oldest.review_ts),
        })
      )
    )
  }
  try {
    await postMessage(env, { channel: env.REVIEW_CHANNEL_ID, text, blocks })
  } catch (err) {
    console.error('queue nudge failed', String(err))
  }
}

// --- keep the stats canvas current: rewrite only when the numbers change ---

const CANVAS_RETRY_MS = 10 * 60_000

async function updateStatsCanvas(env: Env): Promise<void> {
  const settings = await allSettings(env.DB)
  const url = settings.stats_canvas_url ?? ''
  if (!url) return
  const canvasId = url.split('/').filter(Boolean).pop() ?? ''
  if (!canvasId) return

  const md = await statsMarkdown(env)
  const hash = statsHash(md)
  if (hash === settings.stats_canvas_hash) return

  // A failing canvas (deleted, permission) is retried at most every 10 min.
  if (
    settings.stats_canvas_attempt_hash === hash &&
    settings.stats_canvas_attempt_at &&
    Date.now() - Date.parse(settings.stats_canvas_attempt_at) < CANVAS_RETRY_MS
  ) {
    return
  }
  await setSettings(env.DB, {
    stats_canvas_attempt_hash: hash,
    stats_canvas_attempt_at: new Date().toISOString(),
  })
  try {
    await editCanvas(env, canvasId, md)
    await setSettings(env.DB, { stats_canvas_hash: hash })
  } catch (err) {
    console.error('stats canvas update failed', String(err))
  }
}

// --- the pinned digest exists from the first run, even with an empty queue ---
// refreshDigest only fires when the queue changes, so with no notes ever
// submitted nothing would ever post it. Once digest_ts is set this instead
// retries a pin that failed earlier, so the anchor appears without reposting.

async function ensureDigest(env: Env): Promise<void> {
  const settings = await allSettings(env.DB)
  if (!settings.digest_ts) {
    await refreshDigest(env)
    return
  }
  if (settings.digest_pinned === '1' || !settings.digest_channel) return
  await addPin(env, settings.digest_channel, settings.digest_ts)
    .then(() => setSettings(env.DB, { digest_pinned: '1' }))
    .catch((err) => console.error('digest pin retry failed', String(err)))
}
