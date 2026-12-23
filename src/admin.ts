// Admin modals: settings, roles, bans, audit, numbers. Admins only, owner
// cannot be demoted, one audit row per action.

import {
  actions,
  button,
  checkboxes,
  context,
  datetimePicker,
  divider,
  header,
  input,
  modal,
  numberInput,
  plainTextInput,
  section,
  sectionFields,
  usersMultiSelect,
  usersSelect,
  type Block,
} from './blocks'
import { rejectedCard } from './cards'
import { dropFeedNote } from './feed'
import { bulkGroupStatusLabel, listRecentBulkGroups } from './bulk'
import type { Env } from './config'
import {
  demoState,
  inviteToDemo,
  moveDemoClock,
  removeFromDemo,
  setDemoMode,
} from './demo'
import { escapeNames } from './escape'
import { refreshDigest } from './digest'
import { cardInfoFor } from './flow-send'
import { deleteAllImages, deleteImagesForNotes, deleteImagesForSentRecipient } from './images'
import { editCard } from './flow-review'
import { republishHome, republishListChangeHomes } from './home'
import { M, fmt } from './messages'
import {
  clearSentForRecipient,
  countSentForRecipient,
  eraseAllNotes,
  getNote,
  listRecipientNotes,
  listSenderActiveNotes,
  rejectNote,
  reviewerTallies,
  statusCounts,
  type Note,
  type ReviewerTally,
} from './notes'
import { previewText } from './render'
import { clearBan, countOptedOut, ensurePerson, listBanned, listDemoMembers, listOptedOut, setBanned, setIsAdmin } from './people'
import { clearReviewerCache, isOwner, isAdmin, reviewChannelMembers } from './roles'
import { recentAudit, writeAudit } from './audit'
import { allSettings, clearSettingsCache, isOn, parseAllowList, setSettings } from './settings'
import {
  createCanvas,
  editCanvas,
  inviteToChannel,
  kickFromChannel,
  openDm,
  postMessage,
  updateView,
} from './slack'
import { slackUser, userDisplayMrkdwn, userDisplayPlain } from './users'
import { fmtUtc } from './time'

async function guardAdmin(env: Env, actorId: string): Promise<boolean> {
  const { person } = await ensurePerson(env.DB, actorId)
  return isAdmin(env, person)
}

// --- settings ---
//
// One modal, four labelled groups: schedule, what people can do, limits and
// demo. Switches are radio buttons and the allow-list is a user picker, so
// the whole thing can be used without typing a single timestamp by hand
// (except the times, which are pasted in UTC).

interface SettingsField {
  block: string
  action: string
  key: string
  label: keyof typeof M
  kind: 'time' | 'cap' | 'toggle' | 'users'
  hint?: keyof typeof M
  optional?: boolean
}

const SETTINGS_FIELDS: SettingsField[] = [
  { block: 'block_set_open', action: 'open', key: 'submissions_open', label: 'setSubmissionsOpen', kind: 'time' },
  { block: 'block_set_submissions', action: 'submissions', key: 'submissions_close', label: 'setSubmissionsClose', kind: 'time' },
  { block: 'block_set_admin_close', action: 'admin_close', key: 'admin_close', label: 'setAdminClose', kind: 'time', hint: 'setAdminCloseHint', optional: true },
  { block: 'block_set_review', action: 'review', key: 'review_close', label: 'setReviewClose', kind: 'time' },
  // Demo lives in its own modal now: one screen per job.
  { block: 'block_set_paused', action: 'paused', key: 'submissions_paused', label: 'setPaused', kind: 'toggle' },
  { block: 'block_set_anon', action: 'anon', key: 'allow_anonymous', label: 'setAllowAnonymous', kind: 'toggle' },
  { block: 'block_set_withdraw', action: 'withdraw', key: 'allow_withdraw', label: 'setAllowWithdraw', kind: 'toggle' },
  { block: 'block_set_edit', action: 'edit', key: 'allow_edit', label: 'setAllowEdit', kind: 'toggle' },
  { block: 'block_set_nudge', action: 'nudge', key: 'queue_nudge', label: 'setQueueNudge', kind: 'toggle' },
  { block: 'block_set_allowlist', action: 'allowlist', key: 'sender_allowlist', label: 'setSenderAllowlist', kind: 'users', hint: 'setAllowlistHint', optional: true },
  { block: 'block_set_bulk', action: 'bulk', key: 'bulk_access', label: 'setBulkAccess', kind: 'users', hint: 'setBulkAccessHint', optional: true },
  { block: 'block_cap_pair', action: 'cap_pair', key: 'cap_pair', label: 'setCapPair', kind: 'cap' },
  { block: 'block_cap_sender', action: 'cap_sender', key: 'cap_sender', label: 'setCapSender', kind: 'cap' },
  { block: 'block_cap_recipient', action: 'cap_recipient', key: 'cap_recipient', label: 'setCapRecipient', kind: 'cap' },
]

function settingsField(field: SettingsField, current: Record<string, string>): Block {
  const value = current[field.key] ?? ''
  let element: Block
  if (field.kind === 'users') {
    element = usersMultiSelect({
      action_id: field.action,
      placeholder: M.setAllowlistHint,
      initial_users: parseAllowList(value),
    })
  } else if (field.kind === 'time') {
    const parsed = Date.parse(value)
    element = datetimePicker({
      action_id: field.action,
      initial: Number.isNaN(parsed) ? undefined : parsed,
    })
  } else if (field.kind === 'cap') {
    element = numberInput({
      action_id: field.action,
      initial: value === '' ? undefined : value,
      min: '1',
    })
  } else {
    element = plainTextInput({ action_id: field.action, initial_value: value })
  }
  return input({
    block_id: field.block,
    label: M[field.label],
    hint: field.hint ? M[field.hint] : undefined,
    optional: field.optional,
    element,
  })
}

const TIME_FIELDS = () => SETTINGS_FIELDS.filter((f) => f.kind === 'time')
const PERM_FIELDS = () => SETTINGS_FIELDS.filter((f) => f.kind === 'toggle')
const CAP_FIELDS = () => SETTINGS_FIELDS.filter((f) => f.kind === 'cap')
const USERS_FIELDS = () => SETTINGS_FIELDS.filter((f) => f.kind === 'users')

// Three small screens instead of one long one. Each opens on its own, reads
// top to bottom without scrolling, and saves just its own group.
export async function adminScheduleModal(env: Env): Promise<Record<string, unknown>> {
  const s = await allSettings(env.DB)
  return modal({
    callback_id: 'admin_settings_schedule',
    title: M.setGroupSchedule,
    submit: M.setSubmit,
    close: M.cancel,
    blocks: [context(M.setTimeHint), ...TIME_FIELDS().map((f) => settingsField(f, s))],
  })
}

