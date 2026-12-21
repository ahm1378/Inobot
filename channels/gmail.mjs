import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, randomUUID } from 'node:crypto'
import { parseFragment } from 'parse5'

const gmail = 'https://gmail.googleapis.com/gmail/v1/users/me/'
const oauth = 'https://oauth2.googleapis.com/'
const readScope = 'https://www.googleapis.com/auth/gmail.readonly'
const draftScope = 'https://www.googleapis.com/auth/gmail.compose'
const scopes = {
  read: readScope, drafts: draftScope,
  calendar: 'https://www.googleapis.com/auth/calendar.events.readonly',
  drive: 'https://www.googleapis.com/auth/drive.metadata.readonly',
}
const endpoints = {
  read: gmail, drafts: gmail,
  calendar: 'https://www.googleapis.com/calendar/v3/calendars/primary/events',
  drive: 'https://www.googleapis.com/drive/v3/files',
}
const invalidLink = 'این لینک معتبر نیست. دوباره از بخش اتصال‌ها شروع کن.'
const reconnect = 'اتصال حساب گوگل را بررسی کن و دوباره وصل شو.'
const serviceError = 'ارتباط با گوگل برقرار نشد. کمی بعد دوباره امتحان کن.'
const hash = text => createHash('sha256').update(text).digest('base64url')
const fail = (message, status = message === serviceError ? 502 : 400) => { throw Object.assign(new Error(message), { public: true, status }) }
const reviewLife = 5 * 60 * 1000
const staleReview = 'این تأیید معتبر نیست یا قبلاً استفاده شده است. پیش از بازبینی دوباره، پوشهٔ «ارسال‌شده‌ها» را بررسی کن.'
const uncertain = 'نتیجهٔ ارسال مشخص نیست. پیش از هر ارسال تازه، پوشهٔ «ارسال‌شده‌ها» را در جیمیل بررسی کن.'

function requestedAccess(options) {
  if (!options || typeof options !== 'object' || Array.isArray(options) ||
      Object.entries(options).some(([key, value]) => !Object.hasOwn(scopes, key) || typeof value !== 'boolean'))
    fail('گزینه‌های اتصال گوگل معتبر نیستند.')
  if (!Object.keys(options).length) return ['read', 'drafts']
  const selected = Object.keys(scopes).filter(key => Object.hasOwn(options, key) && options[key])
  if (!selected.length) fail('حداقل یک دسترسی گوگل را انتخاب کن.')
  return selected
}

function label(value) {
  return typeof value === 'string' ? value.replace(/[\p{Cc}\u202a-\u202e\u2066-\u2069]/gu, ' ').trim().slice(0, 300) : ''
}

function checkLimit(limit) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 10) fail('تعداد نتیجه‌ها باید بین ۱ تا ۱۰ باشد.')
}

function callbackUrl(baseUrl) {
  if (!URL.canParse(baseUrl)) return null
  const origin = new URL(baseUrl)
  if (origin.username || origin.password) return null
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(origin.hostname)
  if (origin.protocol !== 'https:' && !(loopback && origin.protocol === 'http:')) return null
  return origin.origin + '/api/gmail/callback'
}

function header(payload, name) {
  return payload?.headers?.find(h => h.name.toLowerCase() === name)?.value?.slice(0, 512) ?? ''
}

function summary({ id, payload }) {
  return { id, from: header(payload, 'from'), subject: header(payload, 'subject'), date: header(payload, 'date') }
}

// Only inline text. Avoid evaluating HTML, fetching tracking pixels, or opening attachments.
function plainText(payload, depth = 0) {
  if (!payload || depth > 12 || payload.filename || /^attachment/i.test(header(payload, 'content-disposition'))) return ''
  if (payload.mimeType === 'text/plain' && payload.body?.data) {
    const data = Buffer.from(payload.body.data, 'base64url')
    const charset = header(payload, 'content-type').match(/charset="?([\w-]+)/i)?.[1]
    try { return new TextDecoder(charset).decode(data) } catch { return data.toString('utf8') }
  }
  if (payload.mimeType?.startsWith('multipart/')) {
    for (const part of payload.parts ?? []) {
      const result = plainText(part, depth + 1)
      if (result.trim()) return result
    }
  }
  return ''
}

function messageId(id) {
  if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(id)) fail('شناسهٔ ایمیل معتبر نیست.')
  return id
}

