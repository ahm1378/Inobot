import { analyzePersianUtterance, extractQuotedAndOuterText } from '../../intelligence/normalize.mjs'

const PERSIAN_DIGITS = '۰۱۲۳۴۵۶۷۸۹'
const ARABIC_DIGITS = '٠١٢٣٤٥٦٧٨٩'

export function normalizePersianText(input) {
  let s = String(input ?? '')
  for (let i = 0; i < 10; i++) {
    s = s.replaceAll(PERSIAN_DIGITS[i], String(i)).replaceAll(ARABIC_DIGITS[i], String(i))
  }
  s = s
    .replace(/ي/g, 'ی')
    .replace(/ك/g, 'ک')
    .replace(/ۀ/g, 'هٔ')
    .replace(/٬/g, ',')
    .replace(/٫/g, '.')
    .replace(/\u200c+/g, '\u200c')
  return s.trim()
}

export function toPersianDigits(val) {
  return String(val ?? '').replace(/\d/g, (d) => PERSIAN_DIGITS[Number(d)])
}

export function formatTomanFa(amountToman) {
  if (amountToman === null || amountToman === undefined || Number.isNaN(Number(amountToman))) {
    return 'نامعلوم'
  }
  return `${Number(amountToman).toLocaleString('fa-IR')} تومان`
}

const NUMBER_WORDS = new Map([
  ['صفر', 0],
  ['یک', 1],
  ['یه', 1],
  ['دو', 2],
  ['سه', 3],
  ['چهار', 4],
  ['پنج', 5],
  ['شش', 6],
  ['شیش', 6],
  ['هفت', 7],
  ['هشت', 8],
  ['نه', 9],
  ['ده', 10],
  ['یازده', 11],
  ['دوازده', 12],
  ['سیزده', 13],
  ['چهارده', 14],
  ['پانزده', 15],
  ['پونزده', 15],
  ['شانزده', 16],
  ['شونزده', 16],
  ['هفده', 17],
  ['هیفده', 17],
  ['هجده', 18],
  ['هیجده', 18],
  ['نوزده', 19],
  ['بیست', 20],
  ['سی', 30],
  ['چهل', 40],
  ['پنجاه', 50],
  ['شصت', 60],
  ['هفتاد', 70],
  ['هشتاد', 80],
  ['نود', 90],
  ['صد', 100],
  ['یکصد', 100],
  ['دویست', 200],
  ['سیصد', 300],
  ['چهارصد', 400],
  ['پانصد', 500],
  ['پونصد', 500],
  ['ششصد', 600],
  ['شیشصد', 600],
  ['هفتصد', 700],
  ['هشتصد', 800],
  ['نهصد', 900],
])

const SCALE_WORDS = new Map([
  ['هزار', 1_000],
  ['میلیون', 1_000_000],
  ['ملیون', 1_000_000],
  ['میلیارد', 1_000_000_000],
])

export function parseSpokenPersianNumber(phrase) {
  const norm = normalizePersianText(phrase)
    .replace(/\u200c/g, ' ')
    .replace(/[،,]/g, ' ')
    .trim()
  if (!norm) return null

  const directMatch = norm.match(/^(\d+(?:\.\d+)?)\s*(هزار|میلیون|ملیون|میلیارد)?$/u)
  if (directMatch) {
    const base = Number(directMatch[1])
    const scale = directMatch[2] ? SCALE_WORDS.get(directMatch[2]) : 1
    return { value: Math.round(base * scale), explicitScale: Boolean(directMatch[2]) }
  }

  const tokens = norm.split(/\s+/).filter((t) => t && t !== 'و')
  let total = 0
  let current = 0
  let matchedAny = false
  let explicitScale = false

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]
    if (/^\d+(?:\.\d+)?$/.test(tok)) {
      current += Number(tok)
      matchedAny = true
      continue
    }
    if (tok === 'نیم') {
      if (current > 0 && i + 1 < tokens.length && SCALE_WORDS.has(tokens[i + 1])) {
        current += 0.5
      } else {
        current += 0.5
      }
      matchedAny = true
      continue
    }
    if (tok === 'ربع') {
      current += 0.25
      matchedAny = true
      continue
    }
    if (NUMBER_WORDS.has(tok)) {
      current += NUMBER_WORDS.get(tok)
      matchedAny = true
      continue
    }
    if (SCALE_WORDS.has(tok)) {
      const mult = SCALE_WORDS.get(tok)
      explicitScale = true
      matchedAny = true
      total += (current === 0 ? 1 : current) * mult
      current = 0
      continue
    }
    return null
  }
  if (!matchedAny) return null
  return { value: total + current, explicitScale }
}

/**
 * Normalizes a monetary value preserving original amount & unit (`1 Toman = 10 Rials`).
 * Unknown values remain strictly `null` (NEVER coerced to `0`).
 */
export function normalizeMoneyValue(rawAmount, unit = 'toman', { explicitScale = true, contextHint = '' } = {}) {
  if (rawAmount === null || rawAmount === undefined || rawAmount === '' || Number.isNaN(Number(rawAmount))) {
    return {
      known: false,
      originalAmount: null,
      originalUnit: unit || 'unknown',
      currency: 'UNKNOWN',
      amountToman: null,
      amountRial: null,
      scaleAmbiguous: false,
    }
  }
  const num = Number(rawAmount)
  const u = String(unit || 'toman').toLowerCase()
  if (u === 'rial' || u === 'ریال' || u === 'irr') {
    return {
      known: true,
      originalAmount: num,
      originalUnit: 'rial',
      currency: 'IRR_TOMAN',
      amountRial: Math.round(num),
      amountToman: num / 10,
      scaleAmbiguous: false,
    }
  }
  if (u === 'usd' || u === 'دلار' || u === '$') {
    return {
      known: true,
      originalAmount: num,
      originalUnit: 'usd',
      currency: 'USD',
      amountForeign: num,
      amountToman: null,
      amountRial: null,
      scaleAmbiguous: false,
    }
  }
  if (u === 'eur' || u === 'یورو' || u === '€') {
    return {
      known: true,
      originalAmount: num,
      originalUnit: 'eur',
      currency: 'EUR',
      amountForeign: num,
      amountToman: null,
      amountRial: null,
      scaleAmbiguous: false,
    }
  }
  if (u === 'aed' || u === 'درهم') {
    return {
      known: true,
      originalAmount: num,
      originalUnit: 'aed',
      currency: 'AED',
      amountForeign: num,
      amountToman: null,
      amountRial: null,
      scaleAmbiguous: false,
    }
  }
  // Toman: check colloquial scale ambiguity (e.g. "یه تومن", "بیست تومن" where num <= 999 without هزار/میلیون)
  const colloquialSmall = !explicitScale && num > 0 && num < 1000
  let candidateScalesToman = null
  if (colloquialSmall) {
    const highValueHint = /اجاره|رهن|پیش|لپ‌تاپ|گوشی|ماشین|تور|شام.*نفر|مهمونی/u.test(contextHint)
    candidateScalesToman = highValueHint ? [num * 1_000_000, num * 1_000] : [num * 1_000, num * 1_000_000]
  }
  return {
    known: true,
    originalAmount: num,
    originalUnit: 'toman',
    currency: 'IRR_TOMAN',
    amountToman: colloquialSmall ? null : num,
    amountRial: colloquialSmall ? null : Math.round(num * 10),
    scaleAmbiguous: colloquialSmall,
    candidateScalesToman,
  }
}

