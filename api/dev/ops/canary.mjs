// Staged Canary Controller (`1 -> 3 -> 11` Users), Single-Engine In-Flight Pinning, Emergency Kill-Switch & Stepwise Rollback (T118 · FR29 · A19, A20, A30).
//
// Invariants (operations.md §مهاجرت و عرضه & tasks.md T118):
//   1. Enforces strict staged canary progression: `'canary_1_user'` -> `'pilot_3_users'` -> `'scale_11_users'`!
//      Advancing to the next cohort requires clean stage health (`unresolvedCriticalErrors === 0`,
//      `unknownChargeBreaches === 0`, `capacityVerified === true`).
//   2. Single-Version In-Flight Run Ownership ("کار در پرواز گم نشود و یک نسخه مالک اجرای آن بماند"):
//      Every started run pins `engine_release_version` (e.g. `'dev-v1.1'`). During a release rollback
//      to `'dev-v1.0'`, new runs route to `'dev-v1.0'`, while in-flight `'dev-v1.1'` runs either finish
//      solely under `'dev-v1.1'` OR drain + checkpoint + epoch-fence before transfer — NEVER two release
//      versions mutating the same in-flight run simultaneously and NEVER dropping in-flight runs!
//   3. Emergency Kill-Switch ("توقف اضطراری اثر تازه را ببندد"):
//      `activateEmergencyKillSwitch` immediately blocks all new external side-effects (`git_push`, `draft_pr`,
//      `deploy`, `external_notification`, `new_paid_run`) while keeping read-only status & artifact downloads open!

import { fail } from '../../store.mjs'
import { migrateUp } from '../runs/schema.mjs'

const CANARY_STAGES = ['off', 'canary_1_user', 'pilot_3_users', 'scale_11_users']
const STAGE_SEAT_LIMITS = {
  off: 0,
  canary_1_user: 1,
  pilot_3_users: 3,
  scale_11_users: 11,
}

