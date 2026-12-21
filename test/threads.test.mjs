import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openStore } from '../api/store.mjs'
import { createThreads } from '../api/threads.mjs'
import { createAgent } from '../api/agent.mjs'

const uid = 'owner', bot = 'assistant'
const missing = { status: 404, public: true }

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'threads-test-'))
  const store = openStore(dir, {})
  t.after(() => {
    store.db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  for (const owner of [uid, 'other']) {
    store.run('INSERT INTO accounts(id,name) VALUES (?,?)', owner, owner)
    for (const name of [bot, 'writer'])
      store.run('INSERT INTO bots VALUES (?,?,?,?,?)', owner, name, name, name, '')
  }
  function add(input, created, { owner = uid, assistant = bot, status = 'done', thread = '' } = {}) {
    const id = randomUUID()
    store.run(`INSERT INTO turns(id,uid,bot,input,output,created,status,thread)
      VALUES (?,?,?,?,?,?,?,?)`, id, owner, assistant, input, 'answer to ' + input, created, status, thread)
    return id
  }
  const rows = () => store.all('SELECT * FROM turns ORDER BY rowid')
  const current = () => rows().filter(r => r.uid === uid && r.bot === bot && !r.thread).map(r => r.id)
  return { store, add, rows, current, ...createThreads(store) }
}

test('new chats archive every turn and restoration only changes thread membership', t => {
  const f = setup(t)
  f.switchTo(uid, bot)
  assert.deepEqual(f.list(uid, bot), [])
  const original = [f.add('پرسش اول', 1), f.add('دوم', 2, { status: 'failed' })]
  const before = f.rows()
  f.switchTo(uid, bot, null)
  assert.deepEqual(f.current(), [])
  const [{ id }] = f.list(uid, bot)
  assert.match(id, /^[a-f0-9-]{36}$/)
  assert.deepEqual(f.list(uid, bot), [{ id, title: 'پرسش اول', created: 2, count: 2 }])
  f.switchTo(uid, bot)
  assert.equal(f.list(uid, bot).length, 1)

  const second = f.add('گفت‌وگوی تازه', 3)
  f.switchTo(uid, bot, id)
  assert.deepEqual(f.current(), original)
  assert.deepEqual(f.rows().slice(0, 2), before)
  const [archived] = f.list(uid, bot)
  assert.notEqual(archived.id, id)
  assert.equal(archived.title, 'گفت‌وگوی تازه')
  assert.throws(() => f.switchTo(uid, bot, id), missing)
  assert.deepEqual(f.current(), original)
  f.switchTo(uid, bot, archived.id)
  assert.deepEqual(f.current(), [second])
  assert.equal(f.rows().length, 3)
  assert.notEqual(f.list(uid, bot)[0].id, id)
})

test('titles use the first input, preserve Unicode, and sort by last activity without a history cap', t => {
  const f = setup(t)
  const id = randomUUID()
  const title = 'س'.repeat(79) + '🌙'
  f.add('آخرین پیام', 500, { thread: id })
  f.add(title + 'ادامه', 1, { thread: id })
  f.add('همان زمان', 1, { thread: id })
  for (let n = 0; n < 120; n++) f.add('پیام ' + n, 2 + n, { thread: randomUUID() })
  f.add('پیام جاری', 900)
  const list = f.list(uid, bot)
  assert.equal(list.length, 121)
  assert.deepEqual(list[0], { id, title, created: 500, count: 3 })
  assert.equal(list[1].title, 'پیام 119')
  assert.equal(list.at(-1).title, 'پیام 0')
})

test('thread identifiers are scoped to both account and assistant', t => {
  const f = setup(t)
  const thread = randomUUID()
  f.add('متن جاری', 1)
  f.add('متن کاربر دیگر', 2, { owner: 'other', thread })
  f.add('دستیار دیگر', 3, { assistant: 'writer', thread })
  const before = f.rows()
  assert.deepEqual(f.list(uid, bot), [])
  assert.throws(() => f.list(uid, 'absent'), missing)
  assert.throws(() => f.switchTo(uid, 'absent'), missing)
  assert.throws(() => f.switchTo(uid, bot, thread), missing)
  assert.throws(() => f.switchTo(uid, bot, randomUUID()), missing)
  for (const malformed of ['', 'invalid', {}, false])
    assert.throws(() => f.switchTo(uid, bot, malformed), { status: 400, public: true })
  assert.deepEqual(f.rows(), before)
  const own = f.add('گفت‌وگوی خودم', 4, { thread })
  assert.deepEqual(f.list(uid, bot), [{ id: thread, title: 'گفت‌وگوی خودم', created: 4, count: 1 }])
  f.switchTo(uid, bot, thread)
  assert.deepEqual(f.current(), [own])
  assert.deepEqual(f.rows().slice(1, 3), before.slice(1))
})

test('ongoing jobs and parallel replies block both archive and restore for their own assistant', t => {
  const f = setup(t)
  const thread = randomUUID()
  f.add('previous', 1, { thread })
  const active = f.add('current', 2)
  f.add('other account', 3, { owner: 'other', status: 'running' })
  f.add('other assistant', 4, { assistant: 'writer', status: 'waiting' })
  for (const status of ['running', 'remote', 'waiting', 'replying']) {
    f.store.run('UPDATE turns SET status=? WHERE id=?', status, active)
    const before = f.rows()
    for (const target of [null, thread])
      assert.throws(() => f.switchTo(uid, bot, target), { status: 409, public: true })
    assert.deepEqual(f.rows(), before)
  }
  f.store.run("UPDATE turns SET status='done' WHERE id=?", active)
  f.switchTo(uid, bot, thread)
  assert.equal(f.list(uid, bot)[0].title, 'current')
})

test('an error on restoration rolls back the preceding archive and releases the transaction', t => {
  const f = setup(t)
  const thread = randomUUID()
  f.add('current', 2)
  const restored = f.add('previous', 1, { thread })
  const before = f.rows()
  f.store.db.exec(`CREATE TRIGGER reject_restore BEFORE UPDATE OF thread ON turns
    WHEN NEW.thread='' BEGIN SELECT RAISE(ABORT,'restore interrupted'); END`)
  assert.throws(() => f.switchTo(uid, bot, thread), /restore interrupted/)
  assert.deepEqual(f.rows(), before)
  f.store.db.exec('DROP TRIGGER reject_restore')
  f.switchTo(uid, bot, thread)
  assert.deepEqual(f.current(), [restored])
})

test('agent history and model context follow the selected conversation', async t => {
  const f = setup(t)
  const calls = []
  f.store.put(uid, 'model', { provider: 'offline', model: 'test' })
  const agent = createAgent({
    env: {}, store: f.store, memory: { recall: () => [] }, devices: { list: () => [] },
    channels: { status: () => ({ gmail: {} }) },
    async complete({ messages }) {
      calls.push(messages.map(message => message.content))
      return { role: 'assistant', content: 'test response' }
    },
  })
  const old = f.add('old conversation marker', 1)
  f.switchTo(uid, bot)
  const [{ id }] = f.list(uid, bot)
  assert.deepEqual(agent.history(uid, bot), [])
  await agent.start(uid, bot, 'new conversation marker').task
  assert.ok(!calls[0].includes('old conversation marker'))
  f.switchTo(uid, bot, id)
  assert.deepEqual(agent.history(uid, bot).map(turn => turn.id), [old])
  await agent.start(uid, bot, 'continue this conversation').task
  assert.ok(calls[1].includes('old conversation marker'))
  assert.ok(!calls[1].includes('new conversation marker'))
})
