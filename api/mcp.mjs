import { createHash, randomUUID } from 'node:crypto'
import { fail } from './store.mjs'
import { anonymousTransport, publicEndpoint, publicTools } from './public-mcp.mjs'
import { createOAuth } from './mcp-oauth.mjs'

const versions = ['2025-11-25', '2025-06-18']
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const simpleName = name => typeof name === 'string' && /^[a-zA-Z0-9._-]{1,128}$/.test(name)
const clean = text => text.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, '').trim()
const invalid = () => fail(502, 'پاسخ سرویس معتبر نبود. اتصال را بررسی کن.')
const unavailable = () => fail(403, 'این ابزار برای حساب تو فعال نیست.')
const changed = () => fail(409, 'اتصال تغییر کرده. دوباره درخواست بده.')
const badArgs = () => fail(400, 'ورودی این ابزار معتبر نیست.')

// Credentialed destinations and their capability ceiling come only from the operator.
// Tie every encrypted credential to the exact endpoint and allowed tool set.
function parseServers(raw) {
  const servers = new Map()
  try {
    const values = JSON.parse(raw || '{}')
    if (!object(values) || Object.keys(values).length > 16) throw Error()
    for (const [id, config] of Object.entries(values)) {
      if (!/^[a-zA-Z][a-zA-Z0-9_-]{0,39}$/.test(id) || !object(config) ||
          Object.keys(config).some(k => k !== 'url' && k !== 'tools')) throw Error()
      const { url, tools } = config
      if (typeof url !== 'string' || url.length > 2048 || !/^https:\/\/[^@\\/?#]+(?:\/[^?#]*)?$/i.test(url) ||
          /[\s\p{Cc}\\]/u.test(url)) throw Error()
      const target = new URL(url)
      if (target.username || target.password || target.protocol !== 'https:' ||
          !Array.isArray(tools) || !tools.length || tools.length > 32 ||
          !tools.every(simpleName) || new Set(tools).size !== tools.length) throw Error()
      const scope = JSON.stringify([target.href, [...tools].sort()])
      servers.set(id, { id, url: target.href, tools, scope })
    }
  } catch {
    throw Error('Invalid MCP_SERVERS. Specify a JSON object of HTTPS endpoints and explicit tool names.')
  }
  return servers
}

async function body(response) {
  const type = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase()
  if (response.status !== 200 || !response.body || !['application/json', 'text/event-stream'].includes(type)) invalid()
  let size = 0
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let partial = '', previousCR = false, linesSeen = 0
  const chunks = []
  for await (const chunk of response.body) {
    if ((size += chunk.byteLength) > 512 * 1024) invalid()
    let text = decoder.decode(chunk, { stream: true })
    if (!text) continue
    if (type === 'application/json') {
      chunks.push(text)
      continue
    }
    // Streamable HTTP can return an SSE envelope. Consume just the response
    // to this POST. Do not reconnect, follow endpoint events or answer calls.
    if (previousCR && text.startsWith('\n')) text = text.slice(1)
    previousCR = text.endsWith('\r')
    const lines = text.split(/\r\n?|\n/)
    lines[0] = partial + lines[0]
    partial = lines.pop()
    for (const line of lines) {
      if (++linesSeen > 8192) invalid()
      if (line.startsWith('data:')) chunks.push(line.slice(5).replace(/^ /, ''))
      if (line || !chunks.length) continue
      const event = chunks.join('\n').trim()
      chunks.length = 0
      if (!event) continue
      const message = JSON.parse(event)
      if (message?.id === undefined && typeof message?.method === 'string' &&
          message.method.startsWith('notifications/')) continue
      return message
    }
  }
  if (type === 'text/event-stream') invalid()
  return JSON.parse(chunks.join('') + decoder.decode())
}

// Use a fresh session per operation. Never replay a tools/call, even if the
// server expires the session or the result is lost during transport.
async function session(fetch, server, token, operation) {
  const signal = AbortSignal.timeout(20_000)
  const headers = { Accept: 'application/json, text/event-stream', 'Content-Type': 'application/json' }
  if (token) headers.Authorization = 'Bearer ' + token
  const checkSecrets = value => {
    const serialized = JSON.stringify(value)
    if ([token, headers['Mcp-Session-Id']].some(secret => secret && serialized.includes(secret))) invalid()
  }
  let nextId = 0
  async function rpc(method, params) {
    signal.throwIfAborted()
    const notify = method === 'notifications/initialized'
    const id = notify ? undefined : ++nextId
    const response = await fetch(server.url, {
      method: 'POST', headers: { ...headers }, redirect: 'error', credentials: 'omit', signal,
      body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
    })
    try {
      if (response.status === 401 || response.status === 403) {
        const error = Object.assign(new Error('سرویس دسترسی را نپذیرفت. اتصال حسابت را بررسی کن.'), {public:true,status:403})
        if (operation === publicTools) Object.defineProperty(error,'challenge',{value:response.headers.get('www-authenticate') || ''})
        throw error
      }
      if (notify) {
        if (![202, 204].includes(response.status)) invalid()
        return
      }
      const message = await body(response)
      if (message?.jsonrpc !== '2.0' || message.id !== id || message.error !== undefined ||
          message.method !== undefined || !object(message.result)) invalid()
      if (method === 'initialize') {
        const { protocolVersion, capabilities } = message.result
        if (!versions.includes(protocolVersion) || !object(capabilities?.tools)) invalid()
        headers['MCP-Protocol-Version'] = protocolVersion
        const sid = response.headers.get('mcp-session-id')
        if (sid !== null) {
          if (!/^[\x21-\x7e]{1,512}$/.test(sid)) invalid()
          headers['Mcp-Session-Id'] = sid
        }
      }
      if (method !== 'initialize') checkSecrets(message.result)
      return message.result
    } finally {
      if (!response.bodyUsed) await response.body?.cancel().catch(() => {})
    }
  }
  try {
    await rpc('initialize', { protocolVersion: versions[0], capabilities: {}, clientInfo: { name: 'hamrah', version: '1' } })
    await rpc('notifications/initialized')
    const result = await operation(rpc)
    // Reflected authorization/session headers must not become model context.
    checkSecrets(result)
    return result
  } catch (error) {
    if (signal.aborted) fail(504, 'مهلت پاسخ تمام شد. پیش از تکرار، نتیجه را در سرویس بررسی کن.')
    if (error.public) throw error
    invalid()
  } finally {
    if (headers['Mcp-Session-Id'] && !signal.aborted) {
      // Only a server-issued session may be terminated. No retry on failure.
      try {
        const response = await fetch(server.url, { method: 'DELETE', headers, redirect: 'error', credentials: 'omit',
          signal: AbortSignal.any([signal, AbortSignal.timeout(1500)]) })
        await response.body?.cancel()
      } catch {}
    }
  }
}

async function discover(rpc, server) {
  const tools = []
  let cursor
  for (let page = 0; page < 4; page++) {
    const result = await rpc('tools/list', cursor ? { cursor } : {})
    if (!Array.isArray(result.tools)) invalid()
    for (const item of result.tools) {
      if (!server.tools.includes(item?.name)) continue
      if (tools.some(tool => tool.tool === item.name)) invalid()
      const { name: tool, description = '', inputSchema } = item
      if (typeof description !== 'string' || !object(inputSchema) || inputSchema.type !== 'object' ||
          (inputSchema.required != null && (!Array.isArray(inputSchema.required) || inputSchema.required.some(k => typeof k !== 'string'))) ||
          JSON.stringify(inputSchema).length > 8192) invalid()
      tools.push({ server: server.id, tool, description: clean(description).slice(0, 500), inputSchema })
    }
    cursor = result.nextCursor
    if (!cursor || tools.length === server.tools.length) break
    if (typeof cursor !== 'string' || cursor.length > 2048) invalid()
  }
  if (!tools.length) fail(400, 'هیچ‌کدام از ابزارهای مجاز در این سرویس در دسترس نبودند.')
  return tools
}

function argumentsFor(value, schema) {
  if (!object(value)) badArgs()
  let json
  try { json = JSON.stringify(value) } catch { badArgs() }
  if (!json || Buffer.byteLength(json) > 16_384) badArgs()
  const args = JSON.parse(json)
  if (!object(args) || schema.required?.some(key => !Object.hasOwn(args, key)) ||
      (schema.additionalProperties === false && Object.keys(args).some(key => !Object.hasOwn(schema.properties ?? {}, key)))) badArgs()
  for (const [name, value] of Object.entries(args)) {
    const type = schema.properties?.[name]?.type
    if (!type) continue
    const actual = value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value
    const allowed = Array.isArray(type) ? type : [type]
    if (!allowed.includes(actual) && !(allowed.includes('integer') && Number.isSafeInteger(value))) badArgs()
  }
  return args
}

export function createMcp(store, { env = process.env, fetch = globalThis.fetch, publicFetch, oauthFetch, baseUrl = env.BASE_URL } = {}) {
  const servers = parseServers(env.MCP_SERVERS)
  const pending = new Map()
  const key = id => 'mcp/' + id
  const publicKey = 'public-mcp-v1'
  const reserved = new Set([...servers.values()].map(s => new URL(s.url).hostname))
  if (baseUrl && URL.canParse(baseUrl)) reserved.add(new URL(baseUrl).hostname)
  const oauth = createOAuth(store,{baseUrl,oauthFetch,reserved})
  const refreshing = new Map()
  const savedPublic = uid => store.read(uid, publicKey) || []
  const visible = s => !servers.has(s.id) && !reserved.has(new URL(s.url).hostname)
  function publicServer(raw) {
    const url = publicEndpoint(raw)
    const host = new URL(url).hostname
    const id = 'public-' + host.slice(0, 14).replaceAll('.', '-') + '-' + createHash('sha256').update(url).digest('hex').slice(0, 16)
    if (!visible({ id, url })) fail(403, 'برای این سرویس از اتصال از پیش تنظیم‌شده استفاده کن.')
    return { id, url }
  }
  const scan = (server, grant) => {
    if (grant && grant.url !== server.url) changed()
    return session(publicFetch || anonymousTransport(grant), server, grant?.access || '', publicTools)
  }
  const previewResult = (server, tools) => ({url:server.url, tools:tools.map(({tool,description})=>({tool,description}))})
  function publicConnection(uid, id) {
    return savedPublic(uid).find(s => s.id === id && visible(s))
  }
  // Rotate once per connection before starting an MCP session. A rejected
  // tools/call is never replayed, even if authorization expired mid-request.
  async function access(uid, server) {
    const active = publicConnection(uid,server.id)
    if (!active?.grant) return
    const {id,url,grant,version} = active
    if (url !== server.url || grant.url !== url) changed()
    if (grant.expires > Date.now()+15000) return grant
    if (!refreshing.has(version)) refreshing.set(version,oauth.renew(grant).then(next=>{
      const rows = savedPublic(uid)
      const row = rows.find(s=>s.id===id)
      if (row?.version !== version || row.grant?.access !== grant.access) changed()
      row.grant = next
      store.put(uid, publicKey, rows)
      return next
    }).finally(()=>refreshing.delete(version)))
    return refreshing.get(version)
  }
  function lookup(id) {
    if (!servers.has(id)) unavailable()
    return servers.get(id)
  }
  function connection(uid, server) {
    const saved = store.read(uid, key(server.id))
    return saved?.scope === server.scope ? saved : undefined
  }
  return {
    oauthMetadata: oauth.metadata,
    oauthCallback: oauth.callback,
    async oauthStart(uid,raw) {
      const server=publicServer(raw)
      try { await scan(server) } catch(e) {
        if (typeof e.challenge==='string') return oauth.start(uid,server,e.challenge)
        throw e
      }
      fail(409,'این سرویس بدون ورود ابزار داره. فهرست ابزارها رو تازه کن.')
    },
    async oauthFinish(uid,raw,pair) {
      const server=publicServer(raw)
      return previewResult(server, await oauth.finish(uid,server,pair,scan))
    },
    async preview(uid, raw) {
      const server = publicServer(raw)
      const version = publicConnection(uid,server.id)?.version
      try {
        const grant = oauth.staged(uid,server.id)?.grant || await access(uid,server)
        const tools = await scan(server,grant)
        if (publicConnection(uid,server.id)?.version !== version) changed()
        return previewResult(server,tools)
      } catch(e) {
        if (e.status===403) return {url:server.url,tools:[],oauth:true}
        throw e
      }
    },
    async addPublic(uid, raw, names) {
      if (!Array.isArray(names) || !names.length || names.length > 8 ||
          !names.every(simpleName) || new Set(names).size !== names.length) badArgs()
      const { id, url } = publicServer(raw)
      const chosen = new Set(names)
      const slot = JSON.stringify([uid, id]), version = randomUUID()
      function current() {
        const rows = savedPublic(uid)
        const previous = rows.find(s => s.id === id)
        if (previous && previous.url !== url) changed()
        if (!previous && rows.length >= 6) fail(409, 'برای افزودن سرویس تازه، یکی از شش اتصال عمومی رو قطع کن.')
        return { rows, previous }
      }
      const before = current().previous?.version
      pending.set(slot, version)
      try {
        const staged = oauth.staged(uid,id)
        const grant = staged?.grant || await access(uid,{id,url})
        const tools = (await scan({ id, url },grant)).filter(t => chosen.has(t.tool)).map(t => ({ ...t, server: id }))
        if (tools.length !== chosen.size) fail(409, 'فهرست ابزارها تغییر کرده. دوباره بررسی کن.')
        const { rows, previous } = current()
        if (pending.get(slot) !== version || previous?.version !== before) changed()
        if (oauth.staged(uid,id)?.state !== staged?.state) changed()
        store.put(uid, publicKey, [...rows.filter(s => s.id !== id), { id, url, tools, version, grant }])
        oauth.clear(uid,id)
        return { id, url, tools: tools.map(t => t.tool) }
      } finally {
        if (pending.get(slot) === version) pending.delete(slot)
      }
    },
    list(uid) {
      return Array.from(servers.values(), server => {
        const active = connection(uid, server)
        return active ? { id: server.id, connected: true, tools: active.tools.map(t => t.tool), version: active.version }
          : { id: server.id, connected: false, tools: [...server.tools] }
      }).concat(savedPublic(uid).filter(visible).map(s => ({
        id: s.id, connected: true, publicUrl: s.url, version: s.version, tools: s.tools.map(t => t.tool),
      })))
    },
    describe(uid) {
      return Array.from(servers.values()).flatMap(server => connection(uid, server)?.tools || [])
        .concat(savedPublic(uid).filter(visible).flatMap(s => s.tools))
    },
    async connect(uid, id, token = '') {
      const server = lookup(id)
      if (typeof token !== 'string' || token.length > 4096 || (token && !/^[a-zA-Z0-9._~+\/-]+=*$/.test(token))) {
        fail(400, 'کلید اتصال معتبر نیست.')
      }
      const version = randomUUID()
      const slot = JSON.stringify([uid, id])
      pending.set(slot, version)
      try {
        const tools = await session(fetch, server, token, rpc => discover(rpc, server))
        if (pending.get(slot) !== version) changed()
        store.put(uid, key(id), { scope: server.scope, version, token, tools })
      } finally {
        if (pending.get(slot) === version) pending.delete(slot)
      }
    },
    disconnect(uid, id) {
      if (!servers.has(id)) {
        const rows = savedPublic(uid)
        const slot = JSON.stringify([uid, id])
        if (!rows.some(s => s.id === id) && !pending.has(slot)) unavailable()
        pending.delete(slot)
        oauth.clear(uid,id)
        const rest = rows.filter(s => s.id !== id)
        store.put(uid, publicKey, rest.length ? rest : null)
        return
      }
      pending.delete(JSON.stringify([uid, id]))
      store.put(uid, key(id), null)
    },
    async call(uid, { server: id, tool, arguments: args }) {
      const configured = servers.get(id)
      const current = () => configured ? connection(uid, configured) : publicConnection(uid, id)
      const active = current()
      const spec = active?.tools.find(t => t.tool === tool)
      if (!spec || (configured && !configured.tools.includes(tool))) unavailable()
      const input = argumentsFor(args, spec.inputSchema)
      const grant = configured ? undefined : await access(uid,active)
      if (current()?.version !== active.version) changed()
      const transport = configured ? fetch : publicFetch || anonymousTransport(grant)
      const output = await session(transport, configured || active, configured ? active.token : grant?.access || '', async rpc => {
        if (current()?.version !== active.version) changed()
        const result = await rpc('tools/call', { name: tool, arguments: input })
        if (result.isError) fail(502, 'سرویس این کار را کامل نکرد. پیش از تکرار، نتیجه را بررسی کن.')
        const parts = result.content?.filter(c => c?.type === 'text' && typeof c.text === 'string').map(c => c.text)
        const text = clean(parts?.join('\n') || (object(result.structuredContent) ? JSON.stringify(result.structuredContent) : ''))
        if (!text) fail(502, 'سرویس پاسخ متنی نداد. پیش از تکرار، نتیجه را بررسی کن.')
        return { text: text.slice(0, 8000), truncated: text.length > 8000 }
      })
      if (current()?.version !== active.version) changed()
      return output
    },
  }
}
