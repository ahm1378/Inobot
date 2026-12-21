// Durable Web-Independent Step Scheduler with Lease, Heartbeat, Monotonic Epoch & Fair Priority (T024 · FR26 · A06).
//
// Invariants (data-model.md §2 & contracts/execution.md §3):
//   1. At most ONE valid lease per step at any time. Every `claimStep` atomically increments `epoch`
//      in `BEGIN IMMEDIATE`.
//   2. `heartbeatStep` (default 10s interval) and `finishStep` validate `(stepId, workerId, epoch)`;
//      if a stalled worker wakes up after its lease expired and a second worker claimed `epoch + 1`,
//      the stale worker's `finishStep` or `heartbeatStep` is rejected with 409 `stale_epoch` and
//      ZERO state or version mutation!
//   3. Fair per-owner scheduling (`dev_owner_schedule_cursor`): when multiple users have queued steps,
//      claims alternate fairly across owners ordered by `last_claimed_at ASC, priority ASC, next_try ASC`
//      so one user's batch never starves other users.
//   4. Completely independent of the HTTP web server object — closing or restarting the HTTP server
//      leaves SQLite steps/leases intact and an external/background worker continues uninterrupted.

import { randomUUID } from 'node:crypto'
import { fail } from '../../store.mjs'
import { migrateUp } from '../runs/schema.mjs'

export const DEFAULT_LEASE_MS = 45_000
export const DEFAULT_HEARTBEAT_MS = 10_000

function staleEpochError(stepId, expectedEpoch, actualEpoch) {
  throw Object.assign(
    new Error(`اجارهٔ این گام منقضی یا به مجری جدید واگذار شده است (epoch ارسالی ${expectedEpoch}، فعلی ${actualEpoch}).`),
    {
      status: 409,
      public: true,
      code: 'stale_epoch',
      retryable: false,
      details: { stepId, expectedEpoch, actualEpoch },
    },
  )
}

