// Reproducible Performance Benchmark (Fixed Input, Warm-Up, Median/p95/Dispersion, Before/After Equivalence) & Concurrency Race Detector (T088 · FR13, FR14 · A13, A25).
//
// Invariants (contracts/verification.md §آزمون متناسب نوع کار & tasks.md T088):
//   1. Runs `warmupIterations` first (discarded from statistics so JIT warm-up noise doesn't skew data),
//      then `measuredIterations` on a FIXED deterministic input (`fixedInput`).
//   2. Reports `medianMs`, `p95Ms`, `meanMs`, `stdDevMs`, `minMs`, `maxMs`, `heapDeltaBytes`, and
//      compares `baselineFn` vs `optimizedFn`, verifying that both produce the EXACT same output digest
//      (`functionalEquivalenceVerified === true`) so a "fast but wrong" optimization is immediately rejected!
//   3. `detectConcurrencyRace`: fires `concurrency` overlapping async workers at a shared operation and
//      verifies post-invariant (`invariantCheckFn`), deterministically catching lost-update / double-spend races.

import { performance } from 'node:perf_hooks'
import { createHash } from 'node:crypto'
import { fail } from '../../store.mjs'

function sha256Hex(val) {
  return createHash('sha256').update(JSON.stringify(val)).digest('hex')
}

function computeStats(samplesMs) {
  const sorted = [...samplesMs].sort((a, b) => a - b)
  const n = sorted.length
  const mid = Math.floor(n / 2)
  const medianMs = n % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
  const p95Idx = Math.min(n - 1, Math.ceil(n * 0.95) - 1)
  const p95Ms = sorted[p95Idx]
  const meanMs = sorted.reduce((a, b) => a + b, 0) / n
  const variance = sorted.reduce((acc, x) => acc + (x - meanMs) ** 2, 0) / n
  const stdDevMs = Math.sqrt(variance)
  return {
    samplesCount: n,
    minMs: Number(sorted[0].toFixed(4)),
    medianMs: Number(medianMs.toFixed(4)),
    p95Ms: Number(p95Ms.toFixed(4)),
    maxMs: Number(sorted[n - 1].toFixed(4)),
    meanMs: Number(meanMs.toFixed(4)),
    stdDevMs: Number(stdDevMs.toFixed(4)),
    cvPercent: meanMs > 0 ? Number(((stdDevMs / meanMs) * 100).toFixed(2)) : 0,
  }
}

async function profileSingleFunction({ fn, fixedInput, warmupIterations, measuredIterations }) {
  for (let i = 0; i < warmupIterations; i++) {
    await fn(fixedInput)
  }
  const heapBefore = process.memoryUsage().heapUsed
  const samples = []
  let lastOutput = null
  for (let i = 0; i < measuredIterations; i++) {
    const t0 = performance.now()
    lastOutput = await fn(fixedInput)
    const dt = performance.now() - t0
    samples.push(dt)
  }
  const heapAfter = process.memoryUsage().heapUsed
  return {
    stats: computeStats(samples),
    warmupIterations,
    measuredIterations,
    heapDeltaBytes: Math.max(0, heapAfter - heapBefore),
    outputDigest: sha256Hex(lastOutput),
  }
}

export async function compareBeforeAfterPerformance({
  fixedInput,
  baselineFn,
  candidateFn,
  warmupIterations = 5,
  measuredIterations = 25,
}) {
  if (typeof baselineFn !== 'function' || typeof candidateFn !== 'function') {
    fail(400, 'توابع پایه ( قبل ) و بهینه‌شده ( بعد ) برای مقایسهٔ عملکرد الزامی هستند.')
  }
  const fixedInputDigest = sha256Hex(fixedInput)
  const before = await profileSingleFunction({
    fn: baselineFn,
    fixedInput,
    warmupIterations,
    measuredIterations,
  })
  const after = await profileSingleFunction({
    fn: candidateFn,
    fixedInput,
    warmupIterations,
    measuredIterations,
  })

  const functionalEquivalenceVerified = before.outputDigest === after.outputDigest
  const medianSpeedupRatio =
    after.stats.medianMs > 0
      ? Number((before.stats.medianMs / after.stats.medianMs).toFixed(3))
      : 1

  return {
    fixedInputDigest,
    warmupIterations,
    measuredIterations,
    functionalEquivalenceVerified,
    before: before.stats,
    after: after.stats,
    beforeHeapDeltaBytes: before.heapDeltaBytes,
    afterHeapDeltaBytes: after.heapDeltaBytes,
    medianSpeedupRatio,
    improved: functionalEquivalenceVerified && after.stats.medianMs < before.stats.medianMs,
  }
}

export async function runConcurrencyRaceProbe({
  rounds = 5,
  concurrency = 10,
  setupStateFn, // async () => state
  concurrentWorkerFn, // async (state, workerIndex) => result
  verifyInvariantFn, // async (state, workerResults) => { ok: boolean, detail?: string }
}) {
  const violations = []
  for (let r = 0; r < rounds; r++) {
    const state = await setupStateFn()
    const workers = Array.from({ length: concurrency }, (_, idx) => concurrentWorkerFn(state, idx))
    const results = await Promise.all(workers)
    const check = await verifyInvariantFn(state, results)
    if (!check.ok) {
      violations.push({ round: r + 1, detail: check.detail || 'race_invariant_violated' })
    }
  }
  return {
    raceDetected: violations.length > 0,
    roundsExecuted: rounds,
    concurrency,
    violationsCount: violations.length,
    violations,
  }
}
