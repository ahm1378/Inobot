// Deadlock / Repeated-Failure Detector, Root-Cause Classifier & Bounded Strategy Switcher (T080 · FR15, FR26 · A06, A14).
//
// Invariants (contracts/verification.md §اختلاف، بن‌بست و گزارش & tasks.md T080):
//   1. Records `(errorSignature, patchHash, failingTests)` per attempt. Two consecutive attempts with
//      identical error signature or zero test-pass progress trigger deadlock detection!
//   2. Classifies failure into the 7 canonical categories (`environment`, `permission`, `data`,
//      `code_bug`, `flakiness`, `ambiguity`, `provider`) and prescribes a concrete different strategy
//      (`repair_environment`, `narrow_search_scope`, `spawn_competing_hypothesis`, `request_permission`,
//      `clarify_single_question`, `provider_backoff`).
//   3. Allows at most `maxStrategySwitches` (default 2) per subtask; once exhausted, triggers
//      a mandatory safe checkpoint + structured blocker report with ONE clear decision — NEVER
//      raising financial caps or deleting tests to escape deadlock!

import { createHash } from 'node:crypto'

function sha256Short(val) {
  return createHash('sha256').update(String(val)).digest('hex').slice(0, 16)
}

export function classifyFailureCategory({ errorMessage = '', exitCode = 1, status = null } = {}) {
  const msg = String(errorMessage || '')
  if (status === 401 || status === 403 || /permission denied|eacces|unauthorized|forbidden/i.test(msg)) {
    return 'permission'
  }
  if (status === 429 || status === 503 || /rate limit|provider|timeout|econnreset|openrouter/i.test(msg)) {
    return 'provider'
  }
  if (/command not found|enoent|missing module|cannot find package|python3: not found|sdk/i.test(msg)) {
    return 'environment'
  }
  if (/ambiguous|contradict|multiple matching/i.test(msg)) {
    return 'ambiguity'
  }
  if (/flaky|intermittent|timed out waiting for selector/i.test(msg)) {
    return 'flakiness'
  }
  if (/fixture|seed|schema mismatch|null value in column|invalid json/i.test(msg)) {
    return 'data'
  }
  void exitCode
  return 'code_bug'
}

const STRATEGY_LADDER_BY_CATEGORY = {
  environment: ['repair_environment', 'narrow_search_scope'],
  permission: ['request_minimal_permission'],
  ambiguity: ['ask_single_disambiguating_question'],
  provider: ['provider_backoff_or_approved_fallback'],
  flakiness: ['isolate_deterministic_seed', 'independent_review'],
  data: ['inspect_schema_and_fixtures', 'spawn_competing_hypothesis'],
  code_bug: ['spawn_competing_hypothesis', 'independent_review'],
}

export function createStallBreaker({
  maxRepeatedBeforeSwitch = 2,
  maxStrategySwitches = 2,
  onCheckpointRequired = null, // optional ({ history, reason }) => checkpointId
} = {}) {
  const attempts = []
  let strategySwitchesUsed = 0
  let currentStrategy = 'primary_direct_solve'

  function normalizeErrorSignature(rawError = '', failingTests = []) {
    // Strip volatile line timestamps/PIDs so repeated identical errors hash identically:
    const cleaned = String(rawError)
      .replace(/\b\d{4}-\d{2}-\d{2}T[\d:.]+Z\b/g, '<TS>')
      .replace(/\(\d+(?:\.\d+)?ms\)/g, '<MS>')
      .trim()
      .slice(0, 400)
    const testsKey = [...failingTests].sort().join(',')
    return sha256Short(`${cleaned}||${testsKey}`)
  }

  function recordAttempt({
    errorMessage = '',
    patchText = '',
    failingTests = [],
    passedTestsCount = 0,
    exitCode = 1,
    httpStatus = null,
  }) {
    const errorSig = normalizeErrorSignature(errorMessage, failingTests)
    const patchSig = sha256Short(patchText)
    const category = classifyFailureCategory({ errorMessage, exitCode, status: httpStatus })

    const prev = attempts[attempts.length - 1]
    const madeProgress = prev
      ? passedTestsCount > prev.passedTestsCount && failingTests.length < prev.failingTestsCount
      : false

    const rec = {
      attemptNumber: attempts.length + 1,
      strategy: currentStrategy,
      category,
      errorSig,
      patchSig,
      failingTests: [...failingTests],
      failingTestsCount: failingTests.length,
      passedTestsCount,
      madeProgress,
    }
    attempts.push(rec)

    // Count trailing consecutive non-progressing attempts:
    let nonProgressStreak = 0
    for (let i = attempts.length - 1; i >= 0; i--) {
      if (attempts[i].madeProgress) break
      nonProgressStreak++
    }

    const sameErrorRepeated = Boolean(prev && prev.errorSig === errorSig)
    const samePatchRepeated = Boolean(prev && prev.patchSig === patchSig && patchText.length > 0)

    if (!sameErrorRepeated && !samePatchRepeated && nonProgressStreak < maxRepeatedBeforeSwitch) {
      return {
        action: 'continue_current_strategy',
        strategy: currentStrategy,
        category,
        nonProgressStreak,
        forbidIdenticalRetry: false,
      }
    }

    // Deadlock / stall detected! Check if we can switch strategy or must halt with checkpoint + reasoned report:
    const ladder = STRATEGY_LADDER_BY_CATEGORY[category] || ['spawn_competing_hypothesis', 'independent_review']
    const nextStrategy = ladder[strategySwitchesUsed] || null

    if (strategySwitchesUsed < maxStrategySwitches && nextStrategy && nextStrategy !== currentStrategy) {
      const previousStrategy = currentStrategy
      currentStrategy = nextStrategy
      strategySwitchesUsed += 1
      return {
        action: 'switch_strategy',
        previousStrategy,
        nextStrategy: currentStrategy,
        strategySwitchesUsed,
        category,
        diagnosisFa: `تکرار بی‌پیشرفت در دستهٔ «${category}» تشخیص داده شد؛ تغییر روش از «${previousStrategy}» به «${currentStrategy}».`,
        forbidIdenticalRetry: true,
        forbiddenActions: ['increase_budget_cap', 'delete_failing_test'],
      }
    }

    // Exhausted strategy switches -> commit checkpoint & stop with reasoned diagnosis + 1 clear decision!
    const checkpointId =
      typeof onCheckpointRequired === 'function'
        ? onCheckpointRequired({ history: [...attempts], category })
        : null

    return {
      action: 'halt_with_checkpoint',
      strategy: currentStrategy,
      strategySwitchesUsed,
      category,
      checkpointId,
      forbidIdenticalRetry: true,
      forbiddenActions: ['increase_budget_cap', 'delete_failing_test'],
      diagnosisFa: `پس از ${attempts.length} تلاش و ${strategySwitchesUsed} تغییر روش، خطای «${category}» بدون پیشرفت باقی ماند؛ وضعیت در Checkpoint ذخیره و برای جلوگیری از مصرف بی‌حاصل متوقف شد.`,
      userDecisionPromptFa:
        category === 'permission'
          ? 'آیا مجوز دسترسی موردنیاز این زیرکار را تأیید می‌کنی؟'
          : 'آیا مایل هستی دامنهٔ تغییر به بخش سالم محدود شود یا راهنمایی/دادهٔ تکمیلی بدهی؟',
    }
  }

  return {
    recordAttempt,
    getHistory: () => [...attempts],
    getCurrentStrategy: () => currentStrategy,
  }
}
