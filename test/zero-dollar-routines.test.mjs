import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createChannels } from '../channels/index.mjs'
import { createAgent } from '../api/agent.mjs'
import { createBudget } from '../api/budget.mjs'
import { createRoutines } from '../api/routines.mjs'
import { summarizePilotTelemetry } from '../api/pilot-telemetry.mjs'
import { openStore } from '../api/store.mjs'
import { buildSourcePayload } from '../api/source-skill.mjs'
import { digestSuite } from '../api/world-verify.mjs'
import { MemoryGraph } from '../memory/index.mjs'

const sha = v => createHash('sha256').update(JSON.stringify(v)).digest('hex')

test('telegramNotify pushes protected alerts only to linked accounts and stops immediately on disconnect', async t => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const sent = []
  const channels = createChannels(db, {
    env: { TELEGRAM_BOT_TOKEN: '777:valid_test_bot_token_123456' },
    baseUrl: 'https://app.inobot.example',
    secret: 's'.repeat(32),
    fetch: async (url, init) => {
      const body = JSON.parse(init.body)
      if (url.endsWith('/sendMessage')) {
        sent.push(body)
        return Response.json({ ok: true, result: { message_id: sent.length } })
      }
      if (url.endsWith('/getUpdates')) {
        return Response.json({ ok: true, result: [] })
      }
      return Response.json({ ok: true, result: { id: 777, is_bot: true, username: 'hamrah_bot' } })
    },
  })

  // Unlinked user -> 0 network calls
  assert.deepEqual(await channels.telegramNotify('u1', 'سلام'), { sent: false })
  assert.equal(sent.length, 0)

  // Pair user u1 in SQLite (simulating completed /start <code>)
  channels.telegramLink('u1')
  db.prepare('UPDATE channel_telegram SET chat_id=987654, binding=?, code_hash=NULL, expires=NULL WHERE user_id=?')
    .run('bind-1', 'u1')

  const ok = await channels.telegramNotify('u1', '🔔 تغییر جدید قیمت: ۱۲۰۰')
  assert.deepEqual(ok, { sent: true })
  assert.equal(sent.length, 1)
  assert.equal(sent[0].chat_id, 987654)
  assert.equal(sent[0].protect_content, true)
  assert.equal(sent[0].link_preview_options.is_disabled, true)
  assert.match(sent[0].text, /۱۲۰۰/)

  // After disconnect -> 0 additional sends
  await channels.disconnect('u1', 'telegram')
  assert.deepEqual(await channels.telegramNotify('u1', 'پیام بعد از قطع'), { sent: false })
  assert.equal(sent.length, 1)
})

