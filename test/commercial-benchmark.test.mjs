import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  benchmarkLongitudinalMemory,
  loadEmpiricalAnchors,
  simulatePlanEconomics,
  verifyBudgetLedgerEnforcement,
  withVirtualClock,
} from '../api/commercial-benchmark.mjs'
import { MemoryGraph } from '../memory/index.mjs'

const root = fileURLToPath(new URL('../', import.meta.url))

test('empirical anchors match settled repository ledgers and zero-dollar Forge replay', {skip: !existsSync(join(root, 'output/rescue/spend.json')) && 'requires private benchmark ledgers'}, () => {
  const anchors = loadEmpiricalAnchors(root)
  assert.equal(anchors.planPriceUSD, 15)
  assert.equal(anchors.openRouterFeeRate, 0.055)
  assert.equal(anchors.unitCostsUSD.skillReplay, 0)
  assert.equal(anchors.unitCostsUSD.supersetProjectionReplay, 0)
  assert.ok(anchors.unitCostsUSD.skillSynthesis > 0.002 && anchors.unitCostsUSD.skillSynthesis < 0.003)
  assert.ok(anchors.unitCostsUSD.coldCompute > anchors.unitCostsUSD.skillSynthesis)
  assert.ok(anchors.latencySec.replayTimeReductionPct >= 90)
  assert.equal(anchors.empiricalSampleCounts.hiddenTestsPassed, 240)
  assert.equal(anchors.empiricalSampleCounts.rescueVerificationRuns, 168)
})

test('$15/month plan remains profitable across light, pro, heavy, and extreme 9000-task users', async () => {
  const econ = simulatePlanEconomics({ rootDir: root })
  assert.equal(econ.breakEven.structuredDataPaybackRuns, 1)
  assert.equal(econ.breakEven.browserMailPaybackRuns, 2)
  assert.ok(econ.blendedCohort.steadyGrossMarginPct > 60)
  assert.ok(econ.blendedCohort.competitorGrossMarginPct < 0)

  const byId = Object.fromEntries(econ.personas.map(p => [p.id, p]))
  assert.ok(byId.light.steadyMonth.hamrahCompiled.grossMarginPct > 70)
  assert.ok(byId.pro.steadyMonth.hamrahCompiled.grossMarginPct > 65)
  assert.ok(byId.heavy.steadyMonth.hamrahCompiled.grossMarginPct > 50)
  assert.ok(byId.extreme.steadyMonth.hamrahCompiled.grossMarginPct > 30)

  // Without executable skills, extreme 9,000-task workload loses money on both routing-only and competitor
  assert.ok(byId.extreme.steadyMonth.routingOnly.grossMarginPct < 0)
  assert.ok(byId.extreme.steadyMonth.standardAgent.grossMarginPct < -100)

  // Compounding library lowers raw model spend from Month 1 to Month 6 even with 10% monthly schema drift
  for (const p of econ.personas) {
    assert.ok(
      p.steadyMonth.hamrahCompiled.rawModelUSD < p.month1.hamrahCompiled.rawModelUSD,
      `Expected Month 6 model spend < Month 1 for ${p.id}`,
    )
  }

  // Sensitivity worst-case ($6/seat server + 25% monthly schema drift on 4,500-task heavy user) stays positive
  const worstRow = econ.sensitivityMatrix.at(-1)
  const worstScenario = worstRow.scenarios.at(-1)
  assert.equal(worstRow.serverUSDPerSeat, 6)
  assert.equal(worstScenario.driftRatePct, 25)
  assert.ok(worstScenario.grossProfitUSD > 0)

  // Hard SQLite nano-USD reservation cap blocks unbounded downside
  const capProof = await verifyBudgetLedgerEnforcement(10.42)
  assert.equal(capProof.hardCapBlockedOverflow, true)
  assert.ok(capProof.settledSpendUSD <= 10.42)
})

test('MemoryGraph recency boost stays bounded in [0, 1] across multi-year virtual clocks', () => {
  const futureStart = Date.UTC(2031, 0, 1, 0, 0, 0)
  withVirtualClock(futureStart, clock => {
    const db = new DatabaseSync(':memory:')
    try {
      const graph = new MemoryGraph(db)
      const olderTwoTerms = graph.remember('u1', {
        subject: 'پروژه سپهر',
        subjectType: 'project',
        predicate: 'معماری',
        object: 'پایگاه داده توزیع‌شده',
      })
      clock.advanceDays(45)
      const newerOneTerm = graph.remember('u1', {
        subject: 'پروژه بهار',
        subjectType: 'project',
        predicate: 'معماری',
        object: 'فقط حافظه موقت',
      })

      // Single shared term 'معماری': newer (<30d) breaks tie over 45-day-old fact
      assert.equal(graph.recall('u1', 'معماری', 2)[0].id, newerOneTerm.id)
      // Two matching terms 'پروژه سپهر معماری': higher term score always beats recency even in 2031!
      assert.equal(graph.recall('u1', 'معماری سپهر', 2)[0].id, olderTwoTerms.id)
    } finally {
      db.close()
    }
  })
})

test('180-day longitudinal memory benchmark maintains 100% recall, 0% stale/expired/cross-user leaks, and <5ms p99', () => {
  const result = benchmarkLongitudinalMemory({ totalDays: 180, checkpoints: [30, 90, 180] })
  assert.equal(result.checkpoints.length, 3)

  for (const [name, passed] of Object.entries(result.finalInvariants)) {
    assert.equal(passed, true, `Expected longitudinal invariant ${name} to pass`)
  }

  const day180 = result.checkpoints.at(-1)
  assert.ok(day180.activeFacts > 400) // Exceeds 200-row list() window while full index recalls Day 1 facts
  assert.ok(day180.expiredFactsArchived > 100)
  assert.equal(day180.preferences.activePromptItems, 8)
  assert.equal(day180.experience.storedWorkflows, 32)

  // Negative control (fault injection): breaking ephemeral TTL recall MUST fail finalInvariants
  const sabotaged = benchmarkLongitudinalMemory({
    totalDays: 30,
    checkpoints: [30],
    faultInjection: { dropEphemeralRecall: true },
  })
  assert.equal(sabotaged.checkpoints[0].metrics.activeTtlRecallPct, 0)
  assert.equal(sabotaged.finalInvariants.hundredPctActiveTtlRecallAcrossAllCheckpoints, false)
  assert.equal(Object.values(sabotaged.finalInvariants).every(Boolean), false)
})

test('generated commercial HTML report and metrics JSON are offline-safe and synced', {skip: !existsSync(join(root, 'output/commercial/metrics.json')) && 'requires local commercial report'}, () => {
  const htmlFile = join(root, 'output/commercial/index.html')
  const jsonFile = join(root, 'output/commercial/metrics.json')
  assert.equal(existsSync(htmlFile), true)
  assert.equal(existsSync(jsonFile), true)

  const html = readFileSync(htmlFile, 'utf8')
  const metrics = JSON.parse(readFileSync(jsonFile, 'utf8'))

  assert.match(html, /lang="fa" dir="rtl"/)
  assert.match(html, /Content-Security-Policy/)
  assert.doesNotMatch(html, /https?:\/\/cdn/i)
  assert.equal(metrics.planPriceUSD, 15)
  assert.equal(Object.values(metrics.memory.finalInvariants).every(Boolean), true)
})
