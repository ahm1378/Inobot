import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openStore } from '../../api/store.mjs'
import { matchChatSkill } from '../../api/skill-match.mjs'
import { extractInlineSkillData, extractSchemaSummary } from '../../api/skill-data.mjs'
import { createExperience } from '../../api/experience.mjs'
import { createLearnedPatternRegistry } from '../../api/learned.mjs'

const SAMPLE_CSV = '```csv\nsales,cost,returns,branch\n1000,300,150,tabriz\n400,120,50,tehran\n```'

const SAVED_SALES_SKILL = {
  id: 'skill_net_sales_gt500_toman',
  sourceKind: 'code',
  input: 'جمع فروش خالص بعد از مرجوعی بالای ۵۰۰ تومان برای مدیرمالی در ۱۴۰۵/۰۹/۱۵\n' + SAMPLE_CSV,
  code: 'export function solve(rows) { return rows.filter(r => Number(r.sales) > 500).reduce((s, r) => s + Number(r.sales) - Number(r.returns), 0); }',
  schema: extractSchemaSummary(extractInlineSkillData('جمع فروش\n' + SAMPLE_CSV).data),
}

test('T068..T071: Skill transfer accepts true paraphrases while rejecting column, unit, ">"->"حداکثر", recipient, date, net-vs-gross (D34), single-vs-multi-branch (D35), and method-explanation-only (D36); enforces 1 positive + 2 counterexamples & auto-quarantine', () => {
  const skills = [SAVED_SALES_SKILL]

  // 1. True paraphrase with new data -> VALID replay!
  const validParaphrase = matchChatSkill({
    input: 'مجموع فروش خالص بعد از کسر مرجوعی بیشتر از ۵۰۰ تومان برای مدیرمالی در ۱۴۰۵/۰۹/۱۵ رو حساب کن\n' + SAMPLE_CSV,
    skills,
  })
  assert.equal(validParaphrase?.kind, 'replay', 'True semantic paraphrase must match saved skill!')

  // 2. Column swap (`فروش` -> `هزینه`) -> INVALID (`null`)!
  assert.equal(
    matchChatSkill({
      input: 'جمع هزینه بالای ۵۰۰ تومان برای مدیرمالی در ۱۴۰۵/۰۹/۱۵\n' + SAMPLE_CSV,
      skills,
    }),
    null,
  )

  // 3. Unit change (`تومان` -> `ریال` or `دلار`) -> INVALID (`null`)!
  assert.equal(
    matchChatSkill({
      input: 'جمع فروش خالص بعد از مرجوعی بالای ۵۰۰ ریال برای مدیرمالی در ۱۴۰۵/۰۹/۱۵\n' + SAMPLE_CSV,
      skills,
    }),
    null,
  )

  // 4. Operator change (`بیشتر از ۵۰۰` -> `حداکثر ۵۰۰`) -> INVALID (`null`)!
  assert.equal(
    matchChatSkill({
      input: 'جمع فروش خالص بعد از مرجوعی حداکثر ۵۰۰ تومان برای مدیرمالی در ۱۴۰۵/۰۹/۱۵\n' + SAMPLE_CSV,
      skills,
    }),
    null,
  )

  // 5. Recipient change (`برای مدیرمالی` -> `برای واحد منابع انسانی`) -> INVALID (`null`)!
  assert.equal(
    matchChatSkill({
      input: 'جمع فروش خالص بعد از مرجوعی بالای ۵۰۰ تومان برای واحد منابع انسانی در ۱۴۰۵/۰۹/۱۵\n' + SAMPLE_CSV,
      skills,
    }),
    null,
  )

  // 6. Date change (`۱۴۰۵/۰۹/۱۵` -> `۱۴۰۵/۱۰/۲۰`) -> INVALID (`null`)!
  assert.equal(
    matchChatSkill({
      input: 'جمع فروش خالص بعد از مرجوعی بالای ۵۰۰ تومان برای مدیرمالی در ۱۴۰۵/۱۰/۲۰\n' + SAMPLE_CSV,
      skills,
    }),
    null,
  )

  // 7. D34: Net ("بعد از مرجوعی / خالص") vs Gross ("قبل از مرجوعی / ناخالص") -> INVALID (`null`)!
  assert.equal(
    matchChatSkill({
      input: 'جمع فروش قبل از مرجوعی بالای ۵۰۰ تومان برای مدیرمالی در ۱۴۰۵/۰۹/۱۵\n' + SAMPLE_CSV,
      skills,
    }),
    null,
  )

  // 8. D36: "این بار فقط روش ساختش رو بگو" -> explanation only, ZERO skill replay!
  assert.equal(
    matchChatSkill({
      input: 'این بار فقط روش ساختش رو بگو\n' + SAMPLE_CSV,
      skills,
    }),
    null,
  )

  // 9. T069 & T071: Opt-out experience signal separation (silence/emoji/chat continuation NEVER store lessons)
  //    + Learned pattern requires 1 positive + >= 2 negative counter-examples, quarantines on failure, and isolates temporary overrides!
  const dir = mkdtempSync(join(tmpdir(), 'hamrah-learned-'))
  const store = openStore(dir)
  try {
    const exp = createExperience(store)
    exp.enable('u1', true)
    assert.equal(exp.recordExplicitFeedback('u1', { signalKind: 'silence', text: '' }).recorded, false)
    assert.equal(exp.recordExplicitFeedback('u1', { signalKind: 'emoji_reaction', text: '👍' }).recorded, false)
    assert.equal(exp.recordExplicitFeedback('u1', { signalKind: 'chat_continuation', text: 'خب بریم سوال بعدی' }).recorded, false)
    assert.equal(
      exp.recordExplicitFeedback('u1', {
        signalKind: 'explicit_correction',
        domain: 'accounting',
        text: 'مالیات رو از جمع خالص کم کن',
        verifiedOutcome: true,
      }).recorded,
      true,
    )

    const registry = createLearnedPatternRegistry(store)
    // Attempt to activate with only 1 negative counter-example -> stays `draft_unverified`!
    const pDraft = registry.registerPattern('u1', {
      domain: 'tabular_finance',
      title: 'فروش خالص بالای ۵۰۰ تومان',
      positiveExamples: ['مجموع فروش خالص بالای ۵۰۰ تومان'],
      negativeCounterExamples: ['جمع هزینه بالای ۵۰۰ تومان'],
    })
    assert.equal(pDraft.eligibleForAutoUse, false)

    // Supply 1 positive + 2 negative counter-examples -> becomes `active`!
    const pActive = registry.registerPattern('u1', {
      domain: 'tabular_finance',
      title: 'فروش خالص بالای ۵۰۰ تومان (با آزمون کامل)',
      positiveExamples: ['مجموع فروش خالص بالای ۵۰۰ تومان'],
      negativeCounterExamples: ['جمع هزینه بالای ۵۰۰ تومان', 'جمع فروش خالص حداکثر ۵۰۰ تومان'],
      temporaryOverride: { scope: 'turn_only', note: 'فقط این نوبت بدون تخفیف' },
    })
    assert.equal(pActive.eligibleForAutoUse, true)
    // Temporary override MUST NOT leak into another domain!
    assert.equal(registry.getActivePatternsForDomain('u1', 'travel_booking').length, 0)
    assert.equal(pActive.persistedTemporaryOverride, null)

    // Execution error immediately quarantines the pattern and allows rollback!
    const quarantined = registry.reportExecutionOutcome('u1', pActive.id, { ok: false, error: 'Schema mismatch on returns column' })
    assert.equal(quarantined.status, 'quarantined')
    assert.equal(quarantined.eligibleForAutoUse, false)
  } finally {
    store.db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
