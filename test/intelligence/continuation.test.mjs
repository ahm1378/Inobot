import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { openStore } from '../../api/store.mjs'
import { createTaskDependencyGraph } from '../../api/intelligence/tasks.mjs'
import {
  saveTransactionalCheckpoint,
  loadCheckpoint,
  selectResumableBranches,
} from '../../api/horizon.mjs'
import { createEffectsLedger } from '../../api/effects.mjs'

test('T053: Real child-process restart + simulated clock resumes independent server task while keeping late offline delivery and stale duplicate effects at zero', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'hamrah-continuation-proc-'))
  const masterSecret = 'continuation_test_master_secret_32chars_min_ok'
  const turnId = '22222222-3333-4444-8555-666666666666'
  const t0 = Date.parse('2026-12-21T12:00:00Z')

  // Process 1: Initialize store, commit 1 verified effect, and checkpoint a 2-branch DAG before sudden process exit!
  const worker1Script = `
    import { openStore } from './api/store.mjs';
    import { createEffectsLedger } from './api/effects.mjs';
    import { createTaskDependencyGraph } from './api/intelligence/tasks.mjs';
    import { saveTransactionalCheckpoint } from './api/horizon.mjs';

    const store = openStore(${JSON.stringify(dataDir)}, { MASTER_SECRET: ${JSON.stringify(masterSecret)}, MAX_USERS: '8' });
    store.run("INSERT INTO accounts (id, name, salt, hash) VALUES ('u_cont', 'cont_user', 's', X'00')");
    store.run("INSERT INTO turns (id, uid, bot, input, created, status) VALUES (?, 'u_cont', 'assistant', 'کار سروری و مک', ?, 'running')", ${JSON.stringify(turnId)}, ${t0});

    const effects = createEffectsLedger(store, { now: () => ${t0} });
    await effects.execute({
      uid: 'u_cont',
      ownerKind: 'turn',
      ownerId: ${JSON.stringify(turnId)},
      occurrenceSeq: 1,
      stepKey: 'step_initial_fetch',
      channel: 'desk_write',
      payload: { file: 'stage1.md' }
    }, { perform: async () => ({ saved: 'stage1.md' }) });

    const dag = createTaskDependencyGraph({ ownerUid: 'u_cont', now: () => ${t0} });
    dag.addNode({
      id: 'node_initial',
      ownerUid: 'u_cont',
      goal: 'گام اولیه تأییدشده',
      status: 'verified',
      receiptRef: 'stage1.md',
    });
    dag.addNode({
      id: 'node_mac_late',
      ownerUid: 'u_cont',
      goal: 'ارسال روی مک با مهلت کوتاه',
      requiredDevice: 'mac-personal',
      deadlineAt: ${t0 + 60_000},
      dependsOn: ['node_initial'],
    });
    dag.addNode({
      id: 'node_server_independent',
      ownerUid: 'u_cont',
      goal: 'تکمیل گزارش تحلیلی روی سرور',
      requiredDevice: 'server',
      deadlineAt: ${t0 + 3600_000},
      dependsOn: ['node_initial'],
    });

    saveTransactionalCheckpoint(store, {
      uid: 'u_cont',
      turnId: ${JSON.stringify(turnId)},
      lastVerifiedStepId: 'node_initial',
      receiptRef: 'stage1.md',
      nodes: dag.serializeNodes(),
      now: () => ${t0},
    });
    store.db.close();
  `

  try {
    execFileSync(process.execPath, ['--input-type=module', '-e', worker1Script], {
      cwd: process.cwd(),
      stdio: 'pipe',
    })

    // Process 2 (restarted server 10 minutes later — past `node_mac_late` deadline & with Mac offline):
    const tRestart = t0 + 10 * 60_000
    const store2 = openStore(dataDir, { MASTER_SECRET: masterSecret, MAX_USERS: '8' })
    try {
      const effects2 = createEffectsLedger(store2, { now: () => tRestart })
      const cp = loadCheckpoint(store2, 'u_cont', turnId)
      assert.ok(cp, 'Checkpoint persisted across real OS child-process restart')
      assert.equal(cp.lastVerifiedStepId, 'node_initial')

      // Verify pre-restart step is NEVER re-executed (`replayedReceipt === true`, `commitAttempts === 1`)
      let replayCommits = 0
      const replayCheck = await effects2.execute(
        {
          uid: 'u_cont',
          ownerKind: 'turn',
          ownerId: turnId,
          occurrenceSeq: 1,
          stepKey: 'step_initial_fetch',
          channel: 'desk_write',
          payload: { file: 'stage1.md' },
        },
        {
          perform: async () => {
            replayCommits++
            return { saved: 'duplicate!' }
          },
        },
      )
      assert.equal(replayCheck.replayedReceipt, true)
      assert.equal(replayCommits, 0, 'Zero stale re-execution after process restart!')

      // Select resumable branches at `tRestart`: expired/offline `node_mac_late` is held (`0` late offline deliveries),
      // while independent `node_server_independent` continues cleanly!
      const branches = selectResumableBranches(cp, {
        onlineDevices: new Set(['server']),
        nowMs: tRestart,
      })
      assert.deepEqual(branches.readyNodeIds, ['node_server_independent'])
      const macHeld = branches.heldNodes.find(n => n.id === 'node_mac_late')
      assert.equal(macHeld?.reason, 'deadline_expired')
    } finally {
      store2.db.close()
    }
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
  }
})
