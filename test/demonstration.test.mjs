import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { openStore } from '../api/store.mjs'
import { createPlaybooks } from '../api/playbooks.mjs'
import { addStep, describeAction, instructions, maxSteps } from '../web/demonstration.mjs'

test('the recorder emits a fixed vocabulary and discards private and unknown actions', () => {
  const hidden = 'NEVER_INCLUDE'
  const sensitive = { text: hidden, origin: hidden, title: hidden, url: hidden, x: 0.428, y: 0.347, frame: hidden }
  const actions = [
    { kind: 'open' }, { kind: 'click' }, { kind: 'text' }, { kind: 'private' },
    { kind: 'key', key: hidden }, { kind: 'key', key: hidden, modifiers: ['command'] },
    { kind: 'key', key: 'enter' }, { kind: 'paste' }, { kind: 'observe' }, { kind: 'status' },
    { kind: 'key', key: 'toString' }, { kind: 'terminal' },
  ]
  const steps = actions.reduce((list, action) => addStep(list, 'computer', { ...sensitive, ...action }), [])
  assert.equal(steps.length, 5)
  assert.match(steps[4], /Enter/)
  assert.doesNotMatch(JSON.stringify(steps), /NEVER_INCLUDE|428|347|command/)
  assert.match(describeAction('browser', { kind: 'click' }), /پیوند/)
  assert.equal(describeAction('rakazo', { kind: 'click' }), undefined)
  assert.equal(describeAction(randomUUID(), { kind: 'click' }), undefined)
  // Reading these values even momentarily is unnecessary.
  assert.ok(describeAction('computer', { kind: 'text', get text() { assert.fail() } }))
  assert.ok(describeAction('computer', { kind: 'key', modifiers: ['control'], get key() { assert.fail() } }))
})

test('demonstrations keep order, combine repeated scrolling, cap history and use edited content for verification', () => {
  let steps = []
  for (const delta of [15, 80, -200, -820, 40]) steps = addStep(steps, 'cloud', { kind: 'scroll', delta })
  assert.equal(steps.length, 3)
  assert.match(steps[0], /پایین/)
  assert.match(steps[1], /بالا/)
  for (let i = 0; i < 80; i++) steps = addStep(steps, 'cloud', { kind: 'click' })
  assert.equal(steps.length, maxSteps)
  const prompt = instructions('  فهرست را باز کن.\n\nقیمت‌ها را مقایسه کن.', 'دو قیمت متفاوت')
  assert.match(prompt, /^۱\. فهرست را باز کن\.\n۲\. قیمت‌ها را مقایسه کن\./)
  assert.match(prompt, /دو قیمت متفاوت/)
  assert.match(prompt, /بررسی کن/)
  assert.match(prompt, /توقف کن/)
  assert.doesNotMatch(prompt, /کلیک/)
})

test('the server accepts only reviewed instructions and a bounded destination, with existing per-user isolation', t => {
  const dir = mkdtempSync(join(tmpdir(), 'demo-playbooks-'))
  const store = openStore(dir, {})
  t.after(() => { store.db.close(); rmSync(dir, { recursive: true, force: true }) })
  for (const uid of ['a','b']) store.run('INSERT INTO accounts(id,name) VALUES (?,?)', uid, uid)
  const books = createPlaybooks(store)
  const body = { title: 'قیمت کالا', prompt: instructions('فهرست را بخوان.', 'دو قیمت متفاوت'), demonstration: 'computer' }
  for (const invalid of [
    { sourceTurn: randomUUID() }, { demonstration: 'rakazo' }, { demonstration: randomUUID() },
    { demonstration: ['browser'] }, { screen: 'computer' }, { actions: [] }, { steps: ['forged'] },
    { frame: 'image' }, { permission: true }, { prompt: 'https://example.test/?access_token=hidden' },
    { title: 'کد ورود ۵۵۵۵' }, { prompt: 'a'.repeat(3501) },
  ]) assert.throws(() => books.save('a', { ...body, ...invalid }), { status: 400 })
  assert.deepEqual(books.list('a'), [])
  for (const target of ['computer', 'browser', 'cloud']) {
    const saved = books.save('a', { ...body, demonstration: target })
    const { id } = saved
    assert.deepEqual(saved, { id, title: body.title, prompt: body.prompt, steps: [], demonstration: true, screen: target })
    const row = store.get('SELECT data FROM playbooks WHERE id=?', id)
    assert.equal(Buffer.from(row.data).includes(body.prompt), false)
    assert.deepEqual(books.list('b'), [])
    const edit = { id, title: 'edited', prompt: 'updated' }
    assert.throws(() => books.save('b', edit), { status: 404 })
    assert.throws(() => books.save('a', { ...edit, demonstration: 'browser' }), { status: 400 })
    assert.throws(() => books.save('a', { ...edit, prompt: 'https://example.test/token/value' }), { status: 400 })
    books.save('a', edit)
    assert.deepEqual(createPlaybooks(store).list('a'), [{ ...saved, ...edit }])
    assert.equal(books.remove('a', id), true)
  }
  assert.deepEqual(store.all('SELECT id FROM turns'), [])
})
