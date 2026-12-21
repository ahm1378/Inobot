import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import http from 'node:http'
import { syncBuiltinESMExports } from 'node:module'
import { DatabaseSync } from 'node:sqlite'
import { Readable } from 'node:stream'
import { gunzipSync } from 'node:zlib'
import { assemble, asset, expression, generate, hashFiles, kit } from '../api/stack/compiler.mjs'
import { archive, createStack } from '../api/stack/service.mjs'

const row = { title: 'دفتر', quantity: 3, price: 225, cost: 150, paid: true }
const second = { title: 'مداد', quantity: 5, price: 125, cost: 100, paid: false }
const plan = {
  package: 'zod@4.6.7', title: 'فروش', description: 'فهرست سفارش‌ها', singular: 'سفارش', plural: 'سفارش‌ها',
  fields: [
    { key: 'title', type: 'text', label: 'نام' },
    { key: 'quantity', type: 'number', label: 'تعداد', min: 1, max: 100 },
    { key: 'price', type: 'number', label: 'قیمت', min: 0 },
    { key: 'cost', type: 'number', label: 'هزینه', min: 0 },
    { key: 'paid', type: 'checkbox', label: 'پرداخت' },
  ],
  metrics: [
    { label: 'فروش', operation: 'sum', expression: 'quantity * price' },
    { label: 'سود', operation: 'sum', expression: 'quantity * (price - cost)' },
    { label: 'مانده', operation: 'sum', expression: 'quantity * price * (1 - paid)' },
  ],
  cases: [{ data: row, expected: [675, 225, 0] }],
}
const files = assemble(generate(plan), { operations:['sum','sum','sum'],missing: [], cases: [{ data: second, expected: [625, 125, 625] }] })

// Only fixed, positive fixtures are loaded. Keep invalid inputs confined to
// parser tests. A data URL needs an absolute URL for the local dependency.
async function domain(spec) {
  const { domain } = generate(spec)
  const source = domain.replace("'zod'", JSON.stringify(import.meta.resolve('zod')))
  return import('data:text/javascript;base64,' + Buffer.from(source).toString('base64'))
}

test('compiled metrics preserve precedence, grouping and checkbox values across rows', async () => {
  const { validate, summarize } = await domain(plan)
  const totals = rows => summarize(rows.map(r => ({ data: validate(r) }))).map(m => m.value)
  assert.deepEqual(totals([]), [0, 0, 0])
  assert.deepEqual(totals([row]), [675, 225, 0])
  assert.deepEqual(totals([row, second]), [1300, 350, 625])
  for (const change of [{ quantity: 101 }, { quantity: 0 }, { price: '1' }, { paid: 1 }, { extra: 'unexpected' }])
    assert.throws(() => validate({ ...row, ...change }))
  const aggregates = await domain({ ...plan, metrics: [
    { label: 'میانگین', operation: 'average', expression: 'quantity * price - cost / 2' },
    { label: 'کمترین', operation: 'min', expression: '-price + cost' },
    { label: 'بیشترین', operation: 'max', expression: '(price - cost) / quantity' },
  ] })
  assert.deepEqual(aggregates.summarize([{ data: row }, { data: second }]).map(m => m.value), [587.5, -75, 25])
  const division = await domain({ ...plan, metrics: [
    { label: 'تقسیم', operation: 'sum', expression: 'price / cost' }, ...plan.metrics.slice(1),
  ] })
  assert.throws(() => division.validate({ ...row, cost: 0 }), /metric out of range/)
})

test('compiler rejects unsupported operations, nonnumeric references and unsafe field definitions', () => {
  const allowed = new Set(['quantity', 'price'])
  for (const text of [
    '', 'price +', 'price quantity', 'price + (quantity', 'price ** quantity', 'price % 2', 'price[0]',
    'price.value', 'price()', 'Math.max(price, 0)', 'price; 1', 'price || 0', 'title', 'unknown',
    'price + "1"', 'price / 2 // adjustment', '1+'.repeat(33) + '1',
  ]) assert.throws(() => expression(text, allowed), { feedback: true }, text)
  const add = field => ({ ...plan, fields: [...plan.fields, { key: 'extra', label: 'شرح', type: 'text', required: false, ...field }] })
  for (const invalid of [
    { ...plan, package: 'other' }, { ...plan, title: '<title>' }, { ...plan, fields: plan.fields.slice(1) },
    add({ key: 'title' }), add({ key: 'constructor' }), add({ key: '__proto__' }), add({ key: 'prototype' }),
    add({ key: 'abc.def' }), add({ key: 'password' }), add({ label: 'رمز عبور' }),
    add({ type: 'number', min: 5, max: 2 }), add({ type: 'select', options: ['A', 'A'] }),
    { ...plan, metrics: [{ ...plan.metrics[0], expression: 'title' }, ...plan.metrics.slice(1)] },
  ]) assert.throws(() => generate(invalid))
})

