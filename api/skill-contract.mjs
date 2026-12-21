// Canonical Structured Task Contract & Relational AST for Skill Matching & Replay.
//
// Solves role-dependent and constant-bound matching deterministically:
//   1. Preserves column semantic roles: `SELECT sum(sales) WHERE cost > 100`
//      is structurally distinct from `SELECT sum(cost) WHERE sales > 100`.
//   2. Distinguishes hardcoded bound literals (`city = "تهران"`) from declared
//      runtime parameters (`params.city` verified in compiled code).
//   3. Preserves units, group-by keys, boolean connectives (AND vs OR),
//      ordering/top-k limits, and returns `ambiguous: true` whenever a clause
//      cannot be unambiguously bound so callers fall back to full solving.

import { isDeepStrictEqual as same } from 'node:util'
import { terms } from '../memory/language.mjs'

// Optional Persian plural + possessive clitic suffixes so "فروششون", "هزینه‌شون", "مبلغش", "فروش‌ها" bind cleanly.
export const FA_SUFFIX = String.raw`(?:[\s\u200c]*(?:ها|های|هایی))?(?:[\s\u200c]*(?:ش|اش|شان|شون|تان|تون|مان|مون|ام|ات))?(?![\p{L}])`

const BILINGUAL_COLUMN_LEXICON = [
  ['sales', new RegExp(String.raw`\b(?:sales?|revenue|turnover)\b|(?<![\p{L}])(?:فروش|درآمد)${FA_SUFFIX}`, 'giu')],
  ['cost', new RegExp(String.raw`\b(?:costs?|expenses?|spending|outlay)\b|(?<![\p{L}])(?:هزینه|مخارج|خرج|بهای\s*تمام(?:\s*شده)?)${FA_SUFFIX}`, 'giu')],
  ['profit', new RegExp(String.raw`\b(?:profits?|margin|net_profit)\b|(?<![\p{L}])(?:سود|منفعت)${FA_SUFFIX}`, 'giu')],
  ['price', new RegExp(String.raw`\b(?:prices?|unit_price|fee)\b|(?<![\p{L}])(?:قیمت|نرخ|فی)${FA_SUFFIX}`, 'giu')],
  ['amount', new RegExp(String.raw`\b(?:amounts?|payment|paid)\b|(?<![\p{L}])(?:مبلغ|مبالغ|پرداختی|واریزی)${FA_SUFFIX}`, 'giu')],
  ['discount', new RegExp(String.raw`\b(?:discounts?|rebate)\b|(?<![\p{L}])(?:تخفیف)${FA_SUFFIX}`, 'giu')],
  ['tax', new RegExp(String.raw`\b(?:tax(?:es)?|vat|tariff|duty)\b|(?<![\p{L}])(?:مالیات|عوارض|تعرفه)${FA_SUFFIX}`, 'giu')],
  ['quantity', new RegExp(String.raw`\b(?:qty|quantit(?:y|ies)|units?)\b|(?<![\p{L}])(?:تعداد\s*واحد|تعداد\s*کالا|مقدار\s*کالا)${FA_SUFFIX}`, 'giu')],
  ['city', new RegExp(String.raw`\b(?:cit(?:y|ies)|branch|region|province)\b|(?<![\p{L}])(?:شهر|شعبه|استان|منطقه)${FA_SUFFIX}`, 'giu')],
  ['hub', new RegExp(String.raw`\b(?:hubs?|depot|warehouse)\b|(?<![\p{L}])(?:هاب|انبار|مرکز)${FA_SUFFIX}`, 'giu')],
  ['status', new RegExp(String.raw`\b(?:status|state)\b|(?<![\p{L}])(?:وضعیت)${FA_SUFFIX}`, 'giu')],
  ['category', new RegExp(String.raw`\b(?:categor(?:y|ies)|type|segment)\b|(?<![\p{L}])(?:دسته|دسته[\s\u200c]*بندی|نوع)${FA_SUFFIX}`, 'giu')],
  ['courier', new RegExp(String.raw`\b(?:couriers?|driver|agent)\b|(?<![\p{L}])(?:پیک|راننده|سفیر)${FA_SUFFIX}`, 'giu')],
]

const AGG_OPERATIONS = [
  ['sum', /\b(?:sum|total|subtotal)\b|(?<![\p{L}])(?:جمع|مجموع|سرجمع)(?![\p{L}])|کل\s+مبلغ|مبلغ\s+کل/iu],
  ['avg', /\b(?:avg|average|mean|median)\b|(?<![\p{L}])(?:میانگین|متوسط|معدل|میانه)(?![\p{L}])/iu],
  ['max', /\b(?:max|maximum|highest|largest|biggest|peak)\b|(?<![\p{L}])(?:بیشترین|بیشینه|بالاترین|گران‌ترین|بزرگ‌ترین|بزرگترین)(?![\p{L}])|(?<![\p{L}])حداکثر(?!\s*-?\d)(?![\p{L}])/iu],
  ['min', /\b(?:min|minimum|lowest|smallest|cheapest)\b|(?<![\p{L}])(?:کمترین|کمینه|پایین‌ترین|ارزان‌ترین|کوچک‌ترین|کوچکترین)(?![\p{L}])|(?<![\p{L}])حداقل(?!\s*-?\d)(?![\p{L}])/iu],
  ['count', /\b(?:count|how\s+many|number\s+of)\b|(?<![\p{L}])(?:تعداد|شمارش)(?![\p{L}])|چند\s*(?:تا|نفر|مورد|پیک|ردیف|فاکتور|سفارش)/iu],
  ['stats', /\b(?:std|stddev|variance|percentile|quartile)\b|انحراف\s*معیار|واریانس|صدک|چارک/iu],
]

