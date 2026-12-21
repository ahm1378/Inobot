import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { executeSkill, prepareSkill, trustedSkill } from '../api/learned.mjs'
import { digestSuite } from '../api/world-verify.mjs'

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const source = 'report.mjs', tests = 'report.test.mjs'
const goalV1 = 'جمع مبلغ هر شهر را حساب کن.\nتابع report(input) را برای همهٔ ورودی‌ها پیاده کن. فقط از آرگومان تابع استفاده کن.'
const goalV2 = 'جمع مبلغ پس از کسر تخفیف هر شهر را حساب کن.\nتابع report(input) را برای همهٔ ورودی‌ها پیاده کن. فقط از آرگومان تابع استفاده کن.'

const starterV1 = {
  [source]: 'export function report(input) { return null }\n',
  [tests]: "import test from 'node:test'\nimport assert from 'node:assert/strict'\nimport {report} from './report.mjs'\n" +
    "test('ex1',()=>assert.deepEqual(report({columns:['شهر','مبلغ'],rows:[{شهر:'تهران',مبلغ:100}]}),[{شهر:'تهران',مجموع:100}]))\n",
}

const primaryV1 = {
  ...starterV1,
  [source]: 'export function report(input) { const m=new Map(); for(const r of input.rows) m.set(r.شهر,(m.get(r.شهر)||0)+r.مبلغ); return [...m].map(([شهر,مجموع])=>({شهر,مجموع})) }\n',
}
const otherV1 = {
  ...starterV1,
  [source]: 'export function report(input) { const o={}; input.rows.forEach(r=>{o[r.شهر]=(o[r.شهر]||0)+r.مبلغ}); return Object.entries(o).map(([شهر,مجموع])=>({شهر,مجموع})) }\n',
}

function summarizeV1(input) {
  const m = new Map()
  for (const r of input.rows) m.set(r.شهر, (m.get(r.شهر) || 0) + r.مبلغ)
  return [...m].map(([شهر, مجموع]) => ({ شهر, مجموع }))
}

function summarizeV2(input) {
  const m = new Map()
  for (const r of input.rows) m.set(r.شهر, (m.get(r.شهر) || 0) + r.مبلغ - (r.تخفیف || 0))
  return [...m].map(([شهر, مجموع]) => ({ شهر, مجموع }))
}

function makeForge(evalFn) {
  const jobs = []
  async function forge({ files, commands }) {
    const mode = commands[0].split('\n')[0].split(' ').at(-1)
    const inputs = files['world_inputs.json'] && JSON.parse(files['world_inputs.json']).inputs
    jobs.push({ mode, inputs, files })
    const summary = { passed: 1, total: 1, state: 'pass', digest: 'a'.repeat(64), complete: true }
    const log = mode === 'chat' ? 'WORLD_CODE ' + JSON.stringify(summary) :
      'WORLD_VALUES ' + JSON.stringify(inputs.map(([inp]) => evalFn(inp)))
    return { ok: true, tests: 1, files: { ...files }, log }
  }
  return { forge, jobs }
}

