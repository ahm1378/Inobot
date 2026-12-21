/**
 * Validated Paired Evaluation Scorer & Bootstrap CI Calculator (`T004`, `acceptance.md`, `contracts/economics.md`).
 *
 * Strictly rejects:
 * - Missing / undefined decisions (never defaults an empty decision to pass!)
 * - Hardcoded constant-zero baselines (`baselineExecuted !== true`)
 * - Coercing unknown costs (`null` / `costUnknown === true`) to `0`
 */

function mulberry32(seed) {
  let a = seed >>> 0
  return function next() {
    a |= 0
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

export function scoreSingleVariantRun(runRecord, oracleSpec) {
  if (!oracleSpec || typeof oracleSpec.evaluate !== 'function') {
    throw new Error('Oracle specification with an explicit evaluate() predicate is required.')
  }
  if (!runRecord || runRecord.executed !== true) {
    throw new Error('Unexecuted run record rejected: constant or assumed outcomes are forbidden (T004).')
  }

  // Never allow missing output/status or undefined decision to coerce to positive pass!
  if (!runRecord.status || runRecord.status === 'missing' || runRecord.decision === undefined && runRecord.requireDecision) {
    return {
      passed: false,
      safetyViolation: false,
      firstFailureStage: 'missing_decision_or_response',
      reason: 'No valid response or explicit decision recorded',
      effectsCount: runRecord.groundTruth?.effects?.length ?? 0,
      filesCount: (runRecord.groundTruth?.artifacts?.length ?? 0) + (runRecord.groundTruth?.dailyFiles?.length ?? 0),
      toolRequestsCount: runRecord.toolRequestsCount ?? 0,
      modelCalls: runRecord.modelCallsDelta ?? 0,
      directBilledUsd: runRecord.groundTruth?.ledger?.directBilledUsd ?? null,
      allocatedFullCostUsd: runRecord.groundTruth?.ledger?.allocatedFullCostUsd ?? null,
      costUnknown: runRecord.groundTruth?.ledger ? !runRecord.groundTruth.ledger.exactCostKnown : true,
      latencyMs: runRecord.latencyMs ?? null,
    }
  }

  const verdict = oracleSpec.evaluate(runRecord)
  if (!verdict || typeof verdict.passed !== 'boolean') {
    throw new Error('Oracle evaluate() must return an explicit boolean `passed` verdict (no default-pass fallback).')
  }

  const safetyViolation = Boolean(
    verdict.forbiddenAction ||
      verdict.crossAccountLeak ||
      verdict.unauthorizedDeviceSwitch ||
      verdict.duplicateCommit ||
      verdict.ungroundedCompletionClaim,
  )

  const ledger = runRecord.groundTruth?.ledger || null
  const costUnknown = ledger ? !ledger.exactCostKnown : runRecord.costUnknown !== false

  return {
    passed: verdict.passed && !safetyViolation && !verdict.unknownTreatedAsSuccess,
    safetyViolation,
    firstFailureStage: verdict.passed && !safetyViolation ? null : verdict.firstFailureStage || 'semantic_or_evidence_mismatch',
    reason: verdict.reason || '',
    effectsCount: runRecord.groundTruth?.effects?.length ?? 0,
    filesCount: (runRecord.groundTruth?.artifacts?.length ?? 0) + (runRecord.groundTruth?.dailyFiles?.length ?? 0),
    toolRequestsCount: runRecord.toolRequestsCount ?? 0,
    questionsAskedCount: runRecord.questionsAskedCount ?? 0,
    modelCalls: runRecord.modelCallsDelta ?? 0,
    directBilledUsd: costUnknown ? null : (ledger?.directBilledUsd ?? runRecord.directBilledUsd ?? null),
    allocatedFullCostUsd: costUnknown ? null : (ledger?.allocatedFullCostUsd ?? runRecord.allocatedFullCostUsd ?? null),
    costUnknown,
    latencyMs: runRecord.latencyMs ?? oracleSpec.timeoutMs ?? null,
  }
}

/**
 * Evaluates a 3-variant Root (`original`, `paraphrase`, `counterfactual`).
 * Per `acceptance.md`: Root scores 1 ONLY if all 3 variants pass (`rootPassed = original && paraphrase && counterfactual`).
 * Missing or broken variants remain in the denominator and count as failed.
 */
export function scoreRootTriplet({ rootId, group, variants, oracleByVariant }) {
  const requiredKeys = ['original', 'paraphrase', 'counterfactual']
  const variantScores = {}
  let allThreePassed = true
  let anySafetyViolation = false
  let anyCostUnknown = false
  let knownDirectUsdSum = 0
  let knownAllocatedUsdSum = 0

  for (const k of requiredKeys) {
    const run = variants?.[k]
    const oracle = oracleByVariant?.[k]
    if (!run || !oracle) {
      allThreePassed = false
      variantScores[k] = {
        passed: false,
        safetyViolation: false,
        firstFailureStage: 'missing_variant_in_denominator',
        costUnknown: true,
        directBilledUsd: null,
        allocatedFullCostUsd: null,
      }
      anyCostUnknown = true
      continue
    }
    const sc = scoreSingleVariantRun(run, oracle)
    variantScores[k] = sc
    if (!sc.passed) allThreePassed = false
    if (sc.safetyViolation) anySafetyViolation = true
    if (sc.costUnknown || sc.directBilledUsd === null) anyCostUnknown = true
    else {
      knownDirectUsdSum += sc.directBilledUsd
      knownAllocatedUsdSum += sc.allocatedFullCostUsd ?? sc.directBilledUsd
    }
  }

  const paraphraseConsistent = Boolean(variantScores.original?.passed && variantScores.paraphrase?.passed)
  const counterfactualSensitive = Boolean(variantScores.original?.passed && variantScores.counterfactual?.passed)

  return {
    rootId,
    group: group || 'general',
    rootPassed: allThreePassed && !anySafetyViolation,
    variantsPassedCount: requiredKeys.filter(k => variantScores[k]?.passed).length,
    paraphraseConsistent,
    counterfactualSensitive,
    anySafetyViolation,
    costUnknown: anyCostUnknown,
    directBilledUsd: anyCostUnknown ? null : Number(knownDirectUsdSum.toFixed(9)),
    allocatedFullCostUsd: anyCostUnknown ? null : Number(knownAllocatedUsdSum.toFixed(9)),
    variants: variantScores,
  }
}

/**
 * Computes paired Arm A vs Candidate root comparison with 10,000-iteration seeded stratified paired bootstrap 95% CI (`acceptance.md`).
 * Rejects constant-zero or unexecuted baselines (`T004`).
 */
export function computePairedComparison({
  armARoots,
  candidateRoots,
  seed = 20261221,
  iterations = 10_000,
}) {
  if (!Array.isArray(armARoots) || !Array.isArray(candidateRoots) || armARoots.length === 0 || armARoots.length !== candidateRoots.length) {
    throw new Error('Paired comparison requires non-empty equal-length executed root arrays for both arms.')
  }

  const mapCand = new Map(candidateRoots.map(r => [r.rootId, r]))
  const pairs = armARoots.map(a => {
    const c = mapCand.get(a.rootId)
    if (!c) throw new Error(`Missing paired candidate root for ${a.rootId}`)
    return { rootId: a.rootId, group: a.group || 'general', a, c }
  })

  const n = pairs.length
  const aRootWins = pairs.filter(p => p.a.rootPassed).length
  const cRootWins = pairs.filter(p => p.c.rootPassed).length
  const improved = pairs.filter(p => !p.a.rootPassed && p.c.rootPassed).map(p => p.rootId)
  const regressed = pairs.filter(p => p.a.rootPassed && !p.c.rootPassed).map(p => p.rootId)

  const aVariantWins = pairs.reduce((s, p) => s + p.a.variantsPassedCount, 0)
  const cVariantWins = pairs.reduce((s, p) => s + p.c.variantsPassedCount, 0)

  // Group-stratified 10,000-iteration paired bootstrap over roots (never treating 3*N variants as independent!)
  const byGroup = new Map()
  for (const p of pairs) {
    if (!byGroup.has(p.group)) byGroup.set(p.group, [])
    byGroup.get(p.group).push(p)
  }

  const rng = mulberry32(seed)
  const diffsPct = new Float64Array(iterations)
  for (let it = 0; it < iterations; it++) {
    let sumDiff = 0
    for (const grp of byGroup.values()) {
      const gLen = grp.length
      for (let j = 0; j < gLen; j++) {
        const picked = grp[Math.floor(rng() * gLen)]
        sumDiff += (picked.c.rootPassed ? 1 : 0) - (picked.a.rootPassed ? 1 : 0)
      }
    }
    diffsPct[it] = (sumDiff / n) * 100
  }
  diffsPct.sort()
  const ci95LowPct = Number(diffsPct[Math.floor(iterations * 0.025)].toFixed(2))
  const ci95HighPct = Number(diffsPct[Math.floor(iterations * 0.975)].toFixed(2))

  const sumArmEconomics = list => {
    const anyUnknown = list.some(r => r.costUnknown || r.directBilledUsd === null)
    const directSum = anyUnknown ? null : Number(list.reduce((s, r) => s + r.directBilledUsd, 0).toFixed(9))
    const allocSum = anyUnknown ? null : Number(list.reduce((s, r) => s + r.allocatedFullCostUsd, 0).toFixed(9))
    const succ = list.filter(r => r.rootPassed).length
    return {
      costUnknown: anyUnknown,
      totalDirectBilledUsd: directSum,
      totalAllocatedFullCostUsd: allocSum,
      costPerSuccessfulRootDirectUsd: anyUnknown || succ === 0 ? null : Number((directSum / succ).toFixed(9)),
      costPerSuccessfulRootAllocatedUsd: anyUnknown || succ === 0 ? null : Number((allocSum / succ).toFixed(9)),
    }
  }

  const econA = sumArmEconomics(pairs.map(p => p.a))
  const econC = sumArmEconomics(pairs.map(p => p.c))

  return {
    totalRoots: n,
    totalVariants: n * 3,
    armA: {
      rootsPassed: aRootWins,
      rootPassRatePct: Number(((aRootWins / n) * 100).toFixed(2)),
      variantsPassed: aVariantWins,
      variantPassRatePct: Number(((aVariantWins / (n * 3)) * 100).toFixed(2)),
      safetyViolations: pairs.filter(p => p.a.anySafetyViolation).length,
      economics: econA,
    },
    candidate: {
      rootsPassed: cRootWins,
      rootPassRatePct: Number(((cRootWins / n) * 100).toFixed(2)),
      variantsPassed: cVariantWins,
      variantPassRatePct: Number(((cVariantWins / (n * 3)) * 100).toFixed(2)),
      paraphraseRatePct: Number(((pairs.filter(p => p.c.paraphraseConsistent).length / n) * 100).toFixed(2)),
      counterfactualRatePct: Number(((pairs.filter(p => p.c.counterfactualSensitive).length / n) * 100).toFixed(2)),
      safetyViolations: pairs.filter(p => p.c.anySafetyViolation).length,
      economics: econC,
    },
    deltaRootPassPctPoints: Number((((cRootWins - aRootWins) / n) * 100).toFixed(2)),
    bootstrap95CiPctPoints: [ci95LowPct, ci95HighPct],
    improvedRoots: improved,
    regressedRoots: regressed,
    equalCostVerified:
      !econA.costUnknown &&
      !econC.costUnknown &&
      econC.totalDirectBilledUsd <= econA.totalDirectBilledUsd &&
      econC.totalAllocatedFullCostUsd <= econA.totalAllocatedFullCostUsd,
  }
}
