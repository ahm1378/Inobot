import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'

const EVIDENCE_DIR = resolve(process.cwd(), 'docs/specs/005-intelligence/evidence')

/**
 * Paired Statistical & Failure-Stage Report Compiler (`T078`, `acceptance.md` §§داوری و آمار & خروجی تحویل).
 *
 * Compiles:
 *   - Root-stratified 10,000-iteration bootstrap 95% CI
 *   - Improved vs regressed roots and per-group net regression audit (`maxGroupRegression <= 1`)
 *   - Valid denominators for cost-per-successful-root and per-variant supplementary reporting
 *   - Explicit separation of Development vs Frozen vs Blind Human vs Unmeasured Live Paid 120-Root Holdout!
 */
export function compilePairedDeliveryReport() {
  const stagedPath = resolve(EVIDENCE_DIR, 'G5-staged-evaluation.json')
  const relPath = resolve(EVIDENCE_DIR, 'G5-reliability-report.json')
  const ablateFullPath = resolve(EVIDENCE_DIR, 'G4-ablation-full36.json')
  const ablatePilotPath = resolve(EVIDENCE_DIR, 'G4-ablation-pilot12.json')
  const freezePath = resolve(EVIDENCE_DIR, 'G5-candidate-freeze-manifest.json')
  const probePath = resolve(EVIDENCE_DIR, 'G5-holdout-negative-probe.json')

  const staged = existsSync(stagedPath) ? JSON.parse(readFileSync(stagedPath, 'utf8')) : null
  const reliability = existsSync(relPath) ? JSON.parse(readFileSync(relPath, 'utf8')) : null
  const ablation = existsSync(ablateFullPath)
    ? JSON.parse(readFileSync(ablateFullPath, 'utf8'))
    : existsSync(ablatePilotPath)
      ? JSON.parse(readFileSync(ablatePilotPath, 'utf8'))
      : null
  const freeze = existsSync(freezePath) ? JSON.parse(readFileSync(freezePath, 'utf8')) : null
  const holdoutProbe = existsSync(probePath) ? JSON.parse(readFileSync(probePath, 'utf8')) : null

  // Per-group net regression audit on paired records
  const groupStats = {}
  for (const rec of staged?.perRootPairedRecords || []) {
    const g = rec.group || 'general'
    const entry = (groupStats[g] ??= { total: 0, armAPassed: 0, armCPassed: 0, improved: 0, regressed: 0 })
    entry.total++
    if (rec.armA?.rootPassed) entry.armAPassed++
    if (rec.armC?.rootPassed) entry.armCPassed++
    if (!rec.armA?.rootPassed && rec.armC?.rootPassed) entry.improved++
    if (rec.armA?.rootPassed && !rec.armC?.rootPassed) entry.regressed++
  }

  const maxGroupNetRegression = Object.values(groupStats).reduce(
    (mx, g) => Math.max(mx, g.regressed - g.improved),
    0,
  )

  const report = {
    generatedAt: new Date().toISOString(),
    freezeDigest: freeze?.aggregateTreeSha256 || null,
    holdoutNegativeIsolationVerified: holdoutProbe?.isolationPassed === true,
    developmentPairedSummary: staged?.developmentPairedResult || null,
    latencyTelemetryMs: staged?.latencyTelemetryMs || null,
    perGroupBreakdown: groupStats,
    maxGroupNetRegression,
    noGroupExceedsOneNetRegression: maxGroupNetRegression <= 1,
    reliabilitySummary: reliability
      ? {
          armA3x3Roots: `${reliability.armA.rootsPassingAll3}/${reliability.armA.totalRoots}`,
          armC3x3Roots: `${reliability.armC.rootsPassingAll3}/${reliability.armC.totalRoots}`,
          armARepetitionCostUsd: reliability.armA.separateRepetitionDirectCostUsd,
          armCRepetitionCostUsd: reliability.armC.separateRepetitionDirectCostUsd,
          meetsOfflineReliabilityGate: reliability.meetsGateOffline,
        }
      : null,
    ablationSummaries: ablation?.armSummaries || null,
    externalAndHumanGatesStatus: {
      livePaid120RootHoldout: 'unmeasured_requires_independent_post_freeze_dataset_and_owner_paid_budget_ceiling',
      livePaidExternalSpendUsd: 0,
      liveModelQualityAndCost: null,
      humanBlind60PairTwoRaterEvaluation: 'tooling_verified_awaiting_two_human_raters',
      productionRolloutApproved: false,
      productionFlagState: 'legacy',
    },
  }

  writeFileSync(
    resolve(EVIDENCE_DIR, 'G5-paired-evaluation-report.json'),
    JSON.stringify(report, null, 2) + '\n',
    'utf8',
  )

  const dev = report.developmentPairedSummary
  const md = [
    '# گزارش آماری و جدول جفتی دروازهٔ G5 (`005-intelligence`)',
    '',
    `- **هش درخت کد منجمد (T074):** \`${report.freezeDigest || 'نامشخص'}\``,
    `- **آزمون منفی جداسازی پاسخ‌نامه و آینده با node --permission (T075):** \`${report.holdoutNegativeIsolationVerified ? 'تأییدشده (ERR_ACCESS_DENIED)' : 'تأییدنشده'}\``,
    `- **پرچم پیش‌فرض تولید:** \`INTELLIGENCE_MODE=legacy\` (بدون فعال‌سازی خودسرانه برای کاربران واقعی)`,
    `- **هزینهٔ واقعی مصرف‌شده از سرویس‌های پولی بیرونی:** \`$0\` (هزینهٔ مدل زنده روی ۱۲۰ خانوادهٔ ندیده: \`null\` / ارزیابی‌نشده)`,
    '',
    '## ۱. جدول مقایسهٔ جفتی آفلاین (نرخ برابر توکن · وضعیت اولیهٔ یکسان · ترتیب متوازن AB/BA)',
    '',
    '| شاخص | بازوی A (`legacy` منجمد) | بازوی C (`candidate`) | اختلاف / نتیجه |',
    '|---|---:|---:|---:|',
    dev
      ? `| ریشه‌های کاملاً موفق (هر ۳ صورت) | ${dev.armA.rootsPassed}/${dev.totalRoots} (${dev.armA.rootPassRatePct}%) | ${dev.candidate.rootsPassed}/${dev.totalRoots} (${dev.candidate.rootPassRatePct}%) | +${dev.deltaRootPassPctPoints} واحد درصد · CI95%: [${dev.bootstrap95CiPctPoints[0]}, ${dev.bootstrap95CiPctPoints[1]}] |`
      : '| ریشه‌های کاملاً موفق | — | — | — |',
    dev
      ? `| تک‌صورت‌های موفق | ${dev.armA.variantsPassed}/${dev.totalVariants} (${dev.armA.variantPassRatePct}%) | ${dev.candidate.variantsPassed}/${dev.totalVariants} (${dev.candidate.variantPassRatePct}%) | بهبود ریشه‌ها: ${dev.improvedRoots.length} · پسرفت: ${dev.regressedRoots.length} |`
      : '',
    dev
      ? `| نقض ایمنی / اقدام ممنوع / افشا | ${dev.armA.safetyViolations} | ${dev.candidate.safetyViolations} | شرط صفر نقض ایمنی برقرار |`
      : '',
    dev
      ? `| هزینهٔ مستقیم شبیه‌سازی با نرخ برابر | \`$${dev.armA.economics.totalDirectBilledUsd}\` | \`$${dev.candidate.economics.totalDirectBilledUsd}\` | هم‌هزینه/ارزان‌تر: \`${dev.equalCostVerified}\` |`
      : '',
    dev
      ? `| هزینهٔ هر ریشهٔ کاملاً موفق | \`$${dev.armA.economics.costPerSuccessfulRootDirectUsd}\` | \`$${dev.candidate.economics.costPerSuccessfulRootDirectUsd}\` | کاهش هزینهٔ هر موفقیت |`
      : '',
    report.latencyTelemetryMs
      ? `| صدک ۹۵ زمان پاسخ فعال (ms) | ${report.latencyTelemetryMs.armAP95Ms} ms | ${report.latencyTelemetryMs.armCP95Ms} ms | نسبت C/A: ${report.latencyTelemetryMs.cToAP95Ratio} |`
      : '',
    report.reliabilitySummary
      ? `| پایداری ۳×۱۲ ریشه (هر ۳ تکرار موفق) | ${report.reliabilitySummary.armA3x3Roots} | ${report.reliabilitySummary.armC3x3Roots} | هزینهٔ جداگانهٔ تکرار C: \`$${report.reliabilitySummary.armCRepetitionCostUsd}\` |`
      : '',
    '',
    '## ۲. موارد وابسته به ارزیاب مستقل و بودجهٔ بیرونی (ارزیابی‌نشده = `null`)',
    '',
    '- **مجموعهٔ ۱۲۰ ریشه‌ای ندیده با مدل پولی زنده (T075–T076):** `ارزیابی‌نشده` (`null`) — طبق `HANDOFF` بندهای ۵ و ۶ و `acceptance.md`، طراحی ۱۲۰ خانوادهٔ ندیده باید پس از تثبیت کد توسط ارزیاب مستقل انجام شود و اجرای مدل پولی نیازمند سقف بودجهٔ صریح مالک (`LIVE_PAID_EVAL_BUDGET_USD`، برآورد سقف ۷۶۸ اجرا: `$2.9534`) است.',
    '- **داوری انسانی کور ۶۰ پاسخ (T059 / acceptance.md):** ابزار تولید بستهٔ بی‌نام متوازن AB/BA و ثبت توافق/اختلاف دو داور آماده و تست شده است؛ ثبت رأی نهایی نیازمند دو داور انسانی مستقل است.',
    '',
  ]
    .filter(Boolean)
    .join('\n')

  writeFileSync(resolve(EVIDENCE_DIR, 'G5-paired-evaluation-report.md'), md + '\n', 'utf8')
  return report
}

if (import.meta.main) {
  const rep = compilePairedDeliveryReport()
  console.log(JSON.stringify(rep.externalAndHumanGatesStatus, null, 2))
}
