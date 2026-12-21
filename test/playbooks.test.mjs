import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createPlaybooks } from '../api/playbooks.mjs'
import { createRoutines } from '../api/routines.mjs'
import { openStore } from '../api/store.mjs'

const draft = { title: 'گزارش روز', prompt: 'گزارش کارهای امروز رو خلاصه کن.' }

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'playbooks-'))
  const store = openStore(dir, {})
  t.after(() => {
    store.db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  for (const uid of ['a', 'b']) {
    store.run('INSERT INTO accounts(id,name) VALUES (?,?)', uid, uid)
    store.run('INSERT INTO bots VALUES (?,?,?,?,?)', uid, 'assistant', 'همراه', 'assistant', '')
  }
  function turn(status, events = []) {
    const id = randomUUID()
    store.run('INSERT INTO turns(id,uid,bot,status,input,output,events) VALUES (?,?,?,?,?,?,?)',
      id, 'a', 'assistant', status, 'personal input', 'private response', JSON.stringify(events))
    return id
  }
  return { store, turn, books: createPlaybooks(store) }
}

test('playbooks are private to the account, encrypted, editable and persistent', t => {
  const { store, books } = setup(t)
  const saved = books.save('a', { title: '  گزارش روز ', prompt: draft.prompt })
  assert.deepEqual(saved, { id: saved.id, ...draft, steps: [] })
  const row = store.get('SELECT data FROM playbooks WHERE id=?', saved.id)
  assert.equal(Buffer.from(row.data).includes(draft.prompt), false)
  assert.deepEqual(books.list('b'), [])
  assert.equal(books.remove('b', saved.id), false)
  assert.throws(() => books.save('b', { id: saved.id, ...draft }), { status: 404 })
  assert.deepEqual(createPlaybooks(store).list('a'), [saved])
  const edit = books.save('a', { id: saved.id, ...draft, prompt: 'متن تازه' })
  assert.equal(edit.prompt, 'متن تازه')
  assert.deepEqual(books.list('a'), [edit])
  assert.equal(books.remove('a', saved.id), true)
  assert.deepEqual(books.list('a'), [])
  assert.throws(() => books.save('a', { id: saved.id, ...draft }), { status: 404 })
})

test('a completed turn contributes only observed labels alongside the reviewed prompt', t => {
  const { store, turn, books } = setup(t)
  const steps = ['جست‌وجو در حافظه', 'خواندن صفحهٔ وب']
  const sourceTurn = turn('done', [steps[0], ...steps, 'درخواست نامعتبر اجرا نشد', 'password=example'])
  assert.throws(() => books.save('b', { ...draft, sourceTurn }), { status: 404 })
  for (const status of ['failed', 'declined', 'waiting']) {
    assert.throws(() => books.save('a', { ...draft, sourceTurn: turn(status) }), { status: 404 })
  }
  const { id } = books.save('a', { ...draft, sourceTurn })
  assert.throws(() => books.save('a', { ...draft, sourceTurn, id }), { status: 400 })
  store.run('DELETE FROM turns')
  assert.deepEqual(books.list('a'), [{ id, ...draft, steps }])
  assert.deepEqual(books.save('a', { id, ...draft, title: 'تازه' }).steps, steps)
})

test('validation rejects secrets, forged steps and malformed or oversized fields', t => {
  const { books } = setup(t)
  for (const invalid of [
    { title: ' ' }, { title: 'x'.repeat(81) }, { title: 'a\nb' }, { prompt: '' }, { prompt: 1 },
    { prompt: 'x'.repeat(16001) }, { prompt: '\ud800' }, { prompt: '\u200c' }, { prompt: 'a\u202eb' },
    { title: 'password=example' }, { prompt: 'Bearer ' + 'x'.repeat(16) },
    { prompt: 'sk-or-v1-' + 'x'.repeat(40) }, { prompt: 'رمز عبور = نمونه' },
    { id: 2 }, { sourceTurn: 'bad' }, { steps: ['forged'] }, { uid: 'b' }, { output: 'extra' },
  ]) assert.throws(() => books.save('a', { ...draft, ...invalid }), { status: 400, public: true })
  assert.deepEqual(books.list('a'), [])
  books.save('a', { title: 'پ'.repeat(80), prompt: 'ت'.repeat(16000) })
})

test('the 32-skill limit is per account and allows edits and replacement after removal', t => {
  const { books } = setup(t)
  for (let i = 0; i < 32; i++) books.save('a', { ...draft, title: String(i) })
  assert.throws(() => books.save('a', draft), { status: 409 })
  books.save('b', draft)
  const { id } = books.list('a')[0]
  books.save('a', { id, ...draft })
  books.remove('a', id)
  books.save('a', draft)
  assert.equal(books.list('a').length, 32)
  assert.equal(books.list('b').length, 1)
})

test('only an explicit routine schedules a copy, independent of later edits and deletion', t => {
  const { books, store } = setup(t)
  const routines = createRoutines(store, { start: () => assert.fail('unexpected execution') })
  const item = books.save('a', draft)
  assert.deepEqual(routines.list('a', 'assistant'), [])
  routines.add('a', { bot: 'assistant', input: item.prompt, frequency: 'weekly', time: '10:00' })
  books.save('a', { ...draft, id: item.id, prompt: 'متن تازه' })
  books.remove('a', item.id)
  const [routine] = routines.list('a', 'assistant')
  assert.equal(routine.input, draft.prompt)
  assert.equal(routine.status, 'scheduled')
  assert.equal(routine.brief, undefined)
})

test('the verified task sets the computer destination, which survives edits',t=>{
  const {books,store,turn}=setup(t)
  const sourceTurn=turn('done',['بررسی صفحهٔ باز'])
  store.run("UPDATE turns SET screen='computer' WHERE id=?",sourceTurn)
  const saved=books.save('a',{...draft,sourceTurn})
  assert.equal(saved.screen,'computer')
  books.save('a',{...draft,id:saved.id,prompt:'edited'})
  assert.equal(books.list('a')[0].screen,'computer')
  assert.throws(()=>books.save('b',{...draft,sourceTurn}))
  assert.throws(()=>books.save('a',{...draft,screen:'computer'}))
})
