import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { createHash } from 'node:crypto'
import { createChannels } from './index.mjs'

const read = 'https://www.googleapis.com/auth/gmail.readonly'
const compose = 'https://www.googleapis.com/auth/gmail.compose'
const env = {
  GOOGLE_CLIENT_ID: 'web-client',
  GOOGLE_CLIENT_SECRET: 'test-secret',
  TELEGRAM_BOT_TOKEN: '111:sample_token',
}
const settings = { env, baseUrl: 'https://example.test', secret: '0123'.repeat(8) }
const email = 'reader@example.test'
const stateOf = url => new URL(url).searchParams.get('state')
const response = data => Response.json(data)
const part = text => ({ mimeType: 'text/plain', body: { data: Buffer.from(text).toString('base64url') } })

function fixture(t, options = {}) {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const requests = []
  const mock = async (url, init) => {
    requests.push({ url: new URL(url), ...init })
    if (url.endsWith('/token')) {
      if (init.body.has('code'))
        return response({ scope: options.scope ?? read + ' ' + compose, refresh_token: 'my-refresh-token', access_token: 'first' })
      if (options.revoked) return Response.json({ error: 'invalid_grant' }, { status: 400 })
      return response({ access_token: 'refreshed' })
    }
    if (url.includes('/profile?')) return response({ emailAddress: email })
    if (url.includes('/messages?')) return response({ messages: [{ id: 'm1' }] })
    if (url.includes('/messages/m1?')) {
      return response({
        id: 'm1', snippet: 'خلاصه',
        payload: {
          headers: [{ name: 'Subject', value: 'سلام' }, { name: 'FROM', value: 'friend@example.test' }],
          mimeType: 'multipart/mixed',
          parts: [
            { ...part('attached text'), filename: 'private.txt' },
            { mimeType: 'multipart/alternative', parts: [part('متن پیام')] },
          ],
        },
      })
    }
    if (url.endsWith('/drafts')) return response({ id: 'draft-id' })
    if (url.endsWith('/revoke')) return response({})
    throw new Error('Unexpected mocked call')
  }
  const channels = createChannels(db, { ...settings, fetch: mock })
  const connect = (user = 'alice') => channels.gmailCallback(user, { state: stateOf(channels.gmailAuth(user)), code: 'code' })
  return { db, requests, channels, connect }
}

test('disabled channels make no external calls and reject insecure callback origins', async t => {
  const { db } = fixture(t)
  let calls = 0
  const off = createChannels(db, { env: {}, fetch: () => { calls++ } })
  assert.equal(off.status('a').telegram.configured, false)
  assert.equal(off.status('a').gmail.configured, false)
  assert.throws(() => off.gmailAuth('a'))
  assert.throws(() => off.telegramLink('a'))
  off.startTelegram(() => {})()
  await assert.rejects(off.disconnect('a', 'unknown'))
  assert.equal(calls, 0)
  assert.throws(() => createChannels(db, { ...settings, baseUrl: 'http://example.test' }).gmailAuth('a'))
  assert.throws(() => createChannels(db, { ...settings, secret: 'short' }).gmailAuth('a'))
  assert.ok(createChannels(db, { ...settings, baseUrl: 'http://127.0.0.1:8080' }).gmailAuth('a'))
})

test('OAuth state is single-use, time limited, user-bound and paired with PKCE', async t => {
  const { db, requests, channels: c } = fixture(t)
  const old = stateOf(c.gmailAuth('alice'))
  const url = new URL(c.gmailAuth('alice'))
  const state = stateOf(url)
  assert.equal(url.origin, 'https://accounts.google.com')
  assert.equal(url.searchParams.get('redirect_uri'), 'https://example.test/api/gmail/callback')
  assert.equal(url.searchParams.get('access_type'), 'offline')
  assert.equal(url.searchParams.get('scope'), read + ' ' + compose)
  assert.equal(url.searchParams.has('client_secret'), false)
  await assert.rejects(c.gmailCallback('alice', { state: old, code: 'oops' }))
  await assert.rejects(c.gmailCallback('bob', { state, code: 'oops' }))
  assert.equal(requests.length, 0)
  const result = c.gmailCallback('alice', { state, code: 'authorize' })
  await assert.rejects(c.gmailCallback('alice', { state, code: 'replay' }))
  assert.deepEqual(await result, { email })
  assert.equal(requests.length, 2)
  const verifier = requests[0].body.get('code_verifier')
  assert.equal(createHash('sha256').update(verifier).digest('base64url'), url.searchParams.get('code_challenge'))
  const expired = stateOf(c.gmailAuth('bob'))
  db.exec("UPDATE channel_gmail SET expires=0 WHERE user_id='bob'")
  await assert.rejects(c.gmailCallback('bob', { state: expired, code: 'late' }))
  assert.equal(requests.length, 2)
})

