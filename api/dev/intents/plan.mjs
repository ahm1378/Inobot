// Structured Plan & Explicit Constraint Extractor + Conflict Detector (T015 · FR02, FR05 · A08).
//
// Collects explicit user constraints into a structured, deterministic plan:
//   - executionLocality: 'server_required' | 'local_required' | 'flexible'
//   - laptopOffRequired: boolean
//   - accountConstraint: { locality: 'mac_local'|'server'|'any', provider, strictProvider }
//   - prohibitions: ['no_production', 'no_merge', 'no_push', 'no_third_party_model', ...]
//   - deliveryLevel: 'analysis_only' | 'patch' | 'draft_pr' | 'staging' | 'production'
//   - deadline: { iso, timezone, epochMs, needsTimezoneClarification }
//   - conflicts: structured blockers preventing silent fallback (e.g. "با حساب مک تا صبح وقتی خاموشه")

const SERVER_OVERNIGHT_RE =
  /(?:لپ‌?تاپ(?:م|ت)?\s*(?:رو\s*)?(?:خاموش|ببند|بسته)|وقتی\s+خاموشه|مک(?:م)?\s+خاموش|روی\s+سرور|مستقل\s+از\s+(?:لپ‌?تاپ|مک)|تا\s+(?:فردا\s+)?صبح|امشب\s+روش\s+کار\s+کن|overnight|laptop\s+(?:off|closed)|on\s+(?:the\s+)?server)/i

const LOCAL_ONLY_RE =
  /(?:فقط\s+(?:روی\s+)?(?:مک(?:م)?|لوکال|محلی|دستگاه\s+خودم)|از\s+مکم\s+خارج\s+نشه|محرمانه\s+روی\s+مک|local[\s-]+only|only\s+on\s+my\s+mac)/i

