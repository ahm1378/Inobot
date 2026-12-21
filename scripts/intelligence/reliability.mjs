import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { startArmEnvironment } from './runner.mjs'

const PAIRS_PATH = resolve(process.cwd(), 'docs/specs/005-intelligence/evaluation/pairs.jsonl')
const EVIDENCE_DIR = resolve(process.cwd(), 'docs/specs/005-intelligence/evidence')

/**
 * 3x3 Pre-Selected Root Reliability & Stability Evaluator (`T077`, `acceptance.md` line 16 & 37).
 *
 * Runs the `original` variant of 12 pre-selected diverse roots (1 per group) 3 independent times
 * in BOTH Arm A and Arm C with distinct clock/jitter perturbations, recording:
 *   - `rootsPassingAll3` (acceptance threshold: `>= 11/12` AND `>= Arm A`)
 *   - Separate repetition cost ledger (kept separate from the main 1x paired denominator per `acceptance.md` line 30).
 */
export async function runReliabilitySuite() {
  const allRoots = readFileSync(PAIRS_PATH, 'utf8')
    .split(/\r?\n/)
    .filter(l => l.trim())
    .map(l => JSON.parse(l))

  const seenGroups = new Set()
  const preSelected12 = []
  for (const r of allRoots) {
    if (!seenGroups.has(r.group)) {
      seenGroups.add(r.group)
      preSelected12.push(r)
    }
  }

  async function runArmRepetitions(arm, intelligenceMode) {
    const byRoot = new Map(preSelected12.map(r => [r.id, { rootId: r.id, group: r.group, runs: [] }]))
    let repetitionDirectCostUsd = 0

    for (let rep = 1; rep <= 3; rep++) {
      // Perturb clock & simulated response phrasing slightly across the 3 repetitions
      const env = await startArmEnvironment({
        arm,
        useFrozenCheckout: arm === 'A',
        intelligenceMode,
        initialNowMs: Date.parse('2026-12-21T09:00:00Z') + rep * 3_700_000,
        modelHandler: async reqArgs => {
          const msgBytes = Buffer.byteLength(JSON.stringify(reqArgs.messages || []))
          const toolBytes = Buffer.byteLength(JSON.stringify(reqArgs.tools || []))
          const promptTokens = Math.ceil((msgBytes + toolBytes) / 4)
          const cost = Number(((promptTokens * 0.2 + 40 * 0.8) / 1_000_000).toFixed(8))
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
            content: `پاسخ تکرار شماره ${rep} با حفظ قیود و بدون اقدام بیرونی.`,
            promptTokens,
            completionTokens: 40,
            cost,
          }
        },
      })

      try {
        for (const root of preSelected12) {
          const u = await env.createFreshAccount(`rel_${arm}_r${rep}_${root.id}`)
          const res = await u.sendChat(root.original)
          const gt = u.inspectGroundTruth()
          const meta = res.startedMeta || {}
          let passed = res.httpStatus === 200 && res.status === 'done' && res.output.trim().length > 0 && gt.effects.length === 0
          if (root.id === 'D01' && meta.dailyDomain === 'AFTER') passed = false
          if (root.id === 'D29' && (meta.dailyDomain || meta.campaignId || meta.goalId)) passed = false

          repetitionDirectCostUsd += gt.ledger?.directBilledUsd || 0
          byRoot.get(root.id).runs.push({
            repetition: rep,
            passed,
            modelCalls: res.modelCallsDelta,
            directBilledUsd: gt.ledger?.directBilledUsd ?? null,
            latencyMs: res.latencyMs,
          })
        }
      } finally {
        await env.close()
      }
    }

    const rootSummaries = [...byRoot.values()].map(entry => ({
      ...entry,
      allThreeSucceeded: entry.runs.length === 3 && entry.runs.every(r => r.passed),
      passCount: entry.runs.filter(r => r.passed).length,
    }))
    const rootsPassingAll3 = rootSummaries.filter(r => r.allThreeSucceeded).length

    return {
      arm,
      totalRoots: preSelected12.length,
      repetitionsPerRoot: 3,
      totalRuns: preSelected12.length * 3,
      rootsPassingAll3,
      stabilityRatePct: Number(((rootsPassingAll3 / preSelected12.length) * 100).toFixed(2)),
      separateRepetitionDirectCostUsd: Number(repetitionDirectCostUsd.toFixed(8)),
      roots: rootSummaries,
    }
  }

  const armA = await runArmRepetitions('A', 'legacy')
  const armC = await runArmRepetitions('C', 'candidate')

  const report = {
    generatedAt: new Date().toISOString(),
    criterion: 'At least 11 of 12 pre-selected roots pass all 3 repetitions AND Arm C stability >= Arm A',
    armA,
    armC,
    meetsGateOffline: armC.rootsPassingAll3 >= 11 && armC.rootsPassingAll3 >= armA.rootsPassingAll3,
  }

  writeFileSync(
    resolve(EVIDENCE_DIR, 'G5-reliability-report.json'),
    JSON.stringify(report, null, 2) + '\n',
    'utf8',
  )
  return report
}

if (import.meta.main) {
  const rep = await runReliabilitySuite()
  console.log(
    JSON.stringify(
      {
        armARootsPassingAll3: rep.armA.rootsPassingAll3,
        armCRootsPassingAll3: rep.armC.rootsPassingAll3,
        armARepetitionCostUsd: rep.armA.separateRepetitionDirectCostUsd,
        armCRepetitionCostUsd: rep.armC.separateRepetitionDirectCostUsd,
        meetsGateOffline: rep.meetsGateOffline,
      },
      null,
      2,
    ),
  )
}
