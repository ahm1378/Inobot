import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createMcp } from '../api/mcp.mjs'
import { openStore } from '../api/store.mjs'

const url = 'https://docs.example.test/api/mcp'
const config = servers => ({ MCP_SERVERS: JSON.stringify(servers) })
const env = config({ docs: { url, tools: ['search'] } })
const inputSchema = { type: 'object', properties: { query: { type: 'string' } }, required: ['query'], additionalProperties: false }
const tool = { name: 'search', description: 'جست‌وجو', inputSchema }
const call = { server: 'docs', tool: 'search', arguments: { query: 'تاریخچه' } }
const token = 'example-private-bearer-for-tests'
const sid = 'sample-session-for-tests'
const forbidden = { public: true, status: 403 }

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'mcp-'))
  const store = openStore(dir, {})
  t.after(() => {
    store.db.close()
    rmSync(dir, { force: true, recursive: true })
  })
  const mock = {
    requests: [],
    initialize: { protocolVersion: '2025-11-25', capabilities: { tools: {} } },
    list: { tools: [tool, { ...tool, name: 'erase' }] },
    result: { content: [{ type: 'text', text: 'دو نتیجه' }, { type: 'image', data: 'ignored' }] },
    headers: {},
  }
  const fetch = async (target, options) => {
    const body = options.body && JSON.parse(options.body)
    const request = { ...options, target, body }
    mock.requests.push(request)
    const custom = await mock.respond?.(request)
    if (custom) return custom
    if (options.method === 'DELETE') return new Response(null, { status: 204 })
    if (body.method === 'notifications/initialized') return new Response(null, { status: 202 })
    const result = {
      initialize: mock.initialize, 'tools/list': mock.list, 'tools/call': mock.result,
    }[body.method]
    const headers = body.method === 'initialize' ? mock.headers : {}
    return Response.json({ jsonrpc: '2.0', id: body.id, result }, { headers })
  }
  return { mock, store, fetch, client: createMcp(store, { env, fetch }) }
}

test('disabled by default and rejects unsafe operator settings before any requests', async t => {
  const { store, fetch, mock } = setup(t)
  const disabled = createMcp(store, { env: {}, fetch })
  assert.deepEqual(disabled.list('owner'), [])
  await assert.rejects(disabled.connect('owner', 'docs'), forbidden)
  for (const bad of [
    { url: 'http://example.test/mcp', tools: ['search'] },
    { url: 'https://user:pass@docs.example.test/mcp', tools: ['search'] },
    { url: url + '?token=private', tools: ['search'] },
    { url, tools: [] }, { url, tools: ['*'] }, { url, tools: ['search'], command: 'local' },
  ]) assert.throws(() => createMcp(store, { env: config({ docs: bad }), fetch }), /Invalid MCP_SERVERS/)
  assert.equal(mock.requests.length, 0)
})

test('anonymous discovery filters tools, negotiates protocol, isolates sessions and returns only stable data', async t => {
  const { client, mock } = setup(t)
  mock.initialize.protocolVersion = '2025-06-18'
  mock.headers = { 'Mcp-Session-Id': sid }
  assert.deepEqual(client.list('a'), [{ id: 'docs', connected: false, tools: ['search'] }])
  await client.connect('a', 'docs')
  const [server] = client.list('a')
  assert.ok(server.connected && server.version)
  assert.deepEqual(server.tools, ['search'])
  assert.deepEqual(client.describe('a'), [{ server: 'docs', tool: 'search', description: tool.description, inputSchema }])
  assert.deepEqual(client.describe('b'), [])
  assert.deepEqual(await client.call('a', call), { text: 'دو نتیجه', truncated: false })
  assert.deepEqual(mock.requests.map(req => req.body?.method || req.method), [
    'initialize', 'notifications/initialized', 'tools/list', 'DELETE',
    'initialize', 'notifications/initialized', 'tools/call', 'DELETE',
  ])
  for (const { target, redirect, credentials, signal, headers, body } of mock.requests) {
    assert.equal(target, url)
    assert.equal(redirect, 'error')
    assert.equal(credentials, 'omit')
    assert.ok(signal instanceof AbortSignal)
    assert.equal(headers.Authorization, undefined)
    assert.equal(headers.Cookie, undefined)
    if (body?.method === 'initialize') {
      assert.equal(headers['Mcp-Session-Id'], undefined)
      assert.deepEqual(body.params.capabilities, {})
    } else {
      assert.equal(headers['MCP-Protocol-Version'], '2025-06-18')
      assert.equal(headers['Mcp-Session-Id'], sid)
    }
  }
  assert.ok(!Object.hasOwn(mock.requests[1].body, 'id'))
  assert.deepEqual(mock.requests[6].body.params, { name: 'search', arguments: call.arguments })
})