const NUMERIC_ONLY_AGGS = new Set(['sum', 'avg', 'max', 'min', 'stats'])

const UNIT_PATTERNS = [
  ['IRR', /(?<![\p{L}])ریال(?![\p{L}])|\bIRR\b/iu],
  ['TOMAN', /(?<![\p{L}])تومان(?![\p{L}])|\btomans?\b/iu],
  ['USD', /(?<![\p{L}])دلار(?![\p{L}])|\bUSD\b/iu],
  ['EUR', /(?<![\p{L}])یورو(?![\p{L}])|\bEUR\b/iu],
  ['PERCENT', /(?<![\p{L}])درصد(?![\p{L}])|\bpercent(?:age)?\b/iu],
  ['KG', /(?<![\p{L}])کیلو(?:گرم)?(?![\p{L}])|\bkg\b/iu],
]

const LEADING_CONDITION_SPLITTER =
  /^(?:برای\s+)?(?:ردیف[\s\u200c]*هایی\s+که|مواردی\s+که|آن[\s\u200c]*هایی\s+که|اقلامی\s+که|کسانی\s+که|سفارش[\s\u200c]*هایی\s+که|فاکتورهایی\s+که|تراکنش[\s\u200c]*هایی\s+که|اگر|وقتی(?:\s+که)?|زمانی\s+که|در\s+صورتی\s+که|به\s+شرطی\s+که|\bif\b|\bwhen\b|\bfor\s+rows\s+(?:where|with)\b)\s+(.+?)(?:،|,|\s+آنگاه\s+|\s+انگاه\s+|\bthen\b)\s*(.+)$/iu

const CONDITION_SPLITTER =
  /\s+(?:برای\s+)?(?:ردیف[\s\u200c]*هایی\s+که|مواردی\s+که|آن[\s\u200c]*هایی\s+که|اقلامی\s+که|کسانی\s+که|سفارش[\s\u200c]*هایی\s+که|فاکتورهایی\s+که|تراکنش[\s\u200c]*هایی\s+که|جایی\s+که|وقتی(?:\s+که)?|زمانی\s+که|در\s+صورتی\s+که|به\s+شرطی\s+که|مشروط\s+بر\s+این[\s\u200c]*که|با\s+شرط(?:\s+این[\s\u200c]*که)?|فقط\s+(?:برای|در|ردیف[\s\u200c]*های)|(?<![\p{L}])که(?![\p{L}])|\bwhere\b|\bwhen\b|\bfor\s+rows\s+(?:where|with)\b|\bwhose\b|\bhaving\b)\s+/iu

const CONTRACT_BOILERPLATE =
  /(?:\n|\s+)(?:تابع\s+[A-Za-z_]\w*\s*\([^)]*\)\s*را\s+برای\s+همه[ٔی]?\s+ورودی‌ها\s+پیاده\s+کن\.?|فقط\s+از\s+آرگومان\s+تابع\s+استفاده\s+کن\.?|ورودی\s+را\s+تغییر\s+نده\.?)[\s.]*/giu

const RAW_STOPWORDS = [
  'report', 'input', 'solve', 'data', 'json', 'csv', 'result', 'output', 'rows', 'row', 'table', 'where', 'from', 'with', 'for', 'and', 'the', 'all', ' equals', 'equal', 'above', 'below', 'over', 'under', 'between', 'greater', 'less', 'more', 'fewer', 'than',
  'sum', 'total', 'subtotal', 'avg', 'average', 'mean', 'median', 'max', 'maximum', 'min', 'minimum', 'count', 'compute', 'calculate',
  'فایل', 'داده', 'دادهها', 'ورودی', 'خروجی', 'تابع', 'جدول', 'لیست', 'فهرست', 'ردیف', 'ردیفها', 'ردیفهای', 'ردیفهایی', 'مورد', 'موارد', 'مواردی', 'اقلام', 'اقلامی',
  'امروز', 'دیروز', 'جدید', 'تازه', 'دوباره', 'همین', 'همون', 'مهارت', 'اجرا', 'حساب', 'محاسبه', 'بررسی', 'گزارش', 'استخراج', 'خلاصه', 'کامل', 'پیاده', 'سازی',
  'جمع', 'مجموع', 'سرجمع', 'میانگین', 'متوسط', 'معدل', 'میانه', 'بیشترین', 'بیشینه', 'حداکثر', 'بالاترین',
  'کمترین', 'کمینه', 'حداقل', 'پایین', 'تعداد', 'شمارش', 'مقدار', 'چقدر', 'چند', 'برام', 'برایم', 'لطفا', 'بده', 'بگو', 'بگیر', 'بزن', 'نشان',
  'بالای', 'زیر', 'بیشتر', 'بیش', 'کمتر', 'بزرگتر', 'کوچکتر', 'مساوی', 'برابر', 'بین', 'فقط', 'همه', 'تمامی', 'تمام', 'کلیه', 'کل', 'سقف', 'لااقل', 'نهایتا', 'دقیقا', 'غیر', 'بجز', 'بدون',
  'است', 'هست', 'باشد', 'باشن', 'باشند', 'دارد', 'دارند', 'شود', 'شوند', 'بود', 'های', 'هایی', 'شان', 'شون', 'برای', 'وقتی', 'اگر', 'جایی', 'زمانی', 'صورتی', 'شرطی', 'انگاه',
  'تفکیک', 'اساس', 'گروه', 'بندی', 'مرتب', 'اول', 'برتر', 'آخر', 'هر', 'کسر',
]

