import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { setImmediate } from 'node:timers/promises'
import test from 'node:test'
import { createApp } from '../api/server.mjs'
import { createChannelSetup } from '../api/channel-setup.mjs'

const password = 'example password'
const offline = async () => { throw Error('Unexpected external request') }

function fixture(t, env = {}, complete = offline, fetch = offline) {
  const dir = mkdtempSync(join(tmpdir(), 'hamrah-http-'))
  let app
  t.after(() => {
    app?.server.emit('close')
    app?.store.db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  app = createApp({ ...env, DATA_DIR: dir }, { fetch, complete })

  // Dispatch to the real HTTP handler without listening on a port.
  async function send(path, cookie, body, headers) {
    const post = body !== undefined
    const req = Readable.from(post ? [Buffer.from(JSON.stringify(body))] : [])
    Object.assign(req, {
      method: post ? 'POST' : 'GET', url: '/api/' + path,
      headers: {
        host: new URL(app.baseUrl).host, cookie,
        ...(post && { origin: app.baseUrl, 'content-type': 'application/json' }), ...headers,
      },
      socket: { remoteAddress: '127.0.0.1' },
    })
    const res = new ServerResponse(req)
    const raw = await new Promise(resolve => {
      res.end = data => { res.finished = true; resolve(data) }
      app.server.emit('request', req, res)
    })
    return {
      status: res.statusCode, headers: res.getHeaders(), raw, data: JSON.parse(raw),
      cookie: res.getHeader('set-cookie')?.split(';')[0],
    }
  }
  const get = (path, cookie, headers) => send(path, cookie, undefined, headers)
  const post = (path, cookie, body = {}, headers) => send(path, cookie, body, headers)
  const register = (name, code) => post('register', null, { name, password, code })
  async function invite(owner) {
    const reply = await post('invite', owner)
    assert.equal(reply.status, 200)
    const url = new URL(reply.data.url)
    assert.equal(url.origin, app.baseUrl)
    assert.equal(url.search, '')
    assert.match(url.hash, /^#invite=[\w-]+$/)
    return url.hash.slice('#invite='.length)
  }
  async function pair() {
    const owner = (await register('مالک')).cookie
    const member = (await register('عضو', await invite(owner))).cookie
    assert.ok(owner && member)
    return { owner, member }
  }
  return { app, get, post, register, invite, pair }
}

test('one local signup wins the owner race, one-use invites and concurrent signups respect the three-person cap', async t => {
  const { get, post, register, invite } = fixture(t)
  assert.deepEqual((await get('me')).data, { user: null, first: true })
  const foreign = await post('register', null, { name: 'other', password }, { origin: 'https://other.example' })
  assert.equal(foreign.status, 403)
  const first = await Promise.all([register('الف'), register('ب')])
  assert.deepEqual(first.map(r => r.status).sort(), [200, 403])
  assert.equal(first.find(r => r.status === 403).cookie, undefined)
  const owner = first.find(r => r.status === 200).cookie
  assert.equal((await get('me', owner)).data.owner, true)
  assert.deepEqual((await get('me')).data, { user: null, first: false })
  const code = await invite(owner)
  const member = (await register('پ', code)).cookie
  assert.equal((await get('me', member)).data.owner, false)
  assert.equal((await post('invite', member)).status, 403)
  assert.equal((await register('ت', code)).status, 403)

  const codes = await Promise.all([invite(owner), invite(owner)])
  const last = await Promise.all([register('ث', codes[0]), register('ج', codes[1])])
  assert.deepEqual(last.map(r => r.status).sort(), [200, 403])
  assert.equal((await post('invite', owner)).status, 409)
})

test('remote launch needs HTTPS and an invitation even for the first owner, and uses a secure host cookie', async t => {
  assert.throws(() => fixture(t, { BASE_URL: 'http://example.test', HOST: '0.0.0.0' }), /HTTPS/)
  const { app, register, get } = fixture(t, { BASE_URL: 'https://example.test', HOST: '0.0.0.0' })
  assert.equal((await get('me')).data.first, false)
  assert.equal((await register('owner')).status, 403)
  const expired = app.store.invite()
  app.store.run('UPDATE invites SET expires=0')
  assert.equal((await register('owner', expired)).status, 403)
  const ok = await register('owner', app.store.invite())
  assert.match(ok.headers['set-cookie'], /^__Host-hamrah=.+; Path=\/; HttpOnly; SameSite=Lax; .+; Secure$/)
  assert.equal((await get('me', ok.cookie)).data.owner, true)
})

test('opening a CLI invitation locally consumes it even when it creates the first account', async t => {
  const { app, register } = fixture(t)
  const code = app.store.invite()
  assert.equal((await register('owner', code)).status, 200)
  assert.equal((await register('member', code)).status, 403)
})

test('authenticated mutations check host, origin and JSON body before changing state', async t => {
  const { get, post, register } = fixture(t)
  const { cookie } = await register('owner')
  assert.equal((await get('me', cookie, { host: 'elsewhere.test' })).status, 403)
  for (const origin of [undefined, 'null', 'https://elsewhere.test']) {
    assert.equal((await post('logout', cookie, {}, { origin })).status, 403)
  }
  assert.equal((await post('logout', cookie, {}, { 'content-type': 'text/plain' })).status, 415)
  assert.equal((await post('logout', cookie, [])).status, 400)
  assert.equal((await post('logout', cookie, { value: 'x'.repeat(98305) })).status, 413)
  const me = await get('me', cookie)
  assert.equal(me.data.user.name, 'owner')
  assert.match(me.headers['cache-control'], /no-store/)
  assert.match(me.headers['content-security-policy'], /frame-ancestors 'none'/)
  assert.equal(me.headers['referrer-policy'], 'no-referrer')
  assert.equal(me.raw.includes(password), false)
})

test('sessions are independent and stop authorizing requests on logout or expiry', async t => {
  const { app, get, post, register } = fixture(t)
  const signup = await register('owner')
  assert.match(signup.headers['set-cookie'], /^hamrah=.+; Path=\/; HttpOnly; SameSite=Lax;/)
  assert.equal((await get('memory')).status, 401)
  assert.equal((await get('memory', signup.cookie + 'invalid')).status, 401)
  assert.equal((await post('login', null, { name: 'owner', password: 'wrong password' })).status, 401)
  const login = await post('login', null, { name: 'owner', password })
  assert.equal(login.status, 200)
  assert.notEqual(login.cookie, signup.cookie)
  const out = await post('logout', signup.cookie)
  assert.match(out.headers['set-cookie'], /Max-Age=0/)
  assert.equal((await get('memory', signup.cookie)).status, 401)
  assert.equal((await get('memory', login.cookie)).status, 200)
  app.store.run('UPDATE sessions SET expires=0')
  assert.equal((await get('memory', login.cookie)).status, 401)
})

test('invited accounts cannot inspect or modify another account’s memory, bots, history or pending approvals', async t => {
  const { get, post, pair } = fixture(t)
  const { owner, member } = await pair()
  const fact = { predicate: 'شهر', object: 'مشهد' }
  for (const object of ['\u200c', 'a\u0001b', '\ud800']) {
    assert.equal((await post('memory', member, { ...fact, object })).status, 400)
  }
  assert.equal((await post('memory', member, { ...fact, uid: (await get('me', owner)).data.user.id })).status, 400)
  assert.equal((await post('memory', owner, fact)).status, 200)
  const saved = (await get('memory', owner)).data.facts[0]
  assert.deepEqual((await get('memory?q=مشهد', member)).data.facts, [])
  await post('memory/forget', member, { id: saved.id })
  assert.deepEqual((await get('memory', owner)).data.facts, [saved])
  const bot = (await post('bots', owner, { name: 'شخصی', role: 'writer', instructions: 'خصوصی' })).data.id
  assert.equal((await get('me', member)).raw.includes('خصوصی'), false)
  assert.equal((await post('chat', member, { bot, input: 'سلام' })).status, 404)
  const chat = { bot: 'assistant', input: 'یادت باشه من دوچرخه دارم' }
  const { id } = (await post('chat', owner, chat)).data
  await setImmediate()
  const path = 'history?bot=assistant'
  const turn = (await get(path, owner)).data.turns[0]
  assert.equal(turn.status, 'waiting')
  assert.deepEqual((await get(path, member)).data.turns, [])
  assert.deepEqual((await get('me', member)).data.active, [])
  const approval = { id, nonce: turn.approval.nonce, allow: true }
  assert.equal((await post('decide', member, approval)).status, 409)
  assert.equal((await post('cancel', member, { id })).status, 409)
  assert.equal((await post('clear', owner, { bot: chat.bot })).status, 409)
  assert.equal((await post('decide', owner, approval)).status, 200)
  await setImmediate()
  assert.equal((await post('decide', owner, approval)).status, 409)
  assert.equal((await get('memory', owner)).data.facts.length, 2)
  assert.deepEqual((await get('memory', member)).data.facts, [])
  await post('clear', member, { bot: chat.bot })
  assert.equal((await get(path, owner)).data.turns[0].status, 'done')
})

test('device bearer tokens and login cookies are separate credentials scoped to a single account', async t => {
  const { get, post, pair } = fixture(t)
  const { owner, member } = await pair()
  const { code } = (await post('devices/code', owner)).data
  const device = { code, name: 'My Mac' }
  const { id, token } = (await post('devices/pair', null, device, { origin: undefined })).data
  assert.equal((await post('devices/pair', null, device)).status, 401)
  assert.equal((await post('devices/poll', owner)).status, 401)
  const auth = { origin: undefined, authorization: 'Bearer ' + token }
  assert.equal((await get('memory', null, auth)).status, 401)
  assert.deepEqual((await get('me', member)).data.devices, [])
  await post('devices/revoke', member, { id })
  assert.equal((await post('devices/poll', null, {}, auth)).status, 200)
  const me = await get('me', owner)
  assert.equal(me.data.devices[0].id, id)
  assert.equal(me.raw.includes(token), false)
  await post('devices/revoke', owner, { id })
  assert.equal((await post('devices/poll', null, {}, auth)).status, 401)
})

test('shared usage is charged per person and the model key is never echoed', async t => {
  const shared = 'test-shared-credit-key'
  const privateKey = 'test-private-credit-key'
  const usedKeys = []
  const { get, post, pair } = fixture(t, { OPENROUTER_API_KEY: shared }, async ({ key, onUsage }) => {
    usedKeys.push(key)
    onUsage(0.001)
    return { role: 'assistant', content: 'سلام' }
  })
  const { owner, member } = await pair()
  const msg = { bot: 'assistant', input: 'سلام' }
  assert.equal((await post('chat', owner, msg)).status, 200)
  await setImmediate()
  assert.equal((await get('me', owner)).data.budget.used, 0.001)
  const model = { provider: 'openrouter', key: privateKey, model: 'example/model' }
  assert.equal((await post('model', member, model)).status, 200)
  assert.equal((await post('chat', member, msg)).status, 200)
  await setImmediate()
  assert.deepEqual(usedKeys, [shared, privateKey])
  const me = await get('me', member)
  assert.equal(me.data.budget.used, 0)
  assert.equal(me.data.model.model, model.model)
  assert.equal((await get('me', owner)).data.model, null)
  for (const cookie of [owner, member]) {
    const raw = (await get('me', cookie)).raw + (await get('history?bot=assistant', cookie)).raw
    assert.ok(!raw.includes(privateKey) && !raw.includes(shared))
  }
})

test('only the owner can activate and rotate a pooled OpenRouter key, preserving each member’s usage', async t => {
  const keys = ['sk-or-example-starter', 'sk-or-example-replacement']
  const seen = []
  const { get, post, pair } = fixture(t, {}, async ({ provider, key, onUsage }) => {
    seen.push({ provider, key })
    onUsage(0.0005)
    return { role: 'assistant', content: 'سلام' }
  })
  const { owner, member } = await pair()
  assert.equal((await get('me', member)).data.budget, null)
  assert.equal((await post('pool', null, { key: keys[0] })).status, 401)
  assert.equal((await post('pool', owner, { key: 'wrong-provider-key' })).status, 400)
  for (const key of keys) {
    const saved = await post('pool', owner, { key })
    assert.equal(saved.status, 200)
    assert.equal(saved.raw.includes(key), false)
    assert.equal((await post('pool', member, { key: 'sk-or-other-example' })).status, 403)
    const reply = await post('chat', member, { bot: 'assistant', input: 'سلام' })
    assert.equal(reply.status, 200)
    await setImmediate()
    for (const cookie of [owner, member]) {
      const current = await get('me', cookie)
      assert.equal(current.data.budget.limit, 12)
      assert.ok(keys.every(secret => !current.raw.includes(secret)))
    }
  }
  assert.deepEqual(seen, keys.map(key => ({ provider: 'openrouter', key })))
  assert.equal((await get('me', member)).data.budget.used, 0.001)
  assert.equal((await get('me', owner)).data.budget.used, 0)
})

test('only an explicit owner request looks up the shared OpenRouter balance, never a personal key', async t => {
  const calls = []
  const shared = 'sk-or-example-shared'
  const saved = 'sk-or-example-saved'
  const personal = 'sk-or-example-personal'
  const fetch = async (url, opts) => {
    calls.push({ url, ...opts })
    return Response.json({ data: { total_credits: 25.3, total_usage: 5.2, key: shared }, secret: saved })
  }
  const { get, post, pair } = fixture(t, { OPENROUTER_API_KEY: shared }, offline, fetch)
  const { owner, member } = await pair()
  const route = 'pool/balance'
  assert.equal((await post('model', owner, { provider: 'openrouter', key: personal, model: 'example/model' })).status, 200)
  assert.equal((await get('me', owner)).data.budget.reserved, 0)
  assert.equal((await get('me', member)).data.budget.used, 0)
  assert.equal((await get(route, owner)).status, 404)
  assert.equal((await post(route, null)).status, 401)
  assert.equal((await post(route, member)).status, 403)
  assert.equal((await post(route, owner, {}, { origin: 'https://other.invalid' })).status, 403)
  assert.equal((await post(route, owner, { key: personal })).status, 400)
  assert.equal(calls.length, 0)
  for (const key of [shared, saved]) {
    if (key === saved) assert.equal((await post('pool', owner, { key })).status, 200)
    const reply = await post(route, owner)
    assert.equal(reply.status, 200)
    assert.deepEqual(reply.data, { balance: 20.1 })
    assert.equal(reply.headers['cache-control'], 'private, no-store')
    assert.equal(calls.length, 1)
    const request = calls.pop()
    assert.equal(request.url, 'https://openrouter.ai/api/v1/credits')
    assert.equal(request.method, 'GET')
    assert.equal(request.redirect, 'error')
    assert.equal(request.headers.Authorization, 'Bearer ' + key)
    assert.equal(request.body, undefined)
    assert.ok(request.signal instanceof AbortSignal)
  }
})

test('balance errors stay private and malformed credit responses never show a made-up balance', async t => {
  const key = 'sk-or-example-temporary'
  const responses = [
    () => { throw Error(key) },
    () => new Response(key, { status: 401 }),
    () => new Response(key),
    () => Response.json({ data: { total_credits: '5', total_usage: 1 } }),
    () => Response.json({ data: { total_credits: 5, total_usage: -2 } }),
    () => Response.json({ data: { total_credits: 2 } }),
    () => new Response('{"data":{"total_credits":1e999,"total_usage":1}}'),
    () => Response.json({ data: { total_credits: 0, total_usage: 0 } }),
  ]
  const { register, post } = fixture(t, {}, offline, async () => responses.shift()())
  const { cookie } = await register('مالک')
  assert.equal((await post('pool/balance', cookie)).status, 409)
  assert.equal((await post('pool', cookie, { key })).status, 200)
  for (let i = 0; i < 7; i++) {
    const reply = await post('pool/balance', cookie)
    assert.equal(reply.status, 502)
    assert.deepEqual(Object.keys(reply.data), ['error'])
    assert.equal(reply.raw.includes(key), false)
  }
  assert.deepEqual((await post('pool/balance', cookie)).data, { balance: 0 })
})

test('MCP connections require authentication, explicit endpoints and do not expose private tokens', async t => {
  const { get, post, register } = fixture(t, { MCP_SERVERS: JSON.stringify({ docs: {url:'https://docs.example.test/mcp',tools:['search']} }) })
  const {cookie} = await register('owner')
  assert.deepEqual((await get('me',cookie)).data.services,[{id:'docs',tools:['search'],connected:false}])
  assert.equal((await post('service',null,{id:'docs'})).status,401)
  assert.equal((await post('service',cookie,{id:'bad'})).status,403)
  assert.equal((await post('service',cookie,{id:'docs',url:'https://bad.example.test/'})).status,400)
  const result = await post('service',cookie,{id:'docs',token:'exampleabc'})
  assert.equal(result.status,502)
  assert.equal(result.raw.includes('exampleabc'),false)
  assert.equal((await post('service',cookie,{id:'docs',disconnect:true})).status,200)
})

const googleSetup = {
  channel: 'gmail', clientId: '123-demo.apps.googleusercontent.com', clientSecret: 'example-private-value',
}
const telegramSetup = { channel: 'telegram', token: '12345678:example_private_bot_secret' }

test('only the owner can initialize shared channels, encrypted and live without duplicate pollers', async t => {
  const calls = []
  const fetch = async (url, opts) => {
    calls.push({ url, opts })
    if (url.endsWith('/getMe')) return Response.json({ ok: true, result: { id: 12345678, is_bot: true, username: 'test_bot' } })
    return new Promise((resolve, reject) => opts.signal.addEventListener('abort', () => reject(new Error('Stopped'))))
  }
  const { app, pair, post, get } = fixture(t, {}, offline, fetch)
  const { owner, member } = await pair()
  const original = app.channels
  for (const body of [googleSetup, telegramSetup]) {
    assert.equal((await post('setup', null, body)).status, 401)
    assert.equal((await post('setup', member, body)).status, 403)
  }
  assert.equal((await post('setup', owner, { ...googleSetup, clientId: 'other.example' })).status, 400)
  assert.equal((await post('setup', owner, { ...telegramSetup, token: 'secret/evil' })).status, 400)
  assert.equal(calls.length, 0)
  for (const body of [telegramSetup, googleSetup]) {
    const saved = await post('setup', owner, body)
    assert.deepEqual(saved.data, { ok: true })
    assert.equal((await post('setup', owner, body)).status, 409)
    const row = app.store.get('SELECT data FROM vault WHERE uid=? AND kind=?', '_', body.channel)
    assert.equal(Buffer.from(row.data).includes(body.token || body.clientSecret), false)
  }
  assert.equal(original, app.channels)
  assert.equal(calls.length, 2)
  assert.equal(calls[0].url, 'https://api.telegram.org/bot' + telegramSetup.token + '/getMe')
  assert.equal(calls[0].opts.redirect, 'error')
  assert.ok(calls[1].url.endsWith('/getUpdates'))
  assert.ok(!calls[1].opts.signal.aborted)
  for (const cookie of [owner, member]) {
    const { data, raw } = await get('me', cookie)
    assert.deepEqual(data.telegram, { configured: true, connected: false, username: 'test_bot' })
    assert.equal(data.gmail.configured, true)
    assert.equal(data.gmail.connected, false)
    assert.ok(!raw.includes(telegramSetup.token) && !raw.includes(googleSetup.clientSecret))
    assert.ok((await post('telegram/link', cookie)).data.command)
    const auth = new URL((await post('gmail/link', cookie)).data.url)
    assert.equal(auth.searchParams.get('client_id'), googleSetup.clientId)
    assert.equal(auth.href.includes(googleSetup.clientSecret), false)
  }
  const options = { env: {}, baseUrl: app.baseUrl, fetch }
  const restored = createChannelSetup(app.store, options).channels.status('someone')
  assert.ok(restored.gmail.configured && restored.telegram.configured)
  options.env = { GOOGLE_CLIENT_ID: 'env-client', GOOGLE_CLIENT_SECRET: 'env-secret' }
  const override = createChannelSetup(app.store, options).channels
  assert.equal(new URL(override.gmailAuth('another')).searchParams.get('client_id'), 'env-client')
})

test('setup rejects bad bot identities and redacts errors, racing bot setup claims exactly once', async t => {
  const gate = Promise.withResolvers()
  let checks = 0, polls = 0
  const fetch = async (url, opts) => {
    if (url.endsWith('/getUpdates')) {
      polls++
      return new Promise((resolve, reject) => opts.signal.addEventListener('abort', () => reject(new Error('Stopped'))))
    }
    checks++
    if (checks === 1) throw Error(url)
    if (checks === 2) return Response.json({ ok: true, result: { id: 4, username: 'wrong', is_bot: true } })
    if (checks === 4) gate.resolve()
    await gate.promise
    return Response.json({ ok: true, result: { id: 12345678, username: 'my_bot', is_bot: true } })
  }
  const { app, register, post, get } = fixture(t, { GOOGLE_CLIENT_ID: 'env', GOOGLE_CLIENT_SECRET: 'secret' }, offline, fetch)
  const { cookie } = await register('owner')
  assert.equal((await post('setup', cookie, googleSetup)).status, 409)
  for (const status of [502, 400]) {
    const result = await post('setup', cookie, telegramSetup)
    assert.equal(result.status, status)
    assert.ok(!result.raw.includes(telegramSetup.token))
    assert.equal(app.store.read('_', 'telegram'), undefined)
    assert.equal((await get('me', cookie)).data.telegram.configured, false)
  }
  const replies = await Promise.all([post('setup', cookie, telegramSetup), post('setup', cookie, telegramSetup)])
  assert.deepEqual(replies.map(r => r.status).sort(), [200, 409])
  assert.equal(polls, 1)
})

test('the owner can manage published samples, members see their own projects only, opt-in is personal',async t=>{
  const {app,get,post,invite,register}=fixture(t,{FORGE_SOCKET:'/not-connected',LOCAL_MODEL:'example'})
  const owner=(await post('register',null,{name:'صاحب',password,learnPreferences:true})).cookie
  const guest=(await register('دیگری',await invite(owner))).cookie
  assert.equal((await get('memory',owner)).data.preferences.enabled,true)
  assert.equal((await get('memory',guest)).data.preferences.enabled,false)
  const turn=crypto.randomUUID()
  const entry=app.sites.publish('public-demo',turn,'<main>demo</main>')
  const task=await post('chat',guest,{bot:'assistant',input:'یک وب اپ بساز'})
  assert.equal(task.status,200)
  await setImmediate()
  const list=(await get('projects',owner)).data
  assert.equal(list.projects.length,0)
  assert.deepEqual(list.demos,[{turn,url:entry.url}])
  assert.deepEqual((await get('projects',guest)).data.demos,[])
  assert.equal((await get('projects',guest)).data.projects.length,1)
  assert.equal((await get('project?turn='+task.data.id,guest)).data.project.kind,'web')
  assert.equal((await get('project?turn='+task.data.id,owner)).status,404)
  assert.equal((await post('project/remove-demo',guest,{turn})).status,404)
  assert.ok(app.sites.get('public-demo',turn))
  assert.equal((await post('project/remove-demo',owner,{turn})).status,200)
  assert.equal(app.sites.get('public-demo',turn),null)
  assert.equal((await post('project/remove-demo',owner,{turn})).status,404)
})

test('fresh and restored chats use separate transcripts with the same account preferences',async t=>{
  const {post,get,pair}=fixture(t)
  const {owner,member}=await pair()
  const bot='assistant'
  await post('preferences',owner,{enabled:true})
  const sent=await post('chat',owner,{bot,input:'ظاهر سیاه و سفید رو دوست دارم'})
  assert.equal(sent.status,200)
  assert.equal((await post('threads',owner,{bot,thread:null})).status,200)
  const path='history?bot='+bot
  assert.deepEqual((await get(path,owner)).data.turns,[])
  const thread=(await get('threads?bot='+bot,owner)).data.items[0].id
  assert.equal((await post('threads',member,{bot,thread})).status,404)
  await post('chat',owner,{bot,input:'از من چی یادت مونده؟'})
  assert.match((await get(path,owner)).data.turns[0].output,/سیاه و سفید/)
  await post('clear',owner,{bot})
  assert.equal((await post('threads',owner,{bot,thread})).status,200)
  assert.equal((await get(path,owner)).data.turns[0].id,sent.data.id)
})

test('a saved preference can be updated mid-task without consuming its approval',async t=>{
  const {post,get,register}=fixture(t,{FORGE_SOCKET:'/not-connected',LOCAL_MODEL:'example'})
  const user=(await register('سارا')).cookie,bot='assistant'
  await post('preferences',user,{enabled:true})
  const task=await post('chat',user,{bot,input:'یه وب‌اپ بساز'})
  await setImmediate()
  const alongside=task.data.id
  const path='history?bot='+bot
  const first=(await get(path,user)).data.turns[0]
  assert.equal(first.status,'waiting')
  await post('chat',user,{bot,alongside,input:'من قهوه دوست دارم'})
  await post('chat',user,{bot,alongside,input:'چی دوست دارم؟'})
  const rows=(await get(path,user)).data.turns
  assert.equal(first.approval.nonce,rows[0].approval.nonce)
  assert.match(rows[1].output,/یادم می‌مونه/)
  assert.match(rows[2].output,/قهوه/)
})

test('steering is authenticated, strictly scoped to one active task and never consumes an approval',async t=>{
  const requests=[]
  const {post,get,pair,app}=fixture(t,{OPENROUTER_API_KEY:'synthetic',DEFAULT_MODEL:'test/offline'},async({messages,onUsage})=>{
    requests.push(structuredClone(messages))
    onUsage(0.0001)
    if(requests.length===1)return {role:'assistant',content:null,tool_calls:[{id:'one',type:'function',
      function:{name:'remember',arguments:JSON.stringify({predicate:'شهر',object:'تهران'})}}]}
    return {role:'assistant',content:'بازبینی انجام شد'}
  })
  const {owner,member}=await pair()
  const bot='assistant',input='از اینجا به بعد فقط کانادا و فول‌فاند'
  const {id}=(await post('chat',owner,{bot,input:'شرایط و موقعیت‌ها رو بررسی کن'})).data
  await setImmediate()
  const history=async()=> (await get('history?bot='+bot,owner)).data.turns.find(t=>t.id===id)
  const initial=await history()
  assert.equal(initial.canSteer,true)
  assert.equal(initial.approval.name,'remember')
  const body={id,bot,input}
  assert.equal((await post('steer',null,body)).status,401)
  assert.equal((await post('steer',owner,body,{origin:'https://other.example'})).status,403)
  assert.equal((await post('steer',member,body)).status,409)
  assert.equal((await post('steer',owner,{...body,bot:'writer'})).status,409)
  for(const extra of [{allow:true},{nonce:initial.approval.nonce},{alongside:id},{input:'password: test'}]){
    assert.equal((await post('steer',owner,{...body,...extra})).status,400)
  }
  assert.equal((await history()).approval.nonce,initial.approval.nonce)
  assert.equal((await post('steer',owner,body)).status,200)
  const changed=await history()
  assert.equal(changed.approval.name,'continue_work')
  assert.equal(changed.steering[0].status,'queued')
  assert.equal((await post('decide',owner,{id,nonce:initial.approval.nonce,allow:true})).status,409)
  assert.equal(requests.length,1)
  assert.equal((await post('decide',owner,{id,nonce:changed.approval.nonce,allow:true})).status,200)
  await setImmediate()
  assert.match(requests[1].at(-1).content,/کانادا/)
  assert.equal((await history()).steering[0].status,'applied')
  assert.equal((await post('steer',owner,body)).status,409)
  const uid=app.store.identify(owner.split('=')[1]).id
  assert.deepEqual(app.memory.list(uid),[])
})
