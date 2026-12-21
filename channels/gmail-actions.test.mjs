import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { catalog } from '../api/tools.mjs'
import { createChannels } from './index.mjs'

const compose = 'https://www.googleapis.com/auth/gmail.compose'
const readonly = 'https://www.googleapis.com/auth/gmail.readonly'
const root = 'https://gmail.googleapis.com/gmail/v1/users/me/'
const from = 'author@example.test'
const email = { to: 'recipient+team@example.test', subject: 'نسخهٔ نهایی پیش‌نویس 🧑‍💻', body: 'سلام\nروزتان خوش' }
const invalid = { status: 409, public: true }

function fixture(t) {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const calls = []
  const mock = { email: from, messages: [], scope: compose }
  const client = () => createChannels(db, {
    env: { GOOGLE_CLIENT_ID: 'web', GOOGLE_CLIENT_SECRET: 'example' },
    baseUrl: 'https://example.test', secret: 'a'.repeat(32),
    async fetch(url, init) {
      calls.push({ url, ...init })
      if (url === 'https://oauth2.googleapis.com/token')
        return Response.json({ access_token: 'access', refresh_token: 'refresh', scope: mock.scope })
      if (url === 'https://oauth2.googleapis.com/revoke') return Response.json({})
      if (url === root + 'profile?fields=emailAddress') {
        await mock.onProfile?.()
        return Response.json({ emailAddress: mock.email })
      }
      if (url === root + 'drafts') return Response.json({ id: 'draft' })
      if (url === root + 'messages/send') return mock.send ? mock.send() : Response.json({ id: 'sent', threadId: 'private' })
      if (url.startsWith(root + 'messages?'))
        return Response.json({ messages: mock.messages.map((_, i) => ({ id: 'm' + i })) })
      if (url.startsWith(root + 'messages/m'))
        return Response.json({ payload: mock.messages[Number(url.match(/\/m(\d+)\?/)[1])] })
      throw new Error('Unexpected mocked call')
    },
  })
  const c = client()
  async function connect(uid = 'alice', scope = compose) {
    mock.scope = scope
    const url = new URL(c.gmailAuth(uid, scope === compose ? { drafts: true } : { read: true }))
    assert.equal(url.searchParams.get('scope'), scope)
    await c.gmailCallback(uid, { state: url.searchParams.get('state'), code: 'example' })
    calls.length = 0
  }
  const posts = () => calls.filter(r => r.url === root + 'messages/send')
  return { c, client, calls, posts, mock, connect }
}

test('compose-only review is local, immutable and single-use even for concurrent approvals', async t => {
  const { c, calls, connect, posts } = fixture(t)
  await connect()
  const input = { ...email }
  const now = Date.now()
  const preview = c.gmailReview('alice', input)
  const { ticket, expires } = preview
  assert.match(ticket, /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/)
  assert.ok(expires >= now + 300000 && expires <= Date.now() + 300000)
  assert.deepEqual(preview, { ticket, from, expires, ...email })
  preview.subject = input.body = preview.to = 'changed'
  await assert.rejects(c.gmailSend('bob', { ticket }), invalid)
  await assert.rejects(c.gmailSend('alice', { ticket, to: 'other@example.test' }), invalid)
  assert.equal(calls.length, 0)
  const sending = c.gmailSend('alice', { ticket })
  assert.throws(() => c.gmailReview('alice', email), invalid)
  await assert.rejects(c.gmailSend('alice', { ticket }), invalid)
  assert.deepEqual(await sending, { id: 'sent' })
  await assert.rejects(c.gmailSend('alice', { ticket }), invalid)
  assert.equal(posts().length, 1)
  assert.equal(calls.length, 3)
  assert.equal(calls[1].url, root + 'profile?fields=emailAddress')
  const [send] = posts()
  assert.equal(send.method, 'POST')
  assert.equal(send.redirect, 'error')
  assert.equal(send.headers.Authorization, 'Bearer access')
  const data = JSON.parse(send.body)
  assert.deepEqual(Object.keys(data), ['raw'])
  const [headers, content] = Buffer.from(data.raw, 'base64url').toString('utf8').split('\r\n\r\n')
  assert.ok(headers.startsWith('From: ' + from + '\r\nTo: ' + email.to + '\r\nSubject: '))
  assert.doesNotMatch(headers, /^(?:Cc|Bcc):/im)
  const subject = [...headers.matchAll(/=\?UTF-8\?B\?([^?]+)\?=/g)].map(m => Buffer.from(m[1], 'base64').toString()).join('')
  assert.equal(subject, email.subject)
  assert.match(headers, /Content-Type: text\/plain; charset=UTF-8/)
  assert.equal(Buffer.from(content, 'base64').toString(), email.body.replace('\n', '\r\n'))
})

