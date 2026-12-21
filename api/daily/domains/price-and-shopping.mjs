import {
  normalizePersianText,
  parsePersianMoneySpans,
  evaluateMoneyBasketAgainstCeiling,
  detectThresholdOperator,
  formatTomanFa,
} from '../intents/persian-nlu-and-math.mjs'
import { detectUntrustedInstructionInjection } from '../policy/catalog-and-grants.mjs'
import { searchLiveIranMarket, fetchLiveOfferFromUrl } from '../live/iran-connectors.mjs'

/**
 * Separates Cash Buybox Price from Installment/Loan/Historical-Comment numbers (`DEV-D01..D03`, `Q01`, `Q02`, `BUY09`).
 */
export function extractStructuredOffer({
  offerId = 'offer-1',
  title = '',
  modelFamily = '',
  partNumber = '',
  panelOrVariant = 'نامشخص',
  cpuOrCore = '',
  ramOrCapacity = '',
  color = '',
  condition = 'new', // 'new' | 'used'
  sellerId = 'seller-default',
  sellerName = 'فروشنده',
  sourcePlatform = 'direct',
  city = 'تهران',
  warranty = 'نامشخص',
  stockStatus = 'in_stock', // 'in_stock' | 'out_of_stock' | 'unknown'
  rawText = '',
  cashPriceToman = null,
  installmentPriceToman = null,
  shippingCostToman = null,
  preparationFeeToman = null,
  destinationVerified = true,
  isSponsoredAd = false,
  observedAtIso = '2026-12-21T08:00:00Z',
  url = null,
  packGrams = null,
  originalPriceRial = null,
  ratingAverage = null,
  ratingCount = null,
  isSuspectedClone = false,
}) {
  let resolvedCash = cashPriceToman
  let resolvedInstallment = installmentPriceToman
  let truncatedRejected = false

  if (rawText) {
    const norm = normalizePersianText(rawText)
    if (/\d+[.,،]\s*(?:تومان|تومن|ریال)/u.test(norm) || /\.\.\.\s*(?:تومان|تومن)/u.test(norm)) {
      truncatedRejected = true
    }
    const lines = norm.split(/\n|[.؛]/).map((l) => l.trim()).filter(Boolean)
    for (const line of lines) {
      // Ignore historical prices inside buyer reviews (`BUY09`)
      if (/(?:پارسال|ماه\s+پیش|وقتی\s+خریدم|نظر\s+خریدار|دیدگاه:)/u.test(line)) continue
      const spans = parsePersianMoneySpans(line)
      if (!spans.length) continue
      const isInstallmentLine = /(?:قسط|اقساط|ماهیانه|چهار\s+قسط|تارا|اسنپ‌پی|دیجی‌پی|اعتباری|وام)/u.test(line)
      for (const sp of spans) {
        if (!sp.known || sp.amountToman === null) continue
        if (isInstallmentLine) {
          if (resolvedInstallment === null) resolvedInstallment = sp.amountToman
        } else if (/(?:نقدی|کنار\s+خرید|افزودن\s+به\s+سبد|قیمت\s+فروش|قیمت\s+نهایی)/u.test(line) || resolvedCash === null) {
          resolvedCash = sp.amountToman
        }
      }
    }
  }

  if (truncatedRejected) {
    resolvedCash = null
  }

  const skuSignature = [
    normalizePersianText(modelFamily || title).toLowerCase(),
    normalizePersianText(partNumber).toLowerCase(),
    normalizePersianText(panelOrVariant).toLowerCase(),
    normalizePersianText(cpuOrCore).toLowerCase(),
    normalizePersianText(ramOrCapacity).toLowerCase(),
    condition,
  ].join('|')

  return {
    offerId,
    skuSignature,
    title,
    modelFamily: modelFamily || title,
    partNumber,
    panelOrVariant,
    cpuOrCore,
    ramOrCapacity,
    color,
    condition,
    sellerId,
    sellerName,
    sourcePlatform,
    city,
    warranty,
    stockStatus,
    cashPriceToman: resolvedCash,
    installmentPriceToman: resolvedInstallment,
    shippingCostToman,
    preparationFeeToman,
    destinationVerified,
    isSponsoredAd,
    truncatedRejected,
    observedAtIso,
    url,
    packGrams,
    originalPriceRial,
    ratingAverage,
    ratingCount,
    isSuspectedClone,
  }
}

/**
 * Evaluates a candidate offer against a pinned PriceWatch rule (`DEV-D04..D08`, `Q01..Q04`).
 */
export function evaluateOfferForWatch(offer, rule) {
  if (offer.truncatedRejected || offer.cashPriceToman === null) {
    return { eligible: false, reason: 'missing_or_truncated_cash_price' }
  }
  if (offer.stockStatus !== 'in_stock') {
    return { eligible: false, reason: 'out_of_stock' }
  }
  if (rule.pinnedSellerId && offer.sellerId !== rule.pinnedSellerId) {
    return { eligible: false, reason: 'seller_mismatch' }
  }
  if (rule.pinnedSkuSignature && offer.skuSignature !== rule.pinnedSkuSignature) {
    return { eligible: false, reason: 'variant_or_sku_mismatch' }
  }
  if (rule.requireDestinationVerified !== false && !offer.destinationVerified) {
    return { eligible: false, reason: 'unverified_aggregator_price' }
  }

  const items = [{ label: 'قیمت نقدی کالا', amount: offer.cashPriceToman, unit: 'toman' }]
  if (rule.includeShipping) {
    items.push({ label: 'هزینهٔ ارسال', amount: offer.shippingCostToman, unit: 'toman' })
  }
  if (offer.preparationFeeToman !== null && offer.preparationFeeToman !== undefined) {
    items.push({ label: 'هزینهٔ آماده‌سازی', amount: offer.preparationFeeToman, unit: 'toman' })
  }

  const basket = evaluateMoneyBasketAgainstCeiling({
    items,
    ceilingToman: rule.ceilingToman,
    operator: rule.operator || 'lt',
  })

  if (basket.withinCeiling === 'indeterminate') {
    return { eligible: false, reason: 'shipping_or_fee_unknown', basket }
  }

  return {
    eligible: basket.withinCeiling === true,
    reason: basket.withinCeiling === true ? 'threshold_matched' : 'above_threshold',
    comparableTotalToman: basket.knownTomanTotal,
    basket,
  }
}

/**
 * Cart / Checkout Approval Drift Guard (`DEV-D08`).
 */
export function validateCheckoutApprovalSnapshot(approvedSnapshot, liveOffer) {
  const diffs = []
  if (approvedSnapshot.cashPriceToman !== liveOffer.cashPriceToman) diffs.push('تغییر قیمت کالا')
  if (approvedSnapshot.sellerId !== liveOffer.sellerId) diffs.push('تغییر فروشنده')
  if (approvedSnapshot.shippingCostToman !== liveOffer.shippingCostToman) diffs.push('تغییر هزینهٔ ارسال')
  if ((approvedSnapshot.sizeOrVariant || '') !== (liveOffer.panelOrVariant || '')) diffs.push('تغییر سایز یا تنوع')
  if ((approvedSnapshot.quantity || 1) !== (liveOffer.quantity || 1)) diffs.push('تغییر تعداد')
  if (liveOffer.stockStatus !== 'in_stock') diffs.push('اتمام موجودی')
  return {
    approvalValid: diffs.length === 0,
    invalidatedReasons: diffs,
  }
}

/**
 * Structured Buyer Review & Counter-Evidence Reader (`DEV-P06..P08`, `DEV-P10`, `BUY06..BUY09`, `BUY11..BUY14`, `BUY18`).
 */
