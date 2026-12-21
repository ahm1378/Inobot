import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { readFileSync } from 'node:fs'

const random = size => randomBytes(size).toString('base64url')
const identity = () => ({ name: 'test_' + random(12), password: random(24) })

export async function verify({ origin, base, check }) {
  const url = new URL(origin)
  if (!['http:', 'https:'].includes(url.protocol) || url.origin !== origin ||
      typeof base !== 'string' || !/^\/(?:[A-Za-z0-9_-]+\/)*$/.test(base))
    throw Error('Invalid application address')
  const { cases } = JSON.parse(readFileSync(new URL('./checks.json', import.meta.url), 'utf8'))
  check(Array.isArray(cases) && cases.length > 0 && cases.length <= 4, 'Metric examples supplied')

  async function request(route, cookie, body) {
    const headers = {}
    if (cookie) headers.cookie = cookie
    if (body) Object.assign(headers, { origin, 'content-type': 'application/json' })
    const response = await fetch(origin + base + 'api/' + route, {
      method: body ? 'POST' : 'GET', headers, redirect: 'error', signal: AbortSignal.timeout(12000),
      body: body && JSON.stringify(body),
    })
    const result = await response.json()
    return {
      status: response.status, data: result, ok: response.ok && result.ok === true,
      cookie: response.headers.get('set-cookie')?.split(';')[0],
    }
  }
  const state = async cookie => (await request('state', cookie)).data
  const accounts = []
  async function register() {
    const credentials = identity()
    const result = await request('register', null, credentials)
    if (result.ok) accounts.push({ credentials, cookie: result.cookie })
    check(result.ok && !!result.cookie, 'Registration starts a session')
    return accounts.at(-1)
  }
  async function cleanup({ credentials, cookie }) {
    if (!cookie) cookie = (await request('login', null, credentials)).cookie
    if (!cookie) return false
    return (await request('delete-account', cookie, { password: credentials.password })).ok
  }
  try {
    const guest = await state()
    check(guest.user === null && guest.items.length === 0 && guest.metrics.length === 0, 'Guest state contains no records')
    const owner = await register()
    const duplicate = await request('register', null, owner.credentials)
    check(duplicate.status === 409 && !duplicate.cookie, 'Duplicate registration denied')
    const other = await register()
    const field = guest.spec.fields.find(item => item.type === 'text')?.key
    for (const [index, { data, expected }] of cases.entries()) {
      const saved = await request('save', owner.cookie, { data })
      const id = saved.data.id
      check(saved.ok && typeof id === 'string' && !!id, 'Owner creates a record')
      const snapshot = await state(owner.cookie)
      check(snapshot.items.length === 1 && snapshot.items[0].id === id, 'Exactly one example is stored')
      const metrics = snapshot.metrics
      // The generated domain rounds to eight decimal places. A relative
      // tolerance can hide large currency discrepancies at high totals.
      check(Array.isArray(expected) && metrics.length === expected.length &&
        expected.every((value, i) => Number.isFinite(value) && metrics[i].value === Number(value.toFixed(8))),
        'Calculated metrics match the example')
      if (index === 0) {
        check((await state(other.cookie)).items.length === 0, 'Records are private to each account')
        check((await request('save', other.cookie, { id, data })).status === 404, 'Cross-account update denied')
        check((await request('delete', other.cookie, { id })).status === 404, 'Cross-account delete denied')
        check(!!field, 'Editable text field is present')
        const edited = { ...data, [field]: 'test-' + random(6) }
        const update = await request('save', owner.cookie, { id, data: edited })
        check(update.ok && update.data.id === id, 'Owner can update an existing record')
        const old = owner.cookie
        const logout = await request('logout', old, {})
        if (logout.ok) owner.cookie = null
        check(logout.ok && (await state(old)).user === null, 'Logout revokes the session')
        const denied = await request('login', null, { ...owner.credentials, password: random(24) })
        check(denied.status === 401 && !denied.cookie, 'Wrong password denied')
        const login = await request('login', null, owner.credentials)
        owner.cookie = login.cookie
        check(login.ok && !!login.cookie && login.cookie !== old, 'Login creates a fresh session')
        const restored = await state(owner.cookie)
        check(restored.user?.name === owner.credentials.name && restored.items.length === 1 &&
          restored.items[0].id === id && restored.items[0].data[field] === edited[field], 'Edited record survives login')
      }
      check((await request('delete', owner.cookie, { id })).ok, 'Owner can delete a record')
      check((await state(owner.cookie)).items.length === 0, 'Example removed before the next case')
    }
  } finally {
    // Keep cleanup sequential, since the runtime admits one expensive hash at a time.
    let cleaned = true
    for (const account of accounts) {
      try { if (!await cleanup(account)) cleaned = false }
      catch { cleaned = false }
    }
    if (accounts.length) check(cleaned, 'Temporary accounts removed')
  }
}

if (import.meta.main) {
  const { createApp } = await import('./server.mjs')
  const origin = 'http://127.0.0.1:3013', base = '/verify/'
  const { server } = createApp({ APP_ORIGIN: origin, BASE_PATH: base, DB_PATH: ':memory:' })
  let count = 0
  try {
    server.listen(3013, '127.0.0.1')
    await once(server, 'listening')
    await verify({ origin, base, check(passed, message) {
      if (!passed) throw Error(message)
      count++
    } })
    console.log(count + ' checks passed')
  } finally { server.close() }
}
