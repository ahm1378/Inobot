import test from 'node:test'
import assert from 'node:assert/strict'
import {
  buildVerificationVerdict,
  formatDeliverySummary,
  parseTestLogCounts,
} from '../api/dev/verification/verdict.mjs'

test('T009 / A04: verdict strictly distinguishes full pass from skipped, missing, omitted, and known_failure cases', () => {
  // 1. Clean full pass:
  const clean = buildVerificationVerdict({
    criteria: [
      { id: 'c1', label: 'new regression test', required: true, status: 'passed' },
      { id: 'c2', label: 'full suite', required: true, status: 'passed' },
    ],
    omittedFiles: 0,
    hasBaseline: true,
    omittedBaselineMatch: false,
    skippedCount: 0,
    reviewPassed: true,
    baseSha: 'a'.repeat(40),
  })
  assert.equal(clean.outcome, 'passed')
  assert.equal(clean.releaseEligible, true)
  assert.match(formatDeliverySummary(clean), /آزمون تازه و آزمون‌های اصلی قبول شدن/)

  // 2. Skipped tests -> qualified_pass, releaseEligible=false:
  const skippedCounts = parseTestLogCounts('12 passed, 2 skipped in 0.51s')
  assert.equal(skippedCounts.skipped, 2)
  const withSkipped = buildVerificationVerdict({
    criteria: [{ id: 'c1', required: true, status: 'passed' }],
    omittedFiles: 0,
    hasBaseline: true,
    skippedCount: skippedCounts.skipped,
    reviewPassed: true,
  })
  assert.equal(withSkipped.outcome, 'qualified_pass')
  assert.equal(withSkipped.releaseEligible, false)
  assert.match(formatDeliverySummary(withSkipped), /قبولی مشروط/)

  // 3. Omitted files + pre-existing baseline failure -> qualified_pass, releaseEligible=false:
  const omittedKnown = buildVerificationVerdict({
    criteria: [{ id: 'c1', required: true, status: 'passed' }],
    omittedFiles: 7,
    hasBaseline: true,
    omittedBaselineMatch: true,
    preExistingFailures: ['tests/test_cli.py::test_dotenv'],
    reviewPassed: true,
  })
  assert.equal(omittedKnown.outcome, 'qualified_pass')
  assert.equal(omittedKnown.releaseEligible, false)
  assert.equal(omittedKnown.counts.known_failure, 1)
  assert.equal(omittedKnown.counts.missing, 1)
  assert.match(formatDeliverySummary(omittedKnown), /مجوز انتشار یا ادغام خودکار ندارد/)

  // 4. Required criterion failed -> failed even if reviewer said pass:
  const failed = buildVerificationVerdict({
    criteria: [{ id: 'c1', required: true, status: 'failed' }],
    reviewPassed: true,
  })
  assert.equal(failed.outcome, 'failed')
  assert.equal(failed.releaseEligible, false)
})
