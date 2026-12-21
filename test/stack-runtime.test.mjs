import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { pathToFileURL } from 'node:url'

const origin = 'https://example.test', base = '/a/1234-test/'
const password = 'example password only'
const spec = {
  title: 'دفتر هزینه', description: 'مدیریت هزینه‌ها', singular: 'هزینه', plural: 'هزینه‌ها',
  fields: [
    { key: 'title', type: 'text', label: 'نام', required: true },
    { key: 'amount', type: 'number', label: 'مبلغ', min: 0, required: false },
    { key: 'when', type: 'date', label: 'تاریخ', required: false },
    { key: 'category', type: 'select', label: 'دسته', options: ['A', 'B'], required: true },
    { key: 'paid', type: 'checkbox', label: 'پرداخت', required: false },
  ],
  metrics: [{ label: 'جمع', unit: 'ریال' }],
}
const data = { title: 'خرید', amount: 25, when: '', category: 'A', paid: true }
const domain = `
  export function validate(value) {
    if (!value.title.trim() || value.amount < 0 || !['A','B'].includes(value.category))
      throw Error('private validation detail')
    return {...value, title:value.title.trim()}
  }
  export const summarize = items => [{
    label: 'جمع', unit:'ریال', value:items.reduce((sum,item) => sum + item.data.amount, 0)
  }]
`

async function setup(t, overrides = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'stack-runtime-'))
  const entry = join(dir, 'server.mjs')
  let app
  t.after(() => {
    app?.server.emit('close')
    rmSync(dir, { recursive: true, force: true })
  })
  // Use only the exported application files, as in the standalone bundle.
  copyFileSync(new URL('../api/stack/runtime/server.mjs', import.meta.url), entry)
  for (const [file, text] of Object.entries({
    'app.json': JSON.stringify(spec), 'domain.mjs': domain,
    'index.html': '<main>offline fixture</main>', 'style.css': 'main{color:navy}', 'client.js': '// fixture',
  })) writeFileSync(join(dir, file), text)
  const { createApp } = await import(pathToFileURL(entry))
  const env = {
    BASE_PATH: base, APP_ORIGIN: origin, DB_PATH: join(dir, 'data.sqlite'), BUILD_ID: 'test-build', ...overrides,
  }
  function reopen(changes = {}) {
    app?.server.emit('close')
    app = null
    Object.assign(env, changes)
    app = createApp(env)
  }
  reopen()
  // Real Node request handler, with neither a listening port nor a socket.
  async function send(url, { method = 'GET', chunks = [], cookie, headers } = {}) {
    const req = Object.assign(Readable.from(chunks), {
      method, url, headers: {
        host: new URL(env.APP_ORIGIN).host, cookie, origin: env.APP_ORIGIN, 'content-type': 'application/json',
        ...headers,
      },
    })
    const res = new ServerResponse(req)
    const raw = await new Promise(resolve => {
      res.end = value => { res.finished = true; resolve(value?.toString() || '') }
      app.server.emit('request', req, res)
    })
    const json = res.getHeader('content-type')?.startsWith('application/json')
    return {
      status: res.statusCode, headers: res.getHeaders(), cookie: res.getHeader('set-cookie')?.split(';')[0],
      data: json && raw ? JSON.parse(raw) : raw,
    }
  }
  const post = (route, value, cookie, headers) => send(env.BASE_PATH + 'api/' + route, {
    method: 'POST', chunks: [Buffer.from(JSON.stringify(value))], cookie, headers,
  })
  const state = async cookie => (await send(env.BASE_PATH + 'api/state', { cookie })).data
  async function register(name) {
    const reply = await post('register', { name, password })
    assert.equal(reply.status, 200)
    assert.deepEqual(reply.data, { ok: true })
    return reply.cookie
  }
  return { dir, send, post, state, register, reopen, get db() { return app.db } }
}