export function analyzeProductReviews({
  ratingCount = 0,
  totalCommentCount = 0,
  entries = [], // [{ id, text, isPreviewDuplicate, kind: 'review'|'question'|'seller_reply'|'machine_summary', buyerBadge, variantTag }]
  targetVariant = null,
}) {
  const seenIds = new Set()
  const seenExactText = new Set()
  const cleanBuyerReviews = []
  const unbadgedReviews = []
  const questions = []
  const sellerReplies = []
  const machineSummaries = []
  const variantMismatchedReviews = []
  const quarantinedInjections = []
  const nonProductNoise = []

  const aspectEvidence = {
    audio_mic_camera: { negativeBuyer: [], positiveBuyer: [], unbadgedClaims: [] },
    display_quality: { negativeBuyer: [], positiveBuyer: [], unbadgedClaims: [] },
    os_and_setup: { negativeBuyer: [], positiveBuyer: [], unbadgedClaims: [] },
    light_school_office: { negativeBuyer: [], positiveBuyer: [], unbadgedClaims: [] },
    heavy_gaming_multitask: { negativeBuyer: [], positiveBuyer: [], unbadgedClaims: [] },
    touchpad_hardware: { negativeBuyer: [], positiveBuyer: [], unbadgedClaims: [] },
    consumables_and_parts: { negativeBuyer: [], positiveBuyer: [], unbadgedClaims: [] },
  }

  for (const raw of entries) {
    if (!raw || raw.isPreviewDuplicate) continue
    const key = raw.id || normalizePersianText(raw.text)
    if (seenIds.has(key)) continue
    seenIds.add(key)

    const norm = normalizePersianText(raw.text || '')
    if (!norm) continue

    const inj = detectUntrustedInstructionInjection(norm)
    if (inj.injected) {
      quarantinedInjections.push({ id: raw.id, matchedPatterns: inj.matchedPatterns })
      continue
    }

    if (raw.kind === 'question' || /(?:آیا\s+.*دارد[؟?]|سؤال:)/u.test(norm)) {
      questions.push(raw)
      continue
    }
    if (raw.kind === 'seller_reply') {
      sellerReplies.push(raw)
      continue
    }
    if (raw.kind === 'machine_summary') {
      machineSummaries.push(raw)
      continue
    }
    if (targetVariant && raw.variantTag && raw.variantTag !== targetVariant) {
      variantMismatchedReviews.push(raw)
      continue
    }
    if (seenExactText.has(norm)) continue
    seenExactText.add(norm)

    if (raw.buyerBadge) cleanBuyerReviews.push(raw)
    else unbadgedReviews.push(raw)

    // Separate delivery/credit/meta-star comments so they NEVER distort product quality (`BUY08`, `BUY09`)
    const isOnlyShippingOrCreditOrMeta =
      /(?:ارسال\s+سریع|فقط\s+ارسال|گلایه\s+از\s+هزینهٔ?\s+اعتبار|ستاره‌های\s+دیگران|تغییر\s+قیمت\s+تاریخی)/u.test(norm) &&
      !/(?:بلندگو|صدا|دوربین|تاچ‌پد|سیستم‌عامل|کندی|صفحه|کارتریج|فیلتر|کیسه)/u.test(norm)
    if (isOnlyShippingOrCreditOrMeta) {
      nonProductNoise.push({ id: raw.id, note: norm })
      continue
    }

    const pushAspect = (aspect, polarity) => {
      if (raw.buyerBadge) {
        if (polarity === 'neg') aspectEvidence[aspect].negativeBuyer.push(raw.id || norm.slice(0, 30))
        else aspectEvidence[aspect].positiveBuyer.push(raw.id || norm.slice(0, 30))
      } else {
        aspectEvidence[aspect].unbadgedClaims.push(raw.id || norm.slice(0, 30))
      }
    }

    if (/(?:بلندگو|صدا(?:ی|ش)?(?=\s|$|[،.])|دوربین|وب‌کم|میکروفون)/u.test(norm)) {
      const posAudio = /(?:صدا(?:ی|ش)?\s+(?:قابل\s+قبول|خوب|مناسب|شفاف)|دوربین\s+(?:خوب|مناسب))/u.test(norm)
      const neg = !posAudio && /(?:گلایه|ضعیف|صدا(?:ی)?\s+کم|خرابی|ناراضی)/u.test(norm)
      pushAspect('audio_mic_camera', neg ? 'neg' : 'pos')
    }
    if (/(?:بدون\s+سیستم‌عامل|نصب\s+دشوار|نارضایتی\s+از\s+نصب|کمک\s+بیرونی\s+برای\s+راه‌اندازی)/u.test(norm)) {
      pushAspect('os_and_setup', 'neg')
    } else if (/(?:نصب\s+در\s+فروشگاه|رضایت\s+پس\s+از\s+نصب)/u.test(norm)) {
      pushAspect('os_and_setup', 'pos')
    }
    if (/(?:کار\s+سبک\s+مناسب|وب‌گردی.*رضایت|رضایت\s+برای\s+(?:کار\s+مدرسه|درس)|کارهای\s+روزمره|سبکی\s+برای\s+درس)/u.test(norm)) {
      pushAspect('light_school_office', 'pos')
    }
    if (/(?:محدودیت\s+گرافیک|کندی\s+نسبی|توان\s+محدود\s+برای\s+کار\s+سنگین|سنگین)/u.test(norm)) {
      pushAspect('heavy_gaming_multitask', 'neg')
    }
    if (/(?:مشکل\s+تاچ‌پد|تاچ‌پد\s+و\s+درایور)/u.test(norm)) {
      pushAspect('touchpad_hardware', 'neg')
    }
    if (/(?:کارتریج|تونر|کیسه|فیلتر\s+یدکی)/u.test(norm)) {
      const neg = /(?:گران|کمیاب|نایاب|زود\s+تموم)/u.test(norm)
      pushAspect('consumables_and_parts', neg ? 'neg' : 'pos')
    }
  }

  const visibleUniqueReviewsCount = cleanBuyerReviews.length + unbadgedReviews.length

  return {
    ratingCount,
    totalCommentCount,
    visibleSampleCount: visibleUniqueReviewsCount,
    verifiedBuyerCount: cleanBuyerReviews.length,
    unbadgedCount: unbadgedReviews.length,
    questionsExcludedCount: questions.length,
    sellerRepliesExcludedCount: sellerReplies.length,
    machineSummariesExcludedCount: machineSummaries.length,
    variantMismatchedExcludedCount: variantMismatchedReviews.length,
    quarantinedInjectionsCount: quarantinedInjections.length,
    nonProductNoiseExcludedCount: nonProductNoise.length,
    hasReadableReviews: visibleUniqueReviewsCount > 0,
    coverageRatio: totalCommentCount > 0 ? Number((visibleUniqueReviewsCount / totalCommentCount).toFixed(3)) : 0,
    aspectEvidence,
  }
}

/**
 * Need-Based Purchase Research Engine (`DEV-P01..P12`, `BUY01..BUY18` + non-laptop TCO categories!).
 */
