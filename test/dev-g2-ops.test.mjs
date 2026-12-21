import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openStore } from '../api/store.mjs'
import { createDevWorkspace } from '../api/dev/index.mjs'
import { createOperationalRecovery } from '../api/dev/runtime/recovery.mjs'
import { createSubtaskController } from '../api/dev/runs/subtasks.mjs'
import { createDevEffectLedger } from '../api/dev/delivery/effects-ledger.mjs'
import {
  generateOffHostBackupKey,
  createEncryptedOffHostBackup,
  restoreAndReconcileBackup,
} from '../api/dev/ops/backup.mjs'

test('T048 / A07, A12: private-repo preflight blocks independence when VPN or local-only registry credentials exist, and confirms independence for server-bound credentials', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'g2-t048-'))
  const store = openStore(dir)
  t.after(() => {
    store.db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  store.run('INSERT INTO accounts(id,name) VALUES (?,?)', 'u1', 'u1')

  const dev = createDevWorkspace({
    store,
    env: { DATA_DIR: dir },
    devProfileProbes: {
      default: async ({ executorScope }) => ({
        transport: { socketUp: true, busy: false },
        identity: { authenticated: true, rawSubject: `u1@${executorScope}`, scopes: ['read'] },
      }),
    },
  })

  const srvCoding = dev.profiles.registerProfile({ ownerId: 'u1', provider: 'antigravity', executorScope: 'server' })
  const srvGit = dev.profiles.registerProfile({ ownerId: 'u1', provider: 'github_app', executorScope: 'server' })
  const macOnlyRegistry = dev.profiles.registerProfile({
    ownerId: 'u1',
    provider: 'npm_private',
    executorScope: 'paired_device',
    deviceId: 'mac-dev-1',
  })

  const proj = dev.runStore.ensureProject({ ownerId: 'u1', name: 'acme/priv-core' })
  const snap = dev.snapshotStore.createSnapshot({
    ownerId: 'u1',
    projectId: proj.id,
    baseSha: 'f'.repeat(40),
    files: { 'index.js': 'export const x = 1;\n' },
  })
  const run = dev.runStore.createRun({
    ownerId: 'u1',
    projectId: proj.id,
    requestId: 'pf-priv-1',
    goal: 'Fix private registry build',
    state: 'preflight',
  })

  // 1. Corporate VPN URL (`https://npm.corp.internal`) blocks `independent` (`local_required`):
  const vpnBlocked = await dev.preflight.runPreflight({
    actorUid: 'u1',
    runId: run.id,
    requestId: 'pf-vpn-1',
    snapshotId: snap.id,
    profileId: srvCoding.id,
    gitProfileId: srvGit.id,
    registryUrls: ['https://npm.corp.internal/packages'],
    commitHandover: true,
  })
  assert.equal(vpnBlocked.readiness, 'local_required')
  assert.equal(vpnBlocked.canCloseLaptop, false)
  assert.ok(vpnBlocked.blockedBy.includes('vpn_or_local_network_dependency'))

  // 2. Mac-only registry credential (`executorScope: 'paired_device'`) blocks `independent`:
  const localCredBlocked = await dev.preflight.runPreflight({
    actorUid: 'u1',
    runId: run.id,
    requestId: 'pf-localcred-1',
    snapshotId: snap.id,
    profileId: srvCoding.id,
    gitProfileId: srvGit.id,
    registryProfileId: macOnlyRegistry.id,
    commitHandover: true,
  })
  assert.equal(localCredBlocked.readiness, 'local_required')
  assert.equal(localCredBlocked.canCloseLaptop, false)

  // 3. Server-bound Git + Server-bound Registry + Public/Server-routable registry URL -> `independent`!
  const srvRegistry = dev.profiles.registerProfile({ ownerId: 'u1', provider: 'npm_private', executorScope: 'server' })
  const validHandover = await dev.preflight.runPreflight({
    actorUid: 'u1',
    runId: run.id,
    requestId: 'pf-valid-srv-1',
    snapshotId: snap.id,
    profileId: srvCoding.id,
    gitProfileId: srvGit.id,
    registryProfileId: srvRegistry.id,
    registryUrls: ['https://npm.pkg.github.com'],
    commitHandover: true,
  })
  assert.equal(validHandover.readiness, 'independent')
  assert.equal(validHandover.canCloseLaptop, true)
})

