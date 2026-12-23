// Interactivity routing. Block actions run entirely in ctx.waitUntil after a
// fast {} ack; view submissions run validation synchronously (Slack needs
// response_action errors) and push every Slack call into waitUntil.

import {
  adminAuditModal,
  adminBansModal,
  adminBulkModal,
  adminDemoModal,
  adminEraseModal,
  adminLimitsModal,
  adminMailboxPickModal,
  adminNumbersModal,
  adminOptedOutModal,
  adminPermissionsModal,
  adminRolesModal,
  adminScheduleModal,
  senderLeaderboardModal,
  mailboxClearConfirm,
  submitAdminMailbox,
  submitEraseAll,
  submitMailboxClear,
  runDemoAdvance,
  runStatsCanvas,
  runDemoRemove,
  runDemoToggle,
  runRoleRemove,
  runUnban,
  submitAdminBans,
  submitAdminDemo,
  submitAdminRoles,
  submitAdminSettings,
} from './admin'
import type { Env } from './config'
import { logDebug } from './debug'
import { optOutWarnModal, runOptIn, runOptOut } from './flow-optout'
import { M } from './messages'
import { republishHome } from './home'
import {
  openRejectModal,
  openRetractModal,
  runApprove,
  runSenderRequestReview,
  submitReject,
  submitRetract,
} from './flow-review'
import { openWriteModal, submitAiOptIn, submitWrite } from './flow-send'
import {
  bulkComposeModal,
  bulkRejectModal,
  isBulkAllowed,
  runAiToManual,
  runBulkAiToManual,
  runBulkApprove,
  runBulkSenderRequestReview,
  submitBulkCompose,
  submitBulkConfirm,
  submitBulkRecipients,
  submitBulkReject,
} from './bulk'
import { allSettings } from './settings'
import { openImagesModal } from './flow-images'
import {
  adminDmEditModal,
  runDmRetract,
  runSendDmExport,
  sendDmModal,
  submitAdminDmEdit,
  submitSendDmCompose,
  submitSendDmConfirm,
  submitSendDmMode,
} from './senddm'
import { runThanks } from './flow-thanks'
import { openWithdrawModal, submitWithdraw } from './flow-withdraw'
import { openEditModal, submitEdit } from './flow-edit'
import { adminPingModal, submitAdminPing } from './ping'
import { parseReviewValue } from './cards'
import { ensurePerson, setAiOptIn, setHomeTab } from './people'
import { canReview, isAdmin } from './roles'
import { leaderboardModal } from './reviewers'
import { openView, postEphemeral, updateView } from './slack'

const log = (what: string, err: unknown) => console.error(what, String(err))

export async function handleInteractivity(
  env: Env,
  payload: any,
  ctx: ExecutionContext
): Promise<Record<string, unknown>> {
  try {
    if (payload.type === 'block_actions') {
      const action = payload.actions?.[0]
      const trigger = payload.trigger_id ?? payload.interactivity_pointer ?? ''
      // Logged after the fact so the log itself never delays the modal.
      ctx.waitUntil(
        dispatchAction(env, payload)
          .then(() =>
            logDebug(env.DB, 'click ok', `${action?.action_id ?? 'none'} trigger=${trigger ? 'yes' : 'no'}`)
          )
          .catch((err) => {
            log('action failed', err)
            const channel = payload.channel?.id
            if (channel && payload.user?.id) {
              postEphemeral(env, channel, payload.user.id, M.errActionFailed).catch(() => {})
            }
            return logDebug(
              env.DB,
              'click failed',
              `${action?.action_id ?? 'none'} trigger=${trigger ? 'yes' : 'no'} ${String(err)}`
            )
          })
      )
      return {}
    }
    if (payload.type === 'view_submission') {
      return await dispatchView(env, payload, ctx)
    }
  } catch (err) {
    log('interactivity failed', err)
  }
  return {}
}

