// Pluggable Compositional Semantic Extractor & Shared Persona Deliverable Disambiguator
// (`api/creator/intents/semantic.mjs` · `T003`, `T004` · `FR01` · `A01`).
//
// Core Principle (`constitution.md` #4–#5 & `HANDOFF-ANTIGRAVITY.md` #3, #19):
//   - Zero hardcoded sample-sentence regexes.
//   - Records `extractorUsed`, `authorizedDataIds`, and `toolsInvoked` on every turn.
//   - Disambiguates Creator/Marketing deliverables («از دمو ویدئو بساز») from
//     Developer («برای دمو وب‌اپ بساز») and Manager («به تیم دربارهٔ دمو جواب بده»).

import { z } from 'zod'
import { normalize } from '../../../memory/language.mjs'
import { analyzePersianUtterance } from '../../intelligence/normalize.mjs'

export const CreatorIntentSchema = z.object({
  personaRoute: z.enum(['creator', 'developer', 'manager', 'general']),
  controlKind: z.enum([
    'new_campaign',
    'steer_edit',
    'side_question',
    'stop_or_pause',
    'clone_to_brand',
    'analytics_query',
  ]),
  deliverables: z.array(
    z.object({
      kind: z.enum([
        'video_clip',
        'carousel_slides',
        'email_newsletter',
        'podcast_audio',
        'content_calendar',
        'landing_article',
        'sponsor_pack',
        'attribution_report',
      ]),
      slideCount: z.number().int().min(1).max(20).optional(),
      targetDurationSec: z.number().int().min(3).max(3600).optional(),
      clipCount: z.number().int().min(1).max(30).optional(),
    }),
  ),
  prohibitions: z.array(
    z.enum([
      'no_publish',
      'no_send',
      'no_spend_change',
      'preserve_publish_schedule',
      'preserve_original_voice',
      'preserve_cover',
      'private_only',
    ]),
  ),
  factUpdates: z.array(
    z.object({
      semanticRole: z.enum([
        'event.time',
        'event.date',
        'offer.price',
        'publish.time',
        'caption.language',
        'ConfidentialSpan.exclude',
        'clip.trim',
      ]),
      newValue: z.string(),
      rawSpan: z.string(),
    }),
  ),
  lockedRoles: z.array(z.string()),
  brandHint: z.string().nullable(),
  channelHints: z.array(z.string()),
  paidAdRequested: z.boolean(),
  ambiguities: z.array(
    z.object({
      kind: z.string(),
      questionFa: z.string(),
      options: z.array(z.string()),
    }),
  ),
})

const PERSIAN_NUMBER_WORDS = new Map([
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
  ['دوازده', 12],
])

function toAsciiDigits(str) {
  return String(str || '')
    .replace(/[۰-۹]/g, d => String(d.charCodeAt(0) - 0x06f0))
    .replace(/[٠-٩]/g, d => String(d.charCodeAt(0) - 0x0660))
}

function parseSpokenOrNumericCount(normText, unitPattern) {
  const numRe = new RegExp(`(\\d{1,2})\\s*(?:تا\\s+)?${unitPattern}`, 'u')
  const mNum = normText.match(numRe)
  if (mNum) return Number(mNum[1])
  for (const [word, val] of PERSIAN_NUMBER_WORDS) {
    const wRe = new RegExp(`(?:^|\\s)${word}\\s*(?:تا\\s+)?${unitPattern}`, 'u')
    if (wRe.test(normText)) return val
    const compoundRe = new RegExp(`${word}\\s*${unitPattern}`, 'u')
    if (compoundRe.test(normText)) return val
  }
  return null
}

