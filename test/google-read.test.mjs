import test from 'node:test'
import assert from 'node:assert/strict'
import {DatabaseSync} from 'node:sqlite'
import {createChannels} from '../channels/index.mjs'

const auth = 'https://www.googleapis.com/auth/'
const read = auth + 'gmail.readonly', draft = auth + 'gmail.compose'
const calendar = auth + 'calendar.events.readonly', drive = auth + 'drive.metadata.readonly'
const email = 'reader@example.test'

function fixture(t) {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  // Simulate installation over the original Gmail-only schema.
  db.exec('CREATE TABLE channel_gmail(user_id TEXT PRIMARY KEY, state TEXT, expires INTEGER, claimed INTEGER DEFAULT 0, credentials BLOB)')
  const calls = []
  const demo = { grants: [read, draft, drive, calendar, 'openid', 'email'], verified: true, events: [], files: [] }
  const channels = () => createChannels(db, {
    env: { GOOGLE_CLIENT_ID: 'web-client', GOOGLE_CLIENT_SECRET: 'demo' },
    baseUrl: 'https://example.test', secret: 'x'.repeat(32),
    async fetch(url, options) {
      calls.push({url: new URL(url), ...options})
      if (url === 'https://oauth2.googleapis.com/token') {
        if (options.body.has('code')) return Response.json({
          access_token: 'initial', refresh_token: 'private-test-token', scope: demo.grants.join(' '),
        })
        if (demo.revoked) return Response.json({error: 'invalid_grant'}, {status: 400})
        return Response.json({access_token: 'renewed', scope: demo.grants.join(' ')})
      }
      if (url === 'https://oauth2.googleapis.com/revoke') return Response.json({})
      if (url === 'https://openidconnect.googleapis.com/v1/userinfo')
        return Response.json({email, email_verified: demo.verified})
      if (url.includes('/gmail/v1/users/me/profile?')) return Response.json({emailAddress: email})
      if (url.startsWith('https://www.googleapis.com/calendar/v3/calendars/primary/events?'))
        return Response.json({items: demo.events})
      if (url.startsWith('https://www.googleapis.com/drive/v3/files?')) {
        if (demo.pending) return demo.pending()
        return Response.json({files: demo.files})
      }
      throw Error('Unexpected mocked call')
    },
  })
  const c = channels()
  function authorize(options) {
    const url = new URL(c.gmailAuth('alice', options))
    const state = url.searchParams.get('state')
    return {
      scopes: url.searchParams.get('scope').split(' '),
      connect: () => channels().gmailCallback('alice', {state, code: 'example'}),
    }
  }
  return {c, calls, demo, authorize}
}

test('OAuth keeps legacy scopes, persists explicit choices across restarts and ignores broader provider grants', async t => {
  const {c, authorize, calls} = fixture(t)
  for (const options of [{calendar: false}, {drive: 'true'}, {unknown: true}, null])
    assert.throws(() => authorize(options))
  const old = authorize({calendar: true})
  const legacy = authorize({})
  assert.deepEqual(legacy.scopes, [read, draft])
  await assert.rejects(old.connect())
  await legacy.connect()
  assert.deepEqual(c.status('alice').gmail, {
    configured: true, connected: true, email, read: true, drafts: true, calendar: false, drive: false,
  })
  await assert.rejects(c.calendarEvents('alice'))
  await assert.rejects(c.driveSearch('alice', {query: 'demo'}))
  assert.equal(calls.length, 2)
})

