import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openStore } from '../api/store.mjs'
import { createBudget } from '../api/budget.mjs'
import { createTrust } from '../api/trust.mjs'
import { createSites } from '../api/sites.mjs'
import { createAgent } from '../api/agent.mjs'
import { createRoutines } from '../api/routines.mjs'
import { createEffectsLedger } from '../api/effects.mjs'
import { createForge } from '../api/forge.mjs'
import { MemoryGraph } from '../memory/index.mjs'
import { createDeviceBridge } from '../devices/server.mjs'
import { createTelegram } from '../channels/telegram.mjs'
import { extractSchemaSummary } from '../api/skill-data.mjs'
import { analyzeCompiledSkillCode, compileTabularContract, evaluateContractMatch, formatCanonicalAst } from '../api/skill-contract.mjs'
import { matchChatSkill } from '../api/skill-match.mjs'

const FORGE_SOCKET = process.env.FORGE_SOCKET || '/run/hamrah-forge/jobs.sock'
const realLinuxForge = existsSync(FORGE_SOCKET) ? createForge(FORGE_SOCKET) : null

// Execute actual compiled JavaScript skill modules (`report.mjs`) in real Linux Forge when available,
// or via real isolated Node ESM module evaluation on macOS dev hosts so every test verifies TRUE computed values!
async function evalJsModuleReport(code, input) {
  const b64 = Buffer.from(code, 'utf8').toString('base64')
  // Append unique comment fragment in data URL only if needed; identical code is pure deterministic function of `input`
  const mod = await import(`data:text/javascript;base64,${b64}`)
  return mod.report(structuredClone(input))
}

function createRealExecutingForge(sampleVectorsForGoal) {
  if (realLinuxForge) {
    return (job, sig) => realLinuxForge(job, sig || AbortSignal.timeout(30_000))
  }
  return async ({ commands, files }) => {
    const label = (commands?.[0] || '').split('\n')[0]
    const emit = (k, v) => ({ files, ok: true, tests: 1, log: `${k} ${JSON.stringify(v)}` })

    if (label.startsWith('# world-code ')) {
      const code = files['report.mjs'] || ''
      const unimplemented = /return\s+null\b/.test(code)
      let passed = !unimplemented
      if (passed && files['report.test.mjs']) {
        try {
          const out = await evalJsModuleReport(code, {
            columns: ['sales', 'cost', 'city'],
            rows: [
              { sales: 300, cost: 50, city: 'تهران' },
              { sales: 800, cost: 120, city: 'شیراز' },
            ],
          })
          passed = out !== null && typeof out === 'object' && Number.isFinite(out.total)
        } catch {
          passed = false
        }
      }
      const res = emit('WORLD_CODE', {
        state: passed ? 'pass' : 'fail',
        total: 2,
        passed: passed ? 2 : 0,
        complete: true,
        digest: 'c'.repeat(64),
      })
      return passed ? res : { ...res, ok: false, error: 'shell' }
    }
    if (files['vectors.py']) {
      return emit('WORLD_INPUTS', sampleVectorsForGoal())
    }
    if (files['draft.json']) {
      return emit('WORLD_DOMAIN', JSON.parse(files['draft.json']).map(() => true))
    }
    if (files['vectors.json']) {
      const rows = JSON.parse(files['vectors.json'])
      const refFn = globalThis.__currentRefEvaluator
      return emit('WORLD_CASES', rows.map(([inp]) => ({ args: [inp], expected: refFn(inp) })))
    }
    const inputs = JSON.parse(files['world_inputs.json']).inputs
    const results = []
    for (const [inp] of inputs) {
      results.push(await evalJsModuleReport(files['report.mjs'], inp))
    }
    return emit('WORLD_VALUES', results)
  }
}