export async function adminPermissionsModal(env: Env): Promise<Record<string, unknown>> {
  const s = await allSettings(env.DB)
  const perms = PERM_FIELDS()
  return modal({
    callback_id: 'admin_settings_permissions',
    title: M.setGroupPermissions,
    submit: M.setSubmit,
    close: M.cancel,
    blocks: [
      input({
        block_id: 'block_set_flags',
        label: M.setFlagsLabel,
        optional: true,
        element: checkboxes({
          action_id: 'flags',
          options: perms.map((f) => ({ text: M[f.label], value: f.key })),
          initial: perms.filter((f) => isOn(s[f.key])).map((f) => f.key),
        }),
      }),
      ...USERS_FIELDS().map((f) => settingsField(f, s)),
    ],
  })
}

export async function adminLimitsModal(env: Env): Promise<Record<string, unknown>> {
  const s = await allSettings(env.DB)
  return modal({
    callback_id: 'admin_settings_limits',
    title: M.setGroupLimits,
    submit: M.setSubmit,
    close: M.cancel,
    blocks: CAP_FIELDS().map((f) => settingsField(f, s)),
  })
}

// Read one group of fields back out of a submission.
function collectSettings(
  fields: SettingsField[],
  values: Record<string, any>,
  errors: Record<string, string>
): Record<string, string> {
  const updates: Record<string, string> = {}
  for (const f of fields) {
    const state = values[f.block]?.[f.action]
    const label = M[f.label]
    if (f.kind === 'users') {
      updates[f.key] = (state?.selected_users ?? []).join(' ')
    } else if (f.kind === 'time') {
      const picked = state?.selected_date_time
      if (typeof picked === 'number') {
        updates[f.key] = new Date(picked * 1000).toISOString()
      } else {
        const raw = String(state?.value ?? '').trim()
        if (raw === '' && f.optional) {
          // Clearing the field removes the override entirely.
          updates[f.key] = ''
          continue
        }
        const t = Date.parse(raw)
        if (Number.isNaN(t)) errors[f.block] = fmt(M.errBadTime, { label })
        else updates[f.key] = new Date(t).toISOString()
      }
    } else {
      const raw = String(state?.value ?? '').trim()
      if (raw === '' && f.optional) continue
      const n = Number.parseInt(raw, 10)
      if (!/^\d+$/.test(raw) || !Number.isFinite(n) || n < 1) {
        errors[f.block] = fmt(M.errBadCap, { label })
      } else updates[f.key] = String(n)
    }
  }
  return updates
}

export async function submitAdminSettings(
  env: Env,
  payload: any,
  ctx: ExecutionContext
): Promise<{ response_action: 'errors'; errors: Record<string, string> } | Record<string, never>> {
  if (!(await guardAdmin(env, payload.user.id))) return {}
  const values = payload.view.state.values ?? {}
  const errors: Record<string, string> = {}
  const callback: string = payload.view.callback_id ?? ''

  let updates: Record<string, string> = {}
  if (callback === 'admin_settings_schedule') {
    updates = collectSettings(TIME_FIELDS(), values, errors)
  } else if (callback === 'admin_settings_limits') {
    updates = collectSettings(CAP_FIELDS(), values, errors)
  } else {
    updates = collectSettings(USERS_FIELDS(), values, errors)
    // One tick list holds every permission switch.
    const ticks: string[] = (values.block_set_flags?.flags?.selected_options ?? []).map(
      (o: { value: string }) => o.value
    )
    for (const f of PERM_FIELDS()) updates[f.key] = ticks.includes(f.key) ? '1' : '0'
  }

  if (Object.keys(errors).length > 0) return { response_action: 'errors', errors }

  const actorId: string = payload.user.id
  ctx.waitUntil(
    applySettings(env, actorId, updates).catch((err) =>
      console.error('settings update failed', String(err))
    )
  )
  return {}
}

async function applySettings(
  env: Env,
  actorId: string,
  updates: Record<string, string>
): Promise<void> {
  const current = await allSettings(env.DB)
  const changed = Object.keys(updates).filter((k) => current[k] !== updates[k])
  if (changed.length === 0) return

  // Demo is a switch with side effects, not a plain row: turning it off
  // clears every invite so it stops for everyone, turning it on anchors the
  // clock, and moving the clock re-anchors it. All three are logged to the
  // demo channel inside demo.ts.
  if ('demo_on' in updates && updates.demo_on !== current.demo_on) {
    await setDemoMode(env, actorId, updates.demo_on === '1')
    delete updates.demo_on
  }
  if ('demo_now' in updates && updates.demo_now !== current.demo_now) {
    await moveDemoClock(env, actorId, updates.demo_now)
    delete updates.demo_now
  }

  const remaining = Object.keys(updates).filter((k) => current[k] !== updates[k])
  if (remaining.length > 0) {
    await setSettings(env.DB, updates)
    await writeAudit(env.DB, actorId, 'settings', remaining.join(', '))
    for (const key of ['bulk_access', 'sender_allowlist']) {
      if (current[key] !== updates[key]) {
        await republishListChangeHomes(env, current[key] ?? '', updates[key] ?? '').catch(() => {})
      }
    }
  }
}

// --- roles ---
//
// One screen that shows who holds each role right now, with a Remove button
// next to each person, and two pickers underneath to add several at once.
// Reviewers are the review channel's live membership, so the list is read
// from Slack (bots filtered out), with each person's review count beside it.

// Two rosters of this size plus the pickers stay under Slack's 100 blocks.
const ROSTER_MAX = 40

// Drops bots, this app and deactivated accounts. A failed lookup keeps the
// person: hiding a real reviewer would be worse than showing a bot.
async function humansOnly(env: Env, ids: string[]): Promise<string[]> {
  const keep = await Promise.all(
    ids.map(async (id) => {
      try {
        const user = await slackUser(env, id)
        return !(user?.is_bot || user?.is_app_user || user?.deleted || id === 'USLACKBOT')
      } catch {
        return true
      }
    })
  )
  return ids.filter((_, i) => keep[i])
}

// Human review channel members, sorted busiest first. Null when Slack would
// not give the member list (missing scope, rate limit).
export async function currentReviewers(env: Env): Promise<string[] | null> {
  let members: string[]
  try {
    members = await reviewChannelMembers(env)
  } catch (err) {
    console.error('reviewer list failed', String(err))
    return null
  }
  return humansOnly(env, members)
}

function reviewedLine(total: number): string {
  if (total === 0) return M.rolesReviewedNone
  if (total === 1) return M.rolesReviewedOne
  return fmt(M.rolesReviewedN, { n: total })
}

function personRow(
  text: string,
  remove?: { action_id: string; value: string; confirmText: string }
): Block {
  const block = section(text)
  if (remove) {
    block.accessory = button({
      action_id: remove.action_id,
      text: M.rolesRemove,
      style: 'danger',
      value: remove.value,
      confirm: {
        title: M.rolesRemoveConfirmTitle,
        text: remove.confirmText,
        confirm: M.rolesRemove,
        deny: M.cancel,
      },
    })
  }
  return block
}

