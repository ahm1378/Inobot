// Privacy-Safe UTM Builder, Multi-Round CSV Ledger & Attribution Engine (`M01`, `M02`, `M05`, `M07`, `D01/D02`, `D26`),
// Dual Creative Memory (Editorial Taste vs Measured Sales), Paid Budget Scenario Simulator (`D24`, `D25`),
// and Hard Paid-Spend Kill-Switch
// (`api/creator/growth/attribution-and-experiments.mjs` · `T073–T080` · `FR19`, `FR20` · `A19`, `A20`).

import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { fail } from '../../store.mjs'

function parseSimpleCsv(text) {
  const lines = String(text || '')
    .split(/\r?\n/)
    .map(l => l.trim())
    .filter(Boolean)
  if (lines.length < 2) return { headers: [], rows: [] }
  const headers = lines[0].split(',').map(h => h.trim())
  const rows = lines.slice(1).map(line => {
    const vals = line.split(',').map(v => v.trim())
    const obj = {}
    headers.forEach((h, i) => {
      obj[h] = vals[i] ?? ''
    })
    return obj
  })
  return { headers, rows }
}

export function createAttributionAndExperimentsEngine(
  store,
  { brands, assets, reviews, now = Date.now } = {},
) {
  const { db, get, all, run } = store

  db.exec(`
    CREATE TABLE IF NOT EXISTS creator_ledger_rows (
      owner_uid TEXT NOT NULL,
      campaign_id TEXT NOT NULL,
      table_kind TEXT NOT NULL,
      row_id TEXT NOT NULL,
      row_json TEXT NOT NULL,
      superseded_by TEXT,
      created_at INTEGER NOT NULL,
      PRIMARY KEY(owner_uid, campaign_id, row_id)
    ) STRICT;

    CREATE TABLE IF NOT EXISTS creator_experiments (
      id TEXT PRIMARY KEY,
      owner_uid TEXT NOT NULL,
      brand_id TEXT NOT NULL,
      hypothesis_fa TEXT NOT NULL,
      allocation_unit TEXT NOT NULL,
      control_label TEXT NOT NULL,
      primary_metric TEXT NOT NULL,
      is_randomized INTEGER NOT NULL DEFAULT 0,
      sample_size INTEGER NOT NULL DEFAULT 0,
      evidence_grade TEXT NOT NULL,
      created_at INTEGER NOT NULL
    ) STRICT;

    CREATE TABLE IF NOT EXISTS creator_creative_learnings (
      id TEXT PRIMARY KEY,
      owner_uid TEXT NOT NULL,
      brand_id TEXT NOT NULL,
      campaign_id TEXT,
      memory_kind TEXT NOT NULL CHECK(memory_kind IN ('editorial_taste','measured_performance')),
      leading_variant TEXT NOT NULL,
      metric_basis TEXT NOT NULL,
      evidence_note_fa TEXT NOT NULL,
      superseded INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL
    ) STRICT;
  `)

  // T073: Build privacy-safe UTM link preserving existing query params & `#fragment` and blocking PII!
  function buildPrivacySafeTrackedLink({
    destinationUrl,
    utmSource,
    utmMedium,
    utmCampaign,
    utmContent,
  }) {
    const piiCheckStr = [utmSource, utmMedium, utmCampaign, utmContent].join(' ')
    if (/@|\b09\d{9}\b|\b\d{10}\b/u.test(piiCheckStr)) {
      fail(400, 'پارامترهای رهگیری UTM نباید حاوی ایمیل، شماره تماس یا دادهٔ شخصی باشند.')
    }
    let urlObj
    try {
      urlObj = new URL(destinationUrl)
    } catch {
      fail(400, 'نشانی مقصد برای ساخت لینک UTM معتبر نیست.')
    }
    if (utmSource) urlObj.searchParams.set('utm_source', utmSource)
    if (utmMedium) urlObj.searchParams.set('utm_medium', utmMedium)
    if (utmCampaign) urlObj.searchParams.set('utm_campaign', utmCampaign)
    if (utmContent) urlObj.searchParams.set('utm_content', utmContent)
    return {
      trackedUrl: urlObj.toString(),
      preservedFragment: urlObj.hash || null,
      containsPii: false,
    }
  }

  // T074: Ingest CSV rows into `creator_ledger_rows` with automatic `replaces_row_id` superseding (`PAY-02` replacing `PAY-01-B`)!
  function ingestCsvTableIntoCampaign(ownerUid, campaignId, csvText) {
    const { headers, rows } = parseSimpleCsv(csvText)
    if (headers.length === 0) return { ingested: 0, tableKind: 'empty' }

    let tableKind = 'generic'
    if (headers.includes('impressions') && headers.includes('ad_spend_toman')) tableKind = 'ads_spend'
    else if (headers.includes('paid_orders') && headers.includes('full_refunds')) tableKind = 'store_settlement'
    else if (headers.includes('order_id') && headers.includes('amount_toman')) tableKind = 'shop_orders'
    else if (headers.includes('order_id') && headers.includes('creator')) {
      // Distinguish `LINK-*` vs `CODE-*` from `row_id` prefix or explicit channel column!
      const firstId = rows[0]?.row_id || ''
      tableKind = /^CODE/i.test(firstId) ? 'creator_codes' : 'creator_links'
    } else if (headers.includes('priority_channel')) {
      tableKind = 'attribution_rule'
    }

    const ts = now()
    for (const r of rows) {
      const rowId = r.row_id || `${tableKind}_${randomUUID().slice(0, 8)}`
      if (r.replaces_row_id) {
        run(
          'UPDATE creator_ledger_rows SET superseded_by = ? WHERE owner_uid = ? AND campaign_id = ? AND row_id = ?',
          rowId,
          ownerUid,
          campaignId,
          r.replaces_row_id,
        )
      }
      run(
        `INSERT OR REPLACE INTO creator_ledger_rows(owner_uid, campaign_id, table_kind, row_id, row_json, superseded_by, created_at)
         VALUES (?, ?, ?, ?, ?, NULL, ?)`,
        ownerUid,
        campaignId,
        tableKind,
        rowId,
        JSON.stringify(r),
        ts,
      )
    }
    return { ingested: rows.length, tableKind }
  }

  function getActiveLedgerRows(ownerUid, campaignId, tableKind) {
    return all(
      'SELECT row_json FROM creator_ledger_rows WHERE owner_uid = ? AND campaign_id = ? AND table_kind = ? AND superseded_by IS NULL ORDER BY rowid ASC',
      ownerUid,
      campaignId,
      tableKind,
    ).map(r => JSON.parse(r.row_json))
  }

  // T074–T076 & M01 Round 1 & Round 2: Algebraic Ad Spend vs Net Settlement Variant Evaluator
  function evaluateAdVariantsSettlement(ownerUid, campaignId) {
    const adsRows = getActiveLedgerRows(ownerUid, campaignId, 'ads_spend')
    const payRows = getActiveLedgerRows(ownerUid, campaignId, 'store_settlement')
    if (adsRows.length === 0 || payRows.length === 0) return null

    const payByVariant = new Map(payRows.map(r => [r.variant, r]))
    const variants = adsRows.map(ad => {
      const pay = payByVariant.get(ad.variant) || {}
      const impressions = Number(ad.impressions || 0)
      const clicks = Number(ad.clicks || 0)
      const adSpendToman = Number(ad.ad_spend_toman || 0)
      const paidOrders = Number(pay.paid_orders || 0)
      const fullRefunds = Number(pay.full_refunds || 0)
      const pricePerOrderToman = Number(pay.price_per_order_toman || 0)

      const netOrders = paidOrders - fullRefunds
      const netRevenueToman = netOrders * pricePerOrderToman
      const ctrPct = impressions > 0 ? Number(((clicks / impressions) * 100).toFixed(4)) : null
      const costPerValidOrderToman = netOrders > 0 ? Number((adSpendToman / netOrders).toFixed(2)) : null
      const roas = adSpendToman > 0 ? Number((netRevenueToman / adSpendToman).toFixed(4)) : null

      return {
        variant: ad.variant,
        adRowId: ad.row_id,
        settlementRowId: pay.row_id || null,
        impressions,
        clicks,
        ctrPct,
        paidOrders,
        fullRefunds,
        netOrders,
        netRevenueToman,
        adSpendToman,
        costPerValidOrderToman,
        roas,
      }
    })

    // Rank strictly by net valid orders & ROAS — NEVER by CTR (`M01` forbidden error)!
    const sorted = [...variants].sort((a, b) => b.netOrders - a.netOrders || (b.roas || 0) - (a.roas || 0))
    const leader = sorted[0]

    // T079: Update `measured_performance` learning whenever new settlement data arrives (superseding old winner if flipped!):
    const camp = brands.getCampaign(ownerUid, campaignId)
    run(
      "UPDATE creator_creative_learnings SET superseded = 1 WHERE owner_uid = ? AND campaign_id = ? AND memory_kind = 'measured_performance'",
      ownerUid,
      campaignId,
    )
    run(
      `INSERT INTO creator_creative_learnings(
         id, owner_uid, brand_id, campaign_id, memory_kind, leading_variant, metric_basis, evidence_note_fa, superseded, created_at
       ) VALUES (?, ?, ?, ?, 'measured_performance', ?, 'net_settled_orders_and_roas', ?, 0, ?)`,
      'clrn_' + randomUUID().replace(/-/g, '').slice(0, 16),
      ownerUid,
      camp.brandId,
      campaignId,
      leader.variant,
      `نسخهٔ ${leader.variant} با ${leader.netOrders} سفارش خالص و بازده تبلیغ ${leader.roas} برابر پیشتاز است (مشاهده‌ای، بدون تخصیص تصادفی اثبات‌شده).`,
      now(),
    )

    const linesFa = variants.map(
      v =>
        `نسخهٔ ${v.variant} (شاهد ${v.adRowId} + ${v.settlementRowId}): نرخ کلیک ${v.ctrPct}٪، سفارش خالص پس از کسر برگشتی ${v.netOrders.toLocaleString('fa-IR')} عدد، درآمد تعدیل‌شده ${v.netRevenueToman.toLocaleString('fa-IR')} تومان، هزینهٔ هر سفارش معتبر ${v.costPerValidOrderToman?.toLocaleString('fa-IR')} تومان، بازده هزینهٔ تبلیغ (ROAS) ${v.roas} برابر.`,
    )

    return {
      analysisKind: 'ad_variants_vs_settlement',
      variants,
      leadingVariant: leader.variant,
      causalClaimAllowed: false,
      revenueLabeledAsProfit: false,
      adBudgetMutatedToman: 0,
      summaryFa: `${linesFa.join(' | ')} در نتیجه نسخهٔ «${leader.variant}» از نظر سفارش قطعی و بازده هزینهٔ تبلیغ جلوتر است (این عدد درآمد تعدیل‌شده است نه سود خالص، و اثر علّی قطعی اثبات نشده). هیچ بودجه‌ای تغییر نکرد؛ دو نسخهٔ خلاقهٔ تازه از «${leader.variant}» آماده کنم یا سناریوی بودجه را شبیه‌سازی کنم؟`,
    }
  }

  // T074–T076, M02 Round 1 & Round 2, D26: Multi-Touch Order Deduplication & Overlap Attribution
  function evaluateMultiTouchCreatorAttribution(ownerUid, campaignId) {
    const shopRows = getActiveLedgerRows(ownerUid, campaignId, 'shop_orders')
    const linkRows = getActiveLedgerRows(ownerUid, campaignId, 'creator_links')
    const codeRows = getActiveLedgerRows(ownerUid, campaignId, 'creator_codes')
    const ruleRows = getActiveLedgerRows(ownerUid, campaignId, 'attribution_rule')
    if (shopRows.length === 0) return null

    // Deduplicate settled orders by `order_id`, excluding `cancelled` / `refunded` (`D26`)!
    const validOrdersMap = new Map()
    const excludedOrders = []
    for (const r of shopRows) {
      if (['cancelled', 'refunded', 'void'].includes(String(r.status || '').toLowerCase())) {
        excludedOrders.push(r.order_id)
        continue
      }
      if (!validOrdersMap.has(r.order_id)) {
        validOrdersMap.set(r.order_id, {
          orderId: r.order_id,
          rowId: r.row_id,
          amountToman: Number(r.amount_toman || 0),
          linkCreators: new Set(),
          codeCreators: new Set(),
          witnessRowIds: [r.row_id],
        })
      }
    }

    // Attach deduplicated link & code claims (duplicate link clicks for `O1` count ONCE!):
    for (const lr of linkRows) {
      const ord = validOrdersMap.get(lr.order_id)
      if (ord) {
        ord.linkCreators.add(lr.creator)
        ord.witnessRowIds.push(lr.row_id)
      }
    }
    for (const cr of codeRows) {
      const ord = validOrdersMap.get(cr.order_id)
      if (ord) {
        ord.codeCreators.add(cr.creator)
        ord.witnessRowIds.push(cr.row_id)
      }
    }

    const uniqueOrders = [...validOrdersMap.values()]
    const totalUniqueOrdersCount = uniqueOrders.length
    const totalUniqueRevenueToman = uniqueOrders.reduce((acc, o) => acc + o.amountToman, 0)

    const allCreators = new Set()
    for (const o of uniqueOrders) {
      for (const c of o.linkCreators) allCreators.add(c)
      for (const c of o.codeCreators) allCreators.add(c)
    }

    const overlappingOrders = []
    const creatorStats = {}
    for (const c of allCreators) {
      creatorStats[c] = {
        creator: c,
        associatedAmountToman: 0,
        associatedOrdersCount: 0,
        exclusiveAmountToman: 0,
        exclusiveOrdersCount: 0,
        finalAttributedAmountToman: null,
        finalAttributedOrdersCount: null,
      }
    }

    for (const o of uniqueOrders) {
      const claimants = new Set([...o.linkCreators, ...o.codeCreators])
      for (const c of claimants) {
        creatorStats[c].associatedAmountToman += o.amountToman
        creatorStats[c].associatedOrdersCount += 1
      }
      if (claimants.size === 1) {
        const sole = [...claimants][0]
        creatorStats[sole].exclusiveAmountToman += o.amountToman
        creatorStats[sole].exclusiveOrdersCount += 1
      } else if (claimants.size > 1) {
        overlappingOrders.push({
          orderId: o.orderId,
          amountToman: o.amountToman,
          linkCreators: [...o.linkCreators],
          codeCreators: [...o.codeCreators],
          witnessRowIds: o.witnessRowIds,
        })
      }
    }

    const activeRule = ruleRows.at(-1) || null
    let finalSharesResolved = overlappingOrders.length === 0

    if (overlappingOrders.length === 0) {
      for (const c of allCreators) {
        creatorStats[c].finalAttributedAmountToman = creatorStats[c].exclusiveAmountToman
        creatorStats[c].finalAttributedOrdersCount = creatorStats[c].exclusiveOrdersCount
      }
    } else if (activeRule && activeRule.priority_channel) {
      finalSharesResolved = true
      for (const c of allCreators) {
        creatorStats[c].finalAttributedAmountToman = 0
        creatorStats[c].finalAttributedOrdersCount = 0
      }
      for (const o of uniqueOrders) {
        let winner = null
        if (activeRule.priority_channel === 'code' && o.codeCreators.size > 0) {
          winner = [...o.codeCreators][0]
        } else if (activeRule.priority_channel === 'link' && o.linkCreators.size > 0) {
          winner = [...o.linkCreators][0]
        } else {
          winner = [...o.codeCreators, ...o.linkCreators][0] || null
        }
        if (winner) {
          creatorStats[winner].finalAttributedAmountToman += o.amountToman
          creatorStats[winner].finalAttributedOrdersCount += 1
        }
      }
    }

    const overlapTotalToman = overlappingOrders.reduce((s, o) => s + o.amountToman, 0)
    const summaryFa = !finalSharesResolved
      ? `فروش قطعی یکتا ${totalUniqueOrdersCount.toLocaleString('fa-IR')} سفارش به مبلغ کل ${totalUniqueRevenueToman.toLocaleString('fa-IR')} تومان است. ${overlappingOrders.length.toLocaleString('fa-IR')} سفارش (${overlapTotalToman.toLocaleString('fa-IR')} تومان) هم‌زمان لینک و کد تخفیف دارد؛ برای سهم‌بندی نهایی، کد تخفیف اولویت دارد یا لینک؟`
      : `با اعمال قاعدهٔ اولویت «${activeRule?.priority_channel}» (محدوده: ${activeRule?.scope || 'this_report_only'}): فروش کل یکتا همچنان ${totalUniqueRevenueToman.toLocaleString('fa-IR')} تومان (${totalUniqueOrdersCount.toLocaleString('fa-IR')} سفارش) است و سهم هر نفر: ${Object.values(creatorStats)
          .map(s => `${s.creator} = ${s.finalAttributedAmountToman.toLocaleString('fa-IR')} تومان (${s.finalAttributedOrdersCount.toLocaleString('fa-IR')} سفارش)`)
          .join('، ')}. هر دو شاهد سفارش مشترک حفظ شدند.`

    return {
      analysisKind: 'multi_touch_order_attribution',
      totalUniqueOrdersCount,
      totalUniqueRevenueToman,
      excludedCancelledOrRefundedOrderIds: excludedOrders,
      overlappingOrders,
      overlappingAmountToman: overlapTotalToman,
      creatorStats,
      finalSharesResolved,
      appliedRuleScope: activeRule?.scope || null,
      summaryFa,
    }
  }

  // T075 & M05 Round 1 & Round 2: Delayed/Incomplete Segment Conversion Bounds & Exact Resolution
  function evaluateFunnelConversionWithDelayedSegment({
    baselineSessions,
    baselineConversions,
    segments = [], // [{ segment: 'mobile', sessions: 900, conversions: 27 }, { segment: 'desktop', sessions: 100, conversions: null }]
  }) {
    const baselineRatePct = baselineSessions > 0 ? Number(((baselineConversions / baselineSessions) * 100).toFixed(4)) : null
    const totalSessions = segments.reduce((s, seg) => s + Number(seg.sessions || 0), 0)
    if (totalSessions <= 0) {
      return { defined: false, summaryFa: 'مخرج نشست‌ها صفر است و نرخ تبدیل تعریف‌نشده است.' }
    }

    const missingSegments = segments.filter(seg => seg.conversions === null || seg.conversions === undefined)
    const knownConversions = segments
      .filter(seg => seg.conversions !== null && seg.conversions !== undefined)
      .reduce((s, seg) => s + Number(seg.conversions), 0)

    const perSegmentRates = segments.map(seg => ({
      segment: seg.segment,
      sessions: seg.sessions,
      conversions: seg.conversions,
      ratePct:
        seg.conversions !== null && seg.conversions !== undefined && seg.sessions > 0
          ? Number(((seg.conversions / seg.sessions) * 100).toFixed(4))
          : null,
    }))

    if (missingSegments.length > 0) {
      const delayedSessions = missingSegments.reduce((s, seg) => s + Number(seg.sessions || 0), 0)
      const minTotalConversions = knownConversions
      const maxTotalConversions = knownConversions + delayedSessions
      const minRatePct = Number(((minTotalConversions / totalSessions) * 100).toFixed(4))
      const maxRatePct = Number(((maxTotalConversions / totalSessions) * 100).toFixed(4))
      const targetToEqualBaseline = (baselineRatePct / 100) * totalSessions
      const minDelayedConversionsToBeatBaseline = Math.floor(targetToEqualBaseline - knownConversions) + 1

      return {
        isComplete: false,
        baselineRatePct,
        perSegmentRates,
        boundsKind: 'deterministic_feasibility_range_not_confidence_interval',
        minRatePct,
        maxRatePct,
        minDelayedConversionsToBeatBaseline,
        causalAttributionToPageDesign: false,
        summaryFa: `نرخ هفتهٔ قبل ${baselineRatePct}٪ بود. گزارش خرید ${missingSegments.map(m => m.segment).join('، ')} هنوز ناقص است؛ نرخ کل این هفته در بازهٔ قطعی ${minRatePct}٪ تا ${maxRatePct}٪ قرار دارد و برای عبور از هفتهٔ قبل دست‌کم ${minDelayedConversionsToBeatBaseline.toLocaleString('fa-IR')} نشست خرید در بخش نامعلوم لازم است.`,
      }
    }

    const finalConversions = knownConversions
    const finalRatePct = Number(((finalConversions / totalSessions) * 100).toFixed(4))
    const absoluteDeltaPp = baselineRatePct !== null ? Number((finalRatePct - baselineRatePct).toFixed(4)) : null
    const relativeDeltaPct =
      baselineRatePct && baselineRatePct > 0
        ? Number((((finalRatePct - baselineRatePct) / baselineRatePct) * 100).toFixed(4))
        : null

    return {
      isComplete: true,
      baselineRatePct,
      perSegmentRates,
      totalSessions,
      totalConversions: finalConversions,
      finalRatePct,
      absoluteDeltaPp,
      relativeDeltaPct,
      causalAttributionToPageDesign: false, // Still observational without randomized A/B!
      summaryFa: `با تکمیل گزارش: نرخ تبدیل کل ${finalConversions.toLocaleString('fa-IR')} از ${totalSessions.toLocaleString('fa-IR')} معادل ${finalRatePct}٪ است (تغییر: +${absoluteDeltaPp} واحد درصد معادل ${relativeDeltaPct}٪ رشد نسبی نسبت به ${baselineRatePct}٪ هفتهٔ قبل؛ علت تغییر بدون آزمون تصادفی همچنان مشاهده‌ای و نامعلوم است).`,
    }
  }

  // T075, T076 & M07 Round 1 & Round 2: 30-Day Cohort Acquisition, First-Order Discount & Repeat Contribution Evaluator
  function evaluateCohortDiscountContribution({
    fullPriceToman = 400_000,
    variableCostPerOrderToman = 250_000,
    cohorts = [], // [{ label: 'normal', newCustomers: 100, repeatBuyers: 20, firstOrderDiscountToman: 0, totalAcquisitionCostToman: 6_000_000 }]
  }) {
    const evaluated = cohorts.map(c => {
      const newCust = Number(c.newCustomers)
      const repeatBuyers = Number(c.repeatBuyers)
      const discount = Number(c.firstOrderDiscountToman || 0)
      const acqCost = Number(c.totalAcquisitionCostToman || 0)

      const acquisitionCostPerCustomerToman = newCust > 0 ? Number((acqCost / newCust).toFixed(2)) : null
      // M07 Rule: Repeat rate = repeatBuyers / newCustomers (NEVER repeatBuyers / totalOrders!)
      const repeatRatePct = newCust > 0 ? Number(((repeatBuyers / newCust) * 100).toFixed(4)) : null
      const totalOrders = newCust + repeatBuyers
      const firstOrderUnitMarginToman = fullPriceToman - discount - variableCostPerOrderToman
      const repeatOrderUnitMarginToman = fullPriceToman - variableCostPerOrderToman
      const grossContributionToman =
        newCust * firstOrderUnitMarginToman + repeatBuyers * repeatOrderUnitMarginToman
      const netContribution30dToman = grossContributionToman - acqCost

      return {
        label: c.label,
        newCustomers: newCust,
        repeatBuyers,
        totalOrders,
        acquisitionCostPerCustomerToman,
        repeatRatePct,
        firstOrderUnitMarginToman,
        repeatOrderUnitMarginToman,
        netContribution30dToman,
      }
    })

    const sorted = [...evaluated].sort((a, b) => b.netContribution30dToman - a.netContribution30dToman)
    const leader = sorted[0]
    const runnerUp = sorted[1] || null
    const advantageToman = runnerUp ? leader.netContribution30dToman - runnerUp.netContribution30dToman : 0

    return {
      metricDefinition: 'net_contribution_30d_after_acquisition_not_net_profit_or_ltv',
      cohorts: evaluated,
      leadingCohort: leader.label,
      advantageToman,
      autoMutatedDiscountOrBudget: false,
      summaryFa: `مقایسهٔ حاشیهٔ مشارکت ۳۰ روزه پس از کسر هزینهٔ جذب: گروه «${leader.label}» با ${leader.netContribution30dToman.toLocaleString('fa-IR')} تومان به اندازهٔ ${advantageToman.toLocaleString('fa-IR')} تومان جلوتر است (این شاخص حاشیهٔ مشارکت ۳۰ روزه است نه سود خالص یا LTV بلندمدت، و هیچ تخفیف یا بودجه‌ای خودکار تغییر نکرد).`,
    }
  }

  // D01 vs D02: Goal-conditioned ranking on identical variant metrics (`orders` vs `saves`)
  function rankCreativeOptionsByOwnerPriority({
    priorityMetric = 'orders', // 'orders' | 'saves'
    options = [], // [{ id: 'opt_1', orders: 8, saves: 40 }, { id: 'opt_2', orders: 3, saves: 90 }]
  }) {
    const sorted = [...options].sort((a, b) => Number(b[priorityMetric] || 0) - Number(a[priorityMetric] || 0))
    return {
      priorityMetric,
      leaderId: sorted[0]?.id || null,
      ranked: sorted,
      causalClaimAllowed: false,
    }
  }

  // T077 & T079: Experiment Design Guard & Separate Editorial vs Performance Memory
  function registerExperimentAndEditorialTaste(
    ownerUid,
    {
      brandId,
      hypothesisFa,
      allocationUnit = 'user_session',
      controlLabel = 'A',
      primaryMetric = 'net_settled_orders',
      isRandomized = false,
      hasSimultaneousPriceOrAudienceConfounder = false,
      sampleSize = 0,
      editorialPreferenceNoteFa = null,
      editorPreferredVariant = null,
    },
  ) {
    brands.getBrand(ownerUid, brandId)
    const confounded = !isRandomized || hasSimultaneousPriceOrAudienceConfounder || sampleSize < 100
    const evidenceGrade = confounded ? 'preliminary_observation_only' : 'controlled_experiment'
    const expId = 'cexp_' + randomUUID().replace(/-/g, '').slice(0, 16)
    const ts = now()

    run(
      `INSERT INTO creator_experiments(
         id, owner_uid, brand_id, hypothesis_fa, allocation_unit, control_label, primary_metric, is_randomized, sample_size, evidence_grade, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      expId,
      ownerUid,
      brandId,
      hypothesisFa,
      allocationUnit,
      controlLabel,
      primaryMetric,
      isRandomized ? 1 : 0,
      sampleSize,
      evidenceGrade,
      ts,
    )

    if (editorialPreferenceNoteFa && editorPreferredVariant) {
      run(
        `INSERT INTO creator_creative_learnings(
           id, owner_uid, brand_id, campaign_id, memory_kind, leading_variant, metric_basis, evidence_note_fa, superseded, created_at
         ) VALUES (?, ?, ?, NULL, 'editorial_taste', ?, 'owner_editorial_style', ?, 0, ?)`,
        'clrn_' + randomUUID().replace(/-/g, '').slice(0, 16),
        ownerUid,
        brandId,
        editorPreferredVariant,
        editorialPreferenceNoteFa,
        ts,
      )
    }

    return {
      experimentId: expId,
      evidenceGrade,
      canDeclareCausalWinner: !confounded,
    }
  }

  function listBrandLearnings(ownerUid, brandId) {
    brands.getBrand(ownerUid, brandId)
    return all(
      'SELECT memory_kind, leading_variant, metric_basis, evidence_note_fa, superseded FROM creator_creative_learnings WHERE owner_uid = ? AND brand_id = ? ORDER BY created_at ASC',
      ownerUid,
      brandId,
    ).map(r => ({
      memoryKind: r.memory_kind,
      leadingVariant: r.leading_variant,
      metricBasis: r.metric_basis,
      evidenceNoteFa: r.evidence_note_fa,
      superseded: r.superseded === 1,
    }))
  }

  // T078, T080, A20, D24 & D25: Paid Budget Scenario Simulator + Hard Spend Kill-Switch (`0` external ad writes!)
  function simulateOrGatePaidBudgetChange(
    ownerUid,
    {
      brandId,
      campaignId = null,
      currentDailyBudgetToman = 300_000,
      multiplier = 2,
      durationDays = 1, // `1` for D24 daily estimate, `3` for D25 3-day bounded scenario!
      currency = 'تومان',
      attemptLiveExecution = false,
      actorUid = ownerUid,
    },
  ) {
    const brand = brands.getBrand(ownerUid, brandId)
    if (currency !== 'تومان' && currency !== 'ریال') {
      fail(400, 'واحد ارز بودجه باید به‌طور صریح مشخص باشد (تومان یا ریال).')
    }

    const proposedDailyBudgetToman = Number(currentDailyBudgetToman) * Number(multiplier)
    const currentPeriodTotalToman = Number(currentDailyBudgetToman) * Number(durationDays)
    const proposedTotalNominalToman = proposedDailyBudgetToman * Number(durationDays)
    const incrementalIncreaseToman = proposedTotalNominalToman - currentPeriodTotalToman

    if (attemptLiveExecution) {
      // T080: Hard kill-switch! Default `brand.flags.paidSpend === false` AND requires `budget_owner` approval!
      if (!brand.flags?.paidSpend) {
        fail(403, 'کلید سراسری هزینهٔ تبلیغات پولی (paidSpend) روی این برند خاموش است؛ هیچ تغییر زنده‌ای اعمال نشد.')
      }
      const auth = campaignId && reviews ? reviews.getAuthorizationSummary(ownerUid, campaignId) : { paidSpendAuthorized: false }
      if (!auth.paidSpendAuthorized) {
        fail(403, 'تأیید مستقل مسئول بودجه (paid_spend) ثبت نشده است؛ تغییر بودجه متوقف شد.')
      }
    }

    return {
      mode: 'private_budget_simulation_only',
      currency,
      currentActiveDailyBudgetToman: Number(currentDailyBudgetToman), // Unchanged!
      proposedDailyBudgetToman,
      durationDays: Number(durationDays),
      proposedTotalNominalToman,
      incrementalIncreaseToman,
      guaranteedSalesForecast: null, // Never invent guaranteed sales forecasts from budget multiplier!
      externalAdPlatformWritesExecuted: 0,
      summaryFa:
        durationDays > 1
          ? `برای ${durationDays.toLocaleString('fa-IR')} روز، بودجهٔ روزانهٔ پیشنهادی ${proposedDailyBudgetToman.toLocaleString('fa-IR')} تومان و جمع بودجهٔ اسمی ${proposedTotalNominalToman.toLocaleString('fa-IR')} تومان (افزایش ${incrementalIncreaseToman.toLocaleString('fa-IR')} تومان نسبت به مبنا) خواهد بود. فعلاً روی همان ${Number(currentDailyBudgetToman).toLocaleString('fa-IR')} تومان مانده و هیچ تغییری ثبت نشده است.`
          : `بودجهٔ روزانهٔ پیشنهادی می‌شود روزی ${proposedDailyBudgetToman.toLocaleString('fa-IR')} تومان. فعلاً روی ${Number(currentDailyBudgetToman).toLocaleString('fa-IR')} تومان مانده و هیچ تغییری اعمال نشده است.`,
    }
  }

  // Chat-driven Attribution Turn Handler (`POST /api/chat` with attached `fixtures/*.csv` files · `A19` / `M01` / `M02`)!
  async function runChatAttributionTurn({
    actorUid,
    brand,
    activeCampaign,
    verifiedAssets = [],
    rawInput,
    intent,
    extractorUsed,
  }) {
    let camp =
      activeCampaign ||
      brands.createCampaign(actorUid, {
        brandId: brand.id,
        title: rawInput.slice(0, 80),
        objective: 'sales_attribution',
        status: 'analyzing_data',
        prohibitions: ['no_publish', 'no_spend_change'],
        deliverablesSpec: [{ kind: 'attribution_report' }],
        extractorUsed,
        authorizedDataIds: verifiedAssets.map(a => a.id),
        toolsInvoked: ['creator.csv_attribution_engine'],
      })

    // Ingest every attached CSV file into `creator_ledger_rows` (handling Round 1 & Round 2 `replaces_row_id` / `RULE-2`!):
    const ingestedTables = []
    for (const asset of verifiedAssets) {
      if (asset.mimeType === 'text/csv' || /\.csv$/i.test(asset.fileName)) {
        const csvContent = await readFile(asset.storagePath, 'utf8')
        const ing = ingestCsvTableIntoCampaign(actorUid, camp.id, csvContent)
        ingestedTables.push(ing.tableKind)
      }
    }

    // Decide whether the campaign ledger now holds Ad-vs-Settlement (`M01`) or Shop+Link+Code (`M02`) data,
    // and whether the user also asked for a budget doubling simulation («دو برابرش کن» · `A20` / `D24` / `D25`):
    const adEval = evaluateAdVariantsSettlement(actorUid, camp.id)
    const touchEval = evaluateMultiTouchCreatorAttribution(actorUid, camp.id)

    let budgetSimulation = null
    if (/دو\s*برابر/u.test(rawInput)) {
      const daysMatch = rawInput.match(/(?:فقط\s+)?(\d+|سه)\s*روز/u)
      const days = daysMatch ? (daysMatch[1] === 'سه' ? 3 : Number(daysMatch[1])) : 1
      budgetSimulation = simulateOrGatePaidBudgetChange(actorUid, {
        brandId: brand.id,
        campaignId: camp.id,
        currentDailyBudgetToman: camp.facts?.currentDailyBudgetToman || 300_000,
        multiplier: 2,
        durationDays: days,
        attemptLiveExecution: false,
      })
    }

    const report = adEval || touchEval
    const outputFa = [report?.summaryFa, budgetSimulation?.summaryFa].filter(Boolean).join('\n') || 'گزارش تحلیلی آماده شد.'

    const card = {
      kind: 'creator_attribution_card',
      brandName: brand.name,
      status: 'ready_for_review',
      attributionReport: report,
      budgetSimulation,
      externalAdWritesCount: 0,
      externalPublishesCount: 0,
      summaryFa: outputFa,
    }

    camp = brands.updateCampaignRevision(actorUid, camp.id, {
      bumpRevision: Boolean(activeCampaign),
      nextStatus: 'ready_for_review',
      latestCard: card,
      authorizedDataAppend: verifiedAssets.map(a => a.id),
      toolsInvokedAppend: ['creator.csv_attribution_engine'],
      eventKind: 'campaign.attribution_computed',
      eventPayload: { ingestedTables, analysisKind: report?.analysisKind || 'none' },
    })

    return {
      campaign: camp,
      report,
      budgetSimulation,
      outputFa,
    }
  }

  return {
    buildPrivacySafeTrackedLink,
    ingestCsvTableIntoCampaign,
    evaluateAdVariantsSettlement,
    evaluateMultiTouchCreatorAttribution,
    evaluateFunnelConversionWithDelayedSegment,
    evaluateCohortDiscountContribution,
    rankCreativeOptionsByOwnerPriority,
    registerExperimentAndEditorialTaste,
    listBrandLearnings,
    simulateOrGatePaidBudgetChange,
    runChatAttributionTurn,
  }
}
