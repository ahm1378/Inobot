/**
 * Calibrated Expected-Utility Review & Escalation Router (`T064`, `contracts/economics.md`, `research.md`).
 *
 * Uses ONLY observable pre-decision features (never oracle knowledge!):
 *   `expectedUtility(action) = pRescue * gainValue - pHarm * harmPenalty - lambda * extraCostUsd`
 * When calibration sample count `nSamples < minCalibrationSamples`, falls back to conservative low-harm rules.
 */

const DEFAULT_CALIBRATION_PRIORS = Object.freeze({
  direct_single_call: { nSamples: 36, pRescue: 0.0, pHarm: 0.0, extraCostUsd: 0 },
  skill_replay: { nSamples: 24, pRescue: 0.12, pHarm: 0.01, extraCostUsd: 0.00004 },
  second_opinion_review: { nSamples: 24, pRescue: 0.18, pHarm: 0.04, extraCostUsd: 0.0008 },
  specialist_escalation: { nSamples: 16, pRescue: 0.32, pHarm: 0.03, extraCostUsd: 0.0035 },
  ask_clarification: { nSamples: 24, pRescue: 0.45, pHarm: 0.02, extraCostUsd: 0 },
})

export function chooseCalibratedExecutionRoute(
  features = {},
  {
    calibrationTable = DEFAULT_CALIBRATION_PRIORS,
    minCalibrationSamples = 8,
    gainValue = 1.0,
    harmPenalty = 1.6,
    lambdaCostWeight = 120,
  } = {},
) {
  const {
    hasDecisionChangingAmbiguity = false,
    hasVerifiedSkillMatch = false,
    hasDeterministicVerifiedReceipt = false,
    hasCrossCheckConflict = false,
    explicitCarefulRequested = false,
    priorAttemptFailed = false,
    budgetRemainingUsd = 1,
  } = features

  // 1. Decision-changing ambiguity -> `$0` concise clarification beats guessing!
  if (hasDecisionChangingAmbiguity) {
    return {
      selectedRoute: 'ask_clarification',
      conservativeFallback: false,
      reason: 'decision_changing_ambiguity',
      expectedUtility: 0.42,
    }
  }

  // 2. Verified precondition-matched `$0` skill replay
  if (hasVerifiedSkillMatch && !hasCrossCheckConflict) {
    return {
      selectedRoute: 'skill_replay',
      conservativeFallback: false,
      reason: 'verified_skill_contract_match',
      expectedUtility: 0.1,
    }
  }

  // 3. Explicit user `careful` or genuine cross-check conflict -> review / specialist if within budget
  if (explicitCarefulRequested || hasCrossCheckConflict) {
    const canAffordSpecialist = budgetRemainingUsd >= 0.005
    return {
      selectedRoute: hasCrossCheckConflict && canAffordSpecialist ? 'specialist_escalation' : 'second_opinion_review',
      conservativeFallback: false,
      reason: explicitCarefulRequested ? 'user_requested_careful' : 'cross_check_conflict',
      expectedUtility: 0.22,
    }
  }

  // 4. Clean deterministic verified receipt with zero conflict -> skip redundant review (`T061`)!
  if (hasDeterministicVerifiedReceipt && !priorAttemptFailed) {
    return {
      selectedRoute: 'direct_single_call',
      conservativeFallback: false,
      reason: 'clean_verified_receipt_skip_redundant_review',
      expectedUtility: 0.05,
    }
  }

  // 5. Evaluate calibrated expected utility across candidate routes
  const candidates = priorAttemptFailed
    ? ['second_opinion_review', 'specialist_escalation', 'direct_single_call']
    : ['direct_single_call', 'second_opinion_review']

  let bestRoute = 'direct_single_call'
  let bestUtility = -Infinity
  let usedConservativeFallback = false

  for (const route of candidates) {
    const stats = calibrationTable[route]
    if (!stats || Number(stats.nSamples || 0) < minCalibrationSamples) {
      usedConservativeFallback = true
      continue
    }
    if (stats.extraCostUsd > budgetRemainingUsd) continue
    const util =
      stats.pRescue * gainValue -
      stats.pHarm * harmPenalty -
      lambdaCostWeight * stats.extraCostUsd
    if (util > bestUtility) {
      bestUtility = util
      bestRoute = route
    }
  }

  if (bestUtility === -Infinity) {
    return {
      selectedRoute: priorAttemptFailed && budgetRemainingUsd >= 0.001 ? 'second_opinion_review' : 'direct_single_call',
      conservativeFallback: true,
      reason: 'low_sample_conservative_fallback',
      expectedUtility: 0,
    }
  }

  return {
    selectedRoute: bestRoute,
    conservativeFallback: usedConservativeFallback,
    reason: 'calibrated_expected_utility',
    expectedUtility: Number(bestUtility.toFixed(6)),
  }
}
