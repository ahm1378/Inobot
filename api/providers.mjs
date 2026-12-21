import { setTimeout as sleep } from 'node:timers/promises'
import { z } from 'zod'
import { outputLimit } from './budget.mjs'
import { fail } from './store.mjs'

const endpoints = {
  openrouter: 'https://openrouter.ai/api/v1/chat/completions',
  gemini: 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions',
}
const invalid = () => fail(502, 'پاسخ سرویس کامل نبود. لطفاً دوباره امتحان کن.')
const unavailable = () => fail(502, 'ارتباط با سرویس برقرار نشد. کمی بعد دوباره امتحان کن.')
const interrupted = () => fail(504, 'درخواست پیش از دریافت پاسخ متوقف شد.')
const notConfigured = () => fail(400, 'ابتدا اتصال این سرویس را در تنظیمات بررسی کن.')

function httpError(status) {
  if (status === 401 || status === 403) fail(403, 'سرویس دسترسی را نپذیرفت. اتصال حسابت را بررسی کن.')
  if (status === 402) fail(402, 'اعتبار این سرویس کافی نیست.')
  if (status === 429) fail(429, 'تعداد درخواست‌ها زیاد شده. کمی بعد دوباره امتحان کن.')
  if (status === 400 || status === 404) fail(400, 'سرویس این درخواست را نپذیرفت. انتخابت را در تنظیمات بررسی کن.')
  unavailable()
}

// Only an HTTP rejection before an inference result can be retried for
// a background project. A 429 embedded in a paid response is ambiguous.
function rateLimited(response) {
  const raw = response.headers?.get('retry-after')?.trim()
  const until = /^\d+$/.test(raw) ? Date.now() + Number(raw) * 1000 : Date.parse(raw)
  throw Object.assign(new Error('تعداد درخواست‌ها زیاد شده. کمی بعد دوباره امتحان کن.'), {
    public: true, status: 429, rejected: true, retryAt: Number.isNaN(until) ? 0 : until
  })
}

async function request(url, { key, body, signal, fetch, onUsage }) {
  if (typeof key !== 'string' || !key.trim() || /[\r\n]/.test(key)) notConfigured()
  const headers = { Authorization: 'Bearer ' + key, Accept: 'application/json' }
  const options = { method: body ? 'POST' : 'GET', headers, signal, redirect: 'error' }
  if (body) {
    headers['Content-Type'] = 'application/json'
    options.body = JSON.stringify(body)
  }
  // Retrying a completion could incur a second charge. Retrying a task could run it twice.
  for (let attempt = 0; ; attempt++) {
    if (signal?.aborted) interrupted()
    let response
    try { response = await fetch(url, options) }
    catch { if (signal?.aborted) interrupted() }
    if (!response?.ok) {
      await response?.body?.cancel().catch(() => {})
      const retryable = !response || [502, 503, 504].includes(response.status)
      if (!body && !attempt && retryable && !response?.headers?.has('retry-after')) {
        await sleep(250, undefined, { signal }).catch(interrupted)
        continue
      }
      if ([400,401,402,403,404,429].includes(response?.status)) onUsage?.(0)
      if (response?.status === 429) rateLimited(response)
      httpError(response?.status)
    }
    try {
      const parts = []
      let size = 0
      for await (const chunk of response.body) {
        size += chunk.length
        if (size > 2 * 1024 * 1024) throw new RangeError()
        parts.push(chunk)
      }
      return JSON.parse(Buffer.concat(parts).toString('utf8'))
    } catch {
      if (signal?.aborted) interrupted()
      invalid()
    }
  }
}

const callSchema = z.looseObject({
  id: z.string().min(1).max(512),
  type: z.literal('function'),
  function: z.looseObject({ name: z.string().min(1).max(128), arguments: z.string().max(65536) }),
})
const messageSchema = z.looseObject({
  role: z.literal('assistant'), content: z.string().nullish(),
  tool_calls: z.array(callSchema).max(32).nullish(),
})

