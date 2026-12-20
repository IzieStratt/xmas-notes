// Interactivity routing. Block actions run entirely in ctx.waitUntil after a
// fast {} ack; view submissions run validation synchronously (Slack needs
// response_action errors) and push every Slack call into waitUntil.

import {
  adminAuditModal,
  adminBansModal,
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
  submitReject,
  submitRetract,
} from './flow-review'
import { openWriteModal, submitWrite } from './flow-send'
import {
  bulkUploadModal,
  isBulkAllowed,
  runBulkCancel,
  runBulkSend,
  submitBulkUpload,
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
import { ensurePerson, setHomeTab } from './people'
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
  // Bulk settings (BETA): everyone, admins included, must be on the list.
  if (actionId.startsWith('bulk_')) {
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
  if (actionId.startsWith('bulk_send')) {
    const batchId = Number(actionId.split(':')[1] ?? action.value)
    const viewId = payload.view?.type === 'modal' ? payload.view.id : undefined
    return runBulkSend(env, actor, batchId, viewId)
  }

  switch (actionId) {
    case 'write_note':
      return openWriteModal(env, actor, trigger)
    case 'withdraw':
      return openWithdrawModal(env, actor, Number(action.value), trigger)
    case 'opt_out':
      return openView(env, actor, optOutWarnModal(), trigger)
    case 'opt_in':
      return runOptIn(env, actor)
    case 'bulk_upload':
      return openView(env, actor, bulkUploadModal(), trigger)
    case 'bulk_cancel':
      return runBulkCancel(env, actor, Number(action.value), payload.view?.id)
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
    case 'admin_stats_canvas':
      return runStatsCanvas(env, actor)
    case 'review_approve':
      return runApprove(env, actor, Number(action.value))
    case 'review_reject':
      return openRejectModal(env, actor, Number(action.value), trigger)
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
    case 'reject_reason':
      return submitReject(env, payload, ctx)
    case 'retract':
      return submitRetract(env, payload, ctx)
    case 'withdraw_confirm':
      return submitWithdraw(env, payload, ctx)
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
    case 'admin_mailbox':
      return submitAdminMailbox(env, payload)
    case 'admin_erase_all':
      return submitEraseAll(env, payload, ctx)
    case 'mailbox_clear_confirm':
      return submitMailboxClear(env, payload, ctx)
    case 'bulk_upload':
      return submitBulkUpload(env, payload)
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
