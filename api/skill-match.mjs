import { terms } from '../memory/language.mjs'
import { computerURL } from './computer-url.mjs'
import { browserURL } from './public-page.mjs'
import {
  diagnoseSchemaCompatibility,
  extractInlineSkillData,
  extractSchemaSummary,
} from './skill-data.mjs'
import {
  FA_SUFFIX,
  compileTabularContract,
  evaluateContractMatch,
  extractDatasetRows,
  getSchemaColumns,
  pickMostGroundedContract,
} from './skill-contract.mjs'

export function normalizeDigits(text) {
  if (typeof text !== 'string' || !text) return ''
  return text
    .replace(/[\u06f0-\u06f9]/gu, ch => String(ch.codePointAt(0) - 0x06f0))
    .replace(/[\u0660-\u0669]/gu, ch => String(ch.codePointAt(0) - 0x0660))
    .replace(/[يى]/gu, 'ی')
    .replace(/ك/gu, 'ک')
}

const META_QUESTION = /^(?:چطور|چگونه|چطوری|چرا|آیا|میشه توضیح|می‌شه توضیح|میتونی توضیح|می‌تونی توضیح|فقط توضیح|توضیح بده|آموزش بده|یاد بده|فرمولش)(?![\p{L}])|^(?:how\s+to|how\s+do\s+i|how\s+can\s+i|why|explain)\b|(?<![\p{L}])(?:چطور|چگونه|چطوری|نساز|اجرا نکن|ویرایش مهارت)(?![\p{L}])|فقط\s+(?:روش\s+(?:ساخت(?:ش)?|محاسبه(?:‌ش|‌اش)?|کار(?:ش)?)|فرمول(?:ش)?|توضیح(?:\s+بده)?)(?:\s+رو)?\s+(?:بگو|توضیح\s+بده|بده)|\b(?:how\s+(?:to|do\s+i|can\s+i)|explain\s+how\s+to\s+build)\b/iu
const isMetaQuestion = text => typeof text === 'string' && META_QUESTION.test(normalizeDigits(text).trim())
const EXPLICIT_SKILL_REPLAY = /(?:با (?:همون |همین )?مهارت|مهارت ذخیره|دوباره اجرا|همون روش|\breplay\b)/iu
const GENERIC_RUN = /(?:با (?:همون |همین )?مهارت|مهارت ذخیره|دوباره اجرا|همون روش|حساب کن|محاسبه کن|بررسی کن|تطبیق بده|استخراج کن|خلاصه کن|گزارش بگیر|بگیر|اجرا کن|\brun\b|\bcompute\b|\bcheck\b)/iu
const SEND_MAIL_INTENT = /(?:ایمیل بزن|ایمیل بفرست|ارسال کن|جواب بده|پاسخ بده|\bsend\b|\breply\b)/iu

const CONTRACT_BOILERPLATE = /(?:\n|\s+)(?:تابع\s+[A-Za-z_]\w*\s*\([^)]*\)\s*را\s+برای\s+همه[ٔی]?\s+ورودی‌ها\s+پیاده\s+کن\.?|فقط\s+از\s+آرگومان\s+تابع\s+استفاده\s+کن\.?|ورودی\s+را\s+تغییر\s+نده\.?)[\s.]*/giu

function stripContractBoilerplate(text) {
  if (typeof text !== 'string' || !text) return ''
  return text.replace(CONTRACT_BOILERPLATE, ' ').trim()
}

export function extractGoalHeadline(text) {
  const stripped = stripContractBoilerplate(text)
  if (!stripped) return ''
  // Separate user-facing headline goal from multi-sentence implementation contracts ("ورودی input شیء ...", "۱) ...")
  const cut = stripped.split(/(?:\.\s+|\n+)(?:ورودی\s+(?:[A-Za-z_]\w*\s+)?شیء|۱\)|1\)|\binput\s+is\b|خروجی\s+(?:فهرستی|شیء|آرایه))/iu)[0] || stripped
  return cut
    .replace(/^تابع\s+[A-Za-z_]\w*\s*\([^)]*\)\s*را(?:\s+در\s+[\w.-]+)?\s+(?:کامل|پیاده(?:\s*سازی)?)\s+کن\s+تا\s+/iu, '')
    .trim()
}

// Distinct computational/analytical operations so a `sum` skill is never
// mistakenly activated for `average`, `max`, `min`, `count`, filtered subsets, or groupings.
const OPERATION_PATTERNS = [
  ['sum', /\b(?:sum|total|subtotal)\b|(?<![\p{L}])(?:جمع|مجموع|سرجمع)(?![\p{L}])|کل مبلغ|مبلغ کل/iu],
  ['average', /\b(?:avg|average|mean|median)\b|(?<![\p{L}])(?:میانگین|متوسط|معدل|میانه)(?![\p{L}])/iu],
  ['max', /\b(?:max|maximum|highest|largest|biggest|peak)\b|(?<![\p{L}])(?:بیشترین|بیشینه|بالاترین|گران‌ترین|بزرگ‌ترین|بزرگترین)(?![\p{L}])|(?<![\p{L}])حداکثر(?!\s*-?\d)(?![\p{L}])/iu],
  ['min', /\b(?:min|minimum|lowest|smallest|cheapest)\b|(?<![\p{L}])(?:کمترین|کمینه|پایین‌ترین|ارزان‌ترین|کوچک‌ترین|کوچکترین)(?![\p{L}])|(?<![\p{L}])حداقل(?!\s*-?\d)(?![\p{L}])/iu],
  ['count', /\b(?:count|how many|number of)\b|(?<![\p{L}])(?:تعداد|شمارش)(?![\p{L}])|چند\s*(?:تا|نفر|مورد|پیک|ردیف|فاکتور|سفارش)/iu],
  ['stats', /\b(?:std|stddev|variance|percentile|quartile)\b|انحراف\s*معیار|واریانس|صدک|چارک/iu],
  ['filter', /\b(?:filter|where|above|below|over|under|greater\s+than|less\s+than|more\s+than|fewer\s+than|at\s+least|at\s+most|between|only|except|excluding|without)\b|[<>!]=\s*-?\d|[<>]\s*-?\d|(?<![\p{L}])(?:فیلتر|فقط|صرفا|صرفاً)(?![\p{L}])|(?:بالای|زیر|بیش(?:تر)?\s*از|کم(?:تر)?\s*از|بزرگ[\s\u200c]*تر(?:\s*یا\s*مساوی)?\s*از|کوچک[\s\u200c]*تر(?:\s*یا\s*مساوی)?\s*از|پایین[\s\u200c]*تر\s*از|فراتر\s*از|حداقل|لااقل|دست[\s\u200c]*کم|حداکثر|نهایتاً|نهایتا|تا\s+سقف|سقف|بین|برابر(?:\s*با)?|مساوی(?:\s*با)?)\s*-?\d|به[\s\u200c]*جز|بجز|غیر\s*از|بدون\s+[\p{L}]/iu],
  ['groupby', /\b(?:group\s*by|breakdown\s+by)\b|به[\s\u200c]*تفکیک|بر\s*اساس|گروه[\s\u200c]*بندی/iu],
  ['topk', /\b(?:top|bottom)\s*\d+|\d+\s*(?:تای|مورد)\s*(?:اول|آخر|برتر)/iu],
  ['diff', /(?:^|[^A-Za-z])(?:diff|difference|variance|discrepancy|reconcil\w*|mismatch|balance|remaining|settlement|net)(?=$|[^A-Za-z])|(?<![\p{L}])(?:مغایرت|اختلاف|تفاوت|کسری|مانده|باقیمانده|باقی‌مانده|کسر|تسویه|خالص)(?![\p{L}])|بعد\s+از\s+(?:کسر\s+)?مرجوعی/iu],
  ['percent', /\b(?:percent|percentage|ratio|share|growth|tax|tariff|duty|discount)\b|(?<![\p{L}])(?:درصد|نسبت|سهم|رشد|عوارض|مالیات|تخفیف)(?![\p{L}])/iu],
]