const MAC_ACCOUNT_RE =
  /(?:با\s+حساب\s+مک(?:م)?|با\s+antigravity\s+مک(?:م)?|روی\s+حساب\s+مک|with\s+my\s+mac(?:'s)?\s+account)/i

const SERVER_ACCOUNT_RE =
  /(?:با\s+حساب\s+(?:سرور|ابری)|پروفایل\s+سرور|cloud\s+account|server\s+account)/i

const STRICT_AGY_RE =
  /(?:فقط\s+(?:با\s+)?(?:antigravity|آنتی[‌\s]*گراویتی|آنتی[‌\s]*گرویتی)|only\s+antigravity)/i

const MORNING_DEADLINE_RE = /(?:تا\s+(?:فردا\s+)?صبح|فردا\s+صبح|by\s+(?:tomorrow\s+)?morning)/i

const TZ_OFFSETS_MINUTES = Object.freeze({
  UTC: 0,
  'Etc/UTC': 0,
  'Asia/Tehran': 210, // +03:30
  'Europe/Berlin': 60,
  'Europe/London': 0,
  'America/New_York': -300,
  'America/Los_Angeles': -480,
})

function formatOffset(offsetMinutes) {
  const sign = offsetMinutes >= 0 ? '+' : '-'
  const abs = Math.abs(offsetMinutes)
  const hh = String(Math.floor(abs / 60)).padStart(2, '0')
  const mm = String(abs % 60).padStart(2, '0')
  return `${sign}${hh}:${mm}`
}

function computeNextMorningDeadline(nowMs, timezone) {
  const offsetMin = TZ_OFFSETS_MINUTES[timezone] ?? 210
  const localMs = nowMs + offsetMin * 60_000
  const d = new Date(localMs)
  let year = d.getUTCFullYear()
  let month = d.getUTCMonth()
  let day = d.getUTCDate()
  // Target 08:00 local time; if already >= 07:00 local, target tomorrow 08:00 local:
  if (d.getUTCHours() >= 7) {
    const next = new Date(Date.UTC(year, month, day + 1))
    year = next.getUTCFullYear()
    month = next.getUTCMonth()
    day = next.getUTCDate()
  }
  const targetLocalUtcEquivalent = Date.UTC(year, month, day, 8, 0, 0)
  const targetEpochMs = targetLocalUtcEquivalent - offsetMin * 60_000
  const yyyy = String(year)
  const mo = String(month + 1).padStart(2, '0')
  const dd = String(day).padStart(2, '0')
  return {
    epochMs: targetEpochMs,
    iso: `${yyyy}-${mo}-${dd}T08:00:00${formatOffset(offsetMin)}`,
    timezone,
  }
}

export function extractStructuredPlan(
  intent,
  resolvedRef,
  {
    userTimezone = 'Asia/Tehran',
    explicitTimezoneKnown = true,
    defaultLimits = {
      usd_nano: 250_000_000, // $0.25 default cap
      model_calls: 60,
      cpu_seconds: 3600,
      wall_seconds: 86_400,
      storage_bytes: 512 * 1024 * 1024,
    },
    now = Date.now,
  } = {},
) {
  const raw = String(intent?.rawGoal || intent?.goalSummary || '')
  const ts = now()

  const laptopOffRequired = SERVER_OVERNIGHT_RE.test(raw)
  const localOnlyRequested = LOCAL_ONLY_RE.test(raw)
  const macAccountRequested = MAC_ACCOUNT_RE.test(raw)
  const serverAccountRequested = SERVER_ACCOUNT_RE.test(raw)
  const strictAntigravity = STRICT_AGY_RE.test(raw)

  let executionLocality = 'server_required'
  if (localOnlyRequested && !laptopOffRequired) {
    executionLocality = 'local_required'
  }

  // Delivery level extraction
  let deliveryLevel = 'patch'
  if (/(?:فقط\s+(?:تحلیل|بررسی|گزارش|ریویو)|بدون\s+تغییر\s+فایل|read[\s-]*only|review\s+only)/i.test(raw)) {
    deliveryLevel = 'analysis_only'
  } else if (/(?:draft\s*pr|پیشنویس\s*pr|پیش‌نویس\s*pr|پول‌?ریکوئست|pull\s+request|\bpr\s+بساز)/i.test(raw)) {
    deliveryLevel = 'draft_pr'
  } else if (/(?:استیجینگ|پیش‌?نمایش\s+سرور|staging)/i.test(raw)) {
    deliveryLevel = 'staging'
  } else if (/(?:تولید|پروداکشن|دیپلوی\s+نهایی|production\s+deploy)/i.test(raw)) {
    deliveryLevel = 'production'
  }

  // Prohibitions
  const prohibitions = new Set(['no_unapproved_publish', 'no_test_deletion'])
  if (deliveryLevel === 'patch' || /(?:پوش\s*نکن|push\s*نکن|no\s+push)/i.test(raw)) {
    prohibitions.add('no_push')
  }
  if (deliveryLevel !== 'production' || /(?:پروداکشن\s*نزن|دیپلوی\s*نکن|no\s+production)/i.test(raw)) {
    prohibitions.add('no_production')
  }
  if (/(?:مرج\s*نکن|ادغام\s*نکن|no\s+merge)/i.test(raw)) {
    prohibitions.add('no_merge')
  }
  if (strictAntigravity) {
    prohibitions.add('no_third_party_model')
  }
  if (laptopOffRequired) {
    prohibitions.add('independent_of_laptop')
  }

  // Account constraints
  const preferredProvider = strictAntigravity
    ? 'antigravity'
    : intent?.preferredProvider || null
  const accountConstraint = {
    locality: macAccountRequested ? 'mac_local' : serverAccountRequested ? 'server' : 'any',
    provider: preferredProvider,
    strictProvider: strictAntigravity,
  }

  // Deadline & limits
  const directives = intent?.directives || {}
  const callsLimit =
    Number.isInteger(directives.calls) && directives.calls >= 1
      ? Math.min(200, directives.calls)
      : defaultLimits.model_calls
  const daysLimit =
    Number.isInteger(directives.days) && directives.days >= 1
      ? Math.min(7, directives.days)
      : 1

  let deadline = {
    epochMs: ts + daysLimit * 86_400_000,
    iso: new Date(ts + daysLimit * 86_400_000).toISOString(),
    timezone: userTimezone || 'UTC',
    needsTimezoneClarification: false,
  }
  if (MORNING_DEADLINE_RE.test(raw)) {
    const computed = computeNextMorningDeadline(ts, userTimezone || 'Asia/Tehran')
    deadline = {
      ...computed,
      needsTimezoneClarification: !explicitTimezoneKnown,
    }
  }

  // Contradiction / conflict detection (T015 acceptance!)
  const conflicts = []
  if (laptopOffRequired && macAccountRequested) {
    conflicts.push({
      code: 'mac_account_requires_online_laptop',
      message:
        'درخواست کردی کار «وقتی مک خاموش است» تا صبح پیش برود، اما هم‌زمان «حساب روی مک» را انتخاب کرده‌ای که با خاموش‌شدن لپ‌تاپ قطع می‌شود.',
      question: 'کدام مسیر را انتخاب می‌کنی؟',
      options: [
        {
          id: 'use_server_profile',
          label: 'اجرا روی سرور با حساب سروری (امکان بستن و خاموش‌کردن لپ‌تاپ)',
          patch: { accountLocality: 'server', executionLocality: 'server_required' },
        },
        {
          id: 'keep_mac_online',
          label: 'اجرا با حساب مک (نیازمند روشن و متصل ماندن مک)',
          patch: { accountLocality: 'mac_local', executionLocality: 'local_required' },
        },
      ],
    })
  }
  if (laptopOffRequired && localOnlyRequested) {
    conflicts.push({
      code: 'local_only_conflicts_with_laptop_off',
      message: 'قید «فقط محلی روی مک» با «خاموش بودن لپ‌تاپ تا صبح» سازگار نیست.',
      question: 'اجرا روی سرور ایزوله انجام شود یا تا روشن بودن مک صبر کنم؟',
      options: [
        {
          id: 'run_on_isolated_server',
          label: 'اجرا روی سرور ایزولهٔ همراه',
          patch: { executionLocality: 'server_required' },
        },
        {
          id: 'wait_for_mac',
          label: 'فقط روی مک هنگام روشن بودن دستگاه',
          patch: { executionLocality: 'local_required' },
        },
      ],
    })
  }
  if (deadline.needsTimezoneClarification) {
    conflicts.push({
      code: 'timezone_required_for_relative_deadline',
      message: 'برای تبدیل دقیق «تا صبح» به ساعت مشخص، منطقهٔ زمانی حساب ثبت نشده است.',
      question: `آیا مهلت ساعت ۰۸:۰۰ به وقت ${deadline.timezone} (${deadline.iso}) مناسب است؟`,
      options: [
        { id: 'confirm_tehran', label: `بله، ساعت ۰۸:۰۰ (${deadline.timezone})` },
        { id: 'use_utc', label: 'ساعت ۰۸:۰۰ UTC' },
      ],
    })
  }

  return {
    executable: Boolean(intent?.executable) && conflicts.length === 0 && resolvedRef?.status !== 'ambiguous' && resolvedRef?.status !== 'unresolved',
    needsClarification:
      conflicts.length > 0 ||
      resolvedRef?.status === 'ambiguous' ||
      resolvedRef?.status === 'unresolved',
    goal: intent?.goalSummary || '',
    executionLocality,
    laptopOffRequired,
    accountConstraint,
    deliveryLevel,
    deliverables: deliveryLevel === 'analysis_only' ? ['report'] : [deliveryLevel, 'verification_report'],
    prohibitions: [...prohibitions],
    directives: {
      setupCommand: directives.setupCommand || '',
      testCommand: directives.testCommand || '',
      ref: directives.ref || 'HEAD',
    },
    limits: {
      ...defaultLimits,
      model_calls: callsLimit,
      wall_seconds: daysLimit * 86_400,
    },
    deadline,
    conflicts,
  }
}
