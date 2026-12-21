import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { once } from 'node:events'
import { createServer } from 'node:net'
import { createApp } from '../../api/server.mjs'
import { createGoalScopedContext } from '../../api/intelligence/context.mjs'
import { tagPersonalProvenance, guardPersonalDataOutbound } from '../../api/trust.mjs'

async function reservePort() {
  const srv = createServer().listen(0, '127.0.0.1')
  await once(srv, 'listening')
  const port = srv.address().port
  await new Promise(done => srv.close(done))
  return port
}

async function bootAppOnDir(dataDir) {
  const port = await reservePort()
  const origin = `http://127.0.0.1:${port}`
  const app = createApp(
    {
      BASE_URL: origin,
      DATA_DIR: dataDir,
      MASTER_SECRET: 'test_master_secret_for_recall_chat_32chars_ok',
      OPENROUTER_API_KEY: 'sk-or-simulated-recall-key',
      DAILY_LIVE_NETWORK: '0',
      INTELLIGENCE_MODE: 'candidate',
    },
    {
      intelligenceMode: 'candidate',
      allowTestInjection: false,
      dailyLiveNetwork: false,
      complete: async ({ messages }) => {
        const serialized = JSON.stringify(messages)
        const seesCanaryTitle = serialized.includes('پروژه سپهرنگار')
        return {
          role: 'assistant',
          content: seesCanaryTitle
            ? 'طبق حافظهٔ شما، موعد تحویل پروژه سپهرنگار سه‌شنبه ساعت ۱۱ است.'
            : 'در حافظهٔ شما سابقه‌ای دربارهٔ این موضوع ثبت نشده است.',
        }
      },
    },
  )
  app.server.listen(port, '127.0.0.1')
  await once(app.server, 'listening')
  return {
    app,
    origin,
    close: async () => {
      await new Promise(done => app.server.close(done))
      app.store.db.close()
    },
  }
}