const NON_ENTITY_STOPWORDS = new Set()
for (const w of RAW_STOPWORDS) {
  NON_ENTITY_STOPWORDS.add(w)
  for (const t of terms(w)) NON_ENTITY_STOPWORDS.add(t)
}

export function normalizeContractText(raw) {
  if (typeof raw !== 'string' || !raw) return ''
  return raw
    .replace(/[\u06f0-\u06f9]/gu, ch => String(ch.codePointAt(0) - 0x06f0))
    .replace(/[\u0660-\u0669]/gu, ch => String(ch.codePointAt(0) - 0x0660))
    .replace(/[يى]/gu, 'ی')
    .replace(/ك/gu, 'ک')
    .replace(CONTRACT_BOILERPLATE, ' ')
    .trim()
}

export function extractHeadlineSentence(raw) {
  const norm = normalizeContractText(raw)
  if (!norm) return ''
  const head = norm.split(/(?:\.\s+|\n+)(?:ورودی\s+(?:[A-Za-z_]\w*\s+)?شیء|۱\)|1\)|\binput\s+is\b|خروجی\s+(?:فهرستی|شیء|آرایه))/iu)[0] || norm
  return head
    .replace(/^تابع\s+[A-Za-z_]\w*\s*\([^)]*\)\s*را(?:\s+در\s+[\w.-]+)?\s+(?:کامل|پیاده(?:\s*سازی)?)\s+کن\s+تا\s+/iu, '')
    .replace(/\s+با\s+[A-Za-z_]\w*\s*\([^)]*\)/giu, ' ')
    .trim()
}

// Extract flat column descriptors `{ name, type }` from either `extractSchemaSummary` ASTs
// (CSV `{ fields: { columns, rows } }`, JSON arrays, nested JSON tables) or `{ columns }` / `{ keys }`.
export function getSchemaColumns(schema) {
  if (!schema || typeof schema !== 'object') return []
  if (Array.isArray(schema.columns)) {
    return schema.columns
      .map(c => (typeof c === 'string' ? { name: c, type: 'unknown' } : { name: c?.name, type: c?.type || 'unknown' }))
      .filter(c => c.name)
  }
  if (Array.isArray(schema.keys)) {
    return schema.keys
      .map(k => (typeof k === 'string' ? { name: k, type: 'unknown' } : { name: k?.name, type: k?.type || 'unknown' }))
      .filter(k => k.name)
  }
  const byName = new Map()
  const addField = (name, node) => {
    if (!name) return
    const t = node?.type || 'unknown'
    if (!byName.has(name) || byName.get(name).type === 'unknown' || byName.get(name).type === 'null') {
      byName.set(name, { name, type: t })
    }
  }
  if (
    schema.type === 'object' &&
    schema.fields &&
    Object.keys(schema.fields).length === 2 &&
    schema.fields.columns?.type === 'array' &&
    schema.fields.rows?.type === 'array'
  ) {
    for (const item of schema.fields.rows.items || []) {
      if (item?.type === 'object' && item.fields) {
        for (const [k, v] of Object.entries(item.fields)) addField(k, v)
      }
    }
    return [...byName.values()]
  }
  const walk = (node, depth = 0) => {
    if (!node || typeof node !== 'object' || depth > 6) return
    if (node.type === 'array' && Array.isArray(node.items)) {
      for (const item of node.items) walk(item, depth + 1)
      return
    }
    if (node.type === 'object' && node.fields) {
      for (const [k, v] of Object.entries(node.fields)) {
        if (v?.type === 'array' || v?.type === 'object') walk(v, depth + 1)
        else addField(k, v)
      }
    }
  }
  walk(schema, 0)
  return [...byName.values()]
}

export function extractDatasetRows(data) {
  if (!data || typeof data !== 'object') return []
  if (Array.isArray(data.rows)) return data.rows
  if (Array.isArray(data)) return data
  const out = []
  for (const val of Object.values(data)) {
    if (Array.isArray(val)) {
      for (const item of val) {
        if (item && typeof item === 'object' && !Array.isArray(item)) out.push(item)
      }
    }
  }
  return out
}