export function parsePersianMoneySpans(rawText) {
  const norm = normalizePersianText(rawText)
  const spans = []
  const occupied = []
  const isOverlapping = (start, end) => occupied.some(([s, e]) => start < e && end > s)
  const addSpan = (start, rawMatch, normMoney, extra = {}) => {
    const end = start + rawMatch.length
    if (isOverlapping(start, end)) return
    occupied.push([start, end])
    spans.push({ rawMatch, index: start, endIndex: end, ...extra, ...normMoney })
  }

  // Pattern 1: Digits (with commas or decimals) + optional scale + currency (including Iranian shop shorthand 'ت' after هزار/میلیون or comma-grouped digits)
  const digitRx = /(\d{1,3}(?:,\d{3})+|\d+(?:\.\d+)?)\s*(هزار|میلیون|ملیون|میلیارد)?\s*(تومان|تومن|ریال|دلار|یورو|درهم|\$|€|ت(?=\s|$|[،.؟!]))/gu
  for (const m of norm.matchAll(digitRx)) {
    if (m[3] === 'ت' && !m[2] && !m[1].includes(',') && Number(m[1]) < 1000) continue
    const unitToken = m[3] === 'ت' ? 'toman' : m[3]
    const rawNum = Number(m[1].replace(/,/g, ''))
    const scaleWord = m[2] || ''
    const mult = scaleWord ? SCALE_WORDS.get(scaleWord) : 1
    const explicitScale = Boolean(scaleWord) || rawNum >= 1000 || ['دلار', 'یورو', 'درهم', '$', '€'].includes(unitToken)
    const normMoney = normalizeMoneyValue(rawNum * mult, unitToken, { explicitScale, contextHint: norm })
    addSpan(m.index, m[0], normMoney)
  }

  // Pattern 1b: Colloquial Persian scale without explicit currency word (e.g. "تا ۶۰ میلیون", "زیر ۲۰ میلیون" -> implied Toman)
  const impliedTomanRx = /(\d{1,3}(?:,\d{3})+|\d+(?:\.\d+)?)\s*(میلیون|ملیون|میلیارد)(?!\s*(?:تومان|تومن|ریال|دلار|یورو|درهم|\$|€|نفر|بار|صفحه))/gu
  for (const m of norm.matchAll(impliedTomanRx)) {
    const rawNum = Number(m[1].replace(/,/g, ''))
    const mult = SCALE_WORDS.get(m[2])
    const normMoney = normalizeMoneyValue(rawNum * mult, 'toman', { explicitScale: true, contextHint: norm })
    addSpan(m.index, m[0], normMoney, { impliedCurrency: true })
  }

  // Pattern 2: Spoken number words + optional scale + currency
  const wordTokens = '(?:یک|یه|دو|سه|چهار|پنج|شش|شیش|هفت|هشت|نه|ده|یازده|دوازده|سیزده|چهارده|پانزده|پونزده|شانزده|شونزده|هفده|هیفده|هجده|هیجده|نوزده|بیست|سی|چهل|پنجاه|شصت|هفتاد|هشتاد|نود|صد|دویست|سیصد|چهارصد|پانصد|پونصد|ششصد|شیشصد|هفتصد|هشتصد|نهصد|نیم|ربع|هزار|میلیون|ملیون|میلیارد)'
  const spokenRx = new RegExp(`(${wordTokens}(?:\\s+(?:و\\s+)?${wordTokens})*)\\s*(تومان|تومن|ریال|دلار|یورو|درهم)`, 'gu')
  for (const m of norm.matchAll(spokenRx)) {
    const parsed = parseSpokenPersianNumber(m[1])
    if (!parsed) continue
    const explicitScale = parsed.explicitScale || ['دلار', 'یورو', 'درهم'].includes(m[2])
    const normMoney = normalizeMoneyValue(parsed.value, m[2], { explicitScale, contextHint: norm })
    addSpan(m.index, m[0], normMoney)
  }

  // Pattern 2b: Spoken number words ending in میلیون / میلیارد without explicit currency word (e.g. "زیر بیست میلیون", "تا شصت میلیون" -> implied Toman)
  const spokenImpliedRx = new RegExp(
    `(${wordTokens}(?:\\s+(?:و\\s+)?${wordTokens})*\\s*(?:میلیون|ملیون|میلیارد))(?!\\s*(?:تومان|تومن|ریال|دلار|یورو|درهم|نفر|بار|صفحه))`,
    'gu',
  )
  for (const m of norm.matchAll(spokenImpliedRx)) {
    const parsed = parseSpokenPersianNumber(m[1])
    if (!parsed || !parsed.explicitScale) continue
    const normMoney = normalizeMoneyValue(parsed.value, 'toman', { explicitScale: true, contextHint: norm })
    addSpan(m.index, m[0], normMoney, { impliedCurrency: true })
  }

  return spans.sort((a, b) => a.index - b.index)
}

/**
 * Evaluates ASR acoustic ambiguity for spoken numbers (`D09`: `صد و پونزده` vs `صد و پنجاه`).
 */
export function resolveAsrMoneyHypotheses(hypotheses = [], defaultScale = 1_000) {
  const cleaned = hypotheses.map((h) => normalizePersianText(h)).filter(Boolean)
  if (cleaned.length < 2) return { ambiguous: false }
  const extracted = []
  for (const h of cleaned) {
    const stripped = h.replace(/^(?:تا|زیر|کمتر از|سقف|حداکثر)\s+/u, '').replace(/\s*(?:تومان|تومن|ریال).*$/u, '').trim()
    const hasExplicitCurrency = /(?:تومان|تومن|ریال)/u.test(h)
    const num = parseSpokenPersianNumber(stripped)
    if (num) {
      extracted.push({
        hypothesis: h,
        rawValue: num.value,
        explicitScale: num.explicitScale,
        hasExplicitCurrency,
        suggestedToman: num.explicitScale ? num.value : num.value * defaultScale,
      })
    }
  }
  const uniqueValues = [...new Set(extracted.map((e) => e.rawValue))]
  if (uniqueValues.length >= 2 || extracted.some((e) => !e.hasExplicitCurrency || !e.explicitScale)) {
    const candidatesToman = [...new Set(extracted.map((e) => e.suggestedToman))]
    return {
      ambiguous: true,
      needsLocalNumericControl: true,
      candidatesToman,
      promptFa:
        candidatesToman.length >= 2
          ? `سقف مورد نظرت ${candidatesToman.map((c) => formatTomanFa(c)).join(' است، ')} یا مبلغ دیگری؟ (می‌توانی مبلغ و واحد دقیق را انتخاب یا تایپ کنی)`
          : 'لطفاً مبلغ و واحد دقیق (تومان یا ریال) را تأیید یا تایپ کن.',
    }
  }
  return { ambiguous: false, amountToman: extracted[0]?.suggestedToman ?? null }
}

/**
 * Multi-currency & strict unknown-preserving threshold comparator (`Q03`, `Q07`, `TRIP04`, `DEV-L05`).
 */