const UNIVERSAL_SCOPE = /(?<![\p{L}])(?:همه[ٔی]?|تمامی|تمام|کلیه[ٔی]?)(?![\p{L}])|\b(?:all|every|entire|unfiltered)\b/iu
const HEADLINE_SYMMETRIC_MODIFIERS = ['filter', 'groupby', 'topk', 'average', 'max', 'min', 'count', 'stats']

function cleanIntentProse(text) {
  if (typeof text !== 'string' || !text) return ''
  return normalizeDigits(stripContractBoilerplate(text))
    .replace(/https:\/\/[^\s<>)"'«»]+/giu, ' ')
    .replace(/\b(?:Math\.)?(?:min|max|floor|ceil|round|abs)\s*\([^)]*\)/gi, ' ')
    .replace(/\b[A-Za-z_]\w*\s*\([^)]*\)/g, ' ')
}

function extractProseNumbers(text) {
  return new Set(cleanIntentProse(text).match(/-?\d+(?:\.\d+)?/g) || [])
}

// Extract structured directional comparison predicates: gt, gte, lt, lte, eq, neq, between.
export function extractComparisonPredicates(text) {
  const preds = new Set()
  let prose = cleanIntentProse(text)
  if (!prose) return preds

  prose = prose.replace(
    /(?:(?<![\p{L}])بین\s+(-?\d+(?:\.\d+)?)\s*(?:تا|و|الی)\s*(-?\d+(?:\.\d+)?)|\bbetween\s+(-?\d+(?:\.\d+)?)\s+and\s+(-?\d+(?:\.\d+)?))/giu,
    (_, a1, b1, a2, b2) => {
      preds.add(`between:${a1 ?? a2}..${b1 ?? b2}`)
      return ' '
    },
  )

  const rules = [
    ['gte', /(?:(?<![\p{L}])(?:حداقل|لااقل|دست[\s\u200c]*کم)(?![\p{L}])|بزرگ[\s\u200c]*تر\s*یا\s*مساوی(?:\s*از|\s*با)?|\bat\s+least\b|\bminimum(?:\s+of)?\b)\s*(-?\d+(?:\.\d+)?)|>=\s*(-?\d+(?:\.\d+)?)/giu],
    ['lte', /(?:(?<![\p{L}])(?:حداکثر|نهایتاً|نهایتا|سقف)(?![\p{L}])|تا\s+سقف|کوچک[\s\u200c]*تر\s*یا\s*مساوی(?:\s*از|\s*با)?|\bat\s+most\b|\bup\s+to\b|\bmaximum(?:\s+of)?\b)\s*(-?\d+(?:\.\d+)?)|<=\s*(-?\d+(?:\.\d+)?)/giu],
    ['gt', /(?:(?<![\p{L}])(?:بالای|فراتر\s*از)(?![\p{L}])|بیش(?:تر)?\s*از|بزرگ[\s\u200c]*تر\s*از|\b(?:above|over|greater\s+than|more\s+than|exceeding)\b)\s*(-?\d+(?:\.\d+)?)|(?<![<>!=])>\s*(-?\d+(?:\.\d+)?)/giu],
    ['lt', /(?:(?<![\p{L}])زیر(?![\p{L}])|کم(?:تر)?\s*از|کوچک[\s\u200c]*تر\s*از|پایین[\s\u200c]*تر\s*از|\b(?:below|under|less\s+than|fewer\s+than|smaller\s+than)\b)\s*(-?\d+(?:\.\d+)?)|(?<![<>!=])<\s*(-?\d+(?:\.\d+)?)/giu],
    ['neq', /(?:(?:غیر\s*از|به[\s\u200c]*جز|بجز|مخالف(?:\s*با)?)\s*(-?\d+(?:\.\d+)?)|!=\s*(-?\d+(?:\.\d+)?)|\b(?:not\s+equal\s+to|excluding)\s+(-?\d+(?:\.\d+)?))/giu],
    ['eq', /(?:(?:برابر(?:\s*با)?|مساوی(?:\s*با)?|دقیقاً|دقیقا)\s*(-?\d+(?:\.\d+)?)|(?<![<>!=])==?\s*(-?\d+(?:\.\d+)?)|\b(?:equal\s+to|equals|exactly)\s+(-?\d+(?:\.\d+)?))/giu],
  ]

  for (const [dir, rx] of rules) {
    prose = prose.replace(rx, (...args) => {
      const val = args.slice(1, -2).find(v => v !== undefined)
      if (val !== undefined) preds.add(`${dir}:${val}`)
      return ' '
    })
  }
  return preds
}

export function extractGoalOperations(text) {
  const ops = new Set()
  const prose = cleanIntentProse(text)
  if (!prose) return ops
  for (const [name, rx] of OPERATION_PATTERNS) {
    if (rx.test(prose)) ops.add(name)
  }
  if (extractComparisonPredicates(text).size > 0) ops.add('filter')
  return ops
}

