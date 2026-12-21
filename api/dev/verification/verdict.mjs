// Structured Criterion & Run Verification Verdict Builder (T009 · FR14, FR19 · A04).
//
// Enforces contracts/verification.md:
//   - Criterion verdicts: 'passed' | 'known_failure' | 'failed' | 'skipped' | 'missing' | 'inconclusive' | 'unknown'
//   - Any omitted files, omitted-suite baseline failure, missing baseline, or skipped tests MUST
//     yield `outcome: 'qualified_pass'` and `releaseEligible: false` — never claiming unconditional
//     full suite pass ("همهٔ تست‌ها پاس شدند" / "آزمون تازه و آزمون‌های اصلی قبول شدن.").

export const CRITERION_VERDICTS = Object.freeze([
  'passed',
  'known_failure',
  'failed',
  'skipped',
  'missing',
  'inconclusive',
  'unknown',
])

export function parseTestLogCounts(log = '') {
  const text = String(log || '')
  let passed = 0
  let failed = 0
  let skipped = 0

  // Pytest summary e.g. "1 failed, 21 passed, 2 skipped in 0.40s"
  const pytestFailed = text.match(/(\d+)\s+failed\b/i)
  const pytestPassed = text.match(/(\d+)\s+passed\b/i)
  const pytestSkipped = text.match(/(\d+)\s+skipped\b/i)
  if (pytestFailed || pytestPassed || pytestSkipped) {
    passed += Number(pytestPassed?.[1] || 0)
    failed += Number(pytestFailed?.[1] || 0)
    skipped += Number(pytestSkipped?.[1] || 0)
    return { passed, failed, skipped }
  }

  // Node --test TAP / summary e.g. "# pass 4" / "ℹ pass 4"
  const nodePass = text.match(/(?:^#|ℹ)\s*pass\s+(\d+)/m)
  const nodeFail = text.match(/(?:^#|ℹ)\s*fail\s+(\d+)/m)
  const nodeSkip = text.match(/(?:^#|ℹ)\s*skipped\s+(\d+)/m)
  const nodeTodo = text.match(/(?:^#|ℹ)\s*todo\s+(\d+)/m)
  if (nodePass || nodeFail || nodeSkip || nodeTodo) {
    passed += Number(nodePass?.[1] || 0)
    failed += Number(nodeFail?.[1] || 0)
    skipped += Number(nodeSkip?.[1] || 0) + Number(nodeTodo?.[1] || 0)
    return { passed, failed, skipped }
  }

  // Python unittest e.g. "Ran 5 tests in 0.01s\n\nOK (skipped=1)"
  const unittestRan = text.match(/Ran\s+(\d+)\s+tests?\s+in\s+/i)
  if (unittestRan) {
    const total = Number(unittestRan[1] || 0)
    const unitSkip = Number(text.match(/skipped=(\d+)/i)?.[1] || 0)
    const unitFail =
      Number(text.match(/failures=(\d+)/i)?.[1] || 0) +
      Number(text.match(/errors=(\d+)/i)?.[1] || 0)
    skipped += unitSkip
    failed += unitFail
    passed += Math.max(0, total - unitSkip - unitFail)
    return { passed, failed, skipped }
  }

  return { passed, failed, skipped }
}

export function buildVerificationVerdict({
  criteria = [],
  omittedFiles = 0,
  hasBaseline = true,
  omittedBaselineMatch = false,
  preExistingFailures = [],
  skippedCount = 0,
  reviewPassed = true,
  baseSha = null,
}) {
  const normalizedCriteria = criteria.map((c, idx) => {
    const status = CRITERION_VERDICTS.includes(c.status) ? c.status : 'unknown'
    return {
      id: c.id || `crit_${idx + 1}`,
      label: c.label || c.id || `معیار ${idx + 1}`,
      required: c.required !== false,
      status,
      evidence: c.evidence || '',
      baseSha: c.baseSha || baseSha || null,
    }
  })

  if (omittedBaselineMatch || preExistingFailures.length > 0) {
    const labels = preExistingFailures.length ? preExistingFailures : ['baseline_known_failure']
    for (const item of labels) {
      normalizedCriteria.push({
        id: `known_${normalizedCriteria.length + 1}`,
        label: String(item),
        required: false,
        status: 'known_failure',
        evidence: 'matched_baseline_signature',
        baseSha: baseSha || null,
      })
    }
  }

  const omitted = Math.max(0, Number(omittedFiles) || 0)
  if (omitted > 0) {
    normalizedCriteria.push({
      id: 'snapshot_omitted_files',
      label: `${omitted} فایل خارج از Snapshot آرشیو`,
      required: false,
      status: 'missing',
      evidence: `omitted=${omitted}`,
      baseSha: baseSha || null,
    })
  }

  const totalSkipped = Math.max(0, Number(skippedCount) || 0)
  if (totalSkipped > 0) {
    normalizedCriteria.push({
      id: 'suite_skipped_tests',
      label: `${totalSkipped} آزمون ردشده (skipped)`,
      required: false,
      status: 'skipped',
      evidence: `skipped=${totalSkipped}`,
      baseSha: baseSha || null,
    })
  }

  if (!hasBaseline) {
    normalizedCriteria.push({
      id: 'baseline_suite_missing',
      label: 'آزمون پایهٔ کل مخزن تعریف یا اجرا نشد',
      required: false,
      status: 'missing',
      evidence: 'no_baseline_command',
      baseSha: baseSha || null,
    })
  }

  const counts = {
    passed: 0,
    known_failure: 0,
    failed: 0,
    skipped: 0,
    missing: 0,
    inconclusive: 0,
    unknown: 0,
  }
  for (const c of normalizedCriteria) {
    counts[c.status] = (counts[c.status] || 0) + 1
  }

  const anyRequiredFailed = normalizedCriteria.some(
    c => c.required && c.status === 'failed',
  )
  const anyRequiredUnresolved = normalizedCriteria.some(
    c => c.required && ['inconclusive', 'unknown', 'missing', 'skipped'].includes(c.status),
  )

  let outcome
  if (!reviewPassed || anyRequiredFailed) {
    outcome = 'failed'
  } else if (anyRequiredUnresolved || counts.passed === 0) {
    outcome = 'inconclusive'
  } else if (
    omitted > 0 ||
    !hasBaseline ||
    omittedBaselineMatch ||
    counts.known_failure > 0 ||
    counts.skipped > 0 ||
    counts.missing > 0
  ) {
    outcome = 'qualified_pass'
  } else {
    outcome = 'passed'
  }

  const releaseEligible = outcome === 'passed' && reviewPassed

  const caveats = []
  if (omitted > 0) caveats.push(`${omitted} فایل از مخزن در این بسته حذف شده بود`)
  if (counts.known_failure > 0) {
    caveats.push(`${counts.known_failure} شکست ازپیش‌موجود در آزمون پایه همچنان برقرار است`)
  }
  if (counts.skipped > 0) caveats.push(`${totalSkipped || counts.skipped} آزمون رد شده (skipped)`)
  if (!hasBaseline) caveats.push('فقط آزمون تازه اجرا شد و آزمون پایهٔ کامل تعریف نشده بود')

  return {
    outcome,
    releaseEligible,
    omittedFiles: omitted,
    hasBaseline: Boolean(hasBaseline),
    omittedBaselineMatch: Boolean(omittedBaselineMatch),
    reviewPassed: Boolean(reviewPassed),
    counts,
    caveats,
    criteria: normalizedCriteria,
  }
}

export function formatDeliverySummary(verdict) {
  if (!verdict || typeof verdict !== 'object') {
    return 'وضعیت آزمون‌ها نامشخص است و مجوز انتشار صادر نشد.'
  }
  if (verdict.outcome === 'passed' && verdict.releaseEligible) {
    return 'نسخهٔ آزمایش‌شده آماده‌ست. آزمون تازه و آزمون‌های اصلی قبول شدن. می‌تونی کد رو همین‌جا بگیری.'
  }
  if (verdict.outcome === 'qualified_pass') {
    const reasons = verdict.caveats?.length
      ? verdict.caveats.join('؛ ')
      : 'پوشش آزمون کامل نیست'
    return `نسخهٔ آزمایش‌شده با قبولی مشروط آماده‌ست (${reasons}؛ مجوز انتشار یا ادغام خودکار ندارد). می‌تونی کد و جزئیات معیارها رو همین‌جا بگیری.`
  }
  if (verdict.outcome === 'inconclusive') {
    return 'نتیجهٔ آزمون‌ها قطعی نیست (بخشی از معیارها نامشخص یا اجرا نشده است) و مجوز انتشار صادر نشد.'
  }
  return 'آزمون‌های الزامی یا بازبینی مستقل قبول نشدند و نسخه تأیید نشد.'
}