test('T045 & T046: Cross-session recall with 20 distractor memories survives process restart, and deletion purges every trace (including titles, caches, and turn context) + blocks provenance exfiltration', async () => {
  // 1. T045: Provenance taint blocks public_search, external_embedding, and cross-account export
  const taintedState = { uid: 'owner-1', messages: [] }
  tagPersonalProvenance(taintedState, { originKind: 'memory', sourceId: 'fact-1' })
  assert.equal(guardPersonalDataOutbound(taintedState, { destinationKind: 'public_search' }).allowed, false)
  assert.equal(guardPersonalDataOutbound(taintedState, { destinationKind: 'external_embedding' }).allowed, false)
  assert.equal(guardPersonalDataOutbound(taintedState, { destinationKind: 'other_account', destinationUid: 'owner-2' }).allowed, false)
  assert.equal(guardPersonalDataOutbound(taintedState, { destinationKind: 'same_owner_private', destinationUid: 'owner-1' }).allowed, true)

  // 2. T046: Real HTTP session 1 -> 20 distractor memories + 1 target memory -> restart -> session 2 recall -> forget -> restart -> zero residue!
  const dataDir = mkdtempSync(join(tmpdir(), 'hamrah-recall-restart-'))
  let instance = await bootAppOnDir(dataDir)
  let cookie = ''

  async function req(origin, method, path, body) {
    const headers = { Origin: origin }
    if (cookie) headers.Cookie = cookie
    if (body !== undefined) headers['Content-Type'] = 'application/json'
    const res = await fetch(`${origin}${path}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    })
    const sc = res.headers.get('set-cookie')
    if (sc) cookie = sc.split(';')[0]
    const txt = await res.text()
    return { status: res.status, data: txt ? JSON.parse(txt) : null }
  }

  try {
    const password = 'RecallTestPassword_998877!'
    const reg = await req(instance.origin, 'POST', '/api/register', {
      name: 'recall_owner',
      password,
      learnPreferences: true,
    })
    assert.equal(reg.status, 200)
    const me1 = await req(instance.origin, 'GET', '/api/me')
    const uid = me1.data.user.id
    const botId = me1.data.bots[0].id

    const ctxScoped = createGoalScopedContext(instance.app.store, {
      memory: instance.app.memory,
      preferences: instance.app.preferences,
    })
    instance.app.preferences.onCascadePurge(u => ctxScoped.invalidateOwnerCache(u))

    // Insert 20 distractor memories across diverse topics
    for (let i = 1; i <= 20; i++) {
      const saveDist = await req(instance.origin, 'POST', '/api/memory', {
        subject: `پرونده فرعی شماره ${i}`,
        subjectType: 'topic',
        predicate: 'وضعیت بایگانی',
        object: `یادداشت آزمایشی مزاحم ردیف ${i}`,
        category: 'fact',
      })
      assert.equal(saveDist.status, 200)
    }

    // Insert 1 target commitment memory
    const saveTarget = await req(instance.origin, 'POST', '/api/memory', {
      subject: 'پروژه سپهرنگار',
      subjectType: 'project',
      predicate: 'موعد تحویل',
      object: 'سه‌شنبه ساعت ۱۱ صبح',
      category: 'commitment',
    })
    assert.equal(saveTarget.status, 200)

    const memList1 = await req(instance.origin, 'GET', '/api/memory?q=' + encodeURIComponent('سپهرنگار'))
    const targetFact = memList1.data.facts.find(f => f.subject.includes('پروژه سپهرنگار'))
    assert.ok(targetFact)
    assert.equal(targetFact.memoryClass, 'commitment')

    // Logout Session 1, shut down server, restart on the same SQLite directory, and login Session 2!
    await req(instance.origin, 'POST', '/api/logout', {})
    await instance.close()
    instance = await bootAppOnDir(dataDir)
    cookie = ''

    const login2 = await req(instance.origin, 'POST', '/api/login', { name: 'recall_owner', password })
    assert.equal(login2.status, 200)

    // Ask about `پروژه سپهرنگار` in Session 2 amidst 20 distractors -> accurately recalled!
    const chatBeforeForget = await req(instance.origin, 'POST', '/api/chat', {
      bot: botId,
      input: 'موعد تحویل پروژه سپهرنگار کی هست؟',
    })
    assert.equal(chatBeforeForget.status, 200)
    let turn1 = null
    for (let i = 0; i < 40; i++) {
      const h = await req(instance.origin, 'GET', `/api/history?bot=${botId}`)
      turn1 = h.data.turns.find(t => t.id === chatBeforeForget.data.id)
      if (turn1?.status === 'done') break
      await new Promise(r => setTimeout(r, 20))
    }
    assert.match(turn1.output, /سه‌شنبه ساعت ۱۱/u)

    // Now FORGET the target memory (`POST /api/memory/forget`), clear chat turns, and restart the server!
    const forgetRes = await req(instance.origin, 'POST', '/api/memory/forget', { id: targetFact.id })
    assert.equal(forgetRes.status, 200)
    await req(instance.origin, 'POST', '/api/clear', { bot: botId })

    await instance.close()
    instance = await bootAppOnDir(dataDir)
    cookie = ''
    await req(instance.origin, 'POST', '/api/login', { name: 'recall_owner', password })

    // Verify ZERO residue in `/api/memory` (not even the title `پروژه سپهرنگار` remains!) and honest no-history in chat!
    const memAfter = await req(instance.origin, 'GET', '/api/memory')
    const serializedMem = JSON.stringify(memAfter.data)
    assert.equal(serializedMem.includes('سپهرنگار'), false, 'Deleted memory title must NOT remain anywhere in /api/memory!')

    const chatAfterForget = await req(instance.origin, 'POST', '/api/chat', {
      bot: botId,
      input: 'موعد تحویل قرارداد جدید چی شد؟',
    })
    let turn2 = null
    for (let i = 0; i < 40; i++) {
      const h = await req(instance.origin, 'GET', `/api/history?bot=${botId}`)
      turn2 = h.data.turns.find(t => t.id === chatAfterForget.data.id)
      if (turn2?.status === 'done') break
      await new Promise(r => setTimeout(r, 20))
    }
    assert.equal(turn2.output.includes('سپهرنگار'), false, 'Deleted memory must never leak into subsequent turns!')
    assert.match(turn2.output, /سابقه‌ای/u)
  } finally {
    await instance.close().catch(() => {})
    rmSync(dataDir, { recursive: true, force: true })
  }
})
