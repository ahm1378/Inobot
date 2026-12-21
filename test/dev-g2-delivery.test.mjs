import test from 'node:test'
import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openStore } from '../api/store.mjs'
import { createPolicyEngine } from '../api/dev/policy/acl.mjs'
import { createRunStore } from '../api/dev/runs/schema.mjs'
import { createRunEventEngine } from '../api/dev/runs/events.mjs'
import { createUsageLedger } from '../api/dev/usage/ledger.mjs'
import { createDevEffectLedger } from '../api/dev/delivery/effects-ledger.mjs'
import { createGitWorktreeManager } from '../api/dev/git/worktree.mjs'
import { createDraftPrPublisher } from '../api/dev/git/pr-publisher.mjs'
import { createCiStatusTracker } from '../api/dev/git/ci-webhooks.mjs'
import { createCiRepairController } from '../api/dev/verification/ci-repair.mjs'
import { createSandboxManager } from '../api/dev/runtime/sandbox.mjs'
import { createMorningNotifier } from '../api/dev/notifications/morning-card.mjs'

test('T043 / A16: EffectLedger enforces single logical effect on response drop across deadline boundary, permits read-only reconciliation, records separate remote/receipt timestamps, and blocks post-deadline execution', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'g2-eff-'))
  const store = openStore(dir)
  t.after(() => {
    store.db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  store.run('INSERT INTO accounts(id,name) VALUES (?,?)', 'u1', 'u1')

  let clock = 1_700_000_000_000
  const deadline = clock + 60_000
  const policy = createPolicyEngine(store)
  const runStore = createRunStore(store, { policy, now: () => clock })
  const eventEngine = createRunEventEngine(store, { policy, now: () => clock })
  const effects = createDevEffectLedger(store, { eventEngine, policy, now: () => clock })

  const run = runStore.createRun({
    ownerId: 'u1',
    projectSpec: { name: 'orders-api' },
    requestId: 'eff-run-1',
    goal: 'Open Draft PR',
    state: 'delivering',
    deadline,
  })

  // Destination executes at `clock + 10_000` (BEFORE deadline), then network drops BEFORE client gets receipt:
  let remoteExecutionCount = 0
  let createdRemotePr = null
  let unknownEffectId = null

  clock += 10_000
  const remoteDoneTime = clock
  await assert.rejects(
    async () => {
      try {
        await effects.executeOrReuseEffect({
          ownerId: 'u1',
          runId: run.id,
          effectType: 'draft_pr',
          target: 'acme/orders:pr',
          logicalKey: 'pr:acme/orders:hamrah/fix-1',
          performRemoteFn: async () => {
            remoteExecutionCount++
            createdRemotePr = { id: '401', url: 'https://github.com/acme/orders/pull/401', completedAt: remoteDoneTime }
            throw new Error('socket_hangup_after_github_created_pr')
          },
        })
      } catch (e) {
        unknownEffectId = e.effectId
        throw e
      }
    },
    err => err.status === 409 && err.code === 'effect_unknown',
  )

  assert.equal(remoteExecutionCount, 1)
  assert.equal(runStore.getRun('u1', run.id).state, 'reconciling')

  // Attempting to re-execute while `unknown` is strictly blocked (zero duplicate PR!):
  await assert.rejects(
    () =>
      effects.executeOrReuseEffect({
        ownerId: 'u1',
        runId: run.id,
        effectType: 'draft_pr',
        target: 'acme/orders:pr',
        logicalKey: 'pr:acme/orders:hamrah/fix-1',
        performRemoteFn: async () => {
          remoteExecutionCount++
          return { remoteId: '402' }
        },
      }),
    err => err.status === 409 && err.code === 'effect_unknown',
  )
  assert.equal(remoteExecutionCount, 1)

  // Advance clock PAST the Run's deadline (`deadline + 120_000`):
  // 1. Starting a brand-new effect after deadline is forbidden (`409 deadline_expired`):
  clock = deadline + 120_000
  await assert.rejects(
    () =>
      effects.executeOrReuseEffect({
        ownerId: 'u1',
        runId: run.id,
        effectType: 'notice',
        target: 'telegram:u1',
        logicalKey: 'notice:after-deadline',
        performRemoteFn: async () => ({ remoteId: 'msg1' }),
      }),
    err => err.status === 409 && err.code === 'deadline_expired',
  )

  // 2. Read-only reconciliation of the in-flight `unknown` effect SUCCEEDS after deadline, recording
  //    both `remoteCompletedAt` (before deadline) and `receiptArrivedAt` (after deadline), with 0 new remote executions!
  const reconciled = await effects.reconcileEffect({
    actorUid: 'u1',
    effectId: unknownEffectId,
    inspectRemoteFn: async () => ({
      outcome: 'confirmed',
      remoteId: createdRemotePr.id,
      remoteUrl: createdRemotePr.url,
      remoteCompletedAt: createdRemotePr.completedAt,
    }),
  })
  assert.equal(reconciled.status, 'confirmed')
  assert.equal(reconciled.remoteCompletedAt, remoteDoneTime)
  assert.equal(reconciled.receiptArrivedAt, clock)
  assert.ok(reconciled.receiptArrivedAt > reconciled.remoteCompletedAt)
  assert.equal(remoteExecutionCount, 1)
  assert.equal(runStore.getRun('u1', run.id).state, 'completed')
})