test('only explicit public assets, a scoped health check and guest state are reachable', async t => {
  const f = await setup(t)
  assert.deepEqual((await f.send(base + 'health')).data, { ok: true, build: 'test-build' })
  assert.deepEqual(await f.state(), { spec, user: null, items: [], metrics: [] })
  const redirect = await f.send(base.slice(0, -1))
  assert.equal(redirect.status, 308)
  assert.equal(redirect.headers.location, base)
  for (const file of ['', 'style.css', 'client.js']) {
    const { status, headers, data } = await f.send(base + file)
    assert.equal(status, 200)
    assert.ok(data)
    assert.match(headers['cache-control'], /no-store/)
    assert.match(headers['content-security-policy'], /frame-ancestors 'self'/)
    assert.doesNotMatch(headers['content-security-policy'], /unsafe-inline|unsafe-eval/)
    assert.equal(headers['x-content-type-options'], 'nosniff')
  }
  for (const path of ['/', '/health', '/api/state', '/a/else/api/state',
    ...['app.json','server.mjs','domain.mjs','font.woff2','data.sqlite','../server.mjs','%2e%2e/client.js','api/save'].map(s => base + s)])
    assert.equal((await f.send(path)).status, 404, path)
  assert.equal((await f.send(base, { headers: { host: 'different.test' } })).status, 403)
  assert.equal((await f.post('save', { data })).status, 401)
  assert.throws(() => f.reopen({ APP_ORIGIN: 'http://remote.test' }), /HTTPS/)
})

test('credentials are salted, scoped opaque sessions survive restart, and logout revokes the token', async t => {
  const f = await setup(t)
  const user = { name: 'مریم_۱۲', password }
  const signed = await f.post('register', user)
  assert.equal(signed.status, 200)
  assert.match(signed.cookie, /^ha_1234-test=[A-Za-z0-9_-]{43}$/)
  for (const part of ['Path=' + base, 'HttpOnly', 'SameSite=Strict', 'Secure', 'Max-Age='])
    assert.ok(signed.headers['set-cookie'].includes(part))
  await f.register('other')
  const rows = f.db.prepare('SELECT hash,salt FROM accounts').all()
  assert.notDeepEqual(rows[0].salt, rows[1].salt)
  assert.notDeepEqual(rows[0].hash, rows[1].hash)
  assert.equal(rows[0].hash.length, 32)
  const sessions = f.db.prepare('SELECT digest FROM sessions').all()
  assert.ok(sessions.every(s => /^[a-f0-9]{64}$/.test(s.digest)))
  assert.ok(!JSON.stringify(sessions).includes(signed.cookie.split('=')[1]))
  const saved = await f.post('save', { data }, signed.cookie)
  assert.ok(saved.data.id)
  f.reopen()
  const state = await f.state('another=ignored; ' + signed.cookie)
  assert.deepEqual(state.user, { name: user.name })
  assert.equal(state.items[0].id, saved.data.id)
  assert.doesNotMatch(JSON.stringify(state), /example password only|digest|salt|hash/)
  assert.equal((await f.state(signed.cookie + '; ' + signed.cookie)).user, null)
  f.reopen({ BASE_PATH: '/b/1234-test/' })
  assert.equal((await f.state(signed.cookie)).user, null)
  f.reopen({ BASE_PATH: base })
  const logout = await f.post('logout', {}, signed.cookie)
  assert.equal(logout.status, 200)
  assert.match(logout.headers['set-cookie'], /Max-Age=0/)
  assert.equal((await f.state(signed.cookie)).user, null)
  const wrong = await f.post('login', { ...user, password: password + '?' })
  const unknown = await f.post('login', { ...user, name: 'absent' })
  assert.equal(wrong.status, 401)
  assert.deepEqual(wrong.data, unknown.data)
  assert.equal(wrong.cookie, undefined)
  const login = await f.post('login', user)
  assert.notEqual(login.cookie, signed.cookie)
  assert.deepEqual((await f.state(login.cookie)).items, state.items)
  f.db.exec('UPDATE sessions SET expires=0')
  assert.equal((await f.state(login.cookie)).user, null)
})

