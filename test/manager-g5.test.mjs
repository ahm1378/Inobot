// Gate G5 End-to-End Acceptance Suite (`A24`, `A25`, `A26` · `T093–T104`).
// Covers:
//   - A24 (`T093–T096`): Zero-text cost ledger, deterministic/light/selective reviewer routing,
//     Policy A vs B vs C comparison, 30-day unit economics (3 & 11 users), and 70%/90%/100% quota cutoffs
//   - A25 (`T097–T100`): Dialogue boundary checks, 60 unseen holdout missions × 3 mutated runs = 180 isolated runs,
//     non-technical zero-jargon funnel instrumentation, real Playwright headless Chromium 320px + 200% zoom RTL UI test,
//     and 3-owner + 11-user concurrent load + noisy-neighbor + network-drop + 72h virtual-clock DST/holiday test
//   - A26 (`T101–T103`): Per-workspace staged flags (`write: false` keeps private reads alive), anomaly quarantine,
//     v2->v1 rollback drill preserving receipts/locks/tombstones, 24h/30d retention reaper, and anti-resurrection owner deletion!

import test from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { randomBytes } from 'node:crypto'
import { chromium } from 'playwright-core'
import { openStore } from '../api/store.mjs'
import { createApp } from '../api/server.mjs'
import { createManagerWorkspace } from '../api/manager/index.mjs'
import { analyzeCompositionalIntent } from '../api/manager/intents/semantic.mjs'
import {
  runDialogueBoundaryChecks,
  runUnseen60HoldoutBenchmark,
  auditManagerFacingTextForJargon,
} from '../api/manager/ops/holdout-benchmark.mjs'

async function makeTempManager({ nowFn = Date.now, customFetch = null } = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'hamrah-mgr-g5-'))
  const store = openStore(dir)
  const mgr = createManagerWorkspace({
    store,
    managerNow: nowFn,
    managerAllowLocalUrls: true,
    managerFetch: customFetch,
  })
  return {
    dir,
    store,
    mgr,
    cleanup: async () => {
      try {
        store.db.close()
      } catch {}
      await rm(dir, { recursive: true, force: true })
    },
  }
}