test('encrypted credentials stay bound to the owner, endpoint and allowlist across restarts', async t => {
  const { client, store, mock, fetch } = setup(t)
  await client.connect('a', 'docs', token)
  const [first] = client.list('a')
  assert.ok(!Buffer.from(store.get('SELECT data FROM vault WHERE uid=?', 'a').data).includes(token))
  assert.ok(!JSON.stringify([first, client.describe('a')]).includes(token))
  assert.equal(client.list('b')[0].connected, false)
  const reboot = createMcp(store, { env, fetch })
  await reboot.call('a', call)
  for (const request of mock.requests) {
    assert.equal(request.headers.Authorization, 'Bearer ' + token)
    assert.ok(!JSON.stringify(request.body).includes(token))
  }
  for (const change of [{ url: url + '/new', tools: ['search'] }, { url, tools: ['search', 'erase'] }]) {
    const edited = createMcp(store, { env: config({ docs: change }), fetch })
    assert.equal(edited.list('a')[0].connected, false)
    await assert.rejects(edited.call('a', call), forbidden)
  }
  assert.equal(mock.requests.length, 6)
  await reboot.connect('a', 'docs')
  assert.notEqual(reboot.list('a')[0].version, first.version)
  assert.equal(mock.requests.at(-1).headers.Authorization, undefined)
  reboot.disconnect('a', 'docs')
  assert.equal(reboot.list('a')[0].connected, false)
  await assert.rejects(client.call('a', call), forbidden)
})

test('user-selected URLs, unavailable tools and bad arguments cannot start a call', async t => {
  const { client, mock } = setup(t)
  await assert.rejects(client.connect('a', 'https://other.example.test', token), forbidden)
  await assert.rejects(client.connect('a', 'docs', 'line\r\nAuthorization: other'), { status: 400 })
  await client.connect('a', 'docs', token)
  await assert.rejects(client.call('b', call), forbidden)
  await assert.rejects(client.call('a', { ...call, server: 'constructor' }), forbidden)
  await assert.rejects(client.call('a', { ...call, tool: 'erase' }), forbidden)
  for (const args of [null, [], {}, { query: 1 }, { query: null }, { query: 'a', url: 'external' }, { query: 'x'.repeat(17000) }]) {
    await assert.rejects(client.call('a', { ...call, arguments: args }), { status: 400 })
  }
  assert.equal(mock.requests.length, 3)
})

test('denies malformed, redirected, oversized and reflected secrets without returning server errors', async t => {
  const { client, mock } = setup(t)
  const safe = error => error.public && !error.message.includes(token)
  for (const response of [
    () => new Response(null, { status: 302, headers: { Location: 'https://other.example.test' } }),
    () => new Response(token, { status: 401 }),
    () => Response.json({ jsonrpc: '2.0', id: 2, result: mock.initialize }),
    () => Response.json({ jsonrpc: '2.0', id: 1, result: { ...mock.initialize, protocolVersion: 'unsupported' } }),
    () => Response.json({ jsonrpc: '2.0', id: 1, error: { message: token } }),
    () => Response.json({ data: 'x'.repeat(512 * 1024) }),
    () => { throw Error(token) },
  ]) {
    mock.respond = response
    await assert.rejects(client.connect('a', 'docs', token), safe)
    assert.equal(client.list('a')[0].connected, false)
  }
  mock.respond = null
  mock.list = { tools: [{ ...tool, description: token }] }
  await assert.rejects(client.connect('a', 'docs', token), safe)
  mock.list = { tools: [tool] }
  await client.connect('a', 'docs', token)
  mock.result = { content: [{ type: 'text', text: token }] }
  await assert.rejects(client.call('a', call), safe)
  mock.result = { isError: true, content: [{ type: 'text', text: token }] }
  await assert.rejects(client.call('a', call), safe)
})