test('P0-1a: Routine crash matrix (before call, after destination accept & before receipt, after receipt), 503 + unchanged source retry, and A->B->A occurrence IDs', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'p0-routine-effects-'))
  const store = openStore(join(dir, 'state.db'), { MASTER_SECRET: 'a'.repeat(64), MAX_USERS: '3' })
  t.after(() => {
    store.db.close()
    rmSync(dir, { recursive: true, force: true })
  })

  const uid = await store.register('owner', 'correct-horse-battery-staple', undefined, true)
  let clockMs = Date.parse('2026-12-20T06:00:00Z')
  const effects = createEffectsLedger(store, { now: () => clockMs })

  // Destination counters (counting actual effects at the external & internal destinations!)
  const telegramDestination = []
  const chatTurnDestination = []
  let telegramMode = 'ok' // 'ok' | 'reject_503' | 'crash_after_accept'

  const channels = {
    status: () => ({
      telegram: { configured: true, linked: true },
      gmail: { connected: true, read: true, drafts: true, email: 'owner@example.org' },
    }),
    telegramNotify: async (targetUid, text, { idempotencyKey } = {}) => {
      if (telegramMode === 'reject_503') {
        const err = new Error('Telegram upstream 503 Service Unavailable')
        err.status = 503
        err.rejected = true
        throw err
      }
      // Destination accepts message
      telegramDestination.push({ targetUid, text, idempotencyKey, at: clockMs })
      if (telegramMode === 'crash_after_accept') {
        const drop = new Error('Process killed / socket dropped after destination accepted message')
        drop.ambiguous = true
        throw drop
      }
      return { sent: true }
    },
  }

  let liveSource = { resultHash: 'hash-A', resultText: '{"price":100}', empty: false }
  const makeAgentStub = () => ({
    prepareSkillRoutine: (_u, _b, spec) => ({
      skillTurn: spec.skillTurn,
      kind: 'browser',
      title: 'پایش قیمت بازار',
      urls: ['https://example.org/market'],
      notifyOnChange: true,
      telegram: true,
    }),
    runSkillRoutine: async () => ({ ...liveSource }),
    recordSkillRoutineAlert: (u, b, payload) => {
      const turnId = `turn-${chatTurnDestination.length + 1}`
      chatTurnDestination.push({ turnId, uid: u, bot: b, ...payload })
      store.run(
        "INSERT INTO turns (id,uid,bot,input,output,created,status,events,brief) VALUES (?,?,?,?,?,?,'done','[]',1)",
        turnId,
        u,
        b,
        payload.input,
        payload.output,
        payload.created,
      )
      return turnId
    },
    start: () => ({ id: 'unused' }),
  })

  const routines1 = createRoutines(store, makeAgentStub(), { now: () => clockMs, channels, effects })
  const { id: rId } = routines1.add(uid, {
    bot: 'assistant',
    input: '',
    time: '10:00',
    frequency: '6h',
    skillTurn: '11111111-1111-4111-8111-111111111111',
  })

  // --- 1. Interruption BEFORE destination call (`status = 'planned'`) ---
  // Simulate crash right after atomic occurrence planning + schedule advance committed, before `telegramNotify` ran!
  const plannedTg1 = effects.plan({
    uid,
    ownerKind: 'routine',
    ownerId: rId,
    occurrenceSeq: 1,
    stepKey: 'alert',
    channel: 'telegram',
    target: uid,
    payload: { seq: 1, resultHash: 'hash-A' },
  })
  const plannedChat1 = effects.plan({
    uid,
    ownerKind: 'routine',
    ownerId: rId,
    occurrenceSeq: 1,
    stepKey: 'alert',
    channel: 'chat_turn',
    target: 'assistant',
    payload: { seq: 1, resultHash: 'hash-A' },
  })
  const meta0 = store.read(uid, 'skill-routine/' + rId)
  const nextSlot1 = Date.parse('2026-12-20T12:30:00Z')
  store.put(uid, 'skill-routine/' + rId, {
    ...meta0,
    occurrenceSeq: 1,
    activeOccurrence: { seq: 1, resultHash: 'hash-A', empty: false, resultText: '{"price":100}' },
    scheduledNextAt: nextSlot1,
    lastSourceHash: 'hash-A',
    lastSourceCheckedAt: clockMs,
  })
  store.run("UPDATE routines SET status='running', nextAt=? WHERE uid=? AND id=?", nextSlot1, uid, rId)
  assert.equal(telegramDestination.length, 0)

  // Restart fresh routines instance -> resumes from `planned` with the EXACT SAME `effectId`!
  clockMs += 2_000
  const routines2 = createRoutines(store, makeAgentStub(), { now: () => clockMs, channels })
  routines2.recover()
  await routines2.drain()

  assert.equal(telegramDestination.length, 1, 'Pre-call crash recovery must deliver exactly once')
  assert.equal(telegramDestination[0].idempotencyKey, plannedTg1.id, 'effectId must remain stable across pre-call recovery')
  assert.equal(chatTurnDestination.length, 1)
  assert.equal(effects.getById(plannedTg1.id).status, 'verified')
  assert.equal(effects.getById(plannedChat1.id).status, 'verified')
  assert.equal(routines2.list(uid, 'assistant')[0].status, 'done')

  // --- 2. Telegram 503 rejection + UNCHANGED source on next tick -> channel-only retry, 0 lost alerts, 0 duplicate chat turns ---
  liveSource = { resultHash: 'hash-B', resultText: '{"price":250}', empty: false }
  telegramMode = 'reject_503'
  clockMs = nextSlot1
  routines2.tick()
  await routines2.drain()

  const after503 = routines2.list(uid, 'assistant')[0]
  assert.equal(after503.status, 'retrying', '503 Telegram error must NOT mark routine done')
  assert.equal(after503.lastSourceHash, 'hash-B', 'Source freshness recorded separately from delivery status')
  assert.deepEqual(after503.channelStatus, { chat: 'verified', telegram: 'retryable_failed' })
  assert.equal(telegramDestination.length, 1, 'Rejected 503 did not deliver to Telegram')
  assert.equal(chatTurnDestination.length, 2, 'Internal chat turn committed once')

  const seq2TgEffect = effects.findEffect({
    uid,
    ownerKind: 'routine',
    ownerId: rId,
    occurrenceSeq: 2,
    stepKey: 'alert',
    channel: 'telegram',
  })
  assert.notEqual(seq2TgEffect.id, plannedTg1.id, 'Occurrence #2 has its own distinct effectId')
  assert.equal(seq2TgEffect.status, 'retryable_failed')

  // Next tick (+15s): source is STILL `hash-B` (unchanged!), Telegram recovers -> delivers alert with same `effectId`!
  telegramMode = 'ok'
  clockMs += 15_000
  routines2.tick()
  await routines2.drain()

  const afterRetry = routines2.list(uid, 'assistant')[0]
  assert.equal(afterRetry.status, 'done')
  assert.deepEqual(afterRetry.channelStatus, { chat: 'verified', telegram: 'verified' })
  assert.equal(telegramDestination.length, 2, 'Alert MUST NOT be lost when source is unchanged on retry tick')
  assert.equal(telegramDestination[1].idempotencyKey, seq2TgEffect.id, 'Retry uses the exact same stable effectId')
  assert.equal(chatTurnDestination.length, 2, 'Chat turn MUST NOT be duplicated during Telegram-only retry')

  // --- 3. Content reversion `A -> B -> A`: new occurrence with identical content `hash-A` gets a brand-new `occurrenceSeq = 3` & `effectId`! ---
  liveSource = { resultHash: 'hash-A', resultText: '{"price":100}', empty: false }
  clockMs = afterRetry.nextAt
  routines2.tick()
  await routines2.drain()

  assert.equal(telegramDestination.length, 3, 'Reverted A->B->A event is a new occurrence and must deliver')
  const seq3TgEffect = effects.findEffect({
    uid,
    ownerKind: 'routine',
    ownerId: rId,
    occurrenceSeq: 3,
    stepKey: 'alert',
    channel: 'telegram',
  })
  assert.notEqual(seq3TgEffect.id, plannedTg1.id, 'New occurrence with repeated content hash-A must have a fresh effectId')
  assert.notEqual(seq3TgEffect.id, seq2TgEffect.id)

  // --- 4. Interruption AFTER destination accepted & BEFORE receipt saved (`executing -> unknown_delivery`) ---
  liveSource = { resultHash: 'hash-C', resultText: '{"price":330}', empty: false }
  telegramMode = 'crash_after_accept'
  clockMs = routines2.list(uid, 'assistant')[0].nextAt
  routines2.tick()
  await routines2.drain()

  assert.equal(telegramDestination.length, 4, 'Destination received hash-C once before crash')
  assert.equal(routines2.list(uid, 'assistant')[0].status, 'unknown_delivery')

  // Also test raw `status = 'executing'` left in SQLite by SIGKILL before catch handler could run!
  const seq5Next = routines2.list(uid, 'assistant')[0].nextAt
  const sigkillTg = effects.plan({
    uid,
    ownerKind: 'routine',
    ownerId: rId,
    occurrenceSeq: 5,
    stepKey: 'alert',
    channel: 'telegram',
    target: uid,
    payload: { seq: 5, resultHash: 'hash-D' },
  })
  effects.plan({
    uid,
    ownerKind: 'routine',
    ownerId: rId,
    occurrenceSeq: 5,
    stepKey: 'alert',
    channel: 'chat_turn',
    target: 'assistant',
    payload: { seq: 5, resultHash: 'hash-D' },
  })
  // Simulate SIGKILL right after `status='executing'` and destination push
  store.run("UPDATE external_effects SET status='executing', attempts=1 WHERE id=?", sigkillTg.id)
  telegramDestination.push({ targetUid: uid, text: 'sigkill-delivered', idempotencyKey: sigkillTg.id, at: clockMs })
  const metaBeforeSigkill = store.read(uid, 'skill-routine/' + rId)
  store.put(uid, 'skill-routine/' + rId, {
    ...metaBeforeSigkill,
    occurrenceSeq: 5,
    activeOccurrence: { seq: 5, resultHash: 'hash-D', empty: false, resultText: '{"price":410}' },
    scheduledNextAt: seq5Next,
    lastSourceHash: 'hash-D',
  })
  store.run("UPDATE routines SET status='running' WHERE uid=? AND id=?", uid, rId)

  telegramMode = 'ok'
  clockMs += 3_000
  const routines3 = createRoutines(store, makeAgentStub(), { now: () => clockMs, channels })
  routines3.recover()
  await routines3.drain()

  assert.equal(telegramDestination.length, 5, 'SIGKILL after dispatch MUST NOT re-send Telegram message on recovery')
  assert.equal(effects.getById(sigkillTg.id).status, 'unknown_delivery')
  assert.equal(routines3.list(uid, 'assistant')[0].status, 'unknown_delivery')

  // --- 5. Interruption AFTER receipt saved (`status = 'verified'`), before routine finalized ---
  const seq6Next = routines3.list(uid, 'assistant')[0].nextAt
  const postReceiptTg = effects.plan({
    uid,
    ownerKind: 'routine',
    ownerId: rId,
    occurrenceSeq: 6,
    stepKey: 'alert',
    channel: 'telegram',
    target: uid,
    payload: { seq: 6, resultHash: 'hash-E' },
  })
  effects.plan({
    uid,
    ownerKind: 'routine',
    ownerId: rId,
    occurrenceSeq: 6,
    stepKey: 'alert',
    channel: 'chat_turn',
    target: 'assistant',
    payload: { seq: 6, resultHash: 'hash-E' },
  })
  telegramDestination.push({ targetUid: uid, text: 'already-verified', idempotencyKey: postReceiptTg.id, at: clockMs })
  effects.markVerified(postReceiptTg.id, { sent: true })
  const metaPostReceipt = store.read(uid, 'skill-routine/' + rId)
  store.put(uid, 'skill-routine/' + rId, {
    ...metaPostReceipt,
    occurrenceSeq: 6,
    activeOccurrence: { seq: 6, resultHash: 'hash-E', empty: false, resultText: '{"price":520}' },
    scheduledNextAt: seq6Next,
    lastSourceHash: 'hash-E',
  })
  store.run("UPDATE routines SET status='running' WHERE uid=? AND id=?", uid, rId)

  const countBeforePostReceiptRecover = telegramDestination.length
  const routines4 = createRoutines(store, makeAgentStub(), { now: () => clockMs, channels })
  routines4.recover()
  await routines4.drain()

  assert.equal(telegramDestination.length, countBeforePostReceiptRecover, 'Post-receipt recovery must never re-send')
  assert.equal(routines4.list(uid, 'assistant')[0].status, 'done')
})

