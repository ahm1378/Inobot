import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { fail } from '../api/store.mjs'

const root = '/hooks/whatsapp/'
const maxBytes = 3 * 1024 * 1024
const digest = value => createHash('sha256').update(value).digest('hex')
const tag = (uid, locator) => JSON.stringify(['whatsapp', uid, locator])
const array = value => Array.isArray(value) ? value : []

function reports(payload, config) {
  const found = new Map()
  if (payload?.object !== 'whatsapp_business_account') return found
  for (const entry of array(payload.entry)) {
    for (const change of array(entry?.changes)) {
      const value = change?.value
      if (change?.field !== 'messages' || value?.messaging_product !== 'whatsapp' ||
          value.metadata?.phone_number_id !== config.phoneId) continue
      for (const message of array(value.messages)) {
        // Only the sender on this message counts. A contact, quoted message
        // or username-only event cannot establish the allowlisted number.
        if (message?.type !== 'text' || typeof message.from !== 'string' ||
            (message.from !== config.from.slice(1) && message.from !== config.from)) continue
        const { id, text } = message
        if (typeof id !== 'string' || !/^[A-Za-z0-9._+/=-]{1,256}$/.test(id) ||
            typeof text?.body !== 'string' || !/^\/bug[ \t\r\n]/.test(text.body)) continue
        const report = text.body.slice(4).trim().replace(/\r\n?/g, '\n')
        if (report.length > 2000 || !report.isWellFormed() || !/[^\s\p{Cf}]/u.test(report) ||
            /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u.test(report)) continue
        if (!found.has(id)) found.set(id, report)
      }
    }
  }
  return found
}

function validChallenge(query, config) {
  const once = name => {
    const values = query.getAll('hub.' + name)
    if (values.length === 1) return values[0]
  }
  const token = once('verify_token'), challenge = once('challenge')
  if (once('mode') !== 'subscribe' || !token || !challenge || !/^[A-Za-z0-9_-]{1,256}$/.test(challenge)) return
  if (timingSafeEqual(Buffer.from(digest(token), 'hex'), Buffer.from(config.verifyHash, 'hex'))) return challenge
}

export function createWhatsApp(store, receive) {
  const { db, run, get, seal, open } = store
  db.exec(`CREATE TABLE IF NOT EXISTS channel_whatsapp(
    uid TEXT PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
    locator TEXT UNIQUE NOT NULL, credentials BLOB NOT NULL
  ) STRICT`)
  const limits = new Map()

  function configure(uid, body) {
    const { phoneId, appSecret, from } = body || {}
    if (typeof phoneId !== 'string' || !/^[1-9]\d{0,23}$/.test(phoneId) ||
        typeof appSecret !== 'string' || !/^[!-~]{16,128}$/.test(appSecret) ||
        typeof from !== 'string' || !/^\+[1-9]\d{1,14}$/.test(from) ||
        Object.keys(body).some(k => !['phoneId', 'appSecret', 'from'].includes(k)))
      fail(400, 'شناسهٔ شمارهٔ کسب‌وکار، کلید برنامه و شمارهٔ مجاز فرستنده رو بررسی کن.')
    const path = randomBytes(16).toString('hex')
    const locator = digest(path), verifyToken = randomBytes(32).toString('base64url')
    const credentials = seal(tag(uid, locator), { path, phoneId, appSecret, from, verifyHash: digest(verifyToken) })
    run(`INSERT INTO channel_whatsapp(uid,locator,credentials) VALUES (?,?,?)
      ON CONFLICT(uid) DO UPDATE SET locator=excluded.locator,credentials=excluded.credentials`, uid, locator, credentials)
    return { urlPath: root + path, verifyToken }
  }

  function status(uid) {
    const row = get('SELECT locator,credentials FROM channel_whatsapp WHERE uid=?', uid)
    if (!row) return { connected: false }
    const { path, phoneId, from } = open(tag(uid, row.locator), row.credentials)
    return { connected: true, urlPath: root + path, phoneId, from }
  }

  function disconnect(uid) {
    run('DELETE FROM channel_whatsapp WHERE uid=?', uid)
    limits.delete(uid)
  }

  async function handle(req, res, pathname, query = new URLSearchParams()) {
    function finish(code, body = '') {
      if (!req.readableEnded && req.method === 'POST') {
        res.setHeader('Connection', 'close')
        req.resume()
      }
      res.setHeader('Cache-Control', 'no-store')
      res.setHeader('Content-Type', 'text/plain; charset=utf-8')
      res.setHeader('X-Content-Type-Options', 'nosniff')
      res.statusCode = code
      res.end(body)
    }

    const match = /^\/hooks\/whatsapp\/([a-f0-9]{32})$/.exec(pathname)
    if (!match) return finish(404)
    const locator = digest(match[1])
    const row = get('SELECT uid,credentials FROM channel_whatsapp WHERE locator=?', locator)
    if (!row) return finish(404)
    const { uid } = row
    // Unknown paths never allocate counters. Bound both request frequency
    // and concurrent buffering of signed delivery batches per account.
    let quota = limits.get(uid)
    if (!quota) {
      quota = { inflight: 0, reset: 0 }
      limits.set(uid, quota)
    }
    if (Date.now() >= quota.reset) {
      quota.reset = Date.now() + 60000
      quota.requests = 0
    }
    if (++quota.requests > 120 || quota.inflight >= 2) return finish(429)
    const config = open(tag(uid, locator), row.credentials)
    if (req.method === 'GET') {
      const challenge = validChallenge(query, config)
      return challenge ? finish(200, challenge) : finish(403)
    }
    if (req.method !== 'POST') return finish(405)
    const header = req.headers['x-hub-signature-256']
    if (typeof header !== 'string' || !/^sha256=[a-fA-F0-9]{64}$/.test(header)) return finish(403)
    if (!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(req.headers['content-type'] || '') ||
        req.headers['content-encoding']) return finish(415)
    if (Number(req.headers['content-length']) > maxBytes) return finish(413)
    quota.inflight++
    try {
      const hmac = createHmac('sha256', config.appSecret)
      const chunks = []
      let size = 0
      for await (const chunk of req.iterator({ destroyOnReturn: false })) {
        size += chunk.length
        if (size > maxBytes) return finish(413)
        hmac.update(chunk)
        chunks.push(chunk)
      }
      if (!timingSafeEqual(hmac.digest(), Buffer.from(header.slice(7), 'hex'))) return finish(403)
      // The callback may have been rotated while the body was streaming.
      if (!get('SELECT 1 FROM channel_whatsapp WHERE uid=? AND locator=?', uid, locator)) return finish(404)
      let payload
      try { payload = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))) }
      catch { return finish(400) }
      const batch = reports(payload, config)
      if (batch.size > 1000) return finish(413)
      // The queue owns persistent deduplication across retries and restarts.
      for (const [id, text] of batch) {
        try { receive(uid, 'whatsapp', id, text) }
        catch (error) {
          // A permanently invalid report (e.g. credentials) must not block
          // unrelated messages in the same delivery. Retry transient errors.
          if (error.public && error.status === 400) continue
          if (error.public && error.status === 429) return finish(429)
          throw error
        }
      }
      return finish(200, 'OK')
    } catch {
      // No request bodies, secrets, or queue diagnostics in a webhook reply.
      if (!res.headersSent && !res.destroyed) return finish(503)
    } finally { quota.inflight-- }
  }

  return { configure, status, disconnect, handle }
}
