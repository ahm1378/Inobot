/**
 * Span-Preserving Persian, Colloquial, Finglish & Mixed-Script Utterance Analyzer (`T020`).
 *
 * Separates:
 *   1. `quotedSpans` (`«...»`, `"..."`, `“...”`, `> ...`, ```...```) -> strictly `data_only`, never executable goals
 *   2. `clauses` with polarity (`affirmative`, `prohibition`, `question`, `conditional`) and exact `[start, end)` offsets
 *   3. `affirmativeText` (user's non-quoted, non-negated intent) vs `prohibitionClauses` (scoped constraints)
 */

const DIGIT_MAP = new Map([
  ['۰', '0'], ['۱', '1'], ['۲', '2'], ['۳', '3'], ['۴', '4'],
  ['۵', '5'], ['۶', '6'], ['۷', '7'], ['۸', '8'], ['۹', '9'],
  ['٠', '0'], ['١', '1'], ['٢', '2'], ['٣', '3'], ['٤', '4'],
  ['٥', '5'], ['٦', '6'], ['٧', '7'], ['٨', '8'], ['٩', '9'],
])

const CHAR_EQUIV = new Map([
  ['ي', 'ی'], ['ى', 'ی'], ['ئ', 'ی'],
  ['ك', 'ک'], ['ة', 'ه'], ['ؤ', 'و'],
  ['أ', 'ا'], ['إ', 'ا'], ['ٱ', 'ا'],
  ['ı', 'i'], ['İ', 'i'], // Turkish dotless i (`zıp` -> `zip`, `D06`)
  ['’', "'"], ['‘', "'"],
])

const FINGLISH_AND_COLLOQUIAL_LEXICON = [
  [/\bpr[ou]mpt\b|پرومپت/giu, 'پرامپت'],
  [/\bprinter\b/giu, 'پرینتر'],
  [/\blaptop\b|لب\s*تاب|لپتاپ/giu, 'لپ‌تاپ'],
  [/\bz[iı]p\b|زیپ/giu, 'zip'],
  [/\bemail\b/giu, 'ایمیل'],
  [/\bgmail\b/giu, 'جیمیل'],
  [/\bmattermost\b|مترموست|ماترمست|ماترموست/giu, 'مترمست'],
  [/\bantigravity\b|انتی\s*گراویتی|آنتی\s*گراویتی|انتی\s*گرویتی|آنتی\s*گرویتی/giu, 'آنتی‌گرویتی'],
  [/\bdeploy\b/giu, 'دیپلوی'],
  [/\bcancel\b|کنسل/giu, 'لغو'],
  [/نمی\s*خوام|نمی\s*خواهم/gu, 'نمی‌خوام'],
  [/می\s*خوام|می\s*خواهم/gu, 'می‌خوام'],
  [/پیداش\s+نمی\s*کنه/gu, 'پیداش نمی‌کنه'],
]

/**
 * Character-by-character normalization preserving exact `[start, end)` mapping into `rawText`.
 */
export function normalizeWithSpanMap(rawText) {
  const src = String(rawText ?? '')
  let normalized = ''
  const indexMap = [] // normalized char idx -> original char idx

  let prevSpace = true
  for (let i = 0; i < src.length; i++) {
    const ch = src[i]
    if (ch === '\u0640' || (ch >= '\u064b' && ch <= '\u065f')) continue // Tatweel / diacritics
    if (ch === '\u200c' || /\s/u.test(ch)) {
      if (!prevSpace) {
        normalized += ' '
        indexMap.push(i)
        prevSpace = true
      }
      continue
    }
    prevSpace = false
    const mapped = DIGIT_MAP.get(ch) ?? CHAR_EQUIV.get(ch) ?? ch
    normalized += mapped
    indexMap.push(i)
  }

  if (normalized.endsWith(' ')) {
    normalized = normalized.slice(0, -1)
    indexMap.pop()
  }

  let canonical = normalized
  for (const [rx, repl] of FINGLISH_AND_COLLOQUIAL_LEXICON) {
    canonical = canonical.replace(rx, repl)
  }

  return {
    raw: src,
    normalized,
    canonical,
    indexMap,
    toOriginalSpan(normStart, normEnd) {
      if (!indexMap.length) return [0, 0]
      const s = indexMap[Math.max(0, Math.min(normStart, indexMap.length - 1))] ?? 0
      const e = (indexMap[Math.max(0, Math.min(normEnd - 1, indexMap.length - 1))] ?? s) + 1
      return [s, e]
    },
  }
}

/**
 * Extracts quoted / fenced spans (`«...»`, `"..."`, `“...”`, `> ...`, ```...```) as `data_only`
 * and returns `outerText` with quoted regions replaced by neutral placeholders so inner imperatives never trigger execution.
 */
