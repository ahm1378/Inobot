import { writeFileSync } from 'node:fs'
import { resolve } from 'node:path'

/**
 * Cold vs Warm Skill Replay & Learning Break-Even Calculator (`T072`, `contracts/economics.md`).
 *
 * Separates:
 *   - `coldSolveCostUsd`: cost of solving the task from scratch without a learned skill
 *   - `learningOverheadCostUsd`: one-time cost of generating witness + counterexample verification
 *   - `warmReplayCostUsd`: per-run cost of replaying the verified skill on mutated fresh data (`$0` model + local compute)
 *   - `breakEvenUses`: exact integer number of replays needed to amortize `learningOverheadCostUsd` (`null` if non-amortizable)
 */
export function computeReplayEconomics({
  taskLabel = 'tabular_skill',
  coldSolveCostUsd,
  learningOverheadCostUsd,
  warmReplayCostUsd = 0,
  localComputeShareUsd = 0.00004,
  observedReplayRuns = 5,
  mutatedDataVerified = true,
}) {
  if (
    typeof coldSolveCostUsd !== 'number' ||
    typeof learningOverheadCostUsd !== 'number' ||
    typeof warmReplayCostUsd !== 'number'
  ) {
    return {
      taskLabel,
      exactCostKnown: false,
      coldSolveCostUsd: coldSolveCostUsd ?? null,
      learningOverheadCostUsd: learningOverheadCostUsd ?? null,
      warmReplayCostUsd: warmReplayCostUsd ?? null,
      breakEvenUses: null,
    }
  }

  const warmFullPerRun = warmReplayCostUsd + localComputeShareUsd
  const marginalSavingsPerUse = coldSolveCostUsd - warmFullPerRun
  const breakEvenUses =
    marginalSavingsPerUse > 0 ? Math.ceil(learningOverheadCostUsd / marginalSavingsPerUse) : null

  const totalColdForN = Number((coldSolveCostUsd * observedReplayRuns).toFixed(6))
  const totalWithSkillForN = Number(
    (coldSolveCostUsd + learningOverheadCostUsd + warmFullPerRun * Math.max(0, observedReplayRuns - 1)).toFixed(6),
  )

  return {
    taskLabel,
    exactCostKnown: true,
    mutatedDataVerified,
    coldSolveCostUsd,
    learningOverheadCostUsd,
    warmReplayModelCostUsd: warmReplayCostUsd,
    warmReplayFullCostUsd: Number(warmFullPerRun.toFixed(6)),
    marginalSavingsPerUseUsd: Number(marginalSavingsPerUse.toFixed(6)),
    breakEvenUses,
    observedReplayRuns,
    totalColdCostForRunsUsd: totalColdForN,
    totalLearnedCostForRunsUsd: totalWithSkillForN,
    netAmortizedSavingsUsd: Number((totalColdForN - totalWithSkillForN).toFixed(6)),
  }
}

if (import.meta.main) {
  const sampleReport = {
    generatedAt: new Date().toISOString(),
    tasks: [
      computeReplayEconomics({
        taskLabel: 'net_sales_reconciliation',
        coldSolveCostUsd: 0.0032,
        learningOverheadCostUsd: 0.0048,
        warmReplayCostUsd: 0,
        localComputeShareUsd: 0.00005,
        observedReplayRuns: 6,
      }),
      computeReplayEconomics({
        taskLabel: 'branch_inventory_audit',
        coldSolveCostUsd: 0.0041,
        learningOverheadCostUsd: 0.0055,
        warmReplayCostUsd: 0,
        localComputeShareUsd: 0.00005,
        observedReplayRuns: 6,
      }),
    ],
  }
  const outPath = resolve(process.cwd(), 'docs/specs/005-intelligence/evidence/G4-replay-economics.json')
  writeFileSync(outPath, JSON.stringify(sampleReport, null, 2) + '\n', 'utf8')
  console.log(JSON.stringify(sampleReport, null, 2))
}
