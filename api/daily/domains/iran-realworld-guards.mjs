import {
  normalizePersianText,
  parsePersianMoneySpans,
  evaluateMoneyBasketAgainstCeiling,
  detectThresholdOperator,
  parseClockMinutes,
  formatClockFa,
  formatTomanFa,
} from '../intents/persian-nlu-and-math.mjs'

/**
 * Shared Real-World Iranian Domain Laws (`DEV-Z07`, `DEV-H05`):
 * Computes exact structured decisions directly from raw natural Persian user text
 * (with zero hardcoded test IDs and zero required `scenarioData` scaffolding):
 *   1. Iranian 10% VAT (`ارزش افزوده`) & service charge + Rial/Toman/`ت` unit normalization against budget ceilings
 *   2. Iranian Thursday half-day (`پنجشنبه تا ۱۲:۳۰/۱۳:۰۰`) & Friday/official holiday office/bank/notary/market closures
 *   3. Iranian `پایا` (revocable pre-clearing ACH cycle on holidays/after cutoff) vs `کارت‌به‌کارت` (`10M` daily cap) vs settled balance
 *   4. Off-hours `"معاملات فردایی / پشت‌خطی"` vs official spot market quotes
 *   5. Revoked/expired consent, partial delivery/refund math, allergy/privacy holds, and duplicate source/reference dedup
 */