export async function complete({ onUsage, maxPrice, provider, key, model, messages, tools = [], project = false, deliberate = false, signal, fetch = globalThis.fetch }) {
  if (!Object.hasOwn(endpoints, provider) || typeof model !== 'string' || !model.trim()) notConfigured()
  const body = { model, messages, max_tokens: outputLimit(project) }
  if(project && provider==='openrouter' && model.startsWith('deepseek/'))body.response_format={type:'json_object'}
  if (tools.length) body.tools = tools
  if (provider === 'openrouter') body.provider = { data_collection: 'deny', require_parameters: true }
  if (maxPrice && provider === 'openrouter') {
    body.provider.max_price = maxPrice
    body.provider.sort = 'price'
    if (model.startsWith('deepseek/')) body.reasoning = project && !deliberate ? { enabled: false } : { effort: 'low' }
  }
  const result = await request(endpoints[provider], { key, body, signal, fetch, onUsage })
  onUsage?.(result?.usage?.cost)
  const choice = result?.choices?.[0]
  const error = result?.error ?? choice?.error
  if (error) httpError(error.code)
  if (choice?.finish_reason==='length') {
    throw Object.assign(new Error('پاسخ به انتها نرسید. برای ادامه، درخواست رو به بخش‌های کوچک‌تر تقسیم کن.'),
      {public:true,status:502,truncated:true,priced:Number.isFinite(result?.usage?.cost)&&result.usage.cost>=0})
  }
  if (['error', 'content_filter'].includes(choice?.finish_reason)) invalid()
  // Keep opaque provider metadata (including signatures on Gemini calls) for the next turn.
  const parsed = messageSchema.safeParse(choice?.message)
  if (!parsed.success) invalid()
  const message = parsed.data
  const calls = message.tool_calls ?? []
  if (!calls.length && !message.content?.trim()) invalid()
  if (new Set(calls.map(call => call.id)).size !== calls.length) invalid()
  return { ...message, content: message.content ?? null }
}

const id = z.string().regex(/^[A-Za-z0-9_-]{1,200}$/)
const clean = text => text.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\u202A-\u202E\u2066-\u2069]/g, '')
const botList = z.object({ data: z.array(z.object({ id, name: z.string().max(512).transform(clean) })) })
const task = z.object({
  id, status: z.enum(['working', 'needs_input', 'completed', 'failed', 'cancelled']),
  output: z.string().transform(text => clean(text.slice(-65536))),
  question: z.string().transform(text => clean(text.slice(0, 8192))).nullable(),
})

function rakazoOrigin(url) {
  if (!URL.canParse(url)) notConfigured()
  const parsed = new URL(url)
  if (parsed.username || parsed.password || parsed.search || parsed.hash || parsed.pathname !== '/') notConfigured()
  const local = ['127.0.0.1', '[::1]', 'host.docker.internal'].includes(parsed.hostname) ||
    /^[a-z][a-z0-9_-]*$/i.test(parsed.hostname)
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && local)) notConfigured()
  return parsed.origin + '/api/v1/'
}

// The origin is trusted server configuration. Bot names and task IDs are never used as origins.
export async function rakazo({ url, key, bot, input, taskId, signal, fetch = globalThis.fetch }) {
  const base = rakazoOrigin(url)
  const options = { key, signal, fetch }
  let raw
  if (taskId != null) {
    if (!id.safeParse(taskId).success) fail(400, 'شناسهٔ کار معتبر نیست.')
    raw = await request(base + 'tasks/' + taskId, options)
  } else if (input != null) {
    if (typeof bot !== 'string' || !bot.trim() || bot.length > 200 || typeof input !== 'string' || !input.trim())
      fail(400, 'یک دستیار و متن درخواست را وارد کن.')
    raw = await request(base + 'tasks', { ...options, body: { bot, input } })
  } else {
    const list = botList.safeParse(await request(base + 'models', options))
    if (!list.success) invalid()
    return list.data.data
  }
  const parsed = task.safeParse(raw)
  if (!parsed.success || (taskId && parsed.data.id !== taskId)) invalid()
  return parsed.data
}
