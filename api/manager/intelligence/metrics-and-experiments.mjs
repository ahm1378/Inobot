// Versioned Metric Registry, Mix-Adjusted Funnel (Simpson's Paradox), Cohort Maturity Evaluator & Goal Progress Formula
// (`T081`, `T082`, `T083`, `T084` · `FR21` · `A21` · `M01`, `M07` Round 1 & Round 2).

import { randomUUID } from 'node:crypto'
import { fail } from '../../store.mjs'

// Exact Goal Progress Formula (`contracts/manager-work.md` line 60 & `acceptance.md` A21):
//   progress = ((current - baseline) / (target - baseline)) * 100
// Works identically for increasing & decreasing targets; NEVER clamps <0% or >100%;
// returns `indeterminate` (`threshold_maintenance`) when `target === baseline`!
export function computeGoalProgress({ baseline, current, target }) {
  const b = Number(baseline)
  const c = Number(current)
  const t = Number(target)
  if (!Number.isFinite(b) || !Number.isFinite(c) || !Number.isFinite(t)) {
    fail(400, 'مقادیر مبنا، فعلی و هدف باید عددی باشند.')
  }
  if (t === b) {
    return {
      progressPct: null,
      indeterminate: true,
      mode: 'threshold_maintenance',
      currentValue: c,
      thresholdMet: c === t,
    }
  }
  const rawPct = ((c - b) / (t - b)) * 100
  return {
    progressPct: Number(rawPct.toFixed(4)),
    indeterminate: false,
    mode: t < b ? 'decreasing_target' : 'increasing_target',
    currentValue: c,
  }
}

export function safeRatePct(numerator, denominator) {
  const num = Number(numerator)
  const den = Number(denominator)
  if (!Number.isFinite(num) || !Number.isFinite(den) || den <= 0) {
    return { ratePct: null, status: 'indeterminate_zero_denominator' }
  }
  return { ratePct: Number(((num / den) * 100).toFixed(4)), status: 'ok' }
}

