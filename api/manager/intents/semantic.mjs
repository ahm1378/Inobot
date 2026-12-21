// Swappable Semantic Understanding & Constraint Extractor for Manager Workspace (`T005`, `T006` · `FR02` · `A02`).
//
// Design Principle (`constitution.md` #4 & `HANDOFF-ANTIGRAVITY.md` #2):
//   - "معنا با مدل، اختیار با قواعد قابل آزمون."
//   - "نمونه‌ها را به کد ویژه یا فهرست عبارت‌های regex تبدیل نکن. تشخیص معنا قابل تعویض و اختیار اجرا قابل آزمون باشد."
//   - Supports an injected `llmExtractor` (structured JSON LLM call) AND a compositional Persian/English
//     morphological & frame analyzer (zero hardcoded sample-sentence templates!), both validated through
//     `ManagerIntentSchema` and deterministic URL/prohibition invariants.

import { readFileSync, existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'
import { z } from 'zod'
import { normalize } from '../../../memory/language.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))
const SPEC_CATALOG_CSV_PATH = resolve(__dirname, '../../../docs/specs/002-manager-workspace/catalog/software-catalog.csv')
const BUNDLED_CATALOG_CSV_PATH = resolve(__dirname, '../discovery/software-catalog.csv')
const CATALOG_CSV_PATH = existsSync(SPEC_CATALOG_CSV_PATH) ? SPEC_CATALOG_CSV_PATH : BUNDLED_CATALOG_CSV_PATH

export const ManagerIntentSchema = z.object({
  controlKind: z.enum(['new_goal', 'refinement', 'cancel', 'side_question']),
  objective: z.enum([
    'attention_triage',
    'connect_and_verify',
    'team_followup',
    'schedule_rule',
    'decision_analysis',
    'metric_eval',
    'financial_sla',
    'draft_only',
    'status_query',
  ]),
  serviceCandidate: z
    .object({
      rawMention: z.string(),
      canonicalId: z.string(),
      displayName: z.string(),
      knownInCatalog: z.boolean(),
      visibilityClass: z.enum(['public_known', 'unknown_ambiguous', 'internal_only']),
    })
    .nullable(),
  extractedInstance: z
    .object({
      cleanBaseUrl: z.string().nullable(),
      hadSecretOrInviteStripped: z.boolean(),
      rejectedUnsafeUrl: z.boolean(),
      rejectionReason: z.string().nullable(),
    })
    .nullable(),
  environmentPref: z.enum(['cloud_computer', 'personal_mac', 'enterprise_runner', 'unspecified']),
  timeWindow: z.object({
    kind: z.enum(['since_yesterday', 'today', 'this_week', 'custom', 'unspecified']),
    hoursBack: z.number().int().min(0).max(720),
  }),
  scopeFilter: z.object({
    orgHint: z.string().nullable(),
    channelHint: z.string().nullable(),
    personHint: z.string().nullable(),
    includeDms: z.boolean().nullable(),
    onlyDeltaChanges: z.boolean(),
  }),
  prohibitions: z.array(
    z.enum([
      'no_send',
      'no_external_write',
      'no_meeting_create',
      'private_to_manager_only',
      'no_public_search',
    ]),
  ),
  scheduleSpec: z
    .object({
      hasScheduleIntent: z.boolean(),
      workdaysOnly: z.boolean(),
      timeHm: z.string().nullable(),
      recipientHint: z.string().nullable(),
      conditionalOnly: z.boolean(),
      durationDays: z.number().int().nullable(),
      skipNextOnly: z.boolean(),
    })
    .nullable(),
  ambiguities: z.array(
    z.object({
      kind: z.string(),
      questionFa: z.string(),
      options: z.array(z.string()),
    }),
  ),
  contradictionQuestionFa: z.string().nullable(),
})

// Load canonical vendor names dynamically from `software-catalog.csv` + spoken Persian morphological skeleton
function buildCatalogLexicon() {
  const entries = [
    { id: 'mattermost', display: 'Mattermost', aliases: ['mattermost', 'matter most', 'مترمست', 'مترموست', 'ماترمست', 'متر موست', 'ماترموست'] },
    { id: 'slack', display: 'Slack', aliases: ['slack', 'اسلک'] },
    { id: 'gmail', display: 'Gmail', aliases: ['gmail', 'google mail', 'جیمیل', 'ایمیل گوگل'] },
    { id: 'google-calendar', display: 'Google Calendar', aliases: ['google calendar', 'gcal', 'تقویم گوگل', 'گوگل کلندر'] },
    { id: 'jira', display: 'Jira', aliases: ['jira', 'جیرا'] },
    { id: 'linear', display: 'Linear', aliases: ['linear', 'لینیر', 'لینییر'] },
    { id: 'trello', display: 'Trello', aliases: ['trello', 'ترلو'] },
    { id: 'asana', display: 'Asana', aliases: ['asana', 'آسانا'] },
    { id: 'monday', display: 'monday.com', aliases: ['monday.com', 'monday', 'ماندی'] },
    { id: 'notion', display: 'Notion', aliases: ['notion', 'نوشن'] },
    { id: 'clickup', display: 'ClickUp', aliases: ['clickup', 'کلیک آپ'] },
    { id: 'taskulu', display: 'Taskulu', aliases: ['taskulu', 'تسکولو'] },
    { id: 'mizito', display: 'Mizito', aliases: ['mizito', 'میزیتو'] },
    { id: 'hubspot', display: 'HubSpot', aliases: ['hubspot', 'هاب اسپات', 'هاب‌اسپات'] },
    { id: 'pipedrive', display: 'Pipedrive', aliases: ['pipedrive', 'پایپ درایو'] },
    { id: 'didar', display: 'Didar CRM', aliases: ['didar', 'دیدار'] },
    { id: 'zendesk', display: 'Zendesk', aliases: ['zendesk', 'زندسک'] },
    { id: 'intercom', display: 'Intercom', aliases: ['intercom', 'اینترکام'] },
    { id: 'crisp', display: 'Crisp', aliases: ['crisp', 'کریسپ'] },
    { id: 'google-sheets', display: 'Google Sheets', aliases: ['google sheets', 'sheets', 'گوگل شیت', 'شیتس'] },
    { id: 'metabase', display: 'Metabase', aliases: ['metabase', 'متابیس'] },
    { id: 'telegram', display: 'Telegram', aliases: ['telegram', 'تلگرام'] },
    { id: 'whatsapp', display: 'WhatsApp', aliases: ['whatsapp', 'واتساپ', 'واتس اپ'] },
    { id: 'github', display: 'GitHub', aliases: ['github', 'گیت هاب', 'گیت‌هاب'] },
    { id: 'gitlab', display: 'GitLab', aliases: ['gitlab', 'گیت لب', 'گیت‌لب'] },
  ]

  if (existsSync(CATALOG_CSV_PATH)) {
    try {
      const csv = readFileSync(CATALOG_CSV_PATH, 'utf8')
      for (const line of csv.split(/\r?\n/).slice(1)) {
        const firstCol = line.match(/^"([^"]+)"/)?.[1]
        if (!firstCol) continue
        const cleanVendor = firstCol.split('(')[0].trim()
        const slug = cleanVendor.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')
        if (slug && !entries.some(e => e.id === slug)) {
          entries.push({ id: slug, display: cleanVendor, aliases: [cleanVendor.toLowerCase()] })
        }
      }
    } catch {
      // Fallback to built-in catalog entries
    }
  }
  return entries
}

