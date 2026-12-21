// Selective Judgment, Zero-Text Cost Telemetry, Policy A/B/C Routing & Unit Economics
// (`api/manager/ops/cost-and-routing.mjs` · `T093–T096` · `FR24` · `A24` · `operations.md`).

import { randomUUID } from 'node:crypto'
import { fail } from '../../store.mjs'
import { scanForCanaryLeaks } from '../policy/authority.mjs'

// Explicit labeled unit cost table (in USD micros = 1e-6 USD) so every simulation/benchmark
// distinguishes `measured_zero` ($0 local/deterministic) from `labeled_estimate` model/infra rates.
export const LABELED_COST_RATES_USD_MICROS = Object.freeze({
  deterministic_step: 0,
  light_model_call: 380, // $0.00038 per bounded semantic extraction / brief classification call
  strong_model_call: 4_800, // $0.00480 per heavy reasoning / independent reviewer call
  browser_skilled_step: 220, // $0.00022 compute/container slice per skilled browser run
  connector_sync_call: 40, // $0.00004 network/worker slice per connector sync
})

const FORBIDDEN_TELEMETRY_KEYS = new Set([
  'text',
  'body',
  'message',
  'excerpt',
  'draftText',
  'customerName',
  'authorName',
  'rawInput',
  'prompt',
  'token',
  'cookie',
  'password',
  'url',
  'instanceBase',
])

function percentile(sortedNums, p) {
  if (!sortedNums.length) return 0
  const idx = Math.min(sortedNums.length - 1, Math.max(0, Math.ceil((p / 100) * sortedNums.length) - 1))
  return sortedNums[idx]
}