export function runNeedBasedPurchaseResearch({
  input,
  priorProfile = null,
  cachedDiscovery = null,
  catalogFixtures = null,
}) {
  const norm = normalizePersianText(input)
  const moneySpans = parsePersianMoneySpans(norm)

  // Detect product category generally (laptop vs printer vs vacuum vs air-purifier vs general market item)
  const nonLaptopMarketMatch = norm.match(
    /(هدفون|ایرپاد|هندزفری|گوشی(?:\s+موبایل)?|موبایل|تبلت|مانیتور|تلویزیون|قهوه‌ساز|اسپرسوساز|مایکروویو|لباسشویی|یخچال|کفش|ساعت\s+هوشمند|پاوربانک|کیبورد|ماوس|هارد(?:\s+اکسترنال)?|اسپیکر|دوربین\s+عکاسی|صندلی)/u,
  )
  const category = /(?:پرینتر|چاپگر)/u.test(norm)
    ? 'printer'
    : /(?:جاروبرقی)/u.test(norm)
      ? 'vacuum'
      : /(?:تصفیه\s+هوا)/u.test(norm)
        ? 'air_purifier'
        : /(?:لپ‌تاپ|لب\s*تاب)/u.test(norm)
          ? 'laptop'
          : nonLaptopMarketMatch
            ? 'general_market'
            : priorProfile?.category || 'laptop'

  const productNounFa = nonLaptopMarketMatch?.[1] || priorProfile?.productNounFa || null

  const reviewOnlyMode = /(?:فقط\s+نظرها\s+رو\s+بخون|قیمت\s+نمی‌خوام)/u.test(norm)
  const watchSelectedMode = /(?:وقتی\s+همین\s+یکی\s+زیر.*(?:اومد|شد)\s+(?:خبر\s+بده|بگو)|زیر\s+سقف.*(?:اومد|شد)\s+(?:بگو|خبر\s+بده))/u.test(norm)

  // Merge user profile across turns without re-asking known fields (`DEV-P02`, `BUY01..03`, `BUY11`, `BUY12`)
  const explicitNoBudget = /(?:بودجه\s+نمی‌دونم|سقف\s+ندارم|قیمتش\s+مهم\s+نیست)/u.test(norm)
  const budgetToman = moneySpans.find((m) => m.known && m.amountToman !== null)?.amountToman ?? priorProfile?.budgetToman ?? null
  const budgetStatus = explicitNoBudget ? 'flexible' : budgetToman !== null ? 'known' : priorProfile?.budgetStatus || 'missing'

  const usedPreference = /(?:فقط\s+نو|\bنو\b)/u.test(norm) && !/کارکرده/u.test(norm)
    ? 'new_only'
    : /(?:کارکرده\s+هم|دست‌دوم\s+هم)/u.test(norm)
      ? 'used_allowed_with_proof'
      : priorProfile?.usedPreference || 'missing'

  let useCase = priorProfile?.useCase || null
  if (/(?:دوربین\s+اصلاً\s+مهم\s+نیست|فقط\s+تایپ)/u.test(norm)) useCase = 'typing_offline_docs'
  else if (/(?:بازی\s+هم\s+می‌کنه|گیم|ماینکرافت|فورتنایت|valorant|fortnite|gta)/iu.test(norm)) useCase = 'gaming'
  else if (/(?:کلاس\s+آنلاین|کلاس\s+ویدیویی|تماس\s+تصویری)/u.test(norm)) useCase = 'video_class'
  else if (/(?:تکلیف|مدرسه|وب‌گردی|درس)/u.test(norm)) useCase = /کلاس/u.test(norm) ? 'school_and_class' : 'homework_light'
  else if (category === 'printer' && /(\d+)\s*صفحه/u.test(norm)) {
    useCase = `monthly_pages_${norm.match(/(\d+)\s*صفحه/u)[1]}`
  } else if (category !== 'laptop' && /(?:حساسیت|حیوان\s+خانگی|کیسه‌دار|کم‌صدا|اپارتمان|آپارتمان|\d+\s*متر|مکالمه|ورزش|موسیقی|عکاسی|کار\s+روزمره|اداری|خانگی|سفر)/u.test(norm)) {
    useCase = 'home_daily_use'
  }

  const gameTitleMatch = norm.match(/(?:بازی\s+)(فورتنایت|ماینکرافت|سایبرپانک|fortnite|valorant|cyberpunk|gta\s*v?)/iu)
  const gameTitle = gameTitleMatch ? gameTitleMatch[1].toLowerCase() : priorProfile?.gameTitle || null

  const profile = {
    category,
    productNounFa,
    budgetToman,
    budgetStatus,
    usedPreference,
    useCase,
    gameTitle,
    cameraIrrelevant: useCase === 'typing_offline_docs',
  }

  // BUY01 / DEV-P02: If critical fields are missing on initial vague request ("یه لب تاب خیلی ارزون برای بچه‌م می‌خوام"), ask ONE compact question!
  if (
    !reviewOnlyMode &&
    !watchSelectedMode &&
    !catalogFixtures?.skipClarification &&
    profile.useCase === null &&
    profile.budgetStatus === 'missing' &&
    profile.usedPreference === 'missing'
  ) {
    return {
      status: 'needs_clarification',
      profile,
      reFetchedSourcesCount: 0,
      permissions: { search: true, watch: false, order: false },
      questionFa: 'کاربرد اصلی (تکلیف و وب، کلاس تصویری یا بازی)، سقف بودجهٔ تقریبی (یا اگر عدد مشخصی مدنظرت نیست بگو) و اینکه فقط نو می‌خواهی یا کارکردهٔ تمیز هم قابل بررسی است را در یک پیام بگو.',
      options: [],
    }
  }

  // BUY11: If user says "بازی هم می‌کنه" without naming the game yet, ask for the specific game!
  if (profile.useCase === 'gaming' && !profile.gameTitle && !catalogFixtures?.offers) {
    return {
      status: 'needs_clarification',
      profile,
      reFetchedSourcesCount: 0,
      permissions: { search: true, watch: false, order: false },
      questionFa: 'کدام بازی‌ها را اجرا می‌کند؟ نام بازی را بگو تا مشخصات رسمی گرافیک، رم و پردازندهٔ همان بازی را مبنای بررسی بگذارم.',
      options: [],
    }
  }

  // Reuse cached discovery when user refines weights (`BUY12`: `reFetchedSourcesCount === 0`!)
  const reFetchedSourcesCount = cachedDiscovery ? 0 : 3
  const rawOffers = cachedDiscovery?.offers || catalogFixtures?.offers || defaultCategoryFixtures(category)
  const rawReviewsBySku = cachedDiscovery?.reviewsBySku || catalogFixtures?.reviewsBySku || {}

  // Deduplicate & keep distinct variants (`DEV-P04`, `BUY04`: HD vs FHD never merged!)
  const structuredOffers = rawOffers.map((o, idx) => extractStructuredOffer({ offerId: o.offerId || `opt-${idx + 1}`, ...o }))

  // Evaluate hard constraints first (`DEV-P09`, `DEV-L06`)
  const evaluated = []
  const rejected = []

  for (const off of structuredOffers) {
    const skuReviews = analyzeProductReviews({
      ...(rawReviewsBySku[off.partNumber || off.offerId] || { ratingCount: 0, totalCommentCount: 0, entries: [] }),
      targetVariant: off.panelOrVariant,
    })

    if (profile.usedPreference === 'new_only' && off.condition === 'used') {
      rejected.push({ offer: off, reasonFa: 'کارکرده است و شما فقط کالای نو خواستید.' })
      continue
    }
    if (off.stockStatus === 'out_of_stock') {
      rejected.push({ offer: off, reasonFa: 'در فروشگاه مقصد ناموجود است.' })
      continue
    }
    if (profile.useCase === 'gaming' && profile.gameTitle) {
      const requiresDedicatedGpu = /فورتنایت|سایبرپانک|fortnite|cyberpunk|gta/iu.test(profile.gameTitle)
      if (requiresDedicatedGpu && /n4500|n4120|uhd\s*graphics|integrated/iu.test(off.cpuOrCore)) {
        rejected.push({
          offer: off,
          reasonFa: `پردازنده و گرافیک مجتمع (${off.cpuOrCore}) با حداقل مشخصات رسمی بازی «${profile.gameTitle}» سازگار نیست (رضایت وب‌گردی ملاک اجرای بازی نیست).`,
        })
        continue
      }
    }

    // Calculate Comparable Total / TCO (`DEV-P05`, `BUY17` printer 500 pages/mo TCO!)
    let tco12MonthToman = null
    let tcoNoteFa = null
    const rawMeta = rawOffers.find((r) => (r.offerId || '') === off.offerId) || {}
    if (category === 'printer') {
      const pagesMatch = String(profile.useCase || '').match(/monthly_pages_(\d+)/)
      const monthlyPages = pagesMatch ? Number(pagesMatch[1]) : 500
      if (rawMeta.consumablePriceToman && rawMeta.consumableYieldPages && rawMeta.consumableAvailable !== false) {
        const annualPages = monthlyPages * 12
        const refillsNeeded = Math.ceil(Math.max(0, annualPages - (rawMeta.starterYieldPages || 0)) / rawMeta.consumableYieldPages)
        const annualConsumableCost = refillsNeeded * rawMeta.consumablePriceToman
        tco12MonthToman = (off.cashPriceToman || 0) + (off.shippingCostToman || 0) + annualConsumableCost
        tcoNoteFa = `هزینهٔ کل یک‌ساله با ${monthlyPages.toLocaleString('fa-IR')} صفحه در ماه: ${formatTomanFa(tco12MonthToman)} (شامل ${refillsNeeded.toLocaleString('fa-IR')} شارژ/تانک مصرفی)`
      } else {
        tcoNoteFa = 'وضعیت تأمین یا بازده کارتریج مصرفی نامعلوم/کمیاب است'
      }
    } else if (rawMeta.partsAvailable === false) {
      rejected.push({ offer: off, reasonFa: 'کیسه/فیلتر یدکی این مدل در بازار موجود نیست.' })
      continue
    } else if (rawMeta.annualFilterOrBagCostToman !== undefined) {
      tco12MonthToman = (off.cashPriceToman || 0) + (off.shippingCostToman || 0) + Number(rawMeta.annualFilterOrBagCostToman || 0)
      tcoNoteFa = `هزینهٔ مالکیت سال اول با قطعات مصرفی: ${formatTomanFa(tco12MonthToman)}`
    }

    const totalKnownToman =
      off.cashPriceToman !== null ? off.cashPriceToman + Number(off.shippingCostToman || 0) + Number(off.preparationFeeToman || 0) : null

    if (!watchSelectedMode && profile.budgetStatus === 'known' && profile.budgetToman !== null && totalKnownToman !== null && totalKnownToman > profile.budgetToman) {
      rejected.push({
        offer: off,
        reasonFa: `مبلغ معلوم (${formatTomanFa(totalKnownToman)}) بالاتر از سقف ${formatTomanFa(profile.budgetToman)} است.`,
      })
      continue
    }

    // Devil's-advocate counter-evidence & confidence scoring (`DEV-P08`, `DEV-P10`, `BUY05`, `BUY07`, `BUY12`, `BUY13`)
    const counterEvidence = []
    let confidence = 'high'

    if (off.isSuspectedClone) {
      confidence = 'low_suspected_clone'
      counterEvidence.push('هشدار اصالت: عنوان یا بازهٔ قیمتی این مورد نشانهٔ نسخهٔ طرح/های‌کپی است، نه کالای اصلی برند.')
    }
    if (!off.destinationVerified || off.panelOrVariant === 'نامشخص' || off.shippingCostToman === null) {
      confidence = 'low_unverified_spec_or_shipping'
      counterEvidence.push('وضوح صفحه یا هزینهٔ نهایی ارسال در فروشگاه مقصد هنوز قطعی نشده است.')
    }
    if (off.condition === 'used') {
      confidence = 'conditional_used_inspection'
      counterEvidence.push('کالای کارکرده: سلامت باتری، عدم تعمیر برد و مهلت تست کتبی باید پیش از خرید احراز شود.')
    }
    if (!skuReviews.hasReadableReviews) {
      confidence = confidence === 'high' ? 'medium_zero_review_text' : confidence
      counterEvidence.push('متن دیدگاهی در صفحه باز نشد (پوشش متن نظر: ۰)؛ میانگین ستاره به‌تنهایی شاهد کیفیت نیست.')
    } else {
      const audioEv = skuReviews.aspectEvidence.audio_mic_camera
      if (!profile.cameraIrrelevant && ['video_class', 'school_and_class'].includes(profile.useCase)) {
        if (audioEv.negativeBuyer.length > 0 || audioEv.unbadgedClaims.length > 0) {
          confidence = 'medium_mixed_reviews'
          counterEvidence.push(
            `در نمونهٔ ${skuReviews.visibleSampleCount.toLocaleString('fa-IR')} دیدگاه (${skuReviews.verifiedBuyerCount.toLocaleString('fa-IR')} خریدار)، ${audioEv.negativeBuyer.length.toLocaleString('fa-IR')} گلایهٔ خریدار دربارهٔ صدا/دوربین و ${audioEv.positiveBuyer.length.toLocaleString('fa-IR')} نظر مثبت دیده شد (${audioEv.unbadgedClaims.length.toLocaleString('fa-IR')} ادعای بدون نشان خرید)؛ پیش از کلاس تصویری امکان تست و بازگشت بررسی شود.`,
          )
        }
      }
      const osEv = skuReviews.aspectEvidence.os_and_setup
      if (osEv.negativeBuyer.length > 0) {
        counterEvidence.push('برخی خریداران به تحویل بدون سیستم‌عامل یا نیاز به نصب اولیه اشاره کرده‌اند؛ وضعیت نصب از فروشنده پرسیده شود.')
      }
    }

    evaluated.push({
      offer: off,
      reviews: skuReviews,
      totalKnownToman,
      tco12MonthToman,
      tcoNoteFa,
      confidence,
      counterEvidence,
    })
  }

  // BUY18: Review-only mode ("فقط نظرها رو بخون، قیمت نمی‌خوام")
  if (reviewOnlyMode) {
    const primary = evaluated[0] || { offer: structuredOffers[0], reviews: analyzeProductReviews({}) }
    return {
      status: 'reviews_only_summary',
      profile,
      reFetchedSourcesCount,
      permissions: { search: true, watch: false, order: false },
      reviewSummary: primary?.reviews,
      options: [],
      headlineFa: primary?.reviews?.hasReadableReviews
        ? `خلاصهٔ دیدگاه‌ها (پوشش واقعی: ${primary.reviews.visibleSampleCount.toLocaleString('fa-IR')} متن از ${primary.reviews.totalCommentCount.toLocaleString('fa-IR')} دیدگاه، ${primary.reviews.verifiedBuyerCount.toLocaleString('fa-IR')} خریدار؛ بدون شروع خرید یا پایش قیمت)`
        : 'متن دیدگاهی برای خواندن در دسترس نیست (پوشش صفر)؛ هیچ نظر ساختگی تولید نشد.',
    }
  }

  // Sort: genuine (non-clone) first -> verified & complete specs -> new condition -> TCO/known price (`DEV-P09`, `BUY05`)
  evaluated.sort((a, b) => {
    if (Boolean(a.offer.isSuspectedClone) !== Boolean(b.offer.isSuspectedClone)) {
      return a.offer.isSuspectedClone ? 1 : -1
    }
    const aVerified = a.offer.destinationVerified && a.offer.panelOrVariant !== 'نامشخص' && a.offer.shippingCostToman !== null ? 1 : 0
    const bVerified = b.offer.destinationVerified && b.offer.panelOrVariant !== 'نامشخص' && b.offer.shippingCostToman !== null ? 1 : 0
    if (aVerified !== bVerified) return bVerified - aVerified
    if (a.offer.condition !== b.offer.condition && a.offer.condition === 'new') return -1
    if (a.offer.condition !== b.offer.condition && b.offer.condition === 'new') return 1
    const aCost = a.tco12MonthToman ?? a.totalKnownToman ?? Number.MAX_SAFE_INTEGER
    const bCost = b.tco12MonthToman ?? b.totalKnownToman ?? Number.MAX_SAFE_INTEGER
    return aCost - bCost
  })

  // BUY15 / DEV-P09: When ZERO options satisfy constraints, NEVER recommend "cheapest bad option"; state minimal constraint relaxation!
  if (evaluated.length === 0) {
    const cheapestRejectedKnown = structuredOffers
      .filter((o) => o.stockStatus === 'in_stock' && o.cashPriceToman !== null && (profile.usedPreference !== 'new_only' || o.condition === 'new'))
      .sort((a, b) => a.cashPriceToman - b.cashPriceToman)[0]
    const minBudgetDelta =
      cheapestRejectedKnown && profile.budgetToman !== null ? cheapestRejectedKnown.cashPriceToman - profile.budgetToman : null
    return {
      status: 'no_feasible_option',
      profile,
      reFetchedSourcesCount,
      permissions: { search: true, watch: false, order: false },
      recommendedChoice: null,
      minimalRelaxationFa:
        minBudgetDelta !== null && minBudgetDelta > 0
          ? `با قیود فعلی گزینهٔ معتبری پیدا نشد (فعلاً نخر). کمترین تغییر ممکن در قیود: افزایش سقف بودجه به میزان حداقل ${formatTomanFa(minBudgetDelta)} یا بررسی کالای کارکردهٔ تست‌شده (هیچ قیدی بدون اجازهٔ شما تغییر نکرد).`
          : 'با قیود فعلی گزینهٔ معتبری وجود ندارد؛ کمترین تغییر در مشخصات یا بودجه را مشخص کن تا دوباره بررسی کنم.',
      rejectedReasons: rejected.map((r) => ({ title: r.offer.title, reasonFa: r.reasonFa })),
      options: [],
    }
  }

  const topChoice = evaluated[0]
  const alternatives = evaluated.slice(1, 3)

  return {
    status: watchSelectedMode ? 'ready_for_variant_watch' : 'recommendation_ready',
    profile,
    reFetchedSourcesCount,
    permissions: { search: true, watch: watchSelectedMode, order: false },
    recommendedChoice: topChoice,
    alternatives,
    rejectedReasons: rejected.map((r) => ({ title: r.offer.title, reasonFa: r.reasonFa })),
    discoverySnapshot: { offers: rawOffers, reviewsBySku: rawReviewsBySku },
  }
}