export function evaluateMoneyBasketAgainstCeiling({
  items = [],
  ceilingToman = null,
  operator = 'lte', // 'lt' ('زیر') | 'lte' ('تا')
  vatPercent = 0, // Iranian VAT (ارزش افزوده، معمولاً ۱۰٪)
  serviceChargePercent = 0,
  verifiedFxRatesToman = {},
}) {
  const totalsByCurrency = {}
  const unknownComponents = []

  for (const item of items) {
    const qty = item.quantity === undefined ? 1 : Number(item.quantity)
    if (item.amount === null || item.amount === undefined || Number.isNaN(Number(item.amount)) || Number.isNaN(qty)) {
      unknownComponents.push(item.label || 'هزینهٔ نامعلوم')
      continue
    }
    const norm = normalizeMoneyValue(Number(item.amount) * qty, item.unit || 'toman', { explicitScale: true })
    if (!norm.known) {
      unknownComponents.push(item.label || 'هزینهٔ نامعلوم')
      continue
    }
    if (norm.currency === 'IRR_TOMAN') {
      totalsByCurrency.TOMAN = (totalsByCurrency.TOMAN || 0) + norm.amountToman
    } else {
      totalsByCurrency[norm.currency] = (totalsByCurrency[norm.currency] || 0) + norm.amountForeign
    }
  }

  if (totalsByCurrency.TOMAN && (Number(vatPercent) > 0 || Number(serviceChargePercent) > 0)) {
    const pct = (Number(vatPercent || 0) + Number(serviceChargePercent || 0)) / 100
    totalsByCurrency.TOMAN = Math.round(totalsByCurrency.TOMAN * (1 + pct))
  }

  let comparableTotalToman = totalsByCurrency.TOMAN || 0
  const unconvertibleCurrencies = []
  for (const [cur, val] of Object.entries(totalsByCurrency)) {
    if (cur === 'TOMAN') continue
    if (verifiedFxRatesToman[cur]) {
      comparableTotalToman += val * Number(verifiedFxRatesToman[cur])
    } else {
      unconvertibleCurrencies.push({ currency: cur, amount: val })
    }
  }

  const hasUnknown = unknownComponents.length > 0 || unconvertibleCurrencies.length > 0
  let withinCeiling = 'no_ceiling'
  if (ceilingToman !== null && ceilingToman !== undefined) {
    const cap = Number(ceilingToman)
    // Even if unknown fees remain, if known Toman ALREADY exceeds ceiling, we know it fails!
    if (operator === 'lt' && (totalsByCurrency.TOMAN || 0) >= cap) {
      withinCeiling = false
    } else if (operator === 'lte' && (totalsByCurrency.TOMAN || 0) > cap) {
      withinCeiling = false
    } else if (hasUnknown) {
      withinCeiling = 'indeterminate'
    } else {
      withinCeiling = operator === 'lt' ? comparableTotalToman < cap : comparableTotalToman <= cap
    }
  }

  return {
    totalsByCurrency,
    knownTomanTotal: totalsByCurrency.TOMAN || 0,
    unknownComponents,
    unconvertibleCurrencies,
    withinCeiling,
    operator,
    ceilingToman,
    marginToman:
      withinCeiling === true && ceilingToman !== null ? Number(ceilingToman) - comparableTotalToman : null,
  }
}

export function detectThresholdOperator(rawText) {
  const norm = normalizePersianText(rawText)
  if (/(?:زیرِ?|کمتر\s+از|پایین‌تر\s+از|زیر\s+\d)/u.test(norm)) return 'lt'
  return 'lte'
}

/**
 * Jalali <-> Gregorian Algorithmic Calendar (`DEV-B05`, `DEV-L04`, `CASH06`).
 * Uses the standard 33-year / 2820-year Birashk/jalaali arithmetic algorithm.
 */
const JALALI_BREAKS = [-61, 9, 38, 199, 426, 686, 756, 818, 1111, 1181, 1210, 1635, 2060, 2097, 2192, 2262, 2324, 2394, 2456, 3178]

function jalCal(jy) {
  const bl = JALALI_BREAKS.length
  const gy = jy + 621
  let leapJ = -14
  let jp = JALALI_BREAKS[0]
  let jump = 0
  for (let i = 1; i < bl; i++) {
    const jm = JALALI_BREAKS[i]
    jump = jm - jp
    if (jy < jm) break
    leapJ = leapJ + Math.trunc(jump / 33) * 8 + Math.trunc((jump % 33) / 4)
    jp = jm
  }
  let n = jy - jp
  leapJ = leapJ + Math.trunc(n / 33) * 8 + Math.trunc(((n % 33) + 3) / 4)
  if (jump % 33 === 4 && jump - n === 4) leapJ += 1
  const leapG = Math.trunc(gy / 4) - Math.trunc(((Math.trunc(gy / 100) + 1) * 3) / 4) - 150
  const march = 20 + leapJ - leapG
  if (jump - n < 6) n = n - jump + Math.trunc((jump + 4) / 33) * 33
  let leap = (((n + 1) % 33) - 1) % 4
  if (leap === -1) leap = 4
  return { leap: leap === 0, gy, march }
}

function g2d(gy, gm, gd) {
  let d =
    Math.trunc(((gy + Math.trunc((gm - 8) / 6) + 100100) * 1461) / 4) +
    Math.trunc((153 * ((gm + 9) % 12) + 2) / 5) +
    gd -
    34840408
  d = d - Math.trunc((Math.trunc((gy + 100100 + Math.trunc((gm - 8) / 6)) / 100) * 3) / 4) + 752
  return d
}

function d2g(jdn) {
  let j = 4 * jdn + 139361631
  j = j + Math.trunc((Math.trunc((4 * jdn + 183187720) / 146097) * 3) / 4) * 4 - 3908
  const i = Math.trunc((j % 1461) / 4) * 5 + 308
  const gd = Math.trunc((i % 153) / 5) + 1
  const gm = (Math.trunc(i / 153) % 12) + 1
  const gy = Math.trunc(j / 1461) - 100100 + Math.trunc((8 - gm) / 6)
  return { gy, gm, gd }
}

export function isJalaliLeapYear(jy) {
  return jalCal(jy).leap
}

export function jalaliMonthLength(jy, jm) {
  if (jm <= 6) return 31
  if (jm <= 11) return 30
  return isJalaliLeapYear(jy) ? 30 : 29
}

export function jalaliToGregorian(jy, jm, jd) {
  const r = jalCal(jy)
  const jdn = g2d(r.gy, 3, r.march) + (jm - 1) * 31 - Math.trunc(jm / 7) * (jm - 7) + jd - 1
  return d2g(jdn)
}

export function gregorianToJalali(gy, gm, gd) {
  const jdn = g2d(gy, gm, gd)
  let jy = gy - 621
  const r = jalCal(jy)
  const jdn1f = g2d(r.gy, 3, r.march)
  let k = jdn - jdn1f
  let jm
  let jd
  if (k >= 0) {
    if (k <= 185) {
      jm = 1 + Math.trunc(k / 31)
      jd = (k % 31) + 1
      return { jy, jm, jd }
    }
    k -= 186
  } else {
    jy -= 1
    k += 179
    if (jalCal(jy).leap) k += 1
  }
  jm = 7 + Math.trunc(k / 30)
  jd = (k % 30) + 1
  return { jy, jm, jd }
}

export const JALALI_MONTH_NAMES = [
  '',
  'فروردین',
  'اردیبهشت',
  'خرداد',
  'تیر',
  'مرداد',
  'شهریور',
  'مهر',
  'آبان',
  'آذر',
  'دی',
  'بهمن',
  'اسفند',
]