test('CRUD and computed metrics use only the authenticated account, including on account deletion', async t => {
  const f = await setup(t)
  const alice = await f.register('Alice'), bob = await f.register('bob-2')
  assert.equal((await f.post('register', { name: 'alice', password })).status, 409)
  const saved = await f.post('save', { data: { ...data, title: ' خرید ' } }, alice)
  const { id } = saved.data
  assert.equal(saved.status, 200)
  const a = await f.state(alice)
  assert.deepEqual(a.items, [{ id, data, created: a.items[0].created }])
  assert.equal(typeof a.items[0].created, 'number')
  assert.deepEqual(a.metrics, [{ label: 'جمع', unit: 'ریال', value: 25 }])
  assert.deepEqual((await f.state(bob)).items, [])
  assert.equal((await f.state(bob)).metrics[0].value, 0)
  assert.equal((await f.post('save', { id, data }, bob)).status, 404)
  assert.equal((await f.post('delete', { id }, bob)).status, 404)
  assert.deepEqual(await f.state(alice), a)
  const edited = { ...data, amount: null, paid: false }
  assert.deepEqual((await f.post('save', { id, data: edited }, alice)).data, { ok: true, id })
  assert.deepEqual((await f.state(alice)).items, [{ ...a.items[0], data: edited }])
  assert.equal((await f.post('delete', { id }, alice)).status, 200)
  assert.equal((await f.post('delete', { id }, alice)).status, 404)
  await f.post('save', { data }, alice)
  await f.post('save', { data }, bob)
  const another = (await f.post('login', { name: 'alice', password })).cookie
  assert.equal((await f.post('delete-account', { password, name: 'bob-2' }, alice)).status, 400)
  assert.equal((await f.post('delete-account', { password: 'wrong password' }, alice)).status, 401)
  assert.equal((await f.state(alice)).items.length, 1)
  assert.equal((await f.post('delete-account', { password }, alice)).status, 200)
  assert.equal((await f.state(alice)).user, null)
  assert.equal((await f.state(another)).user, null)
  assert.equal(f.db.prepare('SELECT count(*) n FROM records').get().n, 1)
  assert.deepEqual((await f.state(bob)).items[0].data, data)
  assert.equal((await f.post('login', { name: 'Alice', password })).status, 401)
})

test('all mutations require exact origin and JSON, even on a proxied app', async t => {
  const f = await setup(t, { SOCKET_PATH: 'fixture.sock' })
  for (const route of ['register', 'login', 'logout', 'save', 'delete', 'delete-account']) {
    for (const headers of [
      { origin: undefined }, { origin: 'null' }, { origin: origin + '.else.test' },
      { origin: 'https://other.example.test' }, { 'sec-fetch-site': 'cross-site' },
    ]) assert.equal((await f.post(route, {}, '', headers)).status, 403)
    assert.equal((await f.post(route, {}, '', { 'content-type': 'text/plain' })).status, 415)
  }
  const malformed = (...chunks) => f.send(base + 'api/register', { method: 'POST', chunks })
  assert.equal((await malformed(Buffer.from('{'))).status, 400)
  assert.equal((await malformed(Buffer.from([0xff]))).status, 400)
  assert.equal((await malformed(Buffer.alloc(9000), Buffer.alloc(8000))).status, 413)
  assert.equal((await f.post('register', {}, '', { 'content-length': '99999' })).status, 413)
  assert.equal((await f.send(base + 'health', { headers: { host: 'unix-proxy' } })).status, 200)
  assert.equal(f.db.prepare('SELECT count(*) n FROM accounts').get().n, 0)
})

test('invalid credentials, malformed data and rejected domain input never become records', async t => {
  const f = await setup(t, { APP_ORIGIN: 'http://127.0.0.1:3013', BASE_PATH: '/' })
  for (const value of [
    null, [], {}, { name: 'a', password }, { name: 'user!', password }, { name: 'x'.repeat(33), password },
    { name: 'user', password: '123456789' }, { name: 'user', password: ' '.repeat(11) },
    { name: 'user', password: 'x'.repeat(129) }, { name: 'user', password, admin: true },
  ]) assert.equal((await f.post('register', value)).status, 400)
  const signed = await f.post('register', { name: 'user', password })
  assert.match(signed.cookie, /^ha_local=/)
  assert.doesNotMatch(signed.headers['set-cookie'], /; Secure/)
  for (const value of [
    null, [], {}, { data, uid: 'else' }, { data, id: null }, { data, id: '../tmp' }, { data: [] },
    ...[{ title: 'x'.repeat(181) }, { title: '' }, { amount: '25' }, { amount: -1 }, { when: undefined },
      { paid: 1 }, { category: 'invalid' }, { category: {} }, { other: false }, { title: '\ud800' }]
      .map(change => ({ data: { ...data, ...change } })),
  ]) {
    const reply = await f.post('save', value, signed.cookie)
    assert.equal(reply.status, 400)
    assert.doesNotMatch(reply.data.error, /private validation detail/)
  }
  assert.equal((await f.post('save', { data, id: randomUUID() }, signed.cookie)).status, 404)
  assert.deepEqual((await f.state(signed.cookie)).items, [])
})