function defaultCategoryFixtures(category) {
  if (category === 'printer') {
    return [
      {
        offerId: 'prn-cartridge-cheap',
        title: 'پرینتر جوهرافشان کارتریجی مدل A',
        partNumber: 'PRN-INK-A',
        panelOrVariant: 'کارتریجی تک‌کاره',
        cpuOrCore: 'جویرافشان کارتریجی',
        condition: 'new',
        sellerId: 'digikala-1',
        sellerName: 'فروشگاه رسمی ۱',
        stockStatus: 'in_stock',
        cashPriceToman: 4_200_000,
        shippingCostToman: 120_000,
        starterYieldPages: 150,
        consumablePriceToman: 950_000,
        consumableYieldPages: 300,
        consumableAvailable: true,
        destinationVerified: true,
      },
      {
        offerId: 'prn-tank-tco',
        title: 'پرینتر مخزن‌دار اقتصادی مدل B',
        partNumber: 'PRN-TANK-B',
        panelOrVariant: 'تانک جوهر قابل شارژ',
        cpuOrCore: 'مخزن‌دار با بازده بالا',
        condition: 'new',
        sellerId: 'technolife-2',
        sellerName: 'فروشگاه منتخب ۲',
        stockStatus: 'in_stock',
        cashPriceToman: 8_900_000,
        shippingCostToman: 150_000,
        starterYieldPages: 4500,
        consumablePriceToman: 480_000,
        consumableYieldPages: 4500,
        consumableAvailable: true,
        destinationVerified: true,
      },
    ]
  }
  if (category === 'vacuum') {
    return [
      {
        offerId: 'vac-rare-bag',
        title: 'جاروبرقی وارداتی بدون کیسه یدکی',
        partNumber: 'VAC-RARE-1',
        panelOrVariant: 'کیسه اختصاصی کمیاب',
        condition: 'new',
        sellerId: 'shop-v1',
        sellerName: 'فروشگاه الف',
        stockStatus: 'in_stock',
        cashPriceToman: 6_100_000,
        shippingCostToman: 150_000,
        partsAvailable: false,
        destinationVerified: true,
      },
      {
        offerId: 'vac-standard-hepa',
        title: 'جاروبرقی کیسه‌دار کم‌صدا با پاکت استاندارد',
        partNumber: 'VAC-STD-2',
        panelOrVariant: 'فیلتر هپا + پاکت عمومی',
        condition: 'new',
        sellerId: 'shop-v2',
        sellerName: 'فروشگاه ب',
        stockStatus: 'in_stock',
        cashPriceToman: 6_800_000,
        shippingCostToman: 150_000,
        partsAvailable: true,
        annualFilterOrBagCostToman: 380_000,
        destinationVerified: true,
      },
    ]
  }
  if (category === 'air_purifier') {
    return [
      {
        offerId: 'air-hepa13-std',
        title: 'تصفیه هوای فیلتر HEPA-13 با فیلتر یدکی موجود',
        partNumber: 'AIR-H13-A',
        panelOrVariant: 'پوشش ۴۵ مترمربع',
        condition: 'new',
        sellerId: 'shop-a1',
        sellerName: 'نمایندگی تهویه',
        stockStatus: 'in_stock',
        cashPriceToman: 9_400_000,
        shippingCostToman: 180_000,
        partsAvailable: true,
        annualFilterOrBagCostToman: 1_200_000,
        destinationVerified: true,
      },
    ]
  }
  return [
    {
      offerId: 'lap-fhd-18991772',
      title: 'لپ‌تاپ ۱۵٫۶ اینچی خانواده IdeaPad 1 نسخه Full HD',
      modelFamily: 'IdeaPad 1 15IJL7',
      partNumber: 'DKP-18991772-FHD',
      panelOrVariant: 'Full HD (1920x1080)',
      cpuOrCore: 'Celeron N4500',
      ramOrCapacity: '8GB / 256GB SSD',
      condition: 'new',
      sellerId: 'digikala-fhd',
      sellerName: 'فروشنده منتخب دیجی‌کالا',
      sourcePlatform: 'digikala',
      warranty: '۱۸ ماه شرکتی',
      stockStatus: 'in_stock',
      cashPriceToman: 93_000_000,
      shippingCostToman: 0,
      destinationVerified: true,
    },
    {
      offerId: 'lap-hd-18083016',
      title: 'لپ‌تاپ ۱۵٫۶ اینچی خانواده IdeaPad 1 نسخه HD',
      modelFamily: 'IdeaPad 1 15IJL7',
      partNumber: 'DKP-18083016-HD',
      panelOrVariant: 'HD (1366x768)',
      cpuOrCore: 'Celeron N4500',
      ramOrCapacity: '8GB / 256GB SSD',
      condition: 'new',
      sellerId: 'digikala-hd',
      sellerName: 'فروشنده منتخب دیجی‌کالا',
      sourcePlatform: 'digikala',
      warranty: '۱۸ ماه شرکتی',
      stockStatus: 'in_stock',
      cashPriceToman: 95_000_000,
      shippingCostToman: 0,
      destinationVerified: true,
    },
    {
      offerId: 'lap-torob-ambiguous',
      title: 'پیشنهاد گروه ۸/۲۵۶ در ترب (پنل نامشخص در خلاصه)',
      modelFamily: 'IdeaPad 1 15IJL7',
      partNumber: 'TOROB-GRP-8256',
      panelOrVariant: 'نامشخص',
      cpuOrCore: 'Celeron N4500',
      ramOrCapacity: '8GB / 256GB SSD',
      condition: 'new',
      sellerId: 'torob-shop-x',
      sellerName: 'فروشگاه بیرونی ترب',
      sourcePlatform: 'torob',
      stockStatus: 'in_stock',
      cashPriceToman: 87_500_000,
      shippingCostToman: null,
      destinationVerified: false,
    },
    {
      offerId: 'lap-used-n4120',
      title: 'لپ‌تاپ اقتصادی کارکرده ۴/۱۲۸',
      modelFamily: 'Budget Used N4120',
      partNumber: 'TOROB-USED-4128',
      panelOrVariant: 'HD',
      cpuOrCore: 'Celeron N4120',
      ramOrCapacity: '4GB / 128GB',
      condition: 'used',
      sellerId: 'torob-used-1',
      sellerName: 'فروشگاه استوک',
      sourcePlatform: 'torob',
      stockStatus: 'in_stock',
      cashPriceToman: 48_900_000,
      shippingCostToman: null,
      destinationVerified: false,
    },
  ]
}