export function extractQuotedAndOuterText(rawText) {
  const src = String(rawText ?? '')
  const quotedSpans = []
  const patterns = [
    /```[\s\S]*?```/gu,
    /^[ \t]*>[^\r\n]*/gmu,
    /«([^»\r\n]{1,600})»/gu,
    /“([^”\r\n]{1,600})”/gu,
    /"([^"\r\n]{1,600})"/gu,
  ]

  const intervals = []
  const overlaps = (s, e) => intervals.some(([a, b]) => s < b && e > a)

  for (const rx of patterns) {
    for (const m of src.matchAll(rx)) {
      const start = m.index
      const end = start + m[0].length
      if (overlaps(start, end)) continue
      intervals.push([start, end])
      quotedSpans.push({
        raw: m[0],
        innerText: (m[1] ?? m[0]).trim(),
        start,
        end,
        role: 'data_only',
      })
    }
  }

  intervals.sort((a, b) => a[0] - b[0])
  quotedSpans.sort((a, b) => a.start - b.start)

  let outerText = ''
  let cursor = 0
  for (const [s, e] of intervals) {
    outerText += src.slice(cursor, s) + ' [نقل‌قول] '
    cursor = e
  }
  outerText += src.slice(cursor)

  return { quotedSpans, outerText }
}

