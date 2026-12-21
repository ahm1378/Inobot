import test from 'node:test'
import assert from 'node:assert/strict'
import { complete, rakazo } from '../api/providers.mjs'

const key = 'example-key'
const messages = [{ role: 'user', content: 'اسناد امروز را پیدا کن' }]
const tools = [{ type: 'function', function: { name: 'search', parameters: { type: 'object' } } }]
const assistant = { role: 'assistant', content: 'سلام' }
const tool = {
  id: 'tool-1', type: 'function', function: { name: 'search', arguments: '{}' },
  extra_content: { google: { thought_signature: 'opaque' } },
}
const model = { provider: 'openrouter', key, model: 'example/model', messages }
const remote = { url: 'https://rakazo.example.test/', key }
const task = { id: 'job_1', status: 'needs_input', output: 'یافتم', question: 'ادامه بدهم؟' }

function recorder(...responses) {
  const calls = []
  const fetch = async (url, init) => {
    calls.push({ url, ...init, body: init.body && JSON.parse(init.body) })
    const response = responses.shift()
    if (response instanceof Error) throw response
    if (response instanceof Response) return response
    return Response.json(response)
  }
  return { calls, fetch }
}

test('round-trips function call metadata through Gemini, including nested signatures', async () => {
  const { calls, fetch } = recorder(
    { choices: [{ finish_reason: 'tool_calls', message: { role: 'assistant', tool_calls: [tool] } }] },
    { choices: [{ finish_reason: 'stop', message: assistant }] },
  )
  const args = { ...model, provider: 'gemini', tools, fetch }
  const action = await complete(args)
  assert.equal(action.content, null)
  const reply = await complete({ ...args, messages: [...messages, action, { role: 'tool', tool_call_id: tool.id, content: 'ok' }] })
  assert.deepEqual(reply, assistant)
  assert.equal(calls[0].url, 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions')
  assert.equal(calls[0].headers.Authorization, 'Bearer ' + key)
  assert.equal(calls[0].redirect, 'error')
  assert.equal(calls[0].body.provider, undefined)
  assert.deepEqual(calls[1].body.tools, tools)
  assert.deepEqual(calls[1].body.messages[1].tool_calls, [tool])
})

test('OpenRouter restricts routing and keeps provider-specific state for the next turn', async () => {
  const message = { ...assistant, reasoning_details: [{ type: 'reasoning.encrypted', data: 'opaque' }] }
  const { calls, fetch } = recorder({ choices: [{ message }] })
  const result = await complete({ ...model, fetch })
  assert.deepEqual(result, message)
  assert.equal(calls[0].url, 'https://openrouter.ai/api/v1/chat/completions')
  assert.deepEqual(calls[0].body.provider, { data_collection: 'deny', require_parameters: true })
  assert.equal(calls[0].body.tools, undefined)
})

test('rejects invalid and incomplete model replies, never returning partial calls or raw errors', async () => {
  for (const response of [
    { choices: [{ finish_reason: 'length', message: { role: 'assistant', tool_calls: [tool] } }] },
    { choices: [{ message: { role: 'system', content: 'secret' } }] },
    { choices: [{ message: { role: 'assistant', content: '' } }] },
    { choices: [{ message: { ...assistant, tool_calls: [tool, tool] } }] },
    { choices: [{ message: assistant, error: { code: 400, message: 'secret' } }] },
    { error: { code: 401, message: 'secret' } },
    new Response('secret', { status: 503 }),
    new Response('secret'),
    new Response('x'.repeat(2 * 1024 * 1024 + 1)),
    new Error('secret'),
  ]) {
    const { calls, fetch } = recorder(response)
    await assert.rejects(complete({ ...model, fetch }), e => e.public && !e.message.includes('secret'))
    assert.equal(calls.length, 1)
  }
})

test('prevents credential forwarding to unsupported services or malformed task URLs', async () => {
  const { calls, fetch } = recorder()
  await assert.rejects(complete({ ...model, provider: 'constructor', fetch }))
  await assert.rejects(complete({ ...model, key: '', fetch }))
  await assert.rejects(complete({ ...model, signal: AbortSignal.abort('secret'), fetch }), { status: 504 })
  for (const url of ['http://example.test', 'https://victim@example.test/', 'https://example.test/?q=1', 'file:///']) {
    await assert.rejects(rakazo({ url, key, fetch }))
  }
  for (const taskId of ['..', '../../admin', '//another.example.test', '?id=1', 'xx%2fother']) {
    await assert.rejects(rakazo({ ...remote, taskId, fetch }))
  }
  assert.equal(calls.length, 0)
})

test('Rakazo lists bots, creates once, reads by task ID and drops internal fields', async () => {
  const { calls, fetch } = recorder(
    { object: 'list', data: [{ id: 'research', name: 'پژوهش', owned_by: 'private' }] },
    { ...task, output: 'یافتم\u0000', error: 'secret', callback_secret: 'secret' },
    { ...task, status: 'completed', question: null },
  )
  const options = { ...remote, fetch }
  assert.deepEqual(await rakazo(options), [{ id: 'research', name: 'پژوهش' }])
  const input = { bot: 'research', input: 'کار من' }
  assert.deepEqual(await rakazo({ ...options, ...input }), task)
  assert.deepEqual(await rakazo({ ...options, taskId: task.id, ...input }), { ...task, status: 'completed', question: null })
  assert.deepEqual(calls.map(c => [c.method, c.url]), [
    ['GET', remote.url + 'api/v1/models'],
    ['POST', remote.url + 'api/v1/tasks'],
    ['GET', remote.url + 'api/v1/tasks/job_1'],
  ])
  assert.deepEqual(calls[1].body, input)
  assert.ok(calls.every(c => c.headers.Authorization === 'Bearer ' + key && c.redirect === 'error'))
})

test('retry only transient reads, refuse mismatched responses and respect Retry-After', async () => {
  const { calls, fetch } = recorder(
    new Response(null, { status: 503 }),
    task,
    new Response(null, { status: 503 }),
    { ...task, id: 'another-task' },
    new Response(null, { status: 503, headers: { 'Retry-After': '60' } }),
  )
  const args = { ...remote, fetch, url: 'http://rakazo:3000' }
  assert.deepEqual(await rakazo({ ...args, taskId: task.id }), task)
  assert.equal(calls.length, 2)
  await assert.rejects(rakazo({ ...args, bot: 'writer', input: 'write' }))
  assert.equal(calls.length, 3)
  await assert.rejects(rakazo({ ...args, taskId: task.id }))
  await assert.rejects(rakazo(args))
  assert.equal(calls.length, 5)
})
