import https from 'node:https'
import { isIP } from 'node:net'
import { Readable } from 'node:stream'
import { browserURL, resolvePublic } from './public-page.mjs'
import { fail } from './store.mjs'

const badEndpoint = () => fail(400, 'نشانی عمومی HTTPS سرویس رو بدون رمز، کلید یا پارامتر وارد کن.')
const invalid = () => fail(502, 'فهرست ابزارهای سرویس معتبر نیست.')
const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const safeName = name => typeof name === 'string' && /^[a-zA-Z0-9._-]{1,128}$/.test(name) &&
  !['__proto__', 'constructor', 'prototype'].includes(name)
const allowedTypes = new Set(['array','boolean','integer','null','number','object','string'])

// User-selected endpoints do not embed credentials. OAuth grants travel only
// in Authorization headers bound to the exact approved resource.
export function publicEndpoint(raw) {
  if (typeof raw !== 'string' || raw.length > 1024 ||
      !/^https:\/\/[a-z\d.-]+(?:\/[a-z\d._~@-]{0,80})*$/i.test(raw) ||
      /\/(?:auth|session|bearer|token|key|api[_-]?key|password|secret|[\w-]{40,})(?:\/|$)/i.test(raw)) badEndpoint()
  const url = new URL(browserURL(raw))
  if (url.hostname === 'inobot.example' || url.pathname.startsWith('//')) badEndpoint()
  return url.href
}

// One validated address per initialize/list or initialize/call session. Every
// new session re-resolves. Node never follows redirects or reuses a socket.
export function oauthEndpoint(raw) {
  if (typeof raw !== 'string' || raw.length > 1024 ||
      !/^https:\/\/[a-z\d.-]+(?:\/[a-z\d._~@-]{0,180})*$/i.test(raw)) badEndpoint()
  const url = new URL(browserURL(raw))
  if (url.hostname === 'inobot.example' || url.pathname.startsWith('//')) badEndpoint()
  return url.href
}

export function anonymousTransport(grant) {
  return pinnedTransport(false, grant)
}

export function oauthTransport() {
  return pinnedTransport(true)
}

function pinnedTransport(oauth, grant) {
  let pin
  return async (raw, { method, headers, body, signal }) => {
    const url = new URL(oauth ? oauthEndpoint(raw) : publicEndpoint(raw))
    const allowed = oauth ? ['Accept','Content-Type'] : ['Accept','Content-Type','MCP-Protocol-Version','Mcp-Session-Id']
    if (grant && raw === grant.url && headers.Authorization === 'Bearer ' + grant.access) allowed.push('Authorization')
    if (!(oauth ? ['GET','POST'] : ['POST','DELETE']).includes(method) || Object.keys(headers).some(h=>!allowed.includes(h))) badEndpoint()
    signal.throwIfAborted()
    pin ??= { target: raw, address: await resolvePublic(url.hostname, signal) }
    if (pin.target !== raw) badEndpoint()
    signal.throwIfAborted()
    const family = isIP(pin.address)
    const incoming = await new Promise((resolve, reject) => {
      const req = https.request({
        hostname: url.hostname, servername: url.hostname, port: 443, path: url.pathname,
        method, headers: { ...headers, 'Accept-Encoding': 'identity' },
        agent: false, rejectUnauthorized: true, signal, maxHeaderSize: 16384, family, autoSelectFamily: false,
        lookup(host, opts, done) {
          if (host !== url.hostname || opts.all) return done(new Error('Unexpected DNS lookup'))
          done(null, pin.address, family)
        },
      }, resolve)
      req.once('error', reject)
      req.once('upgrade', (_res, socket) => { socket.destroy(); reject(new Error('Unexpected protocol switch')) })
      req.end(body)
    })
    const status = incoming.statusCode
    if ((status !== 200 && !(oauth && status === 201)) || method === 'DELETE') {
      incoming.destroy()
      return new Response(null, { status, headers:incoming.headers })
    }
    const stream = Readable.toWeb(incoming, { strategy: { highWaterMark: 1 } })
    return new Response(stream, { status, headers: incoming.headers })
  }
}

// Never store references, examples, defaults or arbitrary server schema prose
// for use in model prompts. Only expose a bounded shape of named arguments.
function compactSchema(schema) {
  if (!plain(schema) || schema.type !== 'object' || !plain(schema.properties ?? {}) ||
      !Array.isArray(schema.required ?? []) || Object.keys(schema.properties ?? {}).length > 40 ||
      schema.$ref || schema.oneOf || schema.anyOf || schema.allOf) return
  const required = schema.required ?? []
  const properties = Object.create(null)
  for (const [name, field] of Object.entries(schema.properties ?? {})) {
    if (!safeName(name) || !plain(field)) return
    const type = field.type
    if (type !== undefined) {
      const types = Array.isArray(type) ? type : [type]
      if (!types.length || types.length > allowedTypes.size || !types.every(t => allowedTypes.has(t))) return
    }
    properties[name] = type === undefined ? {} : { type }
    if (Array.isArray(field.enum) && field.enum.length > 0 && field.enum.length <= 12 &&
        field.enum.every(v => typeof v === 'string' && /^[\w .-]{1,64}$/.test(v))) properties[name].enum = field.enum
  }
  if (required.length > 40 || !required.every(k => safeName(k) && Object.hasOwn(properties, k))) return
  const shape = { type: 'object', properties, required, additionalProperties: false }
  if (JSON.stringify(shape).length <= 4096) return shape
}

export async function publicTools(rpc) {
  const tools = [], names = new Set()
  let cursor
  for (let page = 0; page < 4; page++) {
    const result = await rpc('tools/list', cursor ? { cursor } : {})
    if (!Array.isArray(result.tools)) invalid()
    for (const item of result.tools) {
      if (!safeName(item?.name)) continue
      if (names.has(item.name)) invalid()
      names.add(item.name)
      const inputSchema = compactSchema(item.inputSchema)
      if (!inputSchema || typeof (item.description ?? '') !== 'string') continue
      const description = (item.description ?? '').replace(/[\p{Cc}\p{Cf}]+/gu,' ').trim().slice(0,240).toWellFormed()
      tools.push({ tool: item.name, description, inputSchema })
      if (tools.length === 128) return tools
    }
    cursor = result.nextCursor
    if (!cursor) break
    if (typeof cursor !== 'string' || cursor.length > 2048) invalid()
  }
  if (!tools.length) fail(400, 'این سرویس ابزار سازگار و قابل انتخابی برنگردوند.')
  return tools
}
