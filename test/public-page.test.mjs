import assert from 'node:assert/strict'
import { Resolver } from 'node:dns/promises'
import { EventEmitter } from 'node:events'
import https from 'node:https'
import { Readable } from 'node:stream'
import test from 'node:test'
import { readPage } from '../api/public-page.mjs'

const url = 'https://news.example.org/report?lang=fa'
const blocked = { status: 400, public: true }

function offline(t) {
  const mock = {
    queries: [], requests: [], dns4: ['93.184.216.34'], dns6: ['2606:4700:4700::1111'],
    status: 200, headers: { 'content-type': 'text/plain' }, body: ['نمونه'],
  }
  for (const family of [4, 6]) {
    t.mock.method(Resolver.prototype, 'resolve' + family, async host => {
      mock.queries.push(host)
      const records = mock['dns' + family]
      if (records instanceof Error) throw records
      return records
    })
  }
  t.mock.method(https, 'get', (options, respond) => {
    mock.requests.push(options)
    const request = new EventEmitter()
    if (mock.error) queueMicrotask(() => request.emit('error', mock.error))
    else {
      const response = Readable.from(mock.body.map(chunk => Buffer.from(chunk)))
      response.statusCode = mock.status
      response.headers = mock.headers
      queueMicrotask(() => respond(response))
    }
    return request
  })
  return mock
}

test('ambiguous authorities, credentials, ports, IPs and internal names fail before DNS', async t => {
  const mock = offline(t)
  for (const invalid of [
    'http://news.example.org/', 'file:///local', 'https://127.1', 'https://2130706433',
    'https://0x7f000001', 'https://8.8.8.8', 'https://[::1]', 'https://127%2e0%2e0%2e1',
    'https://news.example.org:443/', 'https://news.example.org:8443/',
    'https://user:pass@news.example.org', 'https://@news.example.org', 'https://news.example.org\\@other.org',
    'https://localhost', 'https://foo.local', 'https://internal', 'https://a.internal', 'https://home.arpa',
    'https://news.example.org.', 'https://foo..net', 'https://foo.test', 'https://page.example.org/#secret',
    'https://news.example.org/show/%2E%2e/other', 'https://news.example.org/?api_key=synthetic',
    'https://news.example.org/\nHost: local', 'https://news.example.org/' + 'a'.repeat(2048),
  ]) await assert.rejects(readPage({ url: invalid }), blocked)
  assert.deepEqual(mock.queries, [])
  assert.deepEqual(mock.requests, [])
})

test('all DNS answers must be global including alternative IPv4, mapped and special-purpose IPv6 ranges', async t => {
  const mock = offline(t)
  for (const address of [
    '0.0.0.0', '10.23.1.1', '100.64.1.1', '127.0.0.1', '169.254.169.254', '168.63.129.16',
    '172.20.1.1', '192.0.0.9', '192.168.1.1', '198.18.1.1', '203.0.113.1', '224.1.2.3', '255.255.255.255',
    '::1', '::', '::ffff:8.8.8.8', '::ffff:127.0.0.1', 'fe80::1%lo0', 'fc00::1', 'ff00::1', '64:ff9b::1',
    '2001::1', '2001:db8::1', '2002::1', '3fff::1', '4000::1', 'not-an-ip',
  ]) {
    mock.dns4 = ['93.184.216.34']
    mock.dns6 = []
    ;(address.includes(':') ? mock.dns6 : mock.dns4).push(address)
    await assert.rejects(readPage({ url }), blocked, address)
  }
  mock.dns4 = []
  await assert.rejects(readPage({ url }), blocked)
  assert.deepEqual(mock.requests, [])
})