test('T044, T045, T046 / A15, A16, A17: workflow risk scanner downgrades unsafe workflows to patch-only; clean repo pushes with expected_head & deduplicates Draft PR; signed CI webhooks reject stale/forged SHAs; CI repair skips infra errors and fixes code failures within cycle cap', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'g2-pr-ci-'))
  const bareOrigin = join(dir, 'origin.git')
  const seedRepo = join(dir, 'seed')
  const store = openStore(join(dir, 'store'))
  t.after(() => {
    store.db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  store.run('INSERT INTO accounts(id,name) VALUES (?,?)', 'u1', 'u1')

  const git = (cwd, args) =>
    execFileSync('git', args, {
      cwd,
      env: {
        PATH: process.env.PATH,
        HOME: dir,
        GIT_AUTHOR_NAME: 'Maint',
        GIT_AUTHOR_EMAIL: 'm@acme.dev',
        GIT_COMMITTER_NAME: 'Maint',
        GIT_COMMITTER_EMAIL: 'm@acme.dev',
      },
      stdio: 'pipe',
    })
      .toString()
      .trim()

  mkdirSync(bareOrigin, { recursive: true })
  git(bareOrigin, ['init', '--bare', '-b', 'main'])
  mkdirSync(seedRepo, { recursive: true })
  git(seedRepo, ['init', '-b', 'main'])
  git(seedRepo, ['remote', 'add', 'origin', bareOrigin])

  mkdirSync(join(seedRepo, '.github/workflows'), { recursive: true })
  writeFileSync(
    join(seedRepo, 'package.json'),
    JSON.stringify({ name: 'ci-demo', type: 'module', scripts: { test: 'node --test' } }) + '\n',
  )
  writeFileSync(join(seedRepo, 'math.mjs'), 'export const double = x => x * 2;\n')
  writeFileSync(
    join(seedRepo, 'math.test.mjs'),
    "import test from 'node:test'; import assert from 'node:assert/strict'; import { double } from './math.mjs'; test('double', () => assert.equal(double(4), 8));\n",
  )
  // Safe CI-only workflow (no secrets on feature push, no deploy):
  writeFileSync(
    join(seedRepo, '.github/workflows/ci.yml'),
    'name: CI\non: [push, pull_request]\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - run: npm test\n',
  )
  git(seedRepo, ['add', '-A'])
  git(seedRepo, ['commit', '-m', 'init safe repo'])
  git(seedRepo, ['push', '--quiet', 'origin', 'main'])
  const baseSha = git(seedRepo, ['rev-parse', 'HEAD'])

  const policy = createPolicyEngine(store)
  const runStore = createRunStore(store, { policy })
  const eventEngine = createRunEventEngine(store, { policy })
  const usageLedger = createUsageLedger(store)
  const effects = createDevEffectLedger(store, { eventEngine, policy })
  const wtMgr = createGitWorktreeManager({ worktreesRootDir: join(dir, 'wts') })

  const remotePrs = []
  const prPublisher = createDraftPrPublisher({
    effectLedger: effects,
    prApiAdapter: {
      findExistingPr: async ({ headBranch }) => remotePrs.find(p => p.headBranch === headBranch) || null,
      createDraftPr: async ({ repoFullName, baseBranch, headBranch, headSha, title, body }) => {
        const pr = {
          number: remotePrs.length + 1,
          repoFullName,
          baseBranch,
          headBranch,
          headSha,
          draft: true,
          title,
          body,
          htmlUrl: `https://github.com/${repoFullName}/pull/${remotePrs.length + 1}`,
        }
        remotePrs.push(pr)
        return pr
      },
    },
  })

  const run = runStore.createRun({
    ownerId: 'u1',
    projectSpec: { name: 'acme/ci-demo', canonicalRemote: bareOrigin },
    requestId: 'pr-ci-run-1',
    goal: 'Add triple helper',
    state: 'delivering',
  })
  usageLedger.upsertBudget({
    ownerId: 'u1',
    scopeKind: 'run',
    scopeId: run.id,
    limits: { usd_nano: 50_000_000, model_calls: 10 },
  })

  // 1. Test dangerous workflow detection FIRST (auto-deploy / secret on PR -> downgrades to patch-only!):
  const riskyWt = await wtMgr.createAttemptWorktree({ remoteUrl: bareOrigin, baseSha, runId: 'run_risky1', attempt: 1 })
  t.after(() => riskyWt.dispose())
  writeFileSync(
    join(riskyWt.workDir, '.github/workflows/deploy.yml'),
    'name: Deploy\non: [push, pull_request_target]\njobs:\n  ship:\n    steps:\n      - run: kubectl apply -f k8s/ --token=${{ secrets.PROD_KUBE_TOKEN }}\n',
  )
  const riskyRes = await prPublisher.publishBranchAndDraftPr({
    actorUid: 'u1',
    runId: run.id,
    repoFullName: 'acme/ci-demo',
    worktree: riskyWt,
    changedPaths: ['math.mjs'],
    goal: 'Add helper',
    approvalDigest: 'apr_digest_1',
  })
  assert.equal(riskyRes.published, false)
  assert.equal(riskyRes.downgradedToPatchOnly, true)
  assert.equal(remotePrs.length, 0)

  // 2. Clean repo push & Draft PR + duplicate request returns exact same PR + protected branch untouched:
  const wt = await wtMgr.createAttemptWorktree({ remoteUrl: bareOrigin, baseSha, runId: run.id, attempt: 1, slug: 'triple' })
  t.after(() => wt.dispose())
  // Initially introduce a subtle bug in `triple` so CI fails on 1st push and CI repair fixes it!
  writeFileSync(join(wt.workDir, 'math.mjs'), 'export const double = x => x * 2;\nexport const triple = x => x * 4;\n')
  const firstCommit = await wt.commitAllChanges('feat: add triple')

  const pub1 = await prPublisher.publishBranchAndDraftPr({
    actorUid: 'u1',
    runId: run.id,
    repoFullName: 'acme/ci-demo',
    worktree: wt,
    changedPaths: ['math.mjs'],
    expectedRemoteHead: null,
    goal: 'Add triple helper',
    approvalDigest: 'apr_digest_clean_1',
  })
  const pubDup = await prPublisher.publishBranchAndDraftPr({
    actorUid: 'u1',
    runId: run.id,
    repoFullName: 'acme/ci-demo',
    worktree: wt,
    changedPaths: ['math.mjs'],
    expectedRemoteHead: null,
    goal: 'Add triple helper',
    approvalDigest: 'apr_digest_clean_1',
  })
  assert.equal(pub1.published, true)
  assert.equal(pub1.prNumber, '1')
  assert.equal(pubDup.prNumber, '1')
  assert.equal(remotePrs.length, 1)
  // Protected `main` branch in `bareOrigin` is still at `baseSha`!
  assert.equal(git(bareOrigin, ['rev-parse', 'refs/heads/main']), baseSha)

  // 3. T045: Signed CI Webhooks — reject forged signature, ignore older SHA green, deduplicate delivery ID:
  const secret = 'whsec_test_g2_secret'
  const ci = createCiStatusTracker(store, { webhookSecret: secret, eventEngine })
  const sign = bodyStr => `sha256=${createHmac('sha256', secret).update(bodyStr).digest('hex')}`

  // Forged signature -> 401:
  assert.throws(
    () =>
      ci.handleSignedGitHubWebhook({
        rawBody: '{}',
        signatureHeader: 'sha256=0000',
        deliveryId: 'del-forged',
      }),
    { status: 401 },
  )

  // Green webhook for OLD `baseSha` MUST NOT make `firstCommit.headSha` green!
  const oldShaBody = JSON.stringify({
    repository: { full_name: 'acme/ci-demo' },
    check_run: { name: 'unit-tests', head_sha: baseSha, status: 'completed', conclusion: 'success' },
  })
  ci.handleSignedGitHubWebhook({
    rawBody: oldShaBody,
    signatureHeader: sign(oldShaBody),
    deliveryId: 'del-old-sha',
  })
  assert.equal(ci.evaluateStatusForSha('acme/ci-demo', firstCommit.headSha).mergeEligible, false)

  // Infrastructure CI failure on `firstCommit.headSha` -> T046 MUST NOT edit code!
  const infraFailBody = JSON.stringify({
    repository: { full_name: 'acme/ci-demo' },
    check_run: {
      name: 'docker-setup',
      head_sha: firstCommit.headSha,
      status: 'completed',
      conclusion: 'failure',
      output: { summary: '503 Service Unavailable from registry.npmjs.org' },
      completed_at: '2026-12-20T18:00:00Z',
    },
  })
  ci.handleSignedGitHubWebhook({
    rawBody: infraFailBody,
    signatureHeader: sign(infraFailBody),
    deliveryId: 'del-infra-1',
  })
  // Duplicate delivery ID is ignored:
  const dupHook = ci.handleSignedGitHubWebhook({
    rawBody: infraFailBody,
    signatureHeader: sign(infraFailBody),
    deliveryId: 'del-infra-1',
  })
  assert.equal(dupHook.duplicate, true)

  const ciRepair = createCiRepairController({
    usageLedger,
    prPublisher,
    defaultMaxCycles: 1,
  })
  const sandboxes = createSandboxManager({ sandboxBaseDir: join(dir, 'sbx') })
  const sbx = sandboxes.createDisposableWorkspace({ ownerId: 'u1', runId: run.id })
  t.after(() => sbx.dispose())
  writeFileSync(join(sbx.workDir, 'package.json'), JSON.stringify({ name: 'ci-demo', type: 'module' }))
  writeFileSync(join(sbx.workDir, 'math.mjs'), 'export const double = x => x * 2;\nexport const triple = x => x * 4;\n')
  writeFileSync(
    join(sbx.workDir, 'math.test.mjs'),
    "import test from 'node:test'; import assert from 'node:assert/strict'; import { double, triple } from './math.mjs'; test('math', () => { assert.equal(double(4), 8); assert.equal(triple(3), 9); });\n",
  )

  const infraDecision = await ciRepair.handleCiFailure({
    actorUid: 'u1',
    runId: run.id,
    ciSummary: ci.evaluateStatusForSha('acme/ci-demo', firstCommit.headSha),
    worktree: wt,
    sandbox: sbx,
    repairDriver: async () => {
      throw new Error('must_not_call_model_on_infra_failure')
    },
  })
  assert.equal(infraDecision.action, 'wait_or_rerun_ci')
  assert.equal(infraDecision.codeModified, false)

  // Now real code test failure arrives on `firstCommit.headSha` -> T046 repairs `x * 4` -> `x * 3`, verifies locally, and pushes new head SHA!
  const codeFailBody = JSON.stringify({
    repository: { full_name: 'acme/ci-demo' },
    check_run: {
      name: 'docker-setup',
      head_sha: firstCommit.headSha,
      status: 'completed',
      conclusion: 'success',
      completed_at: '2026-12-20T18:05:00Z',
    },
  })
  const testFailBody = JSON.stringify({
    repository: { full_name: 'acme/ci-demo' },
    check_run: {
      name: 'unit-tests',
      head_sha: firstCommit.headSha,
      status: 'completed',
      conclusion: 'failure',
      output: { summary: 'AssertionError: triple(3) expected 9 got 12' },
      completed_at: '2026-12-20T18:05:01Z',
    },
  })
  ci.handleSignedGitHubWebhook({ rawBody: codeFailBody, signatureHeader: sign(codeFailBody), deliveryId: 'del-infra-fixed' })
  ci.handleSignedGitHubWebhook({ rawBody: testFailBody, signatureHeader: sign(testFailBody), deliveryId: 'del-test-fail' })

  const repaired = await ciRepair.handleCiFailure({
    actorUid: 'u1',
    runId: run.id,
    ciSummary: ci.evaluateStatusForSha('acme/ci-demo', firstCommit.headSha),
    worktree: wt,
    sandbox: sbx,
    testCommand: 'node --test',
    repairDriver: async ({ tools }) => {
      const read = tools.readRange({ path: 'math.mjs', startLine: 1, endLine: 10 })
      tools.applyPatch({
        path: 'math.mjs',
        expectedSha256: read.fileSha256,
        edits: [{ before: 'x * 4', after: 'x * 3' }],
      })
      return { patchedPaths: ['math.mjs'], summary: 'Fixed triple multiplier' }
    },
    publishParams: {
      repoFullName: 'acme/ci-demo',
      goal: 'Add triple helper',
      approvalDigest: 'apr_digest_clean_1',
    },
  })
  assert.equal(repaired.action, 'repaired_and_pushed')
  assert.equal(repaired.pushed, true)
  assert.notEqual(repaired.newHeadSha, firstCommit.headSha)

  // Cycle cap check: a second failure after `maxCycles = 1` halts cleanly!
  const capRes = await ciRepair.handleCiFailure({
    actorUid: 'u1',
    runId: run.id,
    ciSummary: { checks: [{ name: 'unit-tests', state: 'failed', failureLogExcerpt: 'AssertionError' }] },
    worktree: wt,
    sandbox: sbx,
    repairDriver: async () => ({ patchedPaths: [] }),
  })
  assert.equal(capRes.action, 'halted_at_cycle_cap')
})

