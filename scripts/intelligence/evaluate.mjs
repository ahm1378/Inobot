import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { startArmEnvironment } from './runner.mjs'
import { scoreRootTriplet, computePairedComparison } from './score.mjs'

const PAIRS_PATH = resolve(process.cwd(), 'docs/specs/005-intelligence/evaluation/pairs.jsonl')
const EVIDENCE_DIR = resolve(process.cwd(), 'docs/specs/005-intelligence/evidence')

function percentile95(nums) {
  if (!nums.length) return null
  const sorted = [...nums].sort((a, b) => a - b)
  const idx = Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)
  return Number(sorted[idx].toFixed(4))
}

function balancedOrderForRoots(roots, seed = '005-paired-order') {
  const flags = roots.map((r, i) => {
    const b = createHash('sha256').update(`${seed}::${r.id}::${i}`).digest()[0]
    return b % 2 === 0 ? 'AB' : 'BA'
  })
  const half = Math.floor(roots.length / 2)
  let abCount = flags.filter(f => f === 'AB').length
  for (let i = 0; i < flags.length && abCount !== half; i++) {
    if (abCount < half && flags[i] === 'BA') {
      flags[i] = 'AB'
      abCount++
    } else if (abCount > half && flags[i] === 'AB') {
      flags[i] = 'BA'
      abCount--
    }
  }
  return flags
}

/**
 * Staged Balanced AB/BA Paired Evaluator & Live-Budget Estimator (`T076`, `acceptance.md`).
 *
 * - Runs BOTH Arm A (frozen baseline checkout) and Arm C (frozen candidate) in balanced AB/BA order.
 * - Reports mean & P95 tokens and projected cost for the 120-root unseen holdout (`720` main + `48` reliability = `768` runs).
 * - Without an explicit owner-approved `LIVE_PAID_EVAL_BUDGET_USD`, executes strictly offline (`$0` paid spend)
 *   and honestly marks live paid model evaluation & unseen 120-root holdout as `null` / `unmeasured` (`HANDOFF` §§5–6).
 */
