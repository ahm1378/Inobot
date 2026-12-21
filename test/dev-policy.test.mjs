import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openStore } from '../api/store.mjs'
import { createPolicyEngine } from '../api/dev/policy/acl.mjs'

function makeFixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dev-policy-'))
  const store = openStore(dir)
  for (const id of ['owner1', 'admin2', 'member3', 'outsider4']) {
    store.run('INSERT INTO accounts(id, name) VALUES (?, ?)', id, id)
  }
  store.put('owner1', 'owner', true)
  store.put('admin2', 'admin', true)
  t.after(() => {
    store.db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  return { store, policy: createPolicyEngine(store) }
}

test('T005 / A05: workspace owner and admin cannot read another member private project, run, artifact, snapshot, or account', t => {
  const { policy } = makeFixture(t)
  const ownerP = policy.userPrincipal('owner1')
  const adminP = policy.userPrincipal('admin2')
  const memberP = policy.userPrincipal('member3')

  assert.equal(ownerP.workspaceRole, 'owner')
  assert.equal(adminP.workspaceRole, 'admin')
  assert.equal(memberP.workspaceRole, 'member')

  const memberResources = [
    { kind: 'project', id: 'proj-m3', ownerId: 'member3', projectId: 'proj-m3' },
    { kind: 'run', id: 'run-m3', ownerId: 'member3', projectId: 'proj-m3' },
    { kind: 'snapshot', id: 'snap-m3', ownerId: 'member3', projectId: 'proj-m3' },
    { kind: 'artifact', id: 'art-m3', ownerId: 'member3', projectId: 'proj-m3' },
    { kind: 'evidence', id: 'ev-m3', ownerId: 'member3', projectId: 'proj-m3' },
    { kind: 'account', id: 'acc-m3', ownerId: 'member3' },
  ]

  for (const res of memberResources) {
    const act = res.kind === 'account' ? 'account:use' : `${res.kind}:read`
    assert.equal(policy.authorize(memberP, act, res).allowed, true)
    for (const intruder of [ownerP, adminP]) {
      let thrown
      try {
        policy.authorize(intruder, act, res)
      } catch (err) {
        thrown = err
      }
      assert.ok(thrown, `Expected ${intruder.uid} to be denied on ${res.kind}`)
      assert.equal(thrown.status, 404)
      assert.equal(thrown.code, 'not_found')
    }
  }

  // Non-existent resource lookup returns the exact same 404 shape (no enumeration leak)
  let missingErr, deniedErr
  try {
    policy.authorize(ownerP, 'run:read', { kind: 'run', id: 'nonexistent', ownerId: 'nobody', projectId: 'none' })
  } catch (e) {
    missingErr = e
  }
  try {
    policy.authorize(ownerP, 'run:read', memberResources[1])
  } catch (e) {
    deniedErr = e
  }
  assert.equal(missingErr.status, deniedErr.status)
  assert.equal(missingErr.code, deniedErr.code)
  assert.equal(missingErr.message, deniedErr.message)
})

test('T005 / A05: explicit project roles enforce reader/writer/reviewer/publisher boundaries, live revocation, and never share personal accounts', t => {
  const { policy } = makeFixture(t)
  const memberP = policy.userPrincipal('member3')
  const adminP = policy.userPrincipal('admin2')
  const outsiderP = policy.userPrincipal('outsider4')

  const proj = { kind: 'project', id: 'proj-1', ownerId: 'member3', projectId: 'proj-1' }
  const runRes = { kind: 'run', id: 'run-1', ownerId: 'member3', projectId: 'proj-1' }

  // Grant reviewer role to admin2 explicitly
  policy.grantProjectRole({
    actorUid: 'member3',
    projectId: 'proj-1',
    projectOwnerId: 'member3',
    targetUid: 'admin2',
    role: 'reviewer',
  })
  assert.equal(policy.authorize(adminP, 'run:read', runRes).role, 'reviewer')
  assert.equal(policy.authorize(adminP, 'review:write', runRes).allowed, true)
  // Reviewer cannot approve production delivery or create runs
  assert.throws(() => policy.authorize(adminP, 'delivery:production', runRes), { status: 403, code: 'policy_denied' })
  assert.throws(() => policy.authorize(adminP, 'run:create', proj), { status: 403, code: 'policy_denied' })

  // Even if upgraded to publisher, admin2 cannot publish using member3's personal account!
  policy.grantProjectRole({
    actorUid: 'member3',
    projectId: 'proj-1',
    projectOwnerId: 'member3',
    targetUid: 'admin2',
    role: 'publisher',
  })
  assert.throws(
    () => policy.authorize(adminP, 'delivery:production', { ...runRes, accountOwnerId: 'member3' }),
    { status: 403, code: 'policy_denied' },
  )
  assert.equal(
    policy.authorize(adminP, 'delivery:production', { ...runRes, accountOwnerId: 'admin2' }).allowed,
    true,
  )
  assert.throws(
    () => policy.authorize(adminP, 'account:use', { kind: 'account', id: 'acc-m3', ownerId: 'member3' }),
    { status: 404 },
  )

  // Revocation immediately strips live access back to 404
  policy.revokeProjectRole({
    actorUid: 'member3',
    projectId: 'proj-1',
    projectOwnerId: 'member3',
    targetUid: 'admin2',
  })
  assert.throws(() => policy.authorize(adminP, 'run:read', runRes), { status: 404 })
  assert.throws(() => policy.authorize(outsiderP, 'run:read', runRes), { status: 404 })
  assert.equal(policy.authorize(memberP, 'project:delete', proj).allowed, true)
})

test('T005 / A05: bot, connector, and worker principals are strictly confined to their scoped grant or active epoch lease', t => {
  const { policy } = makeFixture(t)
  const runRes = {
    kind: 'run',
    id: 'run-77',
    ownerId: 'member3',
    projectId: 'proj-77',
    effectType: 'draft_pr',
    activeLease: { executorId: 'exec-cloud-1', stepKey: 'test', epoch: 4 },
  }
  const otherUserRun = {
    kind: 'run',
    id: 'run-88',
    ownerId: 'owner1',
    projectId: 'proj-88',
    activeLease: { executorId: 'exec-cloud-1', stepKey: 'test', epoch: 1 },
  }

  // Bot principal: read-only on explicitly bound project, cannot escalate to write/publish or cross-user read
  const bot = policy.botPrincipal({ uid: 'member3', botId: 'developer', projectIds: ['proj-77'] })
  assert.equal(policy.authorize(bot, 'run:read', runRes).allowed, true)
  assert.throws(() => policy.authorize(bot, 'delivery:production', runRes), { status: 403 })
  assert.throws(() => policy.authorize(bot, 'run:read', otherUserRun), { status: 404 })

  // Connector principal: only pre-authorized effect/trigger on bound project & owner
  const conn = policy.connectorPrincipal({
    ownerId: 'member3',
    connectorId: 'gh-install-1',
    projectIds: ['proj-77'],
    allowedEffects: ['draft_pr'],
  })
  assert.equal(policy.authorize(conn, 'effect:deliver', runRes).allowed, true)
  assert.throws(
    () => policy.authorize(conn, 'effect:deliver', { ...runRes, effectType: 'production_deploy' }),
    { status: 403 },
  )
  assert.throws(() => policy.authorize(conn, 'effect:deliver', otherUserRun), { status: 404 })

  // Worker principal: must match ownerId, executorId, runId, stepKey, AND current epoch; cannot publish
  const activeWorker = policy.workerPrincipal({
    executorId: 'exec-cloud-1',
    ownerId: 'member3',
    runId: 'run-77',
    stepKey: 'test',
    epoch: 4,
  })
  const staleWorker = policy.workerPrincipal({
    executorId: 'exec-cloud-1',
    ownerId: 'member3',
    runId: 'run-77',
    stepKey: 'test',
    epoch: 3,
  })
  assert.equal(policy.authorize(activeWorker, 'worker:checkpoint', runRes).allowed, true)
  assert.throws(() => policy.authorize(activeWorker, 'delivery:branch_pr', runRes), { status: 403 })
  assert.throws(() => policy.authorize(staleWorker, 'worker:checkpoint', runRes), { status: 404 })
  assert.throws(() => policy.authorize(activeWorker, 'worker:checkpoint', otherUserRun), { status: 404 })
})
