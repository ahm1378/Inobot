import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createBudget, MAX_PRICE, MAX_TOKENS } from '../api/budget.mjs'
import { complete } from '../api/providers.mjs'

const request = {
  model: 'google/gemini-2.5-flash-lite',
  messages: [{ role: 'user', content: 'سلام' }],
  tools: [{ type: 'function', function: { name: 'read', description: 'خواندن' } }],
}
const insufficient = { status: 429, public: true }

function setup(t, monthly) {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  return createBudget(db, { env: { MONTHLY_USD: monthly } })
}

test('three independent shared-plan balances reserve UTF-8 input, tools, overhead and full output', async t => {
  const plan = setup(t)
  const bytes = Buffer.byteLength(JSON.stringify(request))
  const rawCost = (bytes * MAX_PRICE.prompt + MAX_TOKENS * MAX_PRICE.completion) / 1e6
  for (const uid of ['owner', 'second', 'third']) {
    assert.deepEqual(plan.summary(uid), {
      limit: 12, used: 0, reserved: 0, month: new Date().toISOString().slice(0, 7),
    })
    await plan.reserve(uid, request)
    assert.ok(plan.summary(uid).reserved > rawCost)
  }
  await plan.reserve('ascii', { ...request, messages: [{ role: 'user', content: 'abcd' }] })
  await plan.reserve('no-tools', { ...request, tools: [] })
  assert.ok(plan.summary('owner').reserved > plan.summary('ascii').reserved)
  assert.ok(plan.summary('owner').reserved > plan.summary('no-tools').reserved)
})

test('the mock OpenRouter request uses the reserved rate and length caps and settles from usage.cost', async t => {
  const plan = setup(t)
  const id = await plan.reserve('a', request)
  let outbound
  await complete({
    ...request, key: 'example', provider: 'openrouter', maxPrice: MAX_PRICE,
    fetch: async (_url, init) => {
      outbound = JSON.parse(init.body)
      return Response.json({
        choices: [{ message: { role: 'assistant', content: 'سلام' } }],
        usage: { cost: 0.000123 },
      })
    },
    onUsage: cost => plan.settle(id, cost),
  })
  assert.equal(outbound.max_tokens, MAX_TOKENS)
  assert.deepEqual(outbound.provider.max_price, MAX_PRICE)
  assert.equal(plan.summary('a').used, 0.000123)
  assert.equal(plan.summary('a').reserved, 0)
})

test('competing requests using the same file cannot both spend the final balance', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'shared-budget-'))
  const file = join(dir, 'budget.sqlite')
  const stores = [new DatabaseSync(file), new DatabaseSync(file)]
  t.after(() => {
    for (const db of stores) db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const plans = stores.map(db => createBudget(db, { env: { MONTHLY_USD: '0.015' } }))
  const attempts = await Promise.allSettled(plans.map(plan => plan.reserve('a', request)))
  assert.equal(attempts.filter(x => x.status === 'fulfilled').length, 1)
  assert.equal(attempts.find(x => x.status === 'rejected').reason.status, 429)
  const id = attempts.find(x => x.status === 'fulfilled').value
  assert.deepEqual(plans[0].summary('a'), plans[1].summary('a'))
  const fresh = createBudget(stores[1], { env: { MONTHLY_USD: '0.015' } })
  await assert.rejects(fresh.reserve('a', request), insufficient)
  assert.equal(fresh.settle(id, 0), true)
  assert.equal(plans[0].summary('a').reserved, 0)
  await plans[0].reserve('a', request)
})

test('unknown bills stay held, true cost replaces the hold once and can exceed the estimate', async t => {
  const plan = setup(t, '0.02')
  const id = await plan.reserve('a', request)
  const initial = plan.summary('a')
  for (const unknown of [undefined, null, '', '0', false, -1, Infinity, NaN]) {
    assert.equal(plan.settle(id, unknown), false)
    assert.deepEqual(plan.summary('a'), initial)
  }
  assert.equal(plan.settle(id, 0.024), true)
  assert.equal(plan.settle(id, 0), false)
  assert.equal(plan.settle('not-a-hold', 0), false)
  assert.deepEqual(plan.summary('a'), { ...initial, reserved: 0, used: 0.024 })
  await assert.rejects(plan.reserve('a', request), insufficient)
  const other = await plan.reserve('b', request)
  assert.equal(plan.settle(other, 0.0000000001), true)
  assert.equal(plan.summary('b').used, 1e-9)
})