export function isGoalOperationCompatible(queryText, skillText, { checkNumbers = true } = {}) {
  if (EXPLICIT_SKILL_REPLAY.test(queryText)) return true
  const skillHeadline = extractGoalHeadline(skillText)
  const queryOps = extractGoalOperations(queryText)
  const skillFullOps = extractGoalOperations(skillText)
  const skillHeadlineOps = extractGoalOperations(skillHeadline)

  if (queryOps.size > 0) {
    if (!skillFullOps.size) return false
    for (const op of queryOps) {
      if (!skillFullOps.has(op)) return false
    }
  }

  // Symmetric check: if the saved skill's headline applies a filter, group-by, top-k, or statistical
  // aggregation that the user's new request omits (e.g. "جمع همه فروش‌ها" or "جمع فروش" vs "جمع فروش بالای ۵۰۰"), reject!
  const queryUniversal = UNIVERSAL_SCOPE.test(cleanIntentProse(queryText))
  if (queryUniversal && skillHeadlineOps.has('filter') && !queryOps.has('filter')) return false
  if (queryOps.size > 0 || queryUniversal) {
    for (const mod of HEADLINE_SYMMETRIC_MODIFIERS) {
      if (skillHeadlineOps.has(mod) && !queryOps.has(mod)) return false
    }
  }

  if (checkNumbers) {
    // 1. Directional comparison predicates (e.g. gt:500 vs lt:500 vs gt:1000 vs unfiltered) must match symmetrically
    const qPreds = extractComparisonPredicates(queryText)
    const sHeadlinePreds = extractComparisonPredicates(skillHeadline)
    if (qPreds.size > 0 || sHeadlinePreds.size > 0) {
      if (qPreds.size !== sHeadlinePreds.size) return false
      for (const p of qPreds) {
        if (!sHeadlinePreds.has(p)) return false
      }
    }

    // 2. Remaining numeric thresholds/parameters must match symmetrically against headline and exist in skill
    const queryNums = extractProseNumbers(queryText)
    const skillFullNums = extractProseNumbers(skillText)
    const skillHeadlineNums = extractProseNumbers(skillHeadline)
    for (const n of queryNums) {
      if (!skillFullNums.has(n)) return false
    }
    for (const n of skillHeadlineNums) {
      if (!queryNums.has(n)) return false
    }
  }
  return true
}

const COLUMN_CONCEPTS = [
  ['sales', new RegExp(String.raw`\b(?:sales?|revenue|turnover)\b|(?<![\p{L}])(?:فروش|درآمد)${FA_SUFFIX}`, 'iu')],
  ['cost', new RegExp(String.raw`\b(?:costs?|expenses?|spending|outlay)\b|(?<![\p{L}])(?:هزینه|مخارج|خرج|بهای\s*تمام(?:\s*شده)?)${FA_SUFFIX}`, 'iu')],
  ['profit', new RegExp(String.raw`\b(?:profits?|margin|net_profit)\b|(?<![\p{L}])(?:سود|منفعت)${FA_SUFFIX}`, 'iu')],
  ['price', new RegExp(String.raw`\b(?:prices?|unit_price|rate)\b|(?<![\p{L}])(?:قیمت|نرخ|فی)${FA_SUFFIX}`, 'iu')],
  ['amount', new RegExp(String.raw`\b(?:amounts?|payment|paid)\b|(?<![\p{L}])(?:مبلغ|مبالغ|پرداختی|واریزی)${FA_SUFFIX}`, 'iu')],
  ['discount', new RegExp(String.raw`\b(?:discounts?|rebate|off)\b|(?<![\p{L}])(?:تخفیف)${FA_SUFFIX}`, 'iu')],
  ['tax', new RegExp(String.raw`\b(?:tax(?:es)?|vat|tariff|duty)\b|(?<![\p{L}])(?:مالیات|عوارض|تعرفه)${FA_SUFFIX}`, 'iu')],
  ['quantity', new RegExp(String.raw`\b(?:qty|quantit(?:y|ies)|units?)\b|(?<![\p{L}])(?:تعداد\s*واحد|تعداد\s*کالا|مقدار\s*کالا)${FA_SUFFIX}`, 'iu')],
]

function extractMetricConcepts(text) {
  const concepts = new Set()
  const prose = cleanIntentProse(text)
  if (!prose) return concepts
  for (const [name, rx] of COLUMN_CONCEPTS) {
    if (rx.test(prose)) concepts.add(name)
  }
  return concepts
}

function extractReferencedSchemaColumns(text, schema) {
  const cols = getSchemaColumns(schema).map(c => c.name).filter(Boolean)
  const referenced = new Set()
  if (!cols.length || typeof text !== 'string') return referenced
  const norm = cleanIntentProse(text).toLowerCase()
  for (const col of cols) {
    const colLower = col.toLowerCase()
    if (norm.includes(colLower)) referenced.add(colLower)
    for (const [, rx] of COLUMN_CONCEPTS) {
      if (rx.test(colLower) && rx.test(norm)) referenced.add(colLower)
    }
  }
  return referenced
}

function sameStringSet(a, b) {
  if (a.size !== b.size) return false
  for (const item of a) if (!b.has(item)) return false
  return true
}

function hasColumnTargetConflict(queryText, skillText, schema) {
  if (EXPLICIT_SKILL_REPLAY.test(queryText)) return false
  const skillHeadline = extractGoalHeadline(skillText)

  // 1. Schema-grounded target column set equivalence:
  //    Asking for {sales, cost} ("جمع فروش و هزینه") or {cost} ("جمع هزینه") MUST NOT match a {sales}-only skill ("جمع فروش"), and vice versa!
  const qCols = extractReferencedSchemaColumns(queryText, schema)
  const sHeadlineCols = extractReferencedSchemaColumns(skillHeadline, schema)
  const sFullCols = extractReferencedSchemaColumns(skillText, schema)
  if (qCols.size > 0) {
    if (sHeadlineCols.size > 0 && sFullCols.size === sHeadlineCols.size) {
      if (!sameStringSet(qCols, sHeadlineCols)) return true
    } else if (sFullCols.size > 0) {
      for (const c of qCols) {
        if (!sFullCols.has(c)) return true
      }
      if (sHeadlineCols.size > 0 && !sameStringSet(qCols, sHeadlineCols)) return true
    }
  } else if (sHeadlineCols.size > 1) {
    return true
  }

  // 2. Concept-level metric target check (catches e.g. "جمع فروش و سود" even when `profit` is absent from CSV columns!)
  const qConcepts = extractMetricConcepts(queryText)
  const sHeadlineConcepts = extractMetricConcepts(skillHeadline)
  const sFullConcepts = extractMetricConcepts(skillText)
  if (qConcepts.size > 0 && sHeadlineConcepts.size > 0 && sFullConcepts.size === sHeadlineConcepts.size) {
    if (!sameStringSet(qConcepts, sHeadlineConcepts)) return true
  }
  return false
}