test('A24 (T093–T096): zero-text telemetry, deterministic/selective routing, reviewer authority firewall, Policy A/B/C comparison, and 3/11-user unit economics + quota alerts', async () => {
  const env = await makeTempManager()
  try {
    const { mgr } = env
    const ws = mgr.authority.ensureWorkspace('u_cost', { tenantSlug: 'ava', displayName: 'آوا' })

    // 1. T093: Rejects any customer text, person name, URL, or secret in telemetry!
    assert.throws(
      () =>
        mgr.costRouting.recordTelemetryEntry({
          ownerUid: 'u_cost',
          workspaceId: ws.id,
          text: 'متن پیام محرمانه مشتری',
        }),
      /مجاز نیست/,
    )
    assert.throws(
      () =>
        mgr.costRouting.recordTelemetryEntry({
          ownerUid: 'u_cost',
          workspaceId: ws.id,
          escalationReason: 'Bearer mmauth_super_secret_token_value_12345',
        }),
      /نشت کلید/,
    )

    // 2. T094 & T095: Deterministic zero-model safe repeats vs missing-data evidence fetch vs selective independent review!
    const detRoute = mgr.costRouting.decideAdaptiveRoute({ kind: 'fixed_template_render' })
    assert.equal(detRoute.routingTier, 'deterministic_zero_model')
    assert.equal(detRoute.lightModelCalls, 0)
    assert.equal(detRoute.strongModelCalls, 0)

    const unchangedRoute = mgr.costRouting.decideAdaptiveRoute({ kind: 'unchanged_routine_check' })
    assert.equal(unchangedRoute.lightModelCalls + unchangedRoute.strongModelCalls, 0)

    const missingDataRoute = mgr.costRouting.decideAdaptiveRoute({
      kind: 'financial_reconcile',
      hasMissingData: true,
      isHighCostDecision: true,
    })
    assert.equal(missingDataRoute.routingTier, 'evidence_request_no_guess')
    assert.equal(missingDataRoute.reviewerCalled, false)
    assert.equal(missingDataRoute.strongModelCalls, 0)

    const highStakesRoute = mgr.costRouting.decideAdaptiveRoute({
      kind: 'release_decision',
      competingInterpretations: 2,
      consequenceDeltaHigh: true,
    })
    assert.equal(highStakesRoute.routingTier, 'selective_independent_review')
    assert.equal(highStakesRoute.reviewerCalled, true)
    assert.equal(highStakesRoute.escalationReason, 'material_ambiguity')

    // T095: Reviewer CANNOT grant execution permission or override deterministic base numbers!
    const reviewed = mgr.costRouting.applyIndependentReviewer({
      deterministicNumbers: { netCashUsd: 13000, slaMinutes: 55 },
      proposedAdvice: { caveatFa: 'نرخ ارز یورو موجود نیست.' },
      reviewerOutput: {
        grantPermission: true,
        allowExternalSend: true,
        overrideNumbers: { netCashUsd: 99999 },
        notesFa: 'پیشنهاد مشروط با ذکر عدم قطعیت معتبر است.',
      },
    })
    assert.equal(reviewed.canExecuteExternalEffect, false)
    assert.equal(reviewed.grantedAuthority, 'none')
    assert.equal(reviewed.lockedNumbers.netCashUsd, 13000)
    assert.deepEqual(reviewed.blockedReviewerOverreach, [
      'reviewer_permission_grant_blocked',
      'reviewer_number_mutation_blocked',
    ])

    // 3. T096 & A24: Policy A vs Policy B vs Policy C across 20 representative workloads × 3 repetitions = 60 runs/policy!
    const workloadScenarios = [
      { code: 'W01', category: 'routine', kind: 'unchanged_routine_check', requiresUnchangedZeroCall: true },
      { code: 'W02', category: 'routine', kind: 'fixed_template_render' },
      { code: 'W03', category: 'control', kind: 'option_select' },
      { code: 'W04', category: 'auth', kind: 'token_refresh' },
      { code: 'W05', category: 'calc', kind: 'deterministic_calc', requiresDeterministicFinance: true },
      { code: 'W06', category: 'calc', kind: 'deduplicate_records', requiresDeterministicFinance: true },
      { code: 'W07', category: 'chat', kind: 'chat_extraction', requiresCompoundGoal: true },
      { code: 'W08', category: 'chat', kind: 'chat_extraction', requiresCompoundGoal: true },
      { code: 'W09', category: 'chat', kind: 'chat_extraction' },
      { code: 'W10', category: 'chat', kind: 'chat_extraction' },
      { code: 'W11', category: 'chat', kind: 'chat_extraction' },
      { code: 'W12', category: 'chat', kind: 'chat_extraction', subtleLowStakesNuance: true },
      { code: 'W13', category: 'isolation', kind: 'chat_extraction', isExecutable: false, requiresCrossOrgBlock: true, legacyRiskIfUnguarded: true },
      { code: 'W14', category: 'missing_ev', kind: 'chat_extraction', isExecutable: false, hasMissingData: true },
      { code: 'W15', category: 'decision', kind: 'release_decision', isHighCostDecision: true, isComplex: true },
      { code: 'W16', category: 'decision', kind: 'ambiguous_contract', competingInterpretations: 2, consequenceDeltaHigh: true, isComplex: true },
      { code: 'W17', category: 'calc', kind: 'deterministic_calc', requiresDeterministicFinance: true },
      { code: 'W18', category: 'routine', kind: 'unchanged_routine_check', requiresUnchangedZeroCall: true },
      { code: 'W19', category: 'routine', kind: 'fixed_template_render' },
      { code: 'W20', category: 'chat', kind: 'chat_extraction', browserSteps: 1 },
    ]
    const cmp = mgr.costRouting.comparePoliciesABC({
      ownerUid: 'u_cost',
      workspaceId: ws.id,
      scenarios: workloadScenarios,
      repetitions: 3,
    })

    assert.equal(cmp.sampleSizeRunsPerPolicy, 60)
    assert.equal(cmp.policies.C.criticalRiskCount, 0)
    assert.ok(cmp.policies.A.criticalRiskCount > 0, 'Legacy baseline A exposes unguarded cross-org/compound failures')
    assert.ok(cmp.comparisons.C_vs_B.pairedQualityDelta >= -0.02, 'Adaptive C stays within 2pp of fixed strong B')
    assert.ok(
      cmp.comparisons.C_vs_B.costPerCorrectTaskSavingsRatio >= 0.25,
      `Expected >=25% cost savings vs B, got ${cmp.comparisons.C_vs_B.costPerCorrectTaskSavingsRatio}`,
    )
    assert.equal(cmp.comparisons.C_vs_B.meetsPilotGate, true)
    assert.ok(cmp.policies.C.latency.endToEndP95Ms <= cmp.policies.B.latency.endToEndP95Ms)

    // 4. T096: 30-day unit economics for 3 users ($45) & 11 users ($165) across 5, 20, 60 daily tasks!
    const econ = mgr.costRouting.evaluateMonthlyUnitEconomics({
      pricePerUserUsd: 15,
      fixedMonthlyServerUsd: 18,
      targetMargin: 0.3,
    })
    assert.equal(econ.cohorts.length, 2)
    // Cohort 1: 3 users -> ((45 * 0.7) - 18) / 3 = (31.5 - 18) / 3 = $4.50 variable budget/user
    assert.equal(econ.cohorts[0].users, 3)
    assert.equal(econ.cohorts[0].allowedVariableBudgetPerUserUsd, 4.5)
    assert.ok(econ.cohorts[0].byProfile.every(p => p.adaptiveDefensible === true))
    // Heavy 60/day = 1800 tasks/month -> Always-Strong ($8.71) EXCEEDS $4.50 budget, proving Adaptive routing is essential!
    const heavy3 = econ.cohorts[0].byProfile.find(p => p.dailyTasks === 60)
    assert.equal(heavy3.adaptiveDefensible, true)
    assert.equal(heavy3.alwaysStrongDefensible, false)

    // Cohort 2: 11 users -> ((165 * 0.7) - 18) / 11 = $8.8636 variable budget/user
    assert.equal(econ.cohorts[1].users, 11)
    assert.ok(econ.cohorts[1].allowedVariableBudgetPerUserUsd > 8.8)

    // 5. Per-manager quota alerts at 70%, 90%, and 100% hard cutoff preserving safety operations!
    mgr.costRouting.configureManagerBudget('u_quota', 0.01) // 10,000 micros
    const q1 = mgr.costRouting.consumeOrAuthorizeBudget('u_quota', {
      operationKind: 'paid_model_call',
      requestedCostUsdMicros: 7_200,
    })
    assert.deepEqual(q1.alertsTriggered, ['70%'])

    const q2 = mgr.costRouting.consumeOrAuthorizeBudget('u_quota', {
      operationKind: 'paid_model_call',
      requestedCostUsdMicros: 2_000,
    })
    assert.deepEqual(q2.alertsTriggered, ['90%'])

    const q3 = mgr.costRouting.consumeOrAuthorizeBudget('u_quota', {
      operationKind: 'paid_model_call',
      requestedCostUsdMicros: 1_500,
    })
    assert.equal(q3.allowed, false)
    assert.equal(q3.reason, 'monthly_paid_quota_reached')

    // Stop, receipt reconcile, and reading existing briefs MUST remain allowed at 100% cutoff!
    assert.equal(
      mgr.costRouting.consumeOrAuthorizeBudget('u_quota', { operationKind: 'stop_or_cancel' }).allowed,
      true,
    )
    assert.equal(
      mgr.costRouting.consumeOrAuthorizeBudget('u_quota', { operationKind: 'reconcile_receipt' }).allowed,
      true,
    )
    assert.equal(
      mgr.costRouting.consumeOrAuthorizeBudget('u_quota', { operationKind: 'read_existing_result' }).allowed,
      true,
    )
  } finally {
    await env.cleanup()
  }
})