test('CSV input produces dual result.json and result.csv outputs, supports zero-cost ignore_extra and v2 upgrade', async () => {
  const csv1 = 'شهر,مبلغ\nتهران,۱۰۰\nتهران,۵۰\nشیراز,۸۰\n'
  const prep1 = prepareSkill({ ...starterV1, 'input.csv': csv1 }, goalV1)
  assert.equal(prep1.inputFile, 'input.csv')
  assert.equal(prep1.data.rows.length, 3)

  const planV1 = {
    file: source,
    fn: 'report',
    preserve: true,
    cases: [
      { args: [{ columns: ['شهر', 'مبلغ'], rows: [{ شهر: 'الف', مبلغ: 10 }, { شهر: 'الف', مبلغ: 20 }] }], expected: [{ شهر: 'الف', مجموع: 30 }] },
    ],
  }
  const trainedV1 = {
    files: primaryV1,
    alternatives: [otherV1],
    plan: planV1,
    checks: 1,
    method: 'direct',
    evidence: { verification: { digest: digestSuite(planV1) } },
  }
  const runner1 = makeForge(summarizeV1)
  const controller = new AbortController()
  const res1 = await executeSkill({
    ...prep1,
    goal: goalV1,
    trained: trainedV1,
    forge: runner1.forge,
    ask: () => assert.fail('No witness ask needed'),
    signal: controller.signal,
    active: () => controller.signal.throwIfAborted(),
    progress: () => {},
  })

  assert.ok(Object.hasOwn(res1.files, 'result.json'))
  assert.ok(Object.hasOwn(res1.files, 'result.csv'))
  assert.match(res1.files['result.csv'], /^\uFEFFشهر,مجموع\r\nتهران,150\r\nشیراز,80\r\n$/)

  const savedV1 = {
    ...prep1,
    files: res1.files,
    resultHash: digest(res1.files),
    verificationPlan: res1.plan,
    skillProof: res1.proof,
    days: [{ evidence: res1.evidence }],
    world: { skill: 'ready', method: res1.method, checks: res1.checks },
  }
  assert.equal(trustedSkill(savedV1, goalV1), true)

  // Tampering with result.csv invalidates trustedSkill
  const tamperedCsv = structuredClone(savedV1)
  tamperedCsv.files['result.csv'] += 'تهران,999\r\n'
  tamperedCsv.resultHash = digest(tamperedCsv.files)
  assert.equal(trustedSkill(tamperedCsv, goalV1), false)

  // Extra column fails strict replay with descriptive Persian diff, but succeeds at $0 in ignore_extra mode
  const csvSuperset = 'شهر,مبلغ,تخفیف\nتبریز,۳۰۰,۲۰\nتبریز,۱۰۰,۱۰\n'
  assert.throws(
    () => prepareSkill({ 'input.csv': csvSuperset }, goalV1, savedV1),
    err => err.status === 400 && err.message.includes('تخفیف')
  )

  const prepIgnore = prepareSkill({ 'input.csv': csvSuperset }, goalV1, savedV1, 'ignore_extra')
  assert.equal(prepIgnore.projected, true)
  const runnerIgnore = makeForge(summarizeV1)
  const resIgnore = await executeSkill({
    ...prepIgnore,
    goal: goalV1,
    old: savedV1,
    forge: runnerIgnore.forge,
    ask: () => assert.fail('Zero-cost projection replay must never call LLM'),
    signal: controller.signal,
    active: () => controller.signal.throwIfAborted(),
    progress: () => {},
  })
  assert.deepEqual(JSON.parse(resIgnore.files['result.json']), [{ شهر: 'تبریز', مجموع: 400 }])
  assert.match(resIgnore.answer, /ستون‌های اضافه نادیده گرفته شدن/)

  // Upgrade mode seeds v1 primary code into the stub and produces v2 with revision=2 and previousTurn
  const csvV2 = 'شهر,مبلغ,تخفیف\nتبریز,۳۰۰,۲۰\nتبریز,۱۰۰,\n'
  const starterV2 = {
    [source]: 'export function report(input) { return null }\n',
    [tests]: "import test from 'node:test'\nimport assert from 'node:assert/strict'\nimport {report} from './report.mjs'\n" +
      "test('ex2',()=>assert.deepEqual(report({columns:['شهر','مبلغ','تخفیف'],rows:[{شهر:'قم',مبلغ:100,تخفیف:15}]}),[{شهر:'قم',مجموع:85}]))\n",
  }
  const prepUpgrade = prepareSkill({ ...starterV2, 'input.csv': csvV2 }, goalV2, savedV1, 'upgrade')
  // Verify v1 primary source seeded the placeholder stub!
  assert.equal(prepUpgrade.spec.files[source], primaryV1[source])

  const primaryV2 = {
    ...prepUpgrade.spec.files,
    [source]: 'export function report(input) { const m=new Map(); for(const r of input.rows) m.set(r.شهر,(m.get(r.شهر)||0)+r.مبلغ-(r.تخفیف||0)); return [...m].map(([شهر,مجموع])=>({شهر,مجموع})) }\n',
  }
  const otherV2 = {
    ...prepUpgrade.spec.files,
    [source]: 'export function report(input) { const o={}; for(const r of input.rows){const d=r.تخفیف??0;o[r.شهر]=(o[r.شهر]||0)+r.مبلغ-d} return Object.entries(o).map(([شهر,مجموع])=>({شهر,مجموع})) }\n',
  }
  const planV2 = {
    file: source,
    fn: 'report',
    preserve: true,
    cases: [
      { args: [{ columns: ['شهر', 'مبلغ', 'تخفیف'], rows: [{ شهر: 'قم', مبلغ: 100, تخفیف: null }] }], expected: [{ شهر: 'قم', مجموع: 100 }] },
    ],
  }
  const runner2 = makeForge(summarizeV2)
  const resV2 = await executeSkill({
    ...prepUpgrade,
    goal: goalV2,
    evolvedFrom: { turn: '11111111-1111-4111-8111-111111111111', revision: 1 },
    trained: {
      files: primaryV2,
      alternatives: [otherV2],
      plan: planV2,
      checks: 1,
      method: 'direct',
      evidence: { verification: { digest: digestSuite(planV2) } },
    },
    forge: runner2.forge,
    ask: () => assert.fail('No witness ask needed'),
    signal: controller.signal,
    active: () => controller.signal.throwIfAborted(),
    progress: () => {},
  })
  assert.equal(resV2.proof.revision, 2)
  assert.equal(resV2.proof.previousTurn, '11111111-1111-4111-8111-111111111111')
  assert.deepEqual(JSON.parse(resV2.files['result.json']), [{ شهر: 'تبریز', مجموع: 380 }])

  const savedV2 = {
    ...prepUpgrade,
    files: resV2.files,
    resultHash: digest(resV2.files),
    verificationPlan: resV2.plan,
    skillProof: resV2.proof,
    days: [{ evidence: resV2.evidence }],
    world: { skill: 'ready', method: resV2.method, checks: resV2.checks },
  }
  assert.equal(trustedSkill(savedV2, goalV2), true)

  // Now replay v2 on a 3rd CSV file with zero LLM calls!
  const csv3 = 'شهر,مبلغ,تخفیف\nمشهد,۵۰۰,۵۰\nمشهد,۲۰۰,\n'
  const prepReplayV2 = prepareSkill({ 'input.csv': csv3 }, goalV2, savedV2)
  const resReplayV2 = await executeSkill({
    ...prepReplayV2,
    goal: goalV2,
    old: savedV2,
    forge: makeForge(summarizeV2).forge,
    ask: () => assert.fail('Replay of v2 must be zero-cost'),
    signal: controller.signal,
    active: () => controller.signal.throwIfAborted(),
    progress: () => {},
  })
  assert.deepEqual(JSON.parse(resReplayV2.files['result.json']), [{ شهر: 'مشهد', مجموع: 650 }])
})

