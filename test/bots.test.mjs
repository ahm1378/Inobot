import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createBot, updateBot } from '../api/bots.mjs'
import { openStore } from '../api/store.mjs'

const profile = { name: 'بازبین کد', role: 'developer', instructions: 'فقط ایرادهای مهم رو بگو.' }
const invalid = { status: 400, public: true }

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'bots-test-'))
  const store = openStore(dir, {})
  t.after(() => {
    store.db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  for (const uid of ['owner', 'other']) {
    store.run('INSERT INTO accounts (id,name) VALUES (?,?)', uid, uid)
    store.run("INSERT INTO bots VALUES (?,'assistant','همراه','assistant','')", uid)
  }
  const read = (uid, id) => ({ ...store.get('SELECT name,role,instructions FROM bots WHERE uid=? AND id=?', uid, id) })
  return { store, read }
}

test('default and custom bots can be edited in place without detaching history or altering another account', t => {
  const { store, read } = setup(t)
  const { id } = createBot(store, 'owner', { name: '  نویسنده  ', role: 'writer' })
  assert.deepEqual(read('owner', id), { name: 'نویسنده', role: 'writer', instructions: '' })
  assert.throws(() => updateBot(store, 'other', { ...profile, id }), { status: 404 })
  assert.deepEqual(updateBot(store, 'owner', { ...profile, id }), { id })
  assert.deepEqual(read('owner', id), profile)
  store.run("INSERT INTO turns (id,uid,bot,status,input) VALUES ('old','owner',?,'done','پیام قبلی')", id)
  updateBot(store, 'owner', { ...profile, id, name: 'داور', instructions: '' })
  const linked = store.get(`SELECT t.input,b.name,b.instructions FROM turns t
    JOIN bots b ON b.uid=t.uid AND b.id=t.bot WHERE t.id='old'`)
  assert.deepEqual({ ...linked }, { input: 'پیام قبلی', name: 'داور', instructions: '' })
  updateBot(store, 'owner', { ...profile, id: 'assistant' })
  assert.deepEqual(read('owner', 'assistant'), profile)
  assert.equal(read('other', 'assistant').name, 'همراه')
})

test('every live turn blocks edits to just its own bot and account until it finishes', t => {
  const { store, read } = setup(t)
  const changes = { ...profile, id: 'assistant' }
  const otherBot = createBot(store, 'owner', { name: 'دیگری', role: 'writer' })
  store.run("INSERT INTO turns (id,uid,bot,status) VALUES ('job','owner','assistant','running')")
  for (const status of ['running', 'waiting', 'remote']) {
    store.run("UPDATE turns SET status=? WHERE id='job'", status)
    assert.throws(() => updateBot(store, 'owner', changes), { status: 409, public: true })
    assert.equal(read('owner', 'assistant').name, 'همراه')
  }
  updateBot(store, 'other', changes)
  updateBot(store, 'owner', { ...profile, ...otherBot })
  store.run("UPDATE turns SET status='failed' WHERE id='job'")
  updateBot(store, 'owner', changes)
  assert.deepEqual(read('owner', 'assistant'), profile)
})

test('profile validation rejects secrets, spoofed ownership, hidden names and unsupported roles on both paths', t => {
  const { store, read } = setup(t)
  for (const invalidFields of [
    { uid: 'other' }, { name: ' ' }, { name: '\u200c\u200f' }, { name: 'a\nb' },
    { name: 'name\u202etest' }, { name: 'x'.repeat(41) }, { name: 'sk-' + 'x'.repeat(25) },
    { instructions: 'api_key = hidden' }, { instructions: 'x'.repeat(2001) },
    { instructions: '\ud800' }, { role: 'admin' },
  ]) {
    const body = { ...profile, ...invalidFields }
    assert.throws(() => createBot(store, 'owner', body), invalid)
    assert.throws(() => updateBot(store, 'owner', { id: 'assistant', ...body }), invalid)
  }
  assert.throws(() => createBot(store, 'owner', { ...profile, id: 'assistant' }), invalid)
  assert.throws(() => updateBot(store, 'owner', profile), invalid)
  assert.equal(store.get("SELECT COUNT(*) AS n FROM bots WHERE uid='owner'").n, 1)
  assert.equal(read('owner', 'assistant').name, 'همراه')
})

test('account capacity prevents new bots but still allows editing and leaves other accounts independent', t => {
  const { store } = setup(t)
  for (let i = 1; i < 32; i++) createBot(store, 'owner', { ...profile, name: 'همکار ' + i })
  assert.throws(() => createBot(store, 'owner', profile), invalid)
  assert.deepEqual(updateBot(store, 'owner', { id: 'assistant', ...profile }), { id: 'assistant' })
  assert.ok(createBot(store, 'other', profile).id)
})