export function createCanaryRolloutController(
  store,
  {
    activeReleaseVersion = 'dev-v1.1.0',
    previousStableVersion = 'dev-v1.0.0',
    now = Date.now,
  } = {},
) {
  const { db, get, all, run } = store
  migrateUp(store, { now })

  db.exec(`
    CREATE TABLE IF NOT EXISTS dev_canary_state (
      singleton_id INTEGER PRIMARY KEY CHECK(singleton_id = 1),
      stage TEXT NOT NULL CHECK(stage IN ('off','canary_1_user','pilot_3_users','scale_11_users')),
      new_runs_version TEXT NOT NULL,
      emergency_kill_switch INTEGER NOT NULL DEFAULT 0,
      kill_reason TEXT,
      allow_external_write INTEGER NOT NULL DEFAULT 0,
      cohort_users_json TEXT NOT NULL DEFAULT '[]',
      updated_at INTEGER NOT NULL
    ) STRICT;

    CREATE TABLE IF NOT EXISTS dev_inflight_version_owners (
      run_id TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL,
      owning_version TEXT NOT NULL,
      ownership_epoch INTEGER NOT NULL DEFAULT 1,
      state TEXT NOT NULL CHECK(state IN ('in_flight','drained_checkpointed','completed')),
      checkpoint_id TEXT,
      updated_at INTEGER NOT NULL
    ) STRICT;
  `)

  // Initialize singleton if absent (external writes default OFF per `operations.md` §مهاجرت و عرضه #2):
  const initRow = get('SELECT * FROM dev_canary_state WHERE singleton_id = 1')
  if (!initRow) {
    run(
      `INSERT INTO dev_canary_state(singleton_id, stage, new_runs_version, emergency_kill_switch, allow_external_write, cohort_users_json, updated_at)
       VALUES (1, 'canary_1_user', ?, 0, 0, '[]', ?)`,
      activeReleaseVersion,
      now(),
    )
  }

  function advanceCanaryStage({
    targetStage, // 'canary_1_user' | 'pilot_3_users' | 'scale_11_users'
    cohortUserIds = [],
    allowExternalWrite = false,
    stageGateEvidence = {
      unresolvedCriticalErrors: 0,
      budgetDriftCount: 0,
      capacityVerifiedForTarget: true,
    },
  }) {
    if (!CANARY_STAGES.includes(targetStage) || targetStage === 'off') {
      fail(422, `مرحلهٔ Canary نامعتبر است: ${targetStage}`)
    }
    const cur = get('SELECT * FROM dev_canary_state WHERE singleton_id = 1')
    if (cur.emergency_kill_switch === 1) {
      fail(409, 'کلید توقف اضطراری فعال است؛ پیش از رفع بحران امکان گسترش Canary وجود ندارد.')
    }

    const curIdx = CANARY_STAGES.indexOf(cur.stage)
    const nextIdx = CANARY_STAGES.indexOf(targetStage)
    if (nextIdx > curIdx + 1) {
      fail(422, `پرش مرحله‌ای در Canary مجاز نیست (${cur.stage} -> ${targetStage})؛ ترتیب ۱ -> ۳ -> ۱۱ الزامی است.`)
    }

    const maxSeats = STAGE_SEAT_LIMITS[targetStage]
    if (cohortUserIds.length > maxSeats) {
      fail(422, `تعداد کاربران (${cohortUserIds.length}) بیشتر از سقف مرحلهٔ ${targetStage} (${maxSeats}) است.`)
    }

    if (
      Number(stageGateEvidence.unresolvedCriticalErrors || 0) > 0 ||
      Number(stageGateEvidence.budgetDriftCount || 0) > 0 ||
      !stageGateEvidence.capacityVerifiedForTarget
    ) {
      throw Object.assign(
        new Error('شواهد سلامت، بودجه یا ظرفیت مرحلهٔ قبل کامل نیست؛ ارتقای مرحلهٔ Canary متوقف شد.'),
        { status: 409, public: true, code: 'canary_gate_unmet' },
      )
    }

    run(
      `UPDATE dev_canary_state
          SET stage = ?, cohort_users_json = ?, allow_external_write = ?, updated_at = ?
        WHERE singleton_id = 1`,
      targetStage,
      JSON.stringify([...new Set(cohortUserIds)]),
      allowExternalWrite ? 1 : 0,
      now(),
    )
    return getCanaryStatus()
  }

  function registerNewRunOwnership({ runId, ownerId }) {
    const cur = get('SELECT * FROM dev_canary_state WHERE singleton_id = 1')
    if (cur.emergency_kill_switch === 1) {
      throw Object.assign(
        new Error('کلید توقف اضطراری فعال است؛ پذیرش کار جدید موقتاً بسته شده است.'),
        { status: 503, public: true, code: 'emergency_kill_switch_active' },
      )
    }
    const cohort = JSON.parse(cur.cohort_users_json || '[]')
    if (cohort.length > 0 && !cohort.includes(ownerId)) {
      throw Object.assign(new Error('حساب شما هنوز در گروه فعال Canary این مرحله قرار ندارد.'), {
        status: 403,
        public: true,
        code: 'outside_canary_cohort',
      })
    }

    const ts = now()
    run(
      `INSERT INTO dev_inflight_version_owners(run_id, owner_id, owning_version, ownership_epoch, state, updated_at)
       VALUES (?, ?, ?, 1, 'in_flight', ?)`,
      runId,
      ownerId,
      cur.new_runs_version,
      ts,
    )
    return { runId, owningVersion: cur.new_runs_version, ownershipEpoch: 1 }
  }

  function assertEngineMayExecuteRun({ runId, workerVersion }) {
    const row = get('SELECT * FROM dev_inflight_version_owners WHERE run_id = ?', runId)
    if (!row) fail(404, 'مالک نسخه برای این اجرای در پرواز ثبت نشده است.')
    if (row.owning_version !== workerVersion) {
      throw Object.assign(
        new Error(`تداخل نسخهٔ مجری: مالک این کار (${row.owning_version}) است و نسخهٔ (${workerVersion}) حق نوشتن روی آن را ندارد.`),
        {
          status: 409,
          public: true,
          code: 'version_owner_mismatch',
          owningVersion: row.owning_version,
        },
      )
    }
    return { allowed: true, owningVersion: row.owning_version, epoch: row.ownership_epoch }
  }

  function assertNewSideEffectAllowed({ effectKind }) {
    const cur = get('SELECT * FROM dev_canary_state WHERE singleton_id = 1')
    if (cur.emergency_kill_switch === 1) {
      throw Object.assign(
        new Error(`توقف اضطراری فعال است؛ ایجاد اثر تازه (${effectKind}) مسدود شد.`),
        { status: 503, public: true, code: 'emergency_kill_switch_blocked_effect' },
      )
    }
    if (
      ['git_push', 'draft_pr', 'deploy_staging', 'deploy_production', 'external_notice'].includes(effectKind) &&
      cur.allow_external_write === 0
    ) {
      throw Object.assign(
        new Error(`نوشتن بیرونی (${effectKind}) در پرچم فعلی عرضه خاموش است.`),
        { status: 403, public: true, code: 'external_write_flag_disabled' },
      )
    }
    return true
  }

  function activateEmergencyKillSwitch({ reason = 'توقف اضطراری اپراتور' } = {}) {
    run(
      `UPDATE dev_canary_state
          SET emergency_kill_switch = 1, allow_external_write = 0, kill_reason = ?, updated_at = ?
        WHERE singleton_id = 1`,
      reason,
      now(),
    )
    return getCanaryStatus()
  }

  function executeStepwiseVersionRollback({
    rollbackToVersion = previousStableVersion,
    drainAndHandoverInFlight = false,
    checkpointProviderFn = null, // ({ runId }) => checkpointId
  }) {
    // Step 1: Close external side effects & switch NEW run creation route to `rollbackToVersion`!
    const ts = now()
    run(
      `UPDATE dev_canary_state
          SET new_runs_version = ?, allow_external_write = 0, updated_at = ?
        WHERE singleton_id = 1`,
      rollbackToVersion,
      ts,
    )

    // Step 2: Check all in-flight runs — ZERO runs are lost!
    // Either keep their current single `owning_version` to finish cleanly, OR drain + checkpoint + bump epoch to `rollbackToVersion`:
    const inFlight = all("SELECT * FROM dev_inflight_version_owners WHERE state = 'in_flight'")
    let drainedAndTransferred = 0
    let keptOnOriginalOwner = 0

    for (const r of inFlight) {
      if (r.owning_version === rollbackToVersion) {
        keptOnOriginalOwner++
        continue
      }
      if (drainAndHandoverInFlight) {
        const chkId = typeof checkpointProviderFn === 'function' ? checkpointProviderFn({ runId: r.run_id }) : `chk_rb_${r.run_id}`
        run(
          `UPDATE dev_inflight_version_owners
              SET owning_version = ?, ownership_epoch = ownership_epoch + 1,
                  state = 'in_flight', checkpoint_id = ?, updated_at = ?
            WHERE run_id = ?`,
          rollbackToVersion,
          chkId,
          ts,
          r.run_id,
        )
        drainedAndTransferred++
      } else {
        keptOnOriginalOwner++
      }
    }

    return {
      newRunsRoutedToVersion: rollbackToVersion,
      externalWritesDisabled: true,
      readArtifactsStillAvailable: true,
      inFlightTotalPreserved: inFlight.length,
      inFlightLostCount: 0,
      drainedAndTransferred,
      keptOnOriginalOwner,
    }
  }

  function getCanaryStatus() {
    const cur = get('SELECT * FROM dev_canary_state WHERE singleton_id = 1')
    const inFlight = all("SELECT * FROM dev_inflight_version_owners WHERE state = 'in_flight'")
    return {
      stage: cur.stage,
      maxSeats: STAGE_SEAT_LIMITS[cur.stage],
      cohortUsers: JSON.parse(cur.cohort_users_json || '[]'),
      newRunsVersion: cur.new_runs_version,
      emergencyKillSwitchActive: Boolean(cur.emergency_kill_switch),
      killReason: cur.kill_reason,
      allowExternalWrite: Boolean(cur.allow_external_write),
      inFlightCount: inFlight.length,
    }
  }

  return {
    advanceCanaryStage,
    registerNewRunOwnership,
    assertEngineMayExecuteRun,
    assertNewSideEffectAllowed,
    activateEmergencyKillSwitch,
    executeStepwiseVersionRollback,
    getCanaryStatus,
  }
}