test('HTTPS keeps the original host and TLS SNI but connects to one validated address without a second resolution', async t => {
  const mock = offline(t)
  mock.headers = { 'content-type': 'text/html; charset="UTF-8"', 'set-cookie': 'session=example' }
  mock.body = [`<title>گزارش &amp; خبر</title><style>private</style>
    <script>bad()</script><iframe src="/frame"></iframe><meta http-equiv=refresh content="1;url=/blocked">
    <article><h1>آمار</h1><p>یک <b>نمونه</b></p>
    <span hidden>hidden</span><div aria-hidden="true">ignore</div><nav>menu</nav></article>`]
  assert.deepEqual(await readPage({ url }), { url, title: 'گزارش & خبر', text: 'آمار یک نمونه', truncated: false })
  assert.equal(mock.requests.length, 1)
  const [options] = mock.requests
  assert.equal(options.hostname, 'news.example.org')
  assert.equal(options.servername, options.hostname)
  assert.equal(options.port, 443)
  assert.equal(options.path, '/report?lang=fa')
  assert.equal(options.rejectUnauthorized, true)
  assert.equal(options.agent, false)
  assert.equal(options.autoSelectFamily, false)
  assert.equal(options.family, 4)
  assert.equal(options.auth, undefined)
  assert.deepEqual(Object.keys(options.headers).sort(), ['Accept', 'Accept-Encoding'])
  mock.dns4[0] = '127.0.0.1'
  const lookup = (host, opts) => new Promise((resolve, reject) =>
    options.lookup(host, opts, (err, address, family) => err ? reject(err) : resolve({ address, family })))
  assert.deepEqual(await lookup(options.hostname, {}), { address: '93.184.216.34', family: 4 })
  await assert.rejects(lookup('other.example.org', {}))
  await assert.rejects(lookup(options.hostname, { all: true }))
  assert.deepEqual(mock.queries, ['news.example.org.', 'news.example.org.'])
})

test('IPv6-only JSON and long plain text are bounded and preserved as data', async t => {
  const mock = offline(t)
  mock.dns4 = Object.assign(Error('no A'), { code: 'ENODATA' })
  mock.headers = { 'content-type': 'application/ld+json' }
  mock.body = ['{"name":"<b>raw</b>"}']
  const result = await readPage({ url })
  assert.equal(mock.requests[0].family, 6)
  assert.equal(result.title, 'news.example.org')
  assert.equal(result.text, mock.body[0])
  mock.headers = { 'content-type': 'text/plain' }
  mock.body = ['a'.repeat(9000)]
  const long = await readPage({ url })
  assert.equal(long.truncated, true)
  assert.equal(long.text.length, 8000)
})

test('redirects, compressed data, binary files and advertised or streamed oversize bodies are rejected', async t => {
  const mock = offline(t)
  mock.status = 302
  mock.headers = { location: 'https://news.example.org/second' }
  await assert.rejects(readPage({ url }), { status: 502 })
  assert.equal(mock.requests.length, 1)
  mock.status = 200
  mock.headers = { 'content-type': 'image/png' }
  await assert.rejects(readPage({ url }), { status: 415 })
  mock.headers = { 'content-type': 'text/plain', 'content-encoding': 'gzip' }
  await assert.rejects(readPage({ url }), { status: 415 })
  mock.headers = { 'content-type': 'text/plain', 'content-length': '2000000' }
  await assert.rejects(readPage({ url }), { status: 413 })
  mock.headers = { 'content-type': 'text/plain' }
  mock.body = [Buffer.alloc(1024 * 1024), 'a']
  await assert.rejects(readPage({ url }), { status: 413 })
  mock.body = ['   ']
  await assert.rejects(readPage({ url }), { status: 422 })
})

test('resolution failures, request failures and deadlines are safe to report', async t => {
  const mock = offline(t)
  const hidden = error => error.public && error.status === 502 && !error.message.includes('private details')
  mock.dns6 = Error('private details')
  await assert.rejects(readPage({ url }), hidden)
  assert.equal(mock.requests.length, 0)
  mock.dns6 = []
  mock.error = Error('private details')
  await assert.rejects(readPage({ url }), hidden)
  t.mock.method(AbortSignal, 'timeout', () => AbortSignal.abort())
  await assert.rejects(readPage({ url }), { status: 504, public: true })
  assert.equal(mock.requests.length, 1)
})