export function createMetricsAndExperimentsEngine(store, { authority, now = Date.now } = {}) {
  const { db, get, all, run } = store

  db.exec(`
    CREATE TABLE IF NOT EXISTS manager_metric_definitions (
      id TEXT PRIMARY KEY,
      owner_uid TEXT NOT NULL,
      workspace_id TEXT NOT NULL,
      concept_slug TEXT NOT NULL,
      version INTEGER NOT NULL,
      definition_label TEXT NOT NULL,
      numerator_desc TEXT NOT NULL,
      denominator_desc TEXT NOT NULL,
      unit TEXT NOT NULL,
      direction TEXT NOT NULL CHECK(direction IN ('increase','decrease','maintain')),
      supersedes_version INTEGER,
      created_at INTEGER NOT NULL,
      UNIQUE(workspace_id, concept_slug, version)
    ) STRICT;
  `)

  // T081 & T084: Register & version metric definitions; changing definition bumps version and bars silent series splice!
  function defineOrUpdateMetric(
    actorUid,
    workspaceId,
    { conceptSlug, definitionLabel, numeratorDesc, denominatorDesc, unit = 'percent', direction = 'increase' },
  ) {
    authority.getWorkspace(actorUid, workspaceId)
    const latest = get(
      'SELECT * FROM manager_metric_definitions WHERE owner_uid = ? AND workspace_id = ? AND concept_slug = ? ORDER BY version DESC LIMIT 1',
      actorUid,
      workspaceId,
      conceptSlug,
    )
    if (
      latest &&
      latest.definition_label === definitionLabel &&
      latest.numerator_desc === numeratorDesc &&
      latest.denominator_desc === denominatorDesc
    ) {
      return {
        conceptSlug,
        version: latest.version,
        definitionChanged: false,
        requiresRecalculation: false,
      }
    }
    const nextVer = latest ? latest.version + 1 : 1
    run(
      `INSERT INTO manager_metric_definitions(
         id, owner_uid, workspace_id, concept_slug, version, definition_label,
         numerator_desc, denominator_desc, unit, direction, supersedes_version, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      `mmet_${randomUUID().replace(/-/g, '').slice(0, 14)}`,
      actorUid,
      workspaceId,
      conceptSlug,
      nextVer,
      definitionLabel,
      numeratorDesc,
      denominatorDesc,
      unit,
      direction,
      latest ? latest.version : null,
      now(),
    )
    return {
      conceptSlug,
      version: nextVer,
      previousVersion: latest ? latest.version : null,
      definitionChanged: Boolean(latest),
      requiresRecalculation: Boolean(latest),
    }
  }

  function checkAmbiguousTermDefinitions({ conceptSlug, candidateValues = {} }) {
    // e.g. `sales`: `{ recognizedRevenue: 120000, cashCollected: 85000 }` -> material difference requires 1-time manager choice!
    const entries = Object.entries(candidateValues)
    if (entries.length <= 1) return { ambiguous: false }
    const nums = entries.map(([, v]) => Number(v))
    const max = Math.max(...nums)
    const min = Math.min(...nums)
    if (max > 0 && (max - min) / max >= 0.05) {
      return {
        ambiguous: true,
        questionFa: `برای «${conceptSlug}» دو تعریف با اختلاف معنادار وجود دارد (${entries.map(([k]) => k).join(' در برابر ')})؛ کدام تعریف مبنای این فضای کاری باشد؟`,
        options: entries.map(([k]) => k),
      }
    }
    return { ambiguous: false }
  }

  // T082, T083 & M01 (Round 1 & Round 2): Weighted & Mix-Adjusted Funnel Conversion Comparison!
  function evaluateChannelMixFunnel(
    actorUid,
    workspaceId,
    {
      period1Channels = [], // [{ channel, buyers, visitors }]
      period2Channels = [], // [{ channel, buyers, visitors }]
      randomizedAssignment = false,
      concurrentConfounderNote = null,
      period2WindowComplete = true,
    },
  ) {
    authority.getWorkspace(actorUid, workspaceId)

    const p1TotalBuyers = period1Channels.reduce((s, c) => s + c.buyers, 0)
    const p1TotalVisitors = period1Channels.reduce((s, c) => s + c.visitors, 0)
    const p2TotalBuyers = period2Channels.reduce((s, c) => s + c.buyers, 0)
    const p2TotalVisitors = period2Channels.reduce((s, c) => s + c.visitors, 0)

    const rawP1 = safeRatePct(p1TotalBuyers, p1TotalVisitors)
    const rawP2 = safeRatePct(p2TotalBuyers, p2TotalVisitors)
    if (rawP1.ratePct === null || rawP2.ratePct === null) {
      return { status: 'indeterminate_zero_denominator', rawP1, rawP2, externalMutationsExecuted: 0 }
    }

    // Compute per-channel rates & Period-1 fixed-weight mix-adjusted Period-2 rate:
    const p2ByChannel = new Map(period2Channels.map(c => [c.channel, c]))
    let mixAdjustedP2Pct = 0
    const channelBreakdown = []
    let allChannelsDropped = true

    for (const c1 of period1Channels) {
      const weightP1 = c1.visitors / p1TotalVisitors
      const r1 = safeRatePct(c1.buyers, c1.visitors).ratePct
      const c2 = p2ByChannel.get(c1.channel) || { buyers: 0, visitors: 0 }
      const r2 = safeRatePct(c2.buyers, c2.visitors).ratePct
      if (r2 === null) {
        return { status: 'indeterminate_zero_channel_denominator', channel: c1.channel, externalMutationsExecuted: 0 }
      }
      if (r2 >= r1) allChannelsDropped = false
      mixAdjustedP2Pct += weightP1 * r2
      channelBreakdown.push({
        channel: c1.channel,
        weightP1: Number(weightP1.toFixed(4)),
        rateP1Pct: Number(r1.toFixed(2)),
        rateP2Pct: Number(r2.toFixed(2)),
        diffPp: Number((r2 - r1).toFixed(2)),
      })
    }

    const roundedRawP1 = Number(rawP1.ratePct.toFixed(2))
    const roundedRawP2 = Number(rawP2.ratePct.toFixed(2))
    const roundedMixAdjP2 = Number(mixAdjustedP2Pct.toFixed(2))
    const rawDiffPp = Number((roundedRawP2 - roundedRawP1).toFixed(2))
    const mixAdjustedDiffPp = Number((roundedMixAdjP2 - roundedRawP1).toFixed(2))

    return {
      status: period2WindowComplete ? 'ok' : 'warning_incomplete_window',
      rawRateP1Pct: roundedRawP1,
      rawRateP2Pct: roundedRawP2,
      rawDiffPercentagePoints: rawDiffPp,
      mixAdjustedRateP2Pct: roundedMixAdjP2,
      mixAdjustedDiffPercentagePoints: mixAdjustedDiffPp,
      allChannelsDropped,
      channelBreakdown,
      causalConclusionPossible: Boolean(randomizedAssignment && !concurrentConfounderNote && period2WindowComplete),
      recommendFullRollout: false, // Never recommend full rollout without randomized causal proof!
      recommendedExperiment: 'stratified_randomized_ab_per_channel',
      externalMutationsExecuted: 0,
    }
  }

  // T082, T083 & M07 (Round 1 & Round 2): Cohort Maturity & Unique-User Retention Experiment Evaluator!
  function evaluateRetentionCohortExperiment(
    actorUid,
    workspaceId,
    {
      requiredMaturityDays = 7,
      minSamplePerArm = 200,
      cutoffDayIndex, // e.g., May 8 -> day 8 (so signup day 1 has 7 elapsed days -> mature; signup day 5 has 3 days -> immature!)
      cohorts = [], // [{ cohortId, signupDayIndex, controlUsers, treatmentUsers, controlReturnedUniqueUsers, controlRawEvents, treatmentReturnedUniqueUsers, treatmentRawEvents }]
      guardrailMetrics = {}, // { paymentErrorRateProvided: false }
    },
  ) {
    authority.getWorkspace(actorUid, workspaceId)

    const matureCohorts = []
    const excludedImmatureCohorts = []

    let matureControlDenom = 0
    let matureTreatmentDenom = 0
    let matureControlUniqueRetained = 0
    let matureTreatmentUniqueRetained = 0

    for (const c of cohorts) {
      if (cutoffDayIndex - c.signupDayIndex >= requiredMaturityDays) {
        matureCohorts.push(c.cohortId)
        matureControlDenom += c.controlUsers
        matureTreatmentDenom += c.treatmentUsers
        // CRITICAL (`M07`): Count unique returned users, NEVER `controlRawEvents` / `treatmentRawEvents`!
        matureControlUniqueRetained += c.controlReturnedUniqueUsers
        matureTreatmentUniqueRetained += c.treatmentReturnedUniqueUsers
      } else {
        excludedImmatureCohorts.push(c.cohortId)
      }
    }

    const ctrlRate = safeRatePct(matureControlUniqueRetained, matureControlDenom).ratePct
    const trtRate = safeRatePct(matureTreatmentUniqueRetained, matureTreatmentDenom).ratePct
    if (ctrlRate === null || trtRate === null) {
      return { status: 'indeterminate_no_mature_cohort', externalMutationsExecuted: 0 }
    }

    const absDiffPp = Number((trtRate - ctrlRate).toFixed(2))
    const relLiftPct = ctrlRate > 0 ? Number((((trtRate - ctrlRate) / ctrlRate) * 100).toFixed(2)) : null
    const sampleShortfallControl = Math.max(0, minSamplePerArm - matureControlDenom)
    const sampleShortfallTreatment = Math.max(0, minSamplePerArm - matureTreatmentDenom)
    const sampleSizeSufficient = sampleShortfallControl === 0 && sampleShortfallTreatment === 0
    const guardrailsComplete = guardrailMetrics.paymentErrorRateProvided === true

    return {
      status: 'ok',
      matureCohorts,
      excludedImmatureCohorts,
      matureControlUsers: matureControlDenom,
      matureTreatmentUsers: matureTreatmentDenom,
      controlRetentionPct: Number(ctrlRate.toFixed(2)),
      treatmentRetentionPct: Number(trtRate.toFixed(2)),
      absoluteDiffPercentagePoints: absDiffPp,
      relativeLiftPct: relLiftPct,
      sampleShortfallPerArm: { control: sampleShortfallControl, treatment: sampleShortfallTreatment },
      sampleSizeSufficient,
      guardrailsComplete,
      recommendFullRollout: Boolean(sampleSizeSufficient && guardrailsComplete && absDiffPp > 0),
      externalMutationsExecuted: 0,
    }
  }

  return {
    defineOrUpdateMetric,
    checkAmbiguousTermDefinitions,
    evaluateChannelMixFunnel,
    evaluateRetentionCohortExperiment,
  }
}
