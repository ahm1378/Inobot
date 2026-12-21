import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createReminders, reminderSpec } from '../api/reminders.mjs'
import { openStore } from '../api/store.mjs'

const start = Date.UTC(2026, 11, 31, 23, 58)
const item = { bot: 'assistant', input: 'به سارا زنگ بزنم', at: start + 1200000 }

test('relative reminders support both orders and preserve original text, digits and case', () => {
  for (const prompt of ['۲۰ دقیقه دیگه یادم بنداز به سارا زنگ بزنم', 'یادم بنداز ۲۰ دقیقه دیگه به سارا زنگ بزنم',
    '٢٠ دقیقه دیگر، یادم بینداز که به سارا زنگ بزنم']) {
    assert.deepEqual(reminderSpec(prompt, start), { input: item.input, at: item.at })
  }
  for (const prompt of ['Remind me in 20 minutes to call Sara', 'In 20 minutes, remind me to call Sara',
    'Remind me to call Sara in 20 minutes']) {
    assert.deepEqual(reminderSpec(prompt, start), { input: 'call Sara', at: item.at })
  }
  assert.deepEqual(reminderSpec('یادم بنداز ۲ ساعت بعد گزارش‌ ۳ رو بخونم', start),
    { input: 'گزارش‌ ۳ رو بخونم', at: start + 7200000 })
  assert.deepEqual(reminderSpec('Remind me in 1 day to check PDF', start),
    { input: 'check PDF', at: start + 86400000 })
})

test('declines ambiguous, recurring, negative, malformed and sensitive requests', () => {
  for (const prompt of [null, '', 'remind me', 'یادم بنداز', '۲۰ دقیقه دیگه یادم بنداز',
    'یادم بنداز هر روز ۲ ساعت بخوابم', 'یادم بنداز ۰ دقیقه دیگه بخوابم', 'یادم بنداز -۷ روز دیگه کار کنم',
    'یادم بنداز ۲ دقیقه دیگه یا ۳ دقیقه دیگه حرکت کنم', 'یادم بنداز ۱ ساعت دیگه ساعت ۷ تماس بگیرم',
    'Do not remind me in 2 minutes to drink tea', 'Remind me in 1.5 hours to call Sara',
    'Remind me in 2 hours and 15 minutes to check', 'Remind me in 1 hour and a half to check',
    'Remind me in 3 minutes to do this every day', 'Remind me in 2 hours to call at noon',
    'Remind me in 366 days to call Sara', 'Remind me in 1 day to', 'Remind me in 4 days to use password=example',
    'Remind me in 5 hours to use sk-' + 'x'.repeat(32), 'remind me in 20 minutes to call?']) {
    assert.equal(reminderSpec(prompt, start), undefined, prompt)
  }
})

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'reminders-'))
  const store = openStore(dir, {})
  const second = openStore(dir, {})
  t.after(() => {
    store.db.close()
    second.db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  for (const uid of ['a', 'b']) {
    store.run('INSERT INTO accounts(id,name) VALUES (?,?)', uid, uid)
    store.run('INSERT INTO bots VALUES (?,?,?,?,?)', uid, item.bot, 'همراه', item.bot, '')
  }
  store.run("INSERT INTO bots VALUES ('a','writer','نویسنده','writer','')")
  let time = start
  const clock = { now: () => time }
  return { store, reminders: createReminders(store, clock), other: createReminders(second, clock),
    at: value => { time = value } }
}

test('each due reminder creates one plain, context-excluded turn across restarts and workers', t => {
  const { store, reminders, other, at } = setup(t)
  const input = '[link](https://example.test/) **text**'
  const { id } = reminders.add('a', { ...item, input })
  assert.deepEqual(other.list('a', item.bot), [{ id, input, at: item.at }])
  assert.ok(!Buffer.from(store.get('SELECT input FROM reminders').input).includes(input))
  at(item.at - 1)
  reminders.tick()
  assert.equal(store.get('SELECT 1 FROM turns'), undefined)
  at(item.at)
  const stop = other.start()
  stop()
  reminders.tick()
  at(item.at + 86400000)
  other.tick()
  const turns = store.all('SELECT * FROM turns')
  assert.equal(turns.length, 1)
  assert.equal(turns[0].uid, 'a')
  assert.equal(turns[0].bot, item.bot)
  assert.equal(turns[0].input, input)
  assert.equal(turns[0].output, 'وقت یادآوریه.')
  assert.equal(turns[0].brief, 1)
  assert.equal(turns[0].status, 'done')
  assert.equal(turns[0].created, item.at)
  assert.deepEqual(reminders.list('a', item.bot), [])
})

test('busy assistants defer independently and pending reminders can still be cancelled', t => {
  const { store, reminders, at } = setup(t)
  reminders.add('a', item)
  const { id } = reminders.add('a', { ...item, input: 'حذف' })
  reminders.add('b', item)
  reminders.add('a', { ...item, bot: 'writer' })
  store.run("INSERT INTO turns(id,uid,bot,status) VALUES ('busy','a','assistant','running')")
  at(item.at + 60000)
  for (const status of ['running', 'waiting', 'remote']) {
    store.run("UPDATE turns SET status=? WHERE id='busy'", status)
    reminders.tick()
    assert.equal(reminders.list('a', item.bot).length, 2)
    assert.equal(store.get("SELECT count(*) n FROM turns WHERE status='done'").n, 2)
  }
  assert.equal(reminders.remove('a', id), true)
  store.run("UPDATE turns SET status='done' WHERE id='busy'")
  reminders.tick()
  assert.equal(store.get('SELECT count(*) n FROM turns WHERE brief=1').n, 3)
  assert.deepEqual(reminders.list('a', item.bot), [])
})

test('a failed turn insert rolls back the claim', t => {
  const { store, reminders, other, at } = setup(t)
  reminders.add('a', item)
  at(item.at)
  store.db.exec("CREATE TRIGGER broken BEFORE INSERT ON turns BEGIN SELECT RAISE(ABORT,'write failed'); END")
  assert.throws(reminders.tick, /write failed/)
  assert.equal(other.list('a', item.bot).length, 1)
  store.db.exec('DROP TRIGGER broken')
  other.tick()
  assert.equal(store.get('SELECT count(*) n FROM turns').n, 1)
})

test('validates input and dates, bounds capacity and enforces owner isolation', t => {
  const { reminders } = setup(t)
  for (const fields of [{ at: start }, { at: start - 1 }, { at: start + 0.1 }, { at: '100' },
    { at: start + 366 * 86400000 }, { input: ' ' }, { input: 'x'.repeat(2001) }, { input: '\ud800' },
    { input: '\u202ex' }, { input: 'رمز عبور = نمونه' }, { input: 'Bearer ' + 'x'.repeat(24) }]) {
    assert.throws(() => reminders.add('a', { ...item, ...fields }), { status: 400 })
  }
  assert.throws(() => reminders.add('b', { ...item, bot: 'writer' }), { status: 404 })
  const { id } = reminders.add('a', item)
  assert.deepEqual(reminders.list('b', item.bot), [])
  assert.equal(reminders.remove('b', id), false)
  for (let i = 0; i < 31; i++) reminders.add('a', { ...item, bot: 'writer', at: item.at + i })
  assert.throws(() => reminders.add('a', item), { status: 409 })
  reminders.add('b', item)
  assert.equal(reminders.remove('a', id), true)
  reminders.add('a', item)
})
