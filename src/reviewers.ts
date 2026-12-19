// Things for reviewers rather than admins: their own corner of the home tab,
// the leaderboard, and the nudge the cron posts when the queue goes stale.
// Counts come from reviewerTallies (human decisions only).

import { actions, button, context, divider, header, modal, section, sectionFields, type Block } from './blocks'
import type { Env } from './config'
import { permalink } from './digest'
import { M, fmt } from './messages'
import { oldestPendingCard, pendingSummary, reviewerTallies, type ReviewerTally } from './notes'

// "3h", "45m", "2d 4h": how long something has been waiting.
export function waitedFor(sinceIso: string | null, now: number): string {
  const since = Date.parse(sinceIso ?? '')
  if (Number.isNaN(since)) return ''
  const mins = Math.max(0, Math.floor((now - since) / 60_000))
  if (mins < 60) return `${mins}m`
  const hours = Math.floor(mins / 60)
  if (hours < 48) return `${hours}h`
  return `${Math.floor(hours / 24)}d ${hours % 24}h`
}

// Where someone sits on the board: 1-based, 0 when they have no reviews.
export function rankOf(tallies: ReviewerTally[], userId: string): number {
  return tallies.findIndex((t) => t.user_id === userId) + 1
}

// --- the reviewer section on the home tab ---

export async function reviewerHomeBlocks(env: Env, userId: string, now: number): Promise<Block[]> {
  const [queue, oldest, tallies] = await Promise.all([
    pendingSummary(env.DB),
    oldestPendingCard(env.DB),
    reviewerTallies(env.DB),
  ])
  const rank = rankOf(tallies, userId)
  const mine = rank > 0 ? tallies[rank - 1] : undefined

  const waiting =
    queue.n === 0
      ? M.reviewerQueueEmpty
      : fmt(M.reviewerQueueLine, { n: queue.n, age: waitedFor(queue.oldest, now) })
  const yours = mine
    ? fmt(M.reviewerYoursLine, { n: mine.total, approved: mine.approved, rejected: mine.rejected })
    : M.reviewerYoursNone
  const board = rank > 0 ? fmt(M.reviewerRankLine, { rank, of: tallies.length }) : M.reviewerRankNone

  const buttons: Block[] = []
  if (oldest?.review_ts) {
    buttons.push(
      button({
        action_id: 'digest_open',
        text: M.adminGlanceReview,
        style: 'primary',
        url: permalink(env.REVIEW_CHANNEL_ID, oldest.review_ts),
      })
    )
  }
  buttons.push(button({ action_id: 'reviewer_leaderboard', text: M.leaderboardButton }))

  return [
    divider(),
    header(M.reviewerHomeTitle),
    sectionFields(
      `*${M.reviewerQueueLabel}*\n${waiting}`,
      `*${M.reviewerYoursLabel}*\n${yours}`,
      `*${M.reviewerRankLabel}*\n${board}`
    ),
    actions(...buttons),
  ]
}

// --- the leaderboard ---

const BOARD_MAX = 50
const ROWS_PER_SECTION = 10

export function leaderboardRows(tallies: ReviewerTally[], viewerId: string): string[] {
  return tallies.slice(0, BOARD_MAX).map((t, i) => {
    const place = i === 0 ? ':first_place_medal:' : i === 1 ? ':second_place_medal:' : i === 2 ? ':third_place_medal:' : `${i + 1}.`
    const you = t.user_id === viewerId ? ` ${M.leaderboardYou}` : ''
    return `${place} <@${t.user_id}>${you} — ${fmt(M.statsReviewerRow, {
      n: t.total,
      approved: t.approved,
      rejected: t.rejected,
    })}`
  })
}

export async function leaderboardModal(env: Env, viewerId: string): Promise<Record<string, unknown>> {
  const tallies = await reviewerTallies(env.DB)
  const blocks: Block[] = []
  if (tallies.length === 0) {
    blocks.push(section(M.statsReviewersNone))
  } else {
    const approved = tallies.reduce((n, t) => n + t.approved, 0)
    const rejected = tallies.reduce((n, t) => n + t.rejected, 0)
    blocks.push(
      context(
        fmt(M.statsReviewersTotal, {
          n: approved + rejected,
          people: tallies.length,
          approved,
          rejected,
        })
      )
    )
    const rows = leaderboardRows(tallies, viewerId)
    for (let i = 0; i < rows.length; i += ROWS_PER_SECTION) {
      blocks.push(section(rows.slice(i, i + ROWS_PER_SECTION).join('\n')))
    }
    if (tallies.length > BOARD_MAX) {
      blocks.push(context(fmt(M.rolesMore, { n: tallies.length - BOARD_MAX })))
    }
  }
  return modal({
    callback_id: 'reviewer_leaderboard',
    title: M.leaderboardModalTitle,
    close: M.close,
    blocks,
  })
}

// --- the queue nudge ---
//
// Two kinds of post in the review channel, both rare:
// - 'closing': once per review_close value, when it is under a day away and
//   anything is still waiting (what's left then is held and never sent);
// - 'stale': the oldest note has waited NUDGE_AFTER_MS, at most once every
//   NUDGE_EVERY_MS.

export const NUDGE_AFTER_MS = 6 * 3_600_000
export const NUDGE_EVERY_MS = 4 * 3_600_000
export const CLOSE_WARN_MS = 24 * 3_600_000

export function nudgeDecision(opts: {
  now: number
  pending: number
  oldest: string | null
  reviewClose: string
  closeWarnedFor: string
  lastNudgeAt: string
}): 'closing' | 'stale' | null {
  if (opts.pending === 0) return null
  const closeAt = Date.parse(opts.reviewClose)
  if (!Number.isNaN(closeAt)) {
    // Past the close the cron holds everything: nothing left to nudge about.
    if (opts.now >= closeAt) return null
    if (closeAt - opts.now <= CLOSE_WARN_MS && opts.closeWarnedFor !== opts.reviewClose) {
      return 'closing'
    }
  }
  const oldest = Date.parse(opts.oldest ?? '')
  if (Number.isNaN(oldest) || opts.now - oldest < NUDGE_AFTER_MS) return null
  const last = Date.parse(opts.lastNudgeAt)
  if (!Number.isNaN(last) && opts.now - last < NUDGE_EVERY_MS) return null
  return 'stale'
}

export function nudgeText(
  kind: 'closing' | 'stale',
  opts: { now: number; pending: number; oldest: string | null; reviewClose: string }
): string {
  if (kind === 'closing') {
    const left = waitedFor(new Date(opts.now).toISOString(), Date.parse(opts.reviewClose))
    return opts.pending === 1
      ? fmt(M.nudgeClosingOne, { left })
      : fmt(M.nudgeClosingN, { n: opts.pending, left })
  }
  const age = waitedFor(opts.oldest, opts.now)
  return opts.pending === 1 ? fmt(M.nudgeStaleOne, { age }) : fmt(M.nudgeStaleN, { n: opts.pending, age })
}