function buildColumnMatchers(schema) {
  const cols = getSchemaColumns(schema)
  return cols.map(col => {
    const colLower = normalizeContractText(col.name).toLowerCase()
    const escaped = colLower.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const hasPersian = /[\u0600-\u06ff]/u.test(colLower)
    const patterns = [
      new RegExp(
        hasPersian
          ? String.raw`(?<![\p{L}\p{N}_])${escaped}${FA_SUFFIX}`
          : String.raw`(?<![\p{L}\p{N}_])${escaped}(?![\p{L}\p{N}_])`,
        'giu',
      ),
    ]
    let concept = null
    for (const [conceptName, rx] of BILINGUAL_COLUMN_LEXICON) {
      rx.lastIndex = 0
      if (rx.test(colLower)) {
        concept = conceptName
        patterns.push(new RegExp(rx.source, 'giu'))
      }
    }
    return { name: colLower, originalName: col.name, type: col.type, concept, patterns }
  })
}

function resolveParamForColumn(colMatcher, runtimeParamEntries) {
  if (!colMatcher || !runtimeParamEntries.length) return null
  for (const { raw, lower } of runtimeParamEntries) {
    if (lower === colMatcher.name || (colMatcher.concept && lower === colMatcher.concept)) return raw
    if (lower.endsWith('_' + colMatcher.name) || (colMatcher.concept && (lower.endsWith('_' + colMatcher.concept) || lower === 'target' + colMatcher.concept || lower === 'min' + colMatcher.concept || lower === 'max' + colMatcher.concept))) {
      return raw
    }
  }
  return null
}

// Return all column mentions inside `span` sorted by character position `index`.
function locateColumnsInSpan(span, matchers) {
  const hits = []
  if (!span || !matchers.length) return hits
  for (const m of matchers) {
    for (const rx of m.patterns) {
      rx.lastIndex = 0
      for (const match of span.matchAll(rx)) {
        hits.push({
          field: m.name,
          type: m.type,
          matcher: m,
          index: match.index ?? 0,
          end: (match.index ?? 0) + match[0].length,
          raw: match[0],
        })
      }
    }
  }
  hits.sort((a, b) => a.index - b.index || b.end - a.end)
  const dedup = []
  for (const h of hits) {
    if (!dedup.some(prev => h.index >= prev.index && h.end <= prev.end && prev.field === h.field)) {
      dedup.push(h)
    }
  }
  return dedup
}

function locateNumericComparisons(span) {
  const found = []
  if (!span) return found
  let working = span

  const record = (rx, cmp, build) => {
    working = working.replace(rx, (...args) => {
      const offset = args.at(-2)
      const full = args[0]
      found.push({ cmp, ...build(args), index: offset, end: offset + full.length })
      return ' '.repeat(full.length)
    })
  }

  record(
    /(?:(?<![\p{L}])بین\s+(-?\d+(?:\.\d+)?)\s*(?:تا|و|الی)\s*(-?\d+(?:\.\d+)?)|\bbetween\s+(-?\d+(?:\.\d+)?)\s+and\s+(-?\d+(?:\.\d+)?))/giu,
    'between',
    args => ({ valueType: 'range', value: [Number(args[1] ?? args[3]), Number(args[2] ?? args[4])] }),
  )
  record(
    /(?:(?<![\p{L}])(?:حداقل|لااقل|دست[\s\u200c]*کم)(?![\p{L}])|بزرگ[\s\u200c]*تر\s*یا\s*مساوی(?:\s*از|\s*با)?|\bat\s+least\b|\bminimum(?:\s+of)?\b)\s*(-?\d+(?:\.\d+)?)|>=\s*(-?\d+(?:\.\d+)?)/giu,
    'gte',
    args => ({ valueType: 'number', value: Number(args[1] ?? args[2]) }),
  )
  record(
    /(?:(?<![\p{L}])(?:حداکثر|نهایتاً|نهایتا|سقف)(?![\p{L}])|تا\s+سقف|کوچک[\s\u200c]*تر\s*یا\s*مساوی(?:\s*از|\s*با)?|\bat\s+most\b|\bup\s+to\b|\bmaximum(?:\s+of)?\b)\s*(-?\d+(?:\.\d+)?)|<=\s*(-?\d+(?:\.\d+)?)/giu,
    'lte',
    args => ({ valueType: 'number', value: Number(args[1] ?? args[2]) }),
  )
  record(
    /(?:(?<![\p{L}])(?:بالای|فراتر\s*از)(?![\p{L}])|بیش(?:تر)?\s*از|بزرگ[\s\u200c]*تر\s*از|\b(?:above|over|greater\s+than|more\s+than|exceeding)\b)\s*(-?\d+(?:\.\d+)?)|(?<![<>!=])>\s*(-?\d+(?:\.\d+)?)/giu,
    'gt',
    args => ({ valueType: 'number', value: Number(args[1] ?? args[2]) }),
  )
  record(
    /(?:(?<![\p{L}])زیر(?![\p{L}])|کم(?:تر)?\s*از|کوچک[\s\u200c]*تر\s*از|پایین[\s\u200c]*تر\s*از|\b(?:below|under|less\s+than|fewer\s+than|smaller\s+than)\b)\s*(-?\d+(?:\.\d+)?)|(?<![<>!=])<\s*(-?\d+(?:\.\d+)?)/giu,
    'lt',
    args => ({ valueType: 'number', value: Number(args[1] ?? args[2]) }),
  )
  record(
    /(?:(?:غیر\s*از|به[\s\u200c]*جز|بجز|مخالف(?:\s*با)?)\s*(-?\d+(?:\.\d+)?)|!=\s*(-?\d+(?:\.\d+)?)|\b(?:not\s+equal\s+to|excluding)\s+(-?\d+(?:\.\d+)?))/giu,
    'neq',
    args => ({ valueType: 'number', value: Number(args[1] ?? args[2] ?? args[3]) }),
  )
  record(
    /(?:(?:برابر(?:\s*با)?|مساوی(?:\s*با)?|دقیقاً|دقیقا)\s*(-?\d+(?:\.\d+)?)|(?<![<>!=])==?\s*(-?\d+(?:\.\d+)?)|\b(?:equal\s+to|equals|exactly)\s+(-?\d+(?:\.\d+)?))/giu,
    'eq',
    args => ({ valueType: 'number', value: Number(args[1] ?? args[2] ?? args[3]) }),
  )

  return found.sort((a, b) => a.index - b.index)
}