test('review rejects extra recipients, invalid mailboxes, header injection and bidi controls locally', async t => {
  const { c, calls, connect } = fixture(t)
  await connect()
  for (const change of [
    { from }, { cc: from }, { bcc: from }, { raw: 'custom' }, { to: from + ', ' + email.to },
    { to: 'a..b@example.test' }, { to: 'a@-example.test' }, { to: 'a@b..test' }, { to: 'a@b.test\r\nBcc: ' + from },
    { to: 'a@\u202eb.test' }, { to: 'x'.repeat(65) + '@example.test' }, { subject: ' \t ' },
    { subject: 'test\r\nCc: ' + from }, { subject: 'a\u2028b' }, { subject: '\u2066test' },
    { subject: 'x'.repeat(301) }, { body: 'x'.repeat(30001) }, { body: '  ' }, { body: 'a\0' },
    { body: '\u202eabc' }, { body: '\ud800' },
  ]) assert.throws(() => c.gmailReview('alice', { ...email, ...change }), { public: true, status: 400 })
  assert.equal(calls.length, 0)
})

test('new preview supersedes old one and expiry is rechecked before delivery', async t => {
  const { c, calls, connect, mock, posts, client } = fixture(t)
  await connect()
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const old = c.gmailReview('alice', email)
  const current = c.gmailReview('alice', email)
  await assert.rejects(c.gmailSend('alice', { ticket: old.ticket }), invalid)
  await assert.rejects(client().gmailSend('alice', { ticket: current.ticket }), invalid)
  now = current.expires
  await assert.rejects(c.gmailSend('alice', { ticket: current.ticket }), invalid)
  assert.equal(calls.length, 0)
  const pending = c.gmailReview('alice', email)
  mock.onProfile = () => { now = pending.expires }
  await assert.rejects(c.gmailSend('alice', { ticket: pending.ticket }), invalid)
  assert.equal(posts().length, 0)
})

test('authorization, credential identity, sender and connection are checked again before sending', async t => {
  const { c, calls, connect, mock, posts, client } = fixture(t)
  await connect('alice', readonly)
  assert.throws(() => c.gmailReview('alice', email))
  await c.disconnect('alice', 'gmail')
  await connect()
  const approve = () => ({ ticket: c.gmailReview('alice', email).ticket })
  const old = approve()
  await client().disconnect('alice', 'gmail')
  await connect()
  await assert.rejects(c.gmailSend('alice', old))
  assert.equal(calls.length, 0)
  mock.scope = readonly
  await assert.rejects(c.gmailSend('alice', approve()))
  mock.scope = compose
  mock.email = 'different@example.test'
  await assert.rejects(c.gmailSend('alice', approve()))
  mock.email = from
  mock.onProfile = () => c.disconnect('alice', 'gmail')
  await assert.rejects(c.gmailSend('alice', approve()))
  assert.equal(posts().length, 0)
})

test('ambiguous delivery never retries, leaks service data or accepts a replay', async t => {
  const { c, connect, posts, mock } = fixture(t)
  await connect()
  for (const send of [
    () => { throw Error('private') }, () => Response.json({ error: 'private' }, { status: 503 }),
    () => Response.json({ id: 'malformed/id' }),
  ]) {
    mock.send = send
    const { ticket } = c.gmailReview('alice', email)
    await assert.rejects(c.gmailSend('alice', { ticket }), e =>
      e.status === 502 && e.public && /ارسال‌شده‌ها/.test(e.message) && !e.message.includes('private'))
    await assert.rejects(c.gmailSend('alice', { ticket }), invalid)
  }
  assert.equal(posts().length, 3)
})

test('ordinary model tools expose only draft creation with compose-only access', async t => {
  const { c, connect, calls, posts } = fixture(t)
  await connect()
  const tools = catalog({ channels: c, devices: { list: () => [] }, store: { read: () => null } }, 'alice')
  assert.deepEqual(Object.keys(tools).filter(name => name.startsWith('gmail_')), ['gmail_draft'])
  assert.throws(() => tools.gmail_draft.schema.parse({ ...email, send: true }))
  assert.deepEqual(await tools.gmail_draft.run(email), { id: 'draft' })
  assert.equal(calls.at(-1).url, root + 'drafts')
  assert.equal(posts().length, 0)
  await assert.rejects(c.gmailJobAlerts('alice'))
  assert.equal(calls.length, 2)
})

const part = (mimeType, text) => ({ mimeType, body: { data: Buffer.from(text).toString('base64url') } })
function alert(parts, subject = 'Data Engineer', sender = 'LinkedIn Job Alerts <jobalerts-noreply@linkedin.com>') {
  return {
    mimeType: 'multipart/alternative', parts,
    headers: [{ name: 'From', value: sender }, { name: 'Subject', value: subject }],
  }
}
const job = (id, title) => ({
  title, url: 'https://www.linkedin.com/jobs/view/' + id + '/', source: 'LinkedIn', deadline: '', match: 'از اعلان جیمیل',
})

