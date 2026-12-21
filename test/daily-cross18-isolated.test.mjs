import test from 'node:test'
import assert from 'node:assert/strict'
import { runCross18IsolatedEvaluation } from '../scripts/daily-trials/run-cross18-oracle.mjs'

test('DEV-Z01..Z06 & DEV-L16: C++ --permission isolated agent passes all 59/59 CROSS01..CROSS18 oracle checkpoints and Z06 replay/permutation invariants', async () => {
  const report = await runCross18IsolatedEvaluation()
  assert.equal(report.isolationChecks.length, 4)
  assert.ok(report.isolationChecks.every((c) => c.blocked === true))
  assert.equal(report.totalChains, 18)
  assert.equal(report.totalCheckpoints, 59)
  assert.equal(report.passedCheckpoints, 59)
  assert.equal(report.failedCheckpoints, 0)
  assert.equal(report.z06ReplayAndPermutation.allPassed, true)
})