async function dispatchAction(env: Env, payload: any): Promise<void> {
  const action = payload.actions?.[0]
  if (!action) return
  const actor: string = payload.user.id
  const actionId: string = action.action_id
  // Slack only opens a modal when the click's trigger travels with it.
  const trigger: string = payload.trigger_id ?? payload.interactivity_pointer ?? ''

  if (actionId.startsWith('admin_')) {
    const { person } = await ensurePerson(env.DB, actor)
    if (!isAdmin(env, person)) return
  }
  // Bulk composer actions are private-access; bulk review actions are normal
  // reviewer actions (guarded inside their handlers).
  if (actionId === 'bulk_new') {
    if (!isBulkAllowed(await allSettings(env.DB), actor)) return
  }

  // The demo switch also sits on the home tab, and a home view cannot be
  // updated as a modal.
  const modalId: string | undefined = payload.view?.type === 'modal' ? payload.view.id : undefined

  // Repeat buttons (one per person) carry the target in their id, so these
  // match on the prefix rather than the whole string.
  if (actionId.startsWith('admin_unban')) {
    return runUnban(env, actor, action.value, payload.view?.id)
  }
  if (actionId.startsWith('admin_demo_advance')) {
    return runDemoAdvance(env, actor, Number(action.value) || 1, payload.view?.id)
  }
  if (actionId.startsWith('admin_role_remove_reviewer')) {
    return runRoleRemove(env, actor, 'reviewer', action.value, payload.view?.id)
  }
  if (actionId.startsWith('admin_role_remove_admin')) {
    return runRoleRemove(env, actor, 'admin', action.value, payload.view?.id)
  }
  if (actionId.startsWith('admin_demo_remove')) {
    return runDemoRemove(env, actor, action.value, payload.view?.id)
  }
  if (actionId.startsWith('bulk_review_approve')) {
    const groupId = Number(actionId.split(':')[1] ?? action.value)
    return runBulkApprove(env, actor, groupId)
  }
  if (actionId.startsWith('bulk_review_reject')) {
    const groupId = Number(actionId.split(':')[1] ?? action.value)
    const { person } = await ensurePerson(env.DB, actor)
    if (!(await canReview(env, person))) return
    return openView(env, actor, bulkRejectModal(groupId), trigger)
  }
  if (actionId.startsWith('sender_request_review')) {
    const noteId = Number(actionId.split(':')[1] ?? action.value)
    return runSenderRequestReview(env, actor, noteId)
  }
  if (actionId.startsWith('bulk_sender_request_review')) {
    const groupId = Number(actionId.split(':')[1] ?? action.value)
    return runBulkSenderRequestReview(env, actor, groupId)
  }
  if (actionId.startsWith('bulk_ai_to_manual')) {
    const groupId = Number(actionId.split(':')[1] ?? action.value)
    return runBulkAiToManual(env, actor, groupId)
  }

  switch (actionId) {
    case 'write_note':
      return openWriteModal(env, actor, trigger)
    case 'withdraw':
      return openWithdrawModal(env, actor, Number(action.value), trigger)
    case 'edit_note':
      return openEditModal(env, actor, Number(action.value), trigger)
    case 'opt_out':
      return openView(env, actor, optOutWarnModal(), trigger)
    case 'opt_in':
      return runOptIn(env, actor)
    case 'ai_opt_in':
    case 'ai_opt_out': {
      await ensurePerson(env.DB, actor)
      await setAiOptIn(env.DB, actor, actionId === 'ai_opt_in')
      await republishHome(env, actor)
      return
    }
    case 'bulk_new':
      return openView(env, actor, await bulkComposeModal(env, actor), trigger)
    case 'ai_to_manual':
      return runAiToManual(env, actor, Number(action.value))
    case 'admin_bulk':
      return openView(env, actor, await adminBulkModal(env), trigger)
    case 'home_tab_bulk': {
      if (!isBulkAllowed(await allSettings(env.DB), actor)) return
      await setHomeTab(env.DB, actor, 'bulk')
      await republishHome(env, actor, 'bulk')
      return
    }
    case 'note_thanks':
      return runThanks(env, actor, String(action.value ?? ''))
    case 'note_images':
      return openImagesModal(env, actor, String(action.value ?? ''), trigger)
    case 'admin_send_dm':
      return openView(env, actor, sendDmModal(), trigger)
    case 'admin_dm_export':
      return runSendDmExport(env, actor, payload)
    case 'admin_dm_retract':
      return runDmRetract(env, actor, Number(action.value), payload.channel?.id)
    case 'admin_dm_edit':
      return openView(env, actor, await adminDmEditModal(env, Number(action.value)), trigger)
    case 'admin_ping':
      return openView(env, actor, await adminPingModal(env), trigger)
    case 'admin_stats_canvas':
      return runStatsCanvas(env, actor)
    // The value carries the note id and a tag of the text the card shows, so
    // a card left behind by a sender's edit cannot decide the new text.
    case 'review_approve': {
      const { noteId, tag } = parseReviewValue(action.value)
      return runApprove(env, actor, noteId, { tag, channel: payload.channel?.id })
    }
    case 'review_reject': {
      const { noteId, tag } = parseReviewValue(action.value)
      return openRejectModal(env, actor, noteId, trigger, tag)
    }
    case 'review_retract':
      return openRetractModal(env, actor, Number(action.value), trigger)
    case 'admin_settings_schedule':
      return openView(env, actor, await adminScheduleModal(env), trigger)
    case 'admin_settings_permissions':
      return openView(env, actor, await adminPermissionsModal(env), trigger)
    case 'admin_settings_limits':
      return openView(env, actor, await adminLimitsModal(env), trigger)
    case 'admin_mailbox':
      return openView(env, actor, adminMailboxPickModal(), trigger)
    case 'admin_erase_all':
      return openView(env, actor, adminEraseModal(), trigger)
    case 'admin_mailbox_back':
      return updateView(env, payload.view?.id, adminMailboxPickModal())
    case 'admin_mailbox_clear':
      return updateView(env, payload.view?.id, await mailboxClearConfirm(env, action.value))
    case 'admin_roles':
      return openView(env, actor, await adminRolesModal(env), trigger)
    case 'admin_bans':
      return openView(env, actor, await adminBansModal(env), trigger)
    case 'reviewer_leaderboard': {
      const { person } = await ensurePerson(env.DB, actor)
      if (!(await canReview(env, person))) return
      return openView(env, actor, await leaderboardModal(env, actor), trigger)
    }
    case 'admin_opted_out':
      return openView(env, actor, await adminOptedOutModal(env), trigger)
    case 'admin_audit':
      return openView(env, actor, await adminAuditModal(env), trigger)
    case 'admin_numbers':
      return openView(env, actor, await adminNumbersModal(env), trigger)
    case 'admin_sender_leaderboard':
      return openView(env, actor, await senderLeaderboardModal(env, actor), trigger)
    case 'admin_demo':
      return openView(env, actor, await adminDemoModal(env), trigger)
    case 'admin_demo_on':
      return runDemoToggle(env, actor, true, modalId)
    case 'admin_demo_off':
      return runDemoToggle(env, actor, false, modalId)
    // home_notes_page stays as an alias for views published before the
    // previous/next buttons got distinct action ids (Slack rejects duplicate
    // action ids within one actions block).
    case 'home_notes_page':
    case 'home_notes_prev':
    case 'home_notes_next': {
      const wantedPage = Math.max(1, Number.parseInt(String(action.value ?? '1'), 10) || 1)
      await republishHome(env, actor, 'notes', wantedPage)
      return
    }
    case 'home_tab_notes':
    case 'home_tab_admin': {
      const wanted = actionId === 'home_tab_admin' ? 'admin' : 'notes'
      if (wanted === 'admin') {
        const { person } = await ensurePerson(env.DB, actor)
        if (!isAdmin(env, person)) return
      }
      await setHomeTab(env.DB, actor, wanted)
      await republishHome(env, actor, wanted)
      return
    }
  }
}