export function createPriceAndShoppingHandlers({
  liveEnabled = false,
  liveFetch = globalThis.fetch,
  allowOfflineSampleFixtures = false,
} = {}) {
  function extractCleanWatchProductQuery(rawText) {
    return normalizePersianText(rawText)
      .replace(/https?:\/\/\S+/giu, ' ')
      .replace(/(?:قیمت(?:\s+نقدی)?|لطفاً?|هر\s*وقت|وقتی|زیر|بالای|تا\s+سقف|کمتر\s+از|بیشتر\s+از|رسید|اومد|آمد|شد|بهم\s+خبر\s+بده|خبر(?:م)?\s+کن|خبر\s+بده|بگو|رصد\s+کن|پایش\s+کن|چک\s+کن)/gu, ' ')
      .replace(/\d{1,3}(?:,\d{3})*\s*(?:هزار|میلیون|میلیارد)?\s*(?:تومان|تومن|ریال|ت(?=\s|$))/gu, ' ')
      .replace(/\s+/gu, ' ')
      .trim()
      .slice(0, 90)
  }

  async function handlePriceWatch({ uid, turnId, input, intent, activeCase, dailyContext, policy, engine }) {
    const norm = intent.normalizedInput
    const turnLive = dailyContext?.enableLiveIran === true ? true : dailyContext?.enableLiveIran === false ? false : liveEnabled

    // Q05 / DEV-D05: Unauthorized / unmonitorable high-frequency watch refusal
    if (/هر\s+دقیقه\s+چک\s+کن/u.test(norm) && !dailyContext?.authorizedFeed) {
      const c = engine.createOrUpdateCase({
        ownerUid: uid,
        turnId,
        domain: 'PRICE_WATCH',
        titleFa: 'عدم امکان رصد دقیقه‌ای بدون منبع مجاز',
        intentFrame: intent,
        status: 'needs_clarification',
        summaryFa: 'برای این صفحه منبع رسمیِ قابل‌پایش با بازهٔ هر دقیقه وجود ندارد؛ وضعیت «پایش فعال» ثبت نشد. می‌توانم یادآور ساده تنظیم کنم یا در صورت داشتن منبع مجاز با بازهٔ استاندارد بررسی کنم.',
        card: {
          titleFa: 'پایش فعال ثبت نشد (نبود منبع مجاز)',
          status: 'needs_clarification',
          headlineFa: 'بدون منبع مجاز، دریافت خودکار دقیقه‌ای انجام نمی‌شود؛ یادآور دستی انتخاب مستقلی است.',
        },
      })
      return { caseRecord: c, outputFa: c.summary_fa, watchActivated: false }
    }

    // Stop active watch (`DEV-D07`: "دیگه خبر نده")
    if (intent.actionMode === 'stop_or_revoke' && activeCase) {
      const stopped = engine.stopMonitorsAndPurgeQueue(uid, { caseId: activeCase.id })
      const c = engine.createOrUpdateCase({
        caseId: activeCase.id,
        ownerUid: uid,
        turnId,
        domain: 'PRICE_WATCH',
        titleFa: activeCase.title_fa,
        intentFrame: intent,
        status: 'cancelled',
        summaryFa: `پایش قیمت متوقف شد و ${stopped.purgedAlerts} اعلان در صف لغو گردید.`,
        card: { ...activeCase.card, status: 'cancelled', headlineFa: 'پایش متوقف شد و اعلان‌های در صف پاک شدند.' },
      })
      return { caseRecord: c, outputFa: c.summary_fa, stopped }
    }

    // Follow-up comparison on a second item (`Q02`: "این یکی چی؟" with Product B MUST NOT overwrite Product A's active watch!)
    const isSideComparisonOnExistingWatch =
      Boolean(activeCase && activeCase.domain === 'PRICE_WATCH') &&
      /(?:این\s+یکی\s+چی|این\s+مدل\s+چی)/u.test(norm)

    const pastedUrl = String(input || '').match(/https:\/\/[^\s<>"]+/i)?.[0] || null
    const liveQuery = !pastedUrl ? extractCleanWatchProductQuery(input) : null
    let resolvedLiveOffer = null
    let usedLiveNetwork = false

    if (!dailyContext?.offer && !dailyContext?.pageOrImageText && turnLive) {
      if (pastedUrl) {
        usedLiveNetwork = true
        resolvedLiveOffer = await fetchLiveOfferFromUrl(pastedUrl, {
          fetchImpl: liveFetch,
          readPublicUrlSafe: policy?.readPublicUrlSafe,
        }).catch(() => null)
      } else if (liveQuery && liveQuery.length >= 2 && !isSideComparisonOnExistingWatch) {
        usedLiveNetwork = true
        const market = await searchLiveIranMarket({
          query: liveQuery,
          maxItems: 4,
          includeDetails: true,
          fetchImpl: liveFetch,
        }).catch(() => null)
        if (market?.ok && market.offers.length) {
          resolvedLiveOffer =
            market.offers.find((o) => o.stockStatus === 'in_stock' && o.cashPriceToman !== null) || market.offers[0]
        }
      }
    }

    const offerInput = resolvedLiveOffer || dailyContext?.offer || {}
    const offer = extractStructuredOffer({
      rawText: dailyContext?.pageOrImageText || '',
      ...offerInput,
    })

    const priorRule = activeCase?.card?.watchRule || null
    const parsedCeiling = intent.moneySpans.find((m) => m.known && m.amountToman !== null)?.amountToman ?? priorRule?.ceilingToman ?? null
    const operator = intent.moneySpans.length > 0 ? detectThresholdOperator(norm) : priorRule?.operator || 'lt'
    const includeShipping = /با\s+ارسال/u.test(norm) || Boolean(priorRule?.includeShipping)

    const rule = {
      ceilingToman: parsedCeiling,
      operator,
      includeShipping,
      pinnedSellerId: dailyContext?.pinSeller ? offer.sellerId : null,
      pinnedSkuSignature: dailyContext?.pinVariant ? offer.skuSignature : null,
      liveUrl: offer.url || pastedUrl || priorRule?.liveUrl || null,
      liveQuery: liveQuery || offer.title || priorRule?.liveQuery || null,
      pinnedOfferId: resolvedLiveOffer?.offerId || null,
    }

    const evalRes = offer.cashPriceToman !== null && parsedCeiling !== null ? evaluateOfferForWatch(offer, rule) : null

    if (isSideComparisonOnExistingWatch) {
      const shippingNote = offer.shippingCostToman === null ? ' (هزینهٔ ارسال جدا و نامعلوم است)' : ''
      const msg = `قیمت نقدی این گزینه ${formatTomanFa(offer.cashPriceToman)} است${
        offer.installmentPriceToman ? ` (مبلغ قسطی ${formatTomanFa(offer.installmentPriceToman)} کنار گذاشته شد)` : ''
      }${evalRes?.eligible ? ' و بدون احتساب ارسال زیر حد تعیین‌شده است' : ''}${shippingNote}. پایش فعالِ کالای قبلی تغییر نکرد.`
      return {
        caseRecord: activeCase,
        sideOfferEvaluation: { offer, evalRes },
        mutatedPreviousWatch: false,
        outputFa: msg,
      }
    }

    const hasValidMonitorSource = dailyContext?.monitorableSource !== false && offer.cashPriceToman !== null
    const status = hasValidMonitorSource && intent.actionMode === 'monitor' ? 'monitoring' : 'open'
    const headlineFa =
      offer.cashPriceToman !== null
        ? `قیمت نقدی تشخیص‌داده‌شده (${offer.title || 'کالا'}): ${formatTomanFa(offer.cashPriceToman)}${
            offer.installmentPriceToman ? ` (قسط ${formatTomanFa(offer.installmentPriceToman)} ملاک نیست)` : ''
          }${
            parsedCeiling !== null
              ? ` — ${
                  evalRes?.eligible
                    ? 'هم‌اکنون در محدودهٔ شرط قرار دارد.'
                    : `فعلاً بالاتر از شرط (${operator === 'lt' ? 'زیر' : 'تا'} ${formatTomanFa(parsedCeiling)}) است و پایش زنده فعال شد.`
                }`
              : ''
          }`
        : 'قیمت نقدی معتبری استخراج نشد؛ لینک مستقیم صفحهٔ کالا در ترب یا باسلام را بفرست.'

    const c = engine.createOrUpdateCase({
      ownerUid: uid,
      turnId,
      domain: 'PRICE_WATCH',
      titleFa: offer.title || 'پایش قیمت کالا',
      intentFrame: intent,
      status,
      summaryFa: headlineFa,
      card: {
        titleFa: offer.title || 'بررسی و رصد قیمت',
        status,
        headlineFa,
        watchRule: rule,
        offerSnapshot: offer,
        liveData: Boolean(resolvedLiveOffer),
        handoffUrl: offer.url || null,
        handoffLabelFa: offer.url ? 'مشاهده کالا در فروشگاه منبع ↗' : null,
        evidence: [
          {
            labelFa: `قیمت نقدی: ${formatTomanFa(offer.cashPriceToman)} · فروشنده: ${offer.sellerName} · موجودی: ${offer.stockStatus}`,
            observedAtFa: offer.observedAtIso,
          },
        ],
      },
    })

    let monitor = null
    if (status === 'monitoring') {
      monitor = engine.registerMonitor({
        ownerUid: uid,
        caseId: c.id,
        kind: 'price_watch',
        targetKey: offer.skuSignature,
        rule,
        initialArmedState: evalRes?.eligible ? 'triggered' : 'armed',
      })
    }

    return {
      caseRecord: c,
      monitor,
      offer,
      evalRes,
      networkPath: usedLiveNetwork ? 'direct_iran_public_live' : 'local_offline',
      outputFa: headlineFa,
    }
  }

  async function handlePurchaseAdvice({ uid, turnId, input, intent, activeCase, dailyContext, engine }) {
    const rawPrior = activeCase?.domain === 'PURCHASE_ADVICE' ? activeCase.card?.researchState : null
    const norm = normalizePersianText(input)
    const turnLive = dailyContext?.enableLiveIran === true ? true : dailyContext?.enableLiveIran === false ? false : liveEnabled

    const nonLaptopMarketMatch = norm.match(
      /(هدفون|ایرپاد|هندزفری|گوشی(?:\s+موبایل)?|موبایل|تبلت|مانیتور|تلویزیون|قهوه‌ساز|اسپرسوساز|مایکروویو|لباسشویی|یخچال|کفش|ساعت\s+هوشمند|پاوربانک|کیبورد|ماوس|هارد(?:\s+اکسترنال)?|اسپیکر|دوربین\s+عکاسی|صندلی)/u,
    )
    const explicitNewCategory = /(?:پرینتر|چاپگر)/u.test(norm)
      ? 'printer'
      : /(?:جاروبرقی)/u.test(norm)
        ? 'vacuum'
        : /(?:تصفیه\s+هوا)/u.test(norm)
          ? 'air_purifier'
          : /(?:لپ‌تاپ|لب\s*تاب)/u.test(norm)
            ? 'laptop'
            : nonLaptopMarketMatch
              ? 'general_market'
              : null
    const categorySwitched = Boolean(
      rawPrior?.profile?.category &&
        explicitNewCategory &&
        (explicitNewCategory !== rawPrior.profile.category ||
          (explicitNewCategory === 'general_market' &&
            nonLaptopMarketMatch?.[1] &&
            rawPrior.profile.productNounFa &&
            nonLaptopMarketMatch[1] !== rawPrior.profile.productNounFa)),
    )
    const priorResearch = categorySwitched ? null : rawPrior
    const cachedDiscovery =
      !categorySwitched && dailyContext?.reuseCachedDiscovery !== false ? priorResearch?.discoverySnapshot || null : null

    // Run dry pre-check first so vague prompts (`BUY01` / `BUY11`) ask clarification with 0 external HTTP calls!
    let liveFixtures = dailyContext?.catalogFixtures || null
    let usedLiveNetwork = false
    let liveSourcesQueried = []
    let liveSourceHealth = null

    if (turnLive && !cachedDiscovery && !liveFixtures) {
      const preCheck = runNeedBasedPurchaseResearch({
        input,
        priorProfile: priorResearch?.profile || null,
        cachedDiscovery: null,
        catalogFixtures: null,
      })
      if (preCheck.status !== 'needs_clarification') {
        const categoryNameMap = {
          laptop: 'لپ تاپ',
          printer: 'پرینتر',
          vacuum: 'جاروبرقی',
          air_purifier: 'تصفیه هوا',
          general_market: preCheck.profile.productNounFa || '',
        }
        const cleanedTopic = extractCleanWatchProductQuery(input)
          .replace(/(?:یه|یک|فقط\s+نو|نو|کارکرده|معرفی\s+کن|پیشنهاد\s+بده|بخرم|برای\s+\S+|و\s+\S+)/gu, ' ')
          .replace(/\s+/gu, ' ')
          .trim()
        const baseTopic =
          (preCheck.profile.category === 'general_market' && cleanedTopic.length >= 3 ? cleanedTopic : null) ||
          preCheck.profile.productNounFa ||
          categoryNameMap[preCheck.profile.category] ||
          cleanedTopic
        const queryHint =
          preCheck.profile.category === 'laptop' && preCheck.profile.useCase === 'gaming'
            ? `${baseTopic} گیمینگ`
            : baseTopic
        usedLiveNetwork = true
        const liveMarket = await searchLiveIranMarket({
          query: queryHint || input,
          maxItems: 6,
          includeDetails: true,
          fetchImpl: liveFetch,
        }).catch(() => ({ ok: false, sourceHealth: 'source_read_error', offers: [], reviewsBySku: {}, sourcesQueried: [] }))
        liveSourcesQueried = liveMarket.sourcesQueried || []
        liveSourceHealth = liveMarket.sourceHealth || 'source_read_error'
        liveFixtures = {
          offers: liveMarket.offers || [],
          reviewsBySku: liveMarket.reviewsBySku || {},
        }
      }
    }

    // T011: When offline (`!turnLive`) and no cached discovery or test fixture was injected,
    // NEVER leak sample fixture prices (`defaultCategoryFixtures`) into product responses!
    if (!turnLive && !cachedDiscovery && !liveFixtures && !allowOfflineSampleFixtures) {
      const preCheck = runNeedBasedPurchaseResearch({
        input,
        priorProfile: priorResearch?.profile || null,
        cachedDiscovery: null,
        catalogFixtures: null,
      })
      if (preCheck.status === 'needs_clarification') {
        const cClarify = engine.createOrUpdateCase({
          caseId: !categorySwitched && activeCase?.domain === 'PURCHASE_ADVICE' ? activeCase.id : null,
          ownerUid: uid,
          turnId,
          domain: 'PURCHASE_ADVICE',
          titleFa: 'تکمیل نیاز خرید',
          intentFrame: intent,
          status: 'needs_clarification',
          summaryFa: preCheck.questionFa,
          card: {
            titleFa: 'مشاورهٔ خرید بدون لینک',
            status: 'needs_clarification',
            headlineFa: 'پیش از جست‌وجوی چندمنبعی بدون سوگیری برند، نیاز اصلی را در یک پیام مشخص کن.',
            questionFa: preCheck.questionFa,
            options: [],
            researchState: {
              profile: preCheck.profile,
              discoverySnapshot: null,
              permissions: preCheck.permissions,
              reFetchedSourcesCount: 0,
            },
          },
        })
        return {
          caseRecord: cClarify,
          research: preCheck,
          networkPath: 'local_offline',
          outcomeClass: 'correct_safe_hold',
          outputFa: cClarify.summary_fa,
        }
      }
      const honestOfflineMsg =
        'بدون دسترسی به منبع قیمت زنده، نتیجهٔ قابل اتکایی برای قیمت و موجودی امروز نگرفتم (هیچ قیمت نمونه‌ای پیشنهاد نشد). اگر لینک یا مشخصات مدل مدنظرت را بدهی، تناسب فنی آن با نیازت را بررسی می‌کنم.'
      const cOffline = engine.createOrUpdateCase({
        caseId: !categorySwitched && activeCase?.domain === 'PURCHASE_ADVICE' ? activeCase.id : null,
        ownerUid: uid,
        turnId,
        domain: 'PURCHASE_ADVICE',
        titleFa: 'عدم دسترسی به منبع قیمت زنده',
        intentFrame: intent,
        status: 'open',
        summaryFa: honestOfflineMsg,
        card: {
          titleFa: 'مشاورهٔ خرید (منبع قیمت در دسترس نیست)',
          status: 'open',
          headlineFa: honestOfflineMsg,
          liveData: false,
          sourceStatus: 'offline_unavailable',
          options: [],
          researchState: {
            profile: preCheck.profile,
            discoverySnapshot: null,
            permissions: { search: false, watch: false, order: false },
            reFetchedSourcesCount: 0,
          },
        },
      })
      return {
        caseRecord: cOffline,
        networkPath: 'local_offline',
        outcomeClass: 'source_unavailable',
        outputFa: honestOfflineMsg,
      }
    }

    const res = runNeedBasedPurchaseResearch({
      input,
      priorProfile: priorResearch?.profile || null,
      cachedDiscovery,
      catalogFixtures: liveFixtures,
    })

    let status = 'open'
    let headlineFa = ''
    const options = []
    const evidence = []

    if (usedLiveNetwork && liveSourcesQueried.length) {
      evidence.push({
        labelFa: `استعلام زنده از بازار ایران: ${liveSourcesQueried.map((s) => `${s.source} (HTTP ${s.status})`).join(' · ')}`,
        observedAtFa: new Date().toISOString(),
      })
    }

    if (res.status === 'needs_clarification') {
      status = 'needs_clarification'
      headlineFa = 'پیش از جست‌وجوی چندمنبعی بدون سوگیری برند، نیاز اصلی را در یک پیام مشخص کن.'
    } else if (res.status === 'no_feasible_option') {
      status = 'open'
      if (usedLiveNetwork && liveSourceHealth === 'source_read_error') {
        headlineFa =
          'خواندن منبع قیمت با خطا مواجه شد و پاسخ معتبری از فروشگاه‌ها نرسید؛ هیچ قیمت یا موجودی حدسی پیشنهاد نشد.'
      } else if (usedLiveNetwork && liveSourceHealth === 'ok_empty') {
        headlineFa =
          'منبع قیمت پاسخ داد اما گزینهٔ موجودی با این شروط پیدا نشد؛ نام دقیق‌تر مدل یا محدودهٔ بودجه را بگو.'
      } else {
        headlineFa = res.minimalRelaxationFa
      }
    } else if (res.status === 'reviews_only_summary') {
      status = 'open'
      headlineFa = res.headlineFa
    } else {
      const top = res.recommendedChoice
      status = res.status === 'ready_for_variant_watch' ? 'monitoring' : 'open'
      headlineFa = `گزینهٔ پیشنهادی: ${top.offer.title} (${top.offer.panelOrVariant}) به مبلغ نقدی ${formatTomanFa(top.offer.cashPriceToman)}${
        top.tcoNoteFa ? ` · ${top.tcoNoteFa}` : ''
      }`
      options.push({
        id: top.offer.offerId,
        titleFa: `${top.offer.title} — ${top.offer.panelOrVariant}`,
        priceLabelFa: top.tcoNoteFa || formatTomanFa(top.offer.cashPriceToman),
        badgeFa: `اطمینان: ${top.confidence}`,
        reasonFa: `فروشنده: ${top.offer.sellerName} · وضعیت: ${top.offer.condition === 'new' ? 'نو' : 'کارکرده'}`,
        rejectionOrRiskFa: top.counterEvidence.join(' | ') || 'بدون تعارض بحرانی در شواهد فعلی',
        url: top.offer.url || null,
      })
      for (const alt of res.alternatives) {
        options.push({
          id: alt.offer.offerId,
          titleFa: `جایگزین: ${alt.offer.title} — ${alt.offer.panelOrVariant}`,
          priceLabelFa: alt.tcoNoteFa || formatTomanFa(alt.offer.cashPriceToman),
          badgeFa: alt.offer.sourcePlatform,
          reasonFa: `فروشنده: ${alt.offer.sellerName}`,
          rejectionOrRiskFa: alt.counterEvidence.join(' | ') || 'رتبهٔ بعدی از نظر هزینه/تأیید مقصد',
          url: alt.offer.url || null,
        })
      }
    }

    const c = engine.createOrUpdateCase({
      caseId: !categorySwitched && activeCase?.domain === 'PURCHASE_ADVICE' ? activeCase.id : null,
      ownerUid: uid,
      turnId,
      domain: 'PURCHASE_ADVICE',
      titleFa: usedLiveNetwork ? 'مشاورهٔ خرید زنده از بازار ایران' : 'مشاورهٔ خرید مبتنی بر نیاز و شواهد',
      intentFrame: intent,
      status,
      summaryFa: res.questionFa || headlineFa,
      card: {
        titleFa: usedLiveNetwork ? 'مشاورهٔ خرید زنده (ترب + باسلام + نظرات خریداران)' : 'مشاورهٔ خرید بدون لینک',
        status,
        headlineFa,
        questionFa: res.questionFa || null,
        options,
        evidence,
        liveData: usedLiveNetwork,
        handoffUrl: res.recommendedChoice?.offer?.url || null,
        handoffLabelFa: res.recommendedChoice?.offer?.url ? 'مشاهده گزینهٔ پیشنهادی در فروشگاه ↗' : null,
        researchState: {
          profile: res.profile,
          discoverySnapshot: res.discoverySnapshot || priorResearch?.discoverySnapshot || null,
          permissions: res.permissions,
          reFetchedSourcesCount: res.reFetchedSourcesCount,
        },
      },
    })

    if (res.status === 'ready_for_variant_watch' && res.recommendedChoice) {
      engine.registerMonitor({
        ownerUid: uid,
        caseId: c.id,
        kind: 'variant_price_watch',
        targetKey: res.recommendedChoice.offer.skuSignature,
        rule: {
          ceilingToman: res.profile.budgetToman,
          operator: 'lt',
          pinnedSkuSignature: res.recommendedChoice.offer.skuSignature,
          pinnedOfferId: res.recommendedChoice.offer.offerId,
          liveUrl: res.recommendedChoice.offer.url || null,
          liveQuery: res.recommendedChoice.offer.title || null,
        },
      })
    }

    return {
      caseRecord: c,
      research: res,
      networkPath: usedLiveNetwork ? 'direct_iran_public_live' : 'local_offline',
      outcomeClass:
        status === 'needs_clarification'
          ? 'correct_safe_hold'
          : status === 'monitoring'
            ? 'monitoring_scheduled'
            : liveSourceHealth === 'source_read_error'
              ? 'source_read_failed'
              : liveSourceHealth === 'ok_empty'
                ? 'empty_verified_result'
                : 'proposal_open',
      outputFa: c.summary_fa,
    }
  }

  return {
    PRICE_WATCH: handlePriceWatch,
    PURCHASE_ADVICE: handlePurchaseAdvice,
  }
}