test('P0-1b: Chat tool crash recovery — [remember, gmail_draft] never double-creates draft on SIGKILL, and desk_write reconciles via desk_inspect', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'p0-chat-effects-'))
  const env = { MASTER_SECRET: 'b'.repeat(64), DEFAULT_MODEL: 'deepseek/deepseek-v4.1-flash', OPENROUTER_API_KEY: 'synthetic' }
  const store = openStore(join(dir, 'state.db'), env)
  t.after(() => {
    store.db.close()
    rmSync(dir, { recursive: true, force: true })
  })

  const uid = await store.register('owner', 'correct-horse-battery-staple', undefined, true)
  const budget = createBudget(store.db, { env })
  const trust = createTrust(store)
  trust.configure(uid, { sandbox: true, personalRead: true, workspaceWrite: true })
  const memory = new MemoryGraph(store.db)
  const devices = createDeviceBridge(store)
  const sites = createSites(store, { baseUrl: 'https://app.example.test' })
  const effects = createEffectsLedger(store)

  let llmCalls = 0
  let gmailDraftCalls = 0
  let deskWriteCalls = 0
  const cloudDeskFiles = new Map()
  let hangGmailAfterAccept = true
  let hangDeskAfterAccept = false
  let gmailAcceptedResolve

  const gmailAcceptedPromise = new Promise(resolve => {
    gmailAcceptedResolve = resolve
  })

  let rejectFrozenCalls
  const frozenBarrier = new Promise((_, reject) => {
    rejectFrozenCalls = reject
  })
  frozenBarrier.catch(() => {})

  const cloudScreenMock = {
    status: () => ({ cloud: true, sharing: [] }),
    binding: () => 'cloud-session-1',
    cloud: async (_u, action) => {
      if (action.kind === 'write') {
        deskWriteCalls++
        cloudDeskFiles.set(action.name, action.text)
        if (hangDeskAfterAccept) {
          deskAcceptedResolve()
          await frozenBarrier
        }
        return { name: action.name, verified: true, title: action.name }
      }
      if (action.kind === 'inspect') {
        const names = [...cloudDeskFiles.keys()]
        const last = names.at(-1) || ''
        return { files: names, title: last, text: cloudDeskFiles.get(last) || '' }
      }
      if (action.kind === 'open') {
        return { title: action.name, text: cloudDeskFiles.get(action.name) || '' }
      }
      return {}
    },
  }
  let deskAcceptedResolve
  const deskAcceptedPromise = new Promise(resolve => {
    deskAcceptedResolve = resolve
  })

  const makeAgent = ({ completeImpl }) =>
    createAgent({
      env,
      store,
      budget,
      trust,
      memory,
      devices,
      sites,
      effects,
      channels: {
        status: () => ({
          gmail: { connected: true, read: true, drafts: true, email: 'owner@example.org' },
          telegram: { configured: false, linked: false },
        }),
        gmailDraft: async (_u, draft) => {
          gmailDraftCalls++
          if (hangGmailAfterAccept) {
            gmailAcceptedResolve(draft)
            // Simulate process freeze/SIGKILL after Gmail server accepted the draft, before receipt reaches caller!
            await frozenBarrier
          }
          return { id: `draft-${gmailDraftCalls}` }
        },
      },
      screens: cloudScreenMock,
      complete: completeImpl,
    })

  // 1) `[remember, gmail_draft]` in one assistant turn -> SIGKILL mid-`gmail_draft` after destination accepted!
  const agent1 = makeAgent({
    completeImpl: async ({ onUsage }) => {
      llmCalls++
      onUsage(0.0001)
      return {
        content: null,
        tool_calls: [
          {
            id: 'call_rem_1',
            type: 'function',
            function: {
              name: 'remember',
              arguments: JSON.stringify({ subject: 'پروژه آلفا', predicate: 'وضعیت', object: 'در حال ممیزی' }),
            },
          },
          {
            id: 'call_draft_1',
            type: 'function',
            function: {
              name: 'gmail_draft',
              arguments: JSON.stringify({ to: 'cto@example.org', subject: 'گزارش آلفا', body: 'پیش‌نویس گزارش آماده است.' }),
            },
          },
        ],
      }
    },
  })

  const started = agent1.start(uid, 'assistant', 'وضعیت پروژه آلفا رو به خاطر بسپار و یک پیش‌نویس ایمیل برای cto@example.org بساز')
  await gmailAcceptedPromise

  // Verify SQLite state at the exact moment of SIGKILL:
  assert.equal(llmCalls, 1)
  assert.equal(gmailDraftCalls, 1, 'Destination accepted Gmail draft once before crash')
  assert.equal(memory.recall(uid, 'پروژه آلفا').length, 1, 'Memory fact committed atomically once')
  const inflightDraftEffect = effects.findEffect({
    uid,
    ownerKind: 'turn',
    ownerId: started.id,
    occurrenceSeq: 1,
    stepKey: 'call_draft_1',
    channel: 'gmail_draft',
  })
  assert.equal(inflightDraftEffect?.status, 'executing', 'Effect row must be persisted as executing BEFORE gmailDraft call')

  // Boot fresh server (`agent2`) on the SAME SQLite database and run `recover()`!
  hangGmailAfterAccept = false
  const agent2 = makeAgent({
    completeImpl: async () => {
      llmCalls++
      return { content: 'done' }
    },
  })
  agent2.recover()

  assert.equal(llmCalls, 1, 'Recovery must NOT make a duplicate LLM call')
  assert.equal(gmailDraftCalls, 1, 'Recovery MUST NOT create a duplicate Gmail draft (stays 1, never 2!)')
  assert.equal(memory.recall(uid, 'پروژه آلفا').length, 1, 'Memory fact stays 1')
  const reconciledDraftEffect = effects.getById(inflightDraftEffect.id)
  assert.equal(reconciledDraftEffect.status, 'unknown_delivery')
  const recoveredTurn = store.get('SELECT status, output FROM turns WHERE id=?', started.id)
  assert.equal(recoveredTurn.status, 'failed')
  assert.match(recoveredTurn.output, /نامشخص|تکرار/)

  // 2) `desk_write` crash mid-write after destination accepted -> `recover()` reconciles via `desk_inspect` to `verified` with 0 duplicate writes!
  hangDeskAfterAccept = true

  const agent3 = makeAgent({
    completeImpl: async ({ messages, onUsage }) => {
      onUsage(0.0001)
      const hasToolResult = messages.some(m => m.role === 'tool')
      if (!hasToolResult) {
        return {
          content: null,
          tool_calls: [
            {
              id: 'call_desk_1',
              type: 'function',
              function: {
                name: 'desk_write',
                arguments: JSON.stringify({ name: 'summary.txt', text: 'گزارش نهایی ذخیره شد.' }),
              },
            },
          ],
        }
      }
      return { content: 'فایل summary.txt با موفقیت ذخیره شد.' }
    },
  })

  const deskTurn = agent3.start(uid, 'assistant', 'فایل summary.txt را روی میزکار ذخیره کن', false, false, null, 'cloud')
  await deskAcceptedPromise
  assert.equal(deskWriteCalls, 1)
  const inflightDeskEffect = effects.findEffect({
    uid,
    ownerKind: 'turn',
    ownerId: deskTurn.id,
    occurrenceSeq: 1,
    stepKey: 'call_desk_1',
    channel: 'desk_write',
  })
  assert.equal(inflightDeskEffect?.status, 'executing')

  // Restart fresh agent4 on same SQLite DB -> reconciles via `desk_inspect` without a 2nd `desk_write`!
  hangDeskAfterAccept = false
  const agent4 = makeAgent({
    completeImpl: async ({ onUsage }) => {
      onUsage(0.0001)
      return { content: 'فایل summary.txt روی میزکار تأیید شد.' }
    },
  })
  agent4.recover()
  // Wait briefly for async `recoverableChat` turn completion
  for (let i = 0; i < 40; i++) {
    const row = store.get('SELECT status FROM turns WHERE id=?', deskTurn.id)
    if (row?.status === 'done') break
    await new Promise(r => setTimeout(r, 25))
  }

  assert.equal(deskWriteCalls, 1, 'Inspectable desk_write must reconcile via desk_inspect without writing twice')
  assert.equal(effects.getById(inflightDeskEffect.id).status, 'verified')
  assert.equal(store.get('SELECT status FROM turns WHERE id=?', deskTurn.id)?.status, 'done')

  // Drain frozen process-1 promises while DB is still open so node:test sees zero post-test async activity
  rejectFrozenCalls(Object.assign(new Error('SIGKILL'), { name: 'AbortError' }))
  await Promise.allSettled([started.task, deskTurn.task])
})