export async function adminRolesModal(env: Env): Promise<Record<string, unknown>> {
  const [reviewers, adminRows, tallies] = await Promise.all([
    currentReviewers(env),
    env.DB
      .prepare('SELECT user_id FROM people WHERE is_admin = 1 AND user_id != ?1 ORDER BY user_id')
      .bind(env.OWNER_ID)
      .all<{ user_id: string }>(),
    reviewerTallies(env.DB),
  ])
  const reviewed = new Map(tallies.map((t) => [t.user_id, t.total]))
  const admins = (adminRows.results ?? []).map((r) => r.user_id)

  const blocks: Block[] = []

  // Reviewers, busiest first.
  if (reviewers === null) {
    blocks.push(section(fmt(M.rolesReviewersTitle, { n: '?' })), context(M.rolesReviewersUnavailable))
  } else {
    const sorted = [...reviewers].sort((a, b) => (reviewed.get(b) ?? 0) - (reviewed.get(a) ?? 0))
    blocks.push(section(fmt(M.rolesReviewersTitle, { n: sorted.length })))
    if (sorted.length === 0) blocks.push(context(M.rolesReviewersNone))
    const shown = sorted.slice(0, ROSTER_MAX)
    const names = await Promise.all(shown.map((id) => userDisplayMrkdwn(env, id)))
    shown.forEach((id, i) => {
      const name = names[i] ?? `<@${id}>`
      blocks.push(
        personRow(`${name}\n${reviewedLine(reviewed.get(id) ?? 0)}`, {
          action_id: `admin_role_remove_reviewer:${id}`,
          value: id,
          confirmText: fmt(M.rolesRemoveReviewerConfirm, { name }),
        })
      )
    })
    if (sorted.length > shown.length) {
      blocks.push(context(fmt(M.rolesMore, { n: sorted.length - shown.length })))
    }
  }
  blocks.push(
    input({
      block_id: 'block_add_reviewers',
      label: M.roleAddReviewer,
      optional: true,
      element: usersMultiSelect({ action_id: 'add_reviewers', placeholder: M.rolesAddPlaceholder }),
    }),
    divider()
  )

  // Admins: the owner first and without a button, then everyone else.
  blocks.push(section(fmt(M.rolesAdminsTitle, { n: admins.length + 1 })))
  const shownAdmins = admins.slice(0, ROSTER_MAX)
  const [ownerName, ...adminNames] = await Promise.all([
    userDisplayMrkdwn(env, env.OWNER_ID),
    ...shownAdmins.map((id) => userDisplayMrkdwn(env, id)),
  ])
  blocks.push(personRow(fmt(M.rolesOwnerRow, { name: ownerName ?? `<@${env.OWNER_ID}>` })))
  shownAdmins.forEach((id, i) => {
    const name = adminNames[i] ?? `<@${id}>`
    blocks.push(
      personRow(name, {
        action_id: `admin_role_remove_admin:${id}`,
        value: id,
        confirmText: fmt(M.rolesRemoveAdminConfirm, { name }),
      })
    )
  })
  if (admins.length > shownAdmins.length) {
    blocks.push(context(fmt(M.rolesMore, { n: admins.length - shownAdmins.length })))
  }
  blocks.push(
    input({
      block_id: 'block_add_admins',
      label: M.roleAddAdmin,
      optional: true,
      element: usersMultiSelect({ action_id: 'add_admins', placeholder: M.rolesAddPlaceholder }),
    })
  )

  return modal({
    callback_id: 'admin_roles',
    title: M.rolesModalTitle,
    submit: M.roleSubmit,
    close: M.close,
    blocks,
  })
}

export async function submitAdminRoles(
  env: Env,
  payload: any,
  ctx: ExecutionContext
): Promise<{ response_action: 'errors'; errors: Record<string, string> } | Record<string, never>> {
  if (!(await guardAdmin(env, payload.user.id))) return {}
  const values = payload.view.state.values ?? {}
  const addReviewers: string[] = values.block_add_reviewers?.add_reviewers?.selected_users ?? []
  const addAdmins: string[] = values.block_add_admins?.add_admins?.selected_users ?? []

  if (addReviewers.length === 0 && addAdmins.length === 0) {
    return { response_action: 'errors', errors: { block_add_reviewers: M.errRoleNone } }
  }

  const actorId: string = payload.user.id
  ctx.waitUntil(
    applyRoles(env, actorId, { addReviewers, addAdmins }).catch((err) =>
      console.error('roles update failed', String(err))
    )
  )
  return {}
}

async function applyRoles(
  env: Env,
  actorId: string,
  changes: {
    addReviewers?: string[]
    removeReviewer?: string
    addAdmins?: string[]
    removeAdmin?: string
  }
): Promise<void> {
  try {
    for (const id of changes.addReviewers ?? []) {
      await inviteToChannel(env, env.REVIEW_CHANNEL_ID, id).catch((err) => {
        if (err?.slackError !== 'already_in_channel') throw err
      })
      await writeAudit(env.DB, actorId, 'reviewer.add', id)
    }
    if (changes.removeReviewer) {
      await kickFromChannel(env, env.REVIEW_CHANNEL_ID, changes.removeReviewer).catch((err) => {
        if (err?.slackError !== 'not_in_channel') throw err
      })
      await writeAudit(env.DB, actorId, 'reviewer.remove', changes.removeReviewer)
    }
    for (const id of changes.addAdmins ?? []) {
      // Someone who has never opened the app has no row to mark yet.
      await ensurePerson(env.DB, id)
      await setIsAdmin(env.DB, id, true)
      await writeAudit(env.DB, actorId, 'admin.add', id)
      await republishHome(env, id)
    }
    if (changes.removeAdmin && !isOwner(env, changes.removeAdmin)) {
      await setIsAdmin(env.DB, changes.removeAdmin, false)
      await writeAudit(env.DB, actorId, 'admin.remove', changes.removeAdmin)
      await republishHome(env, changes.removeAdmin)
    }
  } finally {
    // Whatever got through, nobody should be judged on a stale membership.
    clearReviewerCache()
  }
}

// A Remove button inside the roles modal: take the role away, then redraw
// the modal so the list matches.
export async function runRoleRemove(
  env: Env,
  actorId: string,
  role: 'reviewer' | 'admin',
  userId: string,
  viewId?: string
): Promise<void> {
  if (!(await guardAdmin(env, actorId))) return
  if (!userId) return
  if (role === 'admin' && isOwner(env, userId)) return
  await applyRoles(
    env,
    actorId,
    role === 'reviewer' ? { removeReviewer: userId } : { removeAdmin: userId }
  )
  if (viewId) await updateView(env, viewId, await adminRolesModal(env))
}

// --- bans ---

