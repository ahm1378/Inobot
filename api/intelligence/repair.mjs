export const FAILURE_CLASSES = Object.freeze([
  'input_invalid',
  'service_transient',
  'auth_or_capability',
  'quality_discrepancy',
  'ambiguous_external_effect',
])

/**
 * Bounded Dead-End Classifier & Read-Only Strategy Switcher (`T051`, `contracts/evidence.md`, `research.md`).
 *
 * - Never retries when an external side effect's delivery is ambiguous (`ambiguous_external_effect`).
 * - Never repeats the same strategy with unchanged evidence (`evidenceHash`).
 * - Caps read-only alternative strategy switches at `maxAlternatives` (default `2`) within remaining budget.
 */
export function classifyAndPlanBoundedRepair({
  failureKind = 'service_transient',
  evidenceHash = '',
  priorAttempts = [],
  availableReadOnlyAlternatives = [],
  maxAlternatives = 2,
  budgetRemainingUsd = 1,
}) {
  if (!FAILURE_CLASSES.includes(failureKind)) {
    throw new Error(`Unknown failureKind: ${failureKind}`)
  }

  if (failureKind === 'ambiguous_external_effect') {
    return {
      failureKind,
      action: 'halt_unknown_delivery',
      canRetry: false,
      reasonFa: 'وضعیت انجام اقدام در مقصد نامشخص است؛ برای جلوگیری از اثر تکراری متوقف شدم.',
    }
  }

  if (failureKind === 'auth_or_capability' || failureKind === 'input_invalid') {
    return {
      failureKind,
      action: 'request_user_prerequisite',
      canRetry: false,
      reasonFa:
        failureKind === 'auth_or_capability'
          ? 'دسترسی یا ورود لازم فعال نیست؛ نیاز به تأیید یا ورود کاربر دارد.'
          : 'ورودی فعلی ناقص یا نامعتبر است؛ نیاز به اصلاح ورودی دارد.',
    }
  }

  if (typeof budgetRemainingUsd === 'number' && budgetRemainingUsd <= 0) {
    return {
      failureKind,
      action: 'budget_exhausted',
      canRetry: false,
      reasonFa: 'سقف بودجهٔ مجاز این کار به پایان رسیده است.',
    }
  }

  const triedStrategies = new Set(priorAttempts.map(a => a.strategy).filter(Boolean))
  const identicalEvidenceTried = priorAttempts.some(a => a.evidenceHash && a.evidenceHash === evidenceHash)

  if (priorAttempts.length > maxAlternatives) {
    return {
      failureKind,
      action: 'alternative_limit_reached',
      canRetry: false,
      reasonFa: 'تعداد تلاش‌های جایگزین به سقف مجاز رسید.',
    }
  }

  const nextAlternative = (availableReadOnlyAlternatives || []).find(s => !triedStrategies.has(s))
  if (nextAlternative) {
    return {
      failureKind,
      action: 'switch_readonly_alternative',
      canRetry: true,
      nextStrategy: nextAlternative,
      identicalEvidenceBlocked: identicalEvidenceTried,
    }
  }

  if (failureKind === 'quality_discrepancy' && !identicalEvidenceTried && priorAttempts.length < maxAlternatives) {
    return {
      failureKind,
      action: 'single_verification_revision',
      canRetry: true,
      nextStrategy: 'recompute_with_counterexample_guard',
    }
  }

  return {
    failureKind,
    action: 'halt_with_partial_evidence',
    canRetry: false,
    reasonFa: 'راه جایگزین خواندنی دیگری در محدودهٔ مجاز باقی نمانده است.',
  }
}
