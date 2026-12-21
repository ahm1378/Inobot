import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { once } from 'node:events'
import { createServer } from 'node:net'
import { randomUUID } from 'node:crypto'
import { createApp } from '../api/server.mjs'

async function freePort() {
  const s = createServer()
  s.listen(0, '127.0.0.1')
  await once(s, 'listening')
  const port = s.address().port
  await new Promise(r => s.close(r))
  return port
}

test('T017 / A06, A08: /api/dev/v1 enforces Idempotency-Key & If-Match, replays duplicate commands without spawning a second run, recovers SSE cursor with Last-Event-ID & gap reset, and isolates users', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'dev-http-'))
  const port = await freePort()
  const base = `http://127.0.0.1:${port}`
  const app = createApp(
    { DATA_DIR: dir, BASE_URL: base },
    {
      devAutoRun: false,
      devProfileProbes: {
        antigravity: async () => ({
          transport: { socketUp: true, busy: false, capabilities: ['code_edit', 'plan', 'review'] },
          identity: { authenticated: true, rawSubject: 'u1@server.agy', scopes: ['repo_agent'] },
        }),
      },
      complete: async () => {
        throw new Error('paid_model_must_not_be_called_on_status_or_api_tests')
      },
    },
  )
  app.server.listen(port, '127.0.0.1')
  await once(app.server, 'listening')
  t.after(async () => {
    await new Promise(r => app.server.close(r))
    app.store.db.close()
    rmSync(dir, { recursive: true, force: true })
  })

  // Unauthenticated request gets 401 auth_required JSON envelope:
  const unauthRes = await fetch(`${base}/api/dev/v1/runs`)
  assert.equal(unauthRes.status, 401)
  assert.equal((await unauthRes.json()).code, 'auth_required')

  function makeSession() {
    let cookie = ''
    return async (path, { method = 'GET', body = null, headers = {} } = {}) => {
      const res = await fetch(`${base}${path}`, {
        method,
        headers: {
          origin: base,
          cookie,
          ...(body ? { 'content-type': 'application/json' } : {}),
          ...headers,
        },
        body: body ? JSON.stringify(body) : undefined,
      })
      if (res.headers.get('set-cookie')) {
        cookie = res.headers.get('set-cookie').split(';')[0]
      }
      const text = await res.text()
      let data = null
      try {
        data = JSON.parse(text)
      } catch {}
      return { status: res.status, headers: res.headers, text, data }
    }
  }

  const user1 = makeSession()
  const user2 = makeSession()
  await user1('/api/register', { method: 'POST', body: { name: 'DevOwner', password: randomUUID() } })
  const invite = await user1('/api/invite', { method: 'POST', body: { role: 'member' } })
  const inviteCode = new URL(invite.data.url).hash.replace(/^#invite=/, '')
  await user2('/api/register', { method: 'POST', body: { name: 'DevMember', password: randomUUID(), code: inviteCode } })

  // Missing Idempotency-Key on POST /api/dev/v1/projects fails with 400 missing_idempotency_key:
  const missingIdem = await user1('/api/dev/v1/projects', {
    method: 'POST',
    body: { name: 'billing-core' },
  })
  assert.equal(missingIdem.status, 400)
  assert.equal(missingIdem.data.code, 'missing_idempotency_key')

  // Create project, snapshot source, and server connection profile:
  const projRes = await user1('/api/dev/v1/projects', {
    method: 'POST',
    headers: { 'Idempotency-Key': 'idem-proj-1' },
    body: { name: 'billing-core', canonical_remote: 'https://github.com/acme/billing-core' },
  })
  assert.equal(projRes.status, 201)
  const projectId = projRes.data.id

  const srcRes = await user1(`/api/dev/v1/projects/${projectId}/sources`, {
    method: 'POST',
    headers: { 'Idempotency-Key': 'idem-src-1' },
    body: { files: { 'index.js': 'export const ok = true;\n' }, base_sha: 'a'.repeat(40) },
  })
  assert.equal(srcRes.status, 200)
  const snapshotId = srcRes.data.snapshot.id

  const connRes = await user1('/api/dev/v1/connections', {
    method: 'POST',
    headers: { 'Idempotency-Key': 'idem-conn-1' },
    body: { provider: 'antigravity', executor_scope: 'server' },
  })
  assert.equal(connRes.status, 201)
  const profileId = connRes.data.profile.id

  // Duplicate POST /api/dev/v1/runs with identical Idempotency-Key creates ONLY ONE Run:
  const runBody = {
    project: projectId,
    goal: 'درخواست تکراری نباید سفارش دوم بسازد',
    source: { snapshot: snapshotId },
    account_refs: { coding: profileId },
    target: 'hamrah_cloud',
    limits: { usd_nano: 100_000_000, model_calls: 20, wall_seconds: 86_400, cpu_seconds: 1200 },
    delivery: 'patch',
  }
  const runCreate1 = await user1('/api/dev/v1/runs', {
    method: 'POST',
    headers: { 'Idempotency-Key': 'idem-run-create-1' },
    body: runBody,
  })
  const runCreate2 = await user1('/api/dev/v1/runs', {
    method: 'POST',
    headers: { 'Idempotency-Key': 'idem-run-create-1' },
    body: runBody,
  })
  assert.equal(runCreate1.status, 201)
  assert.equal(runCreate1.data.id, runCreate2.data.id)
  const runId = runCreate1.data.id

  // Cross-user isolation: user2 gets 404 on user1's run:
  const crossRead = await user2(`/api/dev/v1/runs/${runId}`)
  assert.equal(crossRead.status, 404)
  assert.equal(crossRead.data.code, 'not_found')

  // Approve StartCard -> transitions to queued + emits handover.confirmed:
  const approvalId = runCreate1.data.pending_approval.id
  const grantDigest = runCreate1.data.pending_approval.grantDigest
  const approved = await user1(`/api/dev/v1/approvals/${approvalId}/decide`, {
    method: 'POST',
    headers: { 'Idempotency-Key': 'idem-approve-1' },
    body: { decision: 'approve', grant_hash: grantDigest, revision: 1 },
  })
  assert.equal(approved.status, 200)
  assert.equal(approved.data.state, 'queued')
  assert.equal(approved.data.preflight.readiness, 'independent')

  // Duplicate pause command with same Idempotency-Key runs once; stale If-Match fails 409:
  const pause1 = await user1(`/api/dev/v1/runs/${runId}/commands`, {
    method: 'POST',
    headers: { 'Idempotency-Key': 'idem-pause-1', 'If-Match': String(approved.data.version) },
    body: { kind: 'pause' },
  })
  const pauseDup = await user1(`/api/dev/v1/runs/${runId}/commands`, {
    method: 'POST',
    headers: { 'Idempotency-Key': 'idem-pause-1', 'If-Match': String(approved.data.version) },
    body: { kind: 'pause' },
  })
  assert.equal(pause1.status, 200)
  assert.equal(pauseDup.status, 200)
  assert.equal(pause1.data.version, pauseDup.data.version)

  const staleResume = await user1(`/api/dev/v1/runs/${runId}/commands`, {
    method: 'POST',
    headers: { 'Idempotency-Key': 'idem-resume-stale', 'If-Match': '1' },
    body: { kind: 'resume' },
  })
  assert.equal(staleResume.status, 409)
  assert.equal(staleResume.data.code, 'version_conflict')

  // SSE stream with Last-Event-ID=1 replays only seq > 1; out-of-range Last-Event-ID=999 emits cursor.reset!
  const sseReplay = await user1(`/api/dev/v1/runs/${runId}/events?stream=1&once=1`, {
    headers: { Accept: 'text/event-stream', 'Last-Event-ID': '1' },
  })
  assert.equal(sseReplay.status, 200)
  assert.match(sseReplay.headers.get('content-type'), /text\/event-stream/)
  assert.doesNotMatch(sseReplay.text, /\nid: 1\n/)
  assert.match(sseReplay.text, /id: 2\n/)

  const sseGap = await user1(`/api/dev/v1/runs/${runId}/events?stream=1&once=1`, {
    headers: { Accept: 'text/event-stream', 'Last-Event-ID': '999' },
  })
  assert.match(sseGap.text, /event: cursor\.reset\n/)

  // Zero-dollar status query via POST /api/dev/v1/intents ("چی شد؟"):
  const statusIntent = await user1('/api/dev/v1/intents', {
    method: 'POST',
    body: { text: 'چی شد؟' },
  })
  assert.equal(statusIntent.status, 200)
  assert.equal(statusIntent.data.status_summary.zeroCost, true)
  assert.equal(statusIntent.data.status_summary.runId, runId)
})
