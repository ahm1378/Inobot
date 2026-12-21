import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { createAgent } from '../api/agent.mjs'
import { createRoutines } from '../api/routines.mjs'
import { openStore } from '../api/store.mjs'
import { MemoryGraph } from '../memory/index.mjs'

const rule = { bot: 'assistant', input: 'گزارش روز', frequency: 'daily', time: '09:00' }
const due = Date.parse('2026-12-17T05:30:00Z')

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'routine-test-'))
  const store = openStore(dir, {})
  const other = openStore(dir, {})
  t.after(() => {
    store.db.close()
    other.db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  for (const uid of ['a', 'b']) {
    store.run('INSERT INTO accounts(id,name) VALUES (?,?)', uid, uid)
    store.run('INSERT INTO bots VALUES (?,?,?,?,?)', uid, 'assistant', 'همراه', 'assistant', '')
  }
  store.run('INSERT INTO bots VALUES (?,?,?,?,?)', 'a', 'writer', 'نویسنده', 'writer', '')
  const calls = []
  const agent = { start(...args) { calls.push(args); return { id: 'test-turn' } } }
  let time = due - 1000
  const clock = { now: () => time }
  const routines = createRoutines(store, agent, clock)
  return { store, other, clock, agent, routines, calls, at: ms => { time = ms } }
}

test('daily schedules use Tehran midnight and do not fire before the next local minute', t => {
  const { routines, at, calls } = setup(t)
  const midnight = Date.parse('2026-12-31T20:30:00Z')
  at(midnight - 1)
  const { id } = routines.add('a', { ...rule, time: '00:00' })
  assert.deepEqual(routines.list('a', rule.bot)[0], {
    id, input: rule.input, time: '00:00', frequency: 'daily',
    nextAt: midnight, lastAt: null, status: 'scheduled',
  })
  routines.tick()
  assert.equal(calls.length, 0)
  at(midnight)
  routines.tick()
  routines.tick()
  assert.deepEqual(calls, [['a', 'assistant', rule.input, false, false]])
  const row = routines.list('a', rule.bot)[0]
  assert.equal(row.lastAt, midnight)
  assert.equal(row.nextAt, Date.parse('2027-01-01T20:30:00Z'))
})

test('weekly schedules use the creation weekday in Tehran even after a long outage', t => {
  const { routines, at, calls } = setup(t)
  at(Date.parse('2026-12-16T21:15:00Z')) // Thursday in Tehran
  routines.add('a', { ...rule, frequency: 'weekly' })
  assert.equal(routines.list('a', rule.bot)[0].nextAt, due)
  at(Date.parse('2027-01-03T07:00:00Z'))
  routines.tick()
  routines.tick()
  assert.equal(calls.length, 1)
  assert.equal(routines.list('a', rule.bot)[0].nextAt, Date.parse('2027-01-07T05:30:00Z'))
  at(Date.parse('2027-01-03T21:15:00Z')) // Monday in Tehran
  routines.add('b', { ...rule, time: '00:10', frequency: 'weekly' })
  assert.equal(routines.list('b', rule.bot)[0].nextAt, Date.parse('2027-01-10T20:40:00Z'))
})

test('concurrent schedulers and restarts cannot claim the same occurrence twice', t => {
  const { routines, at, calls, clock, other, agent } = setup(t)
  const second = createRoutines(other, agent, clock)
  routines.add('a', rule)
  routines.add('b', rule)
  at(due)
  const submit = agent.start
  agent.start = (...args) => {
    if (args[0] === 'a') second.tick()
    return submit(...args)
  }
  routines.tick()
  const stop = createRoutines(other, agent, clock).start()
  stop()
  assert.deepEqual(calls.map(args => args[0]).sort(), ['a', 'b'])
})

test('busy and failing bots do not block other schedules or cause retries', t => {
  const { routines, at, agent } = setup(t)
  routines.add('a', rule)
  routines.add('a', { ...rule, bot: 'writer' })
  routines.add('b', rule)
  let count = 0
  agent.start = (uid, bot) => {
    count++
    if (uid === 'a') throw Object.assign(Error(), { status: bot === 'assistant' ? 409 : 400 })
    return { id: 'accepted' }
  }
  at(due)
  routines.tick()
  routines.tick()
  assert.equal(count, 3)
  assert.equal(routines.list('a', 'assistant')[0].status, 'skipped')
  assert.equal(routines.list('a', 'writer')[0].status, 'failed')
  assert.equal(routines.list('b', 'assistant')[0].status, 'submitted')
})

test('validation, eight-rule limit and deletion are scoped to the authenticated user', t => {
  const { routines } = setup(t)
  for (const invalid of [
    { time: '24:00' }, { time: '8:10' }, { time: '09:60' }, { frequency: 'hourly' },
    { input: ' ' }, { input: 'a'.repeat(2001) }, { input: 'sk-or-v1-' + 'x'.repeat(40) }, { input: 'password=example' },
  ]) assert.throws(() => routines.add('a', { ...rule, ...invalid }), { status: 400, public: true })
  assert.throws(() => routines.add('b', { ...rule, bot: 'writer' }), { status: 404 })
  const { id } = routines.add('a', { ...rule, input: 'a'.repeat(2000) })
  for (let i = 0; i < 7; i++) routines.add('a', { ...rule, bot: 'writer' })
  assert.throws(() => routines.add('a', rule), { status: 409 })
  assert.deepEqual(routines.list('b', rule.bot), [])
  assert.equal(routines.remove('b', id), false)
  assert.equal(routines.list('a', rule.bot).length, 1)
  assert.equal(routines.remove('a', id), true)
  assert.equal(routines.remove('a', id), false)
  routines.add('a', rule)
  routines.add('b', rule)
})

test('scheduled turns use the normal agent and never approve a pending memory write', async t => {
  const { store, clock, at } = setup(t)
  const memory = new MemoryGraph(store.db)
  const agent = createAgent({
    env: {}, store, memory, devices: { list: () => [] },
    channels: { status: () => ({ gmail: { connected: false } }) },
  })
  const routines = createRoutines(store, agent, clock)
  routines.add('a', { ...rule, input: 'یادت باشه من دوچرخه دارم' })
  at(due)
  const stop = routines.start()
  stop()
  await setImmediate()
  assert.equal(routines.list('a', rule.bot)[0].status, 'waiting')
  assert.equal(agent.history('a', rule.bot).length, 1)
  assert.deepEqual(memory.list('a'), [])
  assert.deepEqual(agent.history('b', rule.bot), [])
})

test('personal computer routines keep site, local model and Tehran-dated output after restart',t=>{
  const {store,other,clock,agent,routines,at,calls}=setup(t)
  const input='Open https://example.org/books.txt and write a summary to books.txt'
  for(const payload of [{screen:'computer',input:'read this page'},{screen:'computer',brief:true,input},{screen:'browser',input},{onServer:true,input}])
    assert.throws(()=>routines.add('a',{...rule,...payload}),{status:400})
  const {id}=routines.add('a',{...rule,screen:'computer',onServer:true,input})
  const resumed=createRoutines(other,agent,clock)
  assert.equal(resumed.list('a',rule.bot)[0].screen,'computer')
  assert.equal(resumed.list('a',rule.bot)[0].onServer,true)
  assert.equal(resumed.list('b',rule.bot).length,0)
  at(due);resumed.tick();routines.tick()
  assert.deepEqual(calls,[['a','assistant','Open https://example.org/books.txt and write a summary to books-2026-12-17.txt',false,true,null,'computer']])
  assert.equal(routines.remove('a',id),true)
  assert.equal(store.get('SELECT COUNT(*) n FROM routines').n,0)
})