export async function adminBansModal(env: Env): Promise<Record<string, unknown>> {
  const banned = await listBanned(env.DB)
  const blocks: Block[] = [
    input({
      block_id: 'block_ban_user',
      label: M.banUserLabel,
      element: usersSelect({ action_id: 'user' }),
    }),
    input({
      block_id: 'block_ban_reason',
      label: M.banReasonLabel,
      element: plainTextInput({ action_id: 'reason' }),
    }),
  ]
  if (banned.length === 0) {
    blocks.push(section(M.bannedNone))
  } else {
    blocks.push(section(M.bannedListTitle))
    // Button labels are plain text: no escaping, no mentions.
    const names = await Promise.all(banned.map((p) => userDisplayPlain(env, p.user_id)))
    // An actions block holds at most 25 elements: five per row keeps the
    // modal valid however many people are banned.
    for (let i = 0; i < banned.length; i += 5) {
      blocks.push(
        actions(
          ...banned.slice(i, i + 5).map((p, j) =>
            button({
              action_id: `admin_unban:${p.user_id}`,
              text: fmt(M.unbanButtonNamed, { name: names[i + j] ?? p.user_id }),
              style: 'danger',
              value: p.user_id,
            })
          )
        )
      )
    }
  }
  return modal({
    callback_id: 'admin_bans',
    title: M.bansModalTitle,
    submit: M.banSubmit,
    close: M.cancel,
    blocks,
  })
}

export async function submitAdminBans(
  env: Env,
  payload: any,
  ctx: ExecutionContext
): Promise<{ response_action: 'errors'; errors: Record<string, string> } | Record<string, never>> {
  if (!(await guardAdmin(env, payload.user.id))) return {}
  const values = payload.view.state.values ?? {}
  const target: string | undefined = values.block_ban_user?.user?.selected_user
  const reason: string = (values.block_ban_reason?.reason?.value ?? '').trim()
  const errors: Record<string, string> = {}
  if (!target) errors.block_ban_user = M.errBanUser
  if (!reason) errors.block_ban_reason = M.errBanReason
  if (Object.keys(errors).length > 0) return { response_action: 'errors', errors }

  const actorId: string = payload.user.id
  ctx.waitUntil(
    runBan(env, actorId, target as string, reason).catch((err) =>
      console.error('ban failed', String(err))
    )
  )
  return {}
}

export async function runBan(env: Env, actorId: string, target: string, reason: string): Promise<void> {
  const { person } = await ensurePerson(env.DB, target)
  if (person.banned) return

  // Their pending and approved notes become rejected / banned; the sender is
  // the banned person, so the one ban DM below is how the sender is told.
  // Banned first: a note submitted while the sweep runs is refused at the
  // gate instead of slipping in behind it.
  await setBanned(env.DB, target, actorId, reason)
  const active = await listSenderActiveNotes(env.DB, target)
  for (const note of active) {
    await rejectNote(env.DB, note.id, { by: actorId, reason: 'banned' })
    // An approved note already has a help-channel line: it is not going out.
    await dropFeedNote(env, note)
  }

  await deleteImagesForNotes(env, active.map((n) => n.id)).catch((err) =>
    console.error('banned image cleanup failed', String(err))
  )

  for (const note of active) {
    const fresh = await getNote(env.DB, note.id)
    if (fresh?.review_ts) {
      const info = await cardInfoFor(env, fresh)
      await editCard(env, fresh, rejectedCard(fresh, info))
    }
  }

  const dmChannel = await openDm(env, target)
  const text =
    active.length > 0
      ? fmt(M.banDoneN, { reason: escapeNames(reason), n: active.length })
      : fmt(M.banDone, { reason: escapeNames(reason) })
  await postMessage(env, { channel: dmChannel, text })

  if (active.some((n) => n.status === 'pending')) await refreshDigest(env)
  await writeAudit(env.DB, actorId, 'ban', target, reason)
  await republishHome(env, target)
}

export async function runUnban(
  env: Env,
  actorId: string,
  target: string,
  viewId?: string
): Promise<void> {
  if (!(await guardAdmin(env, actorId))) return
  await clearBan(env.DB, target)
  await writeAudit(env.DB, actorId, 'unban', target)
  await republishHome(env, target)
  if (viewId) await updateView(env, viewId, await adminBansModal(env))
}

// --- erase everything ---
//
// Three ticks, all required, because a modal cannot show a typed "DELETE"
// confirmation twice without becoming a dare. The button itself is danger
// styled and sits alone at the bottom of the admin page.

export function adminEraseModal(): Record<string, unknown> {
  return modal({
    callback_id: 'admin_erase_all',
    title: M.eraseModalTitle,
    submit: M.eraseSubmit,
    close: M.cancel,
    blocks: [
      section(M.eraseWarn),
      input({
        block_id: 'block_erase',
        label: M.eraseTicksLabel,
        optional: true,
        element: checkboxes({
          action_id: 'ticks',
          options: [
            { text: M.eraseTick1, value: '1' },
            { text: M.eraseTick2, value: '2' },
            { text: M.eraseTick3, value: '3' },
          ],
        }),
      }),
    ],
  })
}

export async function submitEraseAll(
  env: Env,
  payload: any,
  ctx: ExecutionContext
): Promise<{ response_action: 'errors'; errors: Record<string, string> } | Record<string, never>> {
  const actorId: string = payload.user.id
  if (!(await guardAdmin(env, actorId))) return {}

  const ticks: { value: string }[] = payload.view.state.values?.block_erase?.ticks?.selected_options ?? []
  if (ticks.length < 3) {
    return { response_action: 'errors', errors: { block_erase: M.eraseErrChecks } }
  }

  await deleteAllImages(env).catch((err) => console.error('erase images failed', String(err)))
  const removed = await eraseAllNotes(env.DB)
  await writeAudit(env.DB, actorId, 'notes.erase_all', '', String(removed))
  ctx.waitUntil(
    (async () => {
      await refreshDigest(env)
      const dm = await openDm(env, actorId)
      await postMessage(env, { channel: dm, text: fmt(M.eraseDone, { n: removed }) })
      await republishHome(env, actorId, 'admin')
    })().catch((err) => console.error('erase all failed', String(err)))
  )
  return {}
}

// --- mailboxes ---
//
// An admin can look into one person's postbox and, if needed, clear the notes
// that have already been delivered. The picker submits into the same modal,
// so looking someone up never costs a second window.

function statusLabel(note: Note): string {
  switch (note.status) {
    case 'pending':
      return M.statusPending
    case 'approved':
      return M.statusApproved
    case 'sent':
      return M.statusSent
    case 'held':
      return M.statusHeld
    case 'withdrawn':
      return M.statusWithdrawn
    case 'rejected':
      return fmt(M.statusRejected, { reason: note.reject_reason ?? '' })
    case 'cancelled':
      return fmt(M.statusCancelled, { reason: note.reject_reason ?? '' })
    default:
      return note.status
  }
}

export function adminMailboxPickModal(): Record<string, unknown> {
  return modal({
    callback_id: 'admin_mailbox',
    title: M.mailboxModalTitle,
    submit: M.mailboxLookup,
    close: M.cancel,
    blocks: [
      input({
        block_id: 'block_mailbox_user',
        label: M.mailboxPickLabel,
        element: usersSelect({ action_id: 'user' }),
      }),
    ],
  })
}

