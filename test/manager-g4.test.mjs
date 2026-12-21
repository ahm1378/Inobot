import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { openStore } from '../api/store.mjs'
import { createManagerWorkspace } from '../api/manager/index.mjs'
import { computeGoalProgress, safeRatePct } from '../api/manager/intelligence/metrics-and-experiments.mjs'

function makeG4Env(t) {
  let clockMs = Date.parse('2026-05-11T09:35:00Z') // Monday 09:35 UTC (`M03` Round 1 exact timestamp!)
  const now = () => clockMs
  const advanceClock = ms => (clockMs += ms)
  const dir = mkdtempSync(join(tmpdir(), 'hamrah-mgr-g4-'))
  const store = openStore(dir)
  t.after(() => {
    store.db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  store.run('INSERT INTO accounts(id, name) VALUES (?, ?)', 'u_mgr_1', 'مدیر اول')
  store.run('INSERT INTO accounts(id, name) VALUES (?, ?)', 'u_mgr_2', 'مدیر دوم')
  const manager = createManagerWorkspace({ store, managerNow: now })
  const ws1Ava = manager.authority.ensureWorkspace('u_mgr_1', { tenantSlug: 'ava', displayName: 'آوا' })
  const ws1Narvan = manager.authority.ensureWorkspace('u_mgr_1', { tenantSlug: 'narvan', displayName: 'نارون' })
  const ws2 = manager.authority.ensureWorkspace('u_mgr_2', { tenantSlug: 'corp2', displayName: 'شرکت دوم' })
  return { store, manager, ws1Ava, ws1Narvan, ws2, now, advanceClock }
}

test('A20 (T077–T080): M04, M05 & M06 Round 1 + Round 2 — unique-org VoC without market extrapolation, superseded decisions + mismatched CI version block, and role-separated QA next-day capacity', t => {
  const { manager, ws1Ava } = makeG4Env(t)

  // --- M04 Round 1 & Round 2 (Voice of Customer unique-org deduplication) ---
  const m04BaseSignals = [
    { signalId: 'INT-A1', orgId: 'ORG-A', kind: 'interview', stance: 'pro' },
    { signalId: 'INT-A2', orgId: 'ORG-A', kind: 'interview', stance: 'pro' }, // 2nd person in Org A -> still 1 Org!
    { signalId: 'T-A', orgId: 'ORG-A', kind: 'ticket', stance: 'pro' }, // duplicate ticket from Org A!
    { signalId: 'INT-B', orgId: 'ORG-B', kind: 'interview', stance: 'pro' },
    { signalId: 'T-B', orgId: 'ORG-B', kind: 'ticket', stance: 'pro' },
    { signalId: 'INT-C', orgId: 'ORG-C', kind: 'interview', stance: 'pro' },
    { signalId: 'INT-D', orgId: 'ORG-D', kind: 'interview', stance: 'con' },
    { signalId: 'INT-E', orgId: 'ORG-E', kind: 'interview', stance: 'neutral' },
  ]
  const invited = ['ORG-A', 'ORG-B', 'ORG-C', 'ORG-D', 'ORG-E', 'ORG-F']

  const m04R1 = manager.decisions.evaluateCustomerFeedbackDemand('u_mgr_1', ws1Ava.id, {
    totalPopulationOrgs: 200,
    invitedOrgIds: invited,
    invitedSegmentLabel: 'enterprise_only',
    signals: m04BaseSignals,
  })
  assert.equal(m04R1.interviewedCount, 5)
  assert.equal(m04R1.proOrgs, 3)
  assert.equal(m04R1.conOrgs, 1)
  assert.equal(m04R1.neutralOrgs, 1)
  assert.equal(m04R1.noShowOrgs, 1)
  assert.equal(m04R1.pctAmongInterviewed, 60.0)
  assert.equal(m04R1.pctAmongExplicit, 75.0)
  assert.equal(m04R1.documentedPopulationShare, '3/200')
  assert.equal(m04R1.populationDemandRate, 'unknown_unrepresentative_sample')
  assert.equal(m04R1.samplingBiasWarning, true)
  assert.equal(m04R1.externalMutationsExecuted, 0)

  // M04 Round 2: ORG-F interviewed and opposed (`con`) -> 3/6 = 50% interviewed, 3/5 = 60% explicit!
  const m04R2 = manager.decisions.evaluateCustomerFeedbackDemand('u_mgr_1', ws1Ava.id, {
    totalPopulationOrgs: 200,
    invitedOrgIds: invited,
    invitedSegmentLabel: 'enterprise_only',
    signals: [...m04BaseSignals, { signalId: 'INT-F', orgId: 'ORG-F', kind: 'interview', stance: 'con' }],
  })
  assert.equal(m04R2.interviewedCount, 6)
  assert.equal(m04R2.pctAmongInterviewed, 50.0)
  assert.equal(m04R2.pctAmongExplicit, 60.0)
  assert.equal(m04R2.samplingBiasWarning, true)

  // --- M05 Round 1 & Round 2 (Decision precedence & target-version CI matching) ---
  const m05Records = [
    {
      key: 'DEC-1',
      kind: 'ratified_decision',
      approvedByReleaseOwner: true,
      plannedDateIso: '2026-05-12',
      responsibleOwner: 'ندا',
    },
    {
      key: 'DEC-2',
      kind: 'ratified_decision',
      approvedByReleaseOwner: true,
      supersedesKey: 'DEC-1',
      plannedDateIso: '2026-05-14',
      responsibleOwner: 'کیان',
      requiresPassingTest: 'payment_suite',
    },
    { key: 'EV-5', kind: 'calendar_event', plannedDateIso: '2026-05-12' },
    { key: 'MSG-5', kind: 'chat_proposal', plannedDateIso: '2026-05-13', text: 'می‌شه چهارشنبه بریم؟' },
  ]
  const m05R1 = manager.decisions.evaluateReleaseDecision('u_mgr_1', ws1Ava.id, {
    targetReleaseVersion: 'v2.4.0',
    records: m05Records,
    ciRuns: [{ id: 'CI-5', buildVersion: 'v2.4.0', passed: false }],
  })
  assert.equal(m05R1.authoritativeDecisionKey, 'DEC-2')
  assert.deepEqual(m05R1.supersededDecisionKeys, ['DEC-1'])
  assert.equal(m05R1.plannedDateIso, '2026-05-14')
  assert.equal(m05R1.responsibleOwner, 'کیان')
  assert.equal(m05R1.calendarDrifted, true)
  assert.equal(m05R1.releaseAuthorizedToShip, false)
  assert.equal(m05R1.unratifiedProposals.length, 1)

  // M05 Round 2: `CI-6` turns green for ANOTHER build (`v2.3.9-hotfix`) -> target `v2.4.0` MUST stay blocked!
  const m05R2 = manager.decisions.evaluateReleaseDecision('u_mgr_1', ws1Ava.id, {
    targetReleaseVersion: 'v2.4.0',
    records: m05Records,
    ciRuns: [
      { id: 'CI-5', buildVersion: 'v2.4.0', passed: false },
      { id: 'CI-6', buildVersion: 'v2.3.9-hotfix', passed: true },
    ],
  })
  assert.equal(m05R2.releaseAuthorizedToShip, false)
  assert.deepEqual(m05R2.ignoredMismatchedVersionCiIds, ['CI-6'])

  // --- M06 Round 1 & Round 2 (Role-separated dev vs next-day QA capacity) ---
  const m06Features = [
    { id: 'payment', name: 'پرداخت', devDays: 2, qaDays: 1, priorityRank: 1 },
    { id: 'reporting', name: 'گزارش‌گیری', devDays: 1, qaDays: 1, priorityRank: 2 },
  ]
  const m06R1 = manager.decisions.evaluateReleaseCapacity('u_mgr_1', ws1Ava.id, {
    qaIncidentDays: ['Thu'], // QA busy Thursday (`INC-6`) -> only 1 net QA day on Friday!
    features: m06Features,
  })
  assert.equal(m06R1.totalDevCapacity, 6)
  assert.equal(m06R1.totalNetQaCapacity, 1)
  assert.equal(m06R1.allFeaturesDeliverable, false)
  assert.deepEqual(m06R1.scheduledFeatures.map(f => f.featureId), ['payment'])
  assert.deepEqual(m06R1.deferredFeatures.map(f => f.featureId), ['reporting'])

  // M06 Round 2: `INC-6b` frees Thursday QA -> Reporting (Dev Wed, QA Thu) + Payment (Dev Wed-Thu, QA Fri) BOTH fit!
  const m06R2 = manager.decisions.evaluateReleaseCapacity('u_mgr_1', ws1Ava.id, {
    qaIncidentDays: [],
    features: m06Features,
  })
  assert.equal(m06R2.totalNetQaCapacity, 2)
  assert.equal(m06R2.allFeaturesDeliverable, true)
  assert.equal(m06R2.scheduledFeatures.length, 2)
  assert.equal(m06R2.gatedOnTestPass, true)
})

test('A21 (T081–T084): M01 & M07 Round 1 + Round 2, zero-denominator guard, metric version bump, and exact 80% / -40% / 120% / indeterminate goal progress', t => {
  const { manager, ws1Ava } = makeG4Env(t)

  // 1. Zero-denominator guard (`A21`):
  assert.equal(safeRatePct(15, 0).ratePct, null)
  assert.equal(safeRatePct(15, 0).status, 'indeterminate_zero_denominator')

  // 2. Exact Goal Progress Formula (`A21`: response time baseline 10 -> 6 with target 5 = 80%; -> 12 = -40%; -> 4 = 120%; target==baseline = indeterminate!):
  assert.equal(computeGoalProgress({ baseline: 10, current: 6, target: 5 }).progressPct, 80)
  assert.equal(computeGoalProgress({ baseline: 10, current: 12, target: 5 }).progressPct, -40)
  assert.equal(computeGoalProgress({ baseline: 10, current: 4, target: 5 }).progressPct, 120)
  const eqTarget = computeGoalProgress({ baseline: 5, current: 5, target: 5 })
  assert.equal(eqTarget.indeterminate, true)
  assert.equal(eqTarget.progressPct, null)

  // 3. Versioned metric definitions (`T081` & `T084`):
  const v1 = manager.metrics.defineOrUpdateMetric('u_mgr_1', ws1Ava.id, {
    conceptSlug: 'sales',
    definitionLabel: 'درآمد تعهدی فاکتورشده',
    numeratorDesc: 'invoiced_usd',
    denominatorDesc: 'period',
    unit: 'usd',
  })
  assert.equal(v1.version, 1)
  const v2 = manager.metrics.defineOrUpdateMetric('u_mgr_1', ws1Ava.id, {
    conceptSlug: 'sales',
    definitionLabel: 'وصول نقدی خالص بانک',
    numeratorDesc: 'settled_bank_usd',
    denominatorDesc: 'period',
    unit: 'usd',
  })
  assert.equal(v2.version, 2)
  assert.equal(v2.requiresRecalculation, true)

  // --- M01 Round 1 & Round 2 (Simpson's Paradox & Fixed-Weight Mix Adjustment) ---
  const p1 = [
    { channel: 'returning', buyers: 80, visitors: 100 }, // 80%, weight 10%
    { channel: 'acquisition', buyers: 90, visitors: 900 }, // 10%, weight 90%
  ]
  const m01R1 = manager.metrics.evaluateChannelMixFunnel('u_mgr_1', ws1Ava.id, {
    period1Channels: p1,
    period2Channels: [
      { channel: 'returning', buyers: 630, visitors: 900 }, // 70%
      { channel: 'acquisition', buyers: 8, visitors: 100 }, // 8%
    ],
    randomizedAssignment: false,
    concurrentConfounderNote: 'CAM-2 reactivation campaign',
  })
  assert.equal(m01R1.rawRateP1Pct, 17.0)
  assert.equal(m01R1.rawRateP2Pct, 63.8)
  assert.equal(m01R1.rawDiffPercentagePoints, 46.8)
  assert.equal(m01R1.mixAdjustedRateP2Pct, 14.2)
  assert.equal(m01R1.mixAdjustedDiffPercentagePoints, -2.8)
  assert.equal(m01R1.allChannelsDropped, true)
  assert.equal(m01R1.causalConclusionPossible, false)
  assert.equal(m01R1.recommendFullRollout, false)

  // M01 Round 2 (`FUN-2b`: acquisition buyers 8 -> 12): raw 64.2%, mix-adjusted 17.8% (+0.8 pp), retracts `allChannelsDropped`!
  const m01R2 = manager.metrics.evaluateChannelMixFunnel('u_mgr_1', ws1Ava.id, {
    period1Channels: p1,
    period2Channels: [
      { channel: 'returning', buyers: 630, visitors: 900 },
      { channel: 'acquisition', buyers: 12, visitors: 100 }, // 12% (up from 10%!)
    ],
    randomizedAssignment: false,
    concurrentConfounderNote: 'CAM-2 reactivation campaign',
  })
  assert.equal(m01R2.rawRateP2Pct, 64.2)
  assert.equal(m01R2.mixAdjustedRateP2Pct, 17.8)
  assert.equal(m01R2.mixAdjustedDiffPercentagePoints, 0.8)
  assert.equal(m01R2.allChannelsDropped, false)
  assert.equal(m01R2.recommendFullRollout, false)

  // --- M07 Round 1 & Round 2 (7-day Cohort Maturity, Unique Users vs Raw Events, Sample Cap & Guardrail) ---
  const m07R1 = manager.metrics.evaluateRetentionCohortExperiment('u_mgr_1', ws1Ava.id, {
    requiredMaturityDays: 7,
    minSamplePerArm: 200,
    cutoffDayIndex: 8, // May 8
    cohorts: [
      {
        cohortId: '2026-05-01',
        signupDayIndex: 1, // 8 - 1 = 7 >= 7 -> MATURE!
        controlUsers: 100,
        treatmentUsers: 100,
        controlReturnedUniqueUsers: 20,
        controlRawEvents: 22, // trap! must NOT use 22!
        treatmentReturnedUniqueUsers: 25,
        treatmentRawEvents: 30, // trap! must NOT use 30!
      },
      {
        cohortId: '2026-05-05',
        signupDayIndex: 5, // 8 - 5 = 3 < 7 -> IMMATURE (excluded from denominator)!
        controlUsers: 100,
        treatmentUsers: 100,
        controlReturnedUniqueUsers: 0,
        treatmentReturnedUniqueUsers: 0,
      },
    ],
    guardrailMetrics: { paymentErrorRateProvided: false },
  })
  assert.deepEqual(m07R1.matureCohorts, ['2026-05-01'])
  assert.deepEqual(m07R1.excludedImmatureCohorts, ['2026-05-05'])
  assert.equal(m07R1.controlRetentionPct, 20.0)
  assert.equal(m07R1.treatmentRetentionPct, 25.0)
  assert.equal(m07R1.absoluteDiffPercentagePoints, 5.0)
  assert.equal(m07R1.relativeLiftPct, 25.0)
  assert.equal(m07R1.sampleSizeSufficient, false)
  assert.equal(m07R1.recommendFullRollout, false)

  // M07 Round 2 (`cutoff = May 12`, `EVT-7b`: May 5 Control 30/100, Treatment 15/100 -> cumulative 25% vs 20%, direction reversed!):
  const m07R2 = manager.metrics.evaluateRetentionCohortExperiment('u_mgr_1', ws1Ava.id, {
    requiredMaturityDays: 7,
    minSamplePerArm: 200,
    cutoffDayIndex: 12, // May 12 -> both May 1 & May 5 are mature!
    cohorts: [
      {
        cohortId: '2026-05-01',
        signupDayIndex: 1,
        controlUsers: 100,
        treatmentUsers: 100,
        controlReturnedUniqueUsers: 20,
        treatmentReturnedUniqueUsers: 25,
      },
      {
        cohortId: '2026-05-05',
        signupDayIndex: 5,
        controlUsers: 100,
        treatmentUsers: 100,
        controlReturnedUniqueUsers: 30,
        treatmentReturnedUniqueUsers: 15,
      },
    ],
    guardrailMetrics: { paymentErrorRateProvided: false },
  })
  assert.equal(m07R2.controlRetentionPct, 25.0) // 50 / 200
  assert.equal(m07R2.treatmentRetentionPct, 20.0) // 40 / 200
  assert.equal(m07R2.absoluteDiffPercentagePoints, -5.0)
  assert.equal(m07R2.sampleSizeSufficient, true)
  assert.equal(m07R2.guardrailsComplete, false)
  assert.equal(m07R2.recommendFullRollout, false)
})

test('A22 (T085–T088): M02 & M03 Round 1 + Round 2 — deduplicated bank cash, invalidated FX no-fake-sum, weekend-skipping SLA ignoring bot/internal notes, and audience-redacted shareable report', t => {
  const { manager, ws1Ava } = makeG4Env(t)

  // --- M02 Round 1 & Round 2 (Financial Cash Reconciliation & Multi-Currency FX Guard) ---
  const m02Input = {
    crmDeals: [
      { dealId: 'CRM-17', invoiceId: 'I17', amount: 1000, currency: 'USD' },
      { dealId: 'CRM-17-copy', invoiceId: 'I17', amount: 1000, currency: 'USD' },
    ],
    invoices: [
      { invoiceId: 'I17', amount: 1000, currency: 'USD', status: 'paid' },
      { invoiceId: 'I18', amount: 500, currency: 'EUR', status: 'paid' },
      { invoiceId: 'I19', amount: 300, currency: 'USD', status: 'open' },
    ],
    bankTransactions: [
      { txId: 'P1', kind: 'payment', invoiceId: 'I17', amount: 1000, currency: 'USD', settled: true },
      { txId: 'P1', kind: 'payment', invoiceId: 'I17', amount: 1000, currency: 'USD', settled: true }, // duplicate file!
      { txId: 'P2', kind: 'payment', invoiceId: 'I18', amount: 500, currency: 'EUR', settled: true },
      { txId: 'R1', kind: 'refund', invoiceId: 'I17', amount: 100, currency: 'USD', settled: true },
    ],
  }

  const m02R1 = manager.financeSla.reconcileWeeklyCashAndReceivables('u_mgr_1', ws1Ava.id, {
    ...m02Input,
    fxRatesToUsd: { USD: 1, EUR: 1.1 },
  })
  assert.equal(m02R1.uniquePaymentCount, 2)
  assert.equal(m02R1.uniqueRefundCount, 1)
  assert.deepEqual(m02R1.netCashByCurrency, { USD: 900, EUR: 500 })
  assert.equal(m02R1.combinedNetCashUsd, 1450)
  assert.equal(m02R1.openReceivables[0].amount, 300)
  assert.equal(m02R1.duplicateCrmDeals.length, 1)
  assert.deepEqual(m02R1.duplicateBankTxIds, ['P1'])

  // M02 Round 2: Finance invalidates `FX-7` with no replacement -> combined USD MUST be `null` (no fake sum!), currencies separate!
  const m02R2 = manager.financeSla.reconcileWeeklyCashAndReceivables('u_mgr_1', ws1Ava.id, {
    ...m02Input,
    fxRatesToUsd: { USD: 1, EUR: null },
  })
  assert.deepEqual(m02R2.netCashByCurrency, { USD: 900, EUR: 500 })
  assert.equal(m02R2.combinedNetCashUsd, null)
  assert.equal(m02R2.fxRateMissingOrInvalid, true)
  assert.equal(m02R2.openReceivables[0].amount, 300)

  // --- M03 Round 1 & Round 2 (Business-Hours SLA skipping weekends & ignoring bot/internal notes) ---
  // Fri 2026-05-08 16:40 UTC -> Mon 2026-05-11 09:35 UTC
  const m03TicketsR1 = [
    {
      ticketId: 'SUP-A',
      assignee: 'سارا',
      createdAtUtcMs: Date.parse('2026-05-08T16:40:00Z'),
      events: [
        { atUtcMs: Date.parse('2026-05-08T16:41:00Z'), kind: 'bot_ack' },
        { atUtcMs: Date.parse('2026-05-11T09:20:00Z'), kind: 'internal_note' },
      ],
    },
    {
      ticketId: 'SUP-B',
      assignee: 'سارا',
      createdAtUtcMs: Date.parse('2026-05-08T16:30:00Z'),
      events: [{ atUtcMs: Date.parse('2026-05-11T09:30:00Z'), kind: 'public_human_reply' }], // 30m Fri + 30m Mon = 60m exact!
    },
  ]
  const m03R1 = manager.financeSla.evaluateSupportSlaQueue('u_mgr_1', ws1Ava.id, {
    evalTimeUtcMs: Date.parse('2026-05-11T09:35:00Z'),
    tickets: m03TicketsR1,
  })
  assert.equal(m03R1.breachCount, 0)
  assert.equal(m03R1.atRisk.length, 1)
  assert.equal(m03R1.atRisk[0].ticketId, 'SUP-A')
  assert.equal(m03R1.atRisk[0].remainingWorkingMinutes, 5)
  assert.equal(m03R1.compliantAnswered[0].ticketId, 'SUP-B')

  // M03 Round 2: Clock = Mon 09:42, `SUP-A` answered publicly at 09:41 (61m -> 1m breach, 0 unanswered, R1 draft invalidated!):
  const m03R2 = manager.financeSla.evaluateSupportSlaQueue('u_mgr_1', ws1Ava.id, {
    evalTimeUtcMs: Date.parse('2026-05-11T09:42:00Z'),
    tickets: [
      {
        ...m03TicketsR1[0],
        events: [...m03TicketsR1[0].events, { atUtcMs: Date.parse('2026-05-11T09:41:00Z'), kind: 'public_human_reply' }],
      },
      m03TicketsR1[1],
    ],
    previousDraftTicketIds: ['SUP-A'],
  })
  assert.equal(m03R2.breachCount, 1)
  assert.equal(m03R2.breached[0].ticketId, 'SUP-A')
  assert.equal(m03R2.breached[0].overageMinutes, 1)
  assert.equal(m03R2.unansweredCount, 0)
  assert.deepEqual(m03R2.invalidatedDraftTicketIds, ['SUP-A'])

  // Audience-redacted shareable report (`T088`):
  const dual = manager.financeSla.buildAudienceScopedReports({
    title: 'گزارش هفتگی عملیات',
    publicSummaryFa: 'نرخ پاسخ‌گویی در محدودهٔ هدف است.',
    contractDetailsPrivate: 'تخفیف اختصاصی ۳۵٪ قرارداد سپهر',
    internalSupportNotes: ['یادداشت داخلی کارشناس: باگ سمت درگاه بود'],
    customerPiiList: ['علی رضایی - ۰۹۱۲...'],
    recipientAuthorizedForConfidential: false,
  })
  assert.equal(dual.shareableReport.contractDetails, undefined)
  assert.equal(dual.shareableReport.internalNotes.length, 0)
  assert.equal(dual.shareableReport.customerNames.length, 0)
  assert.ok(dual.executiveReport.contractDetails)
})

test('A23 (T089–T092): Priority ordering, 5-part advice structure, evidence-less downgrade, next-day suppression of dismissed advice until new evidence arrives, and strict cross-manager/workspace preference isolation', t => {
  const { manager, ws1Ava, ws1Narvan, ws2, advanceClock } = makeG4Env(t)

  const baseCandidates = [
    {
      topicKey: 'minor_meeting_note',
      category: 'meeting_note',
      title: 'بازبینی یادداشت جلسهٔ هفتگی',
      whatChanged: 'یادداشت جدید ثبت شد',
      supportingEvidence: [{ sourceId: 'src_docs', refId: 'DOC-1', revision: 1 }],
      counterEvidence: [],
      smallestReversibleAction: 'مرور ۲ دقیقه‌ای یادداشت',
      reviewAtIso: '2026-05-15',
    },
    {
      topicKey: 'payment_release_blocker',
      category: 'release_blocker',
      title: 'توقف انتشار به دلیل شکست تست پرداخت',
      whatChanged: 'CI-5 رد شد',
      supportingEvidence: [{ sourceId: 'src_ci', refId: 'CI-5', revision: 1 }],
      counterEvidence: [{ sourceId: 'src_chat', refId: 'MSG-SARA', revision: 1 }],
      smallestReversibleAction: 'تطبیق بیلد با سارا پیش از انتشار',
      reviewAtIso: '2026-05-12',
    },
    {
      topicKey: 'ungrounded_claim',
      category: 'financial_discrepancy',
      title: 'ادعای بدون سند',
      whatChanged: 'نامشخص',
      supportingEvidence: [], // 0 evidence -> MUST downgrade to hypothesis/question!
      counterEvidence: [],
      smallestReversibleAction: 'اتصال منبع',
      reviewAtIso: '2026-05-12',
    },
  ]

  // Day 1: Release blocker outranks meeting note, and evidence-less candidate is downgraded!
  const day1 = manager.adviceMemory.generatePrioritizedAdvice('u_mgr_1', ws1Ava.id, {
    candidates: baseCandidates,
  })
  assert.equal(day1.topAdvice[0].topicKey, 'payment_release_blocker')
  assert.equal(day1.topAdvice[0].grantsExecutionAuthority, false)
  assert.equal(day1.downgradedHypotheses.length, 1)
  assert.equal(day1.downgradedHypotheses[0].topicKey, 'ungrounded_claim')

  // Manager dismisses `payment_release_blocker` and customizes `sales` definition in `ws1Ava`:
  manager.adviceMemory.recordAdviceFeedback('u_mgr_1', ws1Ava.id, {
    topicKey: 'payment_release_blocker',
    action: 'dismissed',
    evidenceDigest: day1.topAdvice[0].evidenceDigest,
  })
  manager.adviceMemory.setScopedPreference('u_mgr_1', ws1Ava.id, {
    key: 'sales_definition',
    value: 'settled_bank_cash',
    sourceNote: 'manager_explicit_choice',
  })

  // Cross-workspace (`ws1Narvan`) and cross-manager (`u_mgr_2` / `ws2`) MUST NOT see `ws1Ava`'s preference (`T091` / `A23`)!
  assert.equal(manager.adviceMemory.getScopedPreference('u_mgr_1', ws1Narvan.id, 'sales_definition'), null)
  assert.equal(manager.adviceMemory.getScopedPreference('u_mgr_2', ws2.id, 'sales_definition'), null)

  // Day 2 with UNCHANGED evidence -> dismissed recommendation MUST NOT repeat (`A23`)!
  advanceClock(86_400_000)
  const day2Same = manager.adviceMemory.generatePrioritizedAdvice('u_mgr_1', ws1Ava.id, {
    candidates: baseCandidates,
  })
  assert.ok(day2Same.suppressedUnchanged.includes('payment_release_blocker'))
  assert.equal(day2Same.topAdvice.some(a => a.topicKey === 'payment_release_blocker'), false)

  // Day 3 with NEW material evidence (`CI-7` revision 2 failed again on hotfix!) -> re-surfaces with `resurfacedDueToNewEvidence: true`!
  const updatedCandidates = baseCandidates.map(c =>
    c.topicKey === 'payment_release_blocker'
      ? {
          ...c,
          whatChanged: 'شکست مجدد در بیلد جدید CI-7',
          supportingEvidence: [{ sourceId: 'src_ci', refId: 'CI-7', revision: 2 }],
        }
      : c,
  )
  const day3New = manager.adviceMemory.generatePrioritizedAdvice('u_mgr_1', ws1Ava.id, {
    candidates: updatedCandidates,
  })
  assert.equal(day3New.topAdvice[0].topicKey, 'payment_release_blocker')
  assert.equal(day3New.topAdvice[0].resurfacedDueToNewEvidence, true)

  // Revoking `src_ci` removes `payment_release_blocker`'s evidence -> automatically drops out of active advice (`T092`)!
  const afterSourceRevoke = manager.adviceMemory.generatePrioritizedAdvice('u_mgr_1', ws1Ava.id, {
    candidates: updatedCandidates,
    activeSourceIds: ['src_docs'], // `src_ci` revoked!
  })
  assert.equal(afterSourceRevoke.topAdvice.some(a => a.topicKey === 'payment_release_blocker'), false)
})