const alertsQuery = '{from:jobalerts-noreply@linkedin.com from:jobs-noreply@linkedin.com} newer_than:30d'
const alertsLimit = 8

function jobTitle(value) {
  const text = value.replace(/\s+/g, ' ').trim()
  if (!text || text.length > 150 || !text.isWellFormed() ||
      /[@<>\p{Bidi_Control}\p{Cc}\uFFFD]|(?:https?:|www\.|=\?|[a-z\d_-]{32,}|\d{8,})/iu.test(text) ||
      /^(?:view(?: job| details)?|see job|apply(?: now)?|easy apply|linkedin|مشاهده(?: شغل)?)$/i.test(text))
    return ''
  return text
}

// Only inspect inline text and static anchors. Never request an attachment, image or destination.
function htmlJobs(html, add) {
  function walk(node, depth, words) {
    if (depth > 100 || ['script', 'style', 'template', 'noscript', 'svg', 'iframe'].includes(node.tagName)) return
    if (node.nodeName === '#text') return words?.push(node.value)
    if (node.attrs?.some(({ name, value }) =>
      name === 'hidden' || (name === 'aria-hidden' && value === 'true') ||
      (name === 'style' && /(?:display\s*:\s*none|visibility\s*:\s*hidden|opacity\s*:\s*0\b)/i.test(value)))) return
    const href = node.tagName === 'a' && node.attrs.find(a => a.name === 'href')?.value
    if (href) words = []
    for (const child of node.childNodes ?? []) walk(child, depth + 1, words)
    if (href) add(href.trim(), jobTitle(words.join(' ')))
  }
  walk(parseFragment(html), 0)
}

