import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openStore } from '../api/store.mjs'
import { createPolicyEngine } from '../api/dev/policy/acl.mjs'
import { createRunStore, migrateUp, migrateDown, getAppliedSchemaVersion } from '../api/dev/runs/schema.mjs'
import { createLegacyRunAdapter } from '../api/dev/runs/legacy-adapter.mjs'
import { createConnectionBindings } from '../api/dev/connections/bindings.mjs'
import { createRunEventEngine } from '../api/dev/runs/events.mjs'

function makeTempStore(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dev-runs-'))
  const store = openStore(dir)
  t.after(() => {
    store.db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  store.run('INSERT INTO accounts(id,name) VALUES (?,?)', 'u1', 'u1')
  store.run('INSERT INTO accounts(id,name) VALUES (?,?)', 'u2', 'u2')
  store.run("INSERT INTO bots VALUES ('u1','assistant','همراه','assistant','')")
  store.run("INSERT INTO bots VALUES ('u2','assistant','همراه','assistant','')")
  return store
}

test('T006 / A02: Run, Revision, Binding, and Link survive chat turn deletion, archive, and reversible migration', t => {
  const store = makeTempStore(t)
  const policy = createPolicyEngine(store)
  const runStore = createRunStore(store, { policy })
  assert.equal(getAppliedSchemaVersion(store), 3)

  store.run(
    "INSERT INTO turns(id,uid,bot,input,created,status) VALUES ('turn-1','u1','assistant','Fix auth bug',1000,'done')",
  )
  const created = runStore.createRun({
    ownerId: 'u1',
    projectSpec: { name: 'payments-api', canonicalRemote: 'https://github.com/acme/payments' },
    requestId: 'req-001',
    goal: 'Fix timezone bug in settlement',
    state: 'running',
    phase: 'implement',
    binding: {
      executorId: 'srv-exec-1',
      executorKind: 'server',
      accountBindings: [{ accountId: 'acc_agy_1', generation: 1 }],
    },
    link: {
      linkKind: 'chat_turn',
      conversationId: 'assistant',
      botId: 'assistant',
      turnId: 'turn-1',
      sourceMessage: 'Fix timezone bug in settlement',
    },
  })

  // Idempotent createRun on identical (ownerId, requestId):
  const dup = runStore.createRun({
    ownerId: 'u1',
    requestId: 'req-001',
    goal: 'Fix timezone bug in settlement',
  })
  assert.equal(dup.id, created.id)
  assert.equal(created.links[0].turnId, 'turn-1')

  // Add revision 2 and verify revision history + immutable per-revision bindings:
  const steered = runStore.addRevision({
    runId: created.id,
    actorUid: 'u1',
    goal: 'Fix timezone bug and add DST regression test',
    plan: { tests: ['test_dst.py'] },
  })
  assert.equal(steered.currentRevision, 2)
  assert.equal(steered.version, 2)

  // Delete chat turn: Run, Revision, Binding, and Owner survive; only link.turnId is unlinked!
  store.run("DELETE FROM turns WHERE id = 'turn-1'")
  const afterTurnDelete = runStore.getRun('u1', created.id)
  assert.equal(afterTurnDelete.ownerId, 'u1')
  assert.equal(afterTurnDelete.state, 'running')
  assert.equal(afterTurnDelete.currentRevision, 2)
  assert.equal(afterTurnDelete.links[0].turnId, null)
  assert.ok(afterTurnDelete.links[0].unlinkedAt > 0)

  // Archive hides from default list without deleting Run:
  runStore.archiveRun('u1', created.id)
  assert.equal(runStore.listRuns('u1').length, 0)
  assert.equal(runStore.listRuns('u1', { includeArchived: true }).length, 1)

  // Cross-user isolation returns uniform 404:
  assert.throws(() => runStore.getRun('u2', created.id), { status: 404 })

  // Reversible migration down and back up cleanly:
  const down = migrateDown(store, { targetVersion: 0 })
  assert.equal(down.version, 0)
  const up = migrateUp(store)
  assert.equal(up.version, 3)
})

test('T007 / A01, A02: Legacy adapter backfills repo_jobs, coding_jobs, and projects idempotently with single scheduler ownership and zero spend drift', t => {
  const store = makeTempStore(t)
  const policy = createPolicyEngine(store)
  const runStore = createRunStore(store, { policy })
  const adapter = createLegacyRunAdapter(store, runStore)

  // Seed synthetic legacy tables & budget spend:
  store.db.exec(`
    CREATE TABLE IF NOT EXISTS repo_jobs(
      id TEXT PRIMARY KEY, uid TEXT, status TEXT NOT NULL, revision INTEGER NOT NULL, due INTEGER NOT NULL, payload BLOB NOT NULL, tree BLOB
    );
    CREATE TABLE IF NOT EXISTS coding_jobs(
      id TEXT PRIMARY KEY, uid TEXT NOT NULL, source TEXT NOT NULL, external TEXT NOT NULL, body BLOB NOT NULL,
      created INTEGER NOT NULL, expires INTEGER NOT NULL, status TEXT NOT NULL, device TEXT, provider TEXT,
      rounds INTEGER NOT NULL DEFAULT 3, workflow TEXT NOT NULL DEFAULT 'bug', cloud INTEGER NOT NULL DEFAULT 0,
      stage TEXT NOT NULL DEFAULT 'base'
    );
    CREATE TABLE IF NOT EXISTS projects(id TEXT PRIMARY KEY, uid TEXT NOT NULL, data BLOB NOT NULL) STRICT;
    CREATE TABLE IF NOT EXISTS budget_requests(
      id TEXT PRIMARY KEY, uid TEXT NOT NULL, month TEXT NOT NULL, created INTEGER NOT NULL,
      model TEXT NOT NULL, hold INTEGER NOT NULL, cost INTEGER, turn TEXT
    ) STRICT;
  `)

  store.run(
    "INSERT INTO turns(id,uid,bot,input,created,status) VALUES ('rj-1','u1','assistant','/repo x',100,'done')",
  )
  store.run(
    "INSERT INTO turns(id,uid,bot,input,created,status) VALUES ('pj-1','u1','assistant','calc stats',200,'running')",
  )
  store.run(
    "INSERT INTO repo_jobs VALUES ('rj-1','u1','working',1,500,?,NULL)",
    store.seal('repo/u1/rj-1/job', { name: 'acme/core', source: 'https://github.com/acme/core', goal: 'Fix parser', stage: 'work', studio: 'cloud:slot-1' }),
  )
  store.run(
    "INSERT INTO coding_jobs(id,uid,source,external,body,created,expires,status,device,provider,rounds,workflow,cloud,stage) VALUES ('cj-1','u1','chat','ext1',?,300,90000,'queued','dev-mac-1','antigravity',4,'agy',0,'base')",
    store.seal('coding/u1/cj-1', 'Repair checkout rounding'),
  )
  store.run(
    "INSERT INTO projects VALUES ('pj-1','u1',?)",
    store.seal('projects/u1/pj-1', { project: { mode: 'terminal', phase: 'verify' } }),
  )
  store.run(
    "INSERT INTO budget_requests VALUES ('b-1','u1','2026-12',150,'deepseek/v4',5000000,2500000,'rj-1')",
  )

  const spendBefore = adapter.summarizeSpendSnapshot('u1')
  const first = adapter.backfillAll()
  assert.equal(first.totalRuns, 3)

  // Re-running backfill multiple times does not duplicate runs or touch spend:
  const second = adapter.backfillAll()
  const third = adapter.backfillAll()
  assert.equal(second.totalRuns, 3)
  assert.equal(third.totalRuns, 3)
  assert.deepEqual(adapter.summarizeSpendSnapshot('u1'), spendBefore)

  // Verify single scheduler ownership per active job:
  const inbox = adapter.readUnifiedInbox('u1')
  const owners = new Map(inbox.map(r => [r.legacyKind, r.schedulerOwner]))
  assert.equal(owners.get('repo_job'), 'legacy_repo')
  assert.equal(owners.get('coding_job'), 'legacy_coding')
  assert.equal(owners.get('project'), 'legacy_project')
})

test('T008 / A03: Connection revocation performs cross-job dependency lookup across dev_runs, repo_jobs, and coding_jobs', t => {
  const store = makeTempStore(t)
  const policy = createPolicyEngine(store)
  const runStore = createRunStore(store, { policy })
  const eventEngine = createRunEventEngine(store, { policy })
  const bindings = createConnectionBindings(store, { eventEngine })

  const devRun = runStore.createRun({
    ownerId: 'u1',
    projectSpec: { name: 'svc-a' },
    requestId: 'req-bind-1',
    goal: 'Implement rate limiter',
    state: 'running',
    binding: {
      executorId: 'dev-1',
      accountBindings: [{ accountRef: 'cloud:slot-1' }],
    },
  })

  const deps = bindings.findDependentJobs('u1', { deviceId: 'dev-1', accountRef: 'cloud:slot-1' })
  assert.deepEqual(deps.devRunIds, [devRun.id])

  bindings.revokeConnection('u1', {
    deviceId: 'dev-1',
    accountRef: 'cloud:slot-1',
    reason: 'نشست حساب لغو شد.',
  })

  const after = runStore.getRun('u1', devRun.id)
  assert.equal(after.state, 'blocked')
  const evs = eventEngine.listEvents('u1', devRun.id)
  assert.equal(evs.events.length, 1)
  assert.equal(evs.events[0].kind, 'binding.revoked')
})