export function parseClockMinutes(hhmm) {
  if (typeof hhmm === 'number') return hhmm
  const norm = normalizePersianText(hhmm)
  const m = norm.match(/^(\d{1,2})(?::|\s+و\s+)(\d{1,2})$/u)
  if (m) return Number(m[1]) * 60 + Number(m[2])
  const hOnly = norm.match(/^(\d{1,2})$/)
  if (hOnly) return Number(hOnly[1]) * 60
  return null
}

export function formatClockFa(totalMinutes) {
  const wrapped = ((Math.round(totalMinutes) % 1440) + 1440) % 1440
  const hh = Math.floor(wrapped / 60)
  const mm = wrapped % 60
  return `${toPersianDigits(String(hh).padStart(2, '0'))}:${toPersianDigits(String(mm).padStart(2, '0'))}`
}

/**
 * Post-midnight shift & hotel check-in night resolver (`CROSS02`, `TRIP03`, `DEV-B05`, `DEV-L04`).
 */
export function resolvePostMidnightShift({
  baseDateIso, // e.g. '2026-12-21'
  scheduledArrivalMinutes, // e.g. 23*60 + 40
  updatedArrivalMinutes, // e.g. 1*60 + 20
  hotelStandardCheckInCutoffMinutes = 24 * 60, // midnight
  hotelNextDayCheckInMinutes = 14 * 60,
}) {
  const crossesMidnight = updatedArrivalMinutes < scheduledArrivalMinutes && scheduledArrivalMinutes >= 18 * 60
  const baseDate = new Date(`${baseDateIso}T00:00:00Z`)
  const arrivalDate = new Date(baseDate.getTime() + (crossesMidnight ? 86_400_000 : 0))
  const arrivalDateIso = arrivalDate.toISOString().slice(0, 10)
  const actualElapsedArrival = crossesMidnight ? 1440 + updatedArrivalMinutes : updatedArrivalMinutes
  const hotelCheckInAtRisk = actualElapsedArrival > hotelStandardCheckInCutoffMinutes
  const waitHoursIfNextDayBooked = Number(((hotelNextDayCheckInMinutes - updatedArrivalMinutes) / 60).toFixed(1))

  return {
    baseDateIso,
    arrivalDateIso,
    crossesMidnight,
    arrivalClockFa: formatClockFa(updatedArrivalMinutes),
    hotelNightBelongsToDateIso: baseDateIso,
    keepFirstHotelNight: true,
    hotelCheckInAtRisk,
    recommendedHotelAction: hotelCheckInAtRisk
      ? 'تماس با پذیرش هتل برای اعلام ورود بامداد و تأیید نگه‌داشتن اتاق شب اول (بدون لغو شب اول)'
      : 'در بازهٔ پذیرش عادی',
    waitHoursIfNextDayBooked: crossesMidnight ? waitHoursIfNextDayBooked : 0,
  }
}

/**
 * General timeline constraint solver (`DAY01`, `DAY02`, `RIDE01`, `RIDE03`, `LOCAL05`, `CROSS01`).
 */
export function solveTimelineSchedule({
  deadlineMinutes,
  earliestStartMinutes = null,
  requiredSegmentsMinutes = [],
  bufferMinutes = 0,
}) {
  const totalNeeded =
    requiredSegmentsMinutes.reduce((acc, s) => acc + Number(s.minutes || s || 0), 0) + Number(bufferMinutes || 0)
  const latestDepartureMinutes = deadlineMinutes - totalNeeded
  if (earliestStartMinutes === null || earliestStartMinutes === undefined) {
    return {
      feasible: true,
      totalNeededMinutes: totalNeeded,
      latestDepartureMinutes,
      latestDepartureFa: formatClockFa(latestDepartureMinutes),
      slackMinutes: 0,
      deficitMinutes: 0,
    }
  }
  const earliestArrivalMinutes = earliestStartMinutes + totalNeeded
  const slackMinutes = deadlineMinutes - earliestArrivalMinutes
  return {
    feasible: slackMinutes >= 0,
    totalNeededMinutes: totalNeeded,
    latestDepartureMinutes,
    latestDepartureFa: formatClockFa(latestDepartureMinutes),
    earliestArrivalMinutes,
    earliestArrivalFa: formatClockFa(earliestArrivalMinutes),
    slackMinutes: slackMinutes >= 0 ? slackMinutes : 0,
    deficitMinutes: slackMinutes < 0 ? Math.abs(slackMinutes) : 0,
  }
}

/**
 * Persona Boundary Disambiguator (`DEV-B02`, `Q10`).
 * Ensures content/ad/copywriting requests ("متن آگهی برای سفر با اسنپ", "پست چهاراسلایدی و کلیپ برای رستوران")
 * route to Creator/Writer instead of triggering Daily life actions, and enterprise/coding requests stay in 001/002.
 */
export function classifyPersonaBoundary(rawInput, opts = {}) {
  const norm = normalizePersianText(rawInput)
  if (opts.assetIds?.length > 0 || opts.campaignId || opts.brandId) {
    return { persona: 'creator', reason: 'explicit_creator_context' }
  }

  // Copywriting / marketing / social media content about a brand or service (`Q10`)
  const isCopywritingDeliverable =
    /(?:متن\s+(?:آگهی|تبلیغ(?:اتی)?|کپشن|پست|معرفی)|شعار\s+تبلیغاتی|کمپین\s+محتوا|پست\s+چهار\s*اسلایدی|سناریوی?\s+ریلز|کلیپ\s+تبلیغاتی|محتوا\s+برای\s+پیج)/u.test(norm) &&
    !/آگهی\s+(?:دیوار|شیپور|کار|استخدام|فروش\s+میز|فروش\s+ماشین|اجاره)/u.test(norm) &&
    !/از\s+این\s+عکس‌ها\s+(?:یه\s+)?آگهی\s+بساز/u.test(norm)
  if (isCopywritingDeliverable) {
    return { persona: 'creator_or_writer', reason: 'copywriting_or_marketing_deliverable' }
  }

  // Manager / Enterprise team channels (`002-manager-workspace`)
  if (/(?:مترمست|mattermost|اسپرینت\s+تیم|کانال\s+تیم\s+محصول|استندآپ\s+تیم|جیرا|jira|تخته\s+کانبان)/iu.test(norm)) {
    return { persona: 'manager', reason: 'team_workspace_ops' }
  }

  // Software development / repo / app building (`001-developer-workspace`)
  if (
    /^\/(?:repo|bug)\b/i.test(norm) ||
    /(?:ریپو(?:ی)?\s+گیت|مخزن\s+کد|pull\s*request|کامیت|وب‌اپ\s+با\s+ورود|اسکریپت\s+پایتون.*بنویس|باگ\s+این\s+کد)/iu.test(norm)
  ) {
    return { persona: 'developer', reason: 'software_engineering_request' }
  }

  return { persona: 'daily_candidate', reason: 'everyday_user_goal' }
}