test('agent.draftExamples reserves and settles budget, checks bot ownership and returns verified examples', async t => {
  const { mkdtempSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { openStore } = await import('../api/store.mjs')
  const { createBudget } = await import('../api/budget.mjs')
  const { createAgent } = await import('../api/agent.mjs')
  const { extractSchemaSummary, parseSkillCsv } = await import('../api/skill-data.mjs')

  const dir = mkdtempSync(join(tmpdir(), 'learned-draft-agent-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const env = { MASTER_SECRET: 'fictional-secret-in-tests-only'.repeat(2), DEFAULT_MODEL: 'deepseek/deepseek-v4.1-flash', OPENROUTER_API_KEY: 'synthetic' }
  const store = openStore(join(dir, 'state.db'), env)
  t.after(() => store.db.close())
  const budget = createBudget(store.db, { env })
  const uid = await store.register('alice', 'correct-horse-battery-staple', undefined, true)

  const calls = []
  const agent = createAgent({
    env,
    store,
    budget,
    channels: { status: () => ({ gmail: {} }) },
    screens: {},
    sites: { get() {} },
    async complete({ messages, project, onUsage }) {
      calls.push({ messages, project })
      onUsage(0.00025)
      return {
        content: JSON.stringify({
          examples: [
            {
              note: 'نمونهٔ یک شهر',
              input: { columns: ['شهر', 'مبلغ'], rows: [{ شهر: 'تهران', مبلغ: 100 }] },
              expected: [{ شهر: 'تهران', مجموع: 100 }],
            },
            {
              note: 'نمونهٔ دو ردیف',
              input: { columns: ['شهر', 'مبلغ'], rows: [{ شهر: 'تهران', مبلغ: 100 }, { شهر: 'تهران', مبلغ: 50 }] },
              expected: [{ شهر: 'تهران', مجموع: 150 }],
            },
          ],
        }),
      }
    },
  })

  const schema = extractSchemaSummary(parseSkillCsv('شهر,مبلغ\nسری_محرمانه,99999\n'))
  await assert.rejects(
    agent.draftExamples(uid, { bot: 'nonexistent', goal: 'جمع مبلغ هر شهر', schema, inputFormat: 'csv' }),
    { status: 404 }
  )

  const drafted = await agent.draftExamples(uid, {
    bot: 'assistant',
    goal: 'جمع مبلغ هر شهر را حساب کن',
    schema,
    inputFormat: 'csv',
  })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].project, true)
  assert.doesNotMatch(JSON.stringify(calls[0].messages), /سری_محرمانه|99999/)
  assert.equal(drafted.examples.length, 2)
  assert.equal(budget.summary(uid).used, 0.00025)
  assert.equal(budget.summary(uid).reserved, 0)
})