test('P0-2: Relational AST contract & end-to-end execution — role swap (800 vs 170), hardcoded city vs runtime param (300 vs 800), units, logic, and ambiguity', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'p0-skill-ast-'))
  const env = { MASTER_SECRET: 'c'.repeat(64), DEFAULT_MODEL: 'deepseek/deepseek-v4.1-flash', OPENROUTER_API_KEY: 'synthetic' }
  const store = openStore(join(dir, 'state.db'), env)
  t.after(() => {
    store.db.close()
    rmSync(dir, { recursive: true, force: true })
    delete globalThis.__currentRefEvaluator
  })

  const uid = await store.register('owner', 'correct-horse-battery-staple', undefined, true)
  const budget = createBudget(store.db, { env })
  const trust = createTrust(store)
  const memory = new MemoryGraph(store.db)
  const devices = createDeviceBridge(store)
  const sites = createSites(store, { baseUrl: 'https://app.example.test' })

  // --- Part A: Unit-level AST verification across English & Persian schemas, logic, units, top-k, and ambiguity ---
  const twoColSchema = extractSchemaSummary({
    columns: ['sales', 'cost'],
    rows: [
      { sales: 300, cost: 50 },
      { sales: 800, cost: 120 },
    ],
  })
  const cSalesWhereCost = compileTabularContract({
    text: 'جمع فروش ردیف‌هایی که هزینه‌شون بالای ۱۰۰ هست',
    schema: twoColSchema,
  })
  const cCostWhereSales = compileTabularContract({
    text: 'جمع هزینه ردیف‌هایی که فروششون بالای ۱۰۰ هست',
    schema: twoColSchema,
  })
  assert.equal(formatCanonicalAst(cSalesWhereCost), 'SELECT sum(sales) WHERE cost gt 100')
  assert.equal(formatCanonicalAst(cCostWhereSales), 'SELECT sum(cost) WHERE sales gt 100')
  assert.equal(evaluateContractMatch({ queryContract: cCostWhereSales, skillContract: cSalesWhereCost }).match, false)

  // Persian headers `فروش,هزینه` produce the same strict role distinction
  const faTwoColSchema = extractSchemaSummary({
    columns: ['فروش', 'هزینه'],
    rows: [{ فروش: 300, هزینه: 50 }],
  })
  const faA = compileTabularContract({ text: 'جمع فروش ردیف‌هایی که هزینه‌شون بالای ۱۰۰ هست', schema: faTwoColSchema })
  const faB = compileTabularContract({ text: 'جمع هزینه ردیف‌هایی که فروششون بالای ۱۰۰ هست', schema: faTwoColSchema })
  assert.equal(evaluateContractMatch({ queryContract: faB, skillContract: faA }).match, false)

  // Paraphrases (trailing WHERE, leading WHERE, inline `با`) all match `cSalesWhereCost`!
  for (const paraphrase of [
    'مجموع فروش برای مواردی که هزینه بیشتر از ۱۰۰ است را حساب کن',
    'برای ردیف‌هایی که هزینه بالای 100 است، جمع فروش را حساب کن',
    'جمع فروش با هزینه بالای ۱۰۰ را حساب کن',
  ]) {
    const q = compileTabularContract({ text: paraphrase, schema: twoColSchema })
    assert.equal(
      evaluateContractMatch({ queryContract: q, skillContract: cSalesWhereCost }).match,
      true,
      `Paraphrase "${paraphrase}" should match ${formatCanonicalAst(cSalesWhereCost)} (got ${formatCanonicalAst(q)})`,
    )
  }

  // Units, boolean AND vs OR, Top-K direction, and Ambiguity fallbacks
  const tomanAst = compileTabularContract({ text: 'جمع فروش به تومان را حساب کن', schema: twoColSchema })
  const rialAst = compileTabularContract({ text: 'جمع فروش به ریال را حساب کن', schema: twoColSchema })
  assert.equal(evaluateContractMatch({ queryContract: rialAst, skillContract: tomanAst }).match, false)

  const andAst = compileTabularContract({ text: 'جمع فروش جایی که هزینه بالای ۱۰۰ و فروش بالای ۵۰۰ است', schema: twoColSchema })
  const orAst = compileTabularContract({ text: 'جمع فروش جایی که هزینه بالای ۱۰۰ یا فروش بالای ۵۰۰ است', schema: twoColSchema })
  assert.equal(evaluateContractMatch({ queryContract: orAst, skillContract: andAst }).match, false)

  const top3Ast = compileTabularContract({ text: 'جمع فروش ۳ ردیف اول را حساب کن', schema: twoColSchema })
  const bottom3Ast = compileTabularContract({ text: 'جمع فروش ۳ ردیف آخر را حساب کن', schema: twoColSchema })
  assert.equal(evaluateContractMatch({ queryContract: bottom3Ast, skillContract: top3Ast }).match, false)

  const mixedLogicAmbiguous = compileTabularContract({
    text: 'جمع فروش جایی که هزینه بالای ۱۰۰ و فروش بالای ۵۰۰ یا هزینه زیر ۲۰ است',
    schema: twoColSchema,
  })
  assert.equal(mixedLogicAmbiguous.ambiguous, true)
  assert.equal(evaluateContractMatch({ queryContract: mixedLogicAmbiguous, skillContract: andAst }).match, false)

  const unboundComparatorAmbiguous = compileTabularContract({
    text: 'جمع فروش جایی که بالای ۱۰۰ است',
    schema: twoColSchema,
  })
  assert.equal(unboundComparatorAmbiguous.ambiguous, true)

  // --- Part B: End-to-End Agent + World + Forge Execution Verifying BOTH Route Selection AND Computed Final Values! ---
  let currentPrimaryCode = ''
  let currentAlternateCode = ''
  let currentPythonSolve = ''
  let currentPythonCases = ''
  let llmCalls = 0

  const sampleVectors = () =>
    Array.from({ length: 10 }, (_, i) => [
      {
        columns: ['sales', 'cost', 'city'],
        rows: [
          { sales: 100 * (i + 1), cost: 60 + i * 20, city: 'تهران' },
          { sales: 250 * (i + 1), cost: 90 + i * 15, city: 'شیراز' },
        ],
      },
    ])

  const agent = createAgent({
    env,
    store,
    budget,
    trust,
    memory,
    devices,
    sites,
    channels: {
      status: () => ({
        gmail: { connected: false, read: false, drafts: false, email: '' },
        telegram: { configured: false, linked: false },
      }),
    },
    forge: createRealExecutingForge(sampleVectors),
    complete: async ({ messages, onUsage }) => {
      llmCalls++
      onUsage(0.0002)
      const sys = messages[0].content
      if (sys.includes('def cases()')) {
        return { content: JSON.stringify({ file: 'report.mjs', fn: 'report', program: currentPythonCases }) }
      }
      if (sys.includes('def valid(')) {
        return { content: JSON.stringify({ program: 'def valid(arg0): return True' }) }
      }
      if (sys.includes('def solve')) {
        return { content: JSON.stringify({ file: 'report.mjs', fn: 'report', program: currentPythonSolve }) }
      }
      const code = llmCalls % 2 === 1 ? currentPrimaryCode : currentAlternateCode
      return { content: JSON.stringify({ edits: [{ name: 'report.mjs', text: code }] }) }
    },
  })

  async function trainOrSolveCodeSkill({ bot, goal, csvText, primaryCode, alternateCode, refJs, pySolve }) {
    currentPrimaryCode = primaryCode
    currentAlternateCode = alternateCode
    currentPythonSolve = pySolve
    currentPythonCases =
      'def cases():\n' +
      '    for i in range(10):\n' +
      '        yield [{"columns":["sales","cost","city"],"rows":[{"sales":100*(i+1),"cost":60+i*20,"city":"تهران"},{"sales":250*(i+1),"cost":90+i*15,"city":"شیراز"}]}]'
    globalThis.__currentRefEvaluator = refJs

    const starterFiles = {
      'report.mjs': 'export function report(input) { return null }\n',
      'report.test.mjs':
        "import test from 'node:test'\nimport assert from 'node:assert/strict'\nimport { report } from './report.mjs'\n" +
        "test('basic', () => {\n  const r = report({ columns: ['sales','cost','city'], rows: [{ sales: 300, cost: 50, city: 'تهران' }, { sales: 800, cost: 120, city: 'شیراز' }] })\n" +
        "  assert.equal(typeof r?.total, 'number')\n})\n",
      'input.csv': csvText,
    }
    const started = agent.start(uid, bot, goal, false, false, null, undefined, 'world', true, undefined, {
      kind: 'code',
      strategy: 'selective',
      quick: false,
      skill: 'learn',
      files: starterFiles,
    })
    await started.task
    const waiting = agent.history(uid, bot).at(-1)
    assert.equal(waiting.status, 'waiting')
    const approved = agent.decide(uid, started.id, waiting.approval.nonce, true)
    await approved.task
    const [doneTurn] = agent.projects.attach(uid, [agent.history(uid, bot).at(-1)])
    assert.equal(doneTurn.status, 'done')
    const outputJson = JSON.parse(agent.projects.source(uid, started.id, 'result.json'))
    return { turnId: started.id, outputJson, worldCalls: doneTurn.project.world.calls }
  }

  async function runAutoChatReplay({ bot, chatPrompt }) {
    const beforeCalls = llmCalls
    const started = agent.start(uid, bot, chatPrompt)
    await started.task
    const waiting = agent.history(uid, bot).at(-1)
    assert.equal(waiting.status, 'waiting', 'Auto-matched skill proposes $0 replay confirmation')
    const approved = agent.decide(uid, started.id, waiting.approval.nonce, true)
    await approved.task
    const [doneTurn] = agent.projects.attach(uid, [agent.history(uid, bot).at(-1)])
    assert.equal(doneTurn.status, 'done')
    assert.equal(llmCalls, beforeCalls, '$0 skill replay MUST use 0 LLM calls')
    assert.equal(doneTurn.project.world.calls, 0)
    assert.equal(doneTurn.project.world.skill, 'replayed')
    return JSON.parse(agent.projects.source(uid, started.id, 'result.json'))
  }

  // ============================================================================
  // Scenario 1: Role-Swapped Table (`sales,cost`: `[300, 50]`, `[800, 120]`)
  //   - Skill 1: "جمع فروش ردیف‌هایی که هزینه‌شون بالای ۱۰۰ هست" -> 800
  //   - Paraphrase -> $0 replay -> 800
  //   - Role swap: "جمع هزینه ردیف‌هایی که فروششون بالای ۱۰۰ هست" -> rejects replay (null) -> solves to 170!
  // ============================================================================
  const csvTwoCol = 'sales,cost\n300,50\n800,120\n'
  const trainedSalesWhereCost = await trainOrSolveCodeSkill({
    bot: 'assistant',
    goal: 'جمع فروش ردیف‌هایی که هزینه‌شون بالای ۱۰۰ هست را با report(input) حساب کن',
    csvText: csvTwoCol,
    primaryCode:
      'export function report(input) {\n  let total = 0;\n  for (const r of input.rows) if (r.cost > 100) total += r.sales;\n  return { total };\n}\n',
    alternateCode:
      'export function report(input) {\n  return { total: input.rows.filter(r => r.cost > 100).reduce((acc, r) => acc + r.sales, 0) };\n}\n',
    refJs: inp => ({ total: inp.rows.filter(r => r.cost > 100).reduce((a, r) => a + r.sales, 0) }),
    pySolve: 'def solve(inp):\n    return {"total": sum(r["sales"] for r in inp["rows"] if r["cost"] > 100)}',
  })
  assert.deepEqual(trainedSalesWhereCost.outputJson, { total: 800 })
  agent.projects.remember(uid, trainedSalesWhereCost.turnId, true)

  // 1a) Paraphrased request with same semantic roles -> $0 replay AND verified output = 800!
  const replay800 = await runAutoChatReplay({
    bot: 'assistant',
    chatPrompt: `مجموع فروش برای مواردی که هزینه بیشتر از ۱۰۰ است را حساب کن:\n\`\`\`csv\n${csvTwoCol}\`\`\``,
  })
  assert.deepEqual(replay800, { total: 800 })

  // 1b) Role-swapped request ("جمع هزینه ردیف‌هایی که فروششون بالای ۱۰۰ هست") -> MUST reject saved skill (`null`) AND solve to `170`!
  const swappedPrompt = `جمع هزینه ردیف‌هایی که فروششون بالای ۱۰۰ هست را حساب کن:\n\`\`\`csv\n${csvTwoCol}\`\`\``
  const swappedMatch = matchChatSkill({
    input: swappedPrompt,
    skills: agent.projects.learned(uid, 'assistant'),
  })
  assert.equal(swappedMatch, null, 'Role-swapped query MUST NOT match sum(sales) WHERE cost > 100')

  const solvedCostWhereSales = await trainOrSolveCodeSkill({
    bot: 'assistant',
    goal: 'جمع هزینه ردیف‌هایی که فروششون بالای ۱۰۰ هست را با report(input) حساب کن',
    csvText: csvTwoCol,
    primaryCode:
      'export function report(input) {\n  let total = 0;\n  for (const r of input.rows) if (r.sales > 100) total += r.cost;\n  return { total };\n}\n',
    alternateCode:
      'export function report(input) {\n  return { total: input.rows.filter(r => r.sales > 100).reduce((acc, r) => acc + r.cost, 0) };\n}\n',
    refJs: inp => ({ total: inp.rows.filter(r => r.sales > 100).reduce((a, r) => a + r.cost, 0) }),
    pySolve: 'def solve(inp):\n    return {"total": sum(r["cost"] for r in inp["rows"] if r["sales"] > 100)}',
  })
  assert.deepEqual(solvedCostWhereSales.outputJson, { total: 170 }, 'Role-swapped request must compute 170, never 800')

  // ============================================================================
  // Scenario 2: Hardcoded Bound Constant ('تهران' = 300) vs Declared Runtime Parameter (`input.params.city` -> 'شیراز' = 800)
  // ============================================================================
  const csvWithCity = 'sales,cost,city\n300,50,تهران\n800,120,شیراز\n'

  // Create dedicated bots so each skill library is isolated and crystal clear
  store.run('INSERT INTO bots (uid,id,name,role,instructions) VALUES (?,?,?,?,?)', uid, 'bot-const', 'ثابت', 'assistant', '')
  store.run('INSERT INTO bots (uid,id,name,role,instructions) VALUES (?,?,?,?,?)', uid, 'bot-param', 'پارامتری', 'assistant', '')

  // 2a) Non-parameterized hardcoded skill (`r.city === 'تهران'`)
  const hardcodedTehran = await trainOrSolveCodeSkill({
    bot: 'bot-const',
    goal: 'جمع فروش تهران را با report(input) حساب کن',
    csvText: csvWithCity,
    primaryCode:
      'export function report(input) {\n  return { total: input.rows.filter(r => r.city === "تهران").reduce((s, r) => s + r.sales, 0) };\n}\n',
    alternateCode:
      'export function report(input) {\n  let total = 0;\n  for (const r of input.rows) if (r.city === "تهران") total += r.sales;\n  return { total };\n}\n',
    refJs: inp => ({ total: inp.rows.filter(r => r.city === 'تهران').reduce((a, r) => a + r.sales, 0) }),
    pySolve: 'def solve(inp):\n    return {"total": sum(r["sales"] for r in inp["rows"] if r["city"] == "تهران")}',
  })
  assert.deepEqual(hardcodedTehran.outputJson, { total: 300 })
  agent.projects.remember(uid, hardcodedTehran.turnId, true)

  // Paraphrase for Tehran -> $0 replay -> 300
  const replayTehranConst = await runAutoChatReplay({
    bot: 'bot-const',
    chatPrompt: `مجموع فروش شهر تهران را حساب کن:\n\`\`\`csv\n${csvWithCity}\`\`\``,
  })
  assert.deepEqual(replayTehranConst, { total: 300 })

  // Shiraz against hardcoded Tehran skill -> MUST reject (`null`), NEVER return 300!
  const shirazAgainstConst = matchChatSkill({
    input: `جمع فروش شیراز را حساب کن:\n\`\`\`csv\n${csvWithCity}\`\`\``,
    skills: agent.projects.learned(uid, 'bot-const'),
  })
  assert.equal(shirazAgainstConst, null, 'Hardcoded Tehran skill MUST NOT replay for Shiraz')

  // 2b) Parameterized skill (`const target = input.params?.city ?? "تهران"`)
  const paramCitySkill = await trainOrSolveCodeSkill({
    bot: 'bot-param',
    goal: 'جمع فروش تهران را با report(input) حساب کن',
    csvText: csvWithCity,
    primaryCode:
      'export function report(input) {\n  const city = input.params?.city ?? "تهران";\n  return { total: input.rows.filter(r => r.city === city).reduce((s, r) => s + r.sales, 0) };\n}\n',
    alternateCode:
      'export function report(input) {\n  const target = input.params?.city || "تهران";\n  let total = 0;\n  for (const r of input.rows) if (r.city === target) total += r.sales;\n  return { total };\n}\n',
    refJs: inp => {
      const c = inp.params?.city ?? 'تهران'
      return { total: inp.rows.filter(r => r.city === c).reduce((a, r) => a + r.sales, 0) }
    },
    pySolve:
      'def solve(inp):\n    c = (inp.get("params") or {}).get("city") or "تهران"\n    return {"total": sum(r["sales"] for r in inp["rows"] if r["city"] == c)}',
  })
  assert.deepEqual(paramCitySkill.outputJson, { total: 300 })
  agent.projects.remember(uid, paramCitySkill.turnId, true)

  // Shiraz against parameterized skill -> $0 replay with `skillParams: { city: 'شیراز' }` injected into Forge -> outputs `800`!
  const shirazParamMatch = matchChatSkill({
    input: `جمع فروش شیراز را حساب کن:\n\`\`\`csv\n${csvWithCity}\`\`\``,
    skills: agent.projects.learned(uid, 'bot-param'),
  })
  assert.equal(shirazParamMatch?.kind, 'replay')
  assert.deepEqual(shirazParamMatch?.workflow?.skillParams, { city: 'شیراز' })

  const replayShiraz800 = await runAutoChatReplay({
    bot: 'bot-param',
    chatPrompt: `جمع فروش شیراز را حساب کن:\n\`\`\`csv\n${csvWithCity}\`\`\``,
  })
  assert.deepEqual(replayShiraz800, { total: 800 }, 'Parameterized skill replay for Shiraz must inject params.city and compute 800')

  // Even when a brand-new CSV has NO 'تهران' row at all (`شیراز` = 900, `اصفهان` = 500), parameterized replay computes `900` at $0!
  const csvWithoutTehran = 'sales,cost,city\n900,110,شیراز\n500,80,اصفهان\n'
  const replayShiraz900 = await runAutoChatReplay({
    bot: 'bot-param',
    chatPrompt: `جمع فروش شیراز را حساب کن:\n\`\`\`csv\n${csvWithoutTehran}\`\`\``,
  })
  assert.deepEqual(replayShiraz900, { total: 900 })

  // Destructured `const { city = 'تهران' } = input.params ?? {}` is also recognized as a verified runtime parameter
  const destructuredInfo = analyzeCompiledSkillCode('export function report(input) { const { city = "تهران", minCost = 100 } = input.params ?? {}; return city }')
  assert.deepEqual(destructuredInfo.runtimeParams, ['city', 'minCost'])
})

