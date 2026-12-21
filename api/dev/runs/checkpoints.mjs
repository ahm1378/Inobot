// Atomic Two-Phase Checkpoint & Crash-Safe Workspace Recovery (T026 · FR26 · A06).
//
// Invariants (data-model.md §1 & §3):
//   1. "ابتدا بایت و صحت، سپس اشاره‌گر اتمی" — First seals & checksum-verifies all workspace
//      files into the owner-scoped Snapshot Store (`T021`). ONLY after snapshot creation &
//      read-back verification succeed does a single `BEGIN IMMEDIATE` transaction insert
//      `dev_checkpoints` and advance `dev_runs.current_checkpoint_id`.
//   2. If a crash or failure interrupts file writing or happens BEFORE the pointer commit,
//      `dev_runs.current_checkpoint_id` still points to the last healthy verified checkpoint
//      (or the initial pinned base snapshot), so `recoverRunWorkspace()` NEVER resumes from
//      a half-written or unverified snapshot!

import { randomUUID } from 'node:crypto'
import { fail } from '../../store.mjs'
import { migrateUp } from '../runs/schema.mjs'
import { notFoundOrDenied } from '../policy/acl.mjs'

export function createCheckpointManager(
  store,
  { snapshotStore, eventEngine = null, policy = null, now = Date.now } = {},
) {
  const { db, get, all, run } = store
  migrateUp(store, { now })

  db.exec(`
    CREATE TABLE IF NOT EXISTS dev_checkpoints (
      id TEXT PRIMARY KEY,
      run_id TEXT NOT NULL REFERENCES dev_runs(id) ON DELETE CASCADE,
      owner_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      revision INTEGER NOT NULL,
      seq INTEGER NOT NULL,
      stage TEXT NOT NULL,
      snapshot_id TEXT NOT NULL REFERENCES dev_snapshots(id),
      source_digest TEXT NOT NULL,
      env_digest TEXT NOT NULL DEFAULT '',
      test_spec_json TEXT NOT NULL DEFAULT '{}',
      unfinished_json TEXT NOT NULL DEFAULT '[]',
      event_cursor INTEGER NOT NULL DEFAULT 0,
      verified_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      UNIQUE(run_id, seq)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS dev_checkpoints_run ON dev_checkpoints(run_id, seq DESC);
  `)

  function commitCheckpoint({
    ownerId,
    runId,
    revision,
    stage,
    baseSha = '',
    parentSnapshotId = null,
    files, // Map<path, Buffer|string> or object from `sandbox.collectWorkspaceFiles()`
    envDigest = '',
    testSpec = {},
    unfinished = [],
    hooks = null,
  }) {
    if (!ownerId || !runId || !stage || !files) {
      fail(400, 'اطلاعات ثبت Checkpoint ناقص است.')
    }
    const runRow = get('SELECT * FROM dev_runs WHERE id = ? AND owner_id = ?', runId, ownerId)
    if (!runRow) notFoundOrDenied()

    const rev = revision ?? runRow.current_revision
    if (rev !== runRow.current_revision) {
      throw Object.assign(new Error('نسخهٔ اجرا تغییر کرده؛ Checkpoint قدیمی ثبت نمی‌شود.'), {
        status: 409,
        public: true,
        code: 'stale_revision',
      })
    }

    // Phase 1: Seal bytes to disk and verify every blob checksum via `snapshotStore`
    const sealedSnapshot = snapshotStore.createSnapshot({
      ownerId,
      projectId: runRow.project_id,
      parentSnapshotId,
      baseSha,
      files,
    })
    // Re-read & verify manifest + blobs before pointer swap!
    snapshotStore.readVerifiedSnapshotFiles(ownerId, sealedSnapshot.id)

    if (typeof hooks?.afterSnapshotBeforePointer === 'function') {
      hooks.afterSnapshotBeforePointer({ snapshotId: sealedSnapshot.id })
    }

    // Phase 2: Atomic SQLite pointer swap in `BEGIN IMMEDIATE`
    const checkpointId = `chk_${randomUUID().replace(/-/g, '')}`
    const ts = now()
    let checkpointSeq = 0

    db.exec('BEGIN IMMEDIATE')
    try {
      const freshRun = get('SELECT * FROM dev_runs WHERE id = ? AND owner_id = ?', runId, ownerId)
      if (!freshRun || freshRun.current_revision !== rev) {
        throw Object.assign(new Error('نسخهٔ اجرا حین ثبت Checkpoint تغییر کرد.'), {
          status: 409,
          public: true,
          code: 'stale_revision',
        })
      }
      checkpointSeq = Number(
        get('SELECT COALESCE(MAX(seq), 0) + 1 AS s FROM dev_checkpoints WHERE run_id = ?', runId).s,
      )
      const eventCursor = Number(
        get('SELECT COALESCE(MAX(seq), 0) AS s FROM dev_run_events WHERE run_id = ?', runId).s,
      )

      run(
        `INSERT INTO dev_checkpoints(
           id, run_id, owner_id, project_id, revision, seq, stage, snapshot_id,
           source_digest, env_digest, test_spec_json, unfinished_json, event_cursor, verified_at, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        checkpointId,
        runId,
        ownerId,
        freshRun.project_id,
        rev,
        checkpointSeq,
        stage,
        sealedSnapshot.id,
        sealedSnapshot.manifestDigest,
        envDigest,
        JSON.stringify(testSpec),
        JSON.stringify(unfinished),
        eventCursor,
        ts,
        ts,
      )

      run(
        `UPDATE dev_runs
            SET current_checkpoint_id = ?, version = version + 1, updated_at = ?
          WHERE id = ?`,
        checkpointId,
        ts,
        runId,
      )
      db.exec('COMMIT')
    } catch (err) {
      try {
        db.exec('ROLLBACK')
      } catch {}
      throw err
    }

    if (eventEngine) {
      try {
        eventEngine.appendSystemEvent({
          ownerId,
          runId,
          actor: 'checkpoint',
          kind: 'checkpoint.committed',
          body: {
            checkpointId,
            seq: checkpointSeq,
            stage,
            snapshotId: sealedSnapshot.id,
            sourceDigest: sealedSnapshot.manifestDigest,
          },
        })
      } catch {}
    }

    return getCheckpoint(ownerId, checkpointId)
  }

  function getCheckpoint(actorUid, checkpointId) {
    const row = get('SELECT * FROM dev_checkpoints WHERE id = ?', checkpointId)
    if (!row) notFoundOrDenied()
    if (policy) {
      policy.authorize(policy.userPrincipal(actorUid), 'run:read', {
        kind: 'run',
        id: row.run_id,
        ownerId: row.owner_id,
        projectId: row.project_id,
      })
    } else if (row.owner_id !== actorUid) {
      notFoundOrDenied()
    }
    return formatCheckpoint(row)
  }

  function getLatestHealthyCheckpoint(actorUid, runId) {
    const runRow = get('SELECT * FROM dev_runs WHERE id = ?', runId)
    if (!runRow) notFoundOrDenied()
    if (runRow.owner_id !== actorUid) {
      if (policy) {
        policy.authorize(policy.userPrincipal(actorUid), 'run:read', {
          kind: 'run',
          id: runRow.id,
          ownerId: runRow.owner_id,
          projectId: runRow.project_id,
        })
      } else {
        notFoundOrDenied()
      }
    }
    if (!runRow.current_checkpoint_id) return null
    return getCheckpoint(actorUid, runRow.current_checkpoint_id)
  }

  function recoverWorkspaceToSandbox({ actorUid, runId, fallbackSnapshotId = null, sandboxManager, attempt = 1 }) {
    const latest = getLatestHealthyCheckpoint(actorUid, runId)
    const snapshotIdToRestore = latest?.snapshotId || fallbackSnapshotId
    if (!snapshotIdToRestore) {
      fail(422, 'هیچ نسخهٔ سالم یا Snapshot پایه‌ای برای بازیابی محیط یافت نشد.')
    }
    const sandbox = sandboxManager.createDisposableWorkspace({
      ownerId: actorUid,
      runId,
      attempt,
      snapshotStore,
      snapshotId: snapshotIdToRestore,
    })
    return {
      recoveredFromCheckpoint: latest,
      snapshotId: snapshotIdToRestore,
      sandbox,
    }
  }

  function listCheckpoints(actorUid, runId) {
    const runRow = get('SELECT * FROM dev_runs WHERE id = ?', runId)
    if (!runRow || runRow.owner_id !== actorUid) notFoundOrDenied()
    return all('SELECT * FROM dev_checkpoints WHERE run_id = ? ORDER BY seq ASC', runId).map(
      formatCheckpoint,
    )
  }

  function formatCheckpoint(row) {
    if (!row) return null
    return {
      id: row.id,
      runId: row.run_id,
      ownerId: row.owner_id,
      projectId: row.project_id,
      revision: row.revision,
      seq: row.seq,
      stage: row.stage,
      snapshotId: row.snapshot_id,
      sourceDigest: row.source_digest,
      envDigest: row.env_digest,
      testSpec: JSON.parse(row.test_spec_json || '{}'),
      unfinished: JSON.parse(row.unfinished_json || '[]'),
      eventCursor: row.event_cursor,
      verifiedAt: row.verified_at,
      createdAt: row.created_at,
    }
  }

  return {
    commitCheckpoint,
    getCheckpoint,
    getLatestHealthyCheckpoint,
    recoverWorkspaceToSandbox,
    listCheckpoints,
  }
}
