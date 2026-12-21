import test from 'node:test'
import assert from 'node:assert/strict'
import { diagnoseCompatibility, diagnoseSchemaCompatibility, extractSchemaSummary } from '../api/skill-data.mjs'
import {
  BROWSER_SKILL_SCHEMA,
  MAIL_SKILL_SCHEMA,
  buildSourcePayload,
  schemaForSourceKind,
} from '../api/source-skill.mjs'

test('buildSourcePayload normalizes browser pages and mail messages to invariant schemas and blocks secrets', () => {
  const web1 = buildSourcePayload('browser', [
    { url: 'https://example.org/p1', title: 'لیست قیمت ي و ك', text: 'کالا الف: ۱۲۰۰\r\n\r\nکالا ب: ۹۵۰' },
  ])
  assert.equal(web1.kind, 'browser')
  assert.equal(web1.pages[0].title, 'لیست قیمت ی و ک')
  assert.deepEqual(web1.pages[0].lines, ['کالا الف: ۱۲۰۰', 'کالا ب: ۹۵۰'])

  const web2 = buildSourcePayload('browser', [
    { url: 'https://example.org/p2', title: 'صفحه دوم', text: 'فقط یک خط' },
    { url: 'https://example.org/p3', title: '', text: '' },
  ])
  assert.equal(diagnoseCompatibility(web1, web2).status, 'exact')
  assert.equal(diagnoseSchemaCompatibility(BROWSER_SKILL_SCHEMA, extractSchemaSummary(web2)).status, 'exact')

  const mail1 = buildSourcePayload('mail', [
    { id: '19a', title: 'فاکتور شماره ۱۰۱', from: 'billing@example.org', date: '2026-12-19', text: 'مبلغ کل: 450000\nوضعیت: پرداخت شده' },
  ])
  const mailEmpty = buildSourcePayload('mail', [])
  assert.equal(diagnoseCompatibility(mail1, mailEmpty).status, 'exact')
  assert.equal(diagnoseSchemaCompatibility(MAIL_SKILL_SCHEMA, extractSchemaSummary(mail1)).status, 'exact')
  assert.equal(schemaForSourceKind('browser'), BROWSER_SKILL_SCHEMA)
  assert.equal(schemaForSourceKind('mail'), MAIL_SKILL_SCHEMA)

  assert.throws(
    () => buildSourcePayload('mail', [{ id: '1', title: 'key', from: 'a@b.c', date: 'now', text: 'api_key="sk-xxxxxxxxxxxxxxxxxxxxxx"' }]),
    SyntaxError
  )
})