function extractUnit(text) {
  for (const [unit, rx] of UNIT_PATTERNS) {
    if (rx.test(text)) return unit
  }
  return null
}

// Inspect compiled JS/Python skill source to detect:
//   1. Declared runtime parameter reads (`input.params.city` / `params["city"]` / `params.get("city")`)
//   2. Hardcoded string constants (`"تهران"`, `'VOID'`, etc.)
export function analyzeCompiledSkillCode(code = '') {
  if (typeof code !== 'string' || !code) return { runtimeParams: [], runtimeParamEntries: [], stringLiterals: [] }
  const paramMap = new Map()
  const addParam = raw => {
    if (!raw) return
    const lower = normalizeContractText(raw).toLowerCase()
    if (!paramMap.has(lower)) paramMap.set(lower, { raw, lower })
  }
  for (const m of code.matchAll(/\bparams\s*(?:(?:\?\.|\.)\s*([A-Za-z_]\w*)|(?:\?\.)?\s*\[\s*["']([^"'\\\n]+)["']\s*\]|(?:\?\.|\.)\s*get\(\s*["']([^"'\\\n]+)["'])/g)) {
    addParam(m[1] || m[2] || m[3])
  }
  for (const m of code.matchAll(/\b(?:const|let|var)\s*\{\s*([^{}\n]{1,240})\}\s*=\s*[^;\n]{0,80}\bparams\b/g)) {
    for (const part of m[1].split(',')) {
      const prop = /^\s*([A-Za-z_]\w*)/.exec(part)
      if (prop) addParam(prop[1])
    }
  }
  const literals = new Map()
  const withoutImports = code.replace(/^\s*import\s+[^\n]+$/gm, ' ')
  for (const m of withoutImports.matchAll(/"([^"\\\n]{2,60})"|'([^'\\\n]{2,60})'/g)) {
    const rawLit = (m[1] ?? m[2]).trim()
    const normLit = normalizeContractText(rawLit).toLowerCase()
    if (normLit && !['object', 'string', 'number', 'boolean', 'undefined', 'function'].includes(normLit) && !paramMap.has(normLit)) {
      if (!literals.has(normLit)) literals.set(normLit, rawLit)
    }
  }
  const entries = [...paramMap.values()].sort((a, b) => a.lower.localeCompare(b.lower))
  return {
    runtimeParams: entries.map(e => e.raw),
    runtimeParamEntries: entries,
    stringLiterals: [...literals.keys()].sort(),
    stringLiteralMap: literals,
  }
}

function extractCategoricalValueMatches(span, matchers, rows = [], codeInfo = null) {
  const matches = []
  if (!span || !matchers.length) return matches
  const normSpan = span.toLowerCase()
  const stringMatchers = matchers.filter(m => m.type === 'string' || m.type === 'unknown')

  for (const m of matchers) {
    const seenVals = new Map()
    if (Array.isArray(rows)) {
      for (const r of rows.slice(0, 200)) {
        const v = r?.[m.originalName] ?? r?.[m.name]
        if (typeof v === 'string' && v.trim().length >= 2 && !/^-?\d+(?:\.\d+)?$/.test(v.trim())) {
          const normV = normalizeContractText(v).toLowerCase()
          if (!seenVals.has(normV)) seenVals.set(normV, v.trim())
        }
      }
    }
    // Also ground literals present in compiled code when this column is the sole string column or matches a declared runtime param
    if (codeInfo?.stringLiteralMap?.size && (m.type === 'string' || m.type === 'unknown')) {
      const paramKey = resolveParamForColumn(m, codeInfo.runtimeParamEntries || [])
      if (paramKey || stringMatchers.length === 1) {
        for (const [normLit, rawLit] of codeInfo.stringLiteralMap.entries()) {
          if (normLit !== m.name && !seenVals.has(normLit)) seenVals.set(normLit, rawLit)
        }
      }
    }
    for (const [val, rawValue] of seenVals.entries()) {
      const escaped = val.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      const rx = new RegExp(String.raw`(?<![\p{L}\p{N}])${escaped}(?![\p{L}\p{N}])`, 'iu')
      if (rx.test(normSpan)) {
        const negated = new RegExp(String.raw`(?:غیر\s*از|به[\s\u200c]*جز|بجز|بدون|\bexcept\b|\bexcluding\b|\bnot\b)\s+${escaped}`, 'iu').test(normSpan)
        matches.push({ field: m.name, matcher: m, cmp: negated ? 'neq' : 'eq', valueType: 'string', value: val, rawValue })
      }
    }
  }
  return matches
}