test('bounded auth work, record and account quotas still allow edits, deletion and cleanup', async t => {
  const f = await setup(t)
  const attempts = await Promise.all(['one', 'two'].map(name => f.post('register', { name, password })))
  assert.deepEqual(attempts.map(r => r.status).sort(), [200, 429])
  const { cookie } = attempts.find(r => r.status === 200)
  const { id: uid } = f.db.prepare('SELECT id FROM accounts').get()
  const insert = f.db.prepare('INSERT INTO records(id,uid,data,created) VALUES (?,?,?,?)')
  let id
  for (let i = 0; i < 250; i++) {
    id = randomUUID()
    insert.run(id, uid, JSON.stringify(data), i)
  }
  assert.equal((await f.post('save', { data }, cookie)).status, 409)
  assert.equal((await f.post('save', { data, id }, cookie)).status, 200)
  assert.equal((await f.post('delete', { id }, cookie)).status, 200)
  assert.equal((await f.post('save', { data }, cookie)).status, 200)
  const copy = f.db.prepare('INSERT INTO accounts SELECT ?,?,?,salt,hash FROM accounts WHERE id=?')
  for (let i = 1; i < 100; i++) copy.run(randomUUID(), 'user'+i, 'user'+i, uid)
  assert.equal((await f.post('register', { name: 'extra', password })).status, 409)
  assert.equal((await f.post('delete-account', { password }, cookie)).status, 200)
  assert.equal(f.db.prepare('SELECT count(*) n FROM accounts').get().n, 99)
  assert.equal(f.db.prepare('SELECT count(*) n FROM records').get().n, 0)
})

test('standalone verifier exercises every case separately and always removes both synthetic users', async t => {
  const f = await setup(t)
  const entry = join(f.dir, 'verify.mjs')
  copyFileSync(new URL('../api/stack/runtime/verify.mjs', import.meta.url), entry)
  const { verify } = await import(pathToFileURL(entry))
  const checks = [], paths = []
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    const target = new URL(url)
    assert.equal(target.origin, origin)
    assert.ok(target.pathname.startsWith(base + 'api/'))
    assert.equal(opts.redirect, 'error')
    paths.push(target.pathname.slice(base.length))
    const reply = await f.send(target.pathname, {
      method: opts.method, headers: opts.headers, chunks: opts.body ? [Buffer.from(opts.body)] : [],
    })
    return Response.json(reply.data, { status: reply.status, headers: reply.headers })
  })
  const run = cases => {
    writeFileSync(join(f.dir, 'checks.json'), JSON.stringify({ cases }))
    return verify({ origin, base, check(passed, message) {
      if (!passed) throw Error(message)
      checks.push(message)
    } })
  }
  const empty = () => {
    for (const table of ['accounts', 'sessions', 'records'])
      assert.equal(f.db.prepare('SELECT count(*) n FROM ' + table).get().n, 0)
  }
  await run([5, 0, 27, 90].map(amount => ({ data: { ...data, amount }, expected: [amount] })))
  assert.equal(checks.filter(c => c.includes('metrics match')).length, 4)
  assert.equal(paths.filter(p => p === 'api/delete-account').length, 2)
  assert.equal(paths.filter(p => p === 'api/login').length, 2)
  empty()
  await assert.rejects(run([{ data: { ...data, amount: 1e10 }, expected: [1e10 + 1] }]), /metrics match/)
  empty()
})