const BOILERPLATE_TERMS = new Set([
  'report', 'input', 'solve', 'data', 'json', 'csv', 'result', 'output',
  'sum', 'total', 'subtotal', 'avg', 'average', 'mean', 'median', 'max', 'maximum', 'min', 'minimum', 'count', 'compute', 'calculate',
  'فایل', 'داده', 'ورودی', 'خروجی', 'تابع', 'جدول', 'لیست', 'فهرست',
  'امروز', 'جدید', 'تازه', 'دوباره', 'همین', 'همون', 'مهارت', 'اجرا', 'حساب', 'محاسبه', 'بررسی', 'گزارش',
  'جمع', 'مجموع', 'سرجمع', 'میانگین', 'متوسط', 'معدل', 'میانه', 'بیشترین', 'بیشینه', 'حداکثر', 'بالاترین',
  'کمترین', 'کمینه', 'حداقل', 'پایین', 'تعداد', 'شمارش', 'مقدار', 'چقدر', 'چند', 'برام', 'برایم', 'لطفا', 'بده', 'بگو', 'بگیر',
])

export function domainTerms(text) {
  if (typeof text !== 'string') return new Set()
  const cleaned = cleanIntentProse(text)
  const out = new Set()
  for (const t of terms(cleaned)) {
    if (!BOILERPLATE_TERMS.has(t) && t.length >= 2 && !/^\d+$/.test(t)) out.add(t)
  }
  return out
}

function similarity(querySet, skillSet) {
  if (!skillSet.size || !querySet.size) return 0
  let shared = 0
  for (const t of querySet) if (skillSet.has(t)) shared++
  if (!shared) return 0
  const queryCoverage = shared / querySet.size
  const skillCoverage = shared / Math.min(skillSet.size, 12)
  return 0.65 * queryCoverage + 0.35 * Math.min(1, skillCoverage)
}

export const extractChatDataPayload = extractInlineSkillData

