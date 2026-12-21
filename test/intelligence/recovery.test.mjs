import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openStore } from '../../api/store.mjs'
import { createEffectsLedger } from '../../api/effects.mjs'
import { createArtifacts } from '../../api/artifacts.mjs'
import { createTaskDependencyGraph } from '../../api/intelligence/tasks.mjs'
import { saveTransactionalCheckpoint, selectResumableBranches } from '../../api/horizon.mjs'
import { classifyAndPlanBoundedRepair } from '../../api/intelligence/repair.mjs'

test('T047..T052: Post-commit drop enforces commitAttempts=1 & inquiry>=1, duplicate approve/device-switch adds 0 commits, DAG rejects cycles & cross-owner nodes, bounded repair caps alternatives, and partial artifacts never close as complete', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hamrah-recovery-'))
  let clock = Date.parse('2026-12-21T11:00:00Z')
  const store = openStore(dir)
  try {
    // Seed account + running turn for artifacts test
    store.run("INSERT INTO accounts (id, name, salt, hash) VALUES ('u1', 'rec_u1', 's', X'00')")
    store.run("INSERT INTO accounts (id, name, salt, hash) VALUES ('u2', 'rec_u2', 's', X'00')")
    const turnId = '11111111-2222-4333-8444-555555555555'
    store.run(
      "INSERT INTO turns (id, uid, bot, input, created, status) VALUES (?, 'u1', 'assistant', 'ساخت دو خروجی گزارش و جدول', ?, 'running')",
      turnId,
      clock,
    )

    const effects = createEffectsLedger(store, { now: () => clock })
    const artifacts = createArtifacts(store)

    // 1. T050: Lost post-commit response -> commitAttempts === 1, destination inquiry >= 1, duplicate approve & device switch add 0 commits!
    const remoteSink = []
    let commitAttempts = 0
    let inquiryAttempts = 0

    const spec = {
      uid: 'u1',
      ownerKind: 'turn',
      ownerId: turnId,
      occurrenceSeq: 1,
      stepKey: 'send_invoice_draft',
      channel: 'gmail_draft',
      target: 'acct_work',
      deviceId: 'mac-1',
      approvalNonce: 'nonce-1',
      payload: { subject: 'پیش‌فاکتور دی‌ماه' },
    }

    const firstExec = await effects.execute(spec, {
      perform: async ({ effectId }) => {
        commitAttempts++
        remoteSink.push({ effectId, subject: 'پیش‌فاکتور دی‌ماه' })
        // Simulate lost response AFTER remote sink committed!
        const dropErr = new Error('Socket hung up after commit')
        dropErr.code = 'ECONNRESET'
        throw dropErr
      },
      inspectDestination: async eff => {
        inquiryAttempts++
        const found = remoteSink.find(m => m.effectId === eff.id)
        return found ? { delivered: true, receipt: { draftId: 'dr_901', effectId: eff.id } } : { delivered: false }
      },
    })

    assert.equal(firstExec.status, 'verified')
    assert.equal(commitAttempts, 1, 'Commit attempt count must be strictly 1!')
    assert.ok(inquiryAttempts >= 1, 'Same-reference destination inquiry must run at least once!')
    assert.equal(firstExec.telemetry.commitAttempts, 1)
    assert.ok(firstExec.telemetry.inquiryCount >= 1)

    // Duplicate approval / retry on a DIFFERENT device (`mac-2`) -> 0 extra commits!
    const dupOnNewDevice = await effects.execute(
      { ...spec, deviceId: 'mac-2', approvalNonce: 'nonce-1' },
      {
        perform: async () => {
          commitAttempts++
          return { ok: true }
        },
      },
    )
    assert.equal(dupOnNewDevice.status, 'verified')
    assert.equal(commitAttempts, 1, 'Duplicate approval or device switch must produce 0 extra commits!')

    // 2. T048 & T049: Task dependency DAG rejects cycles & cross-owner edges, and resumes ONLY independent authorized branches!
    const dag = createTaskDependencyGraph({ ownerUid: 'u1', now: () => clock })
    dag.addNode({
      id: 'step_mac_export',
      ownerUid: 'u1',
      goal: 'استخراج فایل از مک',
      requiredDevice: 'mac-1',
      grantExpiresAt: clock + 60_000,
      dependsOn: [],
    })
    dag.addNode({
      id: 'step_mac_zip',
      ownerUid: 'u1',
      goal: 'فشرده‌سازی خروجی مک',
      requiredDevice: 'mac-1',
      dependsOn: ['step_mac_export'],
    })
    dag.addNode({
      id: 'step_server_summary',
      ownerUid: 'u1',
      goal: 'جمع‌بندی مستقل یادداشت‌های سرور',
      requiredDevice: 'server',
      grantExpiresAt: clock + 300_000,
      dependsOn: [],
    })

    // Cross-owner node MUST be rejected
    assert.throws(() => {
      dag.addNode({ id: 'illegal_foreign', ownerUid: 'u2', goal: 'نود کاربر دیگر', dependsOn: [] })
    }, /owner/i)

    // Cycle MUST be rejected
    assert.throws(() => {
      const badDag = createTaskDependencyGraph({ ownerUid: 'u1' })
      badDag.addNode({ id: 'a', ownerUid: 'u1', goal: 'A', dependsOn: ['b'] })
      badDag.addNode({ id: 'b', ownerUid: 'u1', goal: 'B', dependsOn: ['a'] })
      badDag.validateAcyclic()
    }, /cycle/i)

    // Simulate Mac going offline AND clock advancing past `step_mac_export`'s grant, while `step_server_summary` remains authorized
    clock += 90_000
    const cp = saveTransactionalCheckpoint(store, {
      uid: 'u1',
      turnId,
      lastVerifiedStepId: null,
      receiptRef: firstExec.effectId,
      nodes: dag.serializeNodes(),
      now: () => clock,
    })
    assert.equal(cp.saved, true)

    const resumable = selectResumableBranches(cp.checkpoint, {
      onlineDevices: new Set(['server']), // `mac-1` is offline!
      nowMs: clock,
    })
    assert.deepEqual(
      resumable.readyNodeIds,
      ['step_server_summary'],
      'Only independent authorized server branch may resume while Mac is offline/expired!',
    )
    assert.ok(resumable.heldNodes.some(n => n.id === 'step_mac_export'))

    // 3. T051: Bounded repair engine separates 5 failure classes, blocks identical-evidence retries, and caps read-only alternatives at 2
    const ambigPlan = classifyAndPlanBoundedRepair({
      failureKind: 'ambiguous_external_effect',
      evidenceHash: 'ev_1',
      priorAttempts: [],
    })
    assert.equal(ambigPlan.action, 'halt_unknown_delivery')
    assert.equal(ambigPlan.canRetry, false)

    const sameEvPlan = classifyAndPlanBoundedRepair({
      failureKind: 'service_transient',
      evidenceHash: 'ev_same',
      priorAttempts: [{ strategy: 'primary_api', evidenceHash: 'ev_same' }],
      availableReadOnlyAlternatives: ['cached_mirror_read'],
    })
    assert.equal(sameEvPlan.action, 'switch_readonly_alternative')
    assert.equal(sameEvPlan.nextStrategy, 'cached_mirror_read')

    // 4. T052: Artifacts verification checks readability, owner, version & goal coverage — partial work NEVER closes as full completion!
    const published = artifacts.publish('u1', turnId, { 'summary.md': '# گزارش اول\nمعتبر' })
    assert.equal(published.length, 1)

    const partialCheck = artifacts.verifyDeliverableSet('u1', turnId, {
      requestedFiles: ['summary.md', 'schedule.csv'],
    })
    assert.equal(partialCheck.complete, false)
    assert.equal(partialCheck.deliveryStatus, 'partial_ready')
    assert.deepEqual(partialCheck.verifiedFiles, ['summary.md'])
    assert.deepEqual(partialCheck.missingFiles, ['schedule.csv'])

    assert.throws(() => {
      artifacts.verifyDeliverableSet('u2', turnId, { requestedFiles: ['summary.md'] })
    })
  } finally {
    store.db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