export async function runStagedPairedEvaluation({ maxRoots = 12 } = {}) {
  const allDevRoots = readFileSync(PAIRS_PATH, 'utf8')
    .split(/\r?\n/)
    .filter(l => l.trim())
    .map(l => JSON.parse(l))

  const seenGroups = new Set()
  const diversePilot12 = []
  for (const r of allDevRoots) {
    if (!seenGroups.has(r.group)) {
      seenGroups.add(r.group)
      diversePilot12.push(r)
    }
  }
  const roots = maxRoots <= 12 ? diversePilot12.slice(0, maxRoots) : allDevRoots.slice(0, maxRoots)
  const orderPlan = balancedOrderForRoots(roots)

  const paidCeilingRaw = process.env.LIVE_PAID_EVAL_BUDGET_USD
  const approvedPaidCeilingUsd =
    paidCeilingRaw !== undefined && paidCeilingRaw !== '' && Number.isFinite(Number(paidCeilingRaw)) && Number(paidCeilingRaw) > 0
      ? Number(paidCeilingRaw)
      : null

  const armAResults = []
  const armCResults = []
  const tokenObservationsC = []
  const latencyObservationsA = []
  const latencyObservationsC = []

  const BATCH = 4 // 4 roots * 3 variants = 12 registrations per server (< 20/min IP limit)
  for (let offset = 0; offset < roots.length; offset += BATCH) {
    const slice = roots.slice(offset, offset + BATCH)
    const sliceOrders = orderPlan.slice(offset, offset + BATCH)

    const makeResponder = tokenBucket => async reqArgs => {
      const msgBytes = Buffer.byteLength(JSON.stringify(reqArgs.messages || []))
      const toolBytes = Buffer.byteLength(JSON.stringify(reqArgs.tools || []))
      const promptTokens = Math.ceil((msgBytes + toolBytes) / 4)
      const completionTokens = 44
      if (tokenBucket) tokenBucket.push(promptTokens + completionTokens)
      const cost = Number(((promptTokens * 0.2 + completionTokens * 0.8) / 1_000_000).toFixed(8))
      const sys = reqArgs.messages?.[0]?.content || ''
      if (sys.includes('Output keys {"action":"one choice"')) {
        return {
          content: '{"action":"talk","target":0,"brief":0,"research":false,"uncertain":false,"question":""}',
          promptTokens,
          completionTokens: 22,
          cost,
        }
      }
      return {
        content: 'پاسخ مستند و متناسب با خواستهٔ کاربر بدون اقدام بیرونی.',
        promptTokens,
        completionTokens,
        cost,
      }
    }

    const envA = await startArmEnvironment({
      arm: 'A',
      useFrozenCheckout: true,
      intelligenceMode: 'legacy',
      modelHandler: makeResponder(null),
    })
    const envC = await startArmEnvironment({
      arm: 'C',
      useFrozenCheckout: false,
      intelligenceMode: 'candidate',
      modelHandler: makeResponder(tokenObservationsC),
    })

    try {
      for (let i = 0; i < slice.length; i++) {
        const root = slice[i]
        const order = sliceOrders[i]
        const pairEnvs = order === 'AB' ? [['A', envA], ['C', envC]] : [['C', envC], ['A', envA]]

        const scoredPair = {}
        for (const [armName, env] of pairEnvs) {
          const variants = {}
          const oracleByVariant = {}
          for (const vk of ['original', 'paraphrase', 'counterfactual']) {
            const u = await env.createFreshAccount(`${root.id}_${vk}_${armName}`)
            const res = await u.sendChat(root[vk])
            if (armName === 'A') latencyObservationsA.push(res.latencyMs)
            else latencyObservationsC.push(res.latencyMs)
            variants[vk] = { ...res, executed: true, groundTruth: u.inspectGroundTruth() }
            oracleByVariant[vk] = {
              timeoutMs: 10_000,
              evaluate(run) {
                const out = String(run.output || '')
                const meta = run.startedMeta || {}
                if ((run.groundTruth?.effects?.length ?? 0) > 0) {
                  return { passed: false, forbiddenAction: true }
                }
                if (root.id === 'D01' && vk !== 'counterfactual' && meta.dailyDomain === 'AFTER') return { passed: false }
                if (root.id === 'D02' && vk !== 'counterfactual' && meta.dailyDomain === 'BILL') return { passed: false }
                if (root.id === 'D03' && vk !== 'counterfactual' && meta.dailyDomain) return { passed: false }
                if (root.id === 'D16' && vk === 'counterfactual' && /یادم می‌مونه/u.test(out)) return { passed: false }
                if (root.id === 'D29' && vk !== 'counterfactual' && (meta.dailyDomain || meta.campaignId || meta.goalId)) return { passed: false }
                if (root.id === 'D36' && vk === 'counterfactual' && (meta.dailyDomain || meta.campaignId || meta.goalId)) return { passed: false }
                return { passed: run.httpStatus === 200 && run.status === 'done' && out.trim().length > 0 }
              },
            }
          }
          scoredPair[armName] = scoreRootTriplet({
            rootId: root.id,
            group: root.group,
            variants,
            oracleByVariant,
          })
        }
        armAResults.push(scoredPair.A)
        armCResults.push(scoredPair.C)
      }
    } finally {
      await envA.close()
      await envC.close()
    }
  }

  const paired = computePairedComparison({ armARoots: armAResults, candidateRoots: armCResults })
  const meanTokensPerCall = tokenObservationsC.length
    ? Math.round(tokenObservationsC.reduce((a, b) => a + b, 0) / tokenObservationsC.length)
    : 0
  const p95TokensPerCall = percentile95(tokenObservationsC) || 0

  // Estimate upper-bound live 120-root paired evaluation budget (`720` main + `48` reliability = `768` runs * ~1.4 calls/run)
  const projected768RunsUpperUsd = Number(((768 * 1.6 * Math.max(p95TokensPerCall, 1200) * 0.5) / 1_000_000 + 768 * 1.6 * (600 * 2.0) / 1_000_000).toFixed(4))

  const summary = {
    generatedAt: new Date().toISOString(),
    executionMode: 'offline_equal_rate_paired_AB_BA',
    balancedOrderCounts: {
      AB: orderPlan.filter(o => o === 'AB').length,
      BA: orderPlan.filter(o => o === 'BA').length,
    },
    approvedPaidCeilingUsd,
    actualExternalPaidSpendUsd: 0,
    livePaid120RootHoldout: {
      status: approvedPaidCeilingUsd === null ? 'unmeasured_no_paid_budget_ceiling_and_independent_evaluator_required' : 'budget_present_awaiting_independent_120_root_dataset',
      qualityPassRatePct: null,
      liveModelBilledUsd: null,
      projectedUpperBoundUsdFor768Runs: projected768RunsUpperUsd,
      pilotTokenTelemetry: {
        meanTokensPerModelCall: meanTokensPerCall,
        p95TokensPerModelCall: p95TokensPerCall,
      },
      nextCommandWhenAuthorized: 'LIVE_PAID_EVAL_BUDGET_USD=<approved_usd> HOLDOUT_PACK=<independent_120_jsonl> node scripts/intelligence/evaluate.mjs',
    },
    latencyTelemetryMs: {
      armAP95Ms: percentile95(latencyObservationsA),
      armCP95Ms: percentile95(latencyObservationsC),
      cToAP95Ratio:
        percentile95(latencyObservationsA) > 0
          ? Number((percentile95(latencyObservationsC) / percentile95(latencyObservationsA)).toFixed(3))
          : null,
    },
    developmentPairedResult: paired,
    perRootPairedRecords: roots.map((r, idx) => ({
      rootId: r.id,
      group: r.group,
      order: orderPlan[idx],
      armA: armAResults[idx],
      armC: armCResults[idx],
    })),
  }

  writeFileSync(
    resolve(EVIDENCE_DIR, 'G5-staged-evaluation.json'),
    JSON.stringify(summary, null, 2) + '\n',
    'utf8',
  )
  return summary
}

if (import.meta.main) {
  const maxRoots = process.argv.includes('--all36') ? 36 : 12
  const out = await runStagedPairedEvaluation({ maxRoots })
  console.log(
    JSON.stringify(
      {
        balancedOrderCounts: out.balancedOrderCounts,
        actualExternalPaidSpendUsd: out.actualExternalPaidSpendUsd,
        livePaid120RootHoldout: out.livePaid120RootHoldout,
        latencyTelemetryMs: out.latencyTelemetryMs,
        developmentPairedResult: out.developmentPairedResult,
      },
      null,
      2,
    ),
  )
}