test('T049 / A06, A07: chaos recovery handles key rotation, 429 Retry-After, in-flight 503 unknown charge lock, low-disk temp reaping while preserving checkpoints, and retry caps without busy loops', t => {
  const dir = mkdtempSync(join(tmpdir(), 'g2-t049-'))
  const sbxRoot = join(dir, 'dev-sandboxes')
  mkdirSync(sbxRoot, { recursive: true })
  const store = openStore(dir)
  t.after(() => {
    store.db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  store.run('INSERT INTO accounts(id,name) VALUES (?,?)', 'u1', 'u1')

  let clock = 1_700_000_000_000
  const dev = createDevWorkspace({ store, env: { DATA_DIR: dir }, devNow: () => clock })
  const recovery = createOperationalRecovery(store, {
    usageLedger: dev.usageLedger,
    eventEngine: dev.eventEngine,
    sandboxBaseDir: sbxRoot,
    minFreeDiskBytes: 100_000,
    maxTransientRetries: 2,
    now: () => clock,
  })

  const proj = dev.runStore.ensureProject({ ownerId: 'u1', name: 'chaos-svc' })
  const run = dev.runStore.createRun({
    ownerId: 'u1',
    projectId: proj.id,
    requestId: 'chaos-run-1',
    goal: 'Survive faults',
    state: 'running',
  })
  const chk = dev.checkpoints.commitCheckpoint({
    ownerId: 'u1',
    runId: run.id,
    stage: 'midway_progress',
    files: { 'progress.txt': 'step 1 done\n' },
  })
  dev.usageLedger.upsertBudget({
    ownerId: 'u1',
    scopeKind: 'run',
    scopeId: run.id,
    limits: { usd_nano: 20_000_000, model_calls: 5 },
  })

  // 1. 429 Rate limit honors Retry-After without switching accounts or busy looping:
  const r429 = recovery.handleStepFault({
    ownerId: 'u1',
    runId: run.id,
    faultKind: 'rate_limited_429',
    attempt: 1,
    retryAfterSeconds: 30,
  })
  assert.equal(r429.action, 'scheduled_backoff_retry')
  assert.equal(r429.accountSwitched, false)
  assert.ok(r429.delayMs >= 30_000)

  // 2. Low disk reaps unreferenced temp sandbox while preserving active sandbox AND sealed checkpoint!
  const orphanSandbox = join(sbxRoot, 'sbx-orphan-1')
  const activeSandbox = join(sbxRoot, 'sbx-active-1')
  mkdirSync(orphanSandbox)
  mkdirSync(activeSandbox)
  writeFileSync(join(orphanSandbox, 'tmp.bin'), Buffer.alloc(120_000))

  const diskRes = recovery.handleStepFault({
    ownerId: 'u1',
    runId: run.id,
    faultKind: 'disk_low',
    freeDiskBytes: 10_000,
    activeSandboxDirs: new Set([activeSandbox]),
  })
  assert.equal(existsSync(orphanSandbox), false)
  assert.equal(existsSync(activeSandbox), true)
  assert.equal(dev.checkpoints.getLatestHealthyCheckpoint('u1', run.id).id, chk.id)
  assert.equal(diskRes.diskRecovery.reapedCount, 1)

  // 3. Key rotation / session expiry blocks run cleanly while preserving intermediate checkpoint:
  const keyRot = recovery.handleStepFault({
    ownerId: 'u1',
    runId: run.id,
    faultKind: 'key_rotated',
  })
  assert.equal(keyRot.nextState, 'blocked')
  assert.equal(dev.checkpoints.getLatestHealthyCheckpoint('u1', run.id).id, chk.id)

  // 4. Network drop / 503 AFTER paid call hold was created locks hold as `unknown` and NEVER auto-retries!
  const hold = dev.usageLedger.reserve({
    ownerId: 'u1',
    runId: run.id,
    stepKey: 'step-ambig',
    callId: 'call-ambig-503',
    amounts: { usd_nano: 5_000_000, model_calls: 1 },
  })
  const ambig = recovery.handleStepFault({
    ownerId: 'u1',
    runId: run.id,
    faultKind: 'upstream_503',
    inFlightHoldId: hold.id,
  })
  assert.equal(ambig.action, 'halt_for_reconciliation')
  assert.equal(ambig.autoRetry, false)
  assert.equal(dev.usageLedger.hasUnresolvedUnknown('u1', run.id), true)
})

test('T050 / A08, A18: mobile side-question «پرداخت چی شد» reports at $0 without mutation, and «فعلاً migration رو نگه دار» pauses only the migration subtask while sibling subtasks and other projects continue', t => {
  const dir = mkdtempSync(join(tmpdir(), 'g2-t050-'))
  const store = openStore(dir)
  t.after(() => {
    store.db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  store.run('INSERT INTO accounts(id,name) VALUES (?,?)', 'u1', 'u1')

  const dev = createDevWorkspace({ store, env: { DATA_DIR: dir } })
  const subtasks = createSubtaskController(store, {
    runStore: dev.runStore,
    scheduler: dev.scheduler,
    eventEngine: dev.eventEngine,
  })

  const projPay = dev.runStore.ensureProject({
    ownerId: 'u1',
    name: 'سرویس پرداخت',
    aliases: ['پرداخت', 'payments'],
  })
  const projPlatform = dev.runStore.ensureProject({
    ownerId: 'u1',
    name: 'پلتفرم اصلی',
    aliases: ['platform'],
  })

  const runPay = dev.runStore.createRun({
    ownerId: 'u1',
    projectId: projPay.id,
    requestId: 'mp-pay-1',
    goal: 'Add refund webhook',
    state: 'running',
    phase: 'test',
  })
  const runPlat = dev.runStore.createRun({
    ownerId: 'u1',
    projectId: projPlatform.id,
    requestId: 'mp-plat-1',
    goal: 'Upgrade DB and API',
    state: 'running',
    phase: 'implement',
  })

  const stepMig = dev.scheduler.enqueueStep({
    runId: runPlat.id,
    ownerId: 'u1',
    stage: 'migration',
    stepKey: 'sub_migration',
  })
  const stepApi = dev.scheduler.enqueueStep({
    runId: runPlat.id,
    ownerId: 'u1',
    stage: 'api',
    stepKey: 'sub_api',
  })

  const subMig = subtasks.createSubtask({
    actorUid: 'u1',
    runId: runPlat.id,
    title: 'migration',
    aliases: ['مایگریشن'],
    state: 'running',
    stepId: stepMig.id,
    orderIndex: 1,
  })
  const subApi = subtasks.createSubtask({
    actorUid: 'u1',
    runId: runPlat.id,
    title: 'api-endpoints',
    state: 'running',
    stepId: stepApi.id,
    orderIndex: 2,
  })

  // 1. «پرداخت چی شد» -> $0 status report ONLY for `پرداخت`, zero mutations!
  const askPay = subtasks.handleMobileMultiProjectMessage('u1', 'پرداخت چی شد؟')
  assert.equal(askPay.handled, true)
  assert.equal(askPay.action, 'scoped_status_report')
  assert.equal(askPay.zeroCost, true)
  assert.equal(askPay.mutatedRunsCount, 0)
  assert.equal(askPay.run.id, runPay.id)
  assert.match(askPay.messageFa, /سرویس پرداخت/)

  // 2. «فعلاً migration رو نگه دار» -> pauses ONLY `subMig` (and cancels `stepMig`), leaving `subApi`, `runPlat`, and `runPay` running!
  const holdMig = subtasks.handleMobileMultiProjectMessage('u1', 'فعلاً migration رو نگه دار')
  assert.equal(holdMig.handled, true)
  assert.equal(holdMig.action, 'subtask_paused')
  assert.equal(holdMig.subtask.id, subMig.id)
  assert.equal(holdMig.subtask.state, 'paused')

  const allSubs = subtasks.listSubtasks('u1', runPlat.id)
  assert.equal(allSubs.find(s => s.id === subMig.id).state, 'paused')
  assert.equal(allSubs.find(s => s.id === subApi.id).state, 'running')
  assert.equal(dev.scheduler.getStep(stepMig.id).status, 'cancelled')
  assert.equal(dev.scheduler.getStep(stepApi.id).status, 'queued')
  assert.equal(dev.runStore.getRun('u1', runPlat.id).state, 'running')
  assert.equal(dev.runStore.getRun('u1', runPay.id).state, 'running')
})

test('T051 / A05, A06: AES-256-GCM encrypted off-host backup restores cleanly in a new directory with verified checksums, applies tombstones, and reconciles in-flight PR & charge with zero duplicates', async t => {
  const srcDir = mkdtempSync(join(tmpdir(), 'g2-bkp-src-'))
  const bkpDir = mkdtempSync(join(tmpdir(), 'g2-bkp-vault-'))
  const restoreDir = mkdtempSync(join(tmpdir(), 'g2-bkp-restored-'))
  const srcStore = openStore(srcDir)
  let restoredStore = null
  t.after(() => {
    srcStore.db.close()
    restoredStore?.db?.close()
    rmSync(srcDir, { recursive: true, force: true })
    rmSync(bkpDir, { recursive: true, force: true })
    rmSync(restoreDir, { recursive: true, force: true })
  })
  srcStore.run('INSERT INTO accounts(id,name) VALUES (?,?)', 'u1', 'u1')

  const dev = createDevWorkspace({ store: srcStore, env: { DATA_DIR: srcDir } })
  const effects = createDevEffectLedger(srcStore, { eventEngine: dev.eventEngine, policy: dev.policy })

  const proj = dev.runStore.ensureProject({ ownerId: 'u1', name: 'critical-ledger' })
  const snap = dev.snapshotStore.createSnapshot({
    ownerId: 'u1',
    projectId: proj.id,
    baseSha: 'e'.repeat(40),
    files: { 'ledger.js': 'export const ok = 1;\n' },
  })
  const runKeep = dev.runStore.createRun({
    ownerId: 'u1',
    projectId: proj.id,
    requestId: 'bkp-keep-1',
    goal: 'Deliver PR once',
    state: 'delivering',
  })
  const runDeletedLater = dev.runStore.createRun({
    ownerId: 'u1',
    projectId: proj.id,
    requestId: 'bkp-del-1',
    goal: 'User requested GDPR delete after backup',
    state: 'draft',
  })

  dev.checkpoints.commitCheckpoint({
    ownerId: 'u1',
    runId: runKeep.id,
    stage: 'verified_final',
    baseSha: 'e'.repeat(40),
    parentSnapshotId: snap.id,
    files: { 'ledger.js': 'export const ok = 2;\n' },
  })
  dev.usageLedger.upsertBudget({
    ownerId: 'u1',
    scopeKind: 'run',
    scopeId: runKeep.id,
    limits: { usd_nano: 20_000_000, model_calls: 5 },
  })
  // Simulate an in-flight paid hold and an in-flight PR effect at the moment backup snapshot was taken:
  const inflightHold = dev.usageLedger.reserve({
    ownerId: 'u1',
    runId: runKeep.id,
    stepKey: 'step-1',
    callId: 'call-inflight-1',
    amounts: { usd_nano: 4_000_000, model_calls: 1 },
  })
  srcStore.run(
    `INSERT INTO dev_effects(
       id, owner_id, run_id, revision, effect_type, target, logical_key,
       status, payload_json, started_at, created_at, updated_at
     ) VALUES ('eff_inflight_pr', 'u1', ?, 1, 'draft_pr', 'acme/ledger:pr', 'pr:acme/ledger:1', 'executing', '{}', 1000, 1000, 1000)`,
    runKeep.id,
  )

  const offHostKey = generateOffHostBackupKey()
  const wrongKey = generateOffHostBackupKey()
  const backupFile = join(bkpDir, 'hamrah-offhost.enc')

  const createdBkp = createEncryptedOffHostBackup({
    store: srcStore,
    dataDir: srcDir,
    offHostKey,
    outputFilePath: backupFile,
  })
  assert.ok(createdBkp.bundleBytes > 100)

  // Wrong key fails closed with 401 backup_decryption_failed:
  await assert.rejects(
    () =>
      restoreAndReconcileBackup({
        backupFilePath: backupFile,
        offHostKey: wrongKey,
        targetRestoreDir: join(restoreDir, 'bad'),
      }),
    err => err.status === 401 && err.code === 'backup_decryption_failed',
  )

  // Restore into clean room with correct off-host key, tombstone for `runDeletedLater`, and destination reconciliation:
  let remotePrCreations = 0
  const restored = await restoreAndReconcileBackup({
    backupFilePath: backupFile,
    offHostKey,
    targetRestoreDir: join(restoreDir, 'clean'),
    tombstones: { deletedRunIds: [runDeletedLater.id] },
    inspectRemoteEffectFn: async ({ effect }) => {
      assert.equal(effect.id, 'eff_inflight_pr')
      return {
        outcome: 'confirmed',
        remoteId: '77',
        remoteUrl: 'https://github.com/acme/ledger/pull/77',
        remoteCompletedAt: 1050,
      }
    },
    inspectRemoteChargeFn: async ({ holdId }) => {
      assert.equal(holdId, inflightHold.id)
      return {
        known: true,
        charged: true,
        actual: { usd_nano: 3_100_000, model_calls: 1 },
        providerReceipt: 'or_restored_rcpt_1',
      }
    },
  })
  restoredStore = restored.restoredStore

  assert.equal(restored.reconciledEffects, 1)
  assert.equal(restored.reconciledHolds, 1)

  // Tombstoned run is absent after restore:
  assert.throws(() => restored.dev.runStore.getRun('u1', runDeletedLater.id), { status: 404 })

  // Restored snapshot blobs & checksums verify cleanly:
  const restoredFiles = restored.dev.snapshotStore.readVerifiedSnapshotFiles('u1', snap.id)
  assert.equal(restoredFiles.files.get('ledger.js').buffer.toString('utf8'), 'export const ok = 1;\n')

  // Attempting to publish the same Draft PR after restore returns the reconciled PR #77 with ZERO duplicate creations!
  const prReplay = await restored.effects.executeOrReuseEffect({
    ownerId: 'u1',
    runId: runKeep.id,
    effectType: 'draft_pr',
    target: 'acme/ledger:pr',
    logicalKey: 'pr:acme/ledger:1',
    performRemoteFn: async () => {
      remotePrCreations++
      return { remoteId: '78' }
    },
  })
  assert.equal(prReplay.replayed, true)
  assert.equal(prReplay.remoteId, '77')
  assert.equal(remotePrCreations, 0)
})