function extractResidualEntityTokens(headline, matchers, consumedStrings = []) {
  const consumed = new Set()
  for (const s of consumedStrings) {
    for (const t of terms(s)) consumed.add(t)
  }
  const colWords = new Set()
  let masked = headline
  // Mask ONLY columns actually present in `schema` (so references to absent columns like "سود" stay in residualEntities!)
  for (const m of matchers) {
    colWords.add(m.name)
    for (const t of terms(m.name.replace(/_/g, ' '))) colWords.add(t)
    for (const rx of m.patterns) {
      masked = masked.replace(new RegExp(rx.source, 'giu'), ' ')
    }
  }
  const out = new Set()
  for (const tok of terms(masked)) {
    if (tok.length < 2 || /^\d+$/.test(tok)) continue
    if (NON_ENTITY_STOPWORDS.has(tok) || colWords.has(tok) || consumed.has(tok)) continue
    out.add(tok)
  }
  return [...out].sort()
}

export function compileTabularContract({ text, schema, rows = [], code = '' }) {
  const headline = extractHeadlineSentence(text)
  const matchers = buildColumnMatchers(schema)
  const codeInfo = analyzeCompiledSkillCode(code)
  const unit = extractUnit(headline)

  let working = headline
  let ambiguous = false

  // 1. Extract GROUP BY clause
  const groupBy = []
  working = working.replace(
    /(?:به[\s\u200c]*تفکیک|بر\s*اساس|به\s+ازای\s+هر|\bgroup(?:ed)?\s+by\b|\bbreakdown\s+by\b)\s+([^،,.;؟?\n]+?)(?=\s+(?:برای|ردیف|مواردی|وقتی|که|در\s+صورتی|فقط|مرتب|\bwhere\b|\bwhen\b|\bif\b|\border\b)|$)/giu,
    (_, span) => {
      const cols = locateColumnsInSpan(span, matchers)
      if (!cols.length) ambiguous = true
      for (const c of cols) if (!groupBy.includes(c.field)) groupBy.push(c.field)
      return ' '
    },
  )

  // 2. Extract TOP-K / LIMIT (preserving top vs bottom direction)
  let limit = null
  working = working.replace(
    /(?:\b(top|bottom)\s*(\d+)|(\d+)\s*(?:تای|مورد|ردیف)\s*(اول|برتر|بالاترین|آخر|پایین[\s\u200c]*ترین))/giu,
    (_, enDir, enN, faN, faDir) => {
      const dir = enDir
        ? enDir.toLowerCase()
        : /آخر|پایین/iu.test(faDir || '')
          ? 'bottom'
          : 'top'
      limit = `${dir}:${Number(enN ?? faN)}`
      return ' '
    },
  )

  // 3. Split SELECT head vs explicit WHERE clause (supporting both trailing and leading condition clauses)
  let selectSpan = working
  let whereSpan = ''
  const leadingMatch = LEADING_CONDITION_SPLITTER.exec(working)
  if (leadingMatch) {
    whereSpan = leadingMatch[1]
    selectSpan = leadingMatch[2]
  } else {
    const splitMatch = CONDITION_SPLITTER.exec(working)
    if (splitMatch) {
      selectSpan = working.slice(0, splitMatch.index)
      whereSpan = working.slice(splitMatch.index + splitMatch[0].length)
    }
  }

  const where = []
  let whereLogic = 'and'
  const consumedValues = []

  // 4. Parse explicit WHERE clause predicates with exact column binding
  if (whereSpan.trim()) {
    const hasOr = /(?<![\p{L}])یا(?![\p{L}])|\bor\b/iu.test(whereSpan)
    const hasAnd = /(?<![\p{L}])و(?![\p{L}])|\band\b/iu.test(whereSpan)
    if (hasOr && hasAnd) {
      ambiguous = true
    } else if (hasOr) {
      whereLogic = 'or'
    }

    const subClauses = whereSpan.split(hasOr ? /\s+(?:یا|\bor\b)\s+/iu : /\s+(?:و|\band\b)\s+|،|,/iu).filter(s => s.trim())
    for (const sub of subClauses) {
      const subCols = locateColumnsInSpan(sub, matchers)
      const subCmps = locateNumericComparisons(sub)
      const subCats = extractCategoricalValueMatches(sub, matchers, rows, codeInfo)

      if (subCmps.length > 0) {
        for (const cmpObj of subCmps) {
          const preceding = subCols.filter(c => c.index <= cmpObj.index)
          const targetCol = preceding.length ? preceding.at(-1) : subCols.length === 1 ? subCols[0] : null
          if (!targetCol) {
            ambiguous = true
          } else {
            where.push({
              field: targetCol.field,
              cmp: cmpObj.cmp,
              valueType: cmpObj.valueType,
              value: cmpObj.value,
              rawValue: cmpObj.value,
              param: resolveParamForColumn(targetCol.matcher, codeInfo.runtimeParamEntries),
            })
          }
        }
      } else if (subCats.length > 0) {
        for (const cat of subCats) {
          consumedValues.push(cat.rawValue || cat.value)
          where.push({
            field: cat.field,
            cmp: cat.cmp,
            valueType: cat.valueType,
            value: cat.value,
            rawValue: cat.rawValue,
            param: resolveParamForColumn(cat.matcher, codeInfo.runtimeParamEntries),
          })
        }
      } else if (subCols.length === 2 && /(?:بیش(?:تر)?\s*از|بزرگ[\s\u200c]*تر\s*از|>|\bgreater\s+than\b|\bexceeds?\b)/iu.test(sub)) {
        where.push({ field: subCols[0].field, cmp: 'gt', valueType: 'column', value: subCols[1].field, rawValue: subCols[1].field, param: null })
      } else if (subCols.length === 2 && /(?:کم(?:تر)?\s*از|کوچک[\s\u200c]*تر\s*از|<|\bless\s+than\b)/iu.test(sub)) {
        where.push({ field: subCols[0].field, cmp: 'lt', valueType: 'column', value: subCols[1].field, rawValue: subCols[1].field, param: null })
      } else {
        const literalMatch = /(?:برابر(?:\s*با)?|مساوی(?:\s*با)?|==?|\bis\b|\bequals?\b)\s*["'«]?([\p{L}\p{N}_-]+)["'»]?/iu.exec(sub)
        if (subCols.length === 1 && literalMatch) {
          const rawLit = literalMatch[1]
          const normLit = normalizeContractText(rawLit).toLowerCase()
          consumedValues.push(rawLit)
          where.push({
            field: subCols[0].field,
            cmp: 'eq',
            valueType: 'string',
            value: normLit,
            rawValue: rawLit,
            param: resolveParamForColumn(subCols[0].matcher, codeInfo.runtimeParamEntries),
          })
        } else {
          ambiguous = true
        }
      }
    }
  }

  // 5. Handle inline comparisons inside `selectSpan` (e.g. "جمع فروش بالای ۵۰۰" or "جمع فروش با هزینه بالای ۱۰۰")
  const inlineCmps = locateNumericComparisons(selectSpan)
  const selectColsAll = locateColumnsInSpan(selectSpan, matchers)
  const inlineFilterColIndices = new Set()

  for (const cmpObj of inlineCmps) {
    const preceding = selectColsAll.filter(c => c.index <= cmpObj.index)
    if (!preceding.length) {
      ambiguous = true
      continue
    }
    const filterCol = preceding.at(-1)
    where.push({
      field: filterCol.field,
      cmp: cmpObj.cmp,
      valueType: cmpObj.valueType,
      value: cmpObj.value,
      rawValue: cmpObj.value,
      param: resolveParamForColumn(filterCol.matcher, codeInfo.runtimeParamEntries),
    })
    const betweenPrefix = selectSpan.slice(Math.max(0, filterCol.index - 12), filterCol.index)
    if (/(?:(?<![\p{L}])با|\bwith\b|\bwhere\b)\s*$/iu.test(betweenPrefix) && selectColsAll.length > 1) {
      inlineFilterColIndices.add(filterCol.index)
    }
  }

  // 6. Handle inline categorical values inside `selectSpan` (e.g. "جمع فروش تهران" / "جمع فروش شهر تهران")
  const inlineFilterFields = new Set()
  for (const cat of extractCategoricalValueMatches(selectSpan, matchers, rows, codeInfo)) {
    if (!where.some(w => w.field === cat.field && w.cmp === cat.cmp && w.value === cat.value)) {
      consumedValues.push(cat.rawValue || cat.value)
      inlineFilterFields.add(cat.field)
      where.push({
        field: cat.field,
        cmp: cat.cmp,
        valueType: cat.valueType,
        value: cat.value,
        rawValue: cat.rawValue,
        param: resolveParamForColumn(cat.matcher, codeInfo.runtimeParamEntries),
      })
    }
  }

  // 7. Build `select` projections from `selectSpan`
  const opsInSelect = []
  for (const [opName, rx] of AGG_OPERATIONS) {
    if (rx.test(selectSpan)) opsInSelect.push(opName)
  }
  const candidateCols = []
  for (const c of selectColsAll) {
    if (inlineFilterColIndices.has(c.index)) continue
    if (!candidateCols.some(prev => prev.field === c.field)) candidateCols.push(c)
  }

  const select = []
  if (opsInSelect.length > 0) {
    for (const op of opsInSelect) {
      let opCols = candidateCols
      if (NUMERIC_ONLY_AGGS.has(op)) {
        const numericCols = candidateCols.filter(c => c.type === 'number' || c.type === 'unknown')
        if (numericCols.length > 0) opCols = numericCols
      }
      if (opCols.length > 1) {
        const withoutInlineFilterLabels = opCols.filter(c => !inlineFilterFields.has(c.field))
        if (withoutInlineFilterLabels.length > 0) opCols = withoutInlineFilterLabels
      }
      if (opCols.length > 0) {
        for (const c of opCols) {
          select.push({ op, field: c.field, unit })
        }
      } else if (op === 'count') {
        select.push({ op: 'count', field: '*', unit })
      } else {
        ambiguous = true
      }
    }
  } else if (candidateCols.length > 0 && where.length > 0) {
    const projectedCols = candidateCols.filter(c => !inlineFilterFields.has(c.field))
    const finalCols = projectedCols.length > 0 ? projectedCols : candidateCols
    for (const c of finalCols) {
      select.push({ op: 'project', field: c.field, unit })
    }
  }

  const canonicalWhere = [...where].sort((a, b) =>
    a.field.localeCompare(b.field) ||
    a.cmp.localeCompare(b.cmp) ||
    JSON.stringify(a.value).localeCompare(JSON.stringify(b.value)),
  )

  const residualEntities = extractResidualEntityTokens(headline, matchers, consumedValues)
  const isAnalytical = select.length > 0 || canonicalWhere.length > 0 || groupBy.length > 0 || limit !== null

  const contract = {
    version: 1,
    kind: isAnalytical ? 'tabular_ast' : 'domain_workflow',
    ambiguous,
    select,
    whereLogic,
    where: canonicalWhere,
    groupBy: [...groupBy].sort(),
    limit,
    unit,
    parameters: codeInfo.runtimeParams,
    codeLiterals: codeInfo.stringLiterals,
    residualEntities,
  }
  contract.ast = formatCanonicalAst(contract)
  return contract
}

export function formatCanonicalAst(contract) {
  if (!contract || contract.ambiguous) return 'AMBIGUOUS'
  if (contract.kind !== 'tabular_ast') {
    return `WORKFLOW(${contract.residualEntities.join(',')})`
  }
  const sel = contract.select.map(s => `${s.op}(${s.field})${s.unit ? ':' + s.unit : ''}`).join(', ')
  const wh = contract.where
    .map(w => `${w.field} ${w.cmp} ${w.param ? '$' + w.param : JSON.stringify(w.value)}`)
    .join(` ${contract.whereLogic.toUpperCase()} `)
  const gb = contract.groupBy.length ? ` GROUP BY ${contract.groupBy.join(',')}` : ''
  const lim = contract.limit !== null ? ` LIMIT ${contract.limit}` : ''
  return `SELECT ${sel || '*'}${wh ? ' WHERE ' + wh : ''}${gb}${lim}`
}

export function pickMostGroundedContract(a, b) {
  if (!a) return b
  if (!b) return a
  if (a.ambiguous !== b.ambiguous) return a.ambiguous ? b : a
  if (a.where.length !== b.where.length) return a.where.length > b.where.length ? a : b
  if (a.residualEntities.length !== b.residualEntities.length) {
    return a.residualEntities.length < b.residualEntities.length ? a : b
  }
  return a
}

// Compare a user query's compiled contract against a saved skill's compiled contract.
// Returns `{ match: false, reason }` OR `{ match: true, params }` (where `params` are runtime parameter bindings to pass into Forge!).
export function evaluateContractMatch({ queryContract, skillContract }) {
  if (!queryContract || !skillContract) return { match: false, reason: 'missing_contract' }
  if (queryContract.ambiguous || skillContract.ambiguous) return { match: false, reason: 'ambiguous_intent' }
  if (queryContract.kind !== skillContract.kind) return { match: false, reason: 'kind_mismatch' }
  if (queryContract.unit !== skillContract.unit) return { match: false, reason: 'unit_mismatch' }

  if (skillContract.kind === 'tabular_ast') {
    if (!same(queryContract.select, skillContract.select)) return { match: false, reason: 'select_role_mismatch' }
    if (!same(queryContract.groupBy, skillContract.groupBy)) return { match: false, reason: 'groupby_mismatch' }
    if (queryContract.limit !== skillContract.limit) return { match: false, reason: 'limit_mismatch' }
    if (queryContract.whereLogic !== skillContract.whereLogic) return { match: false, reason: 'where_logic_mismatch' }
    if (queryContract.where.length !== skillContract.where.length) return { match: false, reason: 'where_arity_mismatch' }

    const boundParams = {}
    const usedQueryIdx = new Set()
    for (let i = 0; i < skillContract.where.length; i++) {
      const sPred = skillContract.where[i]
      const qIdx = queryContract.where.findIndex(
        (q, idx) => !usedQueryIdx.has(idx) && q.field === sPred.field && q.cmp === sPred.cmp && q.valueType === sPred.valueType,
      )
      if (qIdx < 0) return { match: false, reason: 'where_predicate_mismatch' }
      usedQueryIdx.add(qIdx)
      const qPred = queryContract.where[qIdx]
      if (sPred.param) {
        boundParams[sPred.param] = qPred.rawValue ?? qPred.value
      } else if (!same(qPred.value, sPred.value)) {
        return { match: false, reason: 'bound_constant_mismatch' }
      }
    }

    if (!same(queryContract.residualEntities, skillContract.residualEntities)) {
      return { match: false, reason: 'residual_entity_mismatch' }
    }

    return {
      match: true,
      params: Object.keys(boundParams).length ? boundParams : undefined,
    }
  }

  // Domain workflow (`kind === 'domain_workflow'`):
  const skillEntitySet = new Set(skillContract.residualEntities)
  for (const qEnt of queryContract.residualEntities) {
    const stemFound =
      skillEntitySet.has(qEnt) ||
      [...skillEntitySet].some(sEnt => qEnt.length >= 4 && sEnt.length >= 4 && (qEnt.startsWith(sEnt) || sEnt.startsWith(qEnt)))
    if (!stemFound) return { match: false, reason: 'novel_entity_in_query' }
  }
  return { match: true, params: undefined }
}