test('P0-1c: Telegram transport notify distinguishes explicit HTTP 503 / pre-connect DNS/refused rejection from ambiguous mid-flight drops', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'p0-tg-transport-'))
  const store = openStore(join(dir, 'state.db'), { MASTER_SECRET: 'd'.repeat(64), MAX_USERS: '3' })
  t.after(() => {
    store.db.close()
    rmSync(dir, { recursive: true, force: true })
  })

  let fetchImpl = async () => ({ ok: true, status: 200, json: async () => ({ ok: true }) })
  const tg = createTelegram(store.db, {
    token: '123456789:AAFakeTokenForUnitTest1234567890',
    fetch: (...args) => fetchImpl(...args),
    username: 'hamrah_test_bot',
  })

  // Unlinked user returns `{ sent: false }` without extra properties
  assert.deepEqual(await tg.notify('u-unlinked', 'سلام'), { sent: false })

  store.db
    .prepare('INSERT INTO channel_telegram (user_id, bot, chat_id, binding) VALUES (?, ?, ?, ?)')
    .run('u1', '123456789', 987654321, 'bind-1')

  // 1) Explicit HTTP 503 -> throws `{ status: 503, rejected: true }` (retryable, never silent loss!)
  fetchImpl = async () => ({ ok: false, status: 503, json: async () => ({ ok: false }) })
  await assert.rejects(() => tg.notify('u1', 'هشدار ۱'), err => err.status === 503 && err.rejected === true)

  // 2) Undici-style pre-connect `TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } })` -> `{ rejected: true, ambiguous: false }`
  fetchImpl = async () => {
    throw new TypeError('fetch failed', { cause: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }) })
  }
  await assert.rejects(() => tg.notify('u1', 'هشدار ۲'), err => err.status === 503 && err.rejected === true && err.ambiguous === false)

  // 3) Mid-flight socket reset `ECONNRESET` after request sent -> `{ rejected: false, ambiguous: true }` (triggers `unknown_delivery`, no resend!)
  fetchImpl = async () => {
    throw new TypeError('fetch failed', { cause: Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }) })
  }
  await assert.rejects(() => tg.notify('u1', 'هشدار ۳'), err => err.status === 503 && err.rejected === false && err.ambiguous === true)

  // 4) Clean 200 OK -> `{ sent: true }`
  fetchImpl = async () => ({ ok: true, status: 200, json: async () => ({ ok: true }) })
  assert.deepEqual(await tg.notify('u1', 'هشدار ۴'), { sent: true })
})
