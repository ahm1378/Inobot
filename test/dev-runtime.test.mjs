import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openStore } from '../api/store.mjs'
import { createPolicyEngine } from '../api/dev/policy/acl.mjs'
import { createRunStore } from '../api/dev/runs/schema.mjs'
import { createSnapshotStore } from '../api/dev/snapshots/store.mjs'
import { createSandboxManager } from '../api/dev/runtime/sandbox.mjs'
import { createRuntimeProfileManager } from '../api/dev/runtime/profiles.mjs'
import { createStepScheduler } from '../api/dev/runs/scheduler.mjs'
import { executeBoundedCommand, readCommandLogChunk } from '../api/dev/runtime/exec.mjs'
import { createCheckpointManager } from '../api/dev/runs/checkpoints.mjs'

test('T022 & T023 / A11: disposable sandbox strips server secrets, confines CWD/paths, blocks control API, changes cache key on lockfile update, and separates install vs offline test network policy', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'dev-rt-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  process.env.TEST_FAKE_SERVER_SECRET_KEY = 'super-secret-do-not-leak'
  t.after(() => {
    delete process.env.TEST_FAKE_SERVER_SECRET_KEY
  })

  const otherUserDir = join(dir, 'other-user-home')
  const sandboxes = createSandboxManager({
    sandboxBaseDir: join(dir, 'sandboxes'),
    controlHostPort: 8787,
    forbiddenPaths: [otherUserDir],
  })
  const profiles = createRuntimeProfileManager({
    cacheBaseDir: join(dir, 'cache'),
    allowlistedProxyUrl: 'http://egress.internal:3128',
  })

  const sbx = sandboxes.createDisposableWorkspace({ ownerId: 'u1', runId: 'run_abc1234567' })
  t.after(() => sbx.dispose())

  // CWD escape outside workspace is denied:
  assert.throws(() => sbx.resolveInsideWork('../../etc'), { status: 403 })

  // Command referencing control API port, server .env, SQLite DB, or another user's home is denied:
  assert.throws(() => sbx.validateCommand('curl http://127.0.0.1:8787/api/me'), { status: 403 })
  assert.throws(() => sbx.validateCommand('cat /opt/hamrah/app/.env'), { status: 403 })
  assert.throws(() => sbx.validateCommand(`ls ${otherUserDir}`), { status: 403 })

  // Inside sandbox process, server secrets are completely absent and HOME is isolated:
  const probeRes = await executeBoundedCommand({
    sandbox: sbx,
    command: 'node -e "console.log(JSON.stringify({secret:process.env.TEST_FAKE_SERVER_SECRET_KEY||null,home:process.env.HOME,net:process.env.HAMRAH_NETWORK_POLICY}))"',
    networkPolicy: 'offline',
  })
  assert.equal(probeRes.ok, true)
  const envOut = JSON.parse(probeRes.stdoutTail.trim())
  assert.equal(envOut.secret, null)
  assert.equal(envOut.home, sbx.homeDir)
  assert.equal(envOut.net, 'offline')

  // Lockfile cache key changes deterministically when lockfile changes, and install vs test have distinct network policies:
  writeFileSync(join(sbx.workDir, 'package.json'), JSON.stringify({ name: 'app', version: '1.0.0' }))
  writeFileSync(join(sbx.workDir, 'package-lock.json'), JSON.stringify({ name: 'app', lockfileVersion: 3, packages: { a: '1.0.0' } }))
  const planV1 = profiles.prepareCacheForWorkspace('u1', sbx)

  writeFileSync(join(sbx.workDir, 'package-lock.json'), JSON.stringify({ name: 'app', lockfileVersion: 3, packages: { a: '2.0.0' } }))
  const planV2 = profiles.prepareCacheForWorkspace('u1', sbx)

  assert.notEqual(planV1.profile.cacheKey, planV2.profile.cacheKey)
  assert.equal(planV2.installPlan.networkPolicy, 'allowlisted_registry')
  assert.equal(planV2.installPlan.env.HTTP_PROXY, 'http://egress.internal:3128')
  assert.equal(planV2.testPlan.networkPolicy, 'offline')
  assert.equal(planV2.testPlan.env.NPM_CONFIG_OFFLINE, 'true')
})

