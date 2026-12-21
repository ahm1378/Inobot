import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { createAgent } from '../api/agent.mjs'
import { createBudget, MAX_PRICE } from '../api/budget.mjs'
import { complete } from '../api/providers.mjs'
import { openStore } from '../api/store.mjs'
import { createDeviceBridge } from '../devices/server.mjs'
import { runJob } from '../devices/client.mjs'
import { workspace } from '../devices/workspace.mjs'
import { MemoryGraph } from '../memory/index.mjs'

const bot = 'assistant'
const conflict = { status: 409, public: true }
const sampleSecret = 'sk-' + 'x'.repeat(30)
const assistant = content => ({ role: 'assistant', content })
const actions = (...calls) => ({
  ...assistant(null),
  tool_calls: calls.map(([name, args], index) => ({
    id: 'action-' + index, type: 'function',
    function: { name, arguments: typeof args === 'string' ? args : JSON.stringify(args) },
  })),
})

function setup(t, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'agent-test-'))
  const env = {
    OPENROUTER_API_KEY: 'synthetic', DEFAULT_MODEL: 'example/fast', EXPERT_MODEL: 'example/verify',
    ...options,
  }
  const store = openStore(dir, env)
  t.after(() => {
    store.db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  // The HTTP layer supplies the authenticated uid. Seed two unrelated sessions
  // with the same bot name without testing password hashing in every case.
  for (const uid of ['owner', 'other']) {
    store.run('INSERT INTO accounts (id, name) VALUES (?, ?)', uid, uid)
    store.run('INSERT INTO bots VALUES (?,?,?,?,?)', uid, bot, 'همراه', bot, '')
  }
  const memory = new MemoryGraph(store.db)
  const devices = createDeviceBridge(store)
  const budget = createBudget(store.db, { env })
  const gmail = { connected: false }
  const channels = { status: () => ({ gmail }) }
  const requests = [], replies = [], delegations = [], tasks = []
  const ctx = {
    env, store, memory, devices, channels, budget,
    baseUrl: 'https://local.example.test', rakazoUrl: 'https://computer.example.test',
    async complete(request) {
      const { messages, tools, model, onUsage, maxPrice } = request
      requests.push(structuredClone({ messages, tools, model, maxPrice }))
      const reply = replies.shift()
      if (reply instanceof Response) return complete({ ...request, fetch: async () => reply })
      if (reply instanceof Error) throw reply
      assert.ok(reply, 'unexpected model request')
      onUsage(0.001)
      return reply
    },
    async rakazo({ signal, ...request }) {
      delegations.push(request)
      assert.ok(signal instanceof AbortSignal)
      return tasks.shift()
    },
  }
  const agent = createAgent(ctx)
  const last = (uid = 'owner') => agent.history(uid, bot).at(-1)
  const start = async (input, careful = false) => {
    await agent.start('owner', bot, input, careful).task
    return last()
  }
  const approve = async turn => {
    await agent.decide('owner', turn.id, turn.approval.nonce, true).task
    return last()
  }
  const connect = (owner = 'owner') => {
    const device = devices.pair({ code: devices.pairCode(owner).code, name: 'مک' })
    devices.poll(device.token)
    return device
  }
  return { ...ctx, dir, agent, start, last, approve, connect, requests, replies, delegations, tasks, gmail }
}

test('local memory requires an owner decision, survives reloading and remains scoped to that user', async t => {
  const f = setup(t, { OPENROUTER_API_KEY: '' })
  const proposed = await f.start('یادت باشه خانه‌ام در یزد است')
  const { id, approval } = proposed
  assert.equal(proposed.status, 'waiting')
  assert.equal(approval.name, 'remember')
  assert.equal(approval.details.object, 'خانه‌ام در یزد است')
  assert.deepEqual(f.memory.list('owner'), [])
  assert.equal(f.last('other'), undefined)
  assert.throws(() => f.agent.start('owner', bot, 'یکی دیگر'), conflict)
  assert.throws(() => f.agent.decide('other', id, approval.nonce, true), conflict)
  assert.throws(() => f.agent.cancel('other', id), conflict)
  assert.throws(() => f.agent.decide('owner', id, 'wrong', true), conflict)
  const restarted = createAgent(f)
  restarted.recover()
  await restarted.decide('owner', id, approval.nonce, true).task
  assert.throws(() => restarted.decide('owner', id, approval.nonce, true), conflict)
  assert.equal(f.last().status, 'done')
  assert.equal(f.store.get('SELECT state FROM turns WHERE id=?', id).state, null)
  assert.equal(f.memory.recall('owner', 'یزد')[0].source, 'chat/' + id)
  assert.deepEqual(f.memory.recall('other', 'یزد'), [])
  assert.match((await f.start('یزد')).output, /خانه‌ام/)
  await restarted.start('other', bot, 'یزد').task
  assert.doesNotMatch(f.last('other').output, /خانه‌ام/)
  assert.equal(f.requests.length, 0)
})

test('each proposed memory in the same response gets a fresh nonce and declining stops the chain', async t => {
  const f = setup(t)
  const first = { predicate: 'نام', object: 'آرش' }
  const second = { predicate: 'شهر', object: 'یزد' }
  f.replies.push(actions(['remember', first], ['remember', second]))
  const a = await f.start('اسمم آرشه و ساکن یزدم')
  assert.deepEqual(a.approval.details, first)
  const b = await f.approve(a)
  assert.equal(a.id, b.id)
  assert.deepEqual(b.approval.details, second)
  assert.notEqual(a.approval.nonce, b.approval.nonce)
  for (const allow of [true, false]) {
    assert.throws(() => f.agent.decide('owner', a.id, a.approval.nonce, allow), conflict)
  }
  assert.equal(f.last().status, 'waiting')
  f.agent.decide('owner', b.id, b.approval.nonce, false)
  assert.equal(f.last().status, 'declined')
  assert.equal(f.last().approval, null)
  assert.deepEqual(f.memory.list('owner').map(row => row.object), ['آرش'])
  assert.deepEqual(f.memory.list('other'), [])
  assert.equal(f.requests.length, 1)
})

test('expired approvals and replaced connections cannot authorize pending actions', async t => {
  const f = setup(t)
  const fact = ['remember', { predicate: 'رنگ', object: 'قرمز' }]
  f.replies.push(actions(fact), actions(fact))
  const expired = await f.start('رنگ قرمز رو یادت باشه')
  f.store.run('UPDATE turns SET until=0 WHERE id=?', expired.id)
  assert.throws(() => f.agent.decide('owner', expired.id, expired.approval.nonce, true), conflict)
  assert.equal(f.last().status, 'failed')
  const changed = await f.start('قرمز را ذخیره کن')
  f.store.put('owner', 'model', { version: 'v2', model: 'new', provider: 'gemini', key: 'dummy' })
  assert.equal((await f.approve(changed)).status, 'failed')
  assert.deepEqual(f.memory.list('owner'), [])
})

test('invalid model requests do not create approvals, enqueue jobs or modify another owner', async t => {
  const f = setup(t)
  const mine = f.connect(), theirs = f.connect('other')
  const fact = { predicate: 'نام', object: 'سارا' }
  f.replies.push(actions(
    ['remember', { ...fact, owner: 'other' }],
    ['remember', { ...fact, source: 'forged' }],
    ['remember', { ...fact, object: sampleSecret }],
    ['remember', '{bad-json'],
    ['constructor', {}],
    ['gmail_send', {}],
    ['device_read', { deviceId: mine.id, path: '../private.txt' }],
    ['device_read', { deviceId: theirs.id, path: 'report.txt' }],
  ), assistant('draft'), assistant('امکان انجام این کار را ندارم.'))
  assert.throws(() => f.agent.start('owner', bot, sampleSecret), { status: 400 })
  const turn = await f.start('آن درخواست‌ها را بررسی کن')
  assert.equal(turn.status, 'done')
  assert.equal(turn.approval, null)
  const errors = f.requests[1].messages.filter(message => message.role === 'tool')
  assert.equal(errors.length, 8)
  for (const error of errors) assert.match(JSON.parse(error.content).error, /Invalid/)
  assert.ok(!JSON.stringify(f.requests[0].tools).includes(theirs.id))
  assert.equal(f.devices.poll(mine.token).job, null)
  assert.equal(f.devices.poll(theirs.token).job, null)
  assert.deepEqual(f.memory.list('owner'), [])
  assert.deepEqual(f.memory.list('other'), [])
  assert.equal(f.delegations.length, 0)
})

test('automatic recall and final review have access only to the caller’s graph', async t => {
  const f = setup(t)
  f.memory.remember('owner', { predicate: 'پروژه', object: 'تبریز' })
  f.memory.remember('other', { predicate: 'پروژه', object: 'اصفهان' })
  f.replies.push(actions(['recall', { query: 'پروژه' }]), assistant('پیش‌نویس'), assistant('تبریز'))
  const result = await f.start('پروژه من کجاست؟')
  assert.equal(result.output, 'تبریز')
  assert.equal(result.status, 'done')
  assert.equal(f.requests.length, 3)
  assert.ok(!JSON.stringify(f.requests).includes('اصفهان'))
  assert.equal(f.requests[1].messages.at(-1).tool_call_id, 'action-0')
  const review = f.requests[2]
  assert.deepEqual(review.tools, [])
  const { evidence, draft } = JSON.parse(review.messages.at(-1).content)
  assert.ok(evidence[0].includes('تبریز'))
  assert.equal(draft, 'پیش‌نویس')
})

test('device read waits for consent and feeds the actual isolated file result into review', async t => {
  const f = setup(t)
  const device = f.connect()
  const root = join(f.dir, 'share')
  mkdirSync(root)
  writeFileSync(join(root, 'report.txt'), 'تعداد سفارش‌ها ۴۲')
  f.replies.push(actions(['device_read', { deviceId: device.id, path: 'report.txt' }]),
    assistant('پیشنهاد'), assistant('۴۲ سفارش'))
  const turn = await f.start('گزارش سفارش‌ها رو از مک بخون')
  assert.deepEqual(turn.approval.details, { path: 'report.txt', device: 'مک' })
  assert.equal(f.devices.poll(device.token).job, null)
  const pending = f.approve(turn)
  await setImmediate()
  assert.equal(f.last().status, 'remote')
  const { job } = f.devices.poll(device.token)
  assert.equal(job.tool, 'read')
  assert.deepEqual(job.args, { path: 'report.txt' })
  assert.equal(f.devices.getJob('other', job.id), null)
  const outcome = await runJob({ ...workspace(root), capabilities: ['read'] }, job)
  f.devices.complete(device.token, outcome)
  const final = await pending
  assert.equal(final.status, 'done')
  assert.equal(final.output, '۴۲ سفارش')
  assert.equal(JSON.parse(f.requests[1].messages.at(-1).content).text, 'تعداد سفارش‌ها ۴۲')
  assert.ok(JSON.parse(f.requests[2].messages.at(-1).content).evidence[0].includes('۴۲'))
  assert.equal(f.devices.poll(device.token).job, null)
})

test('revoking a device invalidates a previously displayed read approval', async t => {
  const f = setup(t)
  const { id } = f.connect()
  f.replies.push(actions(['device_read', { deviceId: id, path: 'plan.md' }]))
  const turn = await f.start('برنامه را از روی مک بخوان')
  assert.equal(turn.status, 'waiting')
  f.devices.revoke('owner', id)
  assert.equal((await f.approve(turn)).status, 'failed')
  assert.equal(f.store.get('SELECT count(*) AS n FROM device_jobs').n, 0)
})

test('Gmail approval binds the mailbox and detected secrets are withheld from the model', async t => {
  const f = setup(t)
  Object.assign(f.gmail, { connected: true, read: true, email: 'sample@example.test' })
  const reads = []
  f.channels.gmailRead = async (owner, args) => {
    reads.push({ owner, args })
    return { body: sampleSecret }
  }
  const inspect = actions(['gmail_read', { id: 'letter' }])
  f.replies.push(inspect, inspect, assistant('گزارش'), assistant('محتوا محافظت شده است.'))
  const original = await f.start('ایمیل را بخوان')
  f.gmail.email = 'replacement@example.test'
  assert.equal((await f.approve(original)).status, 'failed')
  const turn = await f.start('حالا ایمیل را بخوان')
  assert.deepEqual(reads, [])
  assert.equal((await f.approve(turn)).status, 'done')
  assert.deepEqual(reads, [{ owner: 'owner', args: { id: 'letter' } }])
  assert.equal(f.requests[2].messages.at(-1).content, 'Sensitive value withheld')
  assert.ok(!JSON.stringify(f.requests).includes(sampleSecret))
})

test('planning, execution and review settle shared credit per call while a personal model bypasses it', async t => {
  const f = setup(t)
  f.replies.push(assistant('طرح'), assistant('پیش‌نویس'), assistant('نهایی'), assistant('شخصی'))
  assert.equal((await f.start('یک طرح بده', true)).output, 'نهایی')
  assert.deepEqual(f.requests.map(r => r.model), ['example/fast', 'example/verify', 'example/verify'])
  assert.ok(f.requests.every(r => r.maxPrice.prompt === MAX_PRICE.prompt && r.maxPrice.completion === MAX_PRICE.completion))
  assert.equal(f.requests[0].tools.length, 0)
  assert.ok(f.requests[1].tools.length > 0)
  assert.equal(f.requests[2].tools.length, 0)
  assert.equal(f.budget.summary('owner').used, 0.003)
  assert.equal(f.budget.summary('owner').reserved, 0)
  assert.equal(f.budget.summary('other').used, 0)
  f.store.put('owner', 'model', { version: 'v2', provider: 'gemini', model: 'private', key: 'dummy' })
  assert.equal((await f.start('یک پاسخ کوتاه')).output, 'شخصی')
  assert.equal(f.requests.at(-1).maxPrice, undefined)
  assert.equal(f.budget.summary('owner').used, 0.003)
})

test('the agent stops before requesting a model when the shared budget is exhausted', async t => {
  const f = setup(t, { MONTHLY_USD: '0' })
  assert.equal((await f.start('سلام')).status, 'failed')
  assert.equal(f.requests.length, 0)
  assert.equal(f.budget.summary('owner').reserved, 0)
})

test('definite provider rejection releases credit while an unknown charge remains reserved', async t => {
  const f = setup(t)
  f.replies.push(new Response(null, { status: 429 }), Error('network timeout'))
  assert.equal((await f.start('اول')).status, 'failed')
  assert.equal(f.budget.summary('owner').reserved, 0)
  assert.equal((await f.start('دوم')).status, 'failed')
  assert.ok(f.budget.summary('owner').reserved > 0)
})

test('Rakazo executes exactly one approved task and polls its ID without exposing credentials', async t => {
  const f = setup(t)
  const remote = { key: 'synthetic-delegation-key', bot: 'r1', bots: [{ id: 'r1', name: 'مرورگر' }], version: 'v1' }
  f.store.put('owner', 'rakazo', remote)
  const input = 'فقط فهرست منابع عمومی را تهیه کن'
  f.replies.push(actions(['delegate', { input }]), assistant('پیش‌نویس'), assistant('نتیجه تأیید شد'))
  f.tasks.push({ id: 'r-task', status: 'working' }, { id: 'r-task', status: 'completed', output: 'دو منبع' })
  const proposal = await f.start(input)
  assert.deepEqual(proposal.approval.details, { input, device: 'مرورگر' })
  assert.deepEqual(f.delegations, [])
  const turn = await f.approve(proposal)
  assert.equal(turn.status, 'done')
  const connection = { url: f.rakazoUrl, key: remote.key }
  assert.deepEqual(f.delegations, [
    { ...connection, bot: remote.bot, input }, { ...connection, taskId: 'r-task' },
  ])
  assert.equal(JSON.parse(f.requests[1].messages.at(-1).content).output, 'دو منبع')
  assert.ok(!JSON.stringify([f.requests, proposal, turn]).includes(remote.key))
})

test('recover resumes the stored Rakazo task by ID and waits for the user without submitting it again', async t => {
  const f = setup(t)
  const remote = { key: 'dummy', bot: 'r1', bots: [{ id: 'r1', name: 'مرورگر' }], version: 'v1' }
  f.store.put('owner', 'rakazo', remote)
  const input = 'فهرست منابع را بررسی کن'
  f.replies.push(actions(['delegate', { input }]))
  const interruptedPoll = Promise.withResolvers()
  f.tasks.push({ id: 'r-task', status: 'working' }, interruptedPoll.promise,
    { id: 'r-task', status: 'needs_input', question: 'کدام منبع را انتخاب کنم؟' })
  const proposal = await f.start(input)
  const pending = f.approve(proposal)
  await setImmediate()
  assert.equal(f.last().status, 'remote')
  const restarted = createAgent(f)
  restarted.recover()
  await setImmediate()
  interruptedPoll.reject(Error('original worker disconnected'))
  await pending
  assert.deepEqual(f.delegations.map(call => call.taskId), [undefined, 'r-task', 'r-task'])
  assert.equal(f.last().status, 'done')
  assert.match(f.last().output, /کدام منبع/)
  assert.ok(f.last().output.includes(f.rakazoUrl))
  assert.equal(f.requests.length, 1)
})

test('cancellation before dispatch makes a queued approval inert', async t => {
  const f = setup(t)
  f.replies.push(actions(['remember', { predicate: 'شهر', object: 'شیراز' }]))
  const turn = await f.start('شهر شیراز رو ثبت کن')
  const pending = f.agent.decide('owner', turn.id, turn.approval.nonce, true)
  f.agent.cancel('owner', turn.id)
  await pending.task
  assert.equal(f.last().status, 'declined')
  assert.deepEqual(f.memory.list('owner'), [])
  assert.throws(() => f.agent.decide('owner', turn.id, turn.approval.nonce, true), conflict)
})

test('pays for a repair step only after invalid tool arguments and keeps secret arguments out of retries',async t=>{
  const f=setup(t)
  f.replies.push(actions(['remember',{predicate:'key',object:sampleSecret}]),assistant('بدون اقدام'),assistant('اجرا نشد'))
  await f.start('انجام بده')
  assert.deepEqual(f.requests.map(r=>r.model),['example/fast','example/verify','example/verify'])
  assert.equal(JSON.stringify(f.requests).includes(sampleSecret),false)
})
test('keeps the original goal over multiple windows without replaying prior steps',async t=>{
  const f=setup(t)
  for(let i=0;i<6;i++)f.replies.push(actions(['recall',{query:'واژه'+i}]))
  const pending=await f.start('این شش مورد را بررسی کن')
  assert.equal(pending.approval.name,'continue_work')
  assert.equal(f.requests.length,6)
  f.replies.push(assistant('تمام شد'),assistant('مجموع شش مورد'))
  assert.equal((await f.approve(pending)).output,'مجموع شش مورد')
  assert.equal(f.requests[6].messages.filter(m=>m.role==='tool').length,0)
  assert.ok(f.requests[6].messages.at(-1).content.includes('این شش مورد را بررسی کن'))
})
test('detects an unchanged loop before it can consume another round of budget',async t=>{
  const f=setup(t)
  for(let i=0;i<3;i++)f.replies.push(actions(['recall',{query:'شیراز'}]))
  const result=await f.start('این شهر را بررسی کن')
  assert.equal(result.status,'failed')
  assert.equal(f.requests.length,3)
  assert.match(result.output,/تکراری/)
})

test('an untrusted checklist and retrieved graph text cannot become system messages',async t=>{
  const f=setup(t)
  f.memory.remember('owner',{subject:'سارا',predicate:'نیاز',object:'پروژه مهر'})
  f.replies.push(assistant('fake plan from model'),assistant('مشخص شد'),assistant('نتیجه'))
  const task=await f.start('سارا به چه چیزی نیاز دارد؟',true)
  assert.equal(task.status,'done')
  const executor=f.requests[1].messages
  assert.ok(JSON.stringify(executor).includes('پروژه مهر'))
  assert.ok(JSON.stringify(executor).includes('fake plan from model'))
  assert.doesNotMatch(JSON.stringify(executor.filter(m=>m.role==='system')),/پروژه مهر|fake plan from model/)
})
test('unverified email send claims are corrected even on the cheap path',async t=>{
  const f=setup(t)
  f.replies.push(assistant('ایمیل را ارسال کردم.'))
  assert.match((await f.start('این ایمیل را ارسال کن')).output,/نمی‌تونم/)
})