test('zero-dollar scheduled web & Gmail skill routines run in Forge at $0, suppress unchanged noise, push Telegram on real change, and count in pilot telemetry', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'zero-dollar-routine-'))
  const env = { OPENROUTER_API_KEY: 'synthetic', DEFAULT_MODEL: 'deepseek/deepseek-v4.1-flash', MONTHLY_USD: '12' }
  const store = openStore(dir, env)
  t.after(() => {
    store.db.close()
    rmSync(dir, { recursive: true, force: true })
  })

  const uid = 'u-owner', bot = 'assistant'
  store.run('INSERT INTO accounts (id,name) VALUES (?,?)', uid, 'amir')
  store.run('INSERT INTO bots VALUES (?,?,?,?,?)', uid, bot, 'همراه', 'assistant', '')
  store.put(uid, 'owner', true)

  let livePageText = 'Header banner v1\nPRICE=1450\nUpdated at 08:00'
  let gmailEmail = 'amir@example.org'
  const telegramMessages = []
  let llmCalls = 0

  const extractPrice = payload => {
    const line = (payload.pages?.[0]?.lines || []).find(l => l.startsWith('PRICE='))
    return { price: line ? Number(line.split('=')[1]) : null }
  }

  const goal = 'قیمت فعلی را با report(input) از صفحه استخراج کن.'
  const primarySrc = 'export function report(input) { const l = input.pages[0].lines.find(x => x.startsWith("PRICE=")); return { price: l ? Number(l.slice(6)) : null } }\n'
  const otherSrc = 'export function report(input) { for (const x of input.pages[0].lines) if (x.startsWith("PRICE=")) return { price: +x.split("=")[1] }; return { price: null } }\n'
  const testSrc = "import test from 'node:test'\nimport assert from 'node:assert/strict'\nimport {report} from './report.mjs'\ntest('example 0',()=>assert.deepEqual(report({kind:'browser',pages:[{url:'https://shop.example.org/p',title:'T',text:'PRICE=100',lines:['PRICE=100']}]}),{price:100}))\n"
  const specFiles = { 'report.mjs': 'export function report(input) { return null }\n', 'report.test.mjs': testSrc }
  const trainData = buildSourcePayload('browser', [{ url: 'https://shop.example.org/prices', title: 'Prices', text: 'PRICE=1200' }])
  const regressionSample = buildSourcePayload('browser', [{ url: 'https://shop.example.org/prices', title: 'Prices', text: 'PRICE=900' }])
  const plan = {
    file: 'report.mjs',
    fn: 'report',
    preserve: true,
    cases: [{ args: [regressionSample], expected: { price: 900 } }],
  }
  const trainOutText = JSON.stringify({ price: 1200 }, null, 2) + '\n'
  const primaryFiles = { ...specFiles, 'report.mjs': primarySrc }
  const otherFiles = { ...specFiles, 'report.mjs': otherSrc }
  const deliveredFiles = { ...primaryFiles, 'result.json': trainOutText }
  const proof = {
    version: 1,
    contract: sha([goal, specFiles, trainData, plan]),
    primary: primaryFiles,
    other: otherFiles,
    winner: sha(trainOutText),
  }

  // Mock offline Forge executing the saved skill deterministically with 0 network/LLM access
  const forge = async ({ files, commands }) => {
    const mode = commands[0].split('\n')[0].split(' ').at(-1)
    if (mode === 'chat') {
      return {
        ok: true,
        tests: 1,
        files: { ...files },
        log: 'WORLD_CODE ' + JSON.stringify({ passed: 1, total: 1, state: 'pass', digest: 'c'.repeat(64), complete: true }),
      }
    }
    const inputs = JSON.parse(files['world_inputs.json']).inputs
    return {
      ok: true,
      tests: 1,
      files: { ...files },
      log: 'WORLD_VALUES ' + JSON.stringify(inputs.map(([inp]) => extractPrice(inp))),
    }
  }

  const screens = {
    binding: () => null,
    close() {},
    browser: {
      slotForUser: () => 1,
      isolated: () => ({
        async action(_uid, act) {
          return { url: act.url, title: 'Shop Prices', text: livePageText, nextOffset: 0 }
        },
        async close() {},
      }),
    },
  }

  const channels = {
    status: () => ({
      gmail: { connected: true, read: true, drafts: false, email: gmailEmail },
      telegram: { configured: true, connected: true, username: 'hamrah_bot' },
    }),
    async telegramNotify(_uid, text) {
      telegramMessages.push(text)
      return { sent: true }
    },
  }

  const memory = new MemoryGraph(store.db)
  const budget = createBudget(store.db, { env })
  const agent = createAgent({
    store,
    env,
    memory,
    budget,
    channels,
    screens,
    forge,
    devices: { list: () => [] },
    sites: { get: () => null, list: () => [], serve: () => false },
    artifacts: { list: () => [], attach: (_u, turns) => turns },
    async complete() {
      llmCalls++
      throw new Error('Zero-dollar skill routine MUST NEVER invoke the LLM')
    },
  })

  // Seed the verified, remembered browser skill in SQLite
  const skillTurnId = '11111111-2222-4333-8444-555555555555'
  let clockMs = Date.parse('2026-12-19T05:29:00Z')
  store.run(
    "INSERT INTO turns (id,uid,bot,input,output,created,status,events,brief) VALUES (?,?,?,?,?,?,'done','[]',1)",
    skillTurnId, uid, bot, goal, 'مهارت ساخته شد', clockMs - 10_000,
  )
  agent.projects.save({
    id: skillTurnId,
    uid,
    bot,
    input: goal,
    project: {
      kind: 'world',
      phase: 'بررسی کامل شد',
      spec: { files: specFiles, editable: ['report.mjs'], tests: ['report.test.mjs'], language: 'node', urls: ['https://shop.example.org/prices'] },
      data: trainData,
      files: deliveredFiles,
      resultHash: sha(deliveredFiles),
      verificationPlan: plan,
      skillProof: proof,
      days: [{ evidence: { verification: { digest: digestSuite(plan) }, skill: { digest: sha(proof), result: sha(trainOutText), replayed: false, checks: 1, regressions: 1 } } }],
      world: { kind: 'browser', strategy: 'selective', skill: 'ready', method: 'direct', checks: 1 },
    },
  })
  assert.deepEqual(agent.projects.remember(uid, skillTurnId, true), { remembered: true })
  assert.equal(agent.projects.learned(uid, bot).length, 1)

  const routines = createRoutines(store, agent, { now: () => clockMs, channels })
  const { id: routineId } = routines.add(uid, {
    bot,
    time: '09:00',
    frequency: 'daily',
    skillTurn: skillTurnId,
    notifyOnChange: true,
    telegram: true,
  })

  const listed0 = routines.list(uid, bot)[0]
  assert.equal(listed0.zeroDollarSkill, true)
  assert.equal(listed0.skillKind, 'browser')

  // Run #1 (09:00 Tehran = 05:30 UTC): Baseline price 1450 -> posts alert #1 + pushes Telegram #1 at $0!
  clockMs = Date.parse('2026-12-19T05:30:00Z')
  routines.tick()
  await routines.drain()

  assert.equal(llmCalls, 0)
  assert.equal(budget.summary(uid).used, 0)
  assert.equal(telegramMessages.length, 1)
  assert.match(telegramMessages[0], /1450/)
  assert.equal(routines.list(uid, bot)[0].status, 'done')

  // Run #2 (Next day): Ad banner & timestamp on webpage changed, BUT extracted price is STILL 1450!
  // Must suppress duplicate chat & Telegram spam!
  livePageText = 'New Christmas Promo Banner!!\nPRICE=1450\nUpdated at 23:55'
  clockMs = Date.parse('2026-12-20T05:30:00Z')
  routines.tick()
  await routines.drain()

  assert.equal(llmCalls, 0)
  assert.equal(telegramMessages.length, 1, 'No Telegram spam when structured output did not change')
  assert.equal(routines.list(uid, bot)[0].status, 'unchanged')
  assert.equal(routines.list(uid, bot)[0].unchangedCount, 1)

  // Run #3 (Manual runNow after price drops to 1290): Detects real change -> posts chat turn + Telegram alert #2 at $0!
  livePageText = 'New Christmas Promo Banner!!\nPRICE=1290\nUpdated at 23:59'
  clockMs = Date.parse('2026-12-20T08:00:00Z')
  const manualRes = await routines.runNow(uid, routineId)
  assert.equal(manualRes.changed, true)
  assert.equal(manualRes.telegramSent, true)
  assert.equal(manualRes.costUSD, 0)
  assert.equal(llmCalls, 0)
  assert.equal(telegramMessages.length, 2)
  assert.match(telegramMessages[1], /1290/)

  // Verify PilotTelemetry counts both alerts as $0 zero-model replayed skill turns!
  const telemetry = summarizePilotTelemetry(store, { month: '2026-12' })
  assert.equal(telemetry.totals.billedModelUSD, 0)
  assert.ok(telemetry.totals.replayedSkillTurns >= 2)
  assert.equal(telemetry.totals.zeroModelTurns, telemetry.totals.completedTurns)

  // Revoking the skill blocks subsequent routine execution cleanly
  agent.projects.remember(uid, skillTurnId, false)
  await assert.rejects(() => routines.runNow(uid, routineId), { status: 409 })
})