test('Calendar works without Gmail and returns only bounded event titles and dates', async t => {
  const {c, authorize, calls, demo} = fixture(t)
  const flow = authorize({calendar: true})
  assert.deepEqual(flow.scopes, [calendar, 'openid', 'email'])
  assert.deepEqual(await flow.connect(), {email})
  assert.equal(calls[1].url.hostname, 'openidconnect.googleapis.com')
  assert.equal(c.status('alice').gmail.drive, false)
  await assert.rejects(c.gmailSearch('alice'))
  await assert.rejects(c.calendarEvents('bob'))
  await assert.rejects(c.calendarEvents('alice', {days: 31}))
  await assert.rejects(c.calendarEvents('alice', {limit: 11}))
  assert.equal(calls.length, 2)
  const start = '2026-01-03T08:30:00+03:30', end = '2026-01-03T09:00:00+03:30'
  demo.events = [
    {summary: 'جلسه', start: {dateTime: start}, end: {dateTime: end}, attendees: ['hidden'], description: 'hidden'},
    {summary: 'Holiday', start: {date: '2026-01-05'}, end: {date: '2026-01-06'}}, {},
  ]
  assert.deepEqual(await c.calendarEvents('alice', {days: 3, limit: 2}), [
    {title: 'جلسه', start, end, allDay: false},
    {title: 'Holiday', start: '2026-01-05', end: '2026-01-06', allDay: true},
  ])
  const {url, headers, method, redirect} = calls.at(-1), params = url.searchParams
  assert.equal(method, 'GET')
  assert.equal(redirect, 'error')
  assert.equal(headers.Authorization, 'Bearer renewed')
  assert.equal(params.get('timeZone'), 'Asia/Tehran')
  assert.equal(params.get('singleEvents'), 'true')
  assert.equal(params.get('orderBy'), 'startTime')
  assert.equal(Date.parse(params.get('timeMax')) - Date.parse(params.get('timeMin')), 3 * 86400000)
  assert.doesNotMatch(params.get('fields'), /attendees|description/)
})

test('Drive escapes name queries, respects partial grants and revokes the shared connection', async t => {
  const {c, authorize, calls, demo} = fixture(t)
  demo.grants = [drive, 'openid', 'email']
  await authorize({calendar: true, drive: true, read: true}).connect()
  const status = c.status('alice').gmail
  assert.ok(status.drive && !status.calendar && !status.read && !status.drafts)
  for (const query of ['', ' ', 'x'.repeat(201), 'x\n']) await assert.rejects(c.driveSearch('alice', {query}))
  await assert.rejects(c.calendarEvents('alice'))
  assert.equal(calls.length, 2)
  const item = {id: 'file-1', name: 'Report', mimeType: 'text/plain', modifiedTime: '2026-01-03T11:00:00Z'}
  demo.files = [{...item, owners: ['hidden'], webViewLink: 'https://example.test/private'}, {}]
  assert.deepEqual(await c.driveSearch('alice', {query: "O'Brien\\s", limit: 1}),
    [{...item, url: 'https://drive.google.com/open?id=file-1'}])
  const {url, method} = calls.at(-1)
  assert.equal(method, 'GET')
  assert.equal(url.searchParams.get('q'), "trashed = false and name contains 'O\\'Brien\\\\s'")
  assert.equal(url.searchParams.get('pageSize'), '1')
  assert.equal(url.searchParams.get('fields'), 'files(id,name,mimeType,modifiedTime)')
  await c.disconnect('alice', 'gmail')
  await assert.rejects(c.driveSearch('alice', {query: 'demo'}))
  assert.equal(calls.at(-1).url.href, 'https://oauth2.googleapis.com/revoke')
})

test('verified identity and a current grant are required even after a successful callback', async t => {
  const {c, authorize, demo, calls} = fixture(t)
  demo.verified = false
  await assert.rejects(authorize({drive: true}).connect())
  assert.equal(c.status('alice').gmail.connected, false)
  demo.verified = true
  await authorize({drive: true}).connect()
  demo.grants = [calendar]
  await assert.rejects(c.driveSearch('alice', {query: 'report'}))
  assert.equal(calls.at(-1).url.pathname, '/token')
  demo.revoked = true
  await assert.rejects(c.driveSearch('alice', {query: 'report'}))
  assert.equal(c.status('alice').gmail.connected, false)
})

test('draft-only consent uses Gmail identity without requesting extra scopes', async t => {
  const {c, authorize, calls} = fixture(t)
  const flow = authorize({drafts: true})
  assert.deepEqual(flow.scopes, [draft])
  await flow.connect()
  assert.equal(calls[1].url.hostname, 'gmail.googleapis.com')
  const status = c.status('alice').gmail
  assert.ok(status.drafts && !status.read && !status.calendar && !status.drive)
})

test('disconnecting while Drive is responding suppresses its late results', async t => {
  const {c, demo, authorize} = fixture(t)
  await authorize({drive: true}).connect()
  const arrived = Promise.withResolvers(), response = Promise.withResolvers()
  demo.pending = () => { arrived.resolve(); return response.promise }
  const search = c.driveSearch('alice', {query: 'demo'})
  await arrived.promise
  await c.disconnect('alice', 'gmail')
  response.resolve(Response.json({files: [{id: 'file-1', name: 'demo'}]}))
  await assert.rejects(search)
  assert.equal(c.status('alice').gmail.connected, false)
})
