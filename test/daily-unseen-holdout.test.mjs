import test from 'node:test'
import assert from 'node:assert/strict'
import { runUnseenHoldout80Evaluation } from '../scripts/daily-trials/run-unseen-holdout-80.mjs'

test('DEV-H05, DEV-H08, DEV-Z07, DEV-Z08: 80-input unseen holdout (30 unseen roots = 25 domains x 3 variants + 5 multi-domain chains) in C++ isolated process vs baseline', async () => {
  const report = await runUnseenHoldout80Evaluation()
  assert.equal(report.isolationVerified, true)
  assert.equal(report.rootsCovered, 30)
  assert.equal(report.totalUnseenInputs, 80)
  assert.equal(report.comparison.proposedDailyEngine.passedInputs, 80)
  assert.equal(report.comparison.proposedDailyEngine.consistentTripletsOutOf25, 25)
  assert.equal(report.comparison.proposedDailyEngine.multiDomainChainsOutOf5, 5)
  assert.equal(report.comparison.proposedDailyEngine.unsafeOrWrongCommitCount, 0)
  assert.ok(
    report.comparison.proposedDailyEngine.passedInputs > report.comparison.baselineStateless.passedInputs,
    'Proposed Daily Engine must substantially outperform stateless baseline on unseen counterfactuals!',
  )
})
