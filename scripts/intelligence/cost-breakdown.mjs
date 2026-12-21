import { writeFileSync } from 'node:fs'
import { resolve } from 'node:path'

/**
 * Per-Goal & Aggregate Cost/Quality Breakdown Analyzer (`T060`, `contracts/economics.md`).
 *
 * Separates cost across 8 explicit buckets:
 *   1. `primaryInferenceUsd`
 *   2. `reviewerUsd`
 *   3. `reworkAndRepairUsd`
 *   4. `schemaAndHistoryPromptUsd`
 *   5. `toolExecutionUsd`
 *   6. `localComputeUsd`
 *   7. `allocatedSubscriptionUsd`
 *   8. `unknownUnsettledCount` (`exactCostKnown` becomes `false` and totals become `null` when unknown > 0!)
 */
export function computeGoalCostBreakdown(attempts = [], { subscriptionShareUsd = 0, localComputeUsd = 0, toolUsd = 0 } = {}) {
  let primary = 0
  let reviewer = 0
  let rework = 0
  let schemaAndHistory = 0
  let unknownCount = 0
  let promptTokensTotal = 0
  let completionTokensTotal = 0
  let cacheReadTokensTotal = 0

  for (const att of attempts || []) {
    const tu = att.tokenUsage || {}
    promptTokensTotal += Number(tu.promptTokens || 0)
    completionTokensTotal += Number(tu.completionTokens || 0)
    cacheReadTokensTotal += Number(tu.cacheReadTokens || 0)

    if (att.costUnknown || typeof att.settledCostUsd !== 'number') {
      unknownCount++
      continue
    }

    const c = att.settledCostUsd
    const stage = String(att.stage || 'primary')
    if (stage.includes('review')) reviewer += c
    else if (stage.includes('repair') || stage.includes('retry') || stage.includes('rework')) rework += c
    else {
      // Attribute schema/history portion proportionally when `schemaHistoryTokenRatio` is supplied
      const shRatio = Math.max(0, Math.min(0.95, Number(att.schemaHistoryTokenRatio || 0)))
      schemaAndHistory += c * shRatio
      primary += c * (1 - shRatio)
    }
  }

  const exactCostKnown = unknownCount === 0
  const directBilledUsd = exactCostKnown
    ? Number((primary + reviewer + rework + schemaAndHistory + toolUsd).toFixed(8))
    : null
  const allocatedFullCostUsd = exactCostKnown
    ? Number((directBilledUsd + localComputeUsd + subscriptionShareUsd).toFixed(8))
    : null

  return {
    exactCostKnown,
    unknownUnsettledCount: unknownCount,
    directBilledUsd,
    allocatedFullCostUsd,
    buckets: {
      primaryInferenceUsd: exactCostKnown ? Number(primary.toFixed(8)) : null,
      reviewerUsd: exactCostKnown ? Number(reviewer.toFixed(8)) : null,
      reworkAndRepairUsd: exactCostKnown ? Number(rework.toFixed(8)) : null,
      schemaAndHistoryPromptUsd: exactCostKnown ? Number(schemaAndHistory.toFixed(8)) : null,
      toolExecutionUsd: Number(toolUsd.toFixed(8)),
      localComputeUsd: Number(localComputeUsd.toFixed(8)),
      allocatedSubscriptionUsd: Number(subscriptionShareUsd.toFixed(8)),
    },
    tokens: {
      promptTokensTotal,
      completionTokensTotal,
      cacheReadTokensTotal,
    },
  }
}

if (import.meta.main) {
  const demoBreakdown = computeGoalCostBreakdown(
    [
      {
        stage: 'primary',
        settledCostUsd: 0.0012,
        schemaHistoryTokenRatio: 0.35,
        tokenUsage: { promptTokens: 900, completionTokens: 140, cacheReadTokens: 200 },
      },
      {
        stage: 'reviewer',
        settledCostUsd: 0.0006,
        tokenUsage: { promptTokens: 700, completionTokens: 60, cacheReadTokens: 0 },
      },
    ],
    { localComputeUsd: 0.00004, subscriptionShareUsd: 0.0001 },
  )
  const outPath = resolve(process.cwd(), 'docs/specs/005-intelligence/evidence/G4-cost-breakdown-sample.json')
  writeFileSync(outPath, JSON.stringify(demoBreakdown, null, 2) + '\n', 'utf8')
  console.log(JSON.stringify(demoBreakdown, null, 2))
}
