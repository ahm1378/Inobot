import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openStore } from '../api/store.mjs'
import { createAgent } from '../api/agent.mjs'
import { createHandoff } from '../api/handoff.mjs'

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'handoff-test-'))
  const store = openStore(dir, {})
  t.after(() => {
    store.db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  for (const uid of ['owner', 'other']) {
    store.run('INSERT INTO accounts(id,name) VALUES (?,?)', uid, uid)
    for (const bot of ['assistant', 'writer', 'researcher']) {
      store.run('INSERT INTO bots VALUES (?,?,?,?,?)', uid, bot, uid + ' ' + bot, bot, '')
    }
  }
  function turn(uid = 'owner', bot = 'assistant', status = 'done', input = 'source request') {
    const id = randomUUID()
    store.run('INSERT INTO turns(id,uid,bot,status,input,output) VALUES (?,?,?,?,?,?)',
      id, uid, bot, status, input, 'private source answer')
    return id
  }
  const calls = []
  const agent = {
    start(...args) {
      calls.push(args)
      const [uid, bot, input] = args
      return { id: turn(uid, bot, 'done', input) }
    },
  }
  const body = { turn: turn(), bot: 'writer', input: '  خلاصهٔ بازبینی‌شده\nمتن را ویرایش کن.  ' }
  return { store, turn, agent, calls, body, ...createHandoff(store, agent) }
}

test('one reviewed handoff sends exactly the edited text and retains links in both histories', t => {
  const { store, agent, start, body, calls, turn } = setup(t)
  const { id, bot } = start('owner', { ...body, onServer: false, careful: true })
  assert.equal(bot, 'writer')
  assert.deepEqual(calls, [['owner', bot, body.input, true, false]])
  const another = start('owner', { ...body, bot: 'researcher' })
  const { attach } = createHandoff(store, agent)
  const unrelated = { id: turn() }
  const history = [{ id: body.turn, artifacts: ['example'] }, { id }, unrelated]
  const enriched = attach('owner', history)
  assert.deepEqual(enriched[0], {
    ...history[0], handoff: { to: [
      { id, bot, name: 'owner writer' },
      { id: another.id, bot: another.bot, name: 'owner researcher' },
    ] },
  })
  assert.deepEqual(enriched[1].handoff, {
    from: { id: body.turn, bot: 'assistant', name: 'owner assistant' }, to: [],
  })
  assert.equal(enriched[2], unrelated)
  assert.deepEqual(attach('other', history), history)
  assert.deepEqual(attach('owner', []), [])
  assert.equal(history[0].handoff, undefined)
  store.run("UPDATE bots SET name='ویرایشگر' WHERE uid='owner' AND id='writer'")
  assert.equal(attach('owner', [history[0]])[0].handoff.to[0].name, 'ویرایشگر')
})

test('cross-account, incomplete, invalid and secret handoffs never start an agent', t => {
  const { store, start, turn, body, calls } = setup(t)
  const foreign = randomUUID()
  store.run("INSERT INTO bots VALUES ('other',?,'Private','writer','')", foreign)
  const unfinished = turn()
  for (const status of ['failed', 'waiting', 'remote', 'running', 'declined']) {
    store.run('UPDATE turns SET status=? WHERE id=?', status, unfinished)
    assert.throws(() => start('owner', { ...body, turn: unfinished }), { status: 404 })
  }
  for (const change of [
    { turn: turn('other') }, { bot: foreign }, { bot: 'assistant' }, { turn: randomUUID() },
    { turn: 'malformed' }, { input: ' ' }, { input: 'x'.repeat(16001) }, { input: '\u0000input' },
    { input: 'sk-' + 'a'.repeat(30) }, { input: 'password=example' }, { input: '\u202eabc' },
    { uid: 'other' }, { screen: 'computer' }, { onServer: 'false' }, { careful: 1 },
  ]) assert.throws(() => start('owner', { ...body, ...change }), { public: true })
  assert.deepEqual(calls, [])
  assert.equal(store.get('SELECT COUNT(*) AS n FROM handoffs').n, 0)
})

test('four linked transfers including branches are allowed, independent work has its own limit', t => {
  const { start, body, turn, calls, attach } = setup(t)
  const transfer = (source, bot) => start('owner', { ...body, turn: source, bot }).id
  const second = transfer(body.turn, 'writer')
  const third = transfer(second, 'researcher')
  const fourth = transfer(third, 'writer')
  const fifth = transfer(fourth, 'assistant')
  assert.throws(() => transfer(fifth, 'researcher'), { status: 409 })
  assert.throws(() => transfer(second, 'researcher'), { status: 409 })
  assert.throws(() => transfer(body.turn, 'writer'), { status: 409 })
  assert.equal(calls.length, 4)
  const [middle] = attach('owner', [{ id: third }])
  assert.equal(middle.handoff.from.id, second)
  assert.equal(middle.handoff.to[0].id, fourth)
  assert.ok(transfer(turn(), 'writer'))
})

test('deleting either chat removes its links and keeps the remaining messages', t => {
  const { store, start, attach, body } = setup(t)
  const first = start('owner', body)
  const last = start('owner', { ...body, turn: first.id, bot: 'researcher' })
  store.run("DELETE FROM turns WHERE uid='owner' AND bot='writer'")
  const remaining = [{ id: body.turn }, { id: last.id }]
  assert.deepEqual(attach('owner', remaining), remaining)
  assert.equal(store.get('SELECT COUNT(*) AS n FROM handoffs').n, 0)
  assert.equal(store.get('SELECT input FROM turns WHERE id=?', last.id).input, body.input)
})

test('failure during startup leaves no orphan turn and the next request can succeed', t => {
  const { store, agent, start, body, turn } = setup(t)
  const broken = createHandoff(store, {
    start() {
      turn('owner', 'writer')
      throw Error('unavailable')
    },
  })
  assert.throws(() => broken.start('owner', body), /unavailable/)
  assert.equal(store.get('SELECT COUNT(*) AS n FROM turns').n, 1)
  assert.equal(createHandoff(store, agent).attach('owner', [{ id: body.turn }])[0].handoff, undefined)
  assert.ok(start('owner', body).id)
})

test('the real agent gets a normal message, without source history or extra model calls', async t => {
  const { store, body } = setup(t)
  const seen = []
  store.put('owner', 'model', { provider: 'openrouter', model: 'offline' })
  const agent = createAgent({
    env: {}, store, memory: { recall: () => [] },
    channels: { status: () => ({ gmail: {} }) },
    devices: { list: () => [] },
    async complete({ messages }) {
      seen.push(messages.map(message => message.content))
      return { role: 'assistant', content: 'ویرایش شد.' }
    },
  })
  let task
  const handoff = createHandoff(store, { start(...args) {
    const job = agent.start(...args)
    task = job.task
    return job
  } })
  const job = handoff.start('owner', body)
  assert.throws(() => handoff.start('owner', body), { status: 409 })
  await task
  assert.equal(seen.length, 1)
  assert.equal(seen[0].at(-1), body.input)
  assert.doesNotMatch(JSON.stringify(seen), /source request|private source answer/)
  const [result] = handoff.attach('owner', agent.history('owner', 'writer'))
  assert.equal(result.id, job.id)
  assert.equal(result.status, 'done')
  assert.equal(result.handoff.from.id, body.turn)
})
