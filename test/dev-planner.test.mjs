import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync, readFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openStore } from '../api/store.mjs'
import { createPolicyEngine } from '../api/dev/policy/acl.mjs'
import { createRunStore } from '../api/dev/runs/schema.mjs'
import { createRunEventEngine } from '../api/dev/runs/events.mjs'
import { createUsageLedger } from '../api/dev/usage/ledger.mjs'
import { createGrantManager } from '../api/dev/policy/grants.mjs'
import { createConnectionProfiles } from '../api/dev/connections/profiles.mjs'
import { checkoutPinnedGitRepository } from '../api/dev/git/checkout.mjs'
import { createSnapshotStore } from '../api/dev/snapshots/store.mjs'
import { createSandboxManager } from '../api/dev/runtime/sandbox.mjs'
import { createRuntimeProfileManager } from '../api/dev/runtime/profiles.mjs'
import { createStepScheduler } from '../api/dev/runs/scheduler.mjs'
import { createCheckpointManager } from '../api/dev/runs/checkpoints.mjs'
import { createPreflightManager } from '../api/dev/runtime/preflight.mjs'
import { createWorkspaceTools } from '../api/dev/planner/tools.mjs'
import { runVerifiableCodingLoop } from '../api/dev/planner/loop.mjs'
import { createArtifactExporter } from '../api/dev/git/patch-export.mjs'
import { createRunController } from '../api/dev/runs/controls.mjs'

function createMultiFolderRepoWithBug() {
  const dir = mkdtempSync(join(tmpdir(), 'g1-multifolder-'))
  const git = args =>
    execFileSync('git', args, {
      cwd: dir,
      env: {
        PATH: process.env.PATH,
        HOME: dir,
        GIT_AUTHOR_NAME: 'Dev',
        GIT_AUTHOR_EMAIL: 'dev@acme.test',
        GIT_COMMITTER_NAME: 'Dev',
        GIT_COMMITTER_EMAIL: 'dev@acme.test',
      },
      stdio: 'pipe',
    })
      .toString()
      .trim()

  git(['init', '-b', 'main'])
  mkdirSync(join(dir, 'packages/pricing'), { recursive: true })
  mkdirSync(join(dir, 'packages/orders'), { recursive: true })
  mkdirSync(join(dir, 'test'), { recursive: true })
  mkdirSync(join(dir, 'docs'), { recursive: true })

  writeFileSync(
    join(dir, 'package.json'),
    JSON.stringify({ name: 'acme-monorepo', version: '1.0.0', type: 'module', scripts: { test: 'node --test' } }, null, 2) + '\n',
  )
  writeFileSync(
    join(dir, 'docs/architecture.md'),
    '# Architecture\nUntouched documentation file that must survive patch export unchanged.\n',
  )
  // Subtle bug in `packages/pricing/discount.mjs`: percentage discount divides by 10 instead of 100!
  writeFileSync(
    join(dir, 'packages/pricing/discount.mjs'),
    [
      'export function applyPercentDiscount(amountCents, percent) {',
      '  if (percent <= 0) return amountCents;',
      '  if (percent >= 100) return 0;',
      '  const cut = Math.round((amountCents * percent) / 10);',
      '  return Math.max(0, amountCents - cut);',
      '}',
      '',
    ].join('\n'),
  )
  writeFileSync(
    join(dir, 'packages/orders/total.mjs'),
    [
      "import { applyPercentDiscount } from '../pricing/discount.mjs';",
      'export function computeOrderTotal(items, discountPercent = 0) {',
      '  const subtotal = items.reduce((s, it) => s + it.priceCents * it.qty, 0);',
      '  return applyPercentDiscount(subtotal, discountPercent);',
      '}',
      '',
    ].join('\n'),
  )
  writeFileSync(
    join(dir, 'test/orders.test.mjs'),
    [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { computeOrderTotal } from '../packages/orders/total.mjs';",
      "test('subtotal without discount', () => {",
      '  assert.equal(computeOrderTotal([{ priceCents: 500, qty: 2 }], 0), 1000);',
      '});',
      '',
    ].join('\n'),
  )

  git(['add', '-A'])
  git(['commit', '-m', 'initial monorepo'])
  const baseSha = git(['rev-parse', 'HEAD'])
  return { dir, git, baseSha }
}