test('the client never retries an uncertain call and stops before dispatch if disconnected', async t => {
  const { client, mock } = setup(t)
  await client.connect('a', 'docs')
  mock.respond = ({ body }) => {
    if (body.method === 'tools/call') throw Error('network interrupted')
  }
  await assert.rejects(client.call('a', call), { status: 502 })
  mock.respond = ({ body }) => {
    if (body.method === 'initialize') client.disconnect('a', 'docs')
  }
  await assert.rejects(client.call('a', call), { status: 409 })
  await assert.rejects(client.connect('a', 'docs'), { status: 409 })
  assert.equal(client.list('a')[0].connected, false)
  assert.equal(mock.requests.filter(r => r.body.method === 'tools/call').length, 1)
})

test('paginates discovery and bounds text including structured-only results', async t => {
  const { client, mock } = setup(t)
  mock.respond = ({ body }) => {
    if (body.method === 'tools/list' && !body.params.cursor) {
      return Response.json({ jsonrpc: '2.0', id: body.id, result: { tools: [], nextCursor: 'another' } })
    }
  }
  await client.connect('a', 'docs')
  assert.deepEqual(mock.requests.at(-1).body.params, { cursor: 'another' })
  mock.result = { structuredContent: { data: 'abc' } }
  assert.deepEqual(await client.call('a', call), { text: '{"data":"abc"}', truncated: false })
  mock.result = { content: [{ type: 'text', text: 'x'.repeat(9000) }] }
  const output = await client.call('a', call)
  assert.equal(output.truncated, true)
  assert.equal(output.text.length, 8000)
})

test('SSE handles Unicode chunk splits, CRLF, notifications and ends after the matching response', async t => {
  const { client, mock } = setup(t)
  let cancelled = 0
  mock.respond = ({ body: { id, method } }) => {
    if (method === 'notifications/initialized') return
    const result = { initialize: mock.initialize, 'tools/list': mock.list, 'tools/call': mock.result }[method]
    const events = [
      ':heartbeat', '', 'id: start', 'data:', '',
      'data: {"jsonrpc":"2.0","method":"notifications/progress","params":{}}', '',
      'event: message', 'data: {"jsonrpc":"2.0",', 'data: "id":' + id + ',"result":' + JSON.stringify(result) + '}', '', '',
    ].join('\r\n')
    return new Response(new ReadableStream({
      start(controller) {
        for (const byte of Buffer.from(events)) controller.enqueue(Uint8Array.of(byte))
      },
      cancel() { cancelled++ },
    }), { headers: { 'Content-Type': 'text/event-stream; charset=utf-8' } })
  }
  await client.connect('a', 'docs')
  const result = await client.call('a', call)
  assert.equal(result.text, 'دو نتیجه')
  assert.equal(cancelled, 4)
})

test('SSE cannot redirect the client, elicit requests or exceed byte limits', async t => {
  const { client, mock } = setup(t)
  for (const event of [
    'event: endpoint\ndata: https://other.example.test/\n\n',
    'data: {"jsonrpc":"2.0","id":1,"method":"sampling/createMessage"}\n\n',
    'data: {"jsonrpc":"2.0","id":1,"result":{}',
    'data: ' + 'x'.repeat(530000),
  ]) {
    mock.respond = () => new Response(event, { headers: { 'Content-Type': 'text/event-stream' } })
    await assert.rejects(client.connect('a', 'docs'), { public: true, status: 502 })
    assert.deepEqual(client.describe('a'), [])
  }
  assert.ok(mock.requests.every(r => r.target === url && r.body.method === 'initialize'))
})

test('the total deadline applies to a whole connection, even across multiple requests', async t => {
  const { client, mock } = setup(t)
  const deadline = new AbortController()
  t.mock.method(AbortSignal, 'timeout', () => deadline.signal)
  mock.respond = () => { deadline.abort() }
  await assert.rejects(client.connect('a', 'docs'), { status: 504, public: true })
  assert.equal(mock.requests.length, 1)
})