function extractJobs(payload, results) {
  const senders = payload?.headers?.filter(h => h.name?.toLowerCase() === 'from') ?? []
  if (senders.length !== 1 || typeof senders[0].value !== 'string') return
  const from = senders[0].value.trim()
  const address = from.match(/^[^<>@\r\n]*<([^<>]+)>$/)?.[1] ?? from
  if (!/^(?:jobalerts-noreply|jobs-noreply)@linkedin\.com$/i.test(address)) return
  const subject = jobTitle(header(payload, 'subject'))
  const links = new Map()
  function add(href, title = '') {
    const id = /^https:\/\/(?:www\.)?linkedin\.com\/(?:comm\/)?jobs\/view\/([1-9]\d{0,19})\/?(?:[?#][^\s]*)?$/i.exec(href)?.[1]
    if (!id || (!links.has(id) && links.size >= alertsLimit)) return
    if (!links.get(id)) links.set(id, title)
  }
  let bytesLeft = 512 * 1024
  function visit(part, depth) {
    if (!part || depth > 12 || part.filename || part.body?.attachmentId ||
        /^attachment/i.test(header(part, 'content-disposition'))) return
    if (part.mimeType?.startsWith('multipart/') && Array.isArray(part.parts)) {
      for (const child of part.parts) visit(child, depth + 1)
      return
    }
    if (!['text/plain', 'text/html'].includes(part.mimeType)) return
    const data = part.body?.data
    if (typeof data !== 'string' || data.length > bytesLeft * 4 / 3 + 4) return
    const bytes = Buffer.from(data, 'base64url')
    bytesLeft -= bytes.length
    if (bytesLeft < 0) return
    const text = bytes.toString('utf8')
    if (part.mimeType === 'text/html') htmlJobs(text, add)
    else for (const [url] of text.matchAll(/https?:\/\/[^\s<>"']+/gi)) {
      if (url.length <= 4096) add(url.replace(/[.,;:)\]]+$/, ''))
    }
  }
  visit(payload, 0)
  for (const [id, label] of links) {
    const url = 'https://www.linkedin.com/jobs/view/' + id + '/'
    if (results.size >= alertsLimit) break
    if (!results.has(url)) results.set(url, {
      title: label || subject || 'فرصت شغلی در لینکدین', url, source: 'LinkedIn', deadline: '', match: 'از اعلان جیمیل',
    })
  }
}

function mailbox(value) {
  if (typeof value !== 'string' || value.length > 254) return false
  const [local, domain, extra] = value.split('@')
  if (!domain || extra !== undefined || local.length > 64 || !/^[a-zA-Z0-9_+%'-]+(?:\.[a-zA-Z0-9_+%'-]+)*$/.test(local))
    return false
  const parts = domain.split('.')
  return parts.length >= 2 && /^[a-zA-Z]{2,63}$/.test(parts.at(-1)) &&
    parts.every(part => /^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$/.test(part))
}

function exactFields(value, fields) {
  return value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === fields.length && fields.every(field => Object.hasOwn(value, field))
}

function mimeDraft({ to, subject, body }, from, pdf) {
  if (!mailbox(to))
    fail('یک نشانی ایمیل معتبر وارد کن.')
  if (typeof subject !== 'string' || subject.length > 300 || (from && !subject.trim()) || !subject.isWellFormed() ||
      /[\p{Cc}\p{Bidi_Control}\p{Zl}\p{Zp}]/u.test(subject))
    fail('موضوع ایمیل را در یک خط و حداکثر ۳۰۰ نویسه بنویس.')
  if (typeof body !== 'string' || body.length > 30000 || !body.trim() || !body.isWellFormed() ||
      /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\p{Bidi_Control}]/u.test(body))
    fail('متن ایمیل باید بین ۱ تا ۳۰ هزار کاراکتر باشد.')

  // Fold encoded subject words without splitting UTF-8 characters.
  const chunks = subject.match(/.{1,11}/gsu) ?? []
  const encoded = chunks.map(chunk => '=?UTF-8?B?' + Buffer.from(chunk).toString('base64') + '?=').join('\r\n ')
  const content = Buffer.from(body.replace(/\r\n?|\n/g, '\r\n')).toString('base64').match(/.{1,76}/g)
  const message = [
    ...(from ? ['From: ' + from] : []),
    'To: ' + to, 'Subject: ' + encoded, 'MIME-Version: 1.0',
  ]
  const boundary = pdf && 'hamrah-' + randomUUID()
  if (pdf) {
    if (!Buffer.isBuffer(pdf.bytes) || pdf.bytes.length > 8 * 1024 ** 2 ||
        pdf.bytes.subarray(0, 5).toString() !== '%PDF-' || pdf.bytes.length !== pdf.info.bytes)
      fail('یک فایل PDF معتبر تا ۸ مگابایت انتخاب کن.')
    message.push('Content-Type: multipart/mixed; boundary="' + boundary + '"', '', '--' + boundary)
  }
  message.push('Content-Type: text/plain; charset=UTF-8', 'Content-Transfer-Encoding: base64', '', ...content, '')
  if (pdf) {
    const name = encodeURIComponent(pdf.info.name).replace(/['()*]/g, c => '%' + c.charCodeAt(0).toString(16))
    const fallback = /^[a-z0-9._ -]{1,120}$/i.test(pdf.info.name) ? pdf.info.name : 'document.pdf'
    message.push('--' + boundary, 'Content-Type: application/pdf', 'Content-Transfer-Encoding: base64',
      'Content-Disposition: attachment; filename="' + fallback + '";', " filename*=UTF-8''" + name, '',
      pdf.bytes.toString('base64').match(/.{1,76}/g).join('\r\n'), '', '--' + boundary + '--', '')
  }
  const mime = message.join('\r\n')
  return Buffer.from(mime).toString('base64url')
}

// Portable unsent message for users who have not linked a provider.
export function unsentEmail(fields, pdf) {
  if (!exactFields(fields, ['to', 'subject', 'body']) || typeof fields.subject !== 'string' || !fields.subject.trim())
    fail('گیرنده، موضوع و متن ایمیل را وارد کن.')
  const body = Buffer.from(mimeDraft(fields, undefined, pdf), 'base64url')
  return Buffer.concat([Buffer.from('X-Unsent: 1\r\n'), body])
}

export function createGmail(db, { env, fetch, baseUrl, secret }) {
  const client_id = env.GOOGLE_CLIENT_ID
  const client_secret = env.GOOGLE_CLIENT_SECRET
  const redirect_uri = callbackUrl(baseUrl)
  const derive = label => createHmac('sha256', secret).update('gmail:v1:' + label).digest()
  const key = secret?.length >= 32 ? derive('credentials') : null
  const configured = Boolean(client_id && client_secret && redirect_uri && key)
  const verifier = state => derive('pkce:' + state).toString('base64url')

  db.exec('CREATE TABLE IF NOT EXISTS channel_gmail (user_id TEXT PRIMARY KEY NOT NULL, state TEXT, expires INTEGER, claimed INTEGER DEFAULT 0, credentials BLOB)')
  // Keep the user's choice bound to this single-use consent flow across restarts.
  if (!db.prepare('PRAGMA table_info(channel_gmail)').all().some(column => column.name === 'requested'))
    db.exec('ALTER TABLE channel_gmail ADD COLUMN requested TEXT')
  const get = db.prepare('SELECT credentials FROM channel_gmail WHERE user_id = ?')
  const remove = db.prepare('DELETE FROM channel_gmail WHERE user_id = ? RETURNING credentials')
  const reviews = new Map()
  const sending = new Set()

  function forgetReview(userId) {
    const pending = reviews.get(userId)
    if (pending) clearTimeout(pending.timer)
    reviews.delete(userId)
  }

  function encrypt(userId, account) {
    const iv = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', key, iv)
    cipher.setAAD(Buffer.from(String(userId)))
    const encrypted = Buffer.concat([cipher.update(JSON.stringify(account)), cipher.final()])
    return Buffer.concat([iv, cipher.getAuthTag(), encrypted])
  }

  function decrypt(userId, bytes) {
    try {
      const decipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12))
      decipher.setAAD(Buffer.from(String(userId)))
      decipher.setAuthTag(bytes.subarray(12, 28))
      return JSON.parse(Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]))
    } catch { fail(reconnect) }
  }

  async function request(url, options, onInvalidGrant) {
    let response, data
    try {
      response = await fetch(url, { ...options, redirect: 'error', signal: AbortSignal.timeout(15000) })
      // Bound the bytes before parsing, including chunked responses.
      const chunks = []
      let size = 0
      for await (const chunk of response.body) {
        size += chunk.length
        if (size > 4 * 1024 * 1024) fail(serviceError)
        chunks.push(chunk)
      }
      data = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    } catch { fail(serviceError) }
    if (!response.ok) {
      if (data?.error === 'invalid_grant') {
        onInvalidGrant?.()
        fail(reconnect)
      }
      if (response.status === 401 || response.status === 403) fail(reconnect)
      fail(serviceError)
    }
    if (!data || typeof data !== 'object' || Array.isArray(data)) fail(serviceError)
    return data
  }

  function grant(params, onInvalidGrant) {
    return request(oauth + 'token', {
      method: 'POST', body: new URLSearchParams({ client_id, client_secret, ...params }),
    }, onInvalidGrant)
  }

  function api(token, path, body, capability = 'read') {
    if (!token) fail(reconnect)
    const headers = { Authorization: 'Bearer ' + token }
    if (!body) return request(endpoints[capability] + path, { headers, method: 'GET' })
    if (capability !== 'drafts') fail(reconnect)
    headers['Content-Type'] = 'application/json'
    return request(gmail + path, { headers, method: 'POST', body: JSON.stringify(body) })
  }

  function auth(userId, options = {}) {
    if (!configured) fail('اتصال گوگل هنوز راه‌اندازی نشده است.')
    if (get.get(userId)?.credentials) fail('برای تغییر حساب یا مجوزها، ابتدا اتصال گوگل را قطع کن.')
    const selected = requestedAccess(options)
    const requested = selected.map(key => scopes[key])
    // Calendar and Drive can be connected without granting access to Gmail.
    if (selected.includes('calendar') || selected.includes('drive'))
      requested.push('openid', 'email')
    const state = randomBytes(32).toString('base64url')
    db.prepare('INSERT OR REPLACE INTO channel_gmail(user_id,state,expires,requested) VALUES (?,?,?,?)')
      .run(userId, hash(state), Date.now() + 600000, selected.join(' '))
    return 'https://accounts.google.com/o/oauth2/v2/auth?' + new URLSearchParams({
      client_id, redirect_uri, response_type: 'code', access_type: 'offline', prompt: 'consent',
      scope: requested.join(' '), state,
      code_challenge_method: 'S256', code_challenge: hash(verifier(state)),
    })
  }

  async function callback(userId, { code, state }) {
    if (!configured || typeof state !== 'string' || !/^[\w-]{43}$/.test(state)) fail(invalidLink)
    const digest = hash(state)
    const claimed = db.prepare('UPDATE channel_gmail SET claimed=1 WHERE user_id=? AND state=? AND expires>? AND claimed=0 RETURNING requested')
      .get(userId, digest, Date.now())
    if (!claimed || typeof code !== 'string' || !code || code.length > 4096) fail(invalidLink)
    const token = await grant({ grant_type: 'authorization_code', redirect_uri, code, code_verifier: verifier(state) })
    const requested = (claimed.requested ?? 'read drafts').split(' ')
    if (typeof token.scope !== 'string') fail(reconnect)
    const granted = new Set(token.scope.split(/\s+/))
    const allowed = Object.fromEntries(Object.entries(scopes).map(([name, scope]) =>
      [name, requested.includes(name) && granted.has(scope)]))
    if (!token.refresh_token || !token.access_token || !Object.values(allowed).some(Boolean)) fail(reconnect)
    let email
    if (allowed.read || allowed.drafts) {
      email = (await api(token.access_token, 'profile?fields=emailAddress')).emailAddress
    } else {
      const info = await request('https://openidconnect.googleapis.com/v1/userinfo', {
        method: 'GET', headers: { Authorization: 'Bearer ' + token.access_token },
      })
      if (info.email_verified !== true) fail(reconnect)
      email = info.email
    }
    if (typeof email !== 'string' || email.length > 320 || !/^[^\s@]+@[^\s@]+$/.test(email)) fail(reconnect)
    const bytes = encrypt(userId, { email, ...allowed, token: token.refresh_token })
    // A disconnect or a newer consent flow during the network calls cancels this callback.
    if (!db.prepare('UPDATE channel_gmail SET credentials=?, state=NULL, expires=NULL, requested=NULL WHERE user_id=? AND state=?')
      .run(bytes, userId, digest).changes) fail(invalidLink)
    return { email }
  }

  async function access(userId, capability, binding) {
    const bytes = get.get(userId)?.credentials
    if (!configured || !bytes || (binding && binding !== hash(bytes))) fail(reconnect)
    const account = decrypt(userId, bytes)
    if (!account[capability]) fail('اجازهٔ این کار را در حساب گوگل نداده‌ای.')
    const token = await grant({ grant_type: 'refresh_token', refresh_token: account.token }, () => {
      if (db.prepare('DELETE FROM channel_gmail WHERE user_id=? AND credentials=?').run(userId, bytes).changes)
        forgetReview(userId)
    })
    if (token.scope != null && (typeof token.scope !== 'string' || !token.scope.split(/\s+/).includes(scopes[capability]))) fail(reconnect)
    const check = () => {
      if (!Buffer.from(bytes).equals(get.get(userId)?.credentials ?? Buffer.alloc(0))) fail(reconnect)
    }
    return async (path, body) => {
      check()
      const data = await api(token.access_token, path, body, capability)
      check()
      return data
    }
  }

  async function search(userId, { query = '', limit = 5 } = {}) {
    if (typeof query !== 'string' || query.length > 512) fail('عبارت جست‌وجو را کوتاه‌تر بنویس.')
    const maxResults = Number.isInteger(limit) ? Math.min(10, Math.max(1, limit)) : 5
    const call = await access(userId, 'read')
    const params = new URLSearchParams({ q: query, maxResults, fields: 'messages/id' })
    const { messages = [] } = await call('messages?' + params)
    return Promise.all(messages.slice(0, maxResults).map(async ({ id }) => {
      const details = await call('messages/' + messageId(id) +
        '?format=metadata&metadataHeaders=From&metadataHeaders=Subject&metadataHeaders=Date&fields=id,snippet,payload/headers')
      return { ...summary(details), snippet: details.snippet?.slice(0, 500) ?? '' }
    }))
  }

  async function read(userId, { id }) {
    const path = 'messages/' + messageId(id) + '?format=full&fields=id,snippet,payload'
    const call = await access(userId, 'read')
    const message = await call(path)
    const text = plainText(message.payload)
    return {
      ...summary(message), to: header(message.payload, 'to'),
      body: (text || message.snippet || '').slice(0, 12000), truncated: !text || text.length > 12000,
    }
  }

  async function jobAlerts(userId) {
    const call = await access(userId, 'read')
    const params = new URLSearchParams({ q: alertsQuery, maxResults: alertsLimit, fields: 'messages/id' })
    const { messages = [] } = await call('messages?' + params)
    if (!Array.isArray(messages)) fail(serviceError)
    const results = new Map()
    for (const message of messages.slice(0, alertsLimit)) {
      const { payload } = await call('messages/' + messageId(message?.id) + '?format=full&fields=payload')
      extractJobs(payload, results)
      if (results.size >= alertsLimit) break
    }
    return { results: [...results.values()] }
  }

  async function draft(userId, args) {
    const raw = mimeDraft(args)
    const call = await access(userId, 'drafts')
    const { id } = await call('drafts', { message: { raw } })
    if (!id) fail(serviceError)
    return { id }
  }

  // Review only freezes the exact MIME in memory. It never writes a provider draft.
  function review(userId, args, pdf) {
    if (!exactFields(args, ['to', 'subject', 'body'])) fail('گیرنده، موضوع و متن ایمیل را وارد کن.')
    if (sending.has(userId)) fail('ارسال ایمیل قبلی هنوز تمام نشده است.', 409)
    const bytes = get.get(userId)?.credentials
    if (!configured || !bytes) fail(reconnect)
    const { email: from, drafts } = decrypt(userId, bytes)
    if (!drafts) fail('اجازهٔ نوشتن ایمیل را در حساب گوگل نداده‌ای.')
    if (!mailbox(from)) fail(reconnect)
    const { to, subject, body } = args
    const raw = mimeDraft({ to, subject, body }, from, pdf)
    const ticket = randomUUID()
    const expires = Date.now() + reviewLife
    forgetReview(userId)
    const timer = setTimeout(() => forgetReview(userId), reviewLife).unref()
    reviews.set(userId, { ticket, from, expires, raw, timer, binding: hash(bytes) })
    return { ticket, to, subject, body, from, expires, ...(pdf && { attachment: { id: pdf.info.id, name: pdf.info.name, bytes: pdf.bytes.length } }) }
  }

  async function send(userId, args) {
    const pending = reviews.get(userId)
    if (!pending || !exactFields(args, ['ticket']) || args.ticket !== pending.ticket) fail(staleReview, 409)
    // Claim synchronously before any network call, even if refresh or delivery fails.
    forgetReview(userId)
    if (pending.expires <= Date.now()) fail(staleReview, 409)
    sending.add(userId)
    try {
      const call = await access(userId, 'drafts', pending.binding)
      const profile = await call('profile?fields=emailAddress')
      if (profile.emailAddress !== pending.from) fail(reconnect)
      if (pending.expires <= Date.now()) fail(staleReview, 409)
      try {
        const result = await call('messages/send', { raw: pending.raw })
        return { id: messageId(result.id) }
      } catch {
        // A timeout or bad response may follow successful delivery. Never retry.
        fail(uncertain, 502)
      }
    } finally { sending.delete(userId) }
  }

  async function calendarEvents(userId, { days = 7, limit = 5 } = {}) {
    checkLimit(limit)
    if (!Number.isInteger(days) || days < 1 || days > 30) fail('بازهٔ تقویم باید بین ۱ تا ۳۰ روز باشد.')
    const call = await access(userId, 'calendar')
    const now = Date.now()
    const params = new URLSearchParams({
      timeMin: new Date(now).toISOString(), timeMax: new Date(now + days * 86400000).toISOString(),
      timeZone: 'Asia/Tehran', singleEvents: true, orderBy: 'startTime', showDeleted: false, maxResults: limit,
      fields: 'items(summary,start(date,dateTime),end(date,dateTime))',
    })
    const { items = [] } = await call('?' + params)
    if (!Array.isArray(items)) fail(serviceError)
    return items.slice(0, limit).map(event => {
      const allDay = !!event?.start?.date
      const key = allDay ? 'date' : 'dateTime'
      const start = event?.start?.[key], end = event?.end?.[key]
      if (![start, end].every(time => typeof time === 'string' && time.length <= 40 && Number.isFinite(Date.parse(time))))
        fail(serviceError)
      return { title: label(event.summary), start, end, allDay }
    })
  }

  async function driveSearch(userId, { query, limit = 5 } = {}) {
    checkLimit(limit)
    if (typeof query !== 'string' || !query.trim() || query.length > 200 || !query.isWellFormed() ||
        /[\p{Cc}\u202a-\u202e\u2066-\u2069]/u.test(query)) fail('ابتدای نام فایل را در حداکثر ۲۰۰ نویسه وارد کن.')
    const call = await access(userId, 'drive')
    // The Drive query language requires escaping both apostrophes and backslashes.
    const value = query.trim().replace(/['\\]/g, '\\$&')
    const params = new URLSearchParams({
      q: "trashed = false and name contains '" + value + "'", spaces: 'drive', orderBy: 'modifiedTime desc',
      pageSize: limit, fields: 'files(id,name,mimeType,modifiedTime)',
    })
    const { files = [] } = await call('?' + params)
    if (!Array.isArray(files)) fail(serviceError)
    return files.slice(0, limit).map(file => {
      const id = file?.id
      if (typeof id !== 'string' || !/^[\w-]{1,256}$/.test(id)) fail(serviceError)
      return { id, name: label(file.name), mimeType: label(file.mimeType), modifiedTime: label(file.modifiedTime),
        url: 'https://drive.google.com/open?id=' + id }
    })
  }

  async function disconnect(userId) {
    forgetReview(userId)
    const bytes = remove.get(userId)?.credentials
    if (!bytes) return
    try {
      const { token } = decrypt(userId, bytes)
      const res = await fetch(oauth + 'revoke', {
        method: 'POST', body: new URLSearchParams({ token }),
        redirect: 'error', signal: AbortSignal.timeout(10000),
      })
      if (!res.ok) fail(serviceError)
    } catch { fail('اتصال محلی قطع شد. مجوز دسترسی را در حساب گوگل هم لغو کن.') }
  }

  function status(userId) {
    const bytes = get.get(userId)?.credentials
    if (!bytes) return { configured, connected: false, email: null }
    try {
      const { email, read, drafts, calendar = false, drive = false } = decrypt(userId, bytes)
      return { configured, connected: true, email, read, drafts, calendar, drive }
    } catch { return { configured, connected: true, email: null, needsReconnect: true } }
  }

  return { auth, callback, status, disconnect, search, read, jobAlerts, draft, review, send, calendarEvents, driveSearch }
}