test('job alerts use a fixed Gmail query and expose only deduplicated job titles and canonical HTTPS links', async t => {
  const { c, mock, calls, connect } = fixture(t)
  await connect('alice', readonly)
  mock.messages = [
    alert([
      part('text/plain', 'PRIVATE\nhttps://www.linkedin.com/jobs/view/123?tracking=PRIVATE'),
      part('text/html', [
        '<img src="https://tracker.example.test/pixel">',
        '<a href="https://www.linkedin.com/comm/jobs/view/123/?refId=PRIVATE&amp;trk=PRIVATE">',
        '<strong>QA &amp; Automation</strong> <b>Engineer</b><span hidden>PRIVATE</span>',
        '<span style="display: none">PRIVATE</span></a>',
        '<a href="https://linkedin.com/jobs/view/123">Duplicate</a>',
        '<a href="https://www.linkedin.com/jobs/view/456#PRIVATE">View job</a>',
      ].join('')),
    ]),
    alert([part('text/plain', 'PRIVATE\n<https://linkedin.com/jobs/view/789/?trk=PRIVATE>')],
      'مهندس نرم‌افزار', 'jobs-noreply@linkedin.com'),
    alert([part('text/html', '<a href="https://linkedin.com/jobs/view/789/">Duplicate</a>')]),
  ]
  const found = await c.gmailJobAlerts('alice', { query: 'in:anywhere', limit: 100 })
  assert.deepEqual(found, { results: [
    job('123', 'QA & Automation Engineer'), job('456', 'Data Engineer'), job('789', 'مهندس نرم‌افزار'),
  ] })
  assert.equal(calls.length, 5)
  const list = new URL(calls[1].url)
  assert.equal(list.searchParams.get('q'), '{from:jobalerts-noreply@linkedin.com from:jobs-noreply@linkedin.com} newer_than:30d')
  assert.equal(list.searchParams.get('maxResults'), '8')
  assert.equal(list.searchParams.get('fields'), 'messages/id')
  for (const call of calls.slice(1)) {
    assert.ok(call.url.startsWith(root + 'messages'))
    assert.equal(call.method, 'GET')
    assert.equal(call.redirect, 'error')
  }
})

test('job alerts discard mismatched senders, attachments, non-job links, redirects and private title data', async t => {
  const { c, mock, connect } = fixture(t)
  await connect('alice', readonly)
  const link = 'https://www.linkedin.com/jobs/view/123/'
  const valid = part('text/plain', link)
  mock.messages = [
    alert([valid], 'PRIVATE', 'jobalerts-noreply@linkedin.com.attacker.test'),
    alert([valid], 'PRIVATE', 'jobs-noreply@linkedin.com <spoof@example.test>'),
    alert([
      { ...valid, filename: 'private.txt' },
      { ...valid, body: { ...valid.body, attachmentId: 'private' } },
      { ...valid, headers: [{ name: 'content-disposition', value: 'attachment' }] },
      part('text/plain', [
        'https://tracker.example.test/?url=' + link, 'http://www.linkedin.com/jobs/view/123',
        'https://www.linkedin.com.attacker.test/jobs/view/123', 'https://www.linkedin.com@attacker.test/jobs/view/123',
        'https://www.linkedin.com/jobs/view/123/redirect', 'https://www.linkedin.com/jobs/view/123abc',
        'https://www.linkedin.com/redirect?url=' + link, 'https://linkedin.com/jobs/view/%31%32%33',
      ].join('\n')),
      part('text/html', '<div hidden><a href="' + link + '">Private</a></div><script src="' + link + '"></script>'),
    ]),
    alert([part('text/html', '<a href="https://www.linkedin.com/jobs/view/456/">private@example.test</a>')],
      'https://tracker.example.test/private'),
  ]
  assert.deepEqual(await c.gmailJobAlerts('alice'), { results: [job('456', 'فرصت شغلی در لینکدین')] })
})

test('job alerts cap both inspected messages and returned jobs even when the provider ignores maxResults', async t => {
  const { c, mock, connect, calls } = fixture(t)
  await connect('alice', readonly)
  const links = Array.from({ length: 10 }, (_, i) => 'https://linkedin.com/jobs/view/' + (i + 1))
  mock.messages = links.map(() => alert([]))
  mock.messages[8] = alert([part('text/plain', links.join('\n'))])
  assert.deepEqual(await c.gmailJobAlerts('alice'), { results: [] })
  assert.equal(calls.length, 10)
  mock.messages.reverse()
  const { results } = await c.gmailJobAlerts('alice')
  assert.deepEqual(results, links.slice(0, 8).map((_, i) => job(i + 1, 'Data Engineer')))
  assert.equal(calls.length, 14)
})