function unpack(bytes) {
  const tar = gunzipSync(bytes)
  const entries = new Map()
  let offset = 0
  while (tar[offset]) {
    const header = tar.subarray(offset, offset + 512)
    const octal = (start, width) => parseInt(header.toString('ascii', start, start + width), 8)
    const name = header.toString('ascii', 0, 100).split('\0')[0]
    assert.match(name, /^[a-z0-9][a-z0-9.-]*$/)
    assert.ok(!entries.has(name))
    assert.equal(header.toString('ascii', 257, 263), 'ustar\0')
    assert.equal(header[156], 48)
    assert.equal(octal(100, 8), 0o644)
    const copy = Buffer.from(header)
    copy.fill(32, 148, 156)
    assert.equal(octal(148, 8), copy.reduce((sum, byte) => sum + byte, 0))
    const length = octal(124, 12)
    offset += 512
    entries.set(name, tar.subarray(offset, offset + length))
    offset += Math.ceil(length / 512) * 512
  }
  assert.deepEqual(tar.subarray(offset), Buffer.alloc(1024))
  return entries
}

test('standalone archive contains the exact tested source and binary assets with no session or DB files', () => {
  const hash = hashFiles(files)
  const data = archive(files, hash)
  const entries = unpack(data)
  assert.deepEqual([...entries.keys()].sort(), [...kit, 'app.json', 'checks.json', 'domain.mjs'].sort())
  for (const name of kit) assert.deepEqual(entries.get(name), asset(name), name)
  for (const [name, content] of Object.entries(files))
    assert.equal(entries.get(name).toString('utf8'), content)
  for (const name of Object.keys(files))
    assert.throws(() => archive({ ...files, [name]: files[name] + ' ' }, hash), { status: 409 })
  assert.deepEqual(archive(files, hash), data)
})

const origin = 'https://owner.example.test'
const id = 'a'.repeat(32), other = 'b'.repeat(32)
const base = '/a/' + id + '/'
const own = 'ha_' + id + '=' + 'x'.repeat(43)
const foreign = 'ha_' + other + '=' + 'y'.repeat(43)
const attributes = '; Path=' + base + '; HttpOnly; SameSite=Strict; Max-Age=604800; Secure'
const post = { origin, 'content-type': 'application/json; charset=utf-8', 'sec-fetch-site': 'same-origin' }

function fixture(t) {
  const db = new DatabaseSync(':memory:')
  const store = {
    db,
    run: (sql, ...args) => db.prepare(sql).run(...args),
    get: (sql, ...args) => db.prepare(sql).get(...args),
    all: (sql, ...args) => db.prepare(sql).all(...args),
  }
  const calls = []
  const worker = { statusCode: 200, headers: {}, bytes: [Buffer.from('{"ok":true}')] }
  // The actual service uses a named node:http import. Synchronize its mock
  // before dispatch, then restore both interfaces. Never open a socket.
  const stub = t.mock.method(http, 'request', (options, respond) => {
    const request = new EventEmitter()
    request.destroy = error => request.emit('error', error)
    request.end = bytes => {
      calls.push({ options, bytes })
      if (worker.error) return request.destroy(worker.error)
      const { statusCode, headers } = worker
      respond(Object.assign(Readable.from(worker.bytes), { statusCode, headers }))
    }
    return request
  })
  syncBuiltinESMExports()
  t.after(() => {
    stub.mock.restore()
    syncBuiltinESMExports()
    db.close()
  })
  const stack = createStack(store, {
    path: '/mock', baseUrl: origin,
    runner: () => assert.fail('Unexpected management request'),
    external: () => assert.fail('Unexpected external request'),
  })
  store.run('INSERT INTO stack_sites VALUES (?,?,?,?,?,?,?)', 'owner', 'turn', id, 'build', 'app', 1, 0)
  async function send(route, { method = 'GET', headers = {}, chunks = [] } = {}) {
    const req = Object.assign(Readable.from(chunks), { method, headers })
    const res = {
      headers: {}, setHeader(name, value) { this.headers[name.toLowerCase()] = value },
      end(bytes) { this.body = bytes },
    }
    await stack.serve(req, res, base + route)
    return res
  }
  return { store, stack, send, worker, calls }
}

test('the proxy forwards only the one valid app cookie and the exact POST bytes', async t => {
  const { send, calls } = fixture(t)
  const payload = Buffer.from('{"title":"آزمایش"}')
  await send('api/save', {
    method: 'POST', chunks: [payload.subarray(0, 12), payload.subarray(12)],
    headers: { ...post, authorization: 'private', host: 'different.test', 'x-forwarded-for': 'untrusted',
      cookie: ['__Host-hamrah=private', foreign, own].join('; ') },
  })
  const [{ options, bytes }] = calls
  assert.equal(options.socketPath, '/mock/' + id + '/http.sock')
  assert.equal(options.path, base + 'api/save')
  assert.equal(options.method, 'POST')
  assert.deepEqual(options.headers, { host: new URL(origin).host, cookie: own, origin, 'content-type': 'application/json' })
  assert.deepEqual(bytes, payload)
  for (const cookie of [foreign, own + '; ' + own, own.slice(0, -1), own + 'x', own.slice(0, -1) + '/', 'prefix' + own]) {
    await send('api/state', { headers: { cookie, authorization: 'private' } })
    assert.deepEqual(calls.at(-1).options.headers, { host: new URL(origin).host })
  }
})

