import { createHash, randomBytes, randomUUID, scrypt, timingSafeEqual } from 'node:crypto'
import { chmodSync, lstatSync, readFileSync, unlinkSync } from 'node:fs'
import { createServer } from 'node:http'
import { DatabaseSync } from 'node:sqlite'
import { promisify } from 'node:util'
import { execute, ActionError } from './engine.mjs'

const derive = promisify(scrypt)
const digest = value => createHash('sha256').update(value).digest('hex')
const token = () => randomBytes(32).toString('base64url')
const lifetime = 7 * 86400
const accountLimit = 100
const spec = JSON.parse(readFileSync(new URL('./app.json', import.meta.url), 'utf8'))
const allowed = new Map()
const validKey = key => typeof key === 'string' && /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(key) &&
  !Object.hasOwn(Object.prototype,key) && key !== 'prototype'
if (!Array.isArray(spec.actions) || !spec.actions.length || spec.actions.length > 32) throw Error('Invalid actions')
for (const action of spec.actions) {
  if (!validKey(action.key) || allowed.has(action.key) || !Array.isArray(action.fields) || action.fields.length > 32)
    throw Error('Invalid action')
  const seen = new Set()
  for (const f of action.fields) {
    if (!validKey(f.key) || seen.has(f.key) || !['text','number','select','date','checkbox'].includes(f.type) ||
        f.ref != null && !validKey(f.ref) ||
        f.type === 'select' && !f.ref && (!Array.isArray(f.options) || !f.options.length || f.options.some(x=>typeof x!=='string')))
      throw Error('Invalid field')
    seen.add(f.key)
  }
  allowed.set(action.key, action)
}
const assets = new Map([
  ['', ['index.html', 'text/html; charset=utf-8']],
  ['client.js', ['client.js', 'text/javascript; charset=utf-8']],
  ['style.css', ['style.css', 'text/css; charset=utf-8']],
  ['font.woff2', ['font.woff2', 'font/woff2']],
])
const actions = new Set(['api/register', 'api/login', 'api/logout', 'api/save', 'api/delete-account'])

class RequestError extends Error {
  constructor(status, message) {
    super(message)
    this.status = status
  }
}

function fail(status, message) { throw new RequestError(status, message) }
const invalid = () => fail(400, 'اطلاعات واردشده معتبر نیست.')
const missing = () => fail(404, 'پیدا نشد.')
const busy = () => fail(429, 'تعداد درخواست‌ها زیاده. کمی بعد دوباره تلاش کن.')
const signIn = () => fail(401, 'لطفاً دوباره وارد شو.')

function fields(body, keys) {
  if (!body || typeof body !== 'object' || Array.isArray(body) ||
      Object.keys(body).some(key => !keys.includes(key))) invalid()
}

async function jsonBody(req) {
  const max = 16384
  const tooLarge = () => fail(413, 'حجم اطلاعات بیش از حد مجازه.')
  if (!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(req.headers['content-type'] || '') ||
      req.headers['content-encoding']) fail(415, 'نوع درخواست پشتیبانی نمی‌شه.')
  if (Number(req.headers['content-length']) > max) tooLarge()
  const chunks = []
  let bytes = 0
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    bytes += chunk.length
    if (bytes > max) tooLarge()
    chunks.push(chunk)
  }
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)))
  } catch { invalid() }
}

function validateInput(action, data) {
  fields(data, action.fields.map(f=>f.key))
  const refs = []
  for (const f of action.fields) {
    const {key, type, required} = f
    if (!Object.hasOwn(data,key)) {
      if (required) invalid()
      continue
    }
    const value = data[key]
    if (f.ref) {
      if (typeof value !== 'string' || !value.trim() || value.length > 256) invalid()
      refs.push({table:f.ref, value})
    } else if (type === 'number') {
      if (!Number.isFinite(value) || Math.abs(value)>Number.MAX_SAFE_INTEGER ||
          (f.min!=null && value<f.min) || (f.max!=null && value>f.max)) invalid()
    } else if (type === 'checkbox') {
      if (typeof value !== 'boolean') invalid()
    } else {
      if (typeof value!=='string' || !value.isWellFormed() || value.length>4096 ||
          /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\p{Bidi_Control}]/u.test(value) || required && !value.trim()) invalid()
      if (type==='select' && !f.options.includes(value)) invalid()
      if (type==='date' && (!/^\d{4}-\d\d-\d\d$/.test(value) || !Number.isFinite(Date.parse(value)) ||
          new Date(value).toISOString().slice(0,10)!==value)) invalid()
    }
  }
  return refs
}