test('T024, T025, T026 / A06, A11: fair epoch scheduler fences competing workers, process-group exec bounds noisy & hanging commands with log cursors, and atomic checkpoint never resumes to a partial write', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'dev-sched-'))
  const store = openStore(dir)
  t.after(() => {
    store.db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  store.run('INSERT INTO accounts(id,name) VALUES (?,?)', 'u1', 'u1')
  store.run('INSERT INTO accounts(id,name) VALUES (?,?)', 'u2', 'u2')

  let clock = 1_700_000_000_000
  const policy = createPolicyEngine(store)
  const runStore = createRunStore(store, { policy, now: () => clock })
  const snapStore = createSnapshotStore(store, { rootDir: join(dir, 'snaps'), policy, now: () => clock })
  const scheduler = createStepScheduler(store, { leaseMs: 30_000, now: () => clock })
  const checkpoints = createCheckpointManager(store, { snapshotStore: snapStore, policy, now: () => clock })
  const sandboxes = createSandboxManager({ sandboxBaseDir: join(dir, 'sbx') })

  // Fair priority across owners: u1 enqueues 2 runs, u2 enqueues 1 run -> u1 gets 1st claim, u2 gets 2nd claim (not starved!):
  const runU1A = runStore.createRun({ ownerId: 'u1', projectSpec: { name: 'p1a' }, requestId: 'r1a', goal: 'g1a', state: 'queued' })
  const runU1B = runStore.createRun({ ownerId: 'u1', projectSpec: { name: 'p1b' }, requestId: 'r1b', goal: 'g1b', state: 'queued' })
  const runU2A = runStore.createRun({ ownerId: 'u2', projectSpec: { name: 'p2a' }, requestId: 'r2a', goal: 'g2a', state: 'queued' })

  scheduler.enqueueStep({ runId: runU1A.id, ownerId: 'u1', stage: 'verify', stepKey: 's1' })
  clock += 10
  scheduler.enqueueStep({ runId: runU1B.id, ownerId: 'u1', stage: 'verify', stepKey: 's1' })
  clock += 10
  scheduler.enqueueStep({ runId: runU2A.id, ownerId: 'u2', stage: 'verify', stepKey: 's1' })

  const claim1 = scheduler.claimNextStep({ workerId: 'worker-A' })
  clock += 100
  const claim2 = scheduler.claimNextStep({ workerId: 'worker-B' })
  assert.equal(claim1.ownerId, 'u1')
  assert.equal(claim1.epoch, 1)
  assert.equal(claim2.ownerId, 'u2', 'fair scheduler must serve u2 before u1 second queued job')

  // Competing worker race (T024): worker-A stalls past lease expiry -> worker-C claims epoch=2 -> worker-A late finish is rejected!
  clock += 35_000
  const reClaimed = scheduler.claimNextStep({ workerId: 'worker-C', ownerIdFilter: 'u1' })
  assert.equal(reClaimed.id, claim1.id)
  assert.equal(reClaimed.epoch, 2)

  assert.throws(
    () =>
      scheduler.finishStep({
        stepId: claim1.id,
        workerId: 'worker-A',
        epoch: 1,
        outcome: 'completed',
        output: { stale: true },
      }),
    err => err.status === 409 && err.code === 'stale_epoch',
  )
  const validFinish = scheduler.finishStep({
    stepId: reClaimed.id,
    workerId: 'worker-C',
    epoch: 2,
    outcome: 'completed',
    output: { fresh: true },
  })
  assert.equal(validFinish.status, 'completed')
  assert.deepEqual(validFinish.output, { fresh: true })

  // Process-group runner (T025): high-output command + hanging process with background child
  const sbx = sandboxes.createDisposableWorkspace({ ownerId: 'u1', runId: runU1A.id })
  t.after(() => sbx.dispose())

  const noisy = await executeBoundedCommand({
    sandbox: sbx,
    command: 'node -e "for(let i=0;i<5000;i++)process.stdout.write(\'line-\'+i+\'\\\\n\')"',
    maxLogFileBytes: 16_384,
    timeoutMs: 10_000,
  })
  assert.equal(noisy.ok, true)
  assert.equal(noisy.truncatedOutput, true)
  const page1 = readCommandLogChunk(noisy.logPath, { cursor: 0, maxBytes: 1024 })
  assert.equal(page1.cursor, 0)
  assert.equal(page1.nextCursor, 1024)
  assert.match(page1.chunk, /^line-0\n/)

  const hung = await executeBoundedCommand({
    sandbox: sbx,
    command: '(sleep 30 &) && sleep 30',
    timeoutMs: 350,
  })
  assert.equal(hung.status, 'timed_out')
  assert.equal(hung.timedOut, true)
  assert.ok(hung.durationMs < 5000)

  // Atomic Checkpoint (T026): commit checkpoint #1, then crash mid-checkpoint #2 BEFORE pointer swap -> recovers checkpoint #1!
  const chk1 = checkpoints.commitCheckpoint({
    ownerId: 'u1',
    runId: runU1A.id,
    stage: 'reproduce',
    files: new Map([['app.js', Buffer.from('export const v = 1;\n')]]),
  })
  assert.equal(chk1.seq, 1)

  assert.throws(
    () =>
      checkpoints.commitCheckpoint({
        ownerId: 'u1',
        runId: runU1A.id,
        stage: 'implement',
        files: new Map([['app.js', Buffer.from('export const v = 2_HALF_WRITTEN;\n')]]),
        hooks: {
          afterSnapshotBeforePointer() {
            throw new Error('crash_before_pointer_commit')
          },
        },
      }),
    /crash_before_pointer_commit/,
  )

  const recovered = checkpoints.recoverWorkspaceToSandbox({
    actorUid: 'u1',
    runId: runU1A.id,
    sandboxManager: sandboxes,
    attempt: 2,
  })
  t.after(() => recovered.sandbox.dispose())
  assert.equal(recovered.recoveredFromCheckpoint.id, chk1.id)
  assert.equal(
    readFileSync(join(recovered.sandbox.workDir, 'app.js'), 'utf8'),
    'export const v = 1;\n',
  )
})