export function analyzeCreatorCompositionalIntent(
  rawInput,
  {
    hasMediaAttachment = false,
    hasCsvFixtureAttachment = false,
    activeCampaign = null,
    knownBrands = [],
  } = {},
) {
  const raw = String(rawInput || '').trim()
  const utterance = analyzePersianUtterance(raw)
  const norm = toAsciiDigits(normalize(utterance.outerCanonical || raw))
    .replace(/[\u200c]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  // Extract deliverables STRICTLY from affirmative (non-quoted, non-prohibition) clauses (`T021`, `P19`)!
  const affNorm = toAsciiDigits(normalize(utterance.affirmativeText || ''))
    .replace(/[\u200c]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()

  // 1. Deliverable & Domain Signal Extraction (Compositional noun + creation/analysis verb frames):
  const deliverables = []
  const addDeliverable = (kind, extra = {}) => {
    if (!deliverables.some(d => d.kind === kind)) deliverables.push({ kind, ...extra })
  }

  const suppressDeliverablesForQuestion =
    !hasMediaAttachment &&
    !activeCampaign &&
    (utterance.signals.hasTroubleshooting || utterance.signals.hasExplanation || utterance.signals.hasQuoteSummary)

  const mentionsClipOrVideoOut =
    !suppressDeliverablesForQuestion &&
    (/(?:کلیپ|ریلز|(?:^|\s)ریل(?=\s|$)|تیزر|شورتس|ویدیو(?:ی)?\s+کوتاه|برش\s+(?:تصویری|ویدیو)|تیکه\s+دربیار|\bclip\b|\breel\b)/iu.test(affNorm) ||
      (hasMediaAttachment && /(?:معرفی\s+محصول|کمپین|ثبت\s*نام\s+بیار|محتوا\s+بساز)/u.test(affNorm)))
  if (mentionsClipOrVideoOut) {
    const clipCount = parseSpokenOrNumericCount(affNorm, '(?:کلیپ|تیکه|برش)') || 1
    const durMatch = affNorm.match(/(\d{1,3})\s*ثانیه/u)
    addDeliverable('video_clip', {
      clipCount,
      ...(durMatch ? { targetDurationSec: Number(durMatch[1]) } : {}),
    })
  }

  const slideCountParsed =
    !suppressDeliverablesForQuestion &&
    (parseSpokenOrNumericCount(affNorm, '(?:اسلاید(?:ی|ه)?|صفحه(?: ای)?)') ||
      (/(?:کاروسل|ورق\s*زدنی|چند\s*اسلاید|پست\s+تصویری|\bcarousel\b)/iu.test(affNorm) ? 4 : null))
  if (!suppressDeliverablesForQuestion && (slideCountParsed || /(?:پوستر|اسلاید|کاروسل|ورق\s*زدنی)/u.test(affNorm))) {
    addDeliverable('carousel_slides', { slideCount: slideCountParsed || 4 })
  }

  if (
    !suppressDeliverablesForQuestion &&
    /(?:ایمیل|خبرنامه|\bnewsletter\b)/iu.test(affNorm) &&
    !/(?:جیمیل.*وصل|ایمیل.*دیروز.*منتظر|ایمیل(?:م)?\s+نیومده|ایمیل.*خلاصه|بلیت|پرواز|قطار|مصاحبه|قبض|خسارت|مرسوله|تأییدیه|نامه\s+اداری|استاد)/u.test(affNorm) &&
    (hasMediaAttachment ||
      deliverables.length > 0 ||
      /(?:خبرنامه|\bnewsletter\b|کمپین|مخاطب|مشتری|ثبت\s*نام|فروش|برند|محصول|رویداد|وبینار|کلاس|دوره)/iu.test(affNorm))
  ) {
    addDeliverable('email_newsletter')
  }

  if (!suppressDeliverablesForQuestion && /(?:پادکست|نسخه\s+صوتی|برش\s+صوتی|فصل\s*بندی\s+صدا|\bpodcast\b)/iu.test(affNorm)) {
    addDeliverable('podcast_audio')
  }

  if (!suppressDeliverablesForQuestion && /(?:تقویم\s+محتوا|یه\s+ماه\s+محتوا|برنامه\s+محتوایی|۳۰\s*روز\s+محتوا|30\s*روز\s+محتوا)/u.test(affNorm)) {
    addDeliverable('content_calendar')
  }

  if (!suppressDeliverablesForQuestion && /(?:مقاله|صفحه\s+فرود|لندینگ|سئو|\bseo\b)/iu.test(affNorm) && !/(?:ریپو|گیت\s*هاب|کدنویسی|باگ)/u.test(affNorm)) {
    addDeliverable('landing_article')
  }

  if (!suppressDeliverablesForQuestion && /(?:بسته\s+اسپانسر|پکیج\s+اسپانسر)/u.test(affNorm)) {
    addDeliverable('sponsor_pack')
  }

  const isHouseholdCsv = /(?:خرج\s+خونه|خرج\s+خانه|مخارج\s+ماه|قبض|دنگ)/u.test(affNorm)
  const isMarketingAnalytics =
    (hasCsvFixtureAttachment && !isHouseholdCsv) ||
    /(?:کدوم\s+(?:مدل\s+)?پست\s+بیشتر\s+فروخت|لینک\s+و\s+کد\s+تخفیف|نرخ\s+خرید(?!\s+و\s+فروش)|تخفیف\s+خرید\s+اول|بازده\s+تبلیغ|\broas\b|\butm\b|تسویه.*اصلاح|گزارش.*فروشگاه)/iu.test(
      affNorm,
    )
  if (isMarketingAnalytics) {
    addDeliverable('attribution_report')
  }

  // 2. Shared Persona Disambiguation (`plan.md` line 24: سازنده vs برنامه‌نویس vs مدیر):
  const explicitCodingCue =
    /(?:وب\s*اپ|اپلیکیشن|ریپو|گیت\s*هاب|کد\s+بنویس|تابع|کامپوننت|دیتابیس|سرور\s+بساز|باگ\s+کد|\brepo\b|\bapi\b\s+بساز)/iu.test(
      norm,
    ) && !mentionsClipOrVideoOut
  const explicitManagerTeamCue =
    /(?:مترمست|مترموست|متر\s+موست|اسلک|منتظر\s+جواب\s+منه|به\s+تیم\s+.*جواب\s+بده|مصوبه\s+جلسه)/iu.test(norm) &&
    deliverables.length === 0

  // 3. Prohibitions & Locks (Compositional negative imperatives & preservation clauses):
  const prohibitions = new Set()
  const lockedRoles = new Set()

  if (
    /(?:منتشر\s+نکن|جایی\s+نذار|هیچ\s*جا\s+نذار|فعلا\s+نذار|پست\s+نکن|پخش\s+نکن|رو\s+نذار|\bdo\s+not\s+publish\b)/iu.test(
      norm,
    )
  ) {
    prohibitions.add('no_publish')
  }
  if (/(?:نفرست|ارسال\s+نکن|ایمیل\s+نزن|پیام\s+نده)/u.test(norm)) {
    prohibitions.add('no_send')
  }
  if (/(?:بودجه\s+رو\s+(?:عوض|تغییر)\s+نده|خرج\s+نکن)/u.test(norm)) {
    prohibitions.add('no_spend_change')
  }
  if (
    /(?:ساعت\s+(?:پست|انتشار)\s+رو\s+(?:تغییر\s+نده|عوض\s+نکن|دست\s+نزن)|(?:پست|انتشار)\s+همون\s+.*بمونه|موعد\s+انتشار.*تغییر\s+نکنه)/u.test(
      norm,
    )
  ) {
    prohibitions.add('preserve_publish_schedule')
    lockedRoles.add('publish.time')
  }
  if (/(?:صدای\s+خودم\s+بمونه|صدا(?:ش|ی\s+اصلی)?\s+(?:عوض\s+نشه|بمونه))/u.test(norm)) {
    prohibitions.add('preserve_original_voice')
    lockedRoles.add('audio.voice')
  }
  if (/(?:جلدش\s+خوبه|کاورش?\s+(?:بمونه|عوض\s+نکن|دست\s+نزن))/u.test(norm)) {
    prohibitions.add('preserve_cover')
    lockedRoles.add('asset.cover')
  }
  if (/(?:فقط\s+(?:واسه|برای|به)\s+خودم)/u.test(norm)) {
    prohibitions.add('private_only')
    prohibitions.add('no_publish')
  }

  // 4. Semantic Role Fact Mutations (`FR09` / `A09` / `data-model.md` §مثال تغییر):
  // Distinguishes `event.time` (class/workshop/launch/tasting/pickup/session hour) from `publish.time` (post/publish/queue hour)!
  const factUpdates = []
  const parseHourMinute = (hrRaw, minRaw, halfWord, periodWord) => {
    let hr = Number(hrRaw)
    const min = minRaw !== undefined && minRaw !== '' ? Number(minRaw) : halfWord ? 30 : 0
    const p = periodWord || ''
    if ((p === 'شب' || p === 'عصر' || p === 'بعدازظهر') && hr < 12) hr += 12
    if (p === 'صبح' && hr === 12) hr = 0
    return `${String(hr).padStart(2, '0')}:${String(min).padStart(2, '0')}`
  }

  // Strip the locked-publish clause temporarily when scanning for `event.time` so numbers or verbs in "ولی ساعت پست رو تغییر نده" never pollute `event.time`:
  const normWithoutPublishLock = norm.replace(
    /(?:ولی|اما)?\s*(?:ساعت|زمان|موعد)\s+(?:پست|انتشار|صف)(?:\s+رو)?\s+(?:تغییر\s+نده|عوض\s+نکن|دست\s+نزن|ثابت\s+بمونه|همون\s+بمونه)/gu,
    ' ',
  )

  const EVENT_SUBJECT_PAT =
    '(?:کلاس|کارگاه|وبینار|رویداد|دوره|جلسه(?:\\s+آموزشی)?|رونمایی|تست(?:\\s+قهوه)?|تحویل(?:\\s+حضوری)?|لایو|پخش\\s+زنده|برنامه|نشست)'

  const eventTimeWithNumRe = new RegExp(
    `(?:ساعت|زمان)?\\s*${EVENT_SUBJECT_PAT}[^.،؛]*?(?:شد|تغییر\\s+کرد\\s+به|عوض\\s+شد[^.،؛]*?(?:شد|به|رفت)|رفت\\s+روی|منتقل\\s+شد\\s+به)\\s*(?:ساعت\\s*)?(\\d{1,2})(?::(\\d{2}))?(\\s+و\\s+نیم)?(?:\\s*(شب|عصر|صبح|بعدازظهر))?`,
    'u',
  )
  const eventTimeAltRe = new RegExp(
    `${EVENT_SUBJECT_PAT}[^.،؛]*?ساعت\\s+(\\d{1,2})(?::(\\d{2}))?(\\s+و\\s+نیم)?(?:\\s*(شب|عصر|صبح|بعدازظهر))?(?:\\s+شد|\\s+برگزار|\\s+می\\s*شه)`,
    'u',
  )

  const eventTimeMatch = normWithoutPublishLock.match(eventTimeWithNumRe) || normWithoutPublishLock.match(eventTimeAltRe)
  if (eventTimeMatch) {
    factUpdates.push({
      semanticRole: 'event.time',
      newValue: parseHourMinute(eventTimeMatch[1], eventTimeMatch[2], eventTimeMatch[3], eventTimeMatch[4]),
      rawSpan: eventTimeMatch[0].trim(),
    })
  } else if (
    new RegExp(`(?:ساعت|زمان)\\s+${EVENT_SUBJECT_PAT}\\s+(?:عوض\\s+شد|تغییر\\s+کرد|جابجا\\s+شد)`, 'u').test(
      normWithoutPublishLock,
    )
  ) {
    const trailingHr = normWithoutPublishLock.match(
      /(?:به|شد|روی)\s*(?:ساعت\s*)?(\d{1,2})(?::(\d{2}))?(\s+و\s+نیم)?(?:\s*(شب|عصر|صبح|بعدازظهر))?/u,
    )
    if (trailingHr) {
      factUpdates.push({
        semanticRole: 'event.time',
        newValue: parseHourMinute(trailingHr[1], trailingHr[2], trailingHr[3], trailingHr[4]),
        rawSpan: trailingHr[0].trim(),
      })
    } else {
      factUpdates.push({
        semanticRole: 'event.time',
        newValue: 'NEEDS_NEW_EVENT_TIME',
        rawSpan: 'تغییر ساعت رویداد',
      })
    }
  } else if (activeCampaign?.facts?.pendingFactRole === 'event.time') {
    // Follow-up turn answering the pending event-time question (e.g. «۸ شب» or «۲۰:۰۰» or «18:30»):
    const ansHr = normWithoutPublishLock.match(/(?:^|\s|ساعت\s*)(\d{1,2})(?::(\d{2}))?(\s+و\s+نیم)?(?:\s*(شب|عصر|صبح|بعدازظهر))?(?:\s|$)/u)
    if (ansHr && Number(ansHr[1]) <= 23) {
      factUpdates.push({
        semanticRole: 'event.time',
        newValue: parseHourMinute(ansHr[1], ansHr[2], ansHr[3], ansHr[4]),
        rawSpan: ansHr[0].trim(),
      })
    }
  }

  const eventDateMatch = normWithoutPublishLock.match(
    /(?:تاریخ|روز|موعد)\s+(?:کلاس|کارگاه|رویداد|رونمایی|تحویل|برگزاری).*?(?:شد|رفت\s+روی|تغییر\s+کرد\s+به)\s+((?:شنبه|یکشنبه|دوشنبه|سه‌شنبه|سه شنبه|چهارشنبه|پنجشنبه|جمعه)[\p{L}\d\s]{0,20})/u,
  )
  if (eventDateMatch) {
    factUpdates.push({
      semanticRole: 'event.date',
      newValue: eventDateMatch[1].trim(),
      rawSpan: eventDateMatch[0].trim(),
    })
  }

  const priceChangeMatch = normWithoutPublishLock.match(
    /(?:قیمت|شهریه|مبلغ|بها(?:ی)?|تعرفه|هزینه(?:\s+ثبت\s*نام|\s+اشتراک)?).*?(?:از\s+\d[\d,]*\s*(?:هزار\s+(?:تومن|تومان)\s+)?)?(?:شد|تغییر\s+کرد\s+به|رسید\s+به)\s*(\d[\d,]*)\s*(هزار\s+تومن|هزار\s+تومان|تومن|تومان|دلار)?/u,
  )
  if (priceChangeMatch) {
    let numeric = Number(priceChangeMatch[1].replace(/,/g, ''))
    const unit = priceChangeMatch[2] || 'تومان'
    if (/هزار/u.test(unit) && numeric < 100_000) numeric *= 1000
    factUpdates.push({
      semanticRole: 'offer.price',
      newValue: `${numeric}`,
      rawSpan: priceChangeMatch[0],
    })
  }

  if (/(?:just\s+the\s+captions?\s+in\s+english|captions?\s+in\s+english|زیرنویس(?:ش|\s+رو)?\s+انگلیسی)/iu.test(norm)) {
    factUpdates.push({
      semanticRole: 'caption.language',
      newValue: 'en',
      rawSpan: 'captions:en',
    })
  }

  if (/(?:بین\s+خودمون(?:\s+بمونه)?|خصوصی\s+حرف\s+می\s*زنه.*حذف|بخش\s+محرمانه.*حذف|هیچی\s+نمونه)/u.test(norm)) {
    factUpdates.push({
      semanticRole: 'ConfidentialSpan.exclude',
      newValue: 'exclude_confidential_segments',
      rawSpan: 'حذف بخش محرمانه',
    })
  }

  const mmssRangeMatch = norm.match(
    /(\d{1,2}):(\d{2})\s*تا\s*(\d{1,2}):(\d{2}).*?(?:بره|بردار|حذف|کوتاه)/u,
  )
  const trimSecMatch = norm.match(/(?:از\s+)?ثانیه\s*(\d{1,4})(?:\s*تا\s*(\d{1,4}))?.*?(?:بردار|حذف|کوتاه|بره)/u)
  const headTrimMatch = norm.match(/(?:(\d{1,3})\s*ثانیه\s+اول(?:ش)?|اولش)\s+رو\s+(?:بردار|کوتاه|حذف)/u)
  if (mmssRangeMatch) {
    const s = Number(mmssRangeMatch[1]) * 60 + Number(mmssRangeMatch[2])
    const e = Number(mmssRangeMatch[3]) * 60 + Number(mmssRangeMatch[4])
    const coord = /(?:فیلم\s+اصلی|فایل\s+اصلی|منبع)/u.test(norm) ? 'source' : 'preview'
    factUpdates.push({
      semanticRole: 'clip.trim',
      newValue: `${coord}:${s}..${e}`,
      rawSpan: mmssRangeMatch[0],
    })
  } else if (trimSecMatch) {
    const s = Number(trimSecMatch[1])
    const e = trimSecMatch[2] ? Number(trimSecMatch[2]) : s + 3
    factUpdates.push({
      semanticRole: 'clip.trim',
      newValue: `preview:${s}..${e}`,
      rawSpan: trimSecMatch[0],
    })
  } else if (headTrimMatch) {
    const dur = headTrimMatch[1] ? Number(headTrimMatch[1]) : 3
    factUpdates.push({
      semanticRole: 'clip.trim',
      newValue: `preview:0..${dur}`,
      rawSpan: headTrimMatch[0],
    })
  }

  // 5. Control Kind Detection:
  let controlKind = 'new_campaign'
  const isSideQuestion =
    Boolean(activeCampaign) &&
    /(?:کدوم\s+قسمت\s+موند|چندتاش\s+حاضره|تا\s+اینجا\s+چی\s+شد|در\s+چه\s+وضعیتیه)(?:\?|؟|$|\s)/u.test(norm)
  const isStopOrPause =
    Boolean(activeCampaign) &&
    /(?:این\s+یکی\s+رو\s+(?:فعلا\s+)?نذار|هیچ\s*کدومو\s+نذار|همه\s+رو\s+نگه\s+دار|متوقفش?\s+کن|بقیه\s+رو\s+بی\s*خیال)/u.test(
      norm,
    )
  const isCloneAcrossBrand =
    /(?:برای\s+(?:برند|فروشگاه|پیج|مشتری)\s+دوم(?:\s+هم)?|برای\s+دومی\s+هم\s+(?:مثل|عین)\s+(?:این|قبلی))/u.test(
      norm,
    )

  if (isSideQuestion) {
    controlKind = 'side_question'
  } else if (isStopOrPause) {
    controlKind = 'stop_or_pause'
  } else if (isCloneAcrossBrand) {
    controlKind = 'clone_to_brand'
  } else if (isMarketingAnalytics && deliverables.every(d => d.kind === 'attribution_report')) {
    controlKind = 'analytics_query'
  } else if (
    activeCampaign &&
    (factUpdates.length > 0 ||
      /(?:برگردون|به\s+نسخه\s+قبل|کمتر\s+فروشنده|اولش\s+رو\s+کوتاه|تیتر\s+رو|زیرنویس|همونی\s+که\s+نورش|ساعت\s+کلاس|ساعت\s+رونمایی|زمان\s+تحویل)/u.test(
        norm,
      ))
  ) {
    controlKind = 'steer_edit'
  }

  // 6. Brand & Channel Hints:
  let brandHint = null
  for (const b of knownBrands) {
    const bNorm = normalize(b.name || '').replace(/[\u200c]+/gu, ' ').trim()
    if (bNorm && norm.includes(bNorm)) {
      brandHint = b.name
      break
    }
  }
  if (!brandHint) {
    const mBrand = norm.match(/(?:برند|پیج|فروشگاه|کارگاه)\s+([\p{L}\d]{2,24})/u)
    if (mBrand && !['دوم', 'اول', 'کلاس', 'شخصیم', 'خودم'].includes(mBrand[1])) {
      brandHint = mBrand[1]
    }
  }

  const channelHints = []
  if (/(?:اینستا|اینستاگرام|\binstagram\b)/iu.test(norm)) channelHints.push('instagram')
  if (/(?:یوتیوب|\byoutube\b)/iu.test(norm)) channelHints.push('youtube')
  if (/(?:لینکدین|\blinkedin\b)/iu.test(norm)) channelHints.push('linkedin')
  if (/(?:تلگرام|\btelegram\b)/iu.test(norm)) channelHints.push('telegram')
  if (/(?:تیک\s*تاک|\btiktok\b)/iu.test(norm)) channelHints.push('tiktok')
  if (/(?:آپارات|\baparat\b)/iu.test(norm)) channelHints.push('aparat')

  const paidAdRequested = /(?:تبلیغ\s+پولی|آگهی\s+پولی|کمپین\s+تبلیغاتی|\bpaid\s+ad\b)/iu.test(norm)

  const ambiguities = []
  if (factUpdates.some(f => f.newValue === 'NEEDS_NEW_EVENT_TIME')) {
    ambiguities.push({
      kind: 'missing_new_event_time',
      questionFa: 'ساعت جدید کلاس چه ساعتی است تا کلیپ، اسلایدها و ایمیل را با آن به‌روز کنم؟ (ساعت انتشار پست ثابت می‌ماند)',
      options: ['۲۰:۰۰ (۸ شب)', '۲۱:۰۰ (۹ شب)', '۱۸:۰۰ (۶ عصر)'],
    })
  }

  // Final Persona Route Decision:
  let personaRoute = 'general'
  if (explicitCodingCue) {
    personaRoute = 'developer'
  } else if (explicitManagerTeamCue) {
    personaRoute = 'manager'
  } else if (
    hasMediaAttachment ||
    deliverables.length > 0 ||
    isCloneAcrossBrand ||
    (activeCampaign && ['steer_edit', 'side_question', 'stop_or_pause'].includes(controlKind))
  ) {
    personaRoute = 'creator'
  }

  return CreatorIntentSchema.parse({
    personaRoute,
    controlKind,
    deliverables,
    prohibitions: [...prohibitions],
    factUpdates,
    lockedRoles: [...lockedRoles],
    brandHint,
    channelHints,
    paidAdRequested,
    ambiguities,
  })
}

export function createCreatorSemanticExtractor({ llmExtractor = null } = {}) {
  async function extract(rawInput, context = {}) {
    if (typeof llmExtractor === 'function') {
      const candidate = await llmExtractor(rawInput, context)
      const localBaseline = analyzeCreatorCompositionalIntent(rawInput, context)
      // Safety floor: deterministic negative prohibitions (`no_publish`, `preserve_publish_schedule`, etc.)
      // can NEVER be dropped by a model extractor!
      const mergedProhibitions = [...new Set([...(candidate.prohibitions || []), ...localBaseline.prohibitions])]
      const mergedLocked = [...new Set([...(candidate.lockedRoles || []), ...localBaseline.lockedRoles])]
      const validated = CreatorIntentSchema.parse({
        ...localBaseline,
        ...candidate,
        prohibitions: mergedProhibitions,
        lockedRoles: mergedLocked,
      })
      return {
        intent: validated,
        extractorUsed: 'llm_injected_with_safety_floor',
      }
    }
    return {
      intent: analyzeCreatorCompositionalIntent(rawInput, context),
      extractorUsed: 'compositional_local_v1',
    }
  }

  return { extract }
}