test('encrypted account cannot be moved to another user, disconnect revokes locally and remotely', async t => {
  const { db, requests, channels: c, connect } = fixture(t)
  await connect()
  assert.equal(c.status('alice').gmail.email, email)
  assert.equal(c.status('bob').gmail.connected, false)
  assert.throws(() => c.gmailAuth('alice'))
  const { credentials } = db.prepare('SELECT credentials FROM channel_gmail').get()
  assert.equal(Buffer.from(credentials).includes('my-refresh-token'), false)
  assert.equal(Buffer.from(credentials).includes(email), false)
  db.prepare('INSERT INTO channel_gmail(user_id,credentials) VALUES (?,?)').run('bob', credentials)
  await assert.rejects(c.gmailSearch('bob', { query: '' }))
  assert.equal(requests.length, 2)
  await c.disconnect('alice', 'gmail')
  assert.equal(requests.at(-1).url.href, 'https://oauth2.googleapis.com/revoke')
  assert.equal(requests.at(-1).body.get('token'), 'my-refresh-token')
  assert.equal(c.status('alice').gmail.connected, false)
  await assert.rejects(c.gmailRead('alice', { id: 'm1' }))
})

test('disconnect while authorizing prevents a late callback from relinking the account', async t => {
  const { channels: c, connect } = fixture(t)
  const pending = connect()
  await c.disconnect('alice', 'gmail')
  await assert.rejects(pending)
  assert.equal(c.status('alice').gmail.connected, false)
})

test('search, read and draft use scoped tokens and produce UTF-8 mail without any send operation', async t => {
  const { requests, channels: c, connect } = fixture(t)
  await connect()
  const query = 'from:friend@example.test & سلام'
  const [hit] = await c.gmailSearch('alice', { query, limit: 500 })
  assert.equal(requests[2].body.get('refresh_token'), 'my-refresh-token')
  assert.equal(requests[3].headers.Authorization, 'Bearer refreshed')
  assert.equal(requests[3].url.searchParams.get('q'), query)
  assert.equal(requests[3].url.searchParams.get('maxResults'), '10')
  assert.equal(hit.subject, 'سلام')
  assert.equal(hit.from, 'friend@example.test')
  assert.equal(hit.snippet, 'خلاصه')
  const mail = await c.gmailRead('alice', { id: hit.id })
  assert.equal(mail.body, 'متن پیام')
  assert.equal(mail.truncated, false)
  const draft = { subject: 'پروندهٔ قرارداد جدید 👋🏻', to: 'friend+work@example.test', body: 'سلام\nروزت بخیر' }
  assert.deepEqual(await c.gmailDraft('alice', draft), { id: 'draft-id' })
  const last = requests.at(-1)
  assert.equal(last.url.pathname, '/gmail/v1/users/me/drafts')
  assert.equal(last.method, 'POST')
  const mime = Buffer.from(JSON.parse(last.body).message.raw, 'base64url').toString()
  const [head, body] = mime.split('\r\n\r\n')
  assert.ok(head.includes('To: ' + draft.to))
  const subject = [...head.matchAll(/=\?UTF-8\?B\?(.+?)\?=/g)].map(m => Buffer.from(m[1], 'base64').toString()).join('')
  assert.equal(subject, draft.subject)
  assert.equal(Buffer.from(body, 'base64').toString(), 'سلام\r\nروزت بخیر')
  const before = requests.length
  await assert.rejects(c.gmailDraft('alice', { ...draft, to: 'attacker@example.test\r\nBcc: other@example.test' }))
  await assert.rejects(c.gmailDraft('alice', { ...draft, subject: 'foo\nBcc: attacker@example.test' }))
  await assert.rejects(c.gmailRead('alice', { id: '../send' }))
  assert.equal(requests.length, before)
})