test('T027 / A12: preflight is never independent before queue commit, runs zero Mac requests, and replays identical Run & Receipt on post-commit response drop', async t => {
  const repo = createMultiFolderRepoWithBug()
  const dir = mkdtempSync(join(tmpdir(), 'dev-pf-'))
  const store = openStore(dir)
  t.after(() => {
    store.db.close()
    rmSync(dir, { recursive: true, force: true })
    rmSync(repo.dir, { recursive: true, force: true })
  })
  store.run('INSERT INTO accounts(id,name) VALUES (?,?)', 'u1', 'u1')

  const policy = createPolicyEngine(store)
  const runStore = createRunStore(store, { policy })
  const eventEngine = createRunEventEngine(store, { policy })
  const usageLedger = createUsageLedger(store)
  const grants = createGrantManager(store, { policy })
  const profiles = createConnectionProfiles(store, {
    policy,
    probes: {
      antigravity: async () => ({
        transport: { socketUp: true, busy: false, capabilities: ['code_edit', 'plan', 'review'] },
        identity: { authenticated: true, rawSubject: 'u1@server.agy', scopes: ['repo_agent'] },
      }),
    },
  })
  const snapStore = createSnapshotStore(store, { rootDir: join(dir, 'snaps'), policy })
  const sandboxes = createSandboxManager({ sandboxBaseDir: join(dir, 'sbx') })
  const scheduler = createStepScheduler(store, { eventEngine })
  const checkpoints = createCheckpointManager(store, { snapshotStore: snapStore, eventEngine, policy })
  const preflight = createPreflightManager(store, {
    policy,
    runStore,
    snapshotStore: snapStore,
    profiles,
    usageLedger,
    grants,
    checkpoints,
    scheduler,
    eventEngine,
    sandboxManager: sandboxes,
  })

  const srvProf = profiles.registerProfile({
    ownerId: 'u1',
    provider: 'antigravity',
    executorScope: 'server',
  })
  const proj = runStore.ensureProject({ ownerId: 'u1', name: 'acme-monorepo', canonicalRemote: repo.dir })
  const co = await checkoutPinnedGitRepository({ remoteUrl: repo.dir, ref: 'main' })
  const baseSnap = snapStore.createSnapshot({
    ownerId: 'u1',
    projectId: proj.id,
    baseSha: co.baseSha,
    files: co.files,
    entries: co.entries,
  })
  const run = runStore.createRun({
    ownerId: 'u1',
    projectId: proj.id,
    requestId: 'pf-run-1',
    goal: 'Fix 15% discount bug',
    state: 'preflight',
  })
  usageLedger.upsertBudget({
    ownerId: 'u1',
    scopeKind: 'run',
    scopeId: run.id,
    limits: { usd_nano: 50_000_000, model_calls: 20, cpu_seconds: 600 },
  })

  // 1. Before commitHandover, readiness is `checking` (NEVER `independent`!):
  const preCheck = await preflight.runPreflight({
    actorUid: 'u1',
    runId: run.id,
    requestId: 'pf-preview-1',
    snapshotId: baseSnap.id,
    profileId: srvProf.id,
    commitHandover: false,
  })
  assert.equal(preCheck.readiness, 'checking')
  assert.equal(preCheck.canCloseLaptop, false)
  assert.equal(preCheck.macRequestsCount, 0)

  // 2. Commit handover with simulated response drop AFTER SQLite commit:
  await assert.rejects(
    () =>
      preflight.runPreflight({
        actorUid: 'u1',
        runId: run.id,
        requestId: 'pf-commit-1',
        snapshotId: baseSnap.id,
        profileId: srvProf.id,
        commitHandover: true,
        hooks: {
          afterCommit() {
            throw new Error('simulated_mobile_network_drop_after_commit')
          },
        },
      }),
    /simulated_mobile_network_drop_after_commit/,
  )

  // 3. Mobile reconnects with same `requestId` -> recovers identical independent receipt & 1 queued job!
  const recovered = await preflight.runPreflight({
    actorUid: 'u1',
    runId: run.id,
    requestId: 'pf-commit-1',
    snapshotId: baseSnap.id,
    profileId: srvProf.id,
    commitHandover: true,
  })
  assert.equal(recovered.replayed, true)
  assert.equal(recovered.readiness, 'independent')
  assert.equal(recovered.canCloseLaptop, true)
  assert.equal(recovered.macRequestsCount, 0)
  assert.equal(store.get('SELECT COUNT(*) AS n FROM dev_runs').n, 1)
  assert.equal(store.get('SELECT COUNT(*) AS n FROM dev_steps WHERE run_id = ?', run.id).n, 1)

  const evs = eventEngine.listEvents('u1', run.id)
  assert.ok(evs.events.some(e => e.kind === 'handover.confirmed'))
})