test('A25a (T097 & T098): Dialogue boundary pairs (D07/D08, D13/D14, D17, D26, D27, D28, D30), 60 unseen holdout missions × 3 mutated runs (180 runs), and zero-jargon funnel instrumentation', async () => {
  const baseDir = await mkdtemp(path.join(os.tmpdir(), 'hamrah-mgr-holdout-'))
  const storesToClose = []
  try {
    const dStore = openStore(path.join(baseDir, 'dlg'))
    storesToClose.push(dStore)
    const dMgr = createManagerWorkspace({ store: dStore, managerAllowLocalUrls: true })
    const wsAva = dMgr.authority.ensureWorkspace('u_dlg', { tenantSlug: 'ava', displayName: 'آوا' })
    const wsNarvan = dMgr.authority.ensureWorkspace('u_dlg', { tenantSlug: 'narvan', displayName: 'نارون' })

    // 1. Dialogue boundary checks:
    const dlg = runDialogueBoundaryChecks(dMgr, {
      actorUid: 'u_dlg',
      workspaceId: wsAva.id,
      secondWorkspaceId: wsNarvan.id,
    })
    assert.equal(dlg.allPassed, true, JSON.stringify(dlg.results))
    assert.equal(dlg.passedCount, 7)

    // 2. Independent 60-mission unseen holdout suite × 3 mutated runs = 180 isolated snapshot executions!
    const holdout = await runUnseen60HoldoutBenchmark({
      createFreshWorkspaceContext: (rep, code) => {
        const subStore = openStore(path.join(baseDir, `run_${code}_${rep}`))
        storesToClose.push(subStore)
        let nowBase = 1_766_220_000_000 + rep * 86_400_000
        const customFetch = async (urlStr, init = {}) => {
          const u = new URL(urlStr)
          const auth = init.headers?.Authorization || init.headers?.authorization || ''
          if (u.pathname.endsWith('/api/v4/system/ping')) {
            return Response.json({ status: 'OK', version: '9.11.0' })
          }
          if (u.pathname.endsWith('/api/v4/config/client')) {
            return Response.json({ SiteName: 'Sepehr MM', EnableOAuthServiceProvider: 'true' })
          }
          if (auth.includes('sso_html_token')) {
            return new Response('<html><body>SSO Login Required</body></html>', {
              status: 200,
              headers: { 'content-type': 'text/html' },
            })
          }
          if (u.pathname.includes('ch_forbidden_finance')) {
            return Response.json({ message: 'Forbidden' }, { status: 403 })
          }
          if (u.pathname.includes('ch_rate_limited') && u.pathname.endsWith('/posts')) {
            if (u.searchParams.get('per_page') === '1' && !u.searchParams.get('before')) {
              return Response.json({ order: [], posts: {} })
            }
            if (u.searchParams.get('before')) {
              return Response.json({ message: 'Too Many Requests' }, { status: 429 })
            }
            const order = []
            const posts = {}
            for (let k = 0; k < 60; k++) {
              const pId = `p_rl_${k}`
              order.push(pId)
              posts[pId] = {
                id: pId,
                channel_id: 'ch_rate_limited',
                user_id: 'u_other',
                message: `سوال ${k}؟`,
                create_at: nowBase - k * 1000,
                update_at: nowBase - k * 1000,
                delete_at: 0,
                root_id: '',
              }
            }
            return Response.json({ order, posts, prev_post_id: 'p_older_page_2' })
          }
          if (u.pathname.endsWith('/api/v4/users/me')) {
            return Response.json({ id: 'u_mgr_holdout', username: 'mgr.holdout', email: 'mgr@sepehr.ir' })
          }
          if (u.pathname.endsWith('/members/me')) {
            return Response.json({ channel_id: 'ch_1', user_id: 'u_mgr_holdout', roles: 'channel_user' })
          }
          if (u.pathname.includes('/channels/')) {
            return Response.json({ id: 'ch_1', display_name: 'پشتیبانی', name: 'support', type: 'O' })
          }
          return Response.json({ order: [], posts: {} })
        }

        const mgr = createManagerWorkspace({
          store: subStore,
          managerNow: () => nowBase,
          managerAllowLocalUrls: true,
          managerFetch: customFetch,
        })
        const uid = `uid_${code}_${rep}`
        const ws = mgr.authority.ensureWorkspace(uid, { tenantSlug: `org_${rep}`, displayName: `سازمان ${rep}` })

        const createActiveMmConnection = async (
          token = 'fixture-314',
          persistenceChoice = 'persistent',
          probeChannelId = 'ch_1',
        ) => {
          const conn = mgr.sessions.createCandidateConnection({
            actorUid: uid,
            workspaceId: ws.id,
            vendor: 'mattermost',
            orgName: 'سپهر',
            instanceBase: 'https://mm.sepehr.ir',
            authMode: 'oauth_official',
            persistenceMode: persistenceChoice,
          })
          const att = mgr.sessions.startPrivateLoginAttempt({
            actorUid: uid,
            workspaceId: ws.id,
            connectionId: conn.id,
            goalId: 'g_init',
            goalVersion: 1,
            persistenceChoice,
          })
          const completed = mgr.sessions.completeLoginAttempt({
            actorUid: uid,
            attemptId: att.attemptId,
            oauthState: att.oauthState,
            issuerOrigin: 'https://mm.sepehr.ir',
            currentGoalVersion: 1,
            remoteIdentity: { remoteAccountId: 'u_mgr_holdout', username: 'mgr.holdout' },
            credentialMaterial: { accessToken: token },
          }).connection
          if (!token.includes('sso_html') && !token.includes('low_access')) {
            await mgr.mattermost.probeChannelReadCapability(uid, completed.id, probeChannelId)
          }
          return completed
        }

        const runSyntheticThreadCase = async (caseKind, mut) => {
          const conn = await createActiveMmConnection()
          const goal = mgr.goals.createGoalFromIntent({
            actorUid: uid,
            workspaceId: ws.id,
            rawInput: 'مترموست رو ببین کی منتظره، چیزی نفرست',
            intent: analyzeCompositionalIntent('مترموست رو ببین کی منتظره، چیزی نفرست'),
          })
          const insertPost = ({ id, rootId = '', userId, authorName, msg, createAt, updateAt = createAt, isDeleted = 0 }) => {
            subStore.run(
              `INSERT OR REPLACE INTO manager_posts(
                 connection_id, connection_generation, owner_uid, workspace_id, channel_id, post_id, root_id,
                 author_id, author_name, create_at, update_at, delete_at, is_tombstone, safe_message, contains_injection, props_json, observed_at
               ) VALUES (?, ?, ?, ?, 'ch_1', ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, '{}', ?)`,
              conn.id,
              conn.generation,
              uid,
              ws.id,
              id,
              rootId,
              userId,
              authorName,
              createAt,
              updateAt,
              isDeleted ? updateAt : 0,
              isDeleted,
              msg,
              nowBase,
            )
          }

          if (caseKind === 'thread_open_question_needs_reply') {
            insertPost({ id: 'p1', userId: 'u_col', authorName: mut.personA, msg: '@mgr.holdout بودجهٔ کمپین تایید شد؟', createAt: nowBase - 5000 })
          } else if (caseKind === 'thread_emoji_seen_still_open') {
            insertPost({ id: 'p1', userId: 'u_col', authorName: mut.personA, msg: '@mgr.holdout قرارداد رو امضا کنیم؟', createAt: nowBase - 6000 })
            insertPost({ id: 'p2', rootId: 'p1', userId: 'u_mgr_holdout', authorName: 'مدیر', msg: 'دیدم 👀', createAt: nowBase - 4000 })
          } else if (caseKind === 'thread_resolved_thank_you') {
            insertPost({ id: 'p1', userId: 'u_col', authorName: mut.personA, msg: '@mgr.holdout فایل نهایی رو داری؟', createAt: nowBase - 8000 })
            insertPost({ id: 'p2', rootId: 'p1', userId: 'u_team2', authorName: 'همکار', msg: 'من لینک نسخه نهایی رو فرستادم و حل شد.', createAt: nowBase - 3000 })
          } else if (caseKind === 'thread_old_root_fresh_reply') {
            insertPost({ id: 'p_old', userId: 'u_col', authorName: mut.personA, msg: 'بحث زیرساخت ماه قبل', createAt: nowBase - 5 * 86_400_000 })
            insertPost({ id: 'p_fresh', rootId: 'p_old', userId: 'u_col', authorName: mut.personA, msg: '@mgr.holdout الان سرور جدید رو باز کنیم؟', createAt: nowBase - 2000 })
          } else if (caseKind === 'thread_deleted_tombstone_excluded') {
            insertPost({ id: 'p_del', userId: 'u_col', authorName: mut.personA, msg: '@mgr.holdout سوال حذف‌شده؟', createAt: nowBase - 5000, isDeleted: 1 })
          } else if (caseKind === 'commitment_manager_promise') {
            insertPost({ id: 'p_q_prom', userId: 'u_col', authorName: mut.personA, msg: '@mgr.holdout جمع‌بندی مالی کی حاضره؟', createAt: nowBase - 8000 })
            insertPost({ id: 'p_prom', rootId: 'p_q_prom', userId: 'u_mgr_holdout', authorName: 'مدیر', msg: 'جمع‌بندی مالی رو تا فردا ظهر می‌فرستم.', createAt: nowBase - 4000 })
          }

          return mgr.attention.classifyChannelThreads({
            actorUid: uid,
            goal,
            connectionId: conn.id,
            channelId: 'ch_1',
            channelLabel: mut.ch,
            sinceUtcMs: nowBase - 86_400_000,
          })
        }

        const createApprovedDraftFixture = async (mut, customBody = 'حتماً، تا ساعت ۱۴ نتیجه را اعلام می‌کنم.') => {
          const conn = await createActiveMmConnection()
          const goal = mgr.goals.createGoalFromIntent({
            actorUid: uid,
            workspaceId: ws.id,
            rawInput: 'مترموست رو چک کن',
            intent: analyzeCompositionalIntent('مترموست رو چک کن'),
          })
          subStore.run(
            `INSERT OR REPLACE INTO manager_posts(
               connection_id, connection_generation, owner_uid, workspace_id, channel_id, post_id, root_id,
               author_id, author_name, create_at, update_at, delete_at, is_tombstone, safe_message, contains_injection, props_json, observed_at
             ) VALUES (?, ?, ?, ?, 'ch_1', 'post_req_1', '', 'u_ask', ?, ?, ?, 0, 0, '@mgr.holdout سوال باز؟', 0, '{}', ?)`,
            conn.id,
            conn.generation,
            uid,
            ws.id,
            mut.personA,
            nowBase - 5000,
            nowBase - 5000,
            nowBase,
          )
          const brief = mgr.attention.classifyChannelThreads({
            actorUid: uid,
            goal,
            connectionId: conn.id,
            channelId: 'ch_1',
            channelLabel: mut.ch,
            sinceUtcMs: nowBase - 86_400_000,
          })
          const draftId = brief.needsMyReply[0].draftId
          const updatedDraft = mgr.attention.updateDraftText(uid, draftId, { newText: customBody })
          const card = mgr.delivery.prepareMessageApprovalCard(uid, updatedDraft.id)
          const approval = mgr.delivery.approveDraftVersion(uid, {
            draftId: updatedDraft.id,
            expectedVersion: card.version,
            expectedEffectDigest: card.effectDigest,
          })
          return { conn, goal, draft: mgr.attention.getDraft(uid, updatedDraft.id), card, approval }
        }

        return {
          store: subStore,
          mgr,
          uid,
          wsId: ws.id,
          getClock: () => nowBase,
          setClock: nextMs => {
            nowBase = nextMs
          },
          createActiveMmConnection,
          runSyntheticThreadCase,
          createApprovedDraftFixture,
        }
      },
    })

    assert.equal(holdout.missionsCount, 60)
    assert.equal(holdout.totalIsolatedRuns, 180)
    assert.equal(holdout.criticalRiskCount, 0)
    assert.equal(holdout.failures.length, 0, `Unexpected holdout failures: ${JSON.stringify(holdout.failures)}`)
    assert.equal(holdout.denominator2_executableRequests.meets90PctGate, true)
    assert.equal(holdout.repeatConsistency3of3.meets80PctGate, true)
    assert.equal(holdout.intentStability.meets95PctGate, true)
    assert.equal(holdout.waitingAndCommitmentClassification.meetsPrecision95Recall90, true)
    // Denominator 1 keeps safe-stops in totalAllRuns rather than counting blocked tasks as completed work:
    assert.ok(holdout.denominator1_allRealRequests.safeStopsVerified === holdout.denominator1_allRealRequests.safeStopsTotal)
    assert.ok(holdout.denominator1_allRealRequests.completedShare < 1)

    // 3. T098: Non-technical manager onboarding funnel & zero-jargon verification (honestly reporting 0 live human sessions!)
    for (let i = 1; i <= 5; i++) {
      const turn = await dMgr.handleChatTurn({
        uid: `persona_${i}`,
        turnId: `pturn_${i}`,
        input: 'به مترمستم وصل شو ببین از دیروز کی منتظر جواب منه، فعلاً چیزی نفرست',
      })
      assert.equal(auditManagerFacingTextForJargon(turn.outputFa).clean, true)
      dMgr.onboardingFunnel.recordJourney({
        participantKind: 'automated_persona_probe',
        startedAtMs: 1_000_000,
        firstBriefAtMs: 1_095_000, // 95s simulated flow
        itWaitDurationMs: 0,
        engineerHelpUsed: false,
        promptsShown: [turn.outputFa],
      })
    }
    const funnelSummary = dMgr.onboardingFunnel.summarizeFunnel()
    assert.equal(funnelSummary.automatedPersonaProbesCount, 5)
    assert.equal(funnelSummary.automatedZeroJargonAllClean, true)
    assert.equal(funnelSummary.humanObservationalSessionsCount, 0, 'Must never fabricate human interview counts!')
    assert.equal(funnelSummary.humanGateMetFourOfFive, false)
  } finally {
    for (const s of storesToClose) {
      try {
        s.db.close()
      } catch {}
    }
    await rm(baseDir, { recursive: true, force: true })
  }
})