async function dispatchView(
  env: Env,
  payload: any,
  ctx: ExecutionContext
): Promise<Record<string, unknown>> {
  switch (payload.view.callback_id) {
    case 'write_note':
      return submitWrite(env, payload, ctx)
    case 'ai_opt_in':
      return submitAiOptIn(env, payload, ctx)
    case 'reject_reason':
      return submitReject(env, payload, ctx)
    case 'retract':
      return submitRetract(env, payload, ctx)
    case 'withdraw_confirm':
      return submitWithdraw(env, payload, ctx)
    case 'edit_note':
      return submitEdit(env, payload, ctx)
    case 'opt_out_confirm':
      ctx.waitUntil(runOptOut(env, payload.user.id).catch((err) => log('opt out failed', err)))
      return {}
    case 'admin_settings_schedule':
    case 'admin_settings_permissions':
    case 'admin_settings_limits':
      return submitAdminSettings(env, payload, ctx)
    case 'admin_send_dm':
      return submitSendDmMode(env, payload)
    case 'admin_send_dm_compose':
      return submitSendDmCompose(env, payload)
    case 'admin_send_dm_confirm':
      return submitSendDmConfirm(env, payload, ctx)
    case 'admin_dm_edit':
      return submitAdminDmEdit(env, payload)
    case 'admin_ping':
      return submitAdminPing(env, payload)
    case 'admin_mailbox':
      return submitAdminMailbox(env, payload)
    case 'admin_erase_all':
      return submitEraseAll(env, payload, ctx)
    case 'mailbox_clear_confirm':
      return submitMailboxClear(env, payload, ctx)
    case 'bulk_compose':
      return submitBulkCompose(env, payload)
    case 'bulk_recipients':
      return submitBulkRecipients(env, payload)
    case 'bulk_confirm':
      return submitBulkConfirm(env, payload, ctx)
    case 'bulk_reject_reason':
      return submitBulkReject(env, payload, ctx)
    case 'admin_roles':
      return submitAdminRoles(env, payload, ctx)
    case 'admin_bans':
      return submitAdminBans(env, payload, ctx)
    case 'admin_demo':
      return submitAdminDemo(env, payload, ctx)
    default:
      return {}
  }
}