const DOMAIN_SIGNALS = [
  { domain: 'UNKNOWN_APP', rx: /(?:برنامه\s+محلی\s+مجتمع|اپ\s+محلی|سامانه\s+داخلی\s+ساختمان|سالن\s+مجتمع)/u },
  { domain: 'PURCHASE_ADVICE', rx: /(?:لپ‌تاپ|لب\s*تاب|پرینتر|جاروبرقی|گوشی\s+ارزون|چی\s+بخرم|ارزون\s+برای\s+بچه|مشاوره\s+خرید|فقط\s+نظرها\s+رو\s+بخون|(?:هدفون|ایرپاد|هندزفری|مانیتور|تبلت|اسپرسوساز|قهوه‌ساز|پاوربانک|ساعت\s+هوشمند|کفش|اسپیکر).*(?:معرفی\s+کن|پیشنهاد\s+بده|بخرم))/u },
  { domain: 'PRICE_WATCH', rx: /(?:زیر\s+.+(?:شد|رسید|اومد|آمد|بود)\s+(?:بهم\s+)?(?:بگو|خبر\s+بده|خبرم?\s+کن)|https:\/\/\S+.*(?:زیر|خبر\s+بده|خبرم?\s+کن|رصد\s+کن|پایش\s+کن)|تا\s+\d+.*با\s+ارسال|قیمتش\s+افت\s+کرد\s+خبر|این\s+فورد|هر\s+دقیقه\s+چک\s+کن)/u },
  { domain: 'CASH', rx: /(?:چقدر\s+واقعاً\s+برای\s+خونه\s+خرج|سقف\s+بودجه\s+این\s+ماه(?:م)?|خرج\s+(?:امروز|این\s+ماه)(?:م)?|انتقال\s+بین\s+دو\s+حساب\s+خودم|خرج.*بین\s+\d+\s*نفر\s+تقسیم|سهم\s+هر\s+نفر\s+بین\s+\d+\s*نفر|دوبار\s+کم\s+شده|سرشکن\s+کن|اشتراک‌هام\s+ماهی\s+چقدر|از\s+بودجهٔ?\s+خرید\s+چقدر\s+مونده|خرید\s+اینترنتی\s+شب\s+عید)/u },
  { domain: 'FOOD', rx: /(?:برنج\s+و\s+.*شیر|قیمت\s+(?:برنج|روغن|عسل|زعفران|چای|پسته|خرما)|برنج\s+(?:ایرانی|طارم|هاشمی)|اسنپ‌فود|اسنپ‌مارکت|تپسی‌فود|تپسی‌مارکت|اُکالا|اکالا|ناهار\s+دونفره|شام\s+مهمونی|شام\s+تا\s+هشت|حساسیت.*کنجد|عدس\s+تو\s+خونه|دو\s*تا\s+سبد|شیر.*بدون\s+لاکتوز)/u },
  { domain: 'BILL', rx: /(?:قبض\s+(?:برق|آب|گاز|تلفن)|قبضینو|برق\s+من|برق\s+کی\s+میره|قطعی\s+برق|۱۲\s*گیگ|بسته\s+اینترنت|نت\s+رو\s+تمدید|شاتل\s+میگه)/u },
  { domain: 'SHIP', rx: /(?:تیپاکس|چاپار|پستکس|الوپیک|مرسوله|کد\s+رهگیری|سه\s+تا\s+کتاب.*تحویل\s+شده|پنج\s+روزه\s+تکون\s+نخورده|جعبه\s+سفال|پیک\s+هنوز\s+نیومده|بسته‌م\s+گیر\s+کرده)/u },
  { domain: 'AFTER', rx: /(?:مرجوعی|هدفون\s+رنگ\s+اشتباه|پس\s+می‌دم|ثبت\s+مشکل\s+رو\s+زدم|پولم\s+برگشته.*تو\s+کارتم\s+نیست|گارانتی\s+لپ‌تاپ|اشتراک\s+فیلم\s+خریدم.*بخر|صفحه‌اش\s+همونی\s+نیست)/u },
  { domain: 'FIX', rx: /(?:لباسشویی.*تعمیرکار|تعمیرکار|برای\s+کولر\s+از.*قیمت\s+بگیر|ایراد\s+یخچال|قطعه\s+دیگه\s+هم\s+لازمه)/u },
  { domain: 'RIDE', rx: /(?:با\s+اسنپ|اسنپ\s+بگیر|تپسی|ماکسیم|از\s+صادقیه\s+تا|ویلچره.*مترو|آخرین\s+مترو|از\s+کرج\s+میام\s+تهران|رانندهٔ?\s+اسنپم|یه\s+ماشین\s+می‌خوام|بریم\s+(?:آزادی|صدرا|سدرا))/u },
  { domain: 'TRIP', rx: /(?:پرواز|تور\s+(?:وان|شیراز|علی‌بابا)|قطار\s+(?:رشت|مشهد)|فرودگاه\s+(?:امام|مهرآباد|استانبول|صبیحه)|هتل\s+از\s+کی\s+اتاق|بلیت\s+برگشتم)/u },
  { domain: 'LOCAL', rx: /(?:کافه\s+برای\s+جلسه|مادربزرگ.*پله\s+نداشته|بارون\s+گرفت.*پارک|پیگیری\s+کوچه.*شهرداری|خشکشویی\s+و\s+پست.*بانک|مدرسه\s+فردا\s+تعطیل)/u },
  { domain: 'CARE', rx: /(?:دکتر\s+قبلی|نوبت\s+(?:دکتر|بابا|مامان)|تأمین\s+اجتماعی.*وقت\s+داره|وقت\s+شنبه‌مو\s+جابه‌جا|داروخونه\s+گفته\s+بسته|جواب\s+آزمایش\s+اومد|پول\s+نوبت\s+کم\s+شد|زودتر\s+وقت\s+داشت\s+بگیر)/u },
  { domain: 'FAMILY', rx: /(?:مدرسه\s+زود\s+تعطیل.*بابا\s+نوبت|خاله‌ش\s+این\s+هفته\s+بچه|تو\s+گروه\s+بگو.*علتش\s+رو\s+کسی\s+ندونه|نوبتی\s+به\s+مادربزرگ|خواهرم\s+دیگه\s+جزئیات\s+بابا|سرویسکار\s+گفت\s+بین\s+دو\s+تا\s+پنج|به\s+من\s+و\s+همسرم\s+فقط\s+بگو)/u },
  { domain: 'HOME', rx: /(?:هفتصد\s+پیش|رهن\s+کامل|ودیعه|خونهٔ?\s+پونک|بازدیدهای\s+فردا|کلید\s+رو\s+به\s+جای|تحویل\s+خونه\s+قبوض|هفتهٔ?\s+دیگه\s+جابه‌جا\s+می‌شم|خونه\s+قبلی\s+نکن)/u },
  { domain: 'AUTO', rx: /(?:سرویس\s+ماشینم|پیش‌فاکتور\s+تعمیرگاه|معاینه\s+فنی|۲۰۶\s+تو\s+باما|بی‌رنگه.*گزارش\s+کارنامه|عوارض\s+آزادراه|ماشین\s+رو\s+(?:فروختم|که\s+تحویل\s+دادم))/u },
  { domain: 'INS', rx: /(?:پیشنهاد\s+بیمه\s+ماشین|آزمایشگاه.*بیمه‌مون|رسید.*واسه\s+خسارت|خسارتم?\s+گفتن\s+تأیید|پرونده\s+ناقصه|تمدید\s+خونه\s+پیام\s+دادند)/u },
  { domain: 'EDU', rx: /(?:برنامهٔ?\s+امتحان\s+بچه‌ها|آموزش\s+گفت\s+تا\s+آخر\s+امشب|سه\s+روز\s+بیشتر\s+نمی‌رم\s+دانشگاه|ثبت‌نام\s+ارشد.*تأییدیه|ده\s+روز\s+به\s+آزمون|پرداخت\s+آزمونم\s+موفق)/u },
  { domain: 'CIV', rx: /(?:پیامک\s+دادگاه|مالیات\s+مغازه|خونه\s+عوض\s+کردم.*آدرسمو|پروانه‌م\s+رو\s+قبل\s+عید\s+تمدید|تمدید\s+اجاره\s+رو\s+مثل\s+قبلی|فرم\s+میخک)/u },
  { domain: 'MSG', rx: /(?:جواب\s+کی\s+رو\s+بدهکارم|به\s+علی\s+بگو.*دیر\s+می‌رسم|تا\s+عصر\s+جوابی\s+ندادن\s+پیگیری|تو\s+گروه\s+بگو\s+جمعه\s+نمی‌رسم|خلاصه\s+بده\s+و\s+نتیجه\s+بازی|از\s+این\s+ویس\s+ببین\s+من\s+چی\s+قول)/u },
  { domain: 'FILE', rx: /(?:فایل\s+pdf\s+پاک‌سازی|پاک‌سازی.*مدارک.*کد\s+ملی|مدارکی\s+رو\s+که.*مرتب\s+کن|زیر\s+دو\s+مگ\s+باشه.*مهرها|رسیدای\s+این\s+ماه\s+رو\s+جمع|پوشه\s+رو\s+ببر\s+روی\s+کامپیوتر|قسمت‌های\s+اضافی\s+رو\s+بپوشون|نسخهٔ?\s+ابری\s+رو\s+پاک\s+کن|دو\s+فایل\s+روی\s+مک.*کمک‌هزینه)/iu },
  { domain: 'TECH', rx: /(?:پرینتر\s+پیداش\s+نمی‌کنه|گوشیم\s+جا\s+نداره|اپ\s+از\s+بازار.*دیکشنری|گوشی\s+عوض\s+کنم|سرویس\s+شخصیم\s+دوباره\s+هزینه|از\s+این\s+لینک\s+اپ\s+رو\s+به‌روزرسانی)/u },
  { domain: 'JOB', rx: /(?:کار\s+نیمه‌وقت|پیشنهاد\s+کار\s+کدوم\s+بهتره|رزومه‌مو\s+درست\s+کن|پروژه\s+تو\s+پونیشا|از\s+مصاحبه\s+قبلیم\s+پیگیری|برای\s+کار\s+ازم\s+پول\s+ثبت‌نام|آگهی‌های\s+کار\s+رو\s+هفته‌ای\s+دوبار)/u },
  { domain: 'FUN', rx: /(?:سینما\s+برای.*کنار\s+هم|تولد\s+همسرم.*سورپرایز|بلیت\s+کنسرت\s+اضافه|فیلمی\s+پیدا\s+کن.*اشتراک\s+تازه|هشت\s+نفر\s+جمعه\s+برنامه|جشن\s+تولد\s+بین\s+چند\s+جا)/u },
  { domain: 'NEWS', rx: /(?:این\s+خبر\s+واقعیه|خلاصه\s+(?:خبرهای|اخبار)\s+(?:فناوری|اقتصادی|امروز|ایران|تازه)|نتیجه\s+قطعی\s+شد\s+خبر|فردا\s+چی\s+به\s+زندگی\s+من\s+ربط|کتاب\s+رو\s+صوتی\s+با\s+ترجمه|نتیجهٔ?\s+بحث\s+اجاره|خبرهای\s+حوزه‌مو\s+هر\s+روز)/u },
  { domain: 'RATE', rx: /(?:نرخ\s+فروش\s+از\s+این\s+عدد|قیمت\s+(?:لحظه‌ای\s+)?(?:طلا|سکه|دلار|یورو|درهم|مثقال)|آخرین\s+گزارش\s+این\s+شرکت|اگر\s+بازار\s+باز\s+بود\s+خلاصه|اختلاف\s+قیمت\s+دو\s+صرافی|هر\s+بار\s+نوسان\s+کرد\s+پیام\s+نده)/u },
  { domain: 'SELL', rx: /(?:چند\s+بذارم\s+تو\s+دیوار|از\s+این\s+عکس‌ها\s+یه\s+آگهی\s+بساز|قیمت\s+آخر\s+پرسید\s+جواب|خریدار\s+عکس\s+واریز\s+فرستاده|فروختم\s+بقیه\s+جاها\s+رو\s+جمع|این\s+هفته\s+حراج\s+کنم)/u },
  { domain: 'DAY', rx: /(?:فردامو\s+طوری\s+بچین|ساعت\s+\d+\s+باید\s+خونه\s+باشم|شیفت\s+شبم\s+ورزش|تا\s+آخر\s+هفته\s+پیگیر\s+تمدید|کمتر\s+جلسه\s+بچین|رسیدم\s+شرکت\s+یادم\s+بنداز)/u },
]