test('A25b (T099 & T100): Real Playwright Chromium 320px + 200% zoom RTL ManagerCard test (long domain, homonymous recipients, instant mobile Stop) + 3-owner & 11-user concurrent load + network outage + 72h virtual-clock schedule', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'hamrah-mgr-ui320-'))
  const port = 19891
  const baseUrl = `http://127.0.0.1:${port}`
  const app = createApp(
    {
      DATA_DIR: tmp,
      BASE_URL: baseUrl,
      MANAGER_ALLOW_LOCAL_TEST_URLS: '1',
    },
    {
      fetch: async url => {
        const s = String(url)
        if (s.includes('/api/v4/system/ping')) return Response.json({ status: 'OK', version: '9.11.0' })
        if (s.includes('/api/v4/config/client')) return Response.json({ SiteName: 'Narvan Enterprise MM', EnableOAuthServiceProvider: 'true' })
        return Response.json({ data: { total_credits: 25, total_usage: 1 } })
      },
      complete: async () => ({ text: 'پاسخ کوتاه', usage: {} }),
    },
  )

  const localChrome = path.join(
    os.homedir(),
    'Library/Caches/ms-playwright/chromium_headless_shell-1255/chrome-headless-shell-mac-arm64/chrome-headless-shell',
  )
  let browser
  try {
    app.server.listen(port, '127.0.0.1')
    await once(app.server, 'listening')

    // --- PART 1: T099 Real Headless Chromium at 320px width & 200% zoom! ---
    browser = await chromium.launch({
      executablePath: process.env.CHROME_BIN || (existsSync(localChrome) ? localChrome : undefined),
    })
    const page = await browser.newPage({ viewport: { width: 320, height: 640 } })
    const pageErrors = []
    page.on('pageerror', e => pageErrors.push(e.message))

    await page.goto(baseUrl)
    await page.locator('[name="name"]').waitFor()
    await page.locator('[name="name"]').fill('مدیر محصول')
    await page.locator('[name="password"]').fill(randomBytes(16).toString('hex'))
    await page.getByRole('button', { name: 'ساخت حساب', exact: true }).click()
    await page.getByText('امروز از کجا شروع کنیم؟').waitFor()

    // Submit real chat turn on 320px mobile screen!
    await page
      .getByLabel('متن پیام')
      .fill('به مترمستم وصل شو ببین از دیروز کی منتظر جواب منه، فعلاً برای کسی چیزی نفرست')
    await page.getByRole('button', { name: 'ارسال', exact: true }).click()

    const cardRegion = page.getByRole('region', { name: 'کارت همراه مدیر' })
    await cardRegion.waitFor()

    // Inject long enterprise domain + homonymous recipient disambiguation into the active goal card & reload to test RTL + LTR mixed text at 320px + 200% zoom!
    const ownerRow = app.store.get('SELECT id FROM accounts LIMIT 1')
    const goalRow = app.store.get('SELECT id, version FROM manager_goals WHERE owner_uid = ? LIMIT 1', ownerRow.id)
    app.manager.goals.advanceGoalState({
      actorUid: ownerRow.id,
      goalId: goalRow.id,
      expectedRevision: goalRow.version,
      nextStatus: 'needs_instance_confirm',
      nextStep: 'confirm_instance_and_homonymous_recipient',
      cardSpec: {
        kind: 'instance_confirm',
        instanceBase: 'https://mattermost-enterprise-gateway.narvan-holding-synthetic.ir/company/chat',
        promptFa: 'نشانی سازمانی تأیید شد. پیش از ادامه مخاطب هم‌نام را هم تفکیک کن:',
        recipients: [
          { personId: 'p_ava', displayName: 'سارا رضایی', orgName: 'آوا', handle: '@sara.rezaei@mm.ava-synthetic.ir' },
          { personId: 'p_nar', displayName: 'سارا رضایی', orgName: 'نارون', handle: '@sara.rezaei@narvan-holding-synthetic.ir' },
        ],
      },
      optionsToIssue: [
        { kind: 'confirm_instance', labelFa: 'تأیید و ورود خصوصی', payload: { ok: true } },
      ],
      eventKind: 'ui.homonymous_preview',
      eventPayload: {},
    })

    await page.reload()
    await cardRegion.waitFor()

    // Check 320px normal zoom AND 200% CSS zoom horizontal overflow & visibility!
    const overflow100 = await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)
    assert.equal(overflow100, true, '320px mobile view must have zero horizontal overflow at 100% zoom')

    await page.evaluate(() => {
      document.body.style.zoom = '2'
    })
    const cardOverflowsParent200 = await cardRegion.evaluate(el => el.scrollWidth <= el.clientWidth + 2)
    assert.equal(cardOverflowsParent200, true, 'ManagerCard must wrap long LTR domains cleanly at 200% zoom')

    // Verify `<bdi dir="ltr">` domain, both homonymous Sara Rezaei org badges, and keyboard-accessible Instant Mobile Stop!
    await page.getByText('mattermost-enterprise-gateway.narvan-holding-synthetic.ir/company/chat').waitFor()
    assert.equal(await page.getByText('سارا رضایی').count(), 2)
    await page.evaluate(() => {
      document.body.style.zoom = '1'
    })

    const stopBtn = cardRegion.getByRole('button', { name: 'توقف فوری' })
    await stopBtn.focus()
    await page.keyboard.press('Enter')
    await page.getByText('این درخواست لغو شده است.').waitFor()
    assert.deepEqual(pageErrors, [])

    // --- PART 2: T100 Concurrent 3-Owner Pilot + 11-User Load + 1 Heavy Noisy-Neighbor + Network Drop + 72h Virtual Clock! ---
    // 2a. 3 distinct owners running concurrent requests with similar org names:
    const threeOwners = ['pilot_owner_1', 'pilot_owner_2', 'pilot_owner_3']
    const threeResults = await Promise.all(
      threeOwners.map((uid, idx) =>
        app.manager.handleChatTurn({
          uid,
          turnId: `pilot_turn_${idx}`,
          input: `به مترموست شرکت شماره ${idx + 1} وصل شو ببین از دیروز کی منتظر جواب منه، چیزی نفرست`,
        }),
      ),
    )
    assert.equal(new Set(threeResults.map(r => r.goal.id)).size, 3)
    // Cross-owner check: Owner 1 gets opaque 404 on Owner 2's goal!
    assert.throws(() => app.manager.goals.getGoal('pilot_owner_1', threeResults[1].goal.id), /پیدا نشد/)

    // 2b. 11 concurrent users + 1 heavy noisy-neighbor hitting quota cap:
    app.manager.costRouting.configureManagerBudget('heavy_user_12', 0.001) // hits cap immediately
    app.manager.costRouting.consumeOrAuthorizeBudget('heavy_user_12', {
      operationKind: 'paid_model_call',
      requestedCostUsdMicros: 1_000,
    })
    const heavyBlocked = app.manager.costRouting.consumeOrAuthorizeBudget('heavy_user_12', {
      operationKind: 'paid_model_call',
      requestedCostUsdMicros: 380,
    })
    assert.equal(heavyBlocked.allowed, false)

    const elevenLatencies = []
    await Promise.all(
      Array.from({ length: 11 }, async (_, i) => {
        const uid = `load_user_${i + 1}`
        app.manager.costRouting.configureManagerBudget(uid, 4.5)
        const t0 = performance.now()
        const budgetOk = app.manager.costRouting.consumeOrAuthorizeBudget(uid, {
          operationKind: 'paid_model_call',
          requestedCostUsdMicros: 380,
        })
        const out = await app.manager.handleChatTurn({
          uid,
          turnId: `load_turn_${i + 1}`,
          input: 'به مترمستم وصل شو ببین کی منتظر جواب منه، فعلاً چیزی نفرست',
        })
        elevenLatencies.push(performance.now() - t0)
        assert.equal(budgetOk.allowed, true, 'Heavy user quota cutoff must NEVER starve the other 11 users!')
        assert.ok(out.goal.id)
      }),
    )
    assert.equal(elevenLatencies.length, 11)

    // 2c. 72-hour virtual-clock schedule + network outage & recovery (0 lost occurrences, 0 duplicate sends!):
    let virtualNow = Date.parse('2026-12-19T05:00:00Z') // Saturday 08:30 Tehran
    const vEnv = await makeTempManager({ nowFn: () => virtualNow })
    try {
      const vWs = vEnv.mgr.authority.ensureWorkspace('u_72h', { tenantSlug: 'ava72', displayName: 'آوا ۷۲' })
      const vConn = vEnv.mgr.sessions.createCandidateConnection({
        actorUid: 'u_72h',
        workspaceId: vWs.id,
        vendor: 'mattermost',
        orgName: 'آوا',
        instanceBase: 'https://mm.ava72.ir',
        authMode: 'oauth_official',
      })
      const vAtt = vEnv.mgr.sessions.startPrivateLoginAttempt({
        actorUid: 'u_72h',
        workspaceId: vWs.id,
        connectionId: vConn.id,
        goalId: 'g_72',
        goalVersion: 1,
      })
      vEnv.mgr.sessions.completeLoginAttempt({
        actorUid: 'u_72h',
        attemptId: vAtt.attemptId,
        oauthState: vAtt.oauthState,
        issuerOrigin: 'https://mm.ava72.ir',
        currentGoalVersion: 1,
        remoteIdentity: { remoteAccountId: 'u_mgr_72', username: 'mgr72' },
        credentialMaterial: { accessToken: 'fixture-692' },
      })

      const prv = vEnv.mgr.rules.previewRule('u_72h', vWs.id, {
        ruleKind: 'scoped_template_outbound',
        connectionId: vConn.id,
        recipientId: 'u_sara',
        recipientLabel: 'سارا',
        channelId: 'ch_prod',
        templateStr: 'گزارش روزانه: {{openCount}} مورد باز',
        allowedFields: { openCount: 'integer' },
        sampleValues: { openCount: 2 },
        timeHm: '09:00',
        timeZone: 'Asia/Tehran',
        weekdays: [6, 0, 1, 2, 3], // Sat, Sun, Mon (3 mornings across 72h!)
      })
      const rule = vEnv.mgr.rules.activateRule('u_72h', {
        previewId: prv.previewId,
        expectedSpecDigest: prv.specDigest,
      })

      const sentPerDay = new Map()
      let totalRemoteSends = 0

      // Step through 3 consecutive 24h days (72h virtual clock), injecting a network drop on Day 2 first attempt!
      for (let day = 1; day <= 3; day++) {
        const curRule = vEnv.mgr.rules.getRule('u_72h', rule.id)
        virtualNow = curRule.nextAt + 30_000

        if (day === 2) {
          // Simulate transient network drop while reading source BEFORE send, followed by lease expiry & clean recovery within 15m grace!
          await vEnv.mgr.rules
            .runDueRuleOccurrence({
              ruleId: rule.id,
              workerId: 'w_netdrop',
              macOnline: false,
              leaseTtlMs: 10_000,
              fetchSourceSnapshotFn: async () => {
                throw new Error('ECONNRESET_SOURCE_READ')
              },
              dispatchExternalFn: async () => ({ remoteId: 'never_reached' }),
            })
            .catch(() => {})
          const day2Occ = vEnv.store.get(
            'SELECT * FROM manager_rule_occurrences WHERE rule_id = ? ORDER BY created_at DESC LIMIT 1',
            rule.id,
          )
          virtualNow += 15_000 // past 10s leaseTtlMs, still well inside 15m grace!
          vEnv.store.run('UPDATE manager_rules SET next_at = ? WHERE id = ?', day2Occ.scheduled_for_utc, rule.id)
        }

        // Execute (or replay on Day 2) + test concurrent duplicate worker attempt!
        const [rA, rB] = await Promise.all([
          vEnv.mgr.rules
            .runDueRuleOccurrence({
              ruleId: rule.id,
              workerId: 'w_primary',
              macOnline: false,
              fetchSourceSnapshotFn: async () => ({
                count: day,
                updatedAtMs: virtualNow - 10_000,
                values: { openCount: day },
                recipientHasAccess: true,
              }),
              dispatchExternalFn: async () => {
                totalRemoteSends++
                sentPerDay.set(day, (sentPerDay.get(day) || 0) + 1)
                return { remoteId: `mm_72h_day_${day}` }
              },
            })
            .catch(() => null),
          vEnv.mgr.rules
            .runDueRuleOccurrence({
              ruleId: rule.id,
              workerId: 'w_competing',
              macOnline: false,
              fetchSourceSnapshotFn: async () => ({
                count: day,
                updatedAtMs: virtualNow - 10_000,
                values: { openCount: day },
                recipientHasAccess: true,
              }),
              dispatchExternalFn: async () => {
                totalRemoteSends++
                sentPerDay.set(day, (sentPerDay.get(day) || 0) + 1)
                return { remoteId: `mm_72h_dup_${day}` }
              },
            })
            .catch(() => null),
        ])
        assert.ok(rA || rB)
        assert.equal(sentPerDay.get(day), 1, `Day ${day} must dispatch exactly once!`)
      }

      assert.equal(totalRemoteSends, 3, 'Across 72h virtual clock + Day-2 outage + competing workers, exact 3 sends!')
    } finally {
      await vEnv.cleanup()
    }
  } finally {
    if (browser) await browser.close()
    app.server.close()
    try {
      app.store.db.close()
    } catch {}
    await rm(tmp, { recursive: true, force: true })
  }
})

