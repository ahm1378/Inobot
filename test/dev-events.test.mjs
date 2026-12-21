import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openStore } from '../api/store.mjs'
import { createPolicyEngine } from '../api/dev/policy/acl.mjs'
import { createRunStore } from '../api/dev/runs/schema.mjs'
import { createRunEventEngine } from '../api/dev/runs/events.mjs'

function makeFixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dev-events-'))
  const store = openStore(dir)
  t.after(() => {
    store.db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  store.run('INSERT INTO accounts(id,name) VALUES (?,?)', 'u1', 'u1')
  const policy = createPolicyEngine(store)
  const runStore = createRunStore(store, { policy })
  const events = createRunEventEngine(store, { policy })
  const run = runStore.createRun({
    ownerId: 'u1',
    projectSpec: { name: 'ledger-core' },
    requestId: 'create-run-1',
    goal: 'Add idempotency receipts',
    state: 'draft',
  })
  return { store, runStore, events, run }
}

test('T010 / A06: crash before commit, crash after commit, and duplicate delivery produce exactly one logical transition and one seq', async t => {
  const { runStore, events, run } = makeFixture(t)

  // 1. Crash BEFORE commit rolls back version, state, events, outbox, and receipt:
  assert.throws(
    () =>
      events.applyCommand({
        actorUid: 'u1',
        runId: run.id,
        requestId: 'cmd-preflight-1',
        expectedVersion: 1,
        command: 'start_preflight',
        nextState: 'preflight',
        eventBody: { note: 'checking snapshot', secret: 'sk-' + '0'.repeat(20) },
        hooks: {
          beforeCommit() {
            throw new Error('simulated_power_loss_before_commit')
          },
        },
      }),
    /simulated_power_loss_before_commit/,
  )

  assert.equal(runStore.getRun('u1', run.id).state, 'draft')
  assert.equal(runStore.getRun('u1', run.id).version, 1)
  assert.equal(events.listEvents('u1', run.id).events.length, 0)

  // 2. Crash AFTER commit commits once, and client retry with same requestId replays exact receipt & seq=1:
  assert.throws(
    () =>
      events.applyCommand({
        actorUid: 'u1',
        runId: run.id,
        requestId: 'cmd-preflight-1',
        expectedVersion: 1,
        command: 'start_preflight',
        nextState: 'preflight',
        eventBody: { note: 'bearer Bearer secret_tok_abc', rawSource: 'should_be_dropped' },
        hooks: {
          afterCommit() {
            throw new Error('simulated_socket_drop_after_commit')
          },
        },
      }),
    /simulated_socket_drop_after_commit/,
  )

  const replayed = events.applyCommand({
    actorUid: 'u1',
    runId: run.id,
    requestId: 'cmd-preflight-1',
    expectedVersion: 1,
    command: 'start_preflight',
    nextState: 'preflight',
    eventBody: { note: 'bearer Bearer secret_tok_abc', rawSource: 'should_be_dropped' },
  })
  assert.equal(replayed.replayed, true)
  assert.equal(replayed.seq, 1)
  assert.equal(replayed.version, 2)
  assert.equal(runStore.getRun('u1', run.id).state, 'preflight')

  // 3. Reusing same requestId with DIFFERENT payload throws 409 idempotency_conflict:
  assert.throws(
    () =>
      events.applyCommand({
        actorUid: 'u1',
        runId: run.id,
        requestId: 'cmd-preflight-1',
        expectedVersion: 1,
        command: 'cancel',
        nextState: 'cancelled',
      }),
    err => err.status === 409 && err.code === 'idempotency_conflict',
  )

  // 4. Stale expectedVersion throws 409 version_conflict:
  assert.throws(
    () =>
      events.applyCommand({
        actorUid: 'u1',
        runId: run.id,
        requestId: 'cmd-queue-stale',
        expectedVersion: 1,
        command: 'queue',
        nextState: 'queued',
      }),
    err => err.status === 409 && err.code === 'version_conflict',
  )

  // 5. Event payload sanitization redacted Bearer token and stripped rawSource, and outbox drains once:
  const stream = events.listEvents('u1', run.id)
  assert.equal(stream.events.length, 1)
  assert.equal(stream.events[0].seq, 1)
  assert.equal(stream.events[0].body.rawSource, undefined)
  assert.match(stream.events[0].body.note, /\[REDACTED\]/)

  const delivered = []
  const drain1 = await events.drainOutbox(async item => delivered.push(item))
  const drain2 = await events.drainOutbox(async item => delivered.push(item))
  assert.equal(drain1.delivered, 1)
  assert.equal(drain2.delivered, 0)
  assert.equal(delivered.length, 1)
})
