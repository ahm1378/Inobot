import { createHash, randomBytes, randomUUID, scrypt, timingSafeEqual } from 'node:crypto'
import { chmodSync, lstatSync, readFileSync, unlinkSync } from 'node:fs'
import { createServer } from 'node:http'
import { DatabaseSync } from 'node:sqlite'
import { promisify } from 'node:util'
import { validate, summarize } from './domain.mjs'

const derive = promisify(scrypt)
const digest = value => createHash('sha256').update(value).digest('hex')
const token = () => randomBytes(32).toString('base64url')
const lifetime = 7 * 86400
const accountLimit = 100
const itemLimit = 250
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/
const spec = JSON.parse(readFileSync(new URL('./app.json', import.meta.url), 'utf8'))
const keys = spec.fields.map(field => field.key)
const assets = new Map([
  ['', ['index.html', 'text/html; charset=utf-8']],
  ['client.js', ['client.js', 'text/javascript; charset=utf-8']],
  ['style.css', ['style.css', 'text/css; charset=utf-8']],
  ['font.woff2', ['font.woff2', 'font/woff2']],
])
const actions = new Set(['api/register', 'api/login', 'api/logout', 'api/save', 'api/delete', 'api/delete-account'])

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

function record(data) {
  fields(data, keys)
  for (const { key, type, required } of spec.fields) {
    if (!Object.hasOwn(data, key)) invalid()
    const value = data[key]
    if (type === 'number') {
      if (!Number.isFinite(value) && (required || value !== null)) invalid()
    } else if (type === 'checkbox') {
      if (typeof value !== 'boolean') invalid()
    } else if (typeof value !== 'string' || !value.isWellFormed() || [...value].length > 180) invalid()
  }
  try { return JSON.stringify(validate(data)) }
  catch { fail(400, 'مقدار فیلدها رو بررسی کن.') }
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
    CREATE TABLE IF NOT EXISTS records(
      id TEXT PRIMARY KEY, uid TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      data TEXT NOT NULL, created INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS account_records ON records(uid,created);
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

  function state(user) {
    if (!user) return { spec, user: null, items: [], metrics: [] }
    const items = db.prepare(`SELECT id,data,created FROM records WHERE uid=? ORDER BY created DESC,rowid DESC`)
      .all(user.id).map(row => ({ ...row, data: JSON.parse(row.data) }))
    return { spec, user: { name: user.name }, items, metrics: summarize(items) }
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
      if (route === 'api/state') return state(identify(currentKey(req)))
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
      fields(body, route === 'api/save' ? ['id', 'data'] : ['id'])
      if (route === 'api/delete' || Object.hasOwn(body, 'id')) {
        if (typeof body.id !== 'string' || !uuid.test(body.id)) invalid()
      }
      if (route === 'api/delete') {
        if (!run('DELETE FROM records WHERE uid=? AND id=?', uid, body.id).changes) missing()
      } else {
        const data = record(body.data)
        const id = body.id || randomUUID()
        if (body.id) {
          if (!run('UPDATE records SET data=? WHERE uid=? AND id=?', data, uid, id).changes) missing()
        } else if (!run(`INSERT INTO records(id,uid,data,created)
          SELECT ?,?,?,? WHERE (SELECT count(*) FROM records WHERE uid=?)<?`,
        id, uid, data, Date.now(), uid, itemLimit).changes) fail(409, 'ظرفیت ثبت اطلاعات تکمیل شده.')
        return { ok: true, id }
      }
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