test('a late callback is posted to the UTC month in which the request was reserved', async t => {
  const midnight = Date.parse('2027-01-01T00:00:00Z')
  t.mock.timers.enable({ apis: ['Date'], now: midnight - 1 })
  const plan = setup(t, '0.015')
  const old = await plan.reserve('a', request)
  assert.equal(plan.summary('a').month, '2026-12')
  t.mock.timers.tick(1)
  assert.deepEqual(plan.summary('a'), { limit: 0.015, used: 0, reserved: 0, month: '2027-01' })
  const current = await plan.reserve('a', request)
  plan.settle(old, 0.003)
  plan.settle(current, 0.001)
  assert.equal(plan.summary('a').used, 0.001)
  t.mock.timers.setTime(midnight - 1)
  assert.equal(plan.summary('a').used, 0.003)
})

test('invalid caps, identities and requests with extra charges fail closed', async t => {
  for (const cap of ['', 'NaN', '12USD', 'Infinity', '-1', '1e100', '0.0000000001']) {
    assert.throws(() => setup(t, cap), { public: true, status: 500 })
  }
  await assert.rejects(setup(t, '0').reserve('a', request), insufficient)
  const plan = setup(t)
  for (const uid of [undefined, ' ', 'a\0b', {}]) {
    await assert.rejects(plan.reserve(uid, request), { public: true, status: 400 })
  }
  for (const invalid of [
    { model: 'example/model:online' }, { model: '@preset/example' },
    { messages: [{ content: [{ type: 'image_url' }] }] },
    { tools: [{ type: 'openrouter:web_search' }] },
  ]) {
    await assert.rejects(plan.reserve('a', { ...request, ...invalid }), { public: true, status: 400 })
  }
  assert.equal(plan.summary('a').reserved, 0)
})

test('chat receipts show only the authenticated user’s costs for each turn, including pending holds',async t=>{
  const plan=setup(t)
  const turn='task'
  plan.settle(await plan.reserve('one',{...request,turn}),0.0002)
  plan.settle(await plan.reserve('one',{...request,turn}),0.0003)
  plan.settle(await plan.reserve('other',{...request,turn}),2)
  const pending=await plan.reserve('one',{...request,turn})
  const get=()=>plan.attach('one',[{id:turn},{id:'free'}])
  assert.equal(get()[0].spend.used,0.0005)
  assert.ok(get()[0].spend.reserved>0)
  assert.deepEqual(get()[1],{id:'free'})
  plan.settle(pending,0)
  assert.equal(get()[0].spend.reserved,0)
})

test('project responses reserve the full code budget and ordinary messages keep their smaller cap',async t=>{
  const plan=setup(t)
  const code={...request,provider:'openrouter',model:'deepseek/deepseek-v4.1-flash',tools:[],project:true}
  await plan.reserve('small',{...code,project:false})
  await plan.reserve('code',code)
  let outbound
  await complete({...code,key:'example',maxPrice:MAX_PRICE,fetch:async(url,init)=>{
    outbound=JSON.parse(init.body)
    return Response.json({choices:[{message:{role:'assistant',content:'{}'}}]})
  }})
  assert.equal(outbound.max_tokens,8192)
  assert.deepEqual(outbound.reasoning,{enabled:false})
  const normal=outbound
  await complete({...code,key:'example',maxPrice:MAX_PRICE,deliberate:true,fetch:async(url,init)=>{
    outbound=JSON.parse(init.body)
    return Response.json({choices:[{message:{role:'assistant',content:'{}'}}]})
  }})
  assert.deepEqual(outbound,{...normal,reasoning:{effort:'low'}})
  const difference=plan.summary('code').reserved-plan.summary('small').reserved
  assert.ok(Math.abs(difference-(outbound.max_tokens-MAX_TOKENS)*MAX_PRICE.completion/1e6)<1e-9)
  await assert.rejects(complete({...code,key:'example',fetch:async()=>Response.json({choices:[{finish_reason:'length'}]})}),{truncated:true})
})