function username(value) {
  if (typeof value !== 'string') invalid()
  const name = value.normalize('NFKC').trim().replace(/[يى]/g, 'ی').replace(/ك/g, 'ک')
  if (!/^[\p{L}\p{Nd}_-]{3,32}$/u.test(name))
    fail(400, 'نام کاربری باید ۳ تا ۳۲ نویسه باشه. از حروف، عدد، خط تیره یا زیرخط استفاده کن.')
  return name
}

function createStore(path) {
  const db = new DatabaseSync(path)
  db.exec(`
    PRAGMA foreign_keys=ON;
    PRAGMA secure_delete=ON;
    PRAGMA busy_timeout=3000;
    CREATE TABLE IF NOT EXISTS accounts(
      id TEXT PRIMARY KEY, name TEXT NOT NULL, folded TEXT UNIQUE NOT NULL, salt BLOB NOT NULL, hash BLOB NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS sessions(
      digest TEXT PRIMARY KEY, uid TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE, expires INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS account_sessions ON sessions(uid,expires);
    CREATE TABLE IF NOT EXISTS workspaces(
      uid TEXT PRIMARY KEY NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      version INTEGER NOT NULL CHECK (version >= 0), data TEXT NOT NULL
    ) STRICT;
  `)
  return db
}

export function createApp(env = process.env) {
  const base = env.BASE_PATH || '/'
  const origin = new URL(env.APP_ORIGIN || 'http://127.0.0.1:' + (env.PORT || 3000))
  const secure = origin.protocol === 'https:'
  if (!secure && !(origin.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(origin.hostname)))
    throw Error('APP_ORIGIN requires HTTPS')
  if (origin.username || origin.password || origin.pathname !== '/' || origin.search || origin.hash ||
      base.length > 200 || !/^\/(?:[A-Za-z0-9_-]+\/)*$/.test(base)) throw Error('Invalid app address')
  const cookie = 'ha_' + (base.split('/').filter(Boolean).at(-1) || 'local')
  const sessionKey = value => digest(origin.origin + base + '\0' + value)
  const db = createStore(env.DB_PATH || 'data.sqlite')
  const run = (sql, ...args) => db.prepare(sql).run(...args)
  const get = (sql, ...args) => db.prepare(sql).get(...args)

  // Bound memory use even behind a shared proxy. No forwarded client identity
  // is trusted. The global auth limit also bounds the per-name counters.
  const counts = new Map()
  let resetAt = 0, hashing = false
  function limit(key, maximum) {
    if (Date.now() >= resetAt) {
      counts.clear()
      resetAt = Date.now() + 60000
    }
    const count = (counts.get(key) || 0) + 1
    if (count > maximum) busy()
    counts.set(key, count)
  }

  async function passwordHash(password, salt, folded) {
    if (typeof password !== 'string' || !password.isWellFormed() || !password.trim() ||
        /\p{Cc}/u.test(password) || [...password].length < 10 || [...password].length > 128)
      fail(400, 'رمز عبور باید ۱۰ تا ۱۲۸ نویسه باشه.')
    limit('auth', 30)
    limit('name/' + folded, 8)
    if (hashing) busy()
    hashing = true
    try { return await derive(password, salt, 32, { N: 65536, r: 8, p: 2, maxmem: 96 * 1024 * 1024 }) }
    finally { hashing = false }
  }

  function currentKey(req) {
    const matches = (req.headers.cookie || '').split(/;\s*/).filter(part => part.startsWith(cookie + '='))
    const value = matches.length === 1 && matches[0].slice(cookie.length + 1)
    return value && /^[A-Za-z0-9_-]{43}$/.test(value) ? sessionKey(value) : null
  }
  const identify = key => get(`SELECT a.id,a.name FROM sessions s JOIN accounts a ON a.id=s.uid
    WHERE s.digest=? AND s.expires>?`, key, Date.now())

  function setCookie(res, value) {
    res.setHeader('Set-Cookie', cookie + '=' + value + '; Path=' + base +
      '; HttpOnly; SameSite=Strict; Max-Age=' + (value ? lifetime : 0) + (secure ? '; Secure' : ''))
  }

  async function authenticate(body, register, key, res) {
    fields(body, ['name', 'password'])
    const name = username(body.name), folded = name.toLowerCase()
    const account = !register && get('SELECT id,salt,hash FROM accounts WHERE folded=?', folded)
    const salt = account?.salt || randomBytes(24)
    // Unknown names still pay the same password derivation cost.
    const hash = await passwordHash(body.password, salt, folded)
    if (!register && (!account || !timingSafeEqual(hash, account.hash)))
      fail(401, 'نام کاربری یا رمز عبور درست نیست.')
    const uid = register ? randomUUID() : account.id
    const value = token()
    db.exec('BEGIN IMMEDIATE')
    try {
      if (register) {
        if (get('SELECT count(*) AS n FROM accounts').n >= accountLimit)
          fail(409, 'ظرفیت ثبت‌نام تکمیل شده.')
        const inserted = run('INSERT INTO accounts VALUES (?,?,?,?,?) ON CONFLICT(folded) DO NOTHING',
          uid, name, folded, salt, hash)
        if (!inserted.changes) fail(409, 'این نام کاربری قبلاً انتخاب شده.')
        run("INSERT INTO workspaces(uid,version,data) VALUES (?,0,'{}')", uid)
      }
      run('DELETE FROM sessions WHERE expires<=? OR digest=?', Date.now(), key)
      run('INSERT INTO sessions VALUES (?,?,?)', sessionKey(value), uid, Date.now() + lifetime * 1000)
      run(`DELETE FROM sessions WHERE uid=? AND digest NOT IN
        (SELECT digest FROM sessions WHERE uid=? ORDER BY expires DESC,rowid DESC LIMIT 8)`, uid, uid)
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
    setCookie(res, value)
  }

  let active=0
  async function apply(state,action,data) {
    if (active >= 2) busy()
    active++
    try { return await execute(state,action,data) }
    catch (error) {
      if (error instanceof ActionError) fail(400,error.message)
      throw error
    } finally { active-- }
  }
  function load(uid) {
    const row=get('SELECT version,data FROM workspaces WHERE uid=?',uid)
    if (!row) signIn()
    return {version:row.version,data:JSON.parse(row.data)}
  }
  async function state(key) {
    const user=identify(key)
    if (!user) return {spec,user:null,version:0,view:null}
    limit('reads/'+user.id,240)
    const {version,data}=load(user.id)
    const {view}=await apply(data,null,{})
    if (identify(key)?.id!==user.id) signIn()
    return {spec,user:{name:user.name,id:user.id},version,view}
  }
  async function save(uid,key,body) {
    fields(body,['version','action','data'])
    const action=allowed.get(body.action)
    if (!action || !Number.isSafeInteger(body.version) || body.version<0) invalid()
    const {data,version}=load(uid)
    const stale=()=>fail(409,'اطلاعات تغییر کرده. صفحه را تازه کن و دوباره تلاش کن.')
    if (body.version!==version) stale()
    const refs=validateInput(action,body.data)
    if (refs.length) {
      const {view}=await apply(data,null,{})
      for (const ref of refs) {
        const table=view.tables.find(t=>t.key===ref.table)
        if (!table?.rows.some(row=>row.id!=null && String(row.id)===ref.value)) invalid()
      }
    }
    const result=await apply(data,body.action,body.data)
    // Keep sessions and account state outside the business-logic sandbox.
    // The version predicate and update are one atomic SQLite statement.
    if (identify(key)?.id!==uid) signIn()
    if (!run('UPDATE workspaces SET version=version+1,data=? WHERE uid=? AND version=?',
      JSON.stringify(result.state),uid,version).changes) stale()
    return {ok:true,version:version+1}
  }

  async function handle(req, res) {
    if (!env.SOCKET_PATH && req.headers.host !== origin.host) fail(403, 'دامنه معتبر نیست.')
    const path = req.url.split('?', 1)[0]
    if (req.method === 'GET' && base !== '/' && path === base.slice(0, -1)) {
      res.statusCode = 308
      res.setHeader('Location', base)
      return res.end()
    }
    if (!path.startsWith(base)) missing()
    const route = path.slice(base.length)
    if (req.method === 'GET') {
      if (route === 'health') return { ok: true, build: env.BUILD_ID || 'local' }
      if (route === 'api/state') return state(currentKey(req))
      const asset = assets.get(route)
      if (!asset) missing()
      let data
      try { data = readFileSync(new URL(asset[0], import.meta.url)) } catch { missing() }
      res.setHeader('Content-Type', asset[1])
      return res.end(data)
    }
    if (req.method !== 'POST' || !actions.has(route)) missing()
    if (req.headers.origin !== origin.origin ||
        (req.headers['sec-fetch-site'] && req.headers['sec-fetch-site'] !== 'same-origin'))
      fail(403, 'از داخل همین برنامه دوباره تلاش کن.')
    const body = await jsonBody(req)
    const key = currentKey(req)
    if (route === 'api/register' || route === 'api/login') {
      await authenticate(body, route === 'api/register', key, res)
      return { ok: true }
    }
    const user = identify(key)
    if (!user) signIn()
    const uid = user.id
    if(body.workspace!==uid)fail(409,'حساب فعال تغییر کرده. صفحه را تازه کن.')
    delete body.workspace
    limit('writes/' + uid, 120)
    if (route === 'api/logout') {
      fields(body, [])
      run('DELETE FROM sessions WHERE digest=?', key)
      setCookie(res, '')
    } else if (route === 'api/delete-account') {
      fields(body, ['password'])
      const account = get('SELECT folded,salt,hash FROM accounts WHERE id=?', uid)
      const hash = await passwordHash(body.password, account.salt, account.folded)
      if (!timingSafeEqual(hash, account.hash)) fail(401, 'رمز عبور درست نیست.')
      if (identify(key)?.id !== uid) signIn()
      run('DELETE FROM accounts WHERE id=?', uid)
      setCookie(res, '')
    } else {
      return save(uid,key,body)
    }
    return { ok: true }
  }

  const server = createServer({ headersTimeout: 10000, requestTimeout: 15000 }, async (req, res) => {
    res.setHeader('Cache-Control', 'private, no-store')
    res.setHeader('Referrer-Policy', 'no-referrer')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('Content-Type', 'application/json; charset=utf-8')
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin')
    res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'self'")
    try {
      const body = await handle(req, res)
      if (!res.finished) res.end(JSON.stringify(body))
    } catch (error) {
      if (res.finished || res.destroyed) return
      const known = error instanceof RequestError
      res.statusCode = known ? error.status : 500
      if (!req.readableEnded) {
        res.setHeader('Connection', 'close')
        req.resume()
      }
      res.end(JSON.stringify({ error: known ? error.message : 'درخواست انجام نشد. دوباره تلاش کن.' }))
    }
  })
  server.maxConnections = 64
  server.once('close', () => db.close())
  return { server, db }
}

if (import.meta.main) {
  process.umask(0o077)
  const { server } = createApp()
  const socket = process.env.SOCKET_PATH
  if (socket) {
    const existing = lstatSync(socket, { throwIfNoEntry: false })
    if (existing) {
      if (!existing.isSocket()) throw Error('Invalid socket path')
      unlinkSync(socket)
    }
    server.listen(socket, () => chmodSync(socket, 0o600))
  } else server.listen(Number(process.env.PORT || 3000), process.env.HOST || '127.0.0.1')
  for (const event of ['SIGINT', 'SIGTERM']) process.once(event, () => server.close())
}
