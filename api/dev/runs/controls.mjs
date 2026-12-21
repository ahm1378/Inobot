// Safe-Boundary Run Controls: Pause, Resume, Cancel & Steer (T033 · FR21, FR26 · A06, A08).
//
// Invariants (data-model.md §2 & §3):
//   1. Every control command is idempotent (`requestId`) and optimistic-concurrency fenced (`expectedVersion`).
//   2. `cancel` and `pause` immediately fence active scheduler steps via `scheduler.invalidateStepsForRun(runId)`
//      (bumping `epoch` and marking in-flight attempts `aborted`), so an old worker finishing late
//      is deterministically rejected (`409 stale_epoch` / `409 stale_revision`) and CANNOT commit a
//      checkpoint, artifact, or external effect!
//   3. `steer` creates `revision + 1` via `runStore.addRevision`, fences all steps of the old revision,
//      invalidates unexecuted approvals of the old revision, preserves the latest healthy checkpoint,
//      and enqueues a fresh step on `revision + 1` (or transitions to `awaiting_approval` if scope widened).

import { fail } from '../../store.mjs'
import { TERMINAL_RUN_STATES } from './schema.mjs'

export function createRunController(
  store,
  { runStore, eventEngine, scheduler, checkpoints, grants = null, now = Date.now } = {},
) {
  const { get, run } = store
  const hasApprovalsTable = () =>
    Boolean(get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='dev_approvals'"))

  function pause({ actorUid, runId, requestId, expectedVersion, reason = 'درخواست مکث توسط کاربر' }) {
    const current = runStore.getRun(actorUid, runId)
    if (current.state === 'paused') {
      return eventEngine.applyCommand({
        actorUid,
        runId,
        requestId,
        expectedVersion,
        command: 'pause',
        nextState: 'paused',
        eventKind: 'instruction.applied',
        eventBody: { action: 'pause', reason },
      })
    }
    if (!['queued', 'running', 'pausing'].includes(current.state)) {
      fail(409, `اجرا در وضعیت ${current.state} قابل مکث نیست.`)
    }

    // Fence in-flight steps so late results from an active worker are rejected at the step boundary:
    scheduler?.invalidateStepsForRun(runId, { reason: 'user_paused' })

    const targetState = current.state === 'queued' || current.state === 'pausing' ? 'paused' : 'pausing'
    const first = eventEngine.applyCommand({
      actorUid,
      runId,
      requestId,
      expectedVersion,
      command: 'pause',
      nextState: targetState,
      eventKind: 'instruction.applied',
      eventBody: { action: 'pause', reason },
    })

    if (targetState === 'pausing') {
      // Transition cleanly to `paused` once step leases have been fenced at safe boundary:
      return eventEngine.applyCommand({
        actorUid,
        runId,
        requestId: `${requestId}:settled`,
        expectedVersion: first.version,
        command: 'pause_settled',
        nextState: 'paused',
        eventKind: 'run.paused',
        eventBody: { reason, latestCheckpointId: current.currentCheckpointId },
      })
    }
    return first
  }

  function resume({ actorUid, runId, requestId, expectedVersion, snapshotId = null, profileId = null }) {
    const current = runStore.getRun(actorUid, runId)
    if (!['paused', 'blocked'].includes(current.state)) {
      fail(409, `اجرا در وضعیت ${current.state} قابل ادامه نیست.`)
    }

    const latestChk = checkpoints?.getLatestHealthyCheckpoint(actorUid, runId)
    const resumeSnap = latestChk?.snapshotId || snapshotId

    const applied = eventEngine.applyCommand({
      actorUid,
      runId,
      requestId,
      expectedVersion,
      command: 'resume',
      nextState: 'queued',
      eventKind: 'instruction.applied',
      eventBody: {
        action: 'resume',
        resumedFromCheckpointId: latestChk?.id || null,
        snapshotId: resumeSnap,
      },
    })

    if (!applied.replayed) {
      scheduler?.enqueueStep({
        runId,
        ownerId: current.ownerId,
        revision: current.currentRevision,
        stage: 'execute_goal',
        stepKey: `agent_resume_v${applied.version}`,
        executorTarget: current.binding?.executorKind || 'server',
        payload: {
          snapshotId: resumeSnap,
          profileId: profileId || current.binding?.accountBindings?.[0]?.accountId || null,
          resumedFromCheckpointId: latestChk?.id || null,
        },
      })
    }
    return applied
  }

  function cancel({ actorUid, runId, requestId, expectedVersion, reason = 'لغو توسط کاربر' }) {
    const current = runStore.getRun(actorUid, runId)
    if (current.state === 'cancelled') {
      return {
        ok: true,
        replayed: true,
        runId,
        state: 'cancelled',
        version: current.version,
        revision: current.currentRevision,
      }
    }
    if (TERMINAL_RUN_STATES.has(current.state)) {
      fail(409, `اجرا قبلاً در وضعیت نهایی (${current.state}) قرار گرفته است.`)
    }

    // Immediately fence active steps & invalidate pending approvals:
    scheduler?.invalidateStepsForRun(runId, { reason: 'user_cancelled' })
    if (hasApprovalsTable()) {
      run(
        "UPDATE dev_approvals SET status = 'invalidated' WHERE run_id = ? AND status IN ('pending','approved')",
        runId,
      )
    }

    const canDirectCancel = ['draft', 'preflight', 'awaiting_approval', 'queued', 'ready', 'paused', 'blocked', 'cancelling'].includes(
      current.state,
    )
    if (canDirectCancel) {
      return eventEngine.applyCommand({
        actorUid,
        runId,
        requestId,
        expectedVersion,
        command: 'cancel',
        nextState: 'cancelled',
        eventKind: 'run.finished',
        eventBody: { outcome: 'cancelled', reason },
      })
    }

    // `running` | `waiting_external` | `verifying` | `delivering` -> `cancelling` -> `cancelled`
    const first = eventEngine.applyCommand({
      actorUid,
      runId,
      requestId,
      expectedVersion,
      command: 'cancel_initiate',
      nextState: 'cancelling',
      eventKind: 'instruction.applied',
      eventBody: { action: 'cancel', reason },
    })
    return eventEngine.applyCommand({
      actorUid,
      runId,
      requestId: `${requestId}:final`,
      expectedVersion: first.version,
      command: 'cancel_finalize',
      nextState: 'cancelled',
      eventKind: 'run.finished',
      eventBody: { outcome: 'cancelled', reason },
    })
  }

  function steer({
    actorUid,
    runId,
    requestId,
    expectedVersion,
    newGoal,
    plan = {},
    constraints = {},
    requiresReapproval = false,
    snapshotId = null,
  }) {
    if (!newGoal || !String(newGoal).trim()) {
      fail(400, 'متن هدف یا دستور جدید برای تغییر مسیر اجرا الزامی است.')
    }
    const existingReceipt = get(
      'SELECT response_json FROM dev_command_receipts WHERE owner_id = ? AND request_id = ?',
      actorUid,
      String(requestId),
    )
    if (existingReceipt) {
      return { ...JSON.parse(existingReceipt.response_json), replayed: true }
    }

    const current = runStore.getRun(actorUid, runId)
    if (expectedVersion !== undefined && expectedVersion !== null && Number(expectedVersion) !== current.version) {
      throw Object.assign(new Error('نسخهٔ اجرا تغییر کرده است.'), {
        status: 409,
        public: true,
        code: 'version_conflict',
      })
    }
    if (TERMINAL_RUN_STATES.has(current.state)) {
      fail(409, 'برای تغییر دستور پس از اتمام اجرا، یک اجرای فرزند بساز.')
    }

    // 1. Fence all queued/leased steps on the OLD revision immediately!
    scheduler?.invalidateStepsForRun(runId, { reason: 'steered_to_new_revision' })
    if (hasApprovalsTable()) {
      run(
        "UPDATE dev_approvals SET status = 'invalidated' WHERE run_id = ? AND status = 'pending'",
        runId,
      )
    }

    // 2. Append new RunRevision (`revision + 1`), bumping `version`:
    const updatedRun = runStore.addRevision({
      runId,
      actorUid,
      goal: String(newGoal).trim(),
      plan,
      constraints,
    })

    // 3. Transition state cleanly (`queued` if within existing authority, or `preflight`/`awaiting_approval` if widened):
    let targetState = updatedRun.state
    if (requiresReapproval) {
      targetState = updatedRun.state === 'running' ? 'queued' : 'preflight'
    } else if (['running', 'paused', 'blocked', 'verifying', 'ready'].includes(updatedRun.state)) {
      targetState = 'queued'
    }

    const latestChk = checkpoints?.getLatestHealthyCheckpoint(actorUid, runId)
    const effectiveSnap = latestChk?.snapshotId || snapshotId

    const applied = eventEngine.applyCommand({
      actorUid,
      runId,
      requestId,
      expectedVersion: updatedRun.version,
      command: 'steer',
      nextState: targetState,
      eventKind: 'instruction.applied',
      eventBody: {
        action: 'steer',
        newRevision: updatedRun.currentRevision,
        goal: String(newGoal).trim().slice(0, 300),
      },
    })

    if (!requiresReapproval && targetState === 'queued') {
      scheduler?.enqueueStep({
        runId,
        ownerId: current.ownerId,
        revision: updatedRun.currentRevision,
        stage: 'execute_goal',
        stepKey: `agent_steer_r${updatedRun.currentRevision}`,
        executorTarget: updatedRun.binding?.executorKind || 'server',
        payload: {
          snapshotId: effectiveSnap,
          profileId: updatedRun.binding?.accountBindings?.[0]?.accountId || null,
        },
      })
    }

    return {
      ...applied,
      revision: updatedRun.currentRevision,
    }
  }

  return {
    pause,
    resume,
    cancel,
    steer,
  }
}
