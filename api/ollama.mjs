import { randomUUID } from 'node:crypto'
import { fail } from './store.mjs'

const endpoint = 'http://ollama:11434/api/chat'
const invalid = () => fail(502, 'پاسخ مدل محلی کامل نبود. لطفاً دوباره امتحان کن.')
const tooLong = () => fail(413, 'متن برای مدل محلی طولانی است. درخواست را به بخش‌های کوچک‌تر تقسیم کن.')
const interrupted = () => fail(504, 'درخواست پیش از دریافت پاسخ متوقف شد.')

// Estimate space for English and Persian. The native context limit remains authoritative.
const cost = data => Math.ceil(JSON.stringify(data).replace(/[^\x00-\x7f]/gu, 'xxx').length / 3) + 10
const clip = (text, n) => text.length <= n ? text : text.slice(0, n).toWellFormed() + '\n[… بخش پایانی حذف شد]'

function argumentsOf(value) {
  let args
  try { args = typeof value === 'string' ? JSON.parse(value) : value }
  catch { invalid() }
  if (!args || typeof args !== 'object' || Array.isArray(args)) invalid()
  return args
}

// Keep tool schemas small. The agent validates every call against the full schema.
function definitions(tools) {
  return JSON.parse(JSON.stringify(tools, (key, value) =>
    ['pattern', 'minLength', 'additionalProperties'].includes(key) ? undefined : value))
}

function history(messages, tools) {
  const system = []
  const turns = []
  const pending = new Map()
  for (const { role, content, tool_calls, tool_call_id } of messages) {
    if (role === 'system') {
      system.push(clip(content, 3800))
      continue
    }
    if (role === 'user' || !turns.length) turns.push([])
    const native = { role, content: content ?? '' }
    if (role === 'assistant' && tool_calls?.length) {
      native.tool_calls = tool_calls.map(({ id, function: fn }, index) => {
        if (!id || pending.has(id)) invalid()
        pending.set(id, fn.name)
        return { id, function: { index, name: fn.name, arguments: argumentsOf(fn.arguments) } }
      })
    } else if (role === 'tool') {
      if (!pending.has(tool_call_id)) invalid()
      native.tool_call_id = tool_call_id
      native.tool_name = pending.get(tool_call_id)
      pending.delete(tool_call_id)
    } else if (role !== 'user' && role !== 'assistant') invalid()
    turns.at(-1).push(native)
  }
  if (pending.size || !turns.length) invalid()

  const prefix = system.length ? [{ role: 'system', content: system.join('\n\n') }] : []
  const current = turns.pop()
  // Trim only evidence, never turn a partial user request or argument into a proposed action.
  let room = 6700 - cost(tools) - cost(prefix) - cost(current)
  if (room < 0) {
    const replies = current.filter(m => m.role === 'tool').reverse()
    const originals = replies.map(m => m.content)
    for (let limit = 3000; room < 0 && limit >= 128 && replies.length; limit = Math.floor(limit / 2)) {
      replies.forEach((m, i) => { m.content = clip(originals[i], i ? Math.floor(limit / 2) : limit) })
      room = 6700 - cost(tools) - cost(prefix) - cost(current)
    }
    if (room < 0) tooLong()
  }
  // Drop older turns as whole groups to avoid orphaning replies or tool results.
  for (const turn of turns.slice(-3).reverse()) {
    room -= cost(turn)
    if (room < 0) break
    current.unshift(...turn)
  }
  return prefix.concat(current)
}

function assistant(response, tools) {
  const m = response?.message
  if (response?.error || response?.done === false || response?.done_reason === 'length' || m?.role !== 'assistant') invalid()
  if (m.content != null && typeof m.content !== 'string') invalid()
  const content = m.content?.trim() || null
  const calls = m.tool_calls ?? []
  if (!Array.isArray(calls) || calls.length > 8 || (!calls.length && !content)) invalid()
  if (!calls.length) return { role: 'assistant', content }
  if (!tools.length) invalid()

  const ids = new Set()
  const tool_calls = calls.map(call => {
    const id = call?.id || 'call_' + randomUUID()
    const fn = call?.function
    if (typeof id !== 'string' || id.length > 512 || ids.has(id) ||
        typeof fn?.name !== 'string' || !/^[\w-]{1,128}$/.test(fn.name)) invalid()
    ids.add(id)
    return { id, type: 'function', function: { name: fn.name, arguments: JSON.stringify(argumentsOf(fn.arguments)) } }
  })
  return { role: 'assistant', content, tool_calls }
}

export async function localChat({ model = 'qwen3:4b', messages, tools = [], format, project=false, signal, fetch = globalThis.fetch }) {
  if (signal?.aborted) interrupted()
  if (typeof model !== 'string' || model.length > 160 || !/^(?:\w[\w.-]*\/){0,3}\w[\w.-]*(?::\w[\w.-]*)?$/.test(model) ||
      /(^|[-:/.])cloud($|[-:/.])/i.test(model))
    fail(400, 'نام مدل محلی معتبر نیست.')
  const functions = definitions(tools)
  const body = {
    model, stream: false, think: false, truncate: false, shift: false,
    options: { num_ctx: 8192, num_predict: project?3100:800, temperature: 0.15 },
    messages: history(messages, functions),
  }
  if (functions.length) body.tools = functions
  else if (format) { body.format = format; body.options.temperature = 0 }
  let response
  try {
    response = await fetch(endpoint, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body), redirect: 'error', signal,
    })
  } catch {
    if (signal?.aborted) interrupted()
    fail(503, 'ارتباط با مدل محلی برقرار نشد. کمی بعد دوباره امتحان کن.')
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {})
    if (response.status === 404) fail(503, 'مدل محلی هنوز آماده نیست.')
    invalid()
  }
  let result
  try {
    const chunks = []
    let size = 0
    for await (const chunk of response.body) {
      size += chunk.length
      if (size > 256 * 1024) invalid()
      chunks.push(chunk)
    }
    result = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    if (signal?.aborted) interrupted()
    invalid()
  }
  if (signal?.aborted) interrupted()
  return assistant(result, functions)
}