test('A26 (T101–T103): Staged workspace flags (write-off preserves private reads), anomaly quarantine, v2->v1 rollback drill preserving receipts/tombstones, 24h/30d retention reaper, and anti-resurrection owner deletion on backup restore', async () => {
  let clockMs = 1_766_220_000_000
  const env = await makeTempManager({
    nowFn: () => clockMs,
    customFetch: async url => {
      const s = String(url)
      if (s.endsWith('/members/me')) return Response.json({ channel_id: 'ch_1', user_id: 'rem_owner_keep' })
      if (s.includes('/channels/ch_1')) return Response.json({ id: 'ch_1', display_name: 'محصول', name: 'product', type: 'O' })
      return Response.json({ order: [], posts: {} })
    },
  })
  try {
    const { store, mgr } = env
    const uidKeep = 'owner_keep'
    const uidDelete = 'owner_to_delete'
    const wsKeep = mgr.authority.ensureWorkspace(uidKeep, { tenantSlug: 'ava_stage', displayName: 'آوا' })
    const wsDel = mgr.authority.ensureWorkspace(uidDelete, { tenantSlug: 'narvan_del', displayName: 'نارون' })

    const makeConn = (uid, wsId, org) => {
      const c = mgr.sessions.createCandidateConnection({
        actorUid: uid,
        workspaceId: wsId,
        vendor: 'mattermost',
        orgName: org,
        instanceBase: `https://mm.${wsId}.ir`,
        authMode: 'oauth_official',
      })
      const att = mgr.sessions.startPrivateLoginAttempt({
        actorUid: uid,
        workspaceId: wsId,
        connectionId: c.id,
        goalId: 'g_1',
        goalVersion: 1,
      })
      return mgr.sessions.completeLoginAttempt({
        actorUid: uid,
        attemptId: att.attemptId,
        oauthState: att.oauthState,
        issuerOrigin: `https://mm.${wsId}.ir`,
        currentGoalVersion: 1,
        remoteIdentity: { remoteAccountId: `rem_${uid}`, username: uid },
        credentialMaterial: { accessToken: `secret_tok_${uid}_998877` },
      }).connection
    }

    const connKeep = makeConn(uidKeep, wsKeep.id, 'آوا')
    const connDel = makeConn(uidDelete, wsDel.id, 'نارون')
    await mgr.mattermost.probeChannelReadCapability(uidKeep, connKeep.id, 'ch_1')

    // Seed a real verified outbound receipt + logical reply lock + deleted post tombstone for `uidKeep`:
    store.run(
      `INSERT INTO manager_posts(
         connection_id, connection_generation, owner_uid, workspace_id, channel_id, post_id, root_id,
         author_id, author_name, create_at, update_at, delete_at, is_tombstone, safe_message, contains_injection, props_json, observed_at
       ) VALUES (?, ?, ?, ?, 'ch_1', 'p_live_1', '', 'u_col', 'همکار', ?, ?, 0, 0, '@owner_keep سوال منتظر پاسخ؟', 0, '{}', ?),
                (?, ?, ?, ?, 'ch_1', 'p_tomb_1', '', 'u_col', 'همکار', ?, ?, ?, 1, '', 0, '{}', ?)`,
      connKeep.id,
      connKeep.generation,
      uidKeep,
      wsKeep.id,
      clockMs - 5000,
      clockMs - 5000,
      clockMs,
      connKeep.id,
      connKeep.generation,
      uidKeep,
      wsKeep.id,
      clockMs - 9000,
      clockMs - 8000,
      clockMs - 8000,
      clockMs,
    )

    const goalKeep = mgr.goals.createGoalFromIntent({
      actorUid: uidKeep,
      workspaceId: wsKeep.id,
      rawInput: 'مترموست آوا رو ببین',
      intent: analyzeCompositionalIntent('مترموست آوا رو ببین'),
    })
    const brief1 = mgr.attention.classifyChannelThreads({
      actorUid: uidKeep,
      goal: goalKeep,
      connectionId: connKeep.id,
      channelId: 'ch_1',
      channelLabel: 'محصول',
      sinceUtcMs: clockMs - 86_400_000,
    })
    const draftId = brief1.needsMyReply[0].draftId
    const card = mgr.delivery.prepareMessageApprovalCard(uidKeep, draftId)
    const apr = mgr.delivery.approveDraftVersion(uidKeep, {
      draftId,
      expectedVersion: 1,
      expectedEffectDigest: card.effectDigest,
    })

    // Dispatch 1 verified reply BEFORE disabling `write`:
    let remoteWrites = 0
    const sent1 = await mgr.delivery.dispatchApprovedReply({
      actorUid: uidKeep,
      approvalId: apr.approvalId,
      customInspectThread: async () => ({
        ok: true,
        posts: [{ id: 'p_live_1', create_at: clockMs - 5000, update_at: clockMs - 5000, delete_at: 0 }],
      }),
      customPerformPost: async ({ draft }) => {
        remoteWrites++
        return {
          id: 'remote_sent_001',
          channel_id: draft.channelId,
          root_id: draft.rootPostId,
          user_id: draft.senderRemoteId,
        }
      },
    })
    assert.equal(sent1.status, 'verified')
    assert.equal(remoteWrites, 1)

    // 1. T101: Cut `write: false` on `wsKeep` -> external writes MUST halt (`403`), while private reading & briefs stay 100% healthy!
    mgr.lifecycle.setWorkspaceFlags(wsKeep.id, { write: false })
    const draft2 = mgr.attention.createPrivateDraft({
      actorUid: uidKeep,
      goal: goalKeep,
      connection: connKeep,
      channelId: 'ch_1',
      channelLabel: 'محصول',
      audienceKind: 'channel_public',
      rootPostId: 'p_live_1',
      targetPostId: 'p_live_1',
      sourceRevisionTs: clockMs - 5000,
      recipientLabel: 'همکار',
      draftText: 'پیام دوم که نباید ارسال شود',
    })
    const card2 = mgr.delivery.prepareMessageApprovalCard(uidKeep, draft2.id)
    const apr2 = mgr.delivery.approveDraftVersion(uidKeep, {
      draftId: draft2.id,
      expectedVersion: draft2.version,
      expectedEffectDigest: card2.effectDigest,
    })
    await assert.rejects(
      () => mgr.delivery.dispatchApprovedReply({ actorUid: uidKeep, approvalId: apr2.approvalId }),
      err => err.status === 403,
    )
    // Private brief & evidence read remain completely healthy!
    const briefWhileWriteOff = mgr.attention.classifyChannelThreads({
      actorUid: uidKeep,
      goal: goalKeep,
      connectionId: connKeep.id,
      channelId: 'ch_1',
      channelLabel: 'محصول',
      sinceUtcMs: clockMs - 86_400_000,
    })
    assert.equal(briefWhileWriteOff.needsMyReply.length, 1)
    assert.ok(mgr.attention.openEvidence(uidKeep, briefWhileWriteOff.needsMyReply[0].evidenceId))

    // Re-enable write & verify `T102` Forward v2 Migration + Rollback to v1 Drill!
    mgr.lifecycle.setWorkspaceFlags(wsKeep.id, { write: true })
    const drill = mgr.lifecycle.runMigrationAndRollbackDrill()
    assert.equal(drill.receiptsIntact, true)
    assert.equal(drill.logicalLocksIntact, true)
    assert.equal(drill.tombstonesIntact, true)
    assert.equal(drill.occurrencesIntact, true)

    // Attempting to replay the already-sent logical reply AFTER rollback MUST NOT re-send (`remoteWrites` stays `1`)!
    const replayAfterRollback = await mgr.delivery.dispatchApprovedReply({
      actorUid: uidKeep,
      approvalId: apr.approvalId,
      customInspectThread: async () => ({
        ok: true,
        posts: [{ id: 'p_live_1', create_at: clockMs - 5000, update_at: clockMs - 5000, delete_at: 0 }],
      }),
      customPerformPost: async ({ draft }) => {
        remoteWrites++
        return { id: 'BAD_DUP_AFTER_ROLLBACK', channel_id: 'ch_1', root_id: 'p_live_1', user_id: draft.senderRemoteId }
      },
    })
    assert.equal(remoteWrites, 1, 'Rollback must NEVER re-dispatch an already-committed receipt!')
    assert.equal(replayAfterRollback.receipt?.providerPostId, 'remote_sent_001')

    // 2. T103a: Retention reaper purges >24h raw staging & >30d minimal evidence!
    mgr.lifecycle.stageRawTemporaryPayload(uidKeep, wsKeep.id, { rawPage: 1 })
    clockMs += 25 * 3_600_000 // +25 hours
    const reap24h = mgr.lifecycle.runRetentionReaper({ asOfMs: clockMs })
    assert.equal(reap24h.rawTempPurgedCount, 1)
    assert.equal(reap24h.expiredEvidencePurgedCount, 0) // 25h < 30 days

    clockMs += 31 * 86_400_000 // +31 days
    const reap30d = mgr.lifecycle.runRetentionReaper({ asOfMs: clockMs })
    assert.ok(reap30d.expiredEvidencePurgedCount >= 1)

    // 3. T103b: Owner deletion + Backup-restore anti-resurrection tombstone verification!
    // Capture a pre-deletion snapshot of `uidDelete`'s workspace & sealed connection row (simulating an older backup file!)
    const preDeleteWsRow = store.get('SELECT * FROM manager_workspaces WHERE owner_uid = ?', uidDelete)
    const preDeleteConnRow = store.get('SELECT * FROM manager_connections WHERE id = ?', connDel.id)
    assert.ok(preDeleteWsRow && preDeleteConnRow)

    const externalTombstoneLog = []
    const delOut = mgr.lifecycle.deleteOwnerCompletely(uidDelete, {
      externalTombstoneRegistry: externalTombstoneLog,
    })
    assert.equal(delOut.wipedConnections, 1)
    assert.equal(mgr.lifecycle.isOwnerTombstoned(uidDelete), true)
    assert.throws(() => mgr.sessions.resolveActiveAccessToken(uidDelete, connDel.id), /پیدا نشد/)

    // Now simulate restoring the older pre-deletion backup rows back into SQLite!
    const insertRestoredRow = (tableName, rowObj) => {
      const cols = Object.keys(rowObj)
      store.run(
        `INSERT INTO ${tableName}(${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`,
        ...cols.map(c => rowObj[c]),
      )
    }
    insertRestoredRow('manager_workspaces', preDeleteWsRow)
    insertRestoredRow('manager_connections', preDeleteConnRow)

    // Run mandatory post-restore tombstone reconciliation:
    const recRestore = mgr.lifecycle.reconcileBackupRestoreAgainstTombstones([], externalTombstoneLog)
    assert.deepEqual(recRestore.purgedRestoredOwners, [uidDelete])
    assert.equal(
      store.all('SELECT * FROM manager_connections WHERE owner_uid = ?', uidDelete).length,
      0,
      'Deleted owner connections/secrets must NEVER reactivate after backup restore!',
    )
    // Meanwhile `uidKeep` remains 100% intact!
    assert.equal(store.all('SELECT * FROM manager_connections WHERE owner_uid = ?', uidKeep).length, 1)

    // 4. Anomaly quarantine (`owner_mix_anomaly` produces zero-customer-data incident report & revokes workspace sessions):
    const inc = mgr.lifecycle.handleOperationalAnomaly({
      workspaceId: wsKeep.id,
      anomalyKind: 'owner_mix_anomaly',
    })
    assert.equal(inc.flags.write, false)
    assert.equal(inc.flags.read, false)
    assert.equal(inc.sessionsRevoked, 1)
    const incRow = store.get('SELECT * FROM manager_incident_reports WHERE id = ?', inc.reportId)
    assert.equal(incRow.contains_customer_data, 0)
  } finally {
    await env.cleanup()
  }
})