export async function mailboxView(env: Env, recipientId: string): Promise<Record<string, unknown>> {
  const [name, plainName, notes, sent] = await Promise.all([
    userDisplayMrkdwn(env, recipientId),
    userDisplayPlain(env, recipientId),
    listRecipientNotes(env.DB, recipientId, 15),
    countSentForRecipient(env.DB, recipientId),
  ])

  // A header is plain text: the mrkdwn name would print its escapes.
  const blocks: Block[] = [header(fmt(M.mailboxTitle, { name: plainName }))]
  if (notes.length === 0) {
    blocks.push(section(fmt(M.mailboxNone, { name })))
  } else {
    for (const note of notes) {
      const when = note.created_at.slice(0, 16).replace('T', ' ')
      blocks.push(section(`*${statusLabel(note)}*\n${previewText(note.body, 300)}`))
      const sender = note.anonymous ? M.mailboxFromAnon : `<@${note.sender_id}>`
      blocks.push(
        context(
          fmt(M.mailboxFromTo, { sender, recipient: `<@${note.recipient_id}>` }),
          when
        )
      )
    }
  }

  const row: Block[] = [button({ action_id: 'admin_mailbox_back', text: M.mailboxBack })]
  if (sent > 0) {
    row.push(
      button({
        action_id: 'admin_mailbox_clear',
        text: fmt(M.mailboxClear, { n: sent }),
        style: 'danger',
        value: recipientId,
      })
    )
  } else {
    blocks.push(context(M.mailboxClearNone))
  }
  blocks.push(actions(...row))

  return modal({
    callback_id: 'admin_mailbox',
    title: M.mailboxModalTitle,
    close: M.close,
    blocks,
  })
}

// The picker's one submit: swap the view for that person's mailbox.
export async function submitAdminMailbox(
  env: Env,
  payload: any
): Promise<Record<string, unknown>> {
  if (!(await guardAdmin(env, payload.user.id))) return {}
  const target: string | undefined = payload.view.state.values?.block_mailbox_user?.user?.selected_user
  if (!target) return {}
  // Your own mailbox lists notes written to you, previews included: that is
  // the surprise every other screen keeps from a recipient.
  if (target === payload.user.id) {
    return { response_action: 'errors', errors: { block_mailbox_user: M.errMailboxSelf } }
  }
  return { response_action: 'update', view: await mailboxView(env, target) }
}

export async function mailboxClearConfirm(
  env: Env,
  recipientId: string
): Promise<Record<string, unknown>> {
  const [name, sent] = await Promise.all([
    userDisplayMrkdwn(env, recipientId),
    countSentForRecipient(env.DB, recipientId),
  ])
  return modal({
    callback_id: 'mailbox_clear_confirm',
    title: M.mailboxClearConfirmTitle,
    submit: M.mailboxClearSubmit,
    close: M.cancel,
    private_metadata: recipientId,
    blocks: [section(fmt(M.mailboxClearConfirmBody, { n: sent, name }))],
  })
}

// Destructive and deliberate: delete the delivered rows, audit it, and land
// back on the (now shorter) mailbox.
export async function submitMailboxClear(
  env: Env,
  payload: any,
  ctx: ExecutionContext
): Promise<Record<string, unknown>> {
  const actorId: string = payload.user.id
  if (!(await guardAdmin(env, actorId))) return {}
  const recipientId = String(payload.view.private_metadata ?? '')
  if (!recipientId) return {}
  await deleteImagesForSentRecipient(env, recipientId).catch((err) =>
    console.error('mailbox image cleanup failed', String(err))
  )
  const removed = await clearSentForRecipient(env.DB, recipientId)
  await writeAudit(env.DB, actorId, 'mailbox.clear', recipientId, String(removed))
  ctx.waitUntil(republishHome(env, recipientId).catch(() => {}))
  return { response_action: 'update', view: await mailboxView(env, recipientId) }
}

// --- opted-out list ---
//
// Read-only: who has opted out and when. Names are live mentions so the
// admin can open a profile straight from the list.
export async function adminOptedOutModal(env: Env): Promise<Record<string, unknown>> {
  const rows = await listOptedOut(env.DB)
  const blocks: Block[] = []
  if (rows.length === 0) {
    blocks.push(section(M.optedOutNone))
  } else {
    blocks.push(section(M.optedOutListTitle))
    const lines = rows.map((p) =>
      fmt(M.optedOutRow, {
        user: p.user_id,
        when: (p.opted_out_at ?? p.first_seen ?? '').slice(0, 16).replace('T', ' '),
      })
    )
    // One section tops out at 3000 characters: wrap long lists.
    let chunk = ''
    for (const line of lines) {
      const next = chunk ? `${chunk}\n${line}` : line
      if (chunk && next.length > 2800) {
        blocks.push(section(chunk))
        chunk = line
      } else {
        chunk = next
      }
    }
    if (chunk) blocks.push(section(chunk))
  }
  return modal({
    callback_id: 'admin_opted_out',
    title: M.optedOutModalTitle,
    close: M.close,
    blocks,
  })
}

// --- audit ---

const AUDIT_ACTIONS: Record<string, string> = {
  settings: M.auditSettings,
  'reviewer.add': M.auditReviewerAdd,
  'reviewer.remove': M.auditReviewerRemove,
  'admin.add': M.auditAdminAdd,
  'admin.remove': M.auditAdminRemove,
  ban: M.auditBan,
  unban: M.auditUnban,
  'notes.erase_all': M.auditEraseAll,
  'mailbox.clear': M.auditMailboxClear,
  'dm.send': M.auditDmSend,
  'dm.retract': M.auditDmRetract,
  'dm.edit': M.auditDmEdit,
}

export async function adminAuditModal(env: Env): Promise<Record<string, unknown>> {
  const rows = await recentAudit(env.DB, 50)
  const blocks: Block[] = []
  if (rows.length === 0) {
    blocks.push(section(M.auditEmpty))
  } else {
    for (const r of rows) {
      const when = r.created_at.slice(0, 16).replace('T', ' ')
      const action = AUDIT_ACTIONS[r.action] ?? r.action
      const target =
        r.target && /^[UW][A-Z0-9]+$/.test(r.target) ? `<@${r.target}>` : (r.target ?? '')
      const vars = { when, actor: r.actor_id, action, target }
      const text = target
        ? r.detail
          ? fmt(M.auditRowDetail, { ...vars, detail: escapeNames(r.detail) })
          : fmt(M.auditRowTarget, vars)
        : fmt(M.auditRow, vars)
      blocks.push(section(text))
    }
  }
  return modal({
    callback_id: 'admin_audit',
    title: M.auditModalTitle,
    close: M.close,
    blocks,
  })
}

// --- bulk notes overview (private access + recent groups) ---