test('partial OAuth grants disable ungranted operations, invalid_grant unlinks the account', async t => {
  const { channels: c, connect, requests } = fixture(t, { scope: read, revoked: true })
  await connect()
  assert.equal(c.status('alice').gmail.drafts, false)
  await assert.rejects(c.gmailDraft('alice', { to: email, subject: 'test', body: 'hi' }))
  assert.equal(requests.length, 2)
  await assert.rejects(c.gmailSearch('alice'))
  assert.equal(c.status('alice').gmail.connected, false)
})

function incoming(update_id, id, text, fields = {}) {
  return { update_id, message: {
    chat: { type: 'private', id }, from: { is_bot: false, id },
    text, date: Math.floor(Date.now() / 1000), ...fields,
  } }
}

function bot(db, updates) {
  const sends = []
  const polls = []
  const done = Promise.withResolvers()
  const fetch = async (url, options) => {
    const body = JSON.parse(options.body)
    if (url.endsWith('/getMe')) return response({ ok: true, result: { id: 111, username: 'test_bot' } })
    if (url.endsWith('/sendMessage')) {
      sends.push(body)
      return response({ ok: true, result: {} })
    }
    polls.push(body)
    if (polls.length === 1) return response({ ok: true, result: updates })
    done.resolve()
    return new Promise((resolve, reject) => {
      options.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
    })
  }
  const c = createChannels(db, { ...settings, fetch })
  async function run(onText) {
    const stop = c.startTelegram(onText)
    try { await done.promise } finally { stop() }
  }
  return { sends, polls, c, run }
}

test('Telegram links once, ignores unsafe inputs, deduplicates messages and resumes its offset', { timeout: 2000 }, async t => {
  const { db } = fixture(t)
  const updates = []
  const { c, run, sends, polls } = bot(db, updates)
  const previous = c.telegramLink('alice')
  const link = c.telegramLink('alice')
  const expired = c.telegramLink('bob')
  db.exec("UPDATE channel_telegram SET expires=0 WHERE user_id='bob'")
  updates.push(
    incoming(1, 21, expired.command),
    incoming(2, 22, previous.command),
    incoming(3, 10, link.command, { chat: { type: 'group', id: 10 } }),
    incoming(4, 10, link.command, { from: { id: 11 } }),
    incoming(5, 10, link.command),
    incoming(6, 10, 'from-bot', { from: { id: 10, is_bot: true } }),
    incoming(7, 10, 'forwarded', { forward_origin: {} }),
    incoming(8, 10, 'old', { date: 1 }),
    incoming(9, 10, 'سلام'),
    incoming(9, 10, 'duplicate'),
  )
  const seen = []
  const reply = 'a'.repeat(3999) + '😀 پایان'
  await run(async (...args) => { seen.push(args); return reply })
  assert.deepEqual(seen, [['alice', 'سلام']])
  assert.equal(c.status('alice').telegram.connected, true)
  assert.equal(c.status('alice').telegram.username, 'test_bot')
  assert.equal(c.status('bob').telegram.connected, false)
  assert.throws(() => c.telegramLink('alice'))
  assert.deepEqual(polls.map(p => p.offset), [0, 10])
  const parts = sends.filter(s => s.chat_id === 10).slice(1)
  assert.equal(parts.length, 2)
  assert.equal(parts.map(s => s.text).join(''), reply)
  assert.ok(parts.every(s => s.protect_content && s.link_preview_options.is_disabled && !s.parse_mode))
  const next = bot(db, [incoming(9, 10, 'already processed'), incoming(10, 23, link.command), incoming(11, 10, '/stop')])
  await next.run(async (...args) => { seen.push(args) })
  assert.equal(next.polls[0].offset, 10)
  assert.equal(seen.length, 1)
  assert.equal(next.c.status('alice').telegram.connected, false)
})

test('Telegram checks the link again after generating a reply and never exposes raw errors', { timeout: 2000 }, async t => {
  const { db } = fixture(t)
  const updates = []
  const { c, run, sends } = bot(db, updates)
  updates.push(
    incoming(1, 101, c.telegramLink('alice').command),
    incoming(2, 101, 'first'),
    incoming(3, 101, 'second'),
    incoming(4, 101, 'ignored'),
  )
  const seen = []
  await run(async (userId, text) => {
    seen.push(text)
    if (text === 'first') throw new Error('secret')
    await c.disconnect(userId, 'telegram')
    return 'secret'
  })
  assert.deepEqual(seen, ['first', 'second'])
  assert.equal(sends.length, 2)
  assert.ok(!JSON.stringify(sends).includes('secret'))
})
