import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openStore } from '../api/store.mjs'
import { createPolicyEngine } from '../api/dev/policy/acl.mjs'
import { createRunStore } from '../api/dev/runs/schema.mjs'
import { createConnectionBindings } from '../api/dev/connections/bindings.mjs'
import { createConnectionProfiles } from '../api/dev/connections/profiles.mjs'
import { createCredentialBroker } from '../api/dev/connections/broker.mjs'
import { createServerAntigravityAdapter } from '../api/dev/connections/agy-adapter.mjs'
import { createApiCodingAdapter } from '../api/dev/planner/api-adapter.mjs'
import { createUsageLedger } from '../api/dev/usage/ledger.mjs'
import { createSnapshotStore } from '../api/dev/snapshots/store.mjs'
import { createSandboxManager } from '../api/dev/runtime/sandbox.mjs'
import { createRuntimeProfileManager } from '../api/dev/runtime/profiles.mjs'
import { createCheckpointManager } from '../api/dev/runs/checkpoints.mjs'
import { createArtifactExporter } from '../api/dev/git/patch-export.mjs'
import { runVerifiableCodingLoop } from '../api/dev/planner/loop.mjs'

function makeFixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dev-g2-id-'))
  const store = openStore(dir)
  t.after(() => {
    store.db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  store.run('INSERT INTO accounts(id,name) VALUES (?,?)', 'u1', 'u1')
  store.run('INSERT INTO accounts(id,name) VALUES (?,?)', 'u2', 'u2')
  const policy = createPolicyEngine(store)
  const runStore = createRunStore(store, { policy })
  const bindings = createConnectionBindings(store)
  const profiles = createConnectionProfiles(store, { policy, bindings })
  const broker = createCredentialBroker(store, { profiles })
  const usageLedger = createUsageLedger(store)
  return { dir, store, policy, runStore, bindings, profiles, broker, usageLedger }
}

test('T035 & T037 / A03, A09: two homonymous profiles with distinct subjects run on two projects without mixing, per-project defaults are independent, and full capacity queues instead of cross-account fallback', async t => {
  const { dir, store, runStore, profiles, broker } = makeFixture(t)

  // Two profiles with the SAME display label ("کاری") for `u1`, but DIFFERENT underlying subjects!
  const profWorkA = profiles.registerProfile({
    ownerId: 'u1',
    provider: 'antigravity',
    profileLabel: 'کاری',
    rawSubject: 'amir.work-a@org1.dev',
    executorScope: 'server',
  })
  const profWorkB = profiles.registerProfile({
    ownerId: 'u1',
    provider: 'antigravity',
    profileLabel: 'کاری',
    rawSubject: 'amir.work-b@org2.dev',
    executorScope: 'server',
  })
  assert.notEqual(profWorkA.id, profWorkB.id)
  assert.notEqual(profWorkA.opaqueSubject, profWorkB.opaqueSubject)

  // Mark both authenticated via probe:
  store.run("UPDATE dev_connection_profiles SET socket_up = 1, authenticated = 1, health = 'ready' WHERE id IN (?, ?)", profWorkA.id, profWorkB.id)

  const proj1 = runStore.ensureProject({ ownerId: 'u1', name: 'org1-api' })
  const proj2 = runStore.ensureProject({ ownerId: 'u1', name: 'org2-api' })

  // Independent per-project defaults:
  profiles.setProjectDefaults('u1', { projectId: proj1.id, codingAccountId: profWorkA.id })
  profiles.setProjectDefaults('u1', { projectId: proj2.id, codingAccountId: profWorkB.id })
  assert.equal(profiles.getProjectDefaults('u1', proj1.id).codingAccountId, profWorkA.id)
  assert.equal(profiles.getProjectDefaults('u1', proj2.id).codingAccountId, profWorkB.id)

  const invocations = []
  const agy = createServerAntigravityAdapter(store, {
    profiles,
    broker,
    profilesRootDir: join(dir, 'agy-homes'),
    maxConcurrentPerProfile: 1,
    rpcTransport: async ({ profileId, isolatedHome, opaqueSubject, op, payload }) => {
      if (op === 'invoke') {
        invocations.push({ profileId, isolatedHome, opaqueSubject, runId: payload.runId })
        return { ok: true, tokensIn: 400, tokensOut: 120 }
      }
      return { socketUp: true, authenticated: true, opaqueSubject }
    },
  })

  // Isolated OS homes for two profiles of the SAME user MUST differ:
  assert.notEqual(agy.isolatedHomeFor('u1', profWorkA.id), agy.isolatedHomeFor('u1', profWorkB.id))

  // Two active runs across proj1 (profWorkA) and proj2 (profWorkB) execute simultaneously without mixing!
  const resvA1 = agy.reserve('u1', profWorkA.id, { runId: 'run_org1_1' })
  const resvB1 = agy.reserve('u1', profWorkB.id, { runId: 'run_org2_1' })
  assert.equal(resvA1.queued, false)
  assert.equal(resvB1.queued, false)

  // A second concurrent request on profWorkA while slot is full goes into profWorkA's wait queue (`busy`)!
  const resvA2 = agy.reserve('u1', profWorkA.id, { runId: 'run_org1_2' })
  assert.equal(resvA2.status, 'busy')
  assert.equal(resvA2.queued, true)
  assert.equal(resvA2.queuePosition, 1)

  // Another user `u2` CANNOT reserve, inspect, or invoke `u1`'s profile:
  assert.throws(() => agy.reserve('u2', profWorkA.id, { runId: 'run_steal' }), { status: 403 })

  await agy.invoke('u1', profWorkA.id, { reservationId: resvA1.reservationId, prompt: 'fix org1' })
  await agy.invoke('u1', profWorkB.id, { reservationId: resvB1.reservationId, prompt: 'fix org2' })
  assert.equal(invocations.length, 2)
  assert.equal(invocations[0].opaqueSubject, profWorkA.opaqueSubject)
  assert.equal(invocations[1].opaqueSubject, profWorkB.opaqueSubject)
  assert.notEqual(invocations[0].isolatedHome, invocations[1].isolatedHome)
  assert.equal(agy.usage('u1', profWorkA.id).calls, 1)
})

test('T036 / A05, A09: credential broker enforces PKCE, blocks callback replay, isolates concurrent two-tenant logins, halts observation during interactive MFA, and never leaks secrets', async t => {
  const { broker } = makeFixture(t)

  // Interactive login starts for `u1` (observationPaused = true) and `u2` concurrently:
  const loginU1 = broker.beginLogin({
    ownerId: 'u1',
    provider: 'github_app',
    profileLabel: 'GitHub Personal',
    scopes: ['repo:read', 'pull_request:write'],
    interactiveBrowser: true,
  })
  const loginU2 = broker.beginLogin({
    ownerId: 'u2',
    provider: 'github_app',
    profileLabel: 'GitHub User2',
    scopes: ['repo:read'],
    interactiveBrowser: false,
  })

  // Agent screen/keystroke observation for `u1` is strictly blocked during interactive login:
  assert.equal(broker.isObservationPaused('u1'), true)
  assert.throws(() => broker.assertAgentObservationAllowed('u1'), err => err.status === 403 && err.code === 'login_observation_blackout')
  assert.equal(broker.isObservationPaused('u2'), false)

  // Cross-tenant attempt (`u2` trying to finish `u1`'s login session) fails with 404:
  await assert.rejects(
    () =>
      broker.finishLogin({
        actorUid: 'u2',
        loginId: loginU1.loginId,
        state: loginU1.state,
        code: 'oauth_code_1234',
        exchangeCodeFn: async () => ({ rawSubject: 'u2@gh', secretMaterial: { token: 'ghu_secret' } }),
      }),
    { status: 404 },
  )

  // Interrupted MFA does NOT mint a profile or leak secrets, and keeps observation paused:
  const mfaStep = await broker.finishLogin({
    actorUid: 'u1',
    loginId: loginU1.loginId,
    state: loginU1.state,
    mfaInterrupted: true,
    exchangeCodeFn: async () => {
      throw new Error('must_not_exchange_before_mfa')
    },
  })
  assert.equal(mfaStep.completed, false)
  assert.equal(mfaStep.status, 'mfa_required')
  assert.equal(broker.isObservationPaused('u1'), true)

  // Complete MFA + OAuth callback for `u1`:
  let verifiedPkceVerifier = ''
  const finishedU1 = await broker.finishLogin({
    actorUid: 'u1',
    loginId: loginU1.loginId,
    state: loginU1.state,
    code: 'oauth_code_valid_999',
    exchangeCodeFn: async ({ codeVerifier }) => {
      verifiedPkceVerifier = codeVerifier
      return {
        rawSubject: 'gh_user_u1_42',
        scopes: ['repo:read', 'pull_request:write'],
        secretMaterial: { accessToken: 'ghu_SUPER_SECRET_TOKEN_DO_NOT_LEAK' },
      }
    },
  })
  assert.equal(finishedU1.completed, true)
  assert.ok(verifiedPkceVerifier.length >= 32)
  assert.equal(broker.isObservationPaused('u1'), false)
  // Zero secret material in returned payload:
  assert.doesNotMatch(JSON.stringify(finishedU1), /SUPER_SECRET_TOKEN/)

  // Callback replay with the exact same code & state is rejected (409 login_callback_replay)!
  await assert.rejects(
    () =>
      broker.finishLogin({
        actorUid: 'u1',
        loginId: loginU1.loginId,
        state: loginU1.state,
        code: 'oauth_code_valid_999',
        exchangeCodeFn: async () => ({
          rawSubject: 'gh_user_u1_42',
          secretMaterial: { accessToken: 'ghu_2' },
        }),
      }),
    err => err.status === 409 && err.code === 'login_callback_replay',
  )

  // Concurrent `u2` login still completes cleanly onto `u2` without interference:
  const finishedU2 = await broker.finishLogin({
    actorUid: 'u2',
    loginId: loginU2.loginId,
    state: loginU2.state,
    code: 'oauth_code_u2_777',
    exchangeCodeFn: async () => ({
      rawSubject: 'gh_user_u2_99',
      secretMaterial: { accessToken: 'ghu_u2_tok' },
    }),
  })
  assert.equal(finishedU2.completed, true)
  assert.notEqual(finishedU1.accountId, finishedU2.accountId)
  // Vault enforces owner ACL:
  assert.throws(() => broker.openVaultCredential('u2', 'crd_nonexistent'), { status: 404 })
})

test('T038 / A07, A14: with server Antigravity completely offline, approved OpenRouter/personal API fallback enforces price & privacy caps and delivers a verified patch', async t => {
  const { dir, store, policy, runStore, profiles, broker, usageLedger } = makeFixture(t)

  // Register an Antigravity server profile that is COMPLETELY OFFLINE (`socketUp: false`):
  const offlineAgyProf = profiles.registerProfile({
    ownerId: 'u1',
    provider: 'antigravity',
    profileLabel: 'Offline Server AGY',
    rawSubject: 'u1@agy.offline',
    executorScope: 'server',
  })
  const agy = createServerAntigravityAdapter(store, {
    profiles,
    broker,
    profilesRootDir: join(dir, 'agy-off'),
    rpcTransport: async () => ({ socketUp: false, authenticated: false }),
  })

  const apiAdapter = createApiCodingAdapter({
    agyAdapter: agy,
    usageLedger,
    apiTransport: async ({ model, promptInput }) => {
      assert.equal(model, 'deepseek/deepseek-v4.1-flash')
      if (promptInput.phase === 'review') {
        return { approved: true, reason: 'API fallback patch verified.', tokensIn: 800, tokensOut: 100 }
      }
      if (promptInput.iteration === 1) {
        return {
          toolCalls: [{ tool: 'read_range', args: { path: 'tax.mjs', startLine: 1, endLine: 20 } }],
          tokensIn: 900,
          tokensOut: 150,
        }
      }
      const readObs = promptInput.recentObservations.find(o => o.kind === 'tool:read_range')
      return {
        toolCalls: [
          {
            tool: 'apply_patch',
            args: {
              path: 'tax.mjs',
              expectedSha256: readObs.result.fileSha256,
              edits: [{ before: 'amount * 0.5', after: 'amount * 0.1' }],
            },
          },
        ],
        readyToVerify: true,
        tokensIn: 1100,
        tokensOut: 180,
      }
    },
  })

  // 1. Privacy guard: `no_third_party_model` or `local_only` blocks API fallback (403):
  await assert.rejects(
    () =>
      apiAdapter.createModelDriverForRun({
        ownerId: 'u1',
        runId: 'run_priv',
        primaryAgyProfileId: offlineAgyProf.id,
        fallbackApproved: true,
        prohibitions: ['no_third_party_model'],
      }),
    { status: 403 },
  )

  // 2. Unapproved fallback is blocked (503) — NEVER silently switches accounts!
  await assert.rejects(
    () =>
      apiAdapter.createModelDriverForRun({
        ownerId: 'u1',
        runId: 'run_unapproved',
        primaryAgyProfileId: offlineAgyProf.id,
        fallbackApproved: false,
      }),
    err => err.status === 503 && err.code === 'primary_unavailable_fallback_unapproved',
  )

  // 3. Over-budget / non-tool model selection is rejected (422):
  await assert.rejects(
    () =>
      apiAdapter.createModelDriverForRun({
        ownerId: 'u1',
        runId: 'run_exp',
        requestedModelId: 'openai/gpt-5-expensive-demo',
      }),
    { status: 422 },
  )

  // 4. Approved fallback with server Antigravity completely offline solves bug & exports verified patch!
  const proj = runStore.ensureProject({ ownerId: 'u1', name: 'tax-calc' })
  const snapStore = createSnapshotStore(store, { rootDir: join(dir, 'snaps'), policy })
  const baseSnap = snapStore.createSnapshot({
    ownerId: 'u1',
    projectId: proj.id,
    baseSha: 'c'.repeat(40),
    files: {
      'package.json': JSON.stringify({ name: 'tax-calc', type: 'module', scripts: { test: 'node --test' } }),
      'tax.mjs': 'export const calcTax = amount => amount * 0.5;\n',
      'tax.test.mjs':
        "import test from 'node:test'; import assert from 'node:assert/strict'; import { calcTax } from './tax.mjs'; test('10 percent tax', () => assert.equal(calcTax(200), 20));\n",
    },
  })
  const run = runStore.createRun({
    ownerId: 'u1',
    projectId: proj.id,
    requestId: 'req-api-fb-1',
    goal: 'Fix 10% tax rate',
    state: 'running',
  })
  const runBdg = usageLedger.upsertBudget({
    ownerId: 'u1',
    scopeKind: 'run',
    scopeId: run.id,
    limits: { usd_nano: 50_000_000, model_calls: 10 },
  })

  const resolvedDriver = await apiAdapter.createModelDriverForRun({
    ownerId: 'u1',
    runId: run.id,
    primaryAgyProfileId: offlineAgyProf.id,
    fallbackApproved: true,
    apiAccountScope: 'personal_api',
  })
  assert.equal(resolvedDriver.routeUsed, 'personal_api')
  assert.equal(resolvedDriver.fallbackReason, 'agy_server_offline')

  const sandboxes = createSandboxManager({ sandboxBaseDir: join(dir, 'sbx') })
  const profileMgr = createRuntimeProfileManager({ cacheBaseDir: join(dir, 'cache') })
  const checkpoints = createCheckpointManager(store, { snapshotStore: snapStore, policy })
  const exporter = createArtifactExporter(store, {
    snapshotStore: snapStore,
    policy,
    artifactsRootDir: join(dir, 'arts'),
  })

  const sbx = sandboxes.createDisposableWorkspace({
    ownerId: 'u1',
    runId: run.id,
    snapshotStore: snapStore,
    snapshotId: baseSnap.id,
  })
  t.after(() => sbx.dispose())

  const solved = await runVerifiableCodingLoop({
    ownerId: 'u1',
    runRow: run,
    sandbox: sbx,
    profileManager: profileMgr,
    modelDriver: resolvedDriver.driver,
    baseSha: 'c'.repeat(40),
  })
  assert.equal(solved.status, 'verified')

  const finalChk = checkpoints.commitCheckpoint({
    ownerId: 'u1',
    runId: run.id,
    stage: 'verified_final',
    baseSha: 'c'.repeat(40),
    parentSnapshotId: baseSnap.id,
    files: sbx.collectWorkspaceFiles(),
  })
  const exported = await exporter.exportPatchArtifacts({
    ownerId: 'u1',
    runId: run.id,
    baseSnapshotId: baseSnap.id,
    finalSnapshotId: finalChk.snapshotId,
    verdict: solved.verdict,
  })
  assert.match(exported.patchText, /\+export const calcTax = amount => amount \* 0\.1;/)
  assert.equal(usageLedger.getBudget('u1', runBdg.id).units.model_calls.actual, 3)
  assert.ok(usageLedger.getBudget('u1', runBdg.id).units.usd_nano.actual > 0)
})