export async function adminBulkModal(env: Env): Promise<Record<string, unknown>> {
  const s = await allSettings(env.DB)
  const ids = parseAllowList(s.bulk_access)
  const names = await Promise.all(ids.map((id) => userDisplayMrkdwn(env, id)))
  const groups = await listRecentBulkGroups(env.DB, 15)
  const blocks: Block[] = [
    section(M.bulkAdminAccessTitle),
    ids.length > 0 ? section(names.join(', ')) : section(M.bulkAdminAccessNone),
    context(M.bulkAdminAccessHint),
    divider(),
    section(M.bulkAdminGroupsTitle),
  ]
  if (groups.length === 0) {
    blocks.push(section(M.bulkAdminGroupsNone))
  } else {
    for (const g of groups) {
      blocks.push(
        section(
          fmt(M.bulkAdminGroupRow, {
            status: bulkGroupStatusLabel(g),
            n: g.note_count,
            sender: g.sender_id,
            when: g.created_at.slice(0, 16).replace('T', ' '),
          })
        )
      )
    }
  }
  return modal({
    callback_id: 'admin_bulk',
    title: M.bulkAdminModalTitle,
    close: M.close,
    blocks,
  })
}

// --- numbers ---

export async function adminNumbersModal(env: Env): Promise<Record<string, unknown>> {
  const counts = await env.DB
    .prepare('SELECT status, COUNT(*) AS n FROM notes GROUP BY status')
    .all<{ status: string; n: number }>()
  const by: Record<string, number> = {}
  for (const row of counts.results ?? []) by[row.status] = row.n
  const senders = await env.DB
    .prepare('SELECT COUNT(DISTINCT sender_id) AS n FROM notes')
    .first<{ n: number }>()
  const recipients = await env.DB
    .prepare('SELECT COUNT(DISTINCT recipient_id) AS n FROM notes')
    .first<{ n: number }>()
  const optedOut = await countOptedOut(env.DB)
  const banned = await env.DB
    .prepare('SELECT COUNT(*) AS n FROM people WHERE banned = 1')
    .first<{ n: number }>()
  const admins = await env.DB
    .prepare('SELECT COUNT(*) AS n FROM people WHERE is_admin = 1 OR user_id = ?1')
    .bind(env.OWNER_ID)
    .first<{ n: number }>()

  const nums: { label: string; value: number }[] = [
    { label: M.numPending, value: by.pending ?? 0 },
    { label: M.numApproved, value: by.approved ?? 0 },
    { label: M.numSent, value: by.sent ?? 0 },
    { label: M.numRejected, value: by.rejected ?? 0 },
    { label: M.numHeld, value: by.held ?? 0 },
    { label: M.numWithdrawn, value: by.withdrawn ?? 0 },
    { label: M.numCancelled, value: by.cancelled ?? 0 },
    { label: M.numSenders, value: senders?.n ?? 0 },
    { label: M.numRecipients, value: recipients?.n ?? 0 },
    { label: M.numOptedOut, value: optedOut },
    { label: M.numBanned, value: banned?.n ?? 0 },
    { label: M.numAdmins, value: admins?.n ?? 0 },
  ]
  const field = (n: { label: string; value: number }) => `*${n.label}*\n${n.value}`
  return modal({
    callback_id: 'admin_numbers',
    title: M.numbersModalTitle,
    close: M.close,
    blocks: [
      sectionFields(...nums.slice(0, 6).map(field)),
      sectionFields(...nums.slice(6, 12).map(field)),
    ],
  })
}

// --- sender leaderboard ---
// Ranking of who has sent the most live notes (pending, approved or sent;
// rejected/withdrawn/cancelled, demo notes and anonymous notes don't count).

export interface SenderTally {
  user_id: string
  total: number
  approved: number
  pending: number
  sent: number
}

export async function senderTallies(db: D1Database): Promise<SenderTally[]> {
  const rows = await db
    .prepare(
      `SELECT sender_id AS user_id,
         COUNT(*) AS total,
         SUM(CASE WHEN status = 'approved' THEN 1 ELSE 0 END) AS approved,
         SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END) AS pending,
         SUM(CASE WHEN status = 'sent' THEN 1 ELSE 0 END) AS sent,
         MAX(created_at) AS last_at
       FROM notes
       WHERE demo = 0 AND anonymous = 0 AND status IN ('pending', 'approved', 'sent')
       GROUP BY sender_id
       ORDER BY total DESC, last_at DESC`
    )
    .all<SenderTally & { last_at: string }>()
  return (rows.results ?? []).map((r) => ({
    user_id: r.user_id,
    total: r.total,
    approved: r.approved,
    pending: r.pending,
    sent: r.sent,
  }))
}

const SENDER_BOARD_MAX = 50
const SENDER_ROWS_PER_SECTION = 10

export function senderLeaderboardRows(tallies: SenderTally[], viewerId: string): string[] {
  return tallies.slice(0, SENDER_BOARD_MAX).map((t, i) => {
    const place =
      i === 0
        ? ':first_place_medal:'
        : i === 1
          ? ':second_place_medal:'
          : i === 2
            ? ':third_place_medal:'
            : `${i + 1}.`
    const you = t.user_id === viewerId ? ` ${M.leaderboardYou}` : ''
    return `${place} <@${t.user_id}>${you} — ${fmt(M.senderLeaderboardRow, {
      total: t.total,
      approved: t.approved,
      pending: t.pending,
      sent: t.sent,
    })}`
  })
}

export async function senderLeaderboardModal(
  env: Env,
  viewerId: string
): Promise<Record<string, unknown>> {
  const tallies = await senderTallies(env.DB)
  const blocks: Block[] = []
  if (tallies.length === 0) {
    blocks.push(section(M.senderLeaderboardNone))
  } else {
    const totals = tallies.reduce(
      (acc, t) => ({
        total: acc.total + t.total,
        approved: acc.approved + t.approved,
        pending: acc.pending + t.pending,
        sent: acc.sent + t.sent,
      }),
      { total: 0, approved: 0, pending: 0, sent: 0 }
    )
    blocks.push(
      context(fmt(M.senderLeaderboardTotal, { ...totals, people: tallies.length }))
    )
    const rows = senderLeaderboardRows(tallies, viewerId)
    for (let i = 0; i < rows.length; i += SENDER_ROWS_PER_SECTION) {
      blocks.push(section(rows.slice(i, i + SENDER_ROWS_PER_SECTION).join('\n')))
    }
    if (tallies.length > SENDER_BOARD_MAX) {
      blocks.push(context(fmt(M.rolesMore, { n: tallies.length - SENDER_BOARD_MAX })))
    }
  }
  return modal({
    callback_id: 'admin_sender_leaderboard',
    title: M.senderLeaderboardModalTitle,
    close: M.close,
    blocks,
  })
}

// --- stats canvas ---

