import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createAgent } from '../api/agent.mjs'
import { createArtifacts } from '../api/artifacts.mjs'
import { openStore } from '../api/store.mjs'
import { catalog } from '../api/tools.mjs'

const doc = { name: 'جلسه.md', text: '## تصمیم‌ها\nنسخهٔ اول آماده شد.' }
const verified = ({ name }) => ({ verified: true, name, title: name })

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'artifacts-'))
  const store = openStore(dir, {})
  t.after(() => {
    store.db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  for (const uid of ['owner', 'other']) {
    store.run('INSERT INTO accounts(id,name) VALUES (?,?)', uid, uid)
    for (const bot of ['assistant', 'writer']) {
      store.run('INSERT INTO bots VALUES (?,?,?,?,?)', uid, bot, 'دستیار ' + bot, bot, '')
    }
  }
  function turn(uid = 'owner', bot = 'assistant', status = 'running') {
    const id = randomUUID()
    store.run('INSERT INTO turns(id,uid,bot,status) VALUES (?,?,?,?)', id, uid, bot, status)
    return id
  }
  return { store, turn, shelf: createArtifacts(store) }
}

test('a verified write survives a change of active document, without exposing text in history', async t => {
  const { store, turn, shelf } = setup(t)
  let current
  const ctx = {
    store, devices: { list: () => [] }, channels: { status: () => ({ gmail: {} }) },
    screens: {
      status: () => ({ cloud: true }),
      cloud(uid, action) {
        assert.equal(uid, 'owner')
        if (action.kind === 'write') current = { title: action.name, files: [action.name], text: action.text }
        else assert.equal(action.kind, 'inspect')
        return current
      },
    },
  }
  const turnId = turn()
  const proof = await catalog(ctx, 'owner', 'assistant', 'cloud').desk_write.run(doc)
  const id = shelf.capture('owner', turnId, doc, proof)
  assert.ok(id)
  assert.equal(shelf.capture('owner', turnId, doc, proof), id)
  current = { title: 'other.txt', text: 'different' }
  store.run("UPDATE turns SET status='done' WHERE id=?", turnId)
  const restored = createArtifacts(store)
  const [summary] = restored.list('owner')
  assert.equal(summary.name, doc.name)
  assert.equal(summary.bytes, Buffer.byteLength(doc.text))
  assert.equal(summary.assistant, 'دستیار assistant')
  assert.equal(summary.text, undefined)
  assert.deepEqual(restored.file('owner', id), { ...doc, bytes: Buffer.byteLength(doc.text) })
  const history = restored.attach('owner', [{ id: turnId }, { id: 'later' }])
  assert.deepEqual(history, [{ id: turnId, artifacts: [summary] }, { id: 'later' }])
  const row = store.get('SELECT metadata,content FROM artifacts WHERE id=?', id)
  assert.equal(Buffer.from(row.metadata).includes(doc.name), false)
  assert.equal(Buffer.from(row.content).includes(doc.text), false)
})

test('only an approved and verified agent write creates a file card', async t => {
  const { store, shelf } = setup(t)
  store.put('owner', 'model', { provider: 'openrouter', model: 'offline' })
  const actions = []
  let title = 'elsewhere.txt'
  const agent = createAgent({
    env: {}, store, artifacts: shelf, memory: { recall: () => [] },
    devices: { list: () => [] }, channels: { status: () => ({ gmail: {} }) },
    screens: {
      status: () => ({ cloud: true }),
      cloud(uid, action) {
        actions.push(action.kind)
        return { title, files: [doc.name], text: doc.text }
      },
    },
    async complete({ messages, tools }) {
      if (!tools.length || messages.at(-1).role === 'tool') return { role: 'assistant', content: 'بررسی شد.' }
      return { role: 'assistant', content: null, tool_calls: [{
        id: 'write', type: 'function', function: { name: 'desk_write', arguments: JSON.stringify(doc) },
      }] }
    },
  })
  async function write(allow) {
    await agent.start('owner', 'assistant', 'فایل بساز').task
    const pending = agent.history('owner', 'assistant').at(-1)
    assert.equal(pending.approval.name, 'desk_write')
    assert.deepEqual(shelf.list('owner'), [])
    await agent.decide('owner', pending.id, pending.approval.nonce, allow)?.task
    return pending.id
  }
  await write(false)
  assert.deepEqual(actions, [])
  await write(true)
  assert.deepEqual(shelf.list('owner'), [])
  title = doc.name
  const id = await write(true)
  assert.deepEqual(actions, ['write', 'inspect', 'write', 'inspect'])
  const history = shelf.attach('owner', agent.history('owner', 'assistant'))
  assert.equal(history.at(-1).status, 'done')
  assert.equal(history.at(-1).artifacts[0].turn, id)
  assert.equal(shelf.list('owner').length, 1)
})

test('capture, filtering, preview, download and deletion respect account and turn boundaries', t => {
  const { store, turn, shelf } = setup(t)
  const first = turn(), second = turn('owner', 'writer'), other = turn('other')
  const id = shelf.capture('owner', first, doc, verified(doc))
  assert.equal(shelf.capture('other', first, doc, verified(doc)), null)
  assert.deepEqual(shelf.list('other', first), [])
  assert.deepEqual(shelf.attach('other', [{ id: first }]), [{ id: first }])
  assert.throws(() => shelf.file('other', id), { status: 404 })
  assert.throws(() => shelf.download('other', id, {}), { status: 404 })
  assert.throws(() => shelf.file('owner', '../'), { status: 400 })
  assert.throws(() => shelf.list('owner', ''), { status: 400 })
  shelf.capture('other', other, doc, verified(doc))
  shelf.capture('owner', second, doc, verified(doc))
  assert.equal(shelf.list('owner', first).length, 1)
  assert.equal(shelf.list('owner').length, 2)
  store.run('DELETE FROM turns WHERE uid=? AND bot=?', 'owner', 'assistant')
  assert.equal(store.get('SELECT 1 FROM artifacts WHERE id=?', id), undefined)
  assert.throws(() => shelf.file('owner', id), { status: 404 })
  assert.equal(shelf.list('owner')[0].turn, second)
  assert.equal(shelf.list('other')[0].turn, other)
})

test('failed proofs, inactive turns, unsafe files and credential patterns never enter the shelf', t => {
  const { turn, shelf } = setup(t)
  const id = turn()
  for (const proof of [null, {}, { ...verified(doc), verified: false }, { ...verified(doc), title: 'other.md' },
    { ...verified(doc), name: 'other.md' }, { ...verified(doc), verified: 'true' }]) {
    assert.equal(shelf.capture('owner', id, doc, proof), null)
  }
  for (const partial of [
    { name: '../note.txt' }, { name: 'note.txt\r\nX: abc' }, { name: 'note.svg' },
    { name: 'x'.repeat(100) + '.txt' }, { name: 'sk-' + 'x'.repeat(40) + '.txt' },
    { text: '' }, { text: 'test\0file' }, { text: '\ud800' }, { text: 'x'.repeat(16001) },
    { text: 'password=example' }, { text: '{"api_key":"sample"}' }, { text: 'Bearer ' + 'x'.repeat(32) },
    { text: 'sk-or-v1-' + 'y'.repeat(30) },
  ]) {
    const item = { ...doc, ...partial }
    assert.equal(shelf.capture('owner', id, item, verified(item)), null)
  }
  for (const ref of [randomUUID(), turn('owner', 'writer', 'declined'), turn('owner', 'writer', 'failed')]) {
    assert.equal(shelf.capture('owner', ref, doc, verified(doc)), null)
  }
  assert.deepEqual(shelf.list('owner'), [])
})

test('downloads are plain text attachments, preserving UTF-8 bytes and defusing spreadsheet launch', t => {
  const { turn, shelf } = setup(t)
  const ref = turn()
  for (const item of [doc, { name: 'plain.csv', text: 'city,count\nتهران,۳' },
    { name: 'formula.csv', text: 'a,b\n1,"  =1+1"' }, { name: 'text.txt', text: '<script>hello</script>' }]) {
    const id = shelf.capture('owner', ref, item, verified(item))
    const headers = {}
    let body
    shelf.download('owner', id, { setHeader: (k, v) => { headers[k] = v }, end: text => { body = text } })
    const safeName = item.name === 'formula.csv' ? 'formula.csv.txt' : item.name
    assert.match(headers['Content-Disposition'], /^attachment; /)
    assert.ok(headers['Content-Disposition'].endsWith("filename*=UTF-8''" + encodeURIComponent(safeName)))
    assert.equal(headers['Content-Type'], 'text/plain; charset=utf-8')
    assert.equal(headers['X-Content-Type-Options'], 'nosniff')
    assert.equal(headers['Cache-Control'], 'private, no-store')
    assert.equal(body, item.text)
  }
})

test('the 100-file limit is per user and never evicts older snapshots', t => {
  const { turn, shelf } = setup(t)
  const ref = turn()
  for (let i = 0; i < 100; i++) {
    const item = { name: 'file-' + i + '.txt', text: i ? 'test' : 'ت'.repeat(16000) }
    assert.ok(shelf.capture('owner', ref, item, verified(item)))
  }
  assert.equal(shelf.capture('owner', ref, doc, verified(doc)), null)
  assert.equal(shelf.list('owner').at(-1).name, 'file-0.txt')
  assert.ok(shelf.capture('other', turn('other'), doc, verified(doc)))
})
