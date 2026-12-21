import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { createAgent } from '../api/agent.mjs'
import { createBudget, MAX_PRICE } from '../api/budget.mjs'
import { openStore } from '../api/store.mjs'

const request = 'با نویسنده مشورت کن و متن دعوت را بنویس'
const brief = { botId: 'writer', purpose: 'draft', input: 'متن دعوت برای فردا' }
const secret = 'sk-' + 'x'.repeat(28)
const answer = content => ({ role: 'assistant', content })
const consult = (...args) => ({
  ...answer(null),
  tool_calls: args.map((data, i) => ({
    id: 'consult-' + i, type: 'function', function: { name: 'consult_bot', arguments: JSON.stringify(data) },
  })),
})
const tool = call => call.tools.find(t => t.function.name === 'consult_bot')?.function

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'team-test-'))
  const env = { OPENROUTER_API_KEY: 'synthetic', DEFAULT_MODEL: 'test/fast', EXPERT_MODEL: 'test/expert' }
  const store = openStore(dir, env)
  t.after(() => {
    store.db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  for (const row of [
    ['owner', 'assistant', 'همراه', 'assistant', 'main-preferences'],
    ['owner', 'writer', 'نویسنده', 'writer', 'write-short'],
    ['owner', 'critic', 'داور', 'researcher', 'check-dates'],
    ['owner', 'unsafe', secret, 'writer', ''],
    ['other', 'writer', 'other-writer', 'writer', 'other-style'],
    ['other', 'outsider', 'outsider', 'developer', 'other-style'],
  ]) store.run('INSERT INTO bots VALUES (?,?,?,?,?)', ...row)
  for (const bot of ['assistant', 'writer']) {
    store.run("INSERT INTO turns (id,uid,bot,input,output,created,status) VALUES (?,'owner',?,'history',?,1,'done')",
      bot, bot, 'private-' + bot)
  }
  const budget = createBudget(store.db, { env })
  const calls = [], replies = []
  const ctx = {
    env, store, budget,
    channels: { status: () => ({ gmail: {} }) },
    devices: { list: () => [] },
    memory: { recall: () => [{ subject: 'caller', predicate: 'city', object: 'private-memory' }] },
    async complete({ messages, tools, model, onUsage, maxPrice }) {
      calls.push(structuredClone({ messages, tools, model, maxPrice }))
      const reply = replies.shift()
      assert.ok(reply, 'unexpected completion')
      onUsage(0.001)
      return reply
    },
  }
  const agent = createAgent(ctx)
  const last = () => agent.history('owner', 'assistant').at(-1)
  const start = async (input = request, careful = false) => {
    await agent.start('owner', 'assistant', input, careful).task
    return last()
  }
  const approve = async (turn, worker = agent) => {
    await worker.decide('owner', turn.id, turn.approval.nonce, true).task
    return last()
  }
  return { ctx, agent, store, budget, calls, replies, start, approve, last }
}

test('one approved brief goes to the selected profile, with no tools or private conversation context', async t => {
  const f = setup(t)
  f.replies.push(consult(brief), answer('فردا مهمان ما باشید.'), answer('draft'), answer('خوش آمدید.'))
  const turn = await f.start()
  assert.equal(turn.status, 'waiting')
  assert.equal(turn.approval.name, 'consult_bot')
  assert.deepEqual(turn.approval.details, { specialist: 'نویسنده', purpose: 'پیش‌نویس', input: brief.input })
  assert.equal(f.calls.length, 1)
  assert.deepEqual(tool(f.calls[0]).parameters.properties.botId.enum.sort(), ['critic', 'writer'])
  assert.doesNotMatch(JSON.stringify(f.calls[0]), /other-style|other-writer|outsider|write-short|private-writer|sk-xxx/)
  assert.throws(() => f.agent.decide('other', turn.id, turn.approval.nonce, true), { status: 409 })
  const done = await f.approve(turn)
  assert.equal(done.output, 'خوش آمدید.')
  assert.deepEqual(done.events, ['مشورت با نویسنده'])
  assert.throws(() => f.agent.decide('owner', turn.id, turn.approval.nonce, true), { status: 409 })
  const specialist = f.calls[1]
  assert.deepEqual(specialist.tools, [])
  assert.deepEqual(specialist.messages.map(m => m.role), ['system', 'user'])
  assert.match(specialist.messages[0].content, /writer/)
  assert.deepEqual(JSON.parse(specialist.messages[1].content), { input: brief.input, preferences: 'write-short' })
  assert.doesNotMatch(JSON.stringify(specialist), /private-|other-style|main-preferences|check-dates/)
  assert.equal(f.agent.history('owner', 'writer').length, 1)
  const receipt = f.calls[2].messages.at(-1)
  assert.equal(receipt.role, 'tool')
  assert.equal(receipt.tool_call_id, 'consult-0')
  assert.equal(JSON.parse(receipt.content).advice, 'فردا مهمان ما باشید.')
  assert.match(f.calls[3].messages.at(-1).content, /فردا مهمان ما باشید/)
  assert.deepEqual(specialist.maxPrice, MAX_PRICE)
  assert.equal(f.budget.summary('owner').used, 0.004)
  assert.equal(f.budget.summary('owner').reserved, 0)
  assert.equal(f.budget.summary('other').used, 0)
})

test('ordinary chat has no roster, careful mode supports consultation, and declining costs no extra call', async t => {
  const f = setup(t)
  f.replies.push(answer('سلام'), answer('طرح'), consult({ ...brief, purpose: 'analysis' }))
  await f.start('سلام')
  assert.equal(tool(f.calls[0]), undefined)
  const turn = await f.start('گزینه‌ها را مقایسه کن', true)
  assert.equal(tool(f.calls[1]), undefined)
  assert.ok(tool(f.calls[2]))
  assert.equal(turn.approval.details.purpose, 'تحلیل')
  f.agent.decide('owner', turn.id, turn.approval.nonce, false)
  assert.equal(f.last().status, 'declined')
  assert.equal(f.calls.length, 3)
})

test('a named custom specialist uses the personal model without charging the shared pool', async t => {
  const f = setup(t)
  f.store.put('owner', 'model', { version: 'v1', provider: 'gemini', model: 'personal', key: 'synthetic' })
  f.replies.push(consult({ ...brief, botId: 'critic', purpose: 'check' }), answer('تاریخ مبهم است.'), answer('draft'), answer('پایان'))
  const turn = await f.start('از داور بخواه تاریخ دعوت را بررسی کند')
  assert.equal(turn.approval.details.specialist, 'داور')
  assert.equal((await f.approve(turn)).status, 'done')
  assert.ok(f.calls.every(c => c.model === 'personal' && c.maxPrice === undefined))
  assert.equal(f.budget.summary('owner').used, 0)
})

test('self, another owner, oversized input, secrets, hidden fields and unknown purposes are blocked', async t => {
  const f = setup(t)
  f.replies.push(consult(...[
    { botId: 'assistant' }, { botId: 'outsider' }, { input: 'a'.repeat(3001) },
    { input: secret }, { uid: 'other' }, { purpose: 'run' }, { input: '\u202ehidden' },
  ].map(data => ({ ...brief, ...data }))), answer('draft'), answer('توقف'))
  const done = await f.start('از تیم کمک بگیر')
  assert.equal(done.status, 'done')
  const errors = f.calls[1].messages.filter(m => m.role === 'tool')
  assert.equal(errors.length, 7)
  assert.ok(errors.every(m => JSON.parse(m.content).error))
  assert.ok(!JSON.stringify([done, f.calls]).includes(secret))
})

test('a changed recipient or exhausted credit prevents dispatch after approval', async t => {
  const f = setup(t)
  f.replies.push(consult(brief), consult(brief))
  const changed = await f.start()
  f.store.run("UPDATE bots SET instructions='changed' WHERE uid='owner' AND id='writer'")
  assert.equal((await f.approve(changed)).status, 'failed')
  const exhausted = await f.start()
  f.store.run("UPDATE budget_requests SET cost=12000000000 WHERE uid='owner'")
  assert.match((await f.approve(exhausted)).output, /اعتبار/)
  assert.equal(f.calls.length, 2)
})

test('specialist tool requests and sensitive replies cannot reach the coordinator or trigger another call', async t => {
  const f = setup(t)
  for (const response of [consult(brief), answer(secret)]) {
    f.replies.push(consult(brief), response)
    const done = await f.approve(await f.start())
    assert.equal(done.status, 'failed')
    assert.equal(done.approval, null)
    assert.ok(!JSON.stringify(done).includes(secret))
  }
  assert.equal(f.calls.length, 4)
})

test('after restart no paid call is replayed, and the two-consultation cap survives continuation', async t => {
  const f = setup(t)
  const pending = Promise.withResolvers()
  f.replies.push(consult(brief, { ...brief, botId: 'critic', purpose: 'check' }, brief),
    pending.promise, answer('x'.repeat(5000)), answer('draft'), answer('تموم شد'))
  const first = await f.start()
  const inFlight = f.approve(first)
  await setImmediate()
  // Restore the in-flight snapshot after stopping the simulated old worker.
  const { state } = f.store.get("SELECT state FROM turns WHERE id=? AND status='running'", first.id)
  pending.reject(Error('disconnected'))
  await inFlight
  f.store.run("UPDATE turns SET state=?,status='running',output='' WHERE id=?", state, first.id)
  const restarted = createAgent(f.ctx)
  restarted.recover()
  const checkpoint = f.last()
  assert.equal(checkpoint.approval.name, 'continue_work')
  const second = await f.approve(checkpoint, restarted)
  assert.equal(second.approval.details.specialist, 'داور')
  assert.equal(second.approval.details.purpose, 'بازبینی')
  assert.notEqual(first.approval.nonce, second.approval.nonce)
  const done = await f.approve(second, restarted)
  assert.equal(done.status, 'done')
  assert.equal(f.calls[2].model, 'test/expert')
  assert.equal(tool(f.calls[3]), undefined)
  const receipts = f.calls[3].messages.filter(m => m.role === 'tool').map(m => JSON.parse(m.content))
  assert.match(receipts[0].error, /lost/)
  assert.equal(receipts[1].advice.length, 3000)
  assert.match(receipts[2].error, /Invalid/)
  assert.equal(f.calls.length, 5)
})