function extractUrls(input) {
  const matches = input.match(/https:\/\/[^\s<>)"'«»]+/giu) || []
  const valid = []
  for (const raw of matches) {
    const clean = raw.replace(/[.,،؛;:!?؟]+$/u, '')
    try {
      const normalized = browserURL(computerURL(clean))
      if (!valid.includes(normalized)) valid.push(normalized)
    } catch {}
  }
  return valid.slice(0, 4)
}

function extractSemanticPrePostConditions(rawText) {
  const prose = cleanIntentProse(rawText)
  const units = new Set()
  if (/(?<![\p{L}])(?:تومان|تومن)(?![\p{L}])|\btomans?\b/iu.test(prose)) units.add('toman')
  if (/(?<![\p{L}])ریال(?![\p{L}])|\brials?\b|\birr\b/iu.test(prose)) units.add('rial')
  if (/(?<![\p{L}])دلار(?![\p{L}])|\busd\b|\$/iu.test(prose)) units.add('usd')
  if (/(?<![\p{L}])یورو(?![\p{L}])|\beur\b|€/iu.test(prose)) units.add('eur')
  if (/(?<![\p{L}])(?:کیلو|کیلوگرم)(?![\p{L}])|\bkg\b/iu.test(prose)) units.add('kg')
  if (/(?<![\p{L}])گرم(?![\p{L}])|\bgrams?\b/iu.test(prose)) units.add('gram')

  const dates = new Set(prose.match(/\b1[34]\d{2}[/-]\d{1,2}[/-]\d{1,2}\b|\b20\d{2}-\d{2}-\d{2}\b/g) || [])
  if (/(?<![\p{L}])دیروز(?![\p{L}])/u.test(prose)) dates.add('rel:yesterday')
  if (/(?<![\p{L}])هفته\s+قبل(?![\p{L}])/u.test(prose)) dates.add('rel:last_week')
  if (/(?<![\p{L}])ماه\s+قبل(?![\p{L}])/u.test(prose)) dates.add('rel:last_month')

  const recipients = new Set()
  for (const em of prose.match(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/gi) || []) {
    recipients.add(em.toLowerCase())
  }
  for (const m of prose.matchAll(/(?:برای|خطاب\s+به|گیرنده[:\s]+)\s*([\p{L}\u200c]+(?:\s+[\p{L}\u200c]+){0,2})(?=\s+(?:در|به|با|از|توی|رو|را|حساب|محاسبه)|[،.؟!\n]|$)/gu)) {
    const rec = m[1].replace(/\u200c/g, '').trim()
    if (rec && !/^(?:همه|این|همین|همون|امروز|دیروز|ماه|سال|فایل)$/u.test(rec)) {
      recipients.add(rec)
    }
  }

  // Net-after-returns (`D34`) vs Gross-before-returns polarity
  const basisPolarity =
    /(?:قبل\s+از\s+(?:کسر\s+)?مرجوعی|بدون\s+کسر\s+مرجوعی|فروش\s+ناخالص|\bgross\s+sales\b)/iu.test(prose)
      ? 'gross_before_returns'
      : /(?:بعد\s+از\s+(?:کسر\s+)?مرجوعی|فروش\s+خالص|\bnet\s+sales\b)/iu.test(prose)
        ? 'net_after_returns'
        : null

  const multiEntityCombined = /(?:[\p{L}]+\s+و\s+[\p{L}]+\s+با\s+هم|هر\s*دو\s+شعبه)/u.test(prose)

  return { units, dates, recipients, basisPolarity, multiEntityCombined }
}

export function hasPrePostConditionConflict(queryText, skillText) {
  const q = extractSemanticPrePostConditions(queryText)
  const s = extractSemanticPrePostConditions(extractGoalHeadline(skillText))

  if (q.units.size > 0 && s.units.size > 0 && !sameStringSet(q.units, s.units)) return true
  if ((q.dates.size > 0 || s.dates.size > 0) && !sameStringSet(q.dates, s.dates)) return true
  if ((q.recipients.size > 0 || s.recipients.size > 0) && !sameStringSet(q.recipients, s.recipients)) return true
  if (q.basisPolarity && s.basisPolarity && q.basisPolarity !== s.basisPolarity) return true
  if (q.basisPolarity === 'gross_before_returns' && !s.basisPolarity && /مرجوعی|returns/iu.test(skillText)) return true
  if (q.multiEntityCombined !== s.multiEntityCombined) return true
  return false
}

export function matchChatSkill({ input, skills, hasBrowser = false, hasGmail = false }) {
  if (typeof input !== 'string' || !Array.isArray(skills) || !skills.length) return null
  const trimmed = input.trim()
  if (!trimmed || isMetaQuestion(trimmed)) return null
  skills = skills.filter(s => s && !s.quarantined && !s.disabled)
  if (!skills.length) return null

  // Branch A: Structured CSV / JSON data pasted directly in ordinary chat
  let payload = null
  try {
    payload = extractChatDataPayload(trimmed)
  } catch (err) {
    // Surface CSV/JSON structural or secret errors rather than silently dropping rows
    if (err instanceof SyntaxError && /```(?:csv|json)/iu.test(trimmed)) {
      return { kind: 'data_error', message: err.message }
    }
    payload = null
  }

  if (payload) {
    if (isMetaQuestion(payload.intentText)) return null
    const inputSchema = extractSchemaSummary(payload.data)
    const queryTerms = domainTerms(payload.intentText)
    const codeSkills = skills.filter(s => (s.sourceKind || 'code') === 'code' && s.schema)
    if (!codeSkills.length) return null

    const payloadRows = extractDatasetRows(payload.data)
    const exactMatches = []
    const driftedMatches = []
    for (const skill of codeSkills) {
      let skillIntentText = skill.input
      try {
        skillIntentText = extractChatDataPayload(skill.input)?.intentText || skill.input
      } catch {}
      const diag = diagnoseSchemaCompatibility(skill.schema, inputSchema)
      const contractSchema = diag.status === 'exact' ? inputSchema : skill.schema
      const queryContract = compileTabularContract({
        text: payload.intentText,
        schema: contractSchema,
        rows: payloadRows,
      })
      const liveSkillContract = compileTabularContract({
        text: skillIntentText,
        schema: skill.schema,
        rows: payloadRows,
        code: skill.code || '',
      })
      const skillContract = pickMostGroundedContract(skill.contract, liveSkillContract)
      const pureExplicitReplay =
        EXPLICIT_SKILL_REPLAY.test(payload.intentText) &&
        !queryContract.ambiguous &&
        queryContract.kind === 'domain_workflow' &&
        queryContract.residualEntities.length === 0 &&
        queryContract.unit === null

      let boundParams
      if (hasPrePostConditionConflict(payload.intentText, skillIntentText)) continue
      if (!pureExplicitReplay) {
        if (!isGoalOperationCompatible(payload.intentText, skillIntentText)) continue
        const verdict = evaluateContractMatch({ queryContract, skillContract })
        if (!verdict.match) continue
        boundParams = verdict.params
        if (hasColumnTargetConflict(payload.intentText, skillIntentText, inputSchema)) continue
        if (hasColumnTargetConflict(payload.intentText, skillIntentText, skill.schema)) continue
      }

      const lexicalScore = similarity(queryTerms, domainTerms(skillIntentText))
      const score = !pureExplicitReplay && skillContract.kind === 'tabular_ast'
        ? Math.max(lexicalScore, 0.85)
        : lexicalScore
      if (diag.status === 'exact') {
        exactMatches.push({
          skill,
          score,
          lexicalScore,
          boundParams,
          astMatched: skillContract.kind === 'tabular_ast',
          ast: skillContract.ast,
        })
      } else if ((diag.status === 'superset' ? score >= 0.25 : score >= 0.45) || (codeSkills.length === 1 && EXPLICIT_SKILL_REPLAY.test(payload.intentText))) {
        driftedMatches.push({ skill, score, diagnosis: diag })
      }
    }

    exactMatches.sort((a, b) => b.score - a.score || (b.lexicalScore ?? 0) - (a.lexicalScore ?? 0))
    if (exactMatches.length === 1) {
      const only = exactMatches[0]
      const queryOps = extractGoalOperations(payload.intentText)
      const skillOps = extractGoalOperations(only.skill.input)
      const operationAligned = only.astMatched || queryOps.size > 0 || skillOps.size === 0
      const genericAllowed = queryTerms.size === 0 && GENERIC_RUN.test(payload.intentText)
      if (
        EXPLICIT_SKILL_REPLAY.test(payload.intentText) ||
        (operationAligned && (only.score >= 0.25 || genericAllowed)) ||
        (!operationAligned && only.score >= 0.35)
      ) {
        return {
          kind: 'replay',
          skill: only.skill,
          workflow: {
            kind: 'code',
            strategy: 'selective',
            skill: only.skill.id,
            ...(only.boundParams ? { skillParams: only.boundParams } : {}),
            files: { [payload.fileName]: payload.raw },
          },
        }
      }
    } else if (exactMatches.length > 1) {
      const [first, second] = exactMatches
      const identicalAst = first.astMatched && second.astMatched && first.ast === second.ast
      if (identicalAst || (first.score >= 0.35 && first.score - second.score >= 0.15)) {
        return {
          kind: 'replay',
          skill: first.skill,
          workflow: {
            kind: 'code',
            strategy: 'selective',
            skill: first.skill.id,
            ...(first.boundParams ? { skillParams: first.boundParams } : {}),
            files: { [payload.fileName]: payload.raw },
          },
        }
      }
    }

    // Never silently drop extra columns on superset drift in ordinary chat!
    // Warn the user explicitly with exact field differences so they can choose ignore_extra or v2 upgrade.
    driftedMatches.sort((a, b) => {
      if (Math.abs(b.score - a.score) >= 0.15) return b.score - a.score
      return Number(b.diagnosis.status === 'superset') - Number(a.diagnosis.status === 'superset') || b.score - a.score
    })
    if (driftedMatches.length > 0) {
      const best = driftedMatches[0]
      return {
        kind: 'schema_drift',
        skill: best.skill,
        diagnosis: best.diagnosis,
      }
    }
    return null
  }

  // Branch B: Live Browser or Gmail zero-dollar skill matching in ordinary chat
  const urls = extractUrls(trimmed)
  const queryTerms = domainTerms(trimmed)

  if (hasBrowser) {
    const browserSkills = skills.filter(s => s.sourceKind === 'browser' && Array.isArray(s.urls) && s.urls.length)
    if (urls.length > 0 && browserSkills.length > 0) {
      const inputOrigins = new Set(urls.map(u => new URL(u).origin))
      const sameOrigin = browserSkills
        .filter(s => {
          if (!isGoalOperationCompatible(trimmed, s.input)) return false
          try {
            const trainedOrigins = new Set(s.urls.map(u => new URL(u).origin))
            return [...inputOrigins].every(o => trainedOrigins.has(o))
          } catch {
            return false
          }
        })
        .map(skill => ({ skill, score: similarity(queryTerms, domainTerms(skill.input)) }))
        .sort((a, b) => b.score - a.score)

      if (sameOrigin.length === 1 && (sameOrigin[0].score >= 0.25 || EXPLICIT_SKILL_REPLAY.test(trimmed))) {
        return {
          kind: 'replay',
          skill: sameOrigin[0].skill,
          workflow: { kind: 'browser', strategy: 'selective', skill: sameOrigin[0].skill.id, urls },
        }
      }
      if (sameOrigin.length > 1 && sameOrigin[0].score >= 0.35 && sameOrigin[0].score - sameOrigin[1].score >= 0.15) {
        return {
          kind: 'replay',
          skill: sameOrigin[0].skill,
          workflow: { kind: 'browser', strategy: 'selective', skill: sameOrigin[0].skill.id, urls },
        }
      }
    } else if (!urls.length && browserSkills.length > 0) {
      const scored = browserSkills
        .filter(skill => isGoalOperationCompatible(trimmed, skill.input))
        .map(skill => ({ skill, score: similarity(queryTerms, domainTerms(skill.input)) }))
        .sort((a, b) => b.score - a.score)
      if (scored.length > 0) {
        const margin = scored.length > 1 ? scored[0].score - scored[1].score : 1
        if (scored[0].score >= 0.55 && margin >= 0.2) {
          return {
            kind: 'replay',
            skill: scored[0].skill,
            workflow: { kind: 'browser', strategy: 'selective', skill: scored[0].skill.id, urls: scored[0].skill.urls },
          }
        }
      }
    }
  }

  if (hasGmail && !urls.length && !SEND_MAIL_INTENT.test(trimmed)) {
    const mailSkills = skills.filter(
      s =>
        s.sourceKind === 'mail' &&
        typeof s.query === 'string' &&
        s.query.trim() &&
        isGoalOperationCompatible(trimmed, `${s.input} ${s.query}`, { checkNumbers: false }) &&
        isMailSkillCompatible(trimmed, s),
    )
    if (mailSkills.length > 0) {
      const scored = mailSkills
        .map(skill => ({ skill, score: similarity(queryTerms, domainTerms(skill.input)) }))
        .sort((a, b) => b.score - a.score)
      const margin = scored.length > 1 ? scored[0].score - scored[1].score : 1
      if (scored[0].score >= 0.55 && margin >= 0.2) {
        return {
          kind: 'replay',
          skill: scored[0].skill,
          workflow: { kind: 'mail', strategy: 'selective', skill: scored[0].skill.id, query: scored[0].skill.query },
        }
      }
    }
  }

  return null
}

const MAIL_GENERIC_TERMS = new Set([
  'ایمیل', 'ایمیلها', 'ایمیلهای', 'جیمیل', 'صندوق', 'ورودی', 'پیام', 'پیامها', 'نامه',
  'خلاصه', 'چک', 'خواندن', 'بخوان', 'بخون', 'استخراج', 'اخیر', 'گذشته', 'امروز', 'دیروز',
  'هفته', 'ماه', 'سال', 'روز', 'ساعت', 'ارسالی', 'دریافتی', 'طرف', 'سوی', 'فرستنده',
  'email', 'emails', 'gmail', 'inbox', 'mail', 'mails', 'message', 'messages', 'summary', 'summarize', 'recent', 'latest', 'last', 'from',
])

function canonicalizeMailSpan(rawNum, rawUnit) {
  const n = Number(rawNum)
  if (!Number.isFinite(n) || n <= 0) return `${rawNum}${rawUnit}`
  const u = String(rawUnit || '').toLowerCase()
  if (u === 'h' || /ساعت|hour/.test(u)) return n === 24 ? '1d' : `${n}h`
  if (u === 'w' || /هفته|week/.test(u)) return `${n * 7}d`
  if (u === 'm' || /ماه|month/.test(u)) return `${n * 30}d`
  if (u === 'y' || /سال|year/.test(u)) return `${n * 365}d`
  return `${n}d`
}

// Structured Gmail temporal & status specifiers preserving polarity (newer vs older, after vs before, unread vs read).
export function extractMailTimeframes(text) {
  let norm = normalizeDigits(text).toLowerCase()
  const tags = new Set()

  // 1. Explicit Gmail temporal operators (preserving newer_than vs older_than vs after vs before!)
  norm = norm.replace(/\b(newer_than|older_than):(\d+)([dhwmy])\b/giu, (_, op, num, unit) => {
    const dir = op.toLowerCase().startsWith('older') ? 'older' : 'newer'
    tags.add(`${dir}:${canonicalizeMailSpan(num, unit)}`)
    return ' '
  })
  norm = norm.replace(/\b(after|before):([^\s،,;]+)/giu, (_, op, date) => {
    tags.add(`${op.toLowerCase()}:${date}`)
    return ' '
  })

  // 2. Natural-language OLDER polarity ("قدیمی‌تر از ۷ روز", "بیش از یک هفته پیش", "قبل از ۳۰ روز", "older than 7 days")
  norm = norm.replace(
    /(?:قدیمی[\s\u200c]*تر\s*از|بیش(?:تر)?\s*از|قبل\s*از|پیش\s*از|\bolder\s+than\b|\bmore\s+than\b)\s*(?:(\d+|یک)\s*)?(ساعت|روز|هفته|ماه|سال|hours?|days?|weeks?|months?|years?)(?:\s*(?:پیش|قبل|گذشته|اخیر|\bold\b|\bago\b))?(?![\p{L}])/giu,
    (_, rawN, unit) => {
      const n = !rawN || rawN === 'یک' ? '1' : rawN
      tags.add(`older:${canonicalizeMailSpan(n, unit)}`)
      return ' '
    },
  )

  // 3. Natural-language NEWER / RECENT windows
  if (/(?<![\p{L}])امروز(?![\p{L}])|\btoday\b|(?:^|[^\d])24\s*(?:ساعت|hours?)(?![\p{L}])/iu.test(norm)) tags.add('newer:1d')
  if (/(?<![\p{L}])دیروز(?![\p{L}])|\byesterday\b/iu.test(norm)) tags.add('newer:2d')
  norm = norm.replace(/(\d+|یک)\s*(ساعت|روز|هفته|ماه|سال|hours?|days?|weeks?|months?|years?)(?![\p{L}])/giu, (_, rawN, unit) => {
    const n = rawN === 'یک' ? '1' : rawN
    tags.add(`newer:${canonicalizeMailSpan(n, unit)}`)
    return ' '
  })
  if (/(?<![\p{L}])هفته(?![\p{L}])|\bweek\b/iu.test(norm)) tags.add('newer:7d')
  if (/(?<![\p{L}])ماه(?![\p{L}])|\bmonth\b/iu.test(norm)) tags.add('newer:30d')
  if (/(?<![\p{L}])سال(?![\p{L}])|\byear\b/iu.test(norm)) tags.add('newer:365d')

  return tags
}

function extractMailQualifiers(text) {
  const norm = normalizeDigits(text).toLowerCase()
  const quals = new Set()
  if (/\bis:unread\b|خوانده[\s\u200c]*نشده/iu.test(norm)) quals.add('state:unread')
  if (/\bis:read\b|خوانده[\s\u200c]*شده/iu.test(norm)) quals.add('state:read')
  if (/\bhas:attachment\b|پیوست[\s\u200c]*دار|با\s+پیوست/iu.test(norm)) quals.add('att:yes')
  if (/-\bhas:attachment\b|بدون\s+پیوست/iu.test(norm)) quals.add('att:no')
  for (const m of norm.matchAll(/(?:^|\s)-(from|to|subject|label|category):([^\s،,;]+)/giu)) {
    quals.add(`neg:${m[1]}:${m[2]}`)
  }
  return quals
}

export function isMailSkillCompatible(queryText, skill) {
  if (EXPLICIT_SKILL_REPLAY.test(queryText)) return true
  const qNorm = normalizeDigits(queryText).toLowerCase()
  const skillText = skill.input || skill.goal || ''
  const sCombined = normalizeDigits(`${skillText} ${skill.query || ''}`).toLowerCase()

  // 1. Time-window & polarity check (newer:7d vs older:7d vs newer:1d vs unfiltered "همه ایمیل‌ها")
  const qTimes = extractMailTimeframes(qNorm)
  const sTimes = extractMailTimeframes(sCombined)
  if (qTimes.size > 0) {
    if (!sameStringSet(qTimes, sTimes)) return false
  } else if (sTimes.size > 0 && UNIVERSAL_SCOPE.test(qNorm)) {
    return false
  }

  // 1b. Read/unread, attachment, and negated Gmail operator polarity
  const qQuals = extractMailQualifiers(qNorm)
  if (qQuals.size > 0) {
    const sQuals = extractMailQualifiers(sCombined)
    for (const q of qQuals) {
      if (!sQuals.has(q)) return false
    }
  }

  // 2. Explicit Gmail query operators & email addresses (from:, subject:, label:, user@domain)
  const explicitTokens = [
    ...(qNorm.match(/(?<![-\w])(?:from|to|subject|label|category):[^\s،,;]+/giu) || []),
    ...(qNorm.match(/[\w.+-]+@[\w.-]+\.[a-z]{2,}/giu) || []),
  ]
  for (const tok of explicitTokens) {
    if (!sCombined.includes(tok.toLowerCase())) return false
  }

  // 3. Natural-language sender phrase ("از بانک ملت", "از طرف علی", "from Stripe")
  const sTerms = domainTerms(`${skillText} ${(skill.query || '').replace(/[:@._-]/g, ' ')}`)
  for (const m of qNorm.matchAll(/(?:از\s+طرف|از\s+سوی|فرستنده(?:ٔ|ی)?|(?<![\p{L}])از|\bfrom)\s+([^\s،,.؟?!]+(?:\s+[^\s،,.؟?!]+)?)/giu)) {
    const phraseTerms = [...domainTerms(m[1])].filter(t => !MAIL_GENERIC_TERMS.has(t))
    for (const pt of phraseTerms) {
      if (!sTerms.has(pt)) return false
    }
  }

  // 4. Distinctive entity / sender / topic coverage (blocks swapping "بانک سامان" -> "بانک ملت")
  const qEntities = [...domainTerms(qNorm)].filter(t => !MAIL_GENERIC_TERMS.has(t))
  if (qEntities.length > 0) {
    let matched = 0
    for (const ent of qEntities) {
      if (sTerms.has(ent)) matched++
    }
    if (matched / qEntities.length < 0.75) return false
  }
  return true
}

export function detectTurnSkillCandidate(observations = []) {
  if (!Array.isArray(observations) || !observations.length) return null
  const browserUrls = []
  let mailQuery = null
  let mailReadSeen = false
  let verifiedWorkspace = false

  for (const obs of observations) {
    if (!obs || typeof obs !== 'object') continue
    if ((obs.tool === 'read_page' || obs.tool === 'browser_open') && typeof obs.value?.url === 'string') {
      if (!browserUrls.includes(obs.value.url)) browserUrls.push(obs.value.url)
    }
    if (obs.tool === 'read_pages' && Array.isArray(obs.value?.results)) {
      for (const r of obs.value.results) {
        if (r?.status === 'ok' && typeof r.url === 'string' && !browserUrls.includes(r.url)) browserUrls.push(r.url)
      }
    }
    if (obs.tool === 'gmail_search' && Array.isArray(obs.value) && obs.value.length > 0) {
      mailQuery = mailQuery || 'in:inbox'
    }
    if (obs.tool === 'gmail_read' || obs.tool === 'gmail_batch') {
      mailReadSeen = true
    }
    if (obs.tool === 'workspace_run' && obs.value?.ok === true && Array.isArray(obs.value.files)) {
      if (obs.value.files.some(f => f?.verified && /\.(?:csv|json)$/i.test(f.name || ''))) {
        verifiedWorkspace = true
      }
    }
  }

  if (mailReadSeen) return { kind: 'mail', query: mailQuery || 'in:inbox' }
  if (browserUrls.length > 0) return { kind: 'browser', urls: browserUrls.slice(0, 4) }
  if (verifiedWorkspace) return { kind: 'code' }
  return null
}

const GMAIL_READ_TOPIC = /(?:جیمیل|ایمیل(?:‌ها|های)?|صندوق ورودی|\bgmail\b|\binbox\b)/iu

function inferGmailQuery(text) {
  const operatorMatches = text.match(/\b(?:from|subject|label|newer_than|older_than|category):[^\s،,;]+/giu)
  if (operatorMatches?.length) return operatorMatches.join(' ').slice(0, 200)
  return 'newer_than:7d'
}

function cleanUrlIntent(text) {
  return text
    .replace(/https:\/\/[^\s<>)"'«»]+/giu, ' ')
    .replace(/\s+/gu, ' ')
    .trim()
}

export function extractChatTaskSignature(turn) {
  if (!turn || typeof turn.input !== 'string') return null
  const trimmed = turn.input.trim()
  if (trimmed.length < 6 || isMetaQuestion(trimmed)) return null

  // 1. Structured CSV / JSON task in ordinary chat
  let payload = null
  try {
    payload = extractChatDataPayload(trimmed)
  } catch {
    payload = null
  }
  if (payload && payload.intentText.trim().length >= 4) {
    try {
      const schema = extractSchemaSummary(payload.data)
      return {
        id: turn.id,
        kind: 'code',
        inputFormat: payload.format,
        fileName: payload.fileName,
        schema,
        goal: payload.intentText.trim(),
        terms: domainTerms(payload.intentText),
      }
    } catch {
      return null
    }
  }

  // 2. Public web page extraction / monitoring task in ordinary chat
  const urls = extractUrls(trimmed)
  if (urls.length > 0) {
    const goal = cleanUrlIntent(trimmed)
    if (goal.length < 4) return null
    const origins = [...new Set(urls.map(u => new URL(u).origin))].sort()
    return {
      id: turn.id,
      kind: 'browser',
      inputFormat: 'browser',
      urls,
      origins,
      goal: trimmed,
      terms: domainTerms(goal),
    }
  }

  // 3. Read-only Gmail extraction / summary task in ordinary chat
  const eventsText = Array.isArray(turn.events) ? turn.events.join(' ') : String(turn.events || '')
  const usedGmailTool = /جیمیل|ایمیل/u.test(eventsText)
  if (!SEND_MAIL_INTENT.test(trimmed) && (usedGmailTool || (GMAIL_READ_TOPIC.test(trimmed) && GENERIC_RUN.test(trimmed)))) {
    const termsSet = domainTerms(trimmed)
    if (termsSet.size < 2) return null
    return {
      id: turn.id,
      kind: 'mail',
      inputFormat: 'mail',
      query: inferGmailQuery(trimmed),
      goal: trimmed,
      terms: termsSet,
    }
  }

  return null
}

function hasConflictingOperations(textA, textB, { schema = null, checkNumbers = true } = {}) {
  const predsA = extractComparisonPredicates(textA)
  const predsB = extractComparisonPredicates(textB)
  if (!sameStringSet(predsA, predsB)) return true
  if (checkNumbers && !sameStringSet(extractProseNumbers(textA), extractProseNumbers(textB))) return true
  const opsA = extractGoalOperations(textA)
  const opsB = extractGoalOperations(textB)
  for (const mod of HEADLINE_SYMMETRIC_MODIFIERS) {
    if (opsA.has(mod) !== opsB.has(mod)) return true
  }
  if (UNIVERSAL_SCOPE.test(cleanIntentProse(textA)) !== UNIVERSAL_SCOPE.test(cleanIntentProse(textB)) && (opsA.has('filter') || opsB.has('filter'))) {
    return true
  }
  if (schema && (hasColumnTargetConflict(textA, textB, schema) || hasColumnTargetConflict(textB, textA, schema))) return true
  return false
}

function sameTaskPattern(a, b) {
  if (!a || !b || a.kind !== b.kind) return false
  if (hasConflictingOperations(a.goal, b.goal, { schema: a.schema || b.schema || null, checkNumbers: a.kind !== 'mail' })) return false
  if (a.kind === 'mail') {
    const tA = extractMailTimeframes(`${a.goal || ''} ${a.query || ''}`)
    const tB = extractMailTimeframes(`${b.goal || ''} ${b.query || ''}`)
    if (!sameStringSet(tA, tB)) return false
    if (!sameStringSet(extractMailQualifiers(`${a.goal || ''} ${a.query || ''}`), extractMailQualifiers(`${b.goal || ''} ${b.query || ''}`))) return false
  }
  const symScore = Math.max(similarity(a.terms, b.terms), similarity(b.terms, a.terms))
  if (a.kind === 'code') {
    if (a.inputFormat !== b.inputFormat) return false
    if (diagnoseSchemaCompatibility(a.schema, b.schema).status !== 'exact') return false
    return symScore >= 0.25 || (GENERIC_RUN.test(a.goal) && GENERIC_RUN.test(b.goal))
  }
  if (a.kind === 'browser') {
    const bOrigins = new Set(b.origins)
    if (!a.origins.every(o => bOrigins.has(o))) return false
    return symScore >= 0.35 || (GENERIC_RUN.test(a.goal) && GENERIC_RUN.test(b.goal))
  }
  if (a.kind === 'mail') {
    return symScore >= 0.45
  }
  return false
}

export function attachRepeatedSkillSuggestions({ turns = [], recentChat = [], skills = [] }) {
  if (!Array.isArray(turns) || !turns.length) return turns

  // Build corpus of completed ordinary-chat signatures (deduplicated by turn ID)
  const byId = new Map()
  for (const row of recentChat) {
    if (!row?.id || byId.has(row.id)) continue
    const sig = extractChatTaskSignature(row)
    if (sig) byId.set(row.id, sig)
  }
  for (const t of turns) {
    if (!t?.id || t.status !== 'done' || t.project || byId.has(t.id)) continue
    const sig = extractChatTaskSignature(t)
    if (sig) byId.set(t.id, sig)
  }
  const corpus = [...byId.values()]
  if (corpus.length < 2) return turns

  // Walk visible turns from newest to oldest so only the latest occurrence of each repeated pattern gets the proactive card
  const suggestedPatterns = []
  const suggestionsByTurn = new Map()

  for (let i = turns.length - 1; i >= 0; i--) {
    const t = turns[i]
    if (!t || t.status !== 'done' || t.project) continue
    const sig = byId.get(t.id)
    if (!sig) continue

    // Skip if already covered by an existing learned skill (or schema drift of an existing skill)
    const existing = matchChatSkill({
      input: t.input,
      skills,
      hasBrowser: true,
      hasGmail: true,
    })
    if (existing?.kind === 'replay' || existing?.kind === 'schema_drift') continue

    // Skip if a newer visible turn in this chat already surfaced a suggestion for this exact pattern
    if (suggestedPatterns.some(prev => sameTaskPattern(sig, prev))) continue

    const matches = corpus.filter(other => sameTaskPattern(sig, other))
    if (matches.length >= 2) {
      suggestedPatterns.push(sig)
      suggestionsByTurn.set(t.id, {
        kind: sig.kind,
        inputFormat: sig.inputFormat,
        goal: sig.goal.slice(0, 2800),
        occurrences: matches.length,
        ...(sig.fileName ? { fileName: sig.fileName } : {}),
        ...(sig.urls ? { urls: sig.urls } : {}),
        ...(sig.query ? { query: sig.query } : {}),
      })
    }
  }

  if (!suggestionsByTurn.size) return turns
  return turns.map(t => (suggestionsByTurn.has(t.id) ? { ...t, skillSuggestion: suggestionsByTurn.get(t.id) } : t))
}