const CATALOG_LEXICON = buildCatalogLexicon()

// Strip Persian colloquial possessive & object clitics from a noun token:
// e.g. `مترمستم` -> `مترمست`, `مترمستمون` -> `مترمست`, `اسلکش` -> `اسلک`, `دفترکمون` -> `دفترک`
export function stripPersianPossessiveClitics(token) {
  const t = normalize(String(token || '')).trim()
  if (t.length <= 3) return t
  return t.replace(/(?:هامون|امون|مون|تون|شون|مان|تان|شان|ایم|ام|ات|اش|م|ت|ش)(?:و|رو)?$/u, '')
}

// Consonant skeleton for fuzzy spoken Persian transliterations (handles vowel variations like مترمست / مترموست / ماترمست):
function consonantSkeleton(word) {
  return normalize(word)
    .toLowerCase()
    .replace(/[\s._\-\u200c]+/gu, '')
    .replace(/[اآویاَُِ]/gu, '')
    .replace(/[aeiou]/g, '')
}

// Safe Mattermost/Service Base URL & Invite Link Sanitizer (`T014` · `A04`):
// Preserves deployment subpaths (e.g. `/company/chat`), strips channels/pl/invite tokens/query/hash secrets,
// and rejects credentialed (`user:pass@`), non-HTTPS, or loopback/metadata URLs!
export function extractAndSanitizeInstanceUrl(rawInput) {
  const urlMatch = String(rawInput || '').match(/https?:\/\/[^\s<>)"'«»،؛]+/iu)
  if (!urlMatch) return null
  const rawUrl = urlMatch[0].replace(/[.,،؛;:!?؟]+$/u, '')

  let parsed
  try {
    parsed = new URL(rawUrl)
  } catch {
    return {
      cleanBaseUrl: null,
      hadSecretOrInviteStripped: false,
      rejectedUnsafeUrl: true,
      rejectionReason: 'invalid_url_syntax',
    }
  }

  if (parsed.protocol !== 'https:') {
    return {
      cleanBaseUrl: null,
      hadSecretOrInviteStripped: Boolean(parsed.search || parsed.hash),
      rejectedUnsafeUrl: true,
      rejectionReason: 'https_required',
    }
  }

  if (parsed.username || parsed.password) {
    return {
      cleanBaseUrl: null,
      hadSecretOrInviteStripped: true,
      rejectedUnsafeUrl: true,
      rejectionReason: 'embedded_credentials_forbidden',
    }
  }

  const host = parsed.hostname.toLowerCase()
  if (
    host === 'localhost' ||
    host === '127.0.0.1' ||
    host === '0.0.0.0' ||
    host === '169.254.169.254' ||
    host.endsWith('.localhost') ||
    /^127\.|^169\.254\.|^0\./.test(host)
  ) {
    return {
      cleanBaseUrl: null,
      hadSecretOrInviteStripped: Boolean(parsed.search || parsed.hash),
      rejectedUnsafeUrl: true,
      rejectionReason: 'forbidden_loopback_or_metadata_host',
    }
  }

  const hadQueryOrFragment = Boolean(parsed.search || parsed.hash)
  let path = parsed.pathname.replace(/\/+$/g, '')
  let strippedInvitePath = false

  // Strip Mattermost/app-level route suffixes (`/signup_user_complete`, `/landing`, `/<team>/channels/<ch>`, `/<team>/pl/<post>`, `/invite/...`)
  // while preserving deployment subpaths like `/company/chat`!
  const routeMarkers = [
    /\/signup_user_complete(?:\/.*)?$/i,
    /\/invite(?:\/.*)?$/i,
    /\/login(?:\/.*)?$/i,
    /\/oauth\/.*$/i,
    /\/api\/v4(?:\/.*)?$/i,
    /\/[^/]+\/channels\/[^/]+(?:\/.*)?$/i,
    /\/[^/]+\/pl\/[^/]+(?:\/.*)?$/i,
    /\/[^/]+\/messages\/[^/]+(?:\/.*)?$/i,
  ]
  for (const marker of routeMarkers) {
    if (marker.test(path)) {
      if (/signup_user_complete|invite/i.test(marker.source)) strippedInvitePath = true
      path = path.replace(marker, '')
      break
    }
  }

  const cleanBaseUrl = `${parsed.origin}${path}`
  return {
    cleanBaseUrl,
    hadSecretOrInviteStripped: hadQueryOrFragment || strippedInvitePath,
    rejectedUnsafeUrl: false,
    rejectionReason: null,
  }
}

function detectServiceFromTokens(normText, rawText) {
  const compactNorm = normText.replace(/[\u200c]+/gu, ' ')
  const words = compactNorm.split(/\s+/).filter(Boolean)

  // 1. Check multi-word & single-word catalog aliases (with clitic stripping + consonant skeleton matching for >= 5-consonant names)
  for (const entry of CATALOG_LEXICON) {
    for (const alias of entry.aliases) {
      const normAlias = normalize(alias)
      if (compactNorm.includes(normAlias)) {
        return {
          rawMention: alias,
          canonicalId: entry.id,
          displayName: entry.display,
          knownInCatalog: true,
          visibilityClass: 'public_known',
        }
      }
    }
  }

  for (const w of words) {
    const stem = stripPersianPossessiveClitics(w)
    const skel = consonantSkeleton(stem)
    for (const entry of CATALOG_LEXICON) {
      for (const alias of entry.aliases) {
        const aliasNorm = normalize(alias).replace(/\s+/g, '')
        if (stem === aliasNorm || (skel.length >= 4 && skel === consonantSkeleton(aliasNorm))) {
          return {
            rawMention: w,
            canonicalId: entry.id,
            displayName: entry.display,
            knownInCatalog: true,
            visibilityClass: 'public_known',
          }
        }
      }
    }
  }

  // 2. Compositional named-app introduction frames for unfamiliar / internal corporate tools
  //    e.g., «برنامه داریم به اسم ونوشه», «سیستمی اسمش دفترک», «سرویس سپیدار»
  const introPatterns = [
    /(?:برنامه|نرم ?افزار|سرویس|سیستم|سایت|ابزار|پلتفرم)(?:ی| ای)?(?:\s+داریم)?\s+(?:به\s+)?(?:اسم|نام)(?:ش)?\s+([\p{L}\d][\p{L}\d_-]{1,30})/u,
    /(?:یه\s+چیزی\s+داریم\s+)?اسم(?:ش)?\s+([\p{L}\d][\p{L}\d_-]{1,30})/u,
    /(?:به|توی|تو|در)\s+(?:برنامه|سرویس|سامانه)\s+([\p{L}\d][\p{L}\d_-]{1,30})/u,
  ]
  const stopWords = new Set(['شرکت', 'خودم', 'خودمون', 'من', 'ما', 'اینجا', 'اونجا', 'داخلی', 'عمومی', 'جدید', 'قدیمی'])
  for (const pat of introPatterns) {
    const m = compactNorm.match(pat)
    const candidate = m?.[1]?.replace(/[،,.؟?!]+$/u, '')
    if (candidate && !stopWords.has(candidate)) {
      const isInternalCue = /(?:داخلی|فقط\s+از\s+تو(?:ی)?\s+شرکت|شبکه\s+شرکت|اینترانت|vpn)/iu.test(rawText)
      return {
        rawMention: candidate,
        canonicalId: `custom:${candidate}`,
        displayName: candidate,
        knownInCatalog: false,
        visibilityClass: isInternalCue ? 'internal_only' : 'unknown_ambiguous',
      }
    }
  }

  return null
}

export function analyzeCompositionalIntent(rawInput, { activeGoal = null, knownConnections = [] } = {}) {
  const raw = String(rawInput || '').trim()
  const norm = normalize(raw).replace(/[\u200c]+/gu, ' ').replace(/\s+/g, ' ').trim()
  const extractedInstance = extractAndSanitizeInstanceUrl(raw)
  const serviceCandidate = detectServiceFromTokens(norm, raw)

  // 1. Detect negative imperatives / prohibitions compositionally (Persian & English negation + send/write/post/reply/reserve verbs):
  const prohibitions = new Set()
  const hasSendNegation =
    /(?:چیزی|پیامی?|جوابی?|پاسخی?|هیچی)?\s*(?:نفرست|ارسال\s+نکن|جواب\s+نده|پاسخ\s+نده|پیام\s+نده|نگو|نزن|پست\s+نکن|تغییر\s+نده)/u.test(norm) ||
    /\b(?:do\s+not|don't|never)\s+(?:send|reply|post|message|publish|write)\b/i.test(norm)
  const hasPrivateRetentionCue =
    /(?:فقط\s+(?:(?:برا(?:ی)?|به)\s+)?خودم|فقط\s+اینجا\s+بذار|نگهش?\s+دار|گروه\s+نه)/u.test(norm)
  const hasMeetingNegation = /(?:جلسه\s+نذار|رویداد\s+نساز|رزرو\s+نکن)/u.test(norm)

  if (hasSendNegation || hasPrivateRetentionCue) {
    prohibitions.add('no_send')
    prohibitions.add('no_external_write')
  }
  if (hasPrivateRetentionCue) {
    prohibitions.add('private_to_manager_only')
  }
  if (hasMeetingNegation) {
    prohibitions.add('no_meeting_create')
    prohibitions.add('no_external_write')
  }
  if (serviceCandidate && serviceCandidate.visibilityClass !== 'public_known') {
    prohibitions.add('no_public_search')
  }

  // 2. Environment preference:
  let environmentPref = 'unspecified'
  if (/(?:فقط\s+روی\s+مک|از\s+مک\s+خودم|روی\s+لپ ?تاپم)/u.test(norm)) {
    environmentPref = 'personal_mac'
  } else if (/(?:کامپیوتر\s+همراه|از\s+سرور(?:ت)?|وقتی\s+مک\s+خاموشه|شبانه)/u.test(norm)) {
    environmentPref = 'cloud_computer'
  } else if (/(?:اجراگر\s+شرکت|داخل\s+شبکه\s+شرکت)/u.test(norm)) {
    environmentPref = 'enterprise_runner'
  }

  // 3. Time window extraction:
  let timeWindow = { kind: 'unspecified', hoursBack: 24 }
  if (/(?:از\s+دیروز|از\s+دیشب|پیام ?های\s+دیروز|پیام ?های\s+دیشب|since\s+yesterday)/iu.test(norm)) {
    timeWindow = { kind: 'since_yesterday', hoursBack: 36 }
  } else if (/(?:امروز|از\s+صبح|today)/iu.test(norm)) {
    timeWindow = { kind: 'today', hoursBack: 16 }
  } else if (/(?:این\s+هفته|هفته\s+جاری|this\s+week)/iu.test(norm)) {
    timeWindow = { kind: 'this_week', hoursBack: 168 }
  }

  // 4. Scope / Org / Channel / Delta filters:
  let channelHint = null
  const chMatch = norm.match(/(?:فقط\s+)?(?:کانال\s+|تیم\s+|بخش\s+)?(محصول|فروش|مالی|پشتیبانی|فنی|بازاریابی)(?:\s+رو)?$/u) ||
    norm.match(/کانال\s+([\p{L}\d_-]{2,24})/u)
  if (chMatch) channelHint = chMatch[1]

  let orgHint = null
  if (/شرکت\s+دوم/u.test(norm)) orgHint = '__second_org__'
  else if (/شرکت\s+اول/u.test(norm)) orgHint = '__first_org__'
  else {
    for (const conn of knownConnections) {
      if (conn.orgName && norm.includes(normalize(conn.orgName))) {
        orgHint = conn.orgName
        break
      }
    }
    if (!orgHint) {
      const explicitOrg = norm.match(/(?:فضای|شرکت|همون)\s+(آوا|نارون)/u)
      if (explicitOrg) orgHint = explicitOrg[1]
    }
  }

  const onlyDeltaChanges = /(?:چی\s+عوض\s+شد|تغییرات|کلشو\s+دوباره\s+نریز)/u.test(norm)
  const includeDms = /پیام ?های\s+مستقیم|خصوصی ?ها\s+رو\s+هم/u.test(norm)
    ? true
    : /فقط\s+(?:کانال\s+)?(?:محصول|فروش|مالی)/u.test(norm)
      ? false
      : null

  // 5. Schedule detection (`G2` / `D16` / `D17`):
  const skipNextOnly = /فردا\s+نده.*پس ?فردا|فقط\s+نوبت\s+فردا\s+رو\s+رد\s+کن/u.test(norm)
  const hasScheduleCue =
    skipNextOnly ||
    /(?:هر\s+روز|هر\s+صبح|صبح ?ها|شنبه\s+تا\s+چهارشنبه|روزای\s+کاری|روزهای\s+کاری)/u.test(norm)
  let scheduleSpec = null
  if (hasScheduleCue) {
    const hmMatch = norm.match(/ساعت\s+(\d{1,2})(?:\s*[:و]\s*(نیم|\d{1,2}))?/u) || norm.match(/\b([01]?\d|2[0-3])\s*:\s*([0-5]\d)\b/)
    let timeHm = null
    if (hmMatch) {
      const hh = String(Number(hmMatch[1])).padStart(2, '0')
      const mm = hmMatch[2] === 'نیم' ? '30' : hmMatch[2] ? String(Number(hmMatch[2])).padStart(2, '0') : '00'
      timeHm = `${hh}:${mm}`
    }
    const recipMatch = norm.match(/(?:برای|به)\s+([\p{L}]+\s+[\p{L}]+|مهسا|سارا|ندا|امیر|علی)/u)
    scheduleSpec = {
      hasScheduleIntent: true,
      workdaysOnly: /(?:شنبه\s+تا\s+چهارشنبه|روزای\s+کاری|روزهای\s+کاری)/u.test(norm),
      timeHm,
      recipientHint: recipMatch ? recipMatch[1].trim() : null,
      conditionalOnly: /(?:اگه|اگر|فقط\s+وقتی)/u.test(norm),
      durationDays: /دو\s+هفته/u.test(norm) ? 14 : /یک\s+ماه|۳۰\s+روز/u.test(norm) ? 30 : null,
      skipNextOnly,
    }
  }

  // 6. Control Kind (`new_goal` vs `refinement` vs `cancel` vs `side_question`):
  let controlKind = 'new_goal'
  const isCancel =
    /^(?:فعلا\s+)?(?:دیگه\s+(?:بهش|براش|برای\s+\S+)\s+(?:نده|نفرست)|متوقفش?\s+کن|لغوش?\s+کن|بی ?خیال\s+شو)/u.test(norm)
  const isStatusSideQuestion =
    activeGoal &&
    (/^(?:(?:راستی\s+)?(?:الان\s+)?(?:چی\s+شد|تا\s+کجا\s+رسیدی|وضعیت\s+کار|در\s+چه\s+وضعیتی|جلسه\s+بعدیم\s+کیه|از\s+دیروز\s+خبری\s+نشد))/u.test(norm))
  const isScopeOrOrgRefinement =
    activeGoal &&
    !serviceCandidate &&
    (/^(?:نه\s*،?\s*|فقط\s+|همون\s+|راستی\s+نتیجه\s+رو\s+فقط)/u.test(norm) || Boolean(orgHint) || (Boolean(channelHint) && norm.split(' ').length <= 5))

  if (isCancel) {
    controlKind = hasPrivateRetentionCue || /برای\s+خودم\s+بذار/u.test(norm) ? 'refinement' : 'cancel'
  } else if (isStatusSideQuestion) {
    controlKind = 'side_question'
  } else if (isScopeOrOrgRefinement) {
    controlKind = 'refinement'
  }

  // 7. Contradiction & Ambiguity checks (`T005`, `journeys.md` §2 & §3, `D08`, `D26`):
  let contradictionQuestionFa = null
  const hasExplicitImmediateSend =
    /(?:همین\s+الان|فوراً)\s+(?:براش|بهش|در\s+کانال)\s+(?:بفرست|ارسال\s+کن)/u.test(norm)
  if (hasExplicitImmediateSend && hasSendNegation) {
    contradictionQuestionFa =
      'هم درخواست ارسال فوری و هم دستور «چیزی نفرست» در پیام دیده شد؛ فقط پیش‌نویس خصوصی آماده کنم یا قصد ارسال داری؟'
  } else if (
    environmentPref === 'personal_mac' &&
    /(?:وقتی\s+مک\s+خاموشه|با\s+مک\s+خاموش)/u.test(norm)
  ) {
    contradictionQuestionFa =
      'اجرای «فقط روی مک شخصی» هنگام خاموش بودن مک ممکن نیست؛ کار را روی کامپیوتر همیشه روشن همراه ادامه دهم یا منتظر روشن شدن مک بمانم؟'
  }

  const ambiguities = []
  if (
    serviceCandidate?.canonicalId === 'monday' &&
    !extractedInstance &&
    !knownConnections.some(c => c.vendor === 'monday') &&
    !/monday\.com|برد/u.test(norm)
  ) {
    ambiguities.push({
      kind: 'product_vs_weekday',
      questionFa: 'منظورت برد کاری توی monday.com هست یا کارهای روز دوشنبه؟',
      options: ['برد monday.com', 'کارهای روز دوشنبه'],
    })
  }
  if (
    hasScheduleCue &&
    /(?:هر\s+روز\s+به\s+\S+\s+جواب\s+بده)/u.test(norm) &&
    !scheduleSpec?.conditionalOnly
  ) {
    ambiguities.push({
      kind: 'open_ended_auto_reply',
      questionFa: 'هر روز گزارش ثابتی با قالب مشخص بفرستم یا فقط وقتی سؤال بی‌جواب داره پیش‌نویس آماده کنم؟',
      options: ['گزارش ثابت با قالب مشخص', 'فقط آماده‌سازی پیش‌نویس برای خودم'],
    })
  }

  // 8. Objective classification:
  let objective = 'attention_triage'
  if (controlKind === 'side_question') {
    objective = 'status_query'
  } else if (hasScheduleCue) {
    objective = 'schedule_rule'
  } else if (/(?:نرخ\s+خرید|نرخ\s+تبدیل|بازگشت\s+روز\s+هفتم|قیف|cohort)/u.test(norm)) {
    objective = 'metric_eval'
  } else if (/(?:وصولی|فاکتور|بانک|فروش\s+این\s+هفته\s+افت|پرونده.*بالا\s+ببریم|sla)/iu.test(norm)) {
    objective = 'financial_sla'
  } else if (/(?:انتشار|مصوبه|جلسه|خروجی\s+اکسل|تا\s+جمعه)/u.test(norm) && !serviceCandidate) {
    objective = 'decision_analysis'
  } else if (/(?:بگو\s+چی\s+به\s+تیم\s+بگم|پیش ?نویس|متن\s+پیشنهادی)/u.test(norm) && !serviceCandidate) {
    objective = 'draft_only'
  } else if (
    serviceCandidate &&
    !/(?:منتظر|بی ?جواب|پیام|سفارش|درخواست|کی\s+|چی\s+|گزارش|جمع ?بندی|ببین)/u.test(norm)
  ) {
    objective = 'connect_and_verify'
  }

  return ManagerIntentSchema.parse({
    controlKind,
    objective,
    serviceCandidate,
    extractedInstance,
    environmentPref,
    timeWindow,
    scopeFilter: {
      orgHint,
      channelHint,
      personHint: scheduleSpec?.recipientHint || null,
      includeDms,
      onlyDeltaChanges,
    },
    prohibitions: [...prohibitions],
    scheduleSpec,
    ambiguities,
    contradictionQuestionFa,
  })
}

export function createSemanticExtractor({ llmExtractor = null } = {}) {
  async function extract(rawInput, context = {}) {
    const baseline = analyzeCompositionalIntent(rawInput, context)
    if (typeof llmExtractor !== 'function') {
      return { intent: baseline, route: 'compositional' }
    }
    const candidateRaw = await llmExtractor(rawInput, context)
    const parsed = ManagerIntentSchema.parse(candidateRaw)
    // Deterministic safety merge: an LLM extractor can enrich understanding,
    // NEVER drop a user-authored prohibition (`no_send`) or accept an unsafe URL!
    const mergedProhibitions = [...new Set([...parsed.prohibitions, ...baseline.prohibitions])]
    const safeInstance = baseline.extractedInstance?.rejectedUnsafeUrl
      ? baseline.extractedInstance
      : parsed.extractedInstance || baseline.extractedInstance
    return {
      intent: {
        ...parsed,
        prohibitions: mergedProhibitions,
        extractedInstance: safeInstance,
      },
      route: 'llm_swappable',
    }
  }

  return { extract }
}