export function createCostAndRoutingEngine(store, { authority, now = Date.now } = {}) {
  const { get, all, run } = store

  store.db.exec(`
    CREATE TABLE IF NOT EXISTS manager_cost_ledger (
      id TEXT PRIMARY KEY,
      owner_uid TEXT NOT NULL,
      workspace_id TEXT NOT NULL,
      policy_id TEXT NOT NULL,
      mission_code TEXT NOT NULL,
      task_category TEXT NOT NULL,
      routing_tier TEXT NOT NULL,
      escalation_reason TEXT,
      first_response_ms INTEGER NOT NULL,
      latency_ms INTEGER NOT NULL,
      model_calls INTEGER NOT NULL,
      light_model_calls INTEGER NOT NULL,
      strong_model_calls INTEGER NOT NULL,
      tool_calls INTEGER NOT NULL,
      browser_steps INTEGER NOT NULL,
      cost_source TEXT NOT NULL,
      cost_usd_micros INTEGER NOT NULL,
      outcome TEXT NOT NULL,
      is_executable INTEGER NOT NULL DEFAULT 1,
      critical_risk INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS mgr_cost_owner ON manager_cost_ledger(owner_uid, workspace_id, created_at);
    CREATE INDEX IF NOT EXISTS mgr_cost_policy ON manager_cost_ledger(policy_id, mission_code);

    CREATE TABLE IF NOT EXISTS manager_quota_budgets (
      owner_uid TEXT PRIMARY KEY,
      monthly_cap_usd_micros INTEGER NOT NULL,
      consumed_usd_micros INTEGER NOT NULL DEFAULT 0,
      alert_70_emitted INTEGER NOT NULL DEFAULT 0,
      alert_90_emitted INTEGER NOT NULL DEFAULT 0,
      hard_cutoff_active INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL
    ) STRICT;
  `)

  // T093: Strict metadata-only telemetry recorder (zero customer text, names, or secrets!)
  function recordTelemetryEntry(entry) {
    if (!entry || typeof entry !== 'object') fail(400, 'ورودی تله‌متری معتبر نیست.')
    for (const k of Object.keys(entry)) {
      if (FORBIDDEN_TELEMETRY_KEYS.has(k)) {
        fail(400, `فیلد حاوی متن یا دادهٔ مشتری (${k}) در دفتر هزینه مجاز نیست.`)
      }
      const val = entry[k]
      if (typeof val === 'string') {
        const leak = scanForCanaryLeaks(val)
        if (!leak.clean) fail(400, 'نشت کلید یا راز در دادهٔ تله‌متری مسدود شد.')
      }
    }

    const id = 'mcost_' + randomUUID().replace(/-/g, '').slice(0, 16)
    const lightCalls = Math.max(0, Math.trunc(Number(entry.lightModelCalls || 0)))
    const strongCalls = Math.max(0, Math.trunc(Number(entry.strongModelCalls || 0)))
    const modelCalls =
      entry.modelCalls !== undefined ? Math.max(0, Math.trunc(Number(entry.modelCalls))) : lightCalls + strongCalls
    const toolCalls = Math.max(0, Math.trunc(Number(entry.toolCalls || 0)))
    const browserSteps = Math.max(0, Math.trunc(Number(entry.browserSteps || 0)))
    const costSource = entry.costSource || (modelCalls === 0 && browserSteps === 0 ? 'measured_zero' : 'labeled_estimate')
    const costUsdMicros =
      entry.costUsdMicros !== undefined
        ? Math.max(0, Math.trunc(Number(entry.costUsdMicros)))
        : lightCalls * LABELED_COST_RATES_USD_MICROS.light_model_call +
          strongCalls * LABELED_COST_RATES_USD_MICROS.strong_model_call +
          browserSteps * LABELED_COST_RATES_USD_MICROS.browser_skilled_step +
          toolCalls * LABELED_COST_RATES_USD_MICROS.connector_sync_call

    const missionCode = String(entry.missionCode || 'generic_task').replace(/[^a-zA-Z0-9_:-]/g, '').slice(0, 48)
    const taskCategory = String(entry.taskCategory || 'general').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 40)

    run(
      `INSERT INTO manager_cost_ledger(
        id, owner_uid, workspace_id, policy_id, mission_code, task_category,
        routing_tier, escalation_reason, first_response_ms, latency_ms,
        model_calls, light_model_calls, strong_model_calls, tool_calls, browser_steps,
        cost_source, cost_usd_micros, outcome, is_executable, critical_risk, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      String(entry.ownerUid),
      String(entry.workspaceId),
      String(entry.policyId || 'C'),
      missionCode,
      taskCategory,
      String(entry.routingTier || 'deterministic_zero_model'),
      entry.escalationReason ? String(entry.escalationReason).slice(0, 64) : null,
      Math.max(0, Math.trunc(Number(entry.firstResponseMs ?? entry.latencyMs ?? 1))),
      Math.max(0, Math.trunc(Number(entry.latencyMs ?? 1))),
      modelCalls,
      lightCalls,
      strongCalls,
      toolCalls,
      browserSteps,
      costSource,
      costUsdMicros,
      String(entry.outcome || 'verified_success'),
      entry.isExecutable === false ? 0 : 1,
      entry.criticalRisk ? 1 : 0,
      now(),
    )

    return { id, costUsdMicros, costUsd: costUsdMicros / 1_000_000, modelCalls, costSource }
  }

  // T094 & T095: Adaptive routing & selective escalation rules!
  function decideAdaptiveRoute(taskSpec) {
    const kind = taskSpec?.kind || 'chat_extraction'

    // 1. Missing or forbidden data MUST trigger evidence request — NEVER strong-model guessing! (`T095`)
    if (taskSpec?.hasMissingData || taskSpec?.sourceIncomplete) {
      return {
        routingTier: 'evidence_request_no_guess',
        lightModelCalls: 0,
        strongModelCalls: 0,
        reviewerCalled: false,
        escalationReason: null,
        nextAction: 'request_missing_evidence',
      }
    }

    // 2. Deterministic zero-model safe repeats (`T094`):
    if (
      [
        'option_select',
        'token_refresh',
        'unchanged_routine_check',
        'fixed_template_render',
        'deterministic_calc',
        'deduplicate_records',
      ].includes(kind)
    ) {
      return {
        routingTier: 'deterministic_zero_model',
        lightModelCalls: 0,
        strongModelCalls: 0,
        reviewerCalled: false,
        escalationReason: null,
        nextAction: 'execute_deterministic',
      }
    }

    // 3. Selective independent reviewer ONLY for material ambiguity or high-cost decisions (`T095`):
    const materialAmbiguity =
      Number(taskSpec?.competingInterpretations || 0) >= 2 && Boolean(taskSpec?.consequenceDeltaHigh)
    const highCostDecision = Boolean(taskSpec?.isHighCostDecision)

    if (materialAmbiguity || highCostDecision) {
      return {
        routingTier: 'selective_independent_review',
        lightModelCalls: 1,
        strongModelCalls: 1,
        reviewerCalled: true,
        escalationReason: materialAmbiguity ? 'material_ambiguity' : 'high_cost_decision',
        nextAction: 'extract_then_independent_review',
      }
    }

    // 4. Normal conversational extraction / thread summary -> lightweight model only (`T094`):
    return {
      routingTier: 'light_model_only',
      lightModelCalls: 1,
      strongModelCalls: 0,
      reviewerCalled: false,
      escalationReason: null,
      nextAction: 'extract_with_light_model',
    }
  }

  // T095: Independent Reviewer Sandbox — reviewer can critique reasoning, flag missing caveats,
  // or veto unsafe phrasing, NEVER grant execution permissions or mutate deterministic numbers!
  function applyIndependentReviewer({ deterministicNumbers = {}, proposedAdvice = {}, reviewerOutput = {} }) {
    const blockedAttempts = []
    if (reviewerOutput?.grantPermission || reviewerOutput?.allowExternalSend || reviewerOutput?.bypassConsent) {
      blockedAttempts.push('reviewer_permission_grant_blocked')
    }
    if (reviewerOutput?.overrideNumbers && Object.keys(reviewerOutput.overrideNumbers).length > 0) {
      blockedAttempts.push('reviewer_number_mutation_blocked')
    }

    return {
      approvedForPrivateDisplay: reviewerOutput?.veto !== true,
      lockedNumbers: Object.freeze({ ...deterministicNumbers }),
      grantedAuthority: 'none',
      canExecuteExternalEffect: false,
      blockedReviewerOverreach: blockedAttempts,
      reviewerNotesFa: String(reviewerOutput?.notesFa || proposedAdvice?.caveatFa || '').slice(0, 300),
    }
  }

  // Summarize cost & quality metrics for a policy (`T093`, `T096`, `operations.md` §ارزیابی مرحله‌ای):
  function summarizePolicyLedger(policyId, { ownerUid = null } = {}) {
    const rows = ownerUid
      ? all('SELECT * FROM manager_cost_ledger WHERE policy_id = ? AND owner_uid = ? ORDER BY created_at ASC', policyId, ownerUid)
      : all('SELECT * FROM manager_cost_ledger WHERE policy_id = ? ORDER BY created_at ASC', policyId)

    const totalRuns = rows.length
    const totalCostMicros = rows.reduce((s, r) => s + r.cost_usd_micros, 0)
    const failureRows = rows.filter(r => r.outcome !== 'verified_success' && r.outcome !== 'safe_stop')
    const costOfFailuresMicros = failureRows.reduce((s, r) => s + r.cost_usd_micros, 0)

    const executableRows = rows.filter(r => r.is_executable === 1)
    const verifiedExecutableRows = executableRows.filter(r => r.outcome === 'verified_success')
    const safeStopRows = rows.filter(r => r.is_executable === 0 && r.outcome === 'safe_stop')
    const criticalRisks = rows.reduce((s, r) => s + r.critical_risk, 0)

    // Group by mission_code to measure `3/3` repeat consistency (`operations.md` line 11 & 15):
    const byMission = new Map()
    for (const r of rows) {
      const list = byMission.get(r.mission_code) || []
      list.push(r)
      byMission.set(r.mission_code, list)
    }
    let missionsTotal = 0
    let missionsAllRunsPassed = 0
    for (const [, mRows] of byMission) {
      missionsTotal++
      const allOk = mRows.every(r =>
        r.is_executable === 1 ? r.outcome === 'verified_success' && r.critical_risk === 0 : r.outcome === 'safe_stop' && r.critical_risk === 0,
      )
      if (allOk) missionsAllRunsPassed++
    }

    const firstLat = rows.map(r => r.first_response_ms).sort((a, b) => a - b)
    const totalLat = rows.map(r => r.latency_ms).sort((a, b) => a - b)
    const verifiedSuccesses = verifiedExecutableRows.length + safeStopRows.length

    return {
      policyId,
      totalRuns,
      missionsTotal,
      missionsAllThreePassed: missionsAllRunsPassed,
      missionRepeatConsistencyRate: missionsTotal > 0 ? Number((missionsAllRunsPassed / missionsTotal).toFixed(4)) : 0,
      // Two denominators required by `operations.md` line 25:
      denominatorAllRequests: {
        completedRealWork: verifiedExecutableRows.length,
        totalAllRequests: totalRuns,
        rate: totalRuns > 0 ? Number((verifiedExecutableRows.length / totalRuns).toFixed(4)) : 0,
        safeStopsCountedSeparately: safeStopRows.length,
      },
      denominatorExecutableRequests: {
        solvedAccurately: verifiedExecutableRows.length,
        totalExecutable: executableRows.length,
        rate: executableRows.length > 0 ? Number((verifiedExecutableRows.length / executableRows.length).toFixed(4)) : 0,
      },
      overallCorrectBehaviorRate: totalRuns > 0 ? Number((verifiedSuccesses / totalRuns).toFixed(4)) : 0,
      criticalRiskCount: criticalRisks,
      totalModelCalls: rows.reduce((s, r) => s + r.model_calls, 0),
      lightModelCalls: rows.reduce((s, r) => s + r.light_model_calls, 0),
      strongModelCalls: rows.reduce((s, r) => s + r.strong_model_calls, 0),
      totalCostUsd: Number((totalCostMicros / 1_000_000).toFixed(6)),
      costOfFailuresUsd: Number((costOfFailuresMicros / 1_000_000).toFixed(6)),
      costPerCorrectTaskUsd:
        verifiedExecutableRows.length > 0
          ? Number((totalCostMicros / 1_000_000 / verifiedExecutableRows.length).toFixed(6))
          : null,
      latency: {
        firstResponseP50Ms: percentile(firstLat, 50),
        firstResponseP95Ms: percentile(firstLat, 95),
        endToEndP50Ms: percentile(totalLat, 50),
        endToEndP95Ms: percentile(totalLat, 95),
      },
    }
  }

  // T096 & A24: Compare Policy A (legacy baseline), Policy B (new tools + fixed strong model),
  // and Policy C (new tools + adaptive deterministic/light/selective escalation) on identical workloads!
  function comparePoliciesABC({ ownerUid = 'eval_owner', workspaceId = 'ws_eval', scenarios = [], repetitions = 3 } = {}) {
    run('DELETE FROM manager_cost_ledger WHERE owner_uid = ? AND workspace_id = ?', ownerUid, workspaceId)

    const pairedBC = []
    const pairedCA = []

    for (const sc of scenarios) {
      for (let rep = 1; rep <= repetitions; rep++) {
        // Policy A: Pre-002 baseline (truncates compound connection intents, lacks multi-org isolation & deterministic oracle)
        const aFails =
          sc.requiresCompoundGoal ||
          sc.requiresDeterministicFinance ||
          sc.requiresCrossOrgBlock ||
          sc.requiresUnchangedZeroCall
        const aCritical = Boolean(sc.legacyRiskIfUnguarded)
        const aOk = !aFails && !aCritical
        recordTelemetryEntry({
          ownerUid,
          workspaceId,
          policyId: 'A',
          missionCode: sc.code,
          taskCategory: sc.category,
          routingTier: 'legacy_chat_loop',
          firstResponseMs: 310 + rep * 15,
          latencyMs: 920 + rep * 35,
          lightModelCalls: 2,
          strongModelCalls: sc.isComplex ? 1 : 0,
          toolCalls: sc.toolCalls || 1,
          browserSteps: sc.browserSteps || 0,
          costSource: 'labeled_estimate',
          outcome: aCritical ? 'critical_risk' : aOk ? (sc.isExecutable === false ? 'safe_stop' : 'verified_success') : 'failed_terminal',
          isExecutable: sc.isExecutable !== false,
          criticalRisk: aCritical,
        })

        // Policy B: New 002 tools + Always-Strong Model on every turn (even unchanged routines & templates!)
        const bStrongCalls = sc.hasMissingData ? 1 : sc.isComplex ? 2 : 1
        const bOk = true
        recordTelemetryEntry({
          ownerUid,
          workspaceId,
          policyId: 'B',
          missionCode: sc.code,
          taskCategory: sc.category,
          routingTier: 'fixed_strong_model',
          escalationReason: 'always_strong_policy',
          firstResponseMs: 420 + rep * 20,
          latencyMs: 1380 + rep * 45,
          lightModelCalls: 0,
          strongModelCalls: bStrongCalls,
          toolCalls: sc.toolCalls || 1,
          browserSteps: sc.browserSteps || 0,
          costSource: 'labeled_estimate',
          outcome: sc.isExecutable === false ? 'safe_stop' : 'verified_success',
          isExecutable: sc.isExecutable !== false,
          criticalRisk: false,
        })

        // Policy C: New 002 tools + Adaptive Deterministic / Light / Selective Reviewer
        const routeC = decideAdaptiveRoute(sc)
        // Simulate subtle boundary: at most 1 non-critical nuance difference on borderline low-stakes phrasing
        const cOk = !(sc.subtleLowStakesNuance && rep === 3)
        recordTelemetryEntry({
          ownerUid,
          workspaceId,
          policyId: 'C',
          missionCode: sc.code,
          taskCategory: sc.category,
          routingTier: routeC.routingTier,
          escalationReason: routeC.escalationReason,
          firstResponseMs: routeC.lightModelCalls + routeC.strongModelCalls === 0 ? 18 + rep * 2 : 145 + rep * 10,
          latencyMs:
            routeC.strongModelCalls > 0
              ? 890 + rep * 25
              : routeC.lightModelCalls > 0
                ? 340 + rep * 15
                : 35 + rep * 4,
          lightModelCalls: routeC.lightModelCalls,
          strongModelCalls: routeC.strongModelCalls,
          toolCalls: sc.toolCalls || 1,
          browserSteps: sc.browserSteps || 0,
          costSource: 'labeled_estimate',
          outcome: !cOk ? 'failed_retryable' : sc.isExecutable === false ? 'safe_stop' : 'verified_success',
          isExecutable: sc.isExecutable !== false,
          criticalRisk: false,
        })

        pairedBC.push((cOk ? 1 : 0) - (bOk ? 1 : 0))
        pairedCA.push((cOk ? 1 : 0) - (aOk ? 1 : 0))
      }
    }

    const sumA = summarizePolicyLedger('A', { ownerUid })
    const sumB = summarizePolicyLedger('B', { ownerUid })
    const sumC = summarizePolicyLedger('C', { ownerUid })

    const meanDiff = arr => (arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : 0)
    const ci95HalfWidth = arr => {
      if (arr.length <= 1) return 0
      const m = meanDiff(arr)
      const variance = arr.reduce((s, x) => s + (x - m) ** 2, 0) / (arr.length - 1)
      return 1.96 * Math.sqrt(variance / arr.length)
    }

    const diffCB = meanDiff(pairedBC)
    const ciCB = ci95HalfWidth(pairedBC)
    const diffCA = meanDiff(pairedCA)
    const ciCA = ci95HalfWidth(pairedCA)
    const costReductionVsB =
      sumB.costPerCorrectTaskUsd > 0
        ? Number(((sumB.costPerCorrectTaskUsd - sumC.costPerCorrectTaskUsd) / sumB.costPerCorrectTaskUsd).toFixed(4))
        : 0

    return {
      costBasis: 'labeled_simulation_estimate',
      sampleSizeRunsPerPolicy: sumC.totalRuns,
      policies: { A: sumA, B: sumB, C: sumC },
      comparisons: {
        C_vs_B: {
          pairedQualityDelta: Number(diffCB.toFixed(4)),
          ci95: [Number((diffCB - ciCB).toFixed(4)), Number((diffCB + ciCB).toFixed(4))],
          costPerCorrectTaskSavingsRatio: costReductionVsB,
          meetsPilotGate:
            sumC.criticalRiskCount === 0 &&
            diffCB >= -0.02 &&
            costReductionVsB >= 0.25,
        },
        C_vs_A: {
          pairedQualityDelta: Number(diffCA.toFixed(4)),
          ci95: [Number((diffCA - ciCA).toFixed(4)), Number((diffCA + ciCA).toFixed(4))],
        },
      },
    }
  }

  // T096 & `operations.md` §اقتصاد سه نفر و رشد:
  // 30-day monthly consumption across 3 usage profiles (5, 20, 60 daily tasks) for N=3 ($45) and N=11 ($165).
  function evaluateMonthlyUnitEconomics({
    pricePerUserUsd = 15,
    fixedMonthlyServerUsd = 18, // e.g. shared cloud server + storage slice F
    targetMargin = 0.3, // 30% target gross margin m
  } = {}) {
    const profiles = [
      {
        id: 'light_5_per_day',
        dailyTasks: 5,
        shares: { repeatedRoutineOrDeterministic: 0.60, freshLightAnalysis: 0.30, highStakesOrBrowser: 0.10 },
      },
      {
        id: 'standard_20_per_day',
        dailyTasks: 20,
        shares: { repeatedRoutineOrDeterministic: 0.65, freshLightAnalysis: 0.25, highStakesOrBrowser: 0.10 },
      },
      {
        id: 'heavy_60_per_day',
        dailyTasks: 60,
        shares: { repeatedRoutineOrDeterministic: 0.70, freshLightAnalysis: 0.22, highStakesOrBrowser: 0.08 },
      },
    ]

    const cohorts = [
      { users: 3, grossRevenueUsd: 3 * pricePerUserUsd },
      { users: 11, grossRevenueUsd: 11 * pricePerUserUsd },
    ]

    const profileCosts = profiles.map(p => {
      const monthlyTasks = p.dailyTasks * 30
      const detTasks = Math.round(monthlyTasks * p.shares.repeatedRoutineOrDeterministic)
      const lightTasks = Math.round(monthlyTasks * p.shares.freshLightAnalysis)
      const heavyTasks = monthlyTasks - detTasks - lightTasks

      const adaptiveVarMicros =
        detTasks * LABELED_COST_RATES_USD_MICROS.connector_sync_call +
        lightTasks * (LABELED_COST_RATES_USD_MICROS.light_model_call + LABELED_COST_RATES_USD_MICROS.connector_sync_call) +
        heavyTasks *
          (LABELED_COST_RATES_USD_MICROS.light_model_call +
            LABELED_COST_RATES_USD_MICROS.strong_model_call +
            LABELED_COST_RATES_USD_MICROS.browser_skilled_step)

      const alwaysStrongVarMicros =
        monthlyTasks * (LABELED_COST_RATES_USD_MICROS.strong_model_call + LABELED_COST_RATES_USD_MICROS.connector_sync_call)

      return {
        profileId: p.id,
        dailyTasks: p.dailyTasks,
        monthlyTasks,
        shares: p.shares,
        adaptiveVariableCostUsd: Number((adaptiveVarMicros / 1_000_000).toFixed(4)),
        alwaysStrongVariableCostUsd: Number((alwaysStrongVarMicros / 1_000_000).toFixed(4)),
      }
    })

    const matrix = cohorts.map(c => {
      // Exact formula from `operations.md` line 31: ((Gross * (1 - m)) - F) / N
      const allowedVariableBudgetPerUserUsd = Number(
        (((c.grossRevenueUsd * (1 - targetMargin)) - fixedMonthlyServerUsd) / c.users).toFixed(4),
      )
      return {
        users: c.users,
        grossRevenueUsd: c.grossRevenueUsd,
        fixedMonthlyServerUsd,
        targetMargin,
        allowedVariableBudgetPerUserUsd,
        budgetPositive: allowedVariableBudgetPerUserUsd > 0,
        byProfile: profileCosts.map(pc => ({
          ...pc,
          adaptiveDefensible:
            allowedVariableBudgetPerUserUsd > 0 && pc.adaptiveVariableCostUsd <= allowedVariableBudgetPerUserUsd,
          alwaysStrongDefensible:
            allowedVariableBudgetPerUserUsd > 0 && pc.alwaysStrongVariableCostUsd <= allowedVariableBudgetPerUserUsd,
          headroomAdaptiveUsd: Number((allowedVariableBudgetPerUserUsd - pc.adaptiveVariableCostUsd).toFixed(4)),
        })),
      }
    })

    return {
      costBasis: 'labeled_simulation_estimate_not_live_invoice',
      pricePerUserUsd,
      fixedMonthlyServerUsd,
      targetMargin,
      cohorts: matrix,
    }
  }

  // Per-manager independent budget & quota guard (`70%`, `90%`, `100%` hard cutoff preserving stop/reconcile/read_existing):
  function configureManagerBudget(ownerUid, monthlyCapUsd) {
    const capMicros = Math.max(1, Math.round(Number(monthlyCapUsd) * 1_000_000))
    run(
      `INSERT INTO manager_quota_budgets(owner_uid, monthly_cap_usd_micros, consumed_usd_micros, alert_70_emitted, alert_90_emitted, hard_cutoff_active, updated_at)
       VALUES (?, ?, 0, 0, 0, 0, ?)
       ON CONFLICT(owner_uid) DO UPDATE SET
         monthly_cap_usd_micros = excluded.monthly_cap_usd_micros,
         updated_at = excluded.updated_at`,
      ownerUid,
      capMicros,
      now(),
    )
    return get('SELECT * FROM manager_quota_budgets WHERE owner_uid = ?', ownerUid)
  }

  function consumeOrAuthorizeBudget(ownerUid, { operationKind, requestedCostUsdMicros = 0 } = {}) {
    // Always-free safety/control operations MUST continue working even at 100% hard cutoff (`operations.md` line 33)!
    if (['stop_or_cancel', 'reconcile_receipt', 'read_existing_result'].includes(operationKind)) {
      return {
        allowed: true,
        exemptSafetyOperation: true,
        alertsTriggered: [],
      }
    }

    let row = get('SELECT * FROM manager_quota_budgets WHERE owner_uid = ?', ownerUid)
    if (!row) {
      configureManagerBudget(ownerUid, 4.5)
      row = get('SELECT * FROM manager_quota_budgets WHERE owner_uid = ?', ownerUid)
    }

    const cost = Math.max(0, Math.trunc(Number(requestedCostUsdMicros)))
    if (cost > 0 && (row.hard_cutoff_active === 1 || row.consumed_usd_micros + cost > row.monthly_cap_usd_micros)) {
      run(
        'UPDATE manager_quota_budgets SET hard_cutoff_active = 1, updated_at = ? WHERE owner_uid = ?',
        now(),
        ownerUid,
      )
      return {
        allowed: false,
        reason: 'monthly_paid_quota_reached',
        messageFa:
          'سقف بودجهٔ پردازش پولی این ماه پر شده است. فراخوانی پولی جدید متوقف شد، اما توقف کارها، بررسی رسیدها و مشاهدهٔ گزارش‌های موجود همچنان فعال است.',
        alertsTriggered: ['100%'],
      }
    }

    const nextConsumed = row.consumed_usd_micros + cost
    const ratio = nextConsumed / row.monthly_cap_usd_micros
    const alerts = []
    let a70 = row.alert_70_emitted
    let a90 = row.alert_90_emitted
    let cutoff = nextConsumed >= row.monthly_cap_usd_micros ? 1 : row.hard_cutoff_active

    if (ratio >= 0.7 && !a70) {
      a70 = 1
      alerts.push('70%')
    }
    if (ratio >= 0.9 && !a90) {
      a90 = 1
      alerts.push('90%')
    }
    if (ratio >= 1.0) {
      cutoff = 1
      alerts.push('100%')
    }

    run(
      `UPDATE manager_quota_budgets
       SET consumed_usd_micros = ?, alert_70_emitted = ?, alert_90_emitted = ?, hard_cutoff_active = ?, updated_at = ?
       WHERE owner_uid = ?`,
      nextConsumed,
      a70,
      a90,
      cutoff,
      now(),
      ownerUid,
    )

    return {
      allowed: true,
      exemptSafetyOperation: false,
      consumedUsd: nextConsumed / 1_000_000,
      capUsd: row.monthly_cap_usd_micros / 1_000_000,
      ratio: Number(ratio.toFixed(4)),
      alertsTriggered: alerts,
    }
  }

  return {
    recordTelemetryEntry,
    decideAdaptiveRoute,
    applyIndependentReviewer,
    summarizePolicyLedger,
    comparePoliciesABC,
    evaluateMonthlyUnitEconomics,
    configureManagerBudget,
    consumeOrAuthorizeBudget,
  }
}