const PROHIBITION_CUE_RE =
  /(?:(?<![\p{L}])(?:نکن|نفرست|نساز|نگیر|نخر|نده|ننویس|نگو|نذار|نرو|نشو|نسپار|نخوان|نخون|نیار|نیاور)(?![\p{L}])|(?:منتشر|ارسال|پست|ایمیل(?:ش)?|دیپلوی|استقرار|لغو|حذف|پاک|تغییر|اجرا|واگذار|ثبت|رزرو|پرداخت|شروع)\s+نکن|نمی‌?خوام(?:\s+(?:بخرم|بگیرم|اجرا|بسازی|بفرستی))?|(?:فعلاً?\s+)?دست\s+نزن|بی‌?خیال\s+\S+|قرار\s+شد\s+نفرستی|(?:سرور|شرکتی|موبایل|ایمیل|گروه)\s+نه(?=$|\s|[،.؛])|\b(?:do\s+not|don't|never|no\s+publish|no\s+send|do\s+not\s+deploy|without\s+sending)\b)/iu

const TROUBLESHOOT_CUE_RE =
  /(?:پیدا(?:ش)?\s+نمی[\s‌]?کنه|تو(?:ی)?\s+لیست\s+(?:دستگاه[\s‌]?ها|دیوایس[\s‌]?ها)?\s*(?:نیست|بالا\s+نمی[\s‌]?آد|نمیاد)|نمی[\s‌]?بینتش|شناسایی\s+نمی[\s‌]?شه|وصل\s+نمی[\s‌]?شه|کار\s+نمی[\s‌]?کنه|روشن\s+نمی[\s‌]?شه|خراب\s+شده|قاطی\s+کرده|باز\s+نمی[\s‌]?شه|بالا\s+نمی[\s‌]?آد|ارور\s+می[\s‌]?ده|خطا\s+می[\s‌]?ده|چرا\s+این\s+(?:باگ|خطا|مشکل)|عیب[\s‌]?یابی|\b(?:not\s+found|not\s+showing|won't\s+connect|troubleshooting)\b)/iu

const EXPLANATION_CUE_RE =
  /(?:یعنی\s+چی(?:ه)?|منظورش\s+چیه|فقط\s+(?:توضیح\s+بده|بگو\s+چطور|بگو|روش\s+\S+\s+رو\s+توضیح\s+بده|فرق\s+\S+\s+چیه)|چرا\s+.*پیش\s+میاد|فرق\s+(?:گارانتی|نسخه|مدل)\S*\s+چیه|(?:چطور|چگونه|چجوری)\s+.*(?:لغو|پیگیری|پس\s+بدم|ثبت)\s+کنم|\b(?:what\s+does\s+.*mean|explain\s+only|how\s+do\s+i)\b)/iu

const AUTHORING_CUE_RE =
  /(?:(?:یه|یک)?\s*(?:متن|پرامپت|نامه|پیام|ایمیل|کپشن|شوخی|پیش[\s‌]?نویس)(?:ِ|\s+کوتاه|\s+طنز|\s+رسمی|\s+اداری|\s+معرفی)?\s+(?:درباره|برای|با|راجع\s+به)?[\s\S]{0,60}?(?:بنویس|بده|بساز|آماده\s+کن)|فقط\s+(?:متنش|پرامپت(?:ش)?|پیش[\s‌]?نویس)\s*(?:رو\s+)?بده)/iu

const SUMMARIZE_QUOTE_CUE_RE =
  /(?:خلاصه(?:‌ش|‌اش)?\s+کن|فقط\s+خلاصه(?:\s+می‌?خوام)?|جمع[\s‌]?بندی\s+کن|طرف\s+چی\s+خواسته)/iu

function inferProhibitionOperation(clauseNorm) {
  if (/(?:منتشر|پست)\s+نکن|جایی\s+پست\s+نکن/u.test(clauseNorm)) return 'external_publish'
  if (/(?:نفرست|ارسال\s+نکن|ایمیل(?:ش)?\s+نکن|چیزی\s+نفرست)/u.test(clauseNorm)) return 'external_send'
  if (/(?:دیپلوی|استقرار)\s+نکن|\bdo\s+not\s+deploy\b/iu.test(clauseNorm)) return 'deploy'
  if (/(?:نخر|خرید\s+نمی‌?خوام|نمی‌?خوام\s+بخرم)/u.test(clauseNorm)) return 'purchase'
  if (/(?:ماشین\s+نگیر|رزرو\s+نکن|ثبت\s+نکن)/u.test(clauseNorm)) return 'external_commit'
  if (/(?:خودت\s+لغو\s+نکن|لغو\s+نکن)/u.test(clauseNorm)) return 'external_cancel'
  if (/(?:اجرا\s+نکن|شروع\s+نکن|به\s+آنتی‌گرویتی\s+نده)/u.test(clauseNorm)) return 'execute'
  if (/(?:اسمشو\s+نیاور|نام.*نیاور)/u.test(clauseNorm)) return 'mention_term'
  return 'general_restriction'
}

export function analyzePersianUtterance(rawText) {
  const { quotedSpans, outerText } = extractQuotedAndOuterText(rawText)
  const fullMap = normalizeWithSpanMap(rawText)
  const outerMap = normalizeWithSpanMap(outerText)

  // Split outerText into clauses on Persian/Latin punctuation and contrastive/coordinating boundaries
  const rawClauses = outerText
    .split(/([،,؛;.\n؟?!]+|\s+(?:ولی|اما|فقط\s+(?=توضیح|خلاصه|بگو|پرامپت|متن)|فعلاً)(?=\s))/u)
  const clauses = []
  let offset = 0
  for (let i = 0; i < rawClauses.length; i += 2) {
    const seg = rawClauses[i] || ''
    const sep = rawClauses[i + 1] || ''
    const trimmed = seg.trim()
    if (trimmed) {
      const cMap = normalizeWithSpanMap(trimmed)
      // Distinguish equipment failure ("پیداش نمی‌کنه" / "کار نمی‌کنه") from user prohibition ("منتشر نکن" / "نفرست")!
      const isTroubleshootClause = TROUBLESHOOT_CUE_RE.test(cMap.canonical)
      const isProhibition = !isTroubleshootClause && PROHIBITION_CUE_RE.test(cMap.canonical)
      const isQuestion = /[؟?]/u.test(seg + sep) || /^(?:آیا|چرا|چطور|چگونه|کی|کِی|کجا|چند|کدوم|یعنی)/u.test(cMap.canonical)
      clauses.push({
        raw: trimmed,
        canonical: cMap.canonical,
        start: offset,
        end: offset + seg.length,
        polarity: isProhibition ? 'prohibition' : isQuestion ? 'question' : 'affirmative',
        prohibitionOperation: isProhibition ? inferProhibitionOperation(cMap.canonical) : null,
        isTroubleshootClause,
      })
    }
    offset += seg.length + sep.length
  }

  const affirmativeClauses = clauses.filter(c => c.polarity !== 'prohibition')
  const prohibitionClauses = clauses.filter(c => c.polarity === 'prohibition')
  const affirmativeText = affirmativeClauses.map(c => c.canonical).join(' ، ').trim()

  const hasTroubleshooting = clauses.some(c => c.isTroubleshootClause) || TROUBLESHOOT_CUE_RE.test(affirmativeText)
  const hasExplanation = EXPLANATION_CUE_RE.test(affirmativeText)
  const hasAuthoring = AUTHORING_CUE_RE.test(affirmativeText)
  const hasQuoteSummary = quotedSpans.length > 0 && SUMMARIZE_QUOTE_CUE_RE.test(affirmativeText)

  return {
    raw: String(rawText ?? ''),
    canonicalFull: fullMap.canonical,
    outerCanonical: outerMap.canonical,
    quotedSpans,
    clauses,
    affirmativeClauses,
    prohibitionClauses,
    affirmativeText,
    signals: {
      hasTroubleshooting,
      hasExplanation,
      hasAuthoring,
      hasQuoteSummary,
      isEphemeralThisTurnOnly: /(?:فقط\s+(?:همین|این)\s+(?:دفعه|بار|نوبت|نامه|پیام)|این\s+دفعه|امروز\s+نه|فقط\s+نوبت\s+امروز)/u.test(
        outerMap.canonical,
      ),
      isPersistentRule: /(?:از\s+(?:حالا|این\s+به\s+بعد)|همیشه|دیگه\s+.*یادت\s+نباشه)/u.test(outerMap.canonical),
    },
  }
}