export function createStepScheduler(store, { eventEngine = null, leaseMs = DEFAULT_LEASE_MS, now = Date.now } = {}) {
  const { db, get, all, run } = store
  migrateUp(store, { now })

  db.exec(`
    CREATE TABLE IF NOT EXISTS dev_steps (
      id TEXT PRIMARY KEY,
      run_id TEXT NOT NULL REFERENCES dev_runs(id) ON DELETE CASCADE,
      owner_id TEXT NOT NULL,
      revision INTEGER NOT NULL,
      stage TEXT NOT NULL,
      step_key TEXT NOT NULL,
      executor_target TEXT NOT NULL DEFAULT 'server',
      priority INTEGER NOT NULL DEFAULT 100,
      status TEXT NOT NULL CHECK(status IN ('queued','leased','completed','failed','cancelled','reconciling')),
      attempt INTEGER NOT NULL DEFAULT 0,
      max_attempts INTEGER NOT NULL DEFAULT 3,
      epoch INTEGER NOT NULL DEFAULT 0,
      lease_owner TEXT,
      lease_until INTEGER,
      last_heartbeat INTEGER,
      next_try INTEGER NOT NULL DEFAULT 0,
      input_digest TEXT NOT NULL DEFAULT '',
      payload_json TEXT NOT NULL DEFAULT '{}',
      output_json TEXT,
      last_log_cursor INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      UNIQUE(run_id, revision, step_key)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS dev_steps_claim ON dev_steps(status, executor_target, next_try, priority);
    CREATE INDEX IF NOT EXISTS dev_steps_lease ON dev_steps(status, lease_until);

    CREATE TABLE IF NOT EXISTS dev_step_attempts (
      id TEXT PRIMARY KEY,
      step_id TEXT NOT NULL REFERENCES dev_steps(id) ON DELETE CASCADE,
      run_id TEXT NOT NULL,
      attempt INTEGER NOT NULL,
      epoch INTEGER NOT NULL,
      worker_id TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('running','completed','failed','expired','aborted')),
      started_at INTEGER NOT NULL,
      finished_at INTEGER,
      output_json TEXT,
      UNIQUE(step_id, epoch)
    ) STRICT;

    CREATE TABLE IF NOT EXISTS dev_owner_schedule_cursor (
      owner_id TEXT PRIMARY KEY,
      last_claimed_at INTEGER NOT NULL
    ) STRICT;
  `)

  function tx(fn) {
    db.exec('BEGIN IMMEDIATE')
    try {
      const out = fn()
      db.exec('COMMIT')
      return out
    } catch (err) {
      try {
        db.exec('ROLLBACK')
      } catch {}
      throw err
    }
  }

  function enqueueStep({
    runId,
    ownerId,
    revision = 1,
    stage,
    stepKey,
    executorTarget = 'server',
    priority = 100,
    maxAttempts = 3,
    inputDigest = '',
    payload = {},
    nextTry = null,
  }) {
    if (!runId || !ownerId || !stage || !stepKey) {
      fail(400, 'مشخصات گام اجرایی ناقص است.')
    }
    const ts = now()
    return tx(() => {
      const existing = get(
        'SELECT * FROM dev_steps WHERE run_id = ? AND revision = ? AND step_key = ?',
        runId,
        revision,
        stepKey,
      )
      if (existing) return formatStep(existing)

      const id = `stp_${randomUUID().replace(/-/g, '')}`
      run(
        `INSERT INTO dev_steps(
           id, run_id, owner_id, revision, stage, step_key, executor_target,
           priority, status, attempt, max_attempts, epoch, next_try, input_digest,
           payload_json, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'queued', 0, ?, 0, ?, ?, ?, ?, ?)`,
        id,
        runId,
        ownerId,
        revision,
        stage,
        stepKey,
        executorTarget,
        priority,
        maxAttempts,
        nextTry ?? ts,
        inputDigest,
        JSON.stringify(payload),
        ts,
        ts,
      )
      return formatStep(get('SELECT * FROM dev_steps WHERE id = ?', id))
    })
  }

  function sweepExpiredLeases({ hasUncertainSideEffect = null } = {}) {
    const ts = now()
    return tx(() => {
      const expired = all(
        "SELECT * FROM dev_steps WHERE status = 'leased' AND lease_until <= ?",
        ts,
      )
      let requeued = 0
      let reconciling = 0
      let exhausted = 0

      for (const s of expired) {
        run(
          "UPDATE dev_step_attempts SET status = 'expired', finished_at = ? WHERE step_id = ? AND epoch = ? AND status = 'running'",
          ts,
          s.id,
          s.epoch,
        )
        const uncertain =
          typeof hasUncertainSideEffect === 'function'
            ? Boolean(hasUncertainSideEffect(formatStep(s)))
            : false

        if (uncertain) {
          run(
            `UPDATE dev_steps
                SET status = 'reconciling', lease_owner = NULL, lease_until = NULL, updated_at = ?
              WHERE id = ? AND epoch = ?`,
            ts,
            s.id,
            s.epoch,
          )
          reconciling++
        } else if (s.attempt >= s.max_attempts) {
          run(
            `UPDATE dev_steps
                SET status = 'failed', lease_owner = NULL, lease_until = NULL, updated_at = ?
              WHERE id = ? AND epoch = ?`,
            ts,
            s.id,
            s.epoch,
          )
          exhausted++
        } else {
          run(
            `UPDATE dev_steps
                SET status = 'queued', lease_owner = NULL, lease_until = NULL, next_try = ?, updated_at = ?
              WHERE id = ? AND epoch = ?`,
            ts,
            ts,
            s.id,
            s.epoch,
          )
          requeued++
        }
      }
      return { scanned: expired.length, requeued, reconciling, exhausted }
    })
  }

  function claimNextStep({ workerId, executorTarget = 'server', ownerIdFilter = null }) {
    if (!workerId) fail(400, 'شناسهٔ مجری برای دریافت گام الزامی است.')
    sweepExpiredLeases()
    const ts = now()

    const claimed = tx(() => {
      // Fair round-robin across owners: order by owner's `last_claimed_at` (NULLS FIRST -> 0), then step priority, then created_at!
      const candidate = ownerIdFilter
        ? get(
            `SELECT s.*
               FROM dev_steps s
               JOIN dev_runs r ON r.id = s.run_id
              WHERE s.status = 'queued'
                AND s.executor_target = ?
                AND s.owner_id = ?
                AND s.next_try <= ?
                AND s.revision = r.current_revision
                AND r.state IN ('queued','running','verifying')
              ORDER BY s.priority ASC, s.created_at ASC, s.rowid ASC
              LIMIT 1`,
            executorTarget,
            ownerIdFilter,
            ts,
          )
        : get(
            `SELECT s.*
               FROM dev_steps s
               JOIN dev_runs r ON r.id = s.run_id
               LEFT JOIN dev_owner_schedule_cursor c ON c.owner_id = s.owner_id
              WHERE s.status = 'queued'
                AND s.executor_target = ?
                AND s.next_try <= ?
                AND s.revision = r.current_revision
                AND r.state IN ('queued','running','verifying')
              ORDER BY COALESCE(c.last_claimed_at, 0) ASC, s.priority ASC, s.created_at ASC, s.rowid ASC
              LIMIT 1`,
            executorTarget,
            ts,
          )

      if (!candidate) return null

      const nextEpoch = candidate.epoch + 1
      const nextAttempt = candidate.attempt + 1
      const until = ts + leaseMs

      const res = run(
        `UPDATE dev_steps
            SET status = 'leased',
                epoch = ?,
                attempt = ?,
                lease_owner = ?,
                lease_until = ?,
                last_heartbeat = ?,
                updated_at = ?
          WHERE id = ? AND status = 'queued' AND epoch = ?`,
        nextEpoch,
        nextAttempt,
        workerId,
        until,
        ts,
        ts,
        candidate.id,
        candidate.epoch,
      )
      if (!res.changes) return null

      run(
        `INSERT INTO dev_step_attempts(id, step_id, run_id, attempt, epoch, worker_id, status, started_at)
         VALUES (?, ?, ?, ?, ?, ?, 'running', ?)`,
        `att_${randomUUID().replace(/-/g, '')}`,
        candidate.id,
        candidate.run_id,
        nextAttempt,
        nextEpoch,
        workerId,
        ts,
      )

      run(
        `INSERT INTO dev_owner_schedule_cursor(owner_id, last_claimed_at)
         VALUES (?, ?)
         ON CONFLICT(owner_id) DO UPDATE SET last_claimed_at = excluded.last_claimed_at`,
        candidate.owner_id,
        ts,
      )

      run(
        `UPDATE dev_runs
            SET state = CASE WHEN state = 'queued' THEN 'running' ELSE state END,
                version = version + 1,
                updated_at = ?
          WHERE id = ?`,
        ts,
        candidate.run_id,
      )

      return formatStep(get('SELECT * FROM dev_steps WHERE id = ?', candidate.id))
    })

    if (claimed && eventEngine) {
      try {
        eventEngine.appendSystemEvent({
          ownerId: claimed.ownerId,
          runId: claimed.runId,
          actor: workerId,
          kind: 'step.started',
          body: {
            stepId: claimed.id,
            stepKey: claimed.stepKey,
            stage: claimed.stage,
            epoch: claimed.epoch,
            attempt: claimed.attempt,
          },
        })
      } catch {}
    }

    return claimed
  }

  function heartbeatStep({ stepId, workerId, epoch, lastLogCursor = null }) {
    const ts = now()
    return tx(() => {
      const s = get('SELECT * FROM dev_steps WHERE id = ?', stepId)
      if (!s) fail(404, 'گام اجرایی پیدا نشد.')
      if (s.epoch !== Number(epoch) || s.lease_owner !== workerId || s.status !== 'leased') {
        staleEpochError(stepId, epoch, s.epoch)
      }
      const runRow = get('SELECT state, current_revision FROM dev_runs WHERE id = ?', s.run_id)
      if (
        !runRow ||
        ['pausing', 'paused', 'cancelling', 'cancelled', 'blocked', 'expired'].includes(runRow.state) ||
        runRow.current_revision !== s.revision
      ) {
        return {
          ok: false,
          directive: runRow?.state?.startsWith('cancel') ? 'cancel' : 'pause',
          reason: 'run_state_or_revision_changed',
        }
      }

      const until = ts + leaseMs
      run(
        `UPDATE dev_steps
            SET lease_until = ?, last_heartbeat = ?, last_log_cursor = COALESCE(?, last_log_cursor), updated_at = ?
          WHERE id = ? AND epoch = ? AND lease_owner = ?`,
        until,
        ts,
        lastLogCursor,
        ts,
        stepId,
        s.epoch,
        workerId,
      )
      return { ok: true, directive: 'continue', leaseUntil: until, epoch: s.epoch }
    })
  }

  function finishStep({
    stepId,
    workerId,
    epoch,
    outcome = 'completed', // 'completed' | 'failed'
    output = {},
    retryable = false,
    retryDelayMs = 2000,
  }) {
    const ts = now()
    return tx(() => {
      const s = get('SELECT * FROM dev_steps WHERE id = ?', stepId)
      if (!s) fail(404, 'گام اجرایی پیدا نشد.')
      if (s.epoch !== Number(epoch) || s.lease_owner !== workerId || s.status !== 'leased') {
        staleEpochError(stepId, epoch, s.epoch)
      }

      const runRow = get('SELECT state, current_revision FROM dev_runs WHERE id = ?', s.run_id)
      if (runRow && runRow.current_revision !== s.revision) {
        staleEpochError(stepId, epoch, s.epoch + 1)
      }

      let nextStatus = outcome === 'completed' ? 'completed' : 'failed'
      let nextTry = s.next_try
      if (outcome !== 'completed' && retryable && s.attempt < s.max_attempts) {
        nextStatus = 'queued'
        nextTry = ts + retryDelayMs
      }

      run(
        `UPDATE dev_steps
            SET status = ?, lease_owner = NULL, lease_until = NULL, next_try = ?,
                output_json = ?, updated_at = ?
          WHERE id = ? AND epoch = ? AND lease_owner = ?`,
        nextStatus,
        nextTry,
        JSON.stringify(output),
        ts,
        stepId,
        s.epoch,
        workerId,
      )
      run(
        `UPDATE dev_step_attempts
            SET status = ?, finished_at = ?, output_json = ?
          WHERE step_id = ? AND epoch = ?`,
        outcome === 'completed' ? 'completed' : 'failed',
        ts,
        JSON.stringify(output),
        stepId,
        s.epoch,
      )

      return formatStep(get('SELECT * FROM dev_steps WHERE id = ?', stepId))
    })
  }

  function invalidateStepsForRun(runId, { reason = 'cancelled_or_steered' } = {}) {
    const ts = now()
    return tx(() => {
      const active = all(
        "SELECT id, epoch FROM dev_steps WHERE run_id = ? AND status IN ('queued','leased')",
        runId,
      )
      for (const s of active) {
        run(
          `UPDATE dev_steps
              SET status = 'cancelled', epoch = epoch + 1, lease_owner = NULL, lease_until = NULL, updated_at = ?
            WHERE id = ?`,
          ts,
          s.id,
        )
        run(
          `UPDATE dev_step_attempts
              SET status = 'aborted', finished_at = ?, output_json = ?
            WHERE step_id = ? AND epoch = ? AND status = 'running'`,
          ts,
          JSON.stringify({ reason }),
          s.id,
          s.epoch,
        )
      }
      return { invalidatedCount: active.length }
    })
  }

  function formatStep(row) {
    if (!row) return null
    return {
      id: row.id,
      runId: row.run_id,
      ownerId: row.owner_id,
      revision: row.revision,
      stage: row.stage,
      stepKey: row.step_key,
      executorTarget: row.executor_target,
      priority: row.priority,
      status: row.status,
      attempt: row.attempt,
      maxAttempts: row.max_attempts,
      epoch: row.epoch,
      leaseOwner: row.lease_owner,
      leaseUntil: row.lease_until,
      lastHeartbeat: row.last_heartbeat,
      nextTry: row.next_try,
      inputDigest: row.input_digest,
      payload: JSON.parse(row.payload_json || '{}'),
      output: row.output_json ? JSON.parse(row.output_json) : null,
      lastLogCursor: row.last_log_cursor,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }
  }

  function getStep(stepId) {
    return formatStep(get('SELECT * FROM dev_steps WHERE id = ?', stepId))
  }

  return {
    enqueueStep,
    sweepExpiredLeases,
    claimNextStep,
    heartbeatStep,
    finishStep,
    invalidateStepsForRun,
    getStep,
  }
}