export function statsHash(md: string): string {
  // FNV-1a: stable, small, good enough to notice changed numbers.
  let h = 0x811c9dc5
  for (let i = 0; i < md.length; i++) {
    h ^= md.charCodeAt(i)
    h = Math.imul(h, 0x01000193) >>> 0
  }
  return h.toString(16)
}

// Canvas markdown mentions a person as ![](@U123): Slack draws their name,
// and it stays right when they change it.
export function reviewerLines(
  tallies: ReviewerTally[],
  names: Record<string, string> = {}
): string[] {
  if (tallies.length === 0) return [`- ${M.statsReviewersNone}`]
  const totals = tallies.reduce(
    (acc, t) => ({ approved: acc.approved + t.approved, rejected: acc.rejected + t.rejected }),
    { approved: 0, rejected: 0 }
  )
  return [
    ...tallies.map(
      (t) =>
        `- ${names[t.user_id] ?? 'a reviewer'} — ${fmt(M.statsReviewerRow, {
          n: t.total,
          approved: t.approved,
          rejected: t.rejected,
        })}`
    ),
    '',
    `_${fmt(M.statsReviewersTotal, {
      n: totals.approved + totals.rejected,
      people: tallies.length,
      approved: totals.approved,
      rejected: totals.rejected,
    })}_`,
  ]
}

export async function statsMarkdown(env: Env): Promise<string> {
  const [counts, optedOut, admins, s, tallies] = await Promise.all([
    statusCounts(env.DB),
    countOptedOut(env.DB),
    env.DB.prepare('SELECT COUNT(*) AS n FROM people WHERE is_admin = 1 OR user_id = ?1').bind(env.OWNER_ID).first<{ n: number }>(),
    allSettings(env.DB),
    reviewerTallies(env.DB),
  ])
  const senders = await env.DB
    .prepare('SELECT COUNT(DISTINCT sender_id) AS n FROM notes')
    .first<{ n: number }>()
  const recipients = await env.DB
    .prepare('SELECT COUNT(DISTINCT recipient_id) AS n FROM notes')
    .first<{ n: number }>()
  // Plain display names, never Slack mention syntax: the canvas is replaced on
  // every stats change, and re-mentioning reviewers each time pinged them.
  const reviewerNames: Record<string, string> = {}
  for (const t of tallies) {
    try {
      const row = await env.DB
        .prepare('SELECT name, display, real FROM user_names WHERE user_id = ?1')
        .bind(t.user_id)
        .first<{ name?: string; display?: string; real?: string }>()
      const plain = row?.display?.trim() || row?.real?.trim() || row?.name?.trim()
      if (plain) reviewerNames[t.user_id] = plain
    } catch {
      // fall back to a generic label
    }
  }

  // Canvas markdown collapses single newlines into one paragraph, so every
  // line here is a bullet and every group gets its own heading.
  const bullet = (label: string, value: string | number) => `- *${label}* — ${value}`
  const when = (iso: string | undefined) =>
    iso ? `${iso.slice(0, 16).replace('T', ' ')} UTC` : 'not set'

  return [
    '## live now',
    '',
    bullet(M.numPending, counts.pending ?? 0),
    bullet(M.numApproved, counts.approved ?? 0),
    bullet(M.numSent, counts.sent ?? 0),
    '',
    '## decided',
    '',
    bullet(M.numRejected, counts.rejected ?? 0),
    bullet(M.numHeld, counts.held ?? 0),
    bullet(M.numWithdrawn, counts.withdrawn ?? 0),
    bullet(M.numCancelled, counts.cancelled ?? 0),
    '',
    '## people',
    '',
    bullet(M.numSenders, senders?.n ?? 0),
    bullet(M.numRecipients, recipients?.n ?? 0),
    bullet(M.numOptedOut, optedOut),
    bullet(M.numAdmins, admins?.n ?? 0),
    '',
    `## ${M.statsReviewersHeading}`,
    '',
    ...reviewerLines(tallies, reviewerNames),
    '',
    '## schedule',
    '',
    bullet(M.setSubmissionsOpen, when(s.submissions_open)),
    bullet(M.setSubmissionsClose, when(s.submissions_close)),
    bullet(M.setReviewClose, when(s.review_close)),
    '',
    '## limits',
    '',
    bullet(M.setCapPair, s.cap_pair ?? ''),
    bullet(M.setCapSender, s.cap_sender ?? ''),
    bullet(M.setCapRecipient, s.cap_recipient ?? ''),
    '',
    `_Delivery: 25 December, local midnight, everything at once._`,
  ].join('\n')
}

// Stats canvas updates and the admin button share one D1 lock, so two clicks
// (or the cron and a click) can never create two canvases or edit the same
// canvas out of order. With the lock held, the saved canvas is edited in
// place; only if none exists yet is one created.
const CANVAS_LOCK_KEY = 'stats_canvas_lock'
const CANVAS_LOCK_MS = 30_000
const CANVAS_FAIL_BACKOFF_MS = 10 * 60_000

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function takeCanvasLock(env: Env): Promise<boolean> {
  const now = new Date().toISOString()
  const stale = new Date(Date.now() - CANVAS_LOCK_MS).toISOString()
  const res = await env.DB
    .prepare(
      `INSERT INTO settings (key, value) VALUES ('${CANVAS_LOCK_KEY}', ?1)
       ON CONFLICT(key) DO UPDATE SET value = ?1 WHERE settings.value < ?2 OR settings.value = ''`
    )
    .bind(now, stale)
    .run()
  return (res.meta?.changes ?? 0) > 0
}

async function releaseCanvasLock(env: Env): Promise<void> {
  await env.DB.prepare("UPDATE settings SET value = '' WHERE key = ?1")
    .bind(CANVAS_LOCK_KEY)
    .run()
    .catch(() => {})
}

export interface StatsCanvasSync {
  created: boolean
  changed: boolean
  url: string
  md: string
  hash: string
}

export async function syncStatsCanvas(
  env: Env,
  opts: { waitMs?: number; respectBackoff?: boolean } = {}
): Promise<StatsCanvasSync | null> {
  let locked = false
  const deadline = Date.now() + (opts.waitMs ?? 0)
  for (;;) {
    locked = await takeCanvasLock(env)
    if (locked || Date.now() >= deadline) break
    await sleep(120)
  }
  if (!locked) return null
  try {
    clearSettingsCache()
    const settings = await allSettings(env.DB)
    const md = await statsMarkdown(env)
    const hash = statsHash(md)
    const saved: string = settings.stats_canvas_url ?? ''
    const canvasId = saved.split('/').filter(Boolean).pop() ?? ''
    if (canvasId) {
      if (hash === settings.stats_canvas_hash) {
        return { created: false, changed: false, url: saved, md, hash }
      }
      if (
        opts.respectBackoff &&
        settings.stats_canvas_attempt_hash === hash &&
        settings.stats_canvas_attempt_at &&
        Date.now() - Date.parse(settings.stats_canvas_attempt_at) < CANVAS_FAIL_BACKOFF_MS
      ) {
        return { created: false, changed: false, url: saved, md, hash }
      }
      await setSettings(env.DB, {
        stats_canvas_attempt_hash: hash,
        stats_canvas_attempt_at: new Date().toISOString(),
      })
      await editCanvas(env, canvasId, md)
      await setSettings(env.DB, { stats_canvas_hash: hash })
      return { created: false, changed: true, url: saved, md, hash }
    }
    const id = await createCanvas(env, M.statsCanvasTitle.replace('{app}', M.homeTitle), md)
    const url = `https://app.slack.com/docs/${id}`
    await setSettings(env.DB, {
      stats_canvas_url: url,
      stats_canvas_hash: hash,
      stats_canvas_attempt_hash: '',
      stats_canvas_attempt_at: '',
    })
    return { created: true, changed: true, url, md, hash }
  } finally {
    await releaseCanvasLock(env)
  }
}