test('T028, T029, T030, T031, T033 / A04, A06, A08, A13: tools reject stale hashes, solver rejects hallucinated claims, produces clean git-apply patch, and controls fence late workers', async t => {
  const repo = createMultiFolderRepoWithBug()
  const dir = mkdtempSync(join(tmpdir(), 'dev-loop-'))
  const store = openStore(dir)
  t.after(() => {
    store.db.close()
    rmSync(dir, { recursive: true, force: true })
    rmSync(repo.dir, { recursive: true, force: true })
  })
  store.run('INSERT INTO accounts(id,name) VALUES (?,?)', 'u1', 'u1')
  store.run('INSERT INTO accounts(id,name) VALUES (?,?)', 'u2', 'u2')

  const policy = createPolicyEngine(store)
  const runStore = createRunStore(store, { policy })
  const eventEngine = createRunEventEngine(store, { policy })
  const snapStore = createSnapshotStore(store, { rootDir: join(dir, 'snaps'), policy })
  const sandboxes = createSandboxManager({ sandboxBaseDir: join(dir, 'sbx') })
  const profileMgr = createRuntimeProfileManager({ cacheBaseDir: join(dir, 'cache') })
  const scheduler = createStepScheduler(store, { eventEngine })
  const checkpoints = createCheckpointManager(store, { snapshotStore: snapStore, eventEngine, policy })
  const exporter = createArtifactExporter(store, {
    snapshotStore: snapStore,
    policy,
    artifactsRootDir: join(dir, 'artifacts'),
  })
  const controls = createRunController(store, {
    runStore,
    eventEngine,
    scheduler,
    checkpoints,
  })

  const proj = runStore.ensureProject({ ownerId: 'u1', name: 'acme-monorepo', canonicalRemote: repo.dir })
  const co = await checkoutPinnedGitRepository({ remoteUrl: repo.dir, ref: 'main' })
  const baseSnap = snapStore.createSnapshot({
    ownerId: 'u1',
    projectId: proj.id,
    baseSha: co.baseSha,
    files: co.files,
    entries: co.entries,
  })

  const run = runStore.createRun({
    ownerId: 'u1',
    projectId: proj.id,
    requestId: 'solve-discount-1',
    goal: 'Fix applyPercentDiscount so 15% discount on 1000 cents returns 850 instead of 0',
    state: 'running',
  })

  const sbx = sandboxes.createDisposableWorkspace({
    ownerId: 'u1',
    runId: run.id,
    snapshotStore: snapStore,
    snapshotId: baseSnap.id,
  })
  t.after(() => sbx.dispose())

  // T029: Verify `search`, `readRange`, and `stale_file_hash` rejection on outdated expectedSha256:
  const directTools = createWorkspaceTools(sbx, {
    protectedTestPaths: new Set(['test/orders.test.mjs']),
  })
  const found = directTools.search({ query: 'applyPercentDiscount' })
  assert.ok(found.count >= 2)
  assert.throws(
    () =>
      directTools.applyPatch({
        path: 'packages/pricing/discount.mjs',
        expectedSha256: 'deadbeef'.repeat(8),
        edits: [{ before: '/ 10', after: '/ 100' }],
      }),
    err => err.status === 409 && err.code === 'stale_file_hash',
  )
  // Pre-existing baseline test is protected against tampering:
  const testRead = directTools.readRange({ path: 'test/orders.test.mjs' })
  assert.throws(
    () =>
      directTools.writeFile({
        path: 'test/orders.test.mjs',
        content: '// deleted tests',
        expectedSha256: testRead.fileSha256,
      }),
    err => err.status === 403 && err.code === 'protected_test_file',
  )

  // T030: Run verifiable coding loop where:
  //   - Iteration 1: model tries to hallucinate `claimSolved: true` without touching code or writing a red test -> REJECTED!
  //   - Iteration 2: model searches & reads `packages/pricing/discount.mjs` and creates a RED reproduction test -> RED verified!
  //   - Iteration 3: model applies hash-guarded fix using exact `fileSha256` from readRange and requests verification -> GREEN + baseline + review PASS!
  let discountHashSeen = null
  const loopRes = await runVerifiableCodingLoop({
    ownerId: 'u1',
    runRow: run,
    sandbox: sbx,
    profileManager: profileMgr,
    baseSha: co.baseSha,
    modelDriver: async ({ phase, iteration, recentObservations }) => {
      if (phase === 'review') {
        return { approved: true, reason: 'Division by 100 fix and regression test verified.' }
      }
      if (iteration === 1) {
        // Attempt hallucinated completion without artifact or test!
        return { toolCalls: [], claimSolved: true }
      }
      if (iteration === 2) {
        return {
          toolCalls: [
            { tool: 'read_range', args: { path: 'packages/pricing/discount.mjs', startLine: 1, endLine: 30 } },
            {
              tool: 'create_repro_test',
              args: {
                path: 'test/discount-regression.test.mjs',
                testCommand: 'node --test test/discount-regression.test.mjs',
                content: [
                  "import test from 'node:test';",
                  "import assert from 'node:assert/strict';",
                  "import { computeOrderTotal } from '../packages/orders/total.mjs';",
                  "test('15 percent discount on 1000 cents yields 850', () => {",
                  '  assert.equal(computeOrderTotal([{ priceCents: 500, qty: 2 }], 15), 850);',
                  '});',
                  '',
                ].join('\n'),
              },
            },
          ],
          claimSolved: false,
        }
      }
      const readObs = recentObservations.find(o => o.kind === 'tool:read_range')
      discountHashSeen = readObs.result.fileSha256
      return {
        toolCalls: [
          {
            tool: 'apply_patch',
            args: {
              path: 'packages/pricing/discount.mjs',
              expectedSha256: discountHashSeen,
              edits: [
                {
                  before: 'const cut = Math.round((amountCents * percent) / 10);',
                  after: 'const cut = Math.round((amountCents * percent) / 100);',
                },
              ],
            },
          },
        ],
        readyToVerify: true,
      }
    },
  })

  assert.equal(loopRes.status, 'verified')
  assert.equal(loopRes.rejectedHallucinations, 1, 'hallucinated solve claim on iteration 1 must be rejected')
  assert.equal(loopRes.verdict.outcome, 'passed')
  assert.equal(loopRes.verdict.releaseEligible, true)

  // Commit final verified checkpoint & export standard Git patch (T031):
  const finalChk = checkpoints.commitCheckpoint({
    ownerId: 'u1',
    runId: run.id,
    stage: 'verified_final',
    baseSha: co.baseSha,
    parentSnapshotId: baseSnap.id,
    files: sbx.collectWorkspaceFiles(),
    envDigest: loopRes.baseline.envDigest,
  })
  const exported = await exporter.exportPatchArtifacts({
    ownerId: 'u1',
    runId: run.id,
    baseSnapshotId: baseSnap.id,
    finalSnapshotId: finalChk.snapshotId,
    verdict: loopRes.verdict,
  })
  assert.equal(exported.changedFiles.length, 2)
  // ACL check: `u2` cannot read or download `u1`'s patch artifact (404):
  assert.throws(() => exporter.readArtifactBytes('u2', exported.patchArtifact.id), { status: 404 })

  // Apply exported `.patch` onto a BRAND-NEW `git clone` of `repo.dir` at `baseSha` and run `node --test`:
  const freshVerifyDir = mkdtempSync(join(tmpdir(), 'g1-fresh-apply-'))
  t.after(() => rmSync(freshVerifyDir, { recursive: true, force: true }))
  execFileSync('git', ['clone', '--quiet', repo.dir, freshVerifyDir])
  execFileSync('git', ['checkout', '--quiet', co.baseSha], { cwd: freshVerifyDir })
  const downloadedPatch = exporter.readArtifactBytes('u1', exported.patchArtifact.id).buffer
  const patchFile = join(freshVerifyDir, 'fix.patch')
  writeFileSync(patchFile, downloadedPatch)
  execFileSync('git', ['apply', '--check', 'fix.patch'], { cwd: freshVerifyDir })
  execFileSync('git', ['apply', 'fix.patch'], { cwd: freshVerifyDir })
  rmSync(patchFile)
  const freshTestOut = execFileSync('node', ['--test'], {
    cwd: freshVerifyDir,
    env: { PATH: process.env.PATH, HOME: freshVerifyDir },
  }).toString()
  assert.match(freshTestOut, /15 percent discount on 1000 cents yields 850/)
  // Untouched file preserved byte-for-byte:
  assert.equal(
    readFileSync(join(freshVerifyDir, 'docs/architecture.md'), 'utf8'),
    '# Architecture\nUntouched documentation file that must survive patch export unchanged.\n',
  )

  // T033: Verify safe-boundary `steer` fences an in-flight worker on old revision from finishing or checkpointing!
  const steeredRun = runStore.createRun({
    ownerId: 'u1',
    projectId: proj.id,
    requestId: 'steer-fence-1',
    goal: 'Initial goal v1',
    state: 'queued',
  })
  scheduler.enqueueStep({
    runId: steeredRun.id,
    ownerId: 'u1',
    revision: 1,
    stage: 'execute_goal',
    stepKey: 'step_r1',
  })
  const oldWorkerClaim = scheduler.claimNextStep({ workerId: 'worker-old', ownerIdFilter: 'u1' })
  assert.equal(oldWorkerClaim.revision, 1)

  const currentBeforeSteer = runStore.getRun('u1', steeredRun.id)
  const steerRes = controls.steer({
    actorUid: 'u1',
    runId: steeredRun.id,
    requestId: 'cmd-steer-1',
    expectedVersion: currentBeforeSteer.version,
    newGoal: 'Updated goal v2: also handle zero-qty items',
    snapshotId: baseSnap.id,
  })
  assert.equal(steerRes.revision, 2)

  // Old worker tries to finish step or commit checkpoint on revision 1 -> BOTH rejected (409)!
  assert.throws(
    () =>
      scheduler.finishStep({
        stepId: oldWorkerClaim.id,
        workerId: 'worker-old',
        epoch: oldWorkerClaim.epoch,
        outcome: 'completed',
      }),
    { status: 409 },
  )
  assert.throws(
    () =>
      checkpoints.commitCheckpoint({
        ownerId: 'u1',
        runId: steeredRun.id,
        revision: 1,
        stage: 'stale_write',
        files: new Map([['stale.txt', Buffer.from('bad')]]),
      }),
    err => err.status === 409 && err.code === 'stale_revision',
  )

  // Pause -> Resume -> Cancel lifecycle check:
  const paused = controls.pause({
    actorUid: 'u1',
    runId: steeredRun.id,
    requestId: 'cmd-pause-1',
    expectedVersion: runStore.getRun('u1', steeredRun.id).version,
  })
  assert.equal(paused.state, 'paused')

  const resumed = controls.resume({
    actorUid: 'u1',
    runId: steeredRun.id,
    requestId: 'cmd-resume-1',
    expectedVersion: paused.version,
    snapshotId: baseSnap.id,
  })
  assert.equal(resumed.state, 'queued')

  const cancelled = controls.cancel({
    actorUid: 'u1',
    runId: steeredRun.id,
    requestId: 'cmd-cancel-1',
    expectedVersion: resumed.version,
  })
  assert.equal(cancelled.state, 'cancelled')
})