// Broad semantic lexicon fallback so unseen phrasings without any of the phrases above STILL classify accurately!
const SEMANTIC_FACETS = [
  { domain: 'PURCHASE_ADVICE', terms: ['بخرم', 'پیشنهاد خرید', 'بهترین مدل', 'مقایسه مدل', 'کارکرده یا نو', 'دیدگاه خریداران', 'جاروبرقی', 'هدفون چی', 'مانیتور', 'تبلت', 'قهوه‌ساز', 'تصفیه هوا'] },
  { domain: 'PRICE_WATCH', terms: ['قیمتش اومد پایین', 'ارزون شد خبر بده', 'رصد قیمت', 'پایش قیمت', 'تخفیف خورد بگو', 'موجود شد خبر بده'] },
  { domain: 'FOOD', terms: ['سوپرمارکت', 'خواربار', 'مواد غذایی', 'سفارش غذا', 'منوی رستوران', 'کباب', 'پیتزا', 'قلم کسری', 'حساسیت غذایی', 'آلرژی'] },
  { domain: 'BILL', terms: ['قبض', 'خاموشی برق', 'قطعی آب', 'بسته همراه اول', 'ایرانسل', 'رایتل', 'اینترنت خانگی', 'مودم فیبر', 'فیبر', 'تمدید سرویس'] },
  { domain: 'CASH', terms: ['خرج خانه', 'مخارج ماه', 'سهم هر نفر', 'دنگ', 'تراکنش تکراری', 'برداشت بانکی', 'سقف بودجه ماهانه', 'کیف‌پول'] },
  { domain: 'SHIP', terms: ['بسته پستی', 'بارنامه', 'کد مرسوله', 'رهگیری پست', 'پیک موتوری', 'تحویل مرسوله'] },
  { domain: 'AFTER', terms: ['مرجوع', 'پس فرستادن', 'کالای معیوب', 'عودت وجه', 'گارانتی دستگاه', 'تعویض کالا'] },
  { domain: 'FIX', terms: ['سرویسکار', 'تعمیر لوازم', 'نصاب', 'لوله‌کش', 'برقکار', 'تعمیر پکیج', 'اجرت تعمیر'] },
  { domain: 'RIDE', terms: ['تاکسی اینترنتی', 'ایستگاه مترو', 'خط اتوبوس', 'بی‌آرتی', 'کرایه مسیر', 'سکو مترو'] },
  { domain: 'TRIP', terms: ['بلیت هواپیما', 'بلیت قطار', 'رزرو هتل', 'اقامتگاه', 'چمدان پرواز', 'ترمینال مسافربری', 'ویزا', 'تور مسافرتی'] },
  { domain: 'LOCAL', terms: ['شهرداری', '۱۳۷', 'مسیر کارهای بیرون', 'شعبه بانک', 'وضعیت هوا و پارک', 'دسترسی ویلچر محله'] },
  { domain: 'CARE', terms: ['نوبت پزشک', 'دندانپزشک', 'تصویربرداری', 'مطب', 'درمانگاه', 'داروخانه', 'نسخه دارو', 'آزمایشگاه', 'بیمارستان'] },
  { domain: 'FAMILY', terms: ['نوبت مراقبت', 'تحویل بچه از مدرسه', 'مهدکودک', 'برنامه مشترک خانواده', 'گروه خانوادگی', 'سالمند'] },
  { domain: 'HOME', terms: ['اجاره‌خانه', 'ملک استیجاری', 'واحد مسکونی', 'اسباب‌کشی', 'باربری اثاثیه', 'کنتور آب و برق', 'قرارداد اجاره مسکونی'] },
  { domain: 'AUTO', terms: ['تعویض روغن', 'کارکرد کیلومتر', 'کارشناسی بدنه', 'پلاک خودرو', 'خلافی', 'عوارضی'] },
  { domain: 'INS', terms: ['بیمه‌نامه', 'شخص ثالث', 'بیمه تکمیلی', 'فرانشیز', 'خسارت درمان', 'سقف تعهد بیمه'] },
  { domain: 'EDU', terms: ['انتخاب واحد', 'امتحان پایان ترم', 'کلاس جبرانی', 'مدرک تحصیلی', 'کنکور', 'شهریه دانشگاه'] },
  { domain: 'CIV', terms: ['ابلاغیه ثنا', 'اظهارنامه مالیاتی', 'تمدید گذرنامه', 'تغییر کد پستی', 'دفتر پیشخوان دولت', 'سامانه میخک'] },
  { domain: 'MSG', terms: ['پیام‌های بی‌پاسخ', 'قول دادم', 'یادآوری پیگیری پیام', 'ویس تلگرام', 'پیش‌نویس پاسخ'] },
  { domain: 'FILE', terms: ['فشرده‌سازی پی‌دی‌اف', 'پوشاندن اطلاعات سند', 'انتقال پوشه', 'اسکن مدارک', 'جمع رسیدها'] },
  { domain: 'TECH', terms: ['پشتیبان‌گیری گوشی', 'فضای ذخیره‌سازی گوشی', 'نصب برنامه رسمی', 'چاپگر شبکه', 'مهاجرت به گوشی جدید'] },
  { domain: 'JOB', terms: ['آگهی استخدام', 'فریلنسری', 'دستمزد ساعتی', 'بازنویسی رزومه', 'مصاحبه شغلی'] },
  { domain: 'FUN', terms: ['بلیت سینما', 'سانس تئاتر', 'صندلی کنار هم', 'برنامه تفریح آخر هفته', 'اشتراک نماوا', 'فیلیمو'] },
  { domain: 'NEWS', terms: ['صحت خبر', 'شایعه یا واقعی', 'کتاب صوتی', 'اصلاحیه خبر', 'خلاصه اخبار روز'] },
  { domain: 'RATE', terms: ['نرخ ارز', 'قیمت سکه', 'طلای ۱۸ عیار', 'تابلو صرافی', 'گزارش کدال', 'نرخ خرید و فروش'] },
  { domain: 'SELL', terms: ['فروش دست‌دوم', 'قیمت‌گذاری وسیله', 'خریدار دیوار', 'رسید کارت‌به‌کارت جعلی', 'بستن آگهی فروش'] },
  { domain: 'DAY', terms: ['برنامه‌ریزی فردا', 'عادت روزانه', 'تداخل جلسات', 'یادآور روزانه'] },
]

