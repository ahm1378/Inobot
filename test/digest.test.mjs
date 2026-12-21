import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createAgent } from '../api/agent.mjs'
import { createRoutines } from '../api/routines.mjs'
import { createBudget } from '../api/budget.mjs'
import { openStore } from '../api/store.mjs'
import { MemoryGraph } from '../memory/index.mjs'

const due = Date.parse('2026-12-17T05:30:00Z')
const email = 'original@example.test'
const rule = { bot: 'assistant', time: '09:00', frequency: 'daily', input: 'مرور جیمیل برای پروژه سپهر', brief: true }
const secret = 'sk-or-v1-' + 'Z'.repeat(44)
const snippets = [
  { id: 'm1', from: 'team@example.test', subject: 'گزارش', date: 'Wed, 16 Dec 2026', snippet: 'جلسه ساعت چهار برگزار می‌شود', body: 'FULL_BODY_PRIVATE' },
  { id: 'm2', from: 'other@example.test', subject: 'فوری', snippet: secret, payload: { text: 'PRIVATE_ATTACHMENT' } },
]

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'digest-'))
  const env = { OPENROUTER_API_KEY: 'synthetic', DEFAULT_MODEL: 'mock/model' }
  const store = openStore(dir, env)
  t.after(() => {
    store.db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  for (const uid of ['owner', 'other']) {
    store.run('INSERT INTO accounts (id,name) VALUES (?,?)', uid, uid)
    store.run('INSERT INTO bots VALUES (?,?,?,?,?)', uid, rule.bot, 'همراه', rule.bot, '')
  }
  const gmail = { connected: true, email, read: true, drafts: true }
  const searches = [], prohibited = [], requests = [], starts = [], pending = []
  const forbidden = name => () => { prohibited.push(name); throw Error('Forbidden digest action') }
  t.mock.method(globalThis, 'fetch', forbidden('network'))
  const channels = {
    status: uid => ({ gmail: uid === 'owner' ? { ...gmail } : { connected: false } }),
    async gmailSearch(uid, args) {
      searches.push({ uid, args })
      return structuredClone(snippets)
    },
    gmailRead: forbidden('full-message'), gmailDraft: forbidden('draft'), gmailSend: forbidden('send'),
  }
  const memory = new MemoryGraph(store.db)
  const budget = createBudget(store.db, { env })
  const fixture = { store, channels, searches, requests, starts, gmail, memory, budget, now: due - 1000 }
  const agent = createAgent({
    store, env, memory, channels, budget, devices: { list: () => [] },
    async complete({ messages, tools, onUsage }) {
      requests.push(structuredClone({ messages, tools }))
      onUsage(0.001)
      return fixture.reply ?? { role: 'assistant', content: 'DIGEST_OUTPUT_PRIVATE' }
    },
  })
  const dispatch = {
    start(...args) {
      starts.push(args)
      const turn = agent.start(...args)
      pending.push(turn.task)
      return turn
    },
  }
  const routines = createRoutines(store, dispatch, { now: () => fixture.now, channels })
  const run = async () => {
    fixture.now = due
    routines.tick()
    routines.tick()
    await Promise.all(pending)
    return routines.list('owner', rule.bot)[0]
  }
  t.after(() => assert.deepEqual(prohibited, []))
  return Object.assign(fixture, { agent, routines, run })
}

test('the Gmail digest reads once, strips secrets and isolates both sides of chat history', async t => {
  const f = setup(t)
  f.reply = { role: 'assistant', content: 'OLD_REPLY_PRIVATE' }
  await f.agent.start('owner', rule.bot, 'OLD_CHAT_PRIVATE').task
  f.reply = undefined
  f.routines.add('owner', rule)
  assert.deepEqual(f.routines.list('other', rule.bot), [])
  assert.deepEqual(f.searches, [])
  const row = await f.run()
  assert.equal(row.status, 'done')
  assert.deepEqual(f.starts, [['owner', rule.bot, rule.input, false, false, { email }]])
  assert.deepEqual(f.searches, [{ uid: 'owner', args: { query: 'in:inbox is:unread', limit: 5 } }])
  assert.equal(f.requests.length, 2)
  const digest = f.requests[1]
  assert.deepEqual(digest.tools, [])
  const { previews } = JSON.parse(digest.messages.at(-1).content)
  assert.equal(previews.length, 2)
  assert.equal(previews[1].snippet, '[redacted]')
  assert.deepEqual(Object.keys(previews[0]).sort(), ['date', 'from', 'snippet', 'subject'])
  const data = JSON.stringify(digest.messages)
  assert.ok(data.includes(snippets[0].snippet))
  assert.ok(!data.includes(secret))
  assert.doesNotMatch(data, /OLD_CHAT_PRIVATE|OLD_REPLY_PRIVATE|FULL_BODY_PRIVATE|PRIVATE_ATTACHMENT/)
  assert.equal(f.agent.history('owner', rule.bot).at(-1).output, 'DIGEST_OUTPUT_PRIVATE')
  assert.deepEqual(f.agent.history('other', rule.bot), [])
  f.reply = { role: 'assistant', content: 'پاسخ جدید' }
  await f.agent.start('owner', rule.bot, 'پرسش جدید').task
  assert.equal(f.requests.length, 3)
  const normal = JSON.stringify(f.requests[2].messages)
  assert.match(normal, /OLD_REPLY_PRIVATE/)
  assert.ok(!normal.includes(rule.input))
  assert.ok(!normal.includes(snippets[0].snippet))
  assert.doesNotMatch(normal, /DIGEST_OUTPUT_PRIVATE/)
  assert.deepEqual(f.memory.list('owner'), [])
  assert.equal(f.budget.summary('owner').reserved, 0)
  assert.equal(f.budget.summary('owner').used, 0.003)
})

test('creating a digest requires a connected readable mailbox with an identity', t => {
  const f = setup(t)
  for (const invalid of [{ connected: false }, { read: false }, { email: '' }]) {
    Object.assign(f.gmail, { connected: true, email, read: true }, invalid)
    assert.throws(() => f.routines.add('owner', rule), { public: true })
  }
  assert.deepEqual(f.routines.list('owner', rule.bot), [])
  assert.deepEqual(f.searches, [])
  assert.deepEqual(f.requests, [])
})

for (const [label, change] of [
  ['another mailbox replaces the authorized account', { email: 'new@example.test' }],
  ['Gmail disconnects', { connected: false, email: null }],
  ['read permission is withdrawn', { read: false }],
]) {
  test('digest stops before reading when ' + label, async t => {
    const f = setup(t)
    f.routines.add('owner', rule)
    Object.assign(f.gmail, change)
    const row = await f.run()
    assert.ok(['failed', 'skipped'].includes(row.status), row.status)
    assert.deepEqual(f.searches, [])
    assert.deepEqual(f.requests, [])
    assert.equal(f.budget.summary('owner').reserved, 0)
  })
}

test('unsolicited model tool calls cannot turn a read-only digest into a Gmail write', async t => {
  const f = setup(t)
  f.reply = { role: 'assistant', content: null, tool_calls: [{
    type: 'function', id: 'forged', function: { name: 'gmail_draft', arguments: JSON.stringify({
      to: 'recipient@example.test', subject: 'forged', body: 'do not create',
    }) },
  }] }
  f.routines.add('owner', rule)
  const row = await f.run()
  assert.equal(f.searches.length, 1)
  assert.equal(f.requests.length, 1)
  assert.deepEqual(f.requests[0].tools, [])
  assert.equal(row.status, 'failed')
  assert.ok(!f.agent.history('owner', rule.bot).at(-1)?.approval)
  assert.deepEqual(f.memory.list('owner'), [])
})

test('switching mailboxes during the Gmail read prevents sending old snippets to the model', async t => {
  const f = setup(t)
  const search = f.channels.gmailSearch
  f.channels.gmailSearch = async (...args) => {
    const messages = await search(...args)
    f.gmail.email = 'replacement@example.test'
    return messages
  }
  f.routines.add('owner', rule)
  const row = await f.run()
  assert.equal(row.status, 'failed')
  assert.equal(f.searches.length, 1)
  assert.deepEqual(f.requests, [])
  assert.equal(f.budget.summary('owner').used, 0)
})

test('empty inbox completes without model calls or account charges', async t => {
  const f = setup(t)
  f.channels.gmailSearch = t.mock.fn(async () => [])
  f.routines.add('owner', rule)
  assert.equal((await f.run()).status, 'done')
  assert.equal(f.channels.gmailSearch.mock.callCount(), 1)
  assert.deepEqual(f.requests, [])
  assert.equal(f.budget.summary('owner').used, 0)
})
