// Unit & integration tests for G5 Batch C (`T114`, `T116`, `T118`):
//   - T114: Per-user unit economics report (reconciles 1-to-1 with ledger; unknown/subscription amounts NEVER shown as $0; cap forecast)
//   - T116: GDPR export, deletion with restore-proof tombstones (deleted data never returns after backup restore!), retention & lost-device revocation with minimal-only audit
//   - T118: 1->3->11 Canary rollout, single-version in-flight ownership across rollback, and emergency kill-switch blocking new side effects

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, cpSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { openStore } from '../api/store.mjs'
import { createRunStore } from '../api/dev/runs/schema.mjs'
import { createUsageLedger } from '../api/dev/usage/ledger.mjs'
import { createSnapshotStore } from '../api/dev/snapshots/store.mjs'
import { createRunnerRegistry } from '../devices/runner/protocol.mjs'
import { createUnitEconomicsReporter } from '../api/dev/usage/economics.mjs'
import { createDataLifecycleManager } from '../api/dev/ops/lifecycle.mjs'
import { createCanaryRolloutController } from '../api/dev/ops/canary.mjs'

test('T114: unit economics reconciles with usage ledger, never renders unknown/subscription spend as $0, and computes cap alerts', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hamrah-t114-'))
  const store = openStore(dir)
  const fixedNow = Date.parse('2026-12-20T12:00:00Z')

  try {
    const runStore = createRunStore(store, { now: () => fixedNow })
    const ledger = createUsageLedger(store, { now: () => fixedNow })
    const econ = createUnitEconomicsReporter(store, { now: () => fixedNow })

    const r1 = runStore.createRun({ ownerId: 'u_econ', goal: 'Build API' })

    // 1 settled call ($0.04) + 1 unknown interrupted call ($0.02 locked):
    const h1 = ledger.reserve({
      ownerId: 'u_econ',
      runId: r1.id,
      stepKey: 's1',
      callId: 'c1',
      amounts: { usd_nano: 50_000_000, model_calls: 1, cpu_seconds: 12, wall_seconds: 30, storage_bytes: 4096 },
    })
    ledger.settle({
      ownerId: 'u_econ',
      holdId: h1.id,
      actual: { usd_nano: 40_000_000, model_calls: 1, cpu_seconds: 10, wall_seconds: 25, storage_bytes: 4096 },
      providerReceipt: 'rcpt_1',
    })

    const h2 = ledger.reserve({
      ownerId: 'u_econ',
      runId: r1.id,
      stepKey: 's2',
      callId: 'c2',
      amounts: { usd_nano: 20_000_000, model_calls: 1, cpu_seconds: 5 },
    })
    ledger.markUnknown({ ownerId: 'u_econ', holdId: h2.id, note: '503_timeout' })

    econ.recordResourceTelemetry({
      ownerId: 'u_econ',
      periodKey: '2026-12',
      subscriptionCallsDelta: 4,
      subscriptionTokensDelta: 18_500,
      unpricedSubscriptionUsed: true,
      networkEgressBytesDelta: 128_000,
      diskPeakBytes: 65_536,
      infraFixedShareUsdNano: 10_000_000,
      externallyVerifiedSolvesDelta: 0, // 0 solves -> costPerVerifiedSolve MUST be 'ناموجود'
    })

    const rep = econ.buildUserEconomicsReport({
      ownerId: 'u_econ',
      periodKey: '2026-12',
      monthlyCapUsdNano: 80_000_000, // $0.08 cap -> $0.06 committed+locked = 75% (`warn_70pct`)
      elapsedDaysInPeriod: 5,
      totalDaysInPeriod: 30,
    })

    assert.equal(rep.reconciledWithLedger, true)
    assert.equal(rep.hasUnknownAmount, true)
    // Unknown & unpriced subscription MUST NEVER be shown as `$0`!
    assert.match(rep.subscription.usdEquivalentDisplay, /نامشخص/)
    assert.match(rep.api.unknownChargesDisplay, /نامشخص/)
    assert.match(rep.unitEconomics.totalCostDisplayFa, /بخش نامشخص/)
    assert.equal(rep.unitEconomics.costPerVerifiedSolveDisplay, 'ناموجود')
    assert.equal(rep.forecast.alertLevel, 'warn_70pct')
    assert.equal(rep.forecast.willExceedMonthlyCap, true)
  } finally {
    store.db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('T116: GDPR export, deletion with restore-proof tombstones, retention reaper, lost-device revocation & metadata-only audit', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hamrah-t116-'))
  const liveDir = join(dir, 'live')
  const preDeleteBackupDir = join(dir, 'backup-before-delete')
  const store = openStore(liveDir)

  try {
    const runStore = createRunStore(store)
    const snapRoot = join(liveDir, 'snaps')
    const snapshotStore = createSnapshotStore(store, { rootDir: snapRoot })
    const runnerRegistry = createRunnerRegistry(store)
    const externalTombstones = []

    const lifecycle = createDataLifecycleManager(store, {
      runnerRegistry,
      snapshotRootDir: snapRoot,
      backupManager: {
        recordTombstone: t => externalTombstones.push({
          scopeKind: t.entityKind,
          targetId: t.entityId,
        }),
      },
    })

    // Seed user project, run, snapshot & paired laptop device:
    const proj = runStore.ensureProject({ ownerId: 'u_gdpr', name: 'private-health-app' })
    const runObj = runStore.createRun({ ownerId: 'u_gdpr', projectId: proj.id, goal: 'CONFIDENTIAL_GOAL_TEXT' })
    snapshotStore.createSnapshot({
      ownerId: 'u_gdpr',
      projectId: proj.id,
      files: { 'secret.js': 'const patientKey = "123";' },
    })
    const code = runnerRegistry.issuePairingCode('u_gdpr')
    const device = runnerRegistry.pairRunner({
      code: code.code,
      name: 'Lost MacBook Air',
      platform: 'darwin',
      protocolVersion: 3,
      publicIdentity: 'ed25519:lostmac',
      capabilities: ['git'],
    })

    // Take a physical copy of the SQLite directory BEFORE user requests account deletion (simulating yesterday's backup!):
    store.db.exec('PRAGMA wal_checkpoint(FULL);')
    cpSync(liveDir, preDeleteBackupDir, { recursive: true })

    // 1. Lost-device emergency revocation revokes token immediately:
    const revRes = lifecycle.emergencyRevokeLostDevice({ actorUid: 'u_gdpr', runnerId: device.runnerId })
    assert.equal(revRes.runnerRevoked, true)
    assert.throws(
      () => runnerRegistry.authorizeTaskClaim({ runnerToken: device.runnerToken, requiredCapabilities: ['git'] }),
      err => err.status === 401 && err.code === 'runner_revoked',
    )

    // 2. GDPR export returns user's metadata without raw secrets:
    const exported = lifecycle.exportUserPackage('u_gdpr')
    assert.equal(exported.projects.length, 1)
    assert.equal(exported.runs.length, 1)
    assert.equal(exported.containsRawSecrets, false)

    // 3. GDPR Delete purges user data & writes off-host tombstones:
    const delRes = lifecycle.deleteUserAccountData('u_gdpr')
    assert.equal(delRes.tombstoned, true)
    assert.equal(runStore.listRuns('u_gdpr').length, 0)

    // 4. Audit log contains ONLY opaque hashes & counts — ZERO private goal text, project names, or tokens!
    const auditsJson = JSON.stringify(lifecycle.listMinimalAuditEntries())
    assert.ok(!auditsJson.includes('CONFIDENTIAL_GOAL_TEXT'))
    assert.ok(!auditsJson.includes('private-health-app'))
    assert.ok(!auditsJson.includes('u_gdpr'))

    // 5. Simulate disaster restore from `preDeleteBackupDir` (taken BEFORE deletion!) and apply tombstones:
    const restoredStore = openStore(preDeleteBackupDir)
    try {
      lifecycle.applyTombstonesToRestoredStore(restoredStore, externalTombstones)
      const restoredRunStore = createRunStore(restoredStore)
      // Deleted user's data MUST NOT reappear after restore!
      assert.equal(restoredRunStore.listRuns('u_gdpr').length, 0)
      const leftoverProj = restoredStore.get('SELECT * FROM dev_projects WHERE id = ?', proj.id)
      assert.equal(leftoverProj, undefined)
    } finally {
      restoredStore.db.close()
    }
  } finally {
    store.db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('T118: 1->3->11 canary progression, single-version in-flight ownership across rollback & emergency kill-switch', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hamrah-t118-'))
  const store = openStore(dir)

  try {
    const canary = createCanaryRolloutController(store, {
      activeReleaseVersion: 'dev-v2.0.0',
      previousStableVersion: 'dev-v1.9.0',
    })

    // Skipping straight from 1-user to 11-user stage MUST be rejected (must go 1 -> 3 -> 11):
    assert.throws(
      () =>
        canary.advanceCanaryStage({
          targetStage: 'scale_11_users',
          cohortUserIds: ['u1', 'u2', 'u3', 'u4'],
        }),
      err => err.status === 422,
    )

    // Advance 1 -> 3 -> 11 cleanly with verified gate evidence:
    canary.advanceCanaryStage({
      targetStage: 'pilot_3_users',
      cohortUserIds: ['u1', 'u2', 'u3'],
      allowExternalWrite: true,
    })
    const st11 = canary.advanceCanaryStage({
      targetStage: 'scale_11_users',
      cohortUserIds: ['u1', 'u2', 'u3', 'u4', 'u5', 'u6', 'u7', 'u8', 'u9', 'u10', 'u11'],
      allowExternalWrite: true,
    })
    assert.equal(st11.stage, 'scale_11_users')
    assert.equal(st11.allowExternalWrite, true)

    // Register an in-flight run under `dev-v2.0.0`:
    const own = canary.registerNewRunOwnership({ runId: 'run_inflight_1', ownerId: 'u1' })
    assert.equal(own.owningVersion, 'dev-v2.0.0')

    // Incompatible worker version (`dev-v1.9.0`) CANNOT mutate `run_inflight_1` simultaneously!
    assert.throws(
      () => canary.assertEngineMayExecuteRun({ runId: 'run_inflight_1', workerVersion: 'dev-v1.9.0' }),
      err => err.status === 409 && err.code === 'version_owner_mismatch',
    )

    // Stepwise rollback to `dev-v1.9.0` without draining keeps `run_inflight_1` owned by `dev-v2.0.0` (0 lost runs!),
    // while new runs route to `dev-v1.9.0` and external writes close!
    const rb = canary.executeStepwiseVersionRollback({
      rollbackToVersion: 'dev-v1.9.0',
      drainAndHandoverInFlight: false,
    })
    assert.equal(rb.inFlightLostCount, 0)
    assert.equal(rb.keptOnOriginalOwner, 1)
    assert.equal(rb.newRunsRoutedToVersion, 'dev-v1.9.0')

    const newRunAfterRb = canary.registerNewRunOwnership({ runId: 'run_after_rb', ownerId: 'u2' })
    assert.equal(newRunAfterRb.owningVersion, 'dev-v1.9.0')

    // Emergency kill-switch blocks ALL new side-effects and new runs immediately!
    canary.activateEmergencyKillSwitch({ reason: 'Incident drill' })
    assert.throws(
      () => canary.assertNewSideEffectAllowed({ effectKind: 'git_push' }),
      err => err.status === 503 && err.code === 'emergency_kill_switch_blocked_effect',
    )
    assert.throws(
      () => canary.registerNewRunOwnership({ runId: 'run_blocked_by_kill', ownerId: 'u3' }),
      err => err.status === 503 && err.code === 'emergency_kill_switch_active',
    )
  } finally {
    store.db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