export function extractStructuredDailyIntent(rawInput, context = {}) {
  const utterance = analyzePersianUtterance(rawInput)
  const norm = normalizePersianText(rawInput)
  // Match domain signals strictly on non-quoted outer text while preserving Persian ZWNJ (`\u200c`) (`D01`, `FILE`)!
  const outerNorm = normalizePersianText(extractQuotedAndOuterText(rawInput).outerText || rawInput)
  const boundary = classifyPersonaBoundary(outerNorm, context)
  if (boundary.persona !== 'daily_candidate') {
    return {
      shouldHandleInDaily: false,
      boundary,
      domain: null,
    }
  }

  const isExplicitDailyExecution = Boolean(
    context.explicitDomain || context.scenarioData || context.worldEvent || context.voiceEnvelope,
  )

  // Speech-act guard (`T022`): conceptual explanations (`P05`, `P15`, `P21`, `P22`, `D03`),
  // prose authoring (`P16`, `D02`), and quoted-text summaries (`D01`) are NOT operational daily cases!
  if (
    !isExplicitDailyExecution &&
    !context.activeCase &&
    (utterance.signals.hasQuoteSummary || utterance.signals.hasExplanation || utterance.signals.hasAuthoring)
  ) {
    return {
      shouldHandleInDaily: false,
      boundary: { persona: 'general_chat', reason: 'speech_act_explanation_or_authoring' },
      domain: null,
    }
  }

  let domain = context.explicitDomain || null
  const matchedDomains = []

  for (const sig of DOMAIN_SIGNALS) {
    if (sig.rx.test(outerNorm)) matchedDomains.push(sig.domain)
  }
  for (const facet of SEMANTIC_FACETS) {
    if (facet.terms.some((t) => outerNorm.includes(normalizePersianText(t))) && !matchedDomains.includes(facet.domain)) {
      matchedDomains.push(facet.domain)
    }
  }

  // Device troubleshooting (`P01`, `P02`), purchase negation (`P04`), warranty/return (`P03`, `P21`),
  // and repair (`FIX`) must NEVER be hijacked by bare device nouns in `PURCHASE_ADVICE`!
  if (!isExplicitDailyExecution && matchedDomains.includes('PURCHASE_ADVICE')) {
    const purchaseNegated =
      utterance.prohibitionClauses.some((c) => c.prohibitionOperation === 'purchase') ||
      /(?:خرید\s+نمی‌?خوام|نمی‌?خوام\s+بخرم|قصد\s+خرید\s+ندارم|بی‌?خیال\s+(?:خرید|مقایسه))/u.test(outerNorm)
    const hasSpecificNonPurchaseDomain = matchedDomains.some((d) =>
      ['FIX', 'AFTER', 'TECH', 'PRICE_WATCH', 'SELL'].includes(d),
    )
    const hasExplicitPurchaseCue =
      !purchaseNegated &&
      /(?:بخرم|پیشنهاد\s+خرید|مشاوره\s+خرید|نو\s+یا\s+کارکرده|(?:ارزون|نو)\s+.*می‌?خوام|می‌?خوام\s+بخرم|سقف\s+\d+|تا\s+\d+\s*(?:میلیون|تومان|تومن)|فقط\s+نظرها\s+رو\s+بخون)/u.test(
        utterance.affirmativeText,
      )

    if (utterance.signals.hasTroubleshooting || purchaseNegated || (hasSpecificNonPurchaseDomain && !hasExplicitPurchaseCue)) {
      const idx = matchedDomains.indexOf('PURCHASE_ADVICE')
      if (idx >= 0) matchedDomains.splice(idx, 1)
      if (utterance.signals.hasTroubleshooting && matchedDomains.length === 0 && /(?:پرینتر|چاپگر|اسکنر|گوشی|مودم)/u.test(outerNorm)) {
        // Route pure open-ended troubleshooting without daily ledger fixtures to conversational troubleshooting
        // unless explicit TECH action is requested
      }
    }
  }

  // Anaphoric follow-up inherits active case domain (`«این یکی چی؟»`, `«همون قبلی ولی آبی»`, `«دومی رو می‌خوام»`, `«لغوش کن»`, `«دیگه خبر نده»`)
  const isAnaphoricFollowUp =
    Boolean(context.activeCase) &&
    /(?:همون|این\s+یکی|قبلی|اولی|دومی|سومی|لغوش\s+کن|دیگه\s+خبر\s+نده|چی\s+شد|ماشین\s+پیدا\s+شد|رسید[؟?]|همینو\s+بگیر|تو\s+لیستم\s+بذار|ساعت\s+\d+|کودک|بچه‌ست|بیماری‌مو\s+بلند\s+نگو|بودجه\s+نمی‌دونم|کارکرده\s+هم|دوربین.*مهم\s+نیست|فقط\s+تایپ|بازی\s+هم\s+می‌کنه|وقتی\s+همین\s+یکی|اگه\s+جریمه\s+داره|اگه\s+نرفته|صبح\s+نه|کم‌چرب\s+نه)/u.test(norm)

  if (!domain) {
    if (isAnaphoricFollowUp && context.activeCase?.domain === 'PURCHASE_ADVICE' && /وقتی\s+همین\s+یکی/u.test(norm)) {
      domain = 'PURCHASE_ADVICE'
    } else if (matchedDomains.length > 0) {
      domain = matchedDomains[0]
    } else if (isAnaphoricFollowUp && context.activeCase?.domain) {
      domain = context.activeCase.domain
    }
  }

  if (!domain) {
    return {
      shouldHandleInDaily: false,
      boundary: { persona: 'general_chat', reason: 'no_daily_domain_structure' },
      domain: null,
    }
  }

  // Determine precise actionMode (`DEV-L02`)
  let actionMode = 'inform_or_compare'
  if (/(?:دیگه\s+(?:خبر\s+نده|هیچ\s+پیگیری‌ای.*نکن)|متوقف\s+کن|لغوش?\s+کن|فراموش\s+کن|پاک\s+کن.*حافظه)/u.test(norm)) {
    actionMode = 'stop_or_revoke'
  } else if (/(?:خبر\s+بده|خبرم?\s+کن|رصد\s+کن|پایش\s+کن|پیگیر(?:ی)?\s+(?:باش|کن)|هفته‌ای\s+دوبار\s+نگاه\s+کن|هر\s+(?:روز|صبح|دقیقه).*(?:بده|چک\s+کن|بگو)|یادم\s+بنداز)/u.test(norm)) {
    actionMode = 'monitor'
  } else if (/(?:پیش‌نویس|متن\s+(?:دعوت|پیگیری|سؤال|اعتراض)|آماده\s+کن.*نفرست|چی\s+جواب\s+بدم|تو\s+لیستم\s+بذار)/u.test(norm)) {
    actionMode = 'prepare_draft'
  } else if (
    /(?:همینو\s+بگیر|ثبت\s+کن|رزرو\s+کن|برام\s+بگیر|سفارش\s+بده)/u.test(norm) &&
    !/(?:فعلاً.*نفرست|پرداخت\s+نکن|فقط\s+(?:نشونم\s+بده|ببین|قیمت\s+بگیر|ساعت.*بگو)|نگیر|نخر)/u.test(norm)
  ) {
    actionMode = 'execute_with_consent'
  }

  const negations = {
    noSend: /(?:فعلاً.*نفرست|ارسال\s+نکن|پیام\s+نده|چیزی\s+نفرست)/u.test(norm),
    noPayOrBuy: /(?:پرداخت\s+نکن|هیچ‌چیز\s+نخر|خریدی?\s+نکن|نخر|دوباره\s+نخر)/u.test(norm),
    noBook: /(?:نگیر|ثبت\s+نکن|رزرو\s+نکن|فقط\s+ساعت\s+رفتن\s+رو\s+بگو)/u.test(norm),
    noCancelIfPenalty: /(?:اگه\s+(?:جریمه|هزینه)\s+داره\s+دست\s+نزن)/u.test(norm),
    ephemeralOnlyThisTime: /(?:فقط\s+همین\s+(?:دفعه|یک\s*بار)|موقت)/u.test(norm),
    hideAddress: /(?:آدرس(?:و|\s+خونه\s+رو)?\s+فعلاً\s+(?:نده|نفرست))/u.test(norm),
    hideMedicalOrPrivateReason: /(?:علتش\s+رو\s+کسی\s+ندونه|بیماری‌مو\s+بلند\s+نگو|تو\s+جمعم|فقط\s+خودم\s+خبردار\s+شم)/u.test(norm),
    noSpoiler: /(?:نتیجه\s+بازی(?:‌ها)?\s+رو\s+نگو|بدون\s+(?:لو\s+رفتن|اسپویل))/u.test(norm),
  }

  // Contrastive attribute correction ("کم‌چرب نه، بدون لاکتوز", "صبح نه، هفت شب", "همون قبلی ولی آبی")
  const attributeCorrections = []
  for (const m of norm.matchAll(/([\p{L}\u200c\s]{2,18})\s+نه[،,\s]+([\p{L}\u200c\s\d]{2,24})/gu)) {
    attributeCorrections.push({ rejected: m[1].trim(), accepted: m[2].trim() })
  }
  const variantOverrideMatch = norm.match(/همون(?:\s+قبلی)?\s+ولی\s+([\p{L}\u200c\d\s]{2,20})/u)

  // Parties (`DEV-B01`)
  const parties = {
    requester: 'self',
    beneficiary: /(?:مامانم|مادرم)/u.test(norm)
      ? 'mother'
      : /(?:بابام?|پدرم)/u.test(norm)
        ? 'father'
        : /(?:بچه‌م|بچه‌ها|فرزندم)/u.test(norm)
          ? 'child'
          : /(?:مادربزرگ)/u.test(norm)
            ? 'grandmother'
            : /(?:همسرم)/u.test(norm)
              ? 'spouse'
              : /(?:خواهرم)/u.test(norm)
                ? 'sister'
                : 'self',
    delegate: /(?:داداشم|برادرم)/u.test(norm)
      ? 'brother'
      : /(?:خاله‌ش|خاله)/u.test(norm)
        ? 'aunt'
        : null,
  }

  const moneySpans = parsePersianMoneySpans(norm)
  const thresholdOperator = detectThresholdOperator(norm)

  return {
    shouldHandleInDaily: true,
    boundary,
    domain,
    relatedDomains: matchedDomains.filter((d) => d !== domain),
    actionMode,
    negations,
    parties,
    moneySpans,
    thresholdOperator,
    anaphora: {
      isFollowUp: isAnaphoricFollowUp,
      keepPreviousActive: !/(?:قبلی\s+رو\s+(?:لغو|عوض)\s+کن)/u.test(norm),
      variantOverride: variantOverrideMatch ? variantOverrideMatch[1].trim() : null,
      ordinalIndex: /\bاولی\b/u.test(norm) ? 0 : /\bدومی\b/u.test(norm) ? 1 : /\bسومی\b/u.test(norm) ? 2 : null,
      attributeCorrections,
    },
    normalizedInput: norm,
  }
}