export async function runStatsCanvas(env: Env, actorId: string): Promise<void> {
  const dm = await openDm(env, actorId)
  try {
    const res = await syncStatsCanvas(env, { waitMs: 1200 })
    if (res) {
      await postMessage(env, { channel: dm, text: fmt(M.statsCanvasLink, { url: res.url }) })
      return
    }
    const md = await statsMarkdown(env)
    await postMessage(env, { channel: dm, text: `${M.statsCanvasFallback}\n\n${md}` })
  } catch (err) {
    console.error('canvas failed', String(err))
    try {
      const md = await statsMarkdown(env)
      await postMessage(env, { channel: dm, text: `${M.statsCanvasFallback}\n\n${md}` })
    } catch (inner) {
      console.error('canvas fallback failed', String(inner))
    }
  }
}

// --- demo mode ---

export async function adminDemoModal(env: Env): Promise<Record<string, unknown>> {
  const s = await allSettings(env.DB)
  const demo = await demoState(env)
  const members = await listDemoMembers(env.DB)
  const clockInitial =
    demo.clock !== null
      ? demo.clock
      : Number.isNaN(Date.parse(s.demo_now ?? ''))
        ? undefined
        : Date.parse(s.demo_now ?? '')

  const blocks: Block[] = [
    section(M.demoIntro),
    input({
      block_id: 'block_demo_clock',
      label: M.demoDateLabel,
      hint: M.demoDateHint,
      optional: true,
      element: datetimePicker({
        action_id: 'clock',
        initial: clockInitial,
      }),
    }),
    section(
      demo.on && demo.clock !== null
        ? fmt(M.statusDemoOn, { when: fmtUtc(demo.clock) })
        : M.statusDemoOff
    ),
    input({
      block_id: 'block_demo_invite',
      label: M.demoInviteLabel,
      optional: true,
      element: usersSelect({ action_id: 'invite', placeholder: M.demoInviteLabel }),
    }),
  ]

  if (members.length === 0) {
    blocks.push(section(M.demoNone))
  } else {
    blocks.push(section(M.demoListTitle))
    const names = await Promise.all(members.map((p) => userDisplayPlain(env, p.user_id)))
    for (let i = 0; i < members.length; i += 5) {
      const slice = members.slice(i, i + 5)
      blocks.push(
        actions(
          ...slice.map((p, j) =>
            button({
              action_id: `admin_demo_remove:${p.user_id}`,
              text: fmt(M.demoRemoveNamed, {
                name: names[i + j] ?? p.user_id,
              }),
              style: 'danger',
              value: p.user_id,
            })
          )
        )
      )
    }
  }

  blocks.push(
    actions(
      button({
        action_id: demo.on ? 'admin_demo_off' : 'admin_demo_on',
        text: demo.on ? M.demoOff : M.demoOn,
        style: demo.on ? 'danger' : 'primary',
      }),
      button({ action_id: 'admin_demo_advance_1', text: M.demoAdvance1, value: '1' }),
      button({ action_id: 'admin_demo_advance_6', text: M.demoAdvance6, value: '6' })
    )
  )

  return modal({
    callback_id: 'admin_demo',
    title: M.demoModalTitle,
    submit: M.demoInviteSubmit,
    close: M.cancel,
    // What the picker opened on, so an untouched picker is not read back as
    // "set the clock to when I opened this".
    private_metadata: clockInitial === undefined ? '' : String(Math.floor(clockInitial / 1000)),
    blocks,
  })
}

export async function submitAdminDemo(
  env: Env,
  payload: any,
  ctx: ExecutionContext
): Promise<{ response_action: 'errors'; errors: Record<string, string> } | Record<string, never>> {
  if (!(await guardAdmin(env, payload.user.id))) return {}
  const values = payload.view.state.values ?? {}
  const clockState = values.block_demo_clock?.clock
  const invite: string | undefined = values.block_demo_invite?.invite?.selected_user

  let clockIso = ''
  if (typeof clockState?.selected_date_time === 'number') {
    if (String(clockState.selected_date_time) !== String(payload.view.private_metadata ?? '')) {
      clockIso = new Date(clockState.selected_date_time * 1000).toISOString()
    }
  } else {
    const clockRaw: string = (clockState?.value ?? '').trim()
    if (clockRaw !== '') {
      const t = Date.parse(clockRaw)
      if (Number.isNaN(t)) {
        return { response_action: 'errors', errors: { block_demo_clock: M.demoErrDate } }
      }
      clockIso = new Date(t).toISOString()
    }
  }

  const actorId: string = payload.user.id
  ctx.waitUntil(
    applyDemoInvite(env, actorId, { clockIso, invite }).catch((err) =>
      console.error('demo invite failed', String(err))
    )
  )
  return {}
}

async function applyDemoInvite(
  env: Env,
  actorId: string,
  opts: { clockIso: string; invite?: string }
): Promise<void> {
  if (opts.clockIso) await moveDemoClock(env, actorId, opts.clockIso)
  if (opts.invite) await inviteToDemo(env, actorId, opts.invite)
}

// Buttons inside the demo modal: toggle the master switch, jump the clock,
// drop an invite. Each refreshes the open modal so the buttons stay honest.
export async function runDemoToggle(
  env: Env,
  actorId: string,
  on: boolean,
  viewId?: string
): Promise<void> {
  await setDemoMode(env, actorId, on)
  if (viewId) await updateView(env, viewId, await adminDemoModal(env))
  await republishHome(env, actorId, 'admin')
}

export async function runDemoAdvance(
  env: Env,
  actorId: string,
  hours: number,
  viewId?: string
): Promise<void> {
  const demo = await demoState(env)
  if (!demo.on) return
  const base = demo.clock ?? Date.now()
  await moveDemoClock(env, actorId, new Date(base + hours * 3_600_000).toISOString())
  if (viewId) await updateView(env, viewId, await adminDemoModal(env))
}

export async function runDemoRemove(
  env: Env,
  actorId: string,
  userId: string,
  viewId?: string
): Promise<void> {
  await removeFromDemo(env, actorId, userId)
  if (viewId) await updateView(env, viewId, await adminDemoModal(env))
}
