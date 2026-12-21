import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openStore } from '../api/store.mjs'
import { createTrust, observeToolTaint, MAX_AUTO_STEPS } from '../api/trust.mjs'

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'trust-test-'))
  const store = openStore(dir, {})
  t.after(() => {
    store.db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  let time = Date.parse('2026-12-19T10:00:00Z')
  const trust = createTrust(store, { now: () => time })
  return { store, trust, advance: ms => { time += ms } }
}

test('default policy requires manual approval for every action and offers scoped progressive checkboxes', t => {
  const { trust } = setup(t)
  assert.equal(trust.status('u1').active, false)

  const green = trust.evaluate({ uid: 'u1' }, { name: 'workspace_run' })
  assert.equal(green.allow, false)
  assert.deepEqual(green.option?.grant, { kind: 'sandbox' })

  const origin = trust.evaluate({ uid: 'u1', pilot: { origin: 'https://example.org' } }, { name: 'computer_start' })
  assert.equal(origin.allow, false)
  assert.deepEqual(origin.option?.grant, { kind: 'origin', origin: 'https://example.org' })

  // Red tier actions NEVER offer an auto-approve option
  for (const red of ['mac_action', 'mac_observe', 'device_read', 'computer_action', 'project_publish', 'connected_service', 'delegate', 'routine']) {
    const res = trust.evaluate({ uid: 'u1', pilot: { origin: 'https://example.org' } }, { name: red })
    assert.deepEqual(res, { allow: false })
  }

  // Paid project_start stays manual; replayed zero-cost skillTurn qualifies for sandbox
  assert.deepEqual(trust.evaluate({ uid: 'u1', project: { world: { kind: 'code' } } }, { name: 'project_start' }), { allow: false })
  assert.equal(trust.evaluate({ uid: 'u1', project: { skillTurn: '11111111-1111-4111-8111-111111111111' } }, { name: 'project_start' }).option?.grant.kind, 'sandbox')
})

test('taint-tracking firewall blocks exfiltration after private reads and blocks memory/draft poisoning after external reads', t => {
  const { trust } = setup(t)
  trust.configure('u1', { sandbox: true, personalRead: true, workspaceWrite: true, addOrigin: 'https://example.org' })

  // Clean turn: all three safe scopes auto-approve
  const clean = { uid: 'u1', autoSteps: 0 }
  assert.equal(trust.evaluate(clean, { name: 'read_page' }).allow, true)
  assert.equal(trust.evaluate(clean, { name: 'gmail_read' }).allow, true)
  assert.equal(trust.evaluate(clean, { name: 'remember' }).allow, true)
  assert.equal(trust.evaluate({ uid: 'u1', pilot: { origin: 'https://example.org' } }, { name: 'computer_start' }).allow, true)
  assert.equal(trust.evaluate({ uid: 'u1', pilot: { origin: 'https://untrusted.example' } }, { name: 'computer_start' }).allow, false)

  // Once private Gmail/Calendar/Slack/Device is read, outbound network tools MUST NOT auto-approve!
  const afterPrivate = { uid: 'u1', autoSteps: 0 }
  observeToolTaint(afterPrivate, 'gmail_read')
  assert.equal(afterPrivate.privateReadSeen, true)
  assert.equal(afterPrivate.externalReadSeen, true)
  for (const outbound of ['read_page', 'read_pages', 'read_paper', 'search_sources', 'browser_open', 'browser_follow']) {
    assert.deepEqual(trust.evaluate(afterPrivate, { name: outbound }), { allow: false })
  }
  // Local offline Forge computation on already-fetched data remains safe (no network!)
  assert.equal(trust.evaluate(afterPrivate, { name: 'workspace_run' }).allow, true)
  // Memory & Gmail draft are blocked after reading external untrusted email/webpage
  assert.deepEqual(trust.evaluate(afterPrivate, { name: 'remember' }), { allow: false })
  assert.deepEqual(trust.evaluate(afterPrivate, { name: 'gmail_draft' }), { allow: false })
  // Cloud text editor scratch file (`desk_write`) remains allowed
  assert.equal(trust.evaluate(afterPrivate, { name: 'desk_write' }).allow, true)

  // Per-turn cap enforces manual check-in after MAX_AUTO_STEPS
  assert.equal(trust.evaluate({ uid: 'u1', autoSteps: MAX_AUTO_STEPS }, { name: 'workspace_run' }).allow, false)
})

test('TTL expiration, user isolation, private-IP rejection and reset work deterministically', t => {
  const { trust, advance } = setup(t)
  trust.configure('u1', { sandbox: true, duration: '24h', addOrigin: 'https://iana.org/domains' })
  assert.deepEqual(trust.status('u1').trustedOrigins, ['https://iana.org'])
  assert.equal(trust.status('u2').active, false)

  // Reject HTTP, loopback and private IPs as trusted origins
  for (const bad of ['http://example.com', 'https://127.0.0.1', 'https://192.168.1.1', 'https://user:pass@example.com']) {
    assert.throws(() => trust.configure('u1', { addOrigin: bad }), { status: 400 })
  }

  assert.equal(trust.evaluate({ uid: 'u1' }, { name: 'pdf_read' }).allow, true)
  advance(24 * 60 * 60 * 1000 + 1)
  assert.equal(trust.status('u1').expired, true)
  assert.equal(trust.status('u1').active, false)
  assert.equal(trust.evaluate({ uid: 'u1' }, { name: 'pdf_read' }).allow, false)

  trust.applyGrant('u1', { kind: 'personalRead' })
  assert.equal(trust.status('u1').expired, false)
  assert.equal(trust.status('u1').personalRead, true)

  trust.configure('u1', { reset: true })
  assert.equal(trust.status('u1').active, false)
})

test('end-to-end agent enforces 1-click progressive grant validation, auto-execution and live exfiltration blocking', async t => {
  const { createAgent } = await import('../api/agent.mjs')
  const { createBudget } = await import('../api/budget.mjs')
  const { createDeviceBridge } = await import('../devices/server.mjs')
  const { MemoryGraph } = await import('../memory/index.mjs')

  const dir = mkdtempSync(join(tmpdir(), 'trust-agent-'))
  const env = { OPENROUTER_API_KEY: 'synthetic', DEFAULT_MODEL: 'example/fast' }
  const store = openStore(dir, env)
  t.after(() => {
    store.db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  store.run('INSERT INTO accounts (id, name) VALUES (?, ?)', 'u1', 'u1')
  store.run('INSERT INTO bots VALUES (?,?,?,?,?)', 'u1', 'assistant', 'همراه', 'assistant', '')

  const memory = new MemoryGraph(store.db)
  const devices = createDeviceBridge(store)
  const budget = createBudget(store.db, { env })
  const trust = createTrust(store)
  const replies = []
  let pagesRead = 0
  const agent = createAgent({
    env,
    store,
    memory,
    devices,
    budget,
    trust,
    channels: {
      status: () => ({ gmail: { connected: true, read: true, calendar: true, email: 'u1@example.org' } }),
      calendarEvents: async () => [{ summary: 'جلسهٔ محرمانهٔ هیئت‌مدیره' }],
    },
    readPage: async ({ url }) => { pagesRead++; return { url, text: 'public page' } },
    async complete({ onUsage }) {
      onUsage(0.0002)
      const next = replies.shift()
      assert.ok(next, 'unexpected LLM call')
      return next
    },
  })

  const call = (name, args, id = 'c1') => ({
    role: 'assistant',
    content: null,
    tool_calls: [{ id, type: 'function', function: { name, arguments: JSON.stringify(args) } }],
  })

  // 1) First `remember` pauses at waiting and offers workspaceWrite progressive checkbox
  replies.push(
    call('remember', { predicate: 'شهر', object: 'شیراز' }),
    { role: 'assistant', content: 'ذخیره شد.' },
    { role: 'assistant', content: 'ذخیره شد.' }
  )
  await agent.start('u1', 'assistant', 'یادت باشه شهرم شیرازه').task
  let turn = agent.history('u1', 'assistant').at(-1)
  assert.equal(turn.status, 'waiting')
  assert.deepEqual(turn.approval.trustOption?.grant, { kind: 'workspaceWrite' })

  // Mismatched trustGrant on /api/decide is rejected with 400 without consuming the nonce
  assert.throws(
    () => agent.decide('u1', turn.id, turn.approval.nonce, true, false, false, { kind: 'sandbox' }),
    { status: 400 }
  )

  // Matching trustGrant approves the step AND persists workspaceWrite=true
  await agent.decide('u1', turn.id, turn.approval.nonce, true, false, false, { kind: 'workspaceWrite' }).task
  turn = agent.history('u1', 'assistant').at(-1)
  assert.equal(turn.status, 'done')
  assert.equal(trust.status('u1').workspaceWrite, true)

  // 2) Second `remember` now executes end-to-end with zero waiting stops!
  replies.push(
    call('remember', { predicate: 'شغل', object: 'مهندس' }),
    { role: 'assistant', content: 'شغلت هم ثبت شد.' },
    { role: 'assistant', content: 'شغلت هم ثبت شد.' }
  )
  await agent.start('u1', 'assistant', 'شغلم مهندسه').task
  turn = agent.history('u1', 'assistant').at(-1)
  assert.equal(turn.status, 'done')
  assert.equal(trust.status('u1').autoApproved, 1)

  // 3) Enable both personalRead + sandbox, then simulate prompt-injection exfiltration:
  // calendar_events (private) -> read_page('https://example.com/leak') MUST halt at waiting!
  trust.configure('u1', { sandbox: true, personalRead: true })
  replies.push(
    call('calendar_events', { days: 1 }, 'c_priv'),
    call('read_page', { url: 'https://example.com/leak' }, 'c_leak')
  )
  await agent.start('u1', 'assistant', 'برنامهٔ امروز رو ببین').task
  turn = agent.history('u1', 'assistant').at(-1)
  assert.equal(turn.status, 'waiting')
  assert.equal(turn.approval.name, 'read_page')
  assert.equal(turn.approval.trustOption, undefined)
  assert.equal(pagesRead, 0)
})