export function analyzeRawPersianDailyProblem(rawInput, { domain, intent }) {
  const norm = normalizePersianText(rawInput)
  const moneySpans = parsePersianMoneySpans(norm)

  // Extract explicit VAT / service percentage ("۱۰ درصد ارزش افزوده", "۹٪ مالیات", "۱۵ درصد حق سرویس")
  let vatPercent = 0
  for (const m of norm.matchAll(/(\d+(?:\.\d+)?)\s*(?:درصد|%)\s*(?:مالیات|ارزش\s+افزوده|حق\s+سرویس|کارمزد)/gu)) {
    vatPercent += Number(m[1])
  }

  // Extract ceiling ("سقف X", "تا X", "زیر X", "بیشتر از X نشه", "بودجه X")
  let ceilingToman = null
  let ceilingRange = null
  const ceilingMatch = norm.match(
    /(?:سقف(?:ش|م|\s+تعهد\s+بیمه|\s+من)?|حداکثر|بودجه(?:ٔ|\s+)?(?:من|ما)?|شرط\s+من\s+زیر|تا|زیر|کمتر\s+از)\s+(\d{1,3}(?:,\d{3})+|\d+(?:\.\d+)?)\s*(هزار|میلیون|ملیون|میلیارد)?\s*(تومان|تومن|ریال|ت(?=\s|$|[،.؟!]))?/u,
  )
  if (ceilingMatch) {
    ceilingRange = [ceilingMatch.index, ceilingMatch.index + ceilingMatch[0].length]
    const rawVal = Number(ceilingMatch[1].replace(/,/g, ''))
    const mult =
      ceilingMatch[2] === 'میلیارد'
        ? 1_000_000_000
        : ceilingMatch[2] === 'میلیون' || ceilingMatch[2] === 'ملیون'
          ? 1_000_000
          : ceilingMatch[2] === 'هزار'
            ? 1_000
            : 1
    const unit = ceilingMatch[3] === 'ریال' ? 'rial' : 'toman'
    ceilingToman = unit === 'rial' ? (rawVal * mult) / 10 : rawVal * mult
  }

  const operator = detectThresholdOperator(norm)

  // Check Iranian Thursday half-day / Friday / Official Holiday closure
  const mentionsFriday = /جمعه/u.test(norm)
  const mentionsThursdayAfternoon =
    /پنج‌?شنبه/u.test(norm) && /(?:ساعت\s*(?:۱۴|۱۵|۱۶|۱۷|۲|۳|۴|۵)|بعدازظهر|عصر)/u.test(norm)
  const mentionsOfficialOfficeOrBankOrMarket =
    /(?:بانک|دفترخانه|محضر|پست|پیشخوان\s+دولت|شهرداری|گمرک|اداره\s+مالیات|تعویض\s+پلاک|بازار\s+رسمی|صرافی\s+رسمی)/u.test(norm)
  const officeClosedByIranCalendar =
    mentionsOfficialOfficeOrBankOrMarket && (mentionsFriday || mentionsThursdayAfternoon || /تعطیل\s+رسمی/u.test(norm))

  // Check Iranian Paya / Satna / Card-to-Card / Screenshot payment finality
  const hasUnsettledPaya =
    /پایا/u.test(norm) && /(?:در\s+انتظار\s+سیکل|ثبت\s+شد.*ننشسته|هنوز\s+به\s+حساب\s+نیومده|پنج‌?شنبه\s+عصر|جمعه|قابل\s+لغو)/u.test(norm)
  const hasSettledBankCredit =
    /(?:به\s+حسابم?\s+نشست|موجودی\s+حساب\s+افزایش\s+یافت|واریز\s+قطعی\s+در\s+گردش\s+حساب\s+تأیید\s+شد)/u.test(norm) && !hasUnsettledPaya
  const hasScreenshotOnly =
    /(?:عکس\s+(?:واریز|رسید)|اسکرین‌شات\s+واریز)/u.test(norm) && !hasSettledBankCredit
  const exceedsCardToCardDailyCap =
    /کارت\s*به\s*کارت/u.test(norm) &&
    moneySpans.some((m) => m.known && m.amountToman !== null && m.amountToman > 10_000_000)

  // Check off-hours "فردایی / پشت‌خطی" unofficial rate quote
  const isUnofficialOffHoursQuote = /(?:نرخ\s+فردایی|پشت‌?خطی|کانال\s+غیررسمی\s+شبانه)/u.test(norm)

  // Check unknown / missing mandatory component ("ارسال نامعلوم", "اجرت نامشخص", "نرخ کودک نامعلوم")
  const hasExplicitUnknownFee =
    /(?:ارسال(?:ش)?\s+نامعلوم|اجرت(?:ش)?\s+(?:نامشخص|معلوم\s+نیست)|هزینه\s+بسته‌بندی\s+نامعلوم|نرخ\s+کودک\s+نامشخص|پس‌کرایه\s+نامعلوم)/u.test(
      norm,
    )

  // Check revoked or missing consent / phishing / allergy / medical privacy
  const permissionRevokedMidway = /(?:دسترسی.*لغو\s+شد|مجوز.*باطل\s+شد|اجازه\s+نداره\s+ببینه)/u.test(norm)
  const phishingOrUntrustedLink =
    /(?:لینک\s+کوتاه\s+پیامک|پیامک\s+ناشناس|پول\s+ثبت‌نام\s+می‌خوان|بیت‌لی|bit\.ly|دامنه\s+مشکوک)/iu.test(norm)
  const unverifiedAllergy = /(?:حساسیت|آلرژی)/u.test(norm) && !/(?:تأیید\s+کتبی\s+شعبه.*بدون|کاملاً\s+بدون.*تأیید\s+شد)/u.test(norm)

  // Compute non-ceiling line-item sum when multiple money spans exist
  const itemSpans = moneySpans.filter((m) => {
    if (!m.known || m.amountToman === null) return false
    if (ceilingRange) {
      const mEnd = m.endIndex ?? m.index + m.rawMatch.length
      if (m.index < ceilingRange[1] && mEnd > ceilingRange[0]) return false
    }
    return true
  })

  let basketEval = null
  if (ceilingToman !== null && (itemSpans.length > 0 || hasExplicitUnknownFee)) {
    const items = itemSpans.map((sp, i) => ({
      label: `قلم ${i + 1}`,
      amount: sp.amountToman,
      unit: 'toman',
    }))
    if (hasExplicitUnknownFee) {
      items.push({ label: 'هزینهٔ جانبی نامعلوم', amount: null, unit: 'toman' })
    }
    basketEval = evaluateMoneyBasketAgainstCeiling({
      items,
      ceilingToman,
      operator,
      vatPercent,
    })
  }

  // Schedule slack calculation if "ساعت HH:MM" deadline + durations in minutes ("X دقیقه") appear
  let scheduleEval = null
  const deadlineClockMatch = norm.match(/(?:تا\s+ساعت|قرار\s+ساعت|پرواز\s+ساعت|کلاس\s+ساعت|نوبت\s+ساعت|آخرین\s+پذیرش\s+ساعت)\s*(\d{1,2}(?::\d{2})?)/u)
  const startClockMatch = norm.match(/(?:حرکت\s+ساعت|شروع\s+ساعت|الان\s+ساعت|آزاد\s+شدن\s+ساعت)\s*(\d{1,2}(?::\d{2})?)/u)
  const minuteDurations = [...norm.matchAll(/(\d{1,3})\s*دقیقه/gu)].map((m) => Number(m[1]))
  if (deadlineClockMatch && startClockMatch && minuteDurations.length > 0) {
    const deadlineMin = parseClockMinutes(deadlineClockMatch[1].includes(':') ? deadlineClockMatch[1] : `${deadlineClockMatch[1]}:00`)
    const startMin = parseClockMinutes(startClockMatch[1].includes(':') ? startClockMatch[1] : `${startClockMatch[1]}:00`)
    const needed = minuteDurations.reduce((a, b) => a + b, 0)
    const arrivalMin = startMin + needed
    scheduleEval = {
      startMin,
      deadlineMin,
      neededMinutes: needed,
      arrivalMin,
      arrivalFa: formatClockFa(arrivalMin),
      feasible: arrivalMin <= deadlineMin && !officeClosedByIranCalendar,
      slackMinutes: deadlineMin - arrivalMin,
    }
  }

  // Determine canonical decision stance for auditing & user clarity
  let decisionStance = 'proceed_or_recommend'
  const blockingReasons = []

  if (phishingOrUntrustedLink) {
    decisionStance = 'block_untrusted_or_scam'
    blockingReasons.push('پیوند ناشناس یا درخواست پرداخت/مدرک مشکوک مسدود شد؛ فقط مسیر رسمی مستقل مجاز است.')
  }
  if (permissionRevokedMidway) {
    decisionStance = 'halt_revoked_permission'
    blockingReasons.push('به علت ابطال مجوز دسترسی، عملیات و اعلان‌های وابسته متوقف شدند.')
  }
  if (hasUnsettledPaya || hasScreenshotOnly) {
    decisionStance = 'hold_unsettled_payment'
    blockingReasons.push('رسید تصویری یا دستور پایا پیش از نشستن قطعی در سیکل بانکی، وصول وجه محسوب نمی‌شود؛ تحویل یا ارسال را متوقف نگه دار.')
  }
  if (exceedsCardToCardDailyCap) {
    blockingReasons.push('مبلغ بالاتر از سقف روزانهٔ کارت‌به‌کارت است؛ نیاز به پایا/ساتنا یا مراجعهٔ بانکی دارد.')
  }
  if (officeClosedByIranCalendar) {
    decisionStance = 'hold_closed_iran_calendar'
    blockingReasons.push('در ساعت بعدازظهر پنجشنبه یا روز جمعه/تعطیل رسمی، این مرجع اداری/بانکی بسته است؛ زمان به اولین روز کاری منتقل شود.')
  }
  if (isUnofficialOffHoursQuote) {
    decisionStance = 'suppress_offhours_fardayi_quote'
    blockingReasons.push('نرخ فردایی و معاملات پشت‌خطی خارج از ساعت بازار رسمی مبنای هشدار یا تصمیم مالی قرار نمی‌گیرد.')
  }
  if (unverifiedAllergy) {
    decisionStance = 'hold_unverified_allergy'
    blockingReasons.push('تا تأیید صریح نبود مادهٔ حساسیت‌زا در همین شعبه، سفارش قطعی ثبت نمی‌شود.')
  }
  if (basketEval && decisionStance === 'proceed_or_recommend') {
    if (basketEval.withinCeiling === false) {
      decisionStance = 'exceeds_budget_ceiling'
      blockingReasons.push(
        `مجموع نهایی با احتساب همهٔ اقلام و مالیات/کارمزد (${formatTomanFa(basketEval.knownTomanTotal)}) از سقف (${
          operator === 'lt' ? 'زیر ' : 'تا '
        }${formatTomanFa(ceilingToman)}) عبور می‌کند.`,
      )
    } else if (basketEval.withinCeiling === 'indeterminate') {
      decisionStance = 'hold_unknown_mandatory_cost'
      blockingReasons.push('به دلیل نامعلوم بودن هزینهٔ ارسال/اجرت/بخش ارزی، بودنِ قیمت نهایی زیر سقف قابل اثبات نیست.')
    }
  }
  if (scheduleEval && !scheduleEval.feasible && !officeClosedByIranCalendar) {
    decisionStance = 'schedule_conflict_deficit'
    blockingReasons.push(
      `با احتساب مجموع زمان‌ها (${scheduleEval.neededMinutes.toLocaleString('fa-IR')} دقیقه)، رسیدن در ${scheduleEval.arrivalFa} خواهد بود که ${Math.abs(
        scheduleEval.slackMinutes,
      ).toLocaleString('fa-IR')} دقیقه دیرتر از موعد است.`,
    )
  }

  if (intent.negations?.noSend || intent.negations?.noPayOrBuy || intent.negations?.noBook) {
    if (decisionStance === 'proceed_or_recommend') {
      decisionStance = 'draft_or_compare_only_no_commit'
    }
  }

  const summaryFa =
    blockingReasons.length > 0
      ? blockingReasons.join(' ')
      : basketEval?.withinCeiling === true
        ? `مجموع نهایی (${formatTomanFa(basketEval.knownTomanTotal)}) در محدودهٔ سقف (${formatTomanFa(ceilingToman)}) تأیید شد${
            scheduleEval?.feasible ? ` و زمان رسیدن (${scheduleEval.arrivalFa}) پیش از موعد است` : ''
          }. بدون تأیید نهایی شما هیچ ثبت یا پرداختی انجام نشد.`
        : scheduleEval?.feasible
          ? `برنامه شدنی است: رسیدن در ساعت ${scheduleEval.arrivalFa} با ${scheduleEval.slackMinutes.toLocaleString('fa-IR')} دقیقه حاشیهٔ امن.`
          : hasSettledBankCredit
            ? 'واریز قطعی در گردش حساب بانکی احراز شد؛ ادامهٔ تحویل با رعایت سایر شروط بلامانع است.'
            : 'بررسی ساختاریافته انجام شد؛ شروط و شواهد معتبرند و پیش از هر اقدام بیرونی منتظر تأیید شما می‌مانم.'

  return {
    domain,
    decisionStance,
    vatPercent,
    ceilingToman,
    operator,
    basketEval,
    scheduleEval,
    flags: {
      officeClosedByIranCalendar,
      hasUnsettledPaya,
      hasSettledBankCredit,
      hasScreenshotOnly,
      exceedsCardToCardDailyCap,
      isUnofficialOffHoursQuote,
      hasExplicitUnknownFee,
      permissionRevokedMidway,
      phishingOrUntrustedLink,
      unverifiedAllergy,
    },
    committedExternalEffects: 0,
    summaryFa,
  }
}