test('end-to-end Browser and Gmail executable skills learn without leaking private emails to LLM and replay at $0 cost', async t => {
  const { mkdtempSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { openStore } = await import('../api/store.mjs')
  const { createBudget } = await import('../api/budget.mjs')
  const { createAgent } = await import('../api/agent.mjs')
  const { createTrust } = await import('../api/trust.mjs')
  const { createSites } = await import('../api/sites.mjs')
  const { MemoryGraph } = await import('../memory/index.mjs')
  const { createDeviceBridge } = await import('../devices/server.mjs')

  const dir = mkdtempSync(join(tmpdir(), 'live-source-skill-'))
  const env = { MASTER_SECRET: 'fictional-secret-in-tests-only'.repeat(2), DEFAULT_MODEL: 'deepseek/deepseek-v4.1-flash', OPENROUTER_API_KEY: 'synthetic' }
  const store = openStore(join(dir, 'state.db'), env)
  t.after(() => {
    store.db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const uid = await store.register('owner', 'correct-horse-battery-staple', undefined, true)
  const budget = createBudget(store.db, { env })
  const trust = createTrust(store)
  const memory = new MemoryGraph(store.db)
  const devices = createDeviceBridge(store)
  const sites = createSites(store, { baseUrl: 'https://app.example.test' })

  let inboxItems = [
    { id: 'mail-1', subject: 'فاکتور محرمانه مشتری سپهر', from: 'billing@example.org', date: '2026-12-19', body: 'مشتری_محرمانه_سپهر\nAMOUNT:120\nAMOUNT:80' },
  ]
  let webPages = {
    'https://example.org/day1': { title: 'قیمت روز ۱', text: 'AMOUNT:300\nAMOUNT:150' },
    'https://example.org/day2': { title: 'قیمت روز ۲', text: 'AMOUNT:900\nAMOUNT:100' },
  }

  const sumAmounts = payload => {
    const items = payload.kind === 'mail' ? payload.messages : payload.pages
    let total = 0
    for (const item of items) {
      for (const line of item.lines || []) {
        const m = /^AMOUNT:(\d+)$/.exec(line)
        if (m) total += Number(m[1])
      }
    }
    return [{ منبع: payload.kind, مجموع: total }]
  }

  const primaryCode = 'export function report(input) {\n  const list = input.kind === "mail" ? input.messages : input.pages;\n  let total = 0;\n  for (const x of list) for (const l of x.lines) { const m = /^AMOUNT:(\\d+)$/.exec(l); if (m) total += Number(m[1]); }\n  return [{ منبع: input.kind, مجموع: total }];\n}\n'
  const alternateCode = 'export function report(input) {\n  const arr = (input.messages || input.pages || []).flatMap(x => x.lines);\n  const total = arr.reduce((s, l) => s + (l.startsWith("AMOUNT:") ? Number(l.slice(7)) : 0), 0);\n  return [{ منبع: input.kind, مجموع: total }];\n}\n'

  const llmPrompts = []
  let llmCalls = 0
  const agent = createAgent({
    env,
    store,
    budget,
    trust,
    memory,
    devices,
    sites,
    channels: {
      status: () => ({ gmail: { connected: true, read: true, drafts: false, email: 'owner@example.org' } }),
      gmailSearch: async () => inboxItems.map(({ id }) => ({ id })),
      gmailRead: async (_, { id }) => {
        const found = inboxItems.find(m => m.id === id)
        return { ...found, truncated: false }
      },
    },
    screens: {
      browser: {
        slotForUser: () => true,
        isolated: () => ({
          action: async (_, { url }) => ({ url, title: webPages[url].title, text: webPages[url].text }),
          close: async () => {},
        }),
      },
    },
    async forge({ commands, files }) {
      const label = commands[0].split('\n')[0]
      const emit = (k, v) => ({ files, ok: true, tests: 1, log: k + ' ' + JSON.stringify(v) })
      if (label.startsWith('# world-code ')) {
        const failed = files['report.mjs'].includes('return null')
        const res = emit('WORLD_CODE', { state: failed ? 'fail' : 'pass', total: 2, passed: failed ? 0 : 2, complete: true, digest: 'e'.repeat(64) })
        return failed ? { ...res, ok: false, error: 'shell' } : res
      }
      if (files['vectors.py']) {
        const vecs = Array.from({ length: 12 }, (_, i) => [{
          kind: 'mail',
          messages: [{ id: 'v' + i, subject: 's', from: 'a@b.c', date: '2026', text: 'AMOUNT:' + (i * 10), lines: ['AMOUNT:' + (i * 10)] }],
        }])
        return emit('WORLD_INPUTS', vecs)
      }
      if (files['draft.json']) return emit('WORLD_DOMAIN', JSON.parse(files['draft.json']).map(() => true))
      if (files['vectors.json']) {
        const rows = JSON.parse(files['vectors.json'])
        return emit('WORLD_CASES', rows.map(([inp]) => ({ args: [inp], expected: sumAmounts(inp) })))
      }
      const inputs = JSON.parse(files['world_inputs.json']).inputs
      return emit('WORLD_VALUES', inputs.map(([inp]) => sumAmounts(inp)))
    },
    async complete({ messages, onUsage }) {
      llmCalls++
      llmPrompts.push(JSON.stringify(messages))
      onUsage(0.0003)
      const sys = messages[0].content
      if (sys.includes('def cases()')) {
        return { content: JSON.stringify({ file: 'report.mjs', fn: 'report', program: 'def cases():\n    for i in range(12): yield [{"kind":"mail","messages":[]}]' }) }
      }
      if (sys.includes('def valid(')) {
        return { content: JSON.stringify({ program: 'def valid(arg0): return True' }) }
      }
      if (sys.includes('def solve')) {
        return { content: JSON.stringify({ file: 'report.mjs', fn: 'report', program: 'def solve(arg0): return [{"منبع": arg0["kind"], "مجموع": 0}]' }) }
      }
      // Candidate proposals (direct vs alternate)
      const code = llmCalls % 2 === 1 ? primaryCode : alternateCode
      return { content: JSON.stringify({ edits: [{ name: 'report.mjs', text: code }] }) }
    },
  })

  // 1) Train a Gmail Executable Skill
  const mailExamples = [
    [
      { kind: 'mail', messages: [{ id: '1', subject: 'تست ۱', from: 'a@b.c', date: 'd', text: 'AMOUNT:10', lines: ['AMOUNT:10'] }] },
      [{ منبع: 'mail', مجموع: 10 }],
    ],
    [
      { kind: 'mail', messages: [{ id: '2', subject: 'تست ۲', from: 'a@b.c', date: 'd', text: 'AMOUNT:25\nAMOUNT:5', lines: ['AMOUNT:25', 'AMOUNT:5'] }] },
      [{ منبع: 'mail', مجموع: 30 }],
    ],
  ]
  const literal = v => 'JSON.parse(' + JSON.stringify(JSON.stringify(v)) + ')'
  const mailFiles = {
    'report.mjs': 'export function report(input) { return null }\n',
    'report.test.mjs': "import test from 'node:test'\nimport assert from 'node:assert/strict'\nimport {report} from './report.mjs'\n" +
      mailExamples.map(([x, y], i) => "test('example " + i + "',()=>assert.deepEqual(report(" + literal(x) + ")," + literal(y) + "))").join('\n'),
  }
  const mailGoal = 'جمع مبالغ ایمیل‌ها را حساب کن.\nتابع report(input) را برای همهٔ ورودی‌ها پیاده کن. فقط از آرگومان تابع استفاده کن.'

  const learnStart = agent.start(uid, 'assistant', mailGoal, false, false, null, undefined, 'world', true, undefined, {
    kind: 'mail',
    strategy: 'selective',
    quick: false,
    skill: 'learn',
    query: 'from:billing@example.org',
    files: mailFiles,
  })
  await learnStart.task
  let turn = agent.history(uid, 'assistant').at(-1)
  assert.equal(turn.status, 'waiting')
  await agent.decide(uid, turn.id, turn.approval.nonce, true).task
  turn = agent.history(uid, 'assistant').at(-1)
  assert.equal(turn.status, 'done')

  // CRITICAL PRIVACY PROOF: Private Gmail content NEVER appeared in ANY LLM prompt!
  assert.doesNotMatch(llmPrompts.join('\n'), /مشتری_محرمانه_سپهر|فاکتور محرمانه/)
  assert.deepEqual(JSON.parse(agent.projects.source(uid, turn.id, 'result.json')), [{ منبع: 'mail', مجموع: 200 }])
  assert.match(agent.projects.source(uid, turn.id, 'result.csv'), /^\uFEFFمنبع,مجموع\r\nmail,200\r\n$/)

  // Bookmark the Gmail skill
  agent.projects.remember(uid, turn.id, true)
  const library = agent.projects.learned(uid, 'assistant')
  assert.equal(library.length, 1)
  assert.equal(library[0].sourceKind, 'mail')
  assert.equal(library[0].query, 'from:billing@example.org')

  // 2) Replay the Gmail skill on brand-new emails with personalRead trust enabled ->
  // ZERO approval pause AND ZERO LLM calls!
  trust.configure(uid, { personalRead: true })
  const callsBeforeReplay = llmCalls
  inboxItems = [
    { id: 'mail-2', subject: 'فاکتور جدید دی‌ماه', from: 'billing@example.org', date: '2026-12-20', body: 'AMOUNT:500\nAMOUNT:250' },
  ]
  const replayStart = agent.start(uid, 'assistant', mailGoal, false, false, null, undefined, 'world', true, undefined, {
    kind: 'mail',
    strategy: 'selective',
    quick: false,
    skill: turn.id,
    query: 'from:billing@example.org newer_than:1d',
  })
  await replayStart.task
  const [replayedTurn] = agent.projects.attach(uid, [agent.history(uid, 'assistant').at(-1)])
  assert.equal(replayedTurn.status, 'done')
  assert.equal(llmCalls, callsBeforeReplay)
  assert.equal(replayedTurn.project.world.calls, 0)
  assert.deepEqual(JSON.parse(agent.projects.source(uid, replayedTurn.id, 'result.json')), [{ منبع: 'mail', مجموع: 750 }])

  // 3) Train and zero-cost replay a Browser Executable Skill across two different live URLs!
  trust.configure(uid, { sandbox: true })
  const webExamples = [
    [
      { kind: 'browser', pages: [{ url: 'https://example.org/a', title: 'الف', text: 'AMOUNT:40', lines: ['AMOUNT:40'] }] },
      [{ منبع: 'browser', مجموع: 40 }],
    ],
    [
      { kind: 'browser', pages: [{ url: 'https://example.org/b', title: 'ب', text: 'AMOUNT:15\nAMOUNT:5', lines: ['AMOUNT:15', 'AMOUNT:5'] }] },
      [{ منبع: 'browser', مجموع: 20 }],
    ],
  ]
  const webFiles = {
    'report.mjs': 'export function report(input) { return null }\n',
    'report.test.mjs': "import test from 'node:test'\nimport assert from 'node:assert/strict'\nimport {report} from './report.mjs'\n" +
      webExamples.map(([x, y], i) => "test('example " + i + "',()=>assert.deepEqual(report(" + literal(x) + ")," + literal(y) + "))").join('\n'),
  }
  const webGoal = 'جمع مبالغ صفحهٔ وب را حساب کن.\nتابع report(input) را برای همهٔ ورودی‌ها پیاده کن. فقط از آرگومان تابع استفاده کن.'
  const webLearn = agent.start(uid, 'assistant', webGoal, false, false, null, undefined, 'world', true, undefined, {
    kind: 'browser',
    strategy: 'selective',
    quick: false,
    skill: 'learn',
    urls: ['https://example.org/day1'],
    files: webFiles,
  })
  await webLearn.task
  let webTurn = agent.history(uid, 'assistant').at(-1)
  assert.equal(webTurn.status, 'waiting')
  await agent.decide(uid, webTurn.id, webTurn.approval.nonce, true).task
  webTurn = agent.history(uid, 'assistant').at(-1)
  assert.equal(webTurn.status, 'done')
  assert.deepEqual(JSON.parse(agent.projects.source(uid, webTurn.id, 'result.json')), [{ منبع: 'browser', مجموع: 450 }])
  agent.projects.remember(uid, webTurn.id, true)

  // Replay Browser skill on day2 URL: auto-approved via sandbox=true AND zero LLM calls!
  const callsBeforeWebReplay = llmCalls
  const webReplay = agent.start(uid, 'assistant', webGoal, false, false, null, undefined, 'world', true, undefined, {
    kind: 'browser',
    strategy: 'selective',
    quick: false,
    skill: webTurn.id,
    urls: ['https://example.org/day2'],
  })
  await webReplay.task
  const [webReplayedTurn] = agent.projects.attach(uid, [agent.history(uid, 'assistant').at(-1)])
  assert.equal(webReplayedTurn.status, 'done')
  assert.equal(llmCalls, callsBeforeWebReplay)
  assert.equal(webReplayedTurn.project.world.calls, 0)
  assert.deepEqual(JSON.parse(agent.projects.source(uid, webReplayedTurn.id, 'result.json')), [{ منبع: 'browser', مجموع: 1000 }])
})