test('T047 / A08, A16: MorningNotifier holds updates during quiet hours, aggregates into one Morning Card at wake time, redacts private diffs/secrets, and enforces owner ACL', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'g2-morning-'))
  const store = openStore(dir)
  t.after(() => {
    store.db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  store.run('INSERT INTO accounts(id,name) VALUES (?,?)', 'u1', 'u1')
  store.run('INSERT INTO accounts(id,name) VALUES (?,?)', 'u2', 'u2')

  // 01:30 Asia/Tehran = 22:00 UTC previous day (inside quiet hours 23:00 -> 07:30!)
  let clock = Date.parse('2026-12-20T22:00:00.000Z')
  const policy = createPolicyEngine(store)
  const runStore = createRunStore(store, { policy, now: () => clock })
  const effects = createDevEffectLedger(store, { policy, now: () => clock })
  const notifier = createMorningNotifier(store, { effectLedger: effects, policy, now: () => clock })

  notifier.configurePreferences('u1', {
    timezone: 'Asia/Tehran',
    quietStartMinute: 23 * 60,
    quietEndMinute: 7 * 60 + 30,
    channel: 'telegram',
  })

  const run1 = runStore.createRun({ ownerId: 'u1', projectSpec: { name: 'payments' }, requestId: 'mn-1', goal: 'Fix VAT', state: 'ready' })
  const run2 = runStore.createRun({ ownerId: 'u1', projectSpec: { name: 'auth' }, requestId: 'mn-2', goal: 'Fix JWT', state: 'blocked' })

  const n1 = notifier.enqueueRunNotice({
    ownerId: 'u1',
    runId: run1.id,
    projectName: 'payments',
    state: 'ready',
    outcome: 'passed',
    headlineFa: 'پچ آماده است diff --git a/secret.js sk-1234567890123456',
  })
  notifier.enqueueRunNotice({
    ownerId: 'u1',
    runId: run2.id,
    projectName: 'auth',
    state: 'blocked',
    headlineFa: 'نیاز به تأیید دامنهٔ جدید',
  })
  assert.equal(n1.heldForQuietHours, true)

  let channelDeliveries = 0
  // Flushing during quiet hours suppresses delivery:
  const nightFlush = await notifier.flushMorningDigest({
    ownerId: 'u1',
    sendChannelFn: async () => {
      channelDeliveries++
      return { messageId: 'tg-1' }
    },
  })
  assert.equal(nightFlush.flushed, false)
  assert.equal(nightFlush.suppressedByQuietHours, true)
  assert.equal(channelDeliveries, 0)

  // Advance to 08:05 Asia/Tehran = 04:35 UTC -> outside quiet hours!
  clock = Date.parse('2026-12-21T04:35:00.000Z')
  const morningFlush1 = await notifier.flushMorningDigest({
    ownerId: 'u1',
    windowKey: '2026-12-21-morning',
    sendChannelFn: async () => {
      channelDeliveries++
      return { messageId: 'tg-morning-1' }
    },
  })
  const morningFlushDup = await notifier.flushMorningDigest({
    ownerId: 'u1',
    windowKey: '2026-12-21-morning',
    sendChannelFn: async () => {
      channelDeliveries++
      return { messageId: 'tg-morning-2' }
    },
  })

  assert.equal(morningFlush1.flushed, true)
  assert.equal(morningFlushDup.replayed, true)
  assert.equal(channelDeliveries, 1, 'channel notification must be delivered AT MOST ONCE')
  assert.equal(morningFlush1.card.items.length, 2)
  // Private diff/secret stripped, authenticated relative deep link preserved:
  assert.doesNotMatch(JSON.stringify(morningFlush1.card), /diff --git|sk-123456/)
  assert.match(morningFlush1.card.items[0].deepLink, /^\/\?app=1&view=developer&run=/)

  // Cross-user ACL: `u2` cannot read `u1`'s Morning Card (404):
  assert.throws(() => notifier.getMorningCard('u2', morningFlush1.card.id), { status: 404 })
})
