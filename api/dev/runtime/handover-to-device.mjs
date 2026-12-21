// Server -> Device & Runner-to-Runner Ownership Switch with Epoch Fencing & Zero-Dual-Writer Guarantee (T064 · FR10, FR12 · A06, A22).
//
// Invariants (contracts/execution.md §3 & tasks.md T064):
//   1. Strict ordered transition:
//        pause -> commit verified checkpoint -> invalidate previous epoch (`epoch + 1`)
//        -> verify target runner capabilities & transfer checkpoint -> activate single target binding!
//   2. If the target runner crashes or fails verification mid-switch:
//        the previous runner's lease remains invalidated (NEVER two active writers!), while the
//        latest verified checkpoint & patch remain 100% preserved and recoverable!
//   3. Any late message (`heartbeatStep` / `finishStep` / `validateWriterSubmission`) from the old runner
//        carrying a stale `epoch` is rejected with `409 stale_epoch` and ZERO state mutation!

import { randomUUID } from 'node:crypto'
import { fail } from '../../store.mjs'
import { migrateUp } from '../runs/schema.mjs'
import { notFoundOrDenied } from '../policy/acl.mjs'

export function createRunnerSwitchManager(
  store,
  {
    checkpoints,
    scheduler,
    runnerRegistry,
    transferManager = null,
    eventEngine = null,
    now = Date.now,
  } = {},
) {
  const { db, get, run } = store
  migrateUp(store, { now })

  db.exec(`
    CREATE TABLE IF NOT EXISTS dev_runner_ownership (
      run_id TEXT PRIMARY KEY REFERENCES dev_runs(id) ON DELETE CASCADE,
      owner_id TEXT NOT NULL,
      active_executor TEXT NOT NULL,
      ownership_epoch INTEGER NOT NULL DEFAULT 1,
      checkpoint_id TEXT,
      snapshot_id TEXT,
      switch_state TEXT NOT NULL CHECK(switch_state IN ('active','switching','rollback_preserved')),
      updated_at INTEGER NOT NULL
    ) STRICT;
  `)

  function ensureRawOwnershipRow(actorUid, runId, initialExecutor = 'server') {
    const runRow = get('SELECT * FROM dev_runs WHERE id = ?', runId)
    if (!runRow || runRow.owner_id !== actorUid) notFoundOrDenied()
    const existing = get('SELECT * FROM dev_runner_ownership WHERE run_id = ?', runId)
    if (existing) return existing
    const ts = now()
    run(
      `INSERT INTO dev_runner_ownership(run_id, owner_id, active_executor, ownership_epoch, checkpoint_id, snapshot_id, switch_state, updated_at)
       VALUES (?, ?, ?, 1, ?, NULL, 'active', ?)`,
      runId,
      actorUid,
      initialExecutor,
      runRow.current_checkpoint_id,
      ts,
    )
    return get('SELECT * FROM dev_runner_ownership WHERE run_id = ?', runId)
  }

  function ensureOwnershipRow(actorUid, runId, initialExecutor = 'server') {
    ensureRawOwnershipRow(actorUid, runId, initialExecutor)
    return getOwnershipState(actorUid, runId)
  }

  async function switchExecutor({
    actorUid,
    runId,
    targetExecutor, // 'server' | `runner:${runnerId}`
    targetRunnerToken = null,
    requiredCapabilities = ['git'],
    latestWorkspaceFiles = null,
    baseSha = '',
    targetReceiveHook = null,
  }) {
    if (!actorUid || !runId || !targetExecutor) {
      fail(400, 'مشخصات انتقال مالکیت مجری ناقص است.')
    }
    const currentOwn = ensureRawOwnershipRow(actorUid, runId)
    const runRow = get('SELECT * FROM dev_runs WHERE id = ?', runId)
    if (!runRow || runRow.owner_id !== actorUid) notFoundOrDenied()

    // Step 1: Pause & commit latest verified checkpoint BEFORE revoking/switching so latest patch is NEVER lost!
    let preservedCheckpoint = checkpoints.getLatestHealthyCheckpoint(actorUid, runId)
    if (latestWorkspaceFiles) {
      preservedCheckpoint = checkpoints.commitCheckpoint({
        ownerId: actorUid,
        runId,
        revision: runRow.current_revision,
        stage: `pre_switch_to_${targetExecutor}`,
        baseSha,
        parentSnapshotId: preservedCheckpoint?.snapshotId || null,
        files: latestWorkspaceFiles,
      })
    }
    if (!preservedCheckpoint) {
      fail(422, 'پیش از تعویض مجری، حداقل یک Checkpoint معتبر لازم است.')
    }

    // Step 2: Atomically pause run, invalidate all active step leases (`epoch + 1`), and bump `ownership_epoch`:
    const ts = now()
    let fencedEpoch = 0
    db.exec('BEGIN IMMEDIATE')
    try {
      fencedEpoch = currentOwn.ownership_epoch + 1
      run(
        `UPDATE dev_runner_ownership
            SET ownership_epoch = ?,
                checkpoint_id = ?,
                snapshot_id = ?,
                switch_state = 'switching',
                updated_at = ?
          WHERE run_id = ?`,
        fencedEpoch,
        preservedCheckpoint.id,
        preservedCheckpoint.snapshotId,
        ts,
        runId,
      )
      run(
        `UPDATE dev_runs
            SET state = 'paused', version = version + 1, updated_at = ?
          WHERE id = ?`,
        ts,
        runId,
      )
      db.exec('COMMIT')
    } catch (err) {
      try {
        db.exec('ROLLBACK')
      } catch {}
      throw err
    }

    scheduler?.invalidateStepsForRun(runId, { reason: `runner_switch_epoch_${fencedEpoch}` })

    // Step 3: Probe target runner health/capabilities & transfer verified checkpoint bytes:
    try {
      if (targetExecutor.startsWith('runner:')) {
        if (!runnerRegistry || !targetRunnerToken) {
          throw Object.assign(new Error('توکن عامل مقصد برای تأیید قابلیت‌ها ارائه نشده است.'), {
            status: 401,
            public: true,
            code: 'missing_target_runner_token',
          })
        }
        const verifiedRunner = runnerRegistry.authorizeTaskClaim({
          runnerToken: targetRunnerToken,
          requiredCapabilities,
        })
        if (`runner:${verifiedRunner.id}` !== targetExecutor) {
          fail(403, 'توکن عامل با شناسهٔ مقصد مطابقت ندارد.')
        }
      }

      const downloadManifest = transferManager
        ? transferManager.createDownloadManifest(actorUid, preservedCheckpoint.snapshotId)
        : null

      if (typeof targetReceiveHook === 'function') {
        await targetReceiveHook({
          downloadManifest,
          checkpoint: preservedCheckpoint,
          newEpoch: fencedEpoch,
        })
      }
    } catch (targetErr) {
      const failTs = now()
      run(
        `UPDATE dev_runner_ownership
            SET switch_state = 'rollback_preserved',
                updated_at = ?
          WHERE run_id = ?`,
        failTs,
        runId,
      )
      eventEngine?.appendSystemEvent({
        ownerId: actorUid,
        runId,
        actor: 'runner-switch',
        kind: 'runner.switch_aborted',
        body: {
          attemptedTarget: targetExecutor,
          preservedExecutor: currentOwn.active_executor,
          fencedEpoch,
          preservedCheckpointId: preservedCheckpoint.id,
          preservedSnapshotId: preservedCheckpoint.snapshotId,
          reason: String(targetErr?.message || targetErr),
        },
      })
      throw Object.assign(
        new Error(
          `انتقال به مجری مقصد (${targetExecutor}) شکست خورد؛ آخرین وضعیت در Checkpoint (${preservedCheckpoint.id}) امن ماند و نویسندهٔ قدیمی مسدود شد.`,
        ),
        {
          status: targetErr?.status || 503,
          public: true,
          code: 'runner_switch_target_failed',
          preservedCheckpointId: preservedCheckpoint.id,
          preservedSnapshotId: preservedCheckpoint.snapshotId,
          fencedEpoch,
        },
      )
    }

    // Step 4: Activate new single owner binding & enqueue continuation step ONLY for `targetExecutor`:
    const finalEpoch = fencedEpoch + 1
    const doneTs = now()
    db.exec('BEGIN IMMEDIATE')
    try {
      run(
        `UPDATE dev_runner_ownership
            SET active_executor = ?,
                ownership_epoch = ?,
                switch_state = 'active',
                updated_at = ?
          WHERE run_id = ?`,
        targetExecutor,
        finalEpoch,
        doneTs,
        runId,
      )
      run(
        `UPDATE dev_run_bindings
            SET executor_kind = ?
          WHERE run_id = ? AND revision = ?`,
        targetExecutor.startsWith('runner:') ? 'personal_runner' : 'server',
        runId,
        runRow.current_revision,
      )
      run(
        `UPDATE dev_runs
            SET state = 'queued', version = version + 1, updated_at = ?
          WHERE id = ?`,
        doneTs,
        runId,
      )
      db.exec('COMMIT')
    } catch (err) {
      try {
        db.exec('ROLLBACK')
      } catch {}
      throw err
    }

    const step = scheduler?.enqueueStep({
      runId,
      ownerId: actorUid,
      revision: runRow.current_revision,
      stage: 'continue_after_switch',
      stepKey: `continue_${finalEpoch}_${randomUUID().slice(0, 6)}`,
      executorTarget: targetExecutor,
      inputDigest: preservedCheckpoint.sourceDigest,
      payload: {
        checkpointId: preservedCheckpoint.id,
        snapshotId: preservedCheckpoint.snapshotId,
        ownershipEpoch: finalEpoch,
      },
    })

    eventEngine?.appendSystemEvent({
      ownerId: actorUid,
      runId,
      actor: 'runner-switch',
      kind: 'runner.switched',
      body: {
        previousExecutor: currentOwn.active_executor,
        activeExecutor: targetExecutor,
        ownershipEpoch: finalEpoch,
        checkpointId: preservedCheckpoint.id,
        stepId: step?.id || null,
      },
    })

    return {
      runId,
      previousExecutor: currentOwn.active_executor,
      activeExecutor: targetExecutor,
      ownershipEpoch: finalEpoch,
      checkpoint: preservedCheckpoint,
      nextStep: step,
    }
  }

  function validateWriterSubmission({ runId, executorId, ownershipEpoch }) {
    const row = get('SELECT * FROM dev_runner_ownership WHERE run_id = ?', runId)
    if (!row) fail(404, 'مالکیت مجری برای این اجرا ثبت نشده است.')
    if (
      row.switch_state !== 'active' ||
      row.active_executor !== executorId ||
      row.ownership_epoch !== Number(ownershipEpoch)
    ) {
      throw Object.assign(
        new Error(
          `پیام دیررس از مجری قدیمی رد شد (مجری ارسالی ${executorId}@epoch=${ownershipEpoch}، فعلی ${row.active_executor}@epoch=${row.ownership_epoch}).`,
        ),
        {
          status: 409,
          public: true,
          code: 'stale_epoch',
          activeExecutor: row.active_executor,
          currentEpoch: row.ownership_epoch,
        },
      )
    }
    return true
  }

  function getOwnershipState(actorUid, runId) {
    const row = get('SELECT * FROM dev_runner_ownership WHERE run_id = ?', runId)
    if (!row || row.owner_id !== actorUid) notFoundOrDenied()
    return {
      runId: row.run_id,
      activeExecutor: row.active_executor,
      ownershipEpoch: row.ownership_epoch,
      checkpointId: row.checkpoint_id,
      snapshotId: row.snapshot_id,
      switchState: row.switch_state,
    }
  }

  return {
    ensureOwnershipRow,
    switchExecutor,
    validateWriterSubmission,
    getOwnershipState,
  }
}