test('unknown paths, missing origin, cross-site writes and oversized bodies are refused before proxying', async t => {
  const { send, calls, store, stack } = fixture(t)
  for (const route of ['app.json', 'server.mjs', 'data.sqlite', 'api/unknown', '../client.js', 'api/state/'])
    await assert.rejects(send(route), { status: 404 })
  await assert.rejects(send('api/delete', { method: 'DELETE' }), { status: 404 })
  await assert.rejects(stack.serve({}, {}, '/a/' + other + '/health'), { status: 404 })
  for (const change of [{ origin: undefined }, { origin: 'null' }, { origin: origin + '.else.test' },
    { 'sec-fetch-site': 'cross-site' }, { 'sec-fetch-site': 'same-site' }, { 'content-type': 'text/plain' }])
    await assert.rejects(send('api/login', { method: 'POST', headers: { ...post, ...change } }), { status: 403 })
  await assert.rejects(send('api/save', { method: 'POST', headers: post, chunks: [Buffer.alloc(24576), Buffer.from('1')] }),
    { status: 413 })
  store.run('UPDATE stack_sites SET live=0')
  await assert.rejects(send('health'), { status: 404 })
  store.run('UPDATE stack_sites SET live=2')
  await assert.rejects(send('api/state'), { status: 404 })
  assert.equal(calls.length, 0)
  assert.equal((await send('health')).statusCode, 200)
  assert.equal(calls.length, 1)
})

test('only the exact secure session and logout cookie can cross the response boundary', async t => {
  const { worker, send } = fixture(t)
  async function forwarded(cookie, route = 'api/login') {
    worker.headers = { 'set-cookie': Array.isArray(cookie) ? cookie : [cookie] }
    const result = await send(route, { method: 'POST', headers: post, chunks: [Buffer.from('{}')] })
    return result.headers['set-cookie']
  }
  const valid = own + attributes
  const clear = 'ha_' + id + '=' + attributes.replace('604800', '0')
  assert.equal(await forwarded(valid), valid)
  assert.equal(await forwarded(clear, 'api/logout'), clear)
  for (const invalid of [
    [valid, valid], [valid, foreign + attributes], foreign + attributes,
    own.slice(0, -1) + attributes, valid.replace(base, '/'),
    valid.replace('; HttpOnly', ''), valid.replace('; Secure', ''), valid.replace('Strict', 'Lax'),
    valid + '; Domain=example.test', valid + '; Path=/', valid + '; SameSite=Lax',
    valid + '; Max-Age=86400', valid + '; Secure',
  ]) assert.equal(await forwarded(invalid), undefined)
})

test('proxy preserves status and binary payloads while setting a route-specific type and its own security policy', async t => {
  const { worker, send } = fixture(t)
  worker.headers = {
    'content-type': 'text/html', 'cache-control': 'public', 'access-control-allow-origin': '*',
    'content-security-policy': "default-src *", location: 'https://other.example.test/',
  }
  worker.bytes = [Buffer.from([0, 1, 2]), Buffer.from([253, 254, 255])]
  for (const [route, type] of [
    ['', 'text/html; charset=utf-8'], ['client.js', 'text/javascript; charset=utf-8'],
    ['style.css', 'text/css; charset=utf-8'], ['font.woff2', 'font/woff2'], ['api/state', 'application/json; charset=utf-8'],
  ]) {
    const { headers, body, statusCode } = await send(route)
    assert.equal(statusCode, 200)
    assert.deepEqual(body, Buffer.concat(worker.bytes))
    assert.equal(headers['content-type'], type)
    assert.equal(headers['cache-control'], 'private, no-store')
    assert.equal(headers['referrer-policy'], 'no-referrer')
    assert.match(headers['content-security-policy'], /default-src 'none'/)
    assert.match(headers['content-security-policy'], /frame-ancestors 'none'/)
    assert.doesNotMatch(headers['content-security-policy'], /unsafe-inline|unsafe-eval/)
    assert.equal(headers['access-control-allow-origin'], undefined)
    assert.equal(headers.location, undefined)
  }
  worker.statusCode = 401
  worker.bytes = [Buffer.from('{"error":"ورود لازم است"}')]
  const error = await send('api/state')
  assert.equal(error.statusCode, 401)
  assert.equal(error.headers['content-type'], 'application/json')
  assert.deepEqual(error.body, worker.bytes[0])
})

test('proxy maps a broken connection or overlarge upstream response to a generic public error', async t => {
  const { worker, send } = fixture(t)
  worker.error = Error('private worker detail')
  await assert.rejects(send('api/state'), error => {
    assert.equal(error.status, 503)
    assert.equal(error.public, true)
    assert.doesNotMatch(error.message, /private worker detail/)
    return true
  })
  delete worker.error
  worker.bytes = [Buffer.alloc(1024 * 1024), Buffer.alloc(1024 * 1024), Buffer.from([0])]
  await assert.rejects(send('api/state'), { status: 503, public: true })
})
