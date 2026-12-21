import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import test from 'node:test'
import { createCoding } from '../api/coding.mjs'
import { openStore } from '../api/store.mjs'
import { createWhatsApp } from '../channels/whatsapp.mjs'

const config = { phoneId: '123456789012345', appSecret: 'synthetic-app-secret-for-tests', from: '+12025550129' }
const message = {
  id: 'wamid.Test+123/abc=', type: 'text', from: config.from.slice(1),
  text: { body: '/bug  جمع فاکتور اشتباه است.\nوقتی تعداد از یک بیشتر است.  ' },
}
const change = {
  field: 'messages',
  value: { messaging_product: 'whatsapp', metadata: { phone_number_id: config.phoneId }, messages: [message] },
}
const payload = (changes = [change]) => ({
  object: 'whatsapp_business_account', entry: [{ id: '1234567890', changes }],
})
const messages = (...list) => payload([{ ...change, value: { ...change.value, messages: list } }])
const sign = (raw, secret = config.appSecret) => 'sha256=' + createHmac('sha256', secret).update(raw).digest('hex')

function setup(t, receive) {
  const dir = mkdtempSync(join(tmpdir(), 'whatsapp-test-'))
  const store = openStore(dir, {})
  t.after(() => {
    store.db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  for (const uid of ['owner', 'other']) store.run('INSERT INTO accounts(id,name) VALUES (?,?)', uid, uid)
  const coding = createCoding({ store, devices: { list: () => [] } })
  const channel = createWhatsApp(store, receive || coding.receive)
  const link = channel.configure('owner', config)
  const query = () => new URLSearchParams({
    'hub.mode': 'subscribe', 'hub.challenge': '00123456', 'hub.verify_token': link.verifyToken,
  })
  async function send({ method = 'POST', path = link.urlPath, params, headers = {}, chunks = [], app = channel }) {
    const req = Object.assign(Readable.from(chunks), { method, headers })
    const res = new ServerResponse(req)
    let body
    res.end = text => { res.finished = true; body = text }
    await app.handle(req, res, path, params)
    assert.equal(res.finished, true)
    return { status: res.statusCode, headers: res.getHeaders(), body }
  }
  function post(value = payload(), options = {}) {
    const raw = Buffer.isBuffer(value) ? value : Buffer.from(JSON.stringify(value))
    return send({
      ...options, chunks: options.chunks || [raw],
      headers: {
        'content-type': 'application/json; charset=utf-8', 'x-hub-signature-256': sign(raw), ...options.headers,
      },
    })
  }
  const tickets = (uid = 'owner') => coding.status(uid).tickets
  return { channel, store, coding, link, query, send, post, tickets }
}

test('only the configured owner sees metadata and credentials are sealed and bound to the callback', t => {
  const { channel, store, link } = setup(t)
  assert.match(link.urlPath, /^\/hooks\/whatsapp\/[a-f0-9]{32}$/)
  assert.match(link.verifyToken, /^[\w-]{43}$/)
  const owner = { connected: true, urlPath: link.urlPath, phoneId: config.phoneId, from: config.from }
  assert.deepEqual(channel.status('owner'), owner)
  assert.deepEqual(channel.status('other'), { connected: false })
  const row = store.get('SELECT * FROM channel_whatsapp WHERE uid=?', 'owner')
  for (const value of [...Object.values(config), link.verifyToken, link.urlPath.split('/').pop()]) {
    assert.ok(!Buffer.from(row.credentials).includes(value))
    assert.notEqual(row.locator, value)
  }
  for (const bad of [null, { phoneId: '' }, { phoneId: 123 }, { phoneId: '1/2' }, { from: '12025550129' },
    { from: '+0123456' }, { from: '+1 202 555 0129' }, { from: '+' + '1'.repeat(16) },
    { appSecret: 'too short' }, { appSecret: 'A'.repeat(129) }, { appSecret: ' '.repeat(32) }, { uid: 'other' }])
    assert.throws(() => channel.configure('owner', bad && { ...config, ...bad }),
      { public: true, status: 400 })
  assert.deepEqual(channel.status('owner'), owner)
  const other = channel.configure('other', config)
  assert.notEqual(other.urlPath, link.urlPath)
  assert.notEqual(other.verifyToken, link.verifyToken)
  store.run('UPDATE channel_whatsapp SET credentials=? WHERE uid=?', row.credentials, 'other')
  assert.throws(() => channel.status('other'))
})

test('challenge preserves its exact text, rejects duplicate parameters and rotates on reconfiguration', async t => {
  const { channel, link, query, send } = setup(t)
  const get = (params, path) => send({ method: 'GET', params, path })
  const valid = await get(query())
  assert.equal(valid.status, 200)
  assert.equal(valid.body, '00123456')
  assert.equal(valid.headers['cache-control'], 'no-store')
  assert.match(valid.headers['content-type'], /^text\/plain/)
  for (const [field, value] of [['mode', 'unsubscribe'], ['verify_token', 'wrong'], ['challenge', ''], ['challenge', '<html>']]) {
    const params = query()
    params.set('hub.' + field, value)
    assert.equal((await get(params)).status, 403)
  }
  const duplicate = query()
  duplicate.append('hub.verify_token', link.verifyToken)
  assert.equal((await get(duplicate)).status, 403)
  assert.equal((await send({ method: 'PUT' })).status, 405)
  assert.equal((await get(query(), link.urlPath + '/')).status, 404)
  const next = channel.configure('owner', config)
  assert.equal((await get(query())).status, 404)
  assert.equal((await get(query(), next.urlPath)).status, 403)
  const params = query()
  params.set('hub.verify_token', next.verifyToken)
  assert.equal((await get(params, next.urlPath)).status, 200)
  channel.disconnect('owner')
  assert.deepEqual(channel.status('owner'), { connected: false })
  assert.equal((await get(params, next.urlPath)).status, 404)
})

test('authenticates original bytes before parsing, including split UTF-8 and insignificant whitespace', async t => {
  const calls = []
  const { post } = setup(t, (...args) => calls.push(args))
  const raw = Buffer.from(JSON.stringify(payload(), null, 2) + '\n')
  const at = raw.indexOf('جمع') + 1
  for (const signature of [undefined, 'sha1=123', ['sha256=' + '0'.repeat(64)], sign(raw, 'wrong'), sign(raw.subarray(0, -1))])
    assert.equal((await post(raw, { headers: { 'x-hub-signature-256': signature } })).status, 403)
  const malformed = Buffer.from('not JSON')
  assert.equal((await post(malformed, { headers: { 'x-hub-signature-256': sign(raw) } })).status, 403)
  assert.equal((await post(malformed)).status, 400)
  assert.equal((await post(Buffer.from([0xff]))).status, 400)
  assert.equal((await post(raw, { headers: { 'content-type': 'text/plain' } })).status, 415)
  assert.equal((await post(raw, { headers: { 'content-encoding': 'gzip' } })).status, 415)
  assert.deepEqual(calls, [])
  const result = await post(raw, { chunks: [raw.subarray(0, at), raw.subarray(at)] })
  assert.equal(result.status, 200)
  assert.equal(result.body, 'OK')
  assert.deepEqual(calls, [['owner', 'whatsapp', message.id, message.text.body.slice(4).trim()]])
})

test('only signed text reports for the exact sender and destination enter the queue', async t => {
  const { post, tickets } = setup(t)
  const forbidden = [
    { ...payload(), object: 'other' }, { ...payload(), entry: 'invalid' },
    payload([{ ...change, field: 'statuses' }]),
    ...[{ messaging_product: 'other' }, { metadata: { phone_number_id: '1234' } }, { metadata: {} },
      { messages: undefined, statuses: [message] },
      { contacts: [{ wa_id: message.from }], messages: [{ ...message, from: undefined, from_user_id: message.from }] },
    ].map(fields => payload([{ ...change, value: { ...change.value, ...fields } }])),
    messages(null, ...[{ type: 'image' }, { from: message.from + '1' }, { from: Number(message.from) },
      { from: ' ' + message.from }, { id: '' }, { id: 'x'.repeat(257) }, { id: 'bad\nid' }]
      .map(change => ({ ...message, ...change }))),
    messages(...['plain text', '/BUG x', ' /bug x', 'text /bug x', '/buggy x', '/bug', '/bug  ', '/bug \u200c',
      '/bug \u0000x', '/bug \ud800', '/bug ' + 'x'.repeat(2001)]
      .map((body, i) => ({ ...message, id: 'id' + i, text: { body } }))),
  ]
  for (const value of forbidden) assert.equal((await post(value)).status, 200)
  assert.deepEqual(tickets(), [])
  const report = 'x'.repeat(2000)
  assert.equal((await post(messages({ ...message, text: { body: '/bug ' + report } }))).status, 200)
  assert.equal(tickets()[0].text, report)
})

test('real queue deduplicates signed batches across receiver restarts and isolates accounts', async t => {
  const { channel, store, coding, post, tickets } = setup(t)
  const other = channel.configure('other', { ...config, appSecret: 'another-test-app-secret' })
  const batch = payload([change, ...messages(
    message, { ...message, id: 'second', text: { body: '/bug second report' } },
    { ...message, id: 'secret', text: { body: '/bug password=private-example' } },
    { ...message, id: 'third', text: { body: '/bug third report' } },
  ).entry[0].changes])
  assert.equal((await post(batch, { path: other.urlPath })).status, 403)
  assert.equal((await post(batch)).status, 200)
  const restored = createWhatsApp(store, coding.receive)
  assert.equal((await post(batch, { app: restored })).status, 200)
  assert.deepEqual(tickets().map(t => t.text).sort(), [message.text.body.slice(4).trim(), 'second report', 'third report'].sort())
  assert.ok(tickets().every(t => t.source === 'whatsapp' && t.status === 'inbox'))
  assert.deepEqual(tickets('other'), [])
  channel.disconnect('owner')
  assert.equal((await post(batch, { app: restored })).status, 404)
  assert.equal(tickets().length, 3)
})

test('disconnecting during delivery invalidates streaming requests before any handoff', async t => {
  const { post, channel, tickets } = setup(t)
  const raw = Buffer.from(JSON.stringify(payload()))
  async function* split() {
    yield raw.subarray(0, 40)
    channel.disconnect('owner')
    yield raw.subarray(40)
  }
  assert.equal((await post(raw, { chunks: split() })).status, 404)
  assert.deepEqual(tickets(), [])
})

test('body, batch, concurrency and rate limits do not block another account', async t => {
  const { post, channel, tickets } = setup(t)
  const other = channel.configure('other', config)
  const over = 3 * 1024 * 1024 + 1
  assert.equal((await post(payload(), { headers: { 'content-length': String(over) } })).status, 413)
  assert.equal((await post(payload(), { chunks: [Buffer.alloc(over - 1), Buffer.from('a')] })).status, 413)
  const oversized = Array.from({ length: 1001 }, (_, i) => ({ ...message, id: 'm' + i }))
  assert.equal((await post(messages(...oversized))).status, 413)
  assert.deepEqual(tickets(), [])
  const gate = Promise.withResolvers()
  const raw = Buffer.from(JSON.stringify(payload()))
  async function* delayed() { await gate.promise; yield raw }
  const pending = [post(raw, { chunks: delayed() }), post(raw, { chunks: delayed() })]
  assert.equal((await post(raw)).status, 429)
  gate.resolve()
  for (const response of await Promise.all(pending)) assert.equal(response.status, 200)
  for (let i = 0; i < 120; i++) await post(payload([]))
  assert.equal((await post(raw)).status, 429)
  assert.equal((await post(raw, { path: other.urlPath })).status, 200)
  assert.equal(tickets().length, 1)
  assert.equal(tickets('other').length, 1)
})

test('transient queue errors request redelivery without exposing account or report details', async t => {
  const { post } = setup(t, () => { throw Error('private queue diagnostic') })
  const res = await post()
  assert.equal(res.status, 503)
  assert.equal(res.body, '')
})
