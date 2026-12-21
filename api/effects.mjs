// Durable External Effect Outbox & Recovery State Machine (SQLite-backed).
//
// Every side-effecting external or cross-subsystem action gets a durable row
// committed BEFORE any network/destination I/O begins, with a stable `id` (`effectId`)
// across retries of the same occurrence and a fresh `id` for distinct occurrences.
//
// State machine:
//   planned -> executing -> verified
//                        -> retryable_failed  (explicit temporary upstream rejection before effect, e.g. 429/503)
//                        -> failed            (explicit permanent rejection before effect, e.g. 400/401/403)
//                        -> unknown_delivery  (crash or ambiguous transport loss after dispatch began on a non-inspectable sink)
//
// Recovery rules for an interrupted `executing` row:
//   1. If an `inspectDestination` probe is supplied and confirms the effect is present -> `verified` (no resend).
//   2. If `inspectDestination` confirms the effect is definitely absent -> reset to `planned` and execute with same `id`.
//   3. Otherwise (non-inspectable sink without destination proof) -> transition to `unknown_delivery` and DO NOT resend.

import { createHash, randomUUID } from 'node:crypto'

export const EFFECT_STATES = Object.freeze([
  'planned',
  'executing',
  'verified',
  'retryable_failed',
  'failed',
  'unknown_delivery',
])

export const DEFAULT_EFFECT_BACKOFF_MS = Object.freeze([15_000, 60_000, 300_000, 900_000])

const sha256 = value =>
  createHash('sha256')
    .update(typeof value === 'string' ? value : JSON.stringify(value ?? null))
    .digest('hex')

export function classifyEffectError(error) {
  if (!error) return 'unknown'
  if (error.ambiguous === true) return 'unknown'
  const status = Number(error.status)
  // Explicit HTTP rejection from destination or pre-connect DNS/refused failure: side effect did NOT commit.
  if (error.rejected === true) {
    if ([429, 502, 503, 504].includes(status)) return 'retryable'
    if (status >= 400 && status < 500) return 'permanent'
    return 'retryable'
  }
  const netCode = error.code || error.cause?.code
  if (['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN'].includes(netCode)) return 'retryable'
  if ([400, 401, 403, 404, 409, 422].includes(status)) return 'permanent'
  if ([429, 503].includes(status)) return 'retryable'
  // Note: 502/504 or socket reset/timeout WITHOUT `rejected: true` after POST started is ambiguous!
  return 'unknown'
}

export function createEffectsLedger(store, { now = Date.now, maxRetries = DEFAULT_EFFECT_BACKOFF_MS.length } = {}) {
  const { db, get, all, run } = store

  db.exec(`
    CREATE TABLE IF NOT EXISTS external_effects (
      id TEXT PRIMARY KEY,
      uid TEXT NOT NULL,
      ownerKind TEXT NOT NULL,
      ownerId TEXT NOT NULL,
      occurrenceSeq INTEGER NOT NULL DEFAULT 1,
      stepKey TEXT NOT NULL,
      channel TEXT NOT NULL,
      target TEXT NOT NULL DEFAULT '',
      payloadHash TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('planned','executing','verified','retryable_failed','failed','unknown_delivery')),
      attempts INTEGER NOT NULL DEFAULT 0,
      nextRetryAt INTEGER,
      receipt TEXT,
      lastError TEXT,
      createdAt INTEGER NOT NULL,
      updatedAt INTEGER NOT NULL,
      UNIQUE(uid, ownerKind, ownerId, occurrenceSeq, stepKey, channel)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS effect_by_owner ON external_effects(uid, ownerKind, ownerId, occurrenceSeq);
    CREATE INDEX IF NOT EXISTS effect_by_status ON external_effects(status, nextRetryAt);
  `)
  const effectCols = db.prepare('PRAGMA table_info(external_effects)').all()
  if (!effectCols.some(c => c.name === 'inquiries')) {
    db.exec('ALTER TABLE external_effects ADD COLUMN inquiries INTEGER NOT NULL DEFAULT 0')
  }

  function buildTelemetry(row) {
    return {
      commitAttempts: Number(row?.attempts || 0),
      inquiryCount: Number(row?.inquiries || 0),
    }
  }

  function parseRow(row) {
    if (!row) return null
    return {
      ...row,
      receipt: row.receipt ? JSON.parse(row.receipt) : null,
    }
  }

  function findEffect({ uid, ownerKind, ownerId, occurrenceSeq = 1, stepKey, channel }) {
    return parseRow(
      get(
        `SELECT * FROM external_effects
         WHERE uid=? AND ownerKind=? AND ownerId=? AND occurrenceSeq=? AND stepKey=? AND channel=?`,
        uid,
        ownerKind,
        ownerId,
        occurrenceSeq,
        stepKey,
        channel,
      ),
    )
  }

  function getById(id) {
    return parseRow(get('SELECT * FROM external_effects WHERE id=?', id))
  }

  function listForOwner(uid, ownerKind, ownerId, occurrenceSeq = undefined) {
    const rows =
      occurrenceSeq === undefined
        ? all(
            'SELECT * FROM external_effects WHERE uid=? AND ownerKind=? AND ownerId=? ORDER BY occurrenceSeq, rowid',
            uid,
            ownerKind,
            ownerId,
          )
        : all(
            'SELECT * FROM external_effects WHERE uid=? AND ownerKind=? AND ownerId=? AND occurrenceSeq=? ORDER BY rowid',
            uid,
            ownerKind,
            ownerId,
            occurrenceSeq,
          )
    return rows.map(parseRow)
  }

  // Insert a `planned` effect row (idempotent for the same tuple: returns existing row with stable `id`).
  // Safe to call inside an outer `BEGIN IMMEDIATE` transaction.
  function plan({ uid, ownerKind, ownerId, occurrenceSeq = 1, stepKey, channel, target = '', payload }) {
    const existing = findEffect({ uid, ownerKind, ownerId, occurrenceSeq, stepKey, channel })
    if (existing) return existing
    const id = randomUUID()
    const ts = now()
    const payloadHash = sha256(payload)
    run(
      `INSERT INTO external_effects
        (id, uid, ownerKind, ownerId, occurrenceSeq, stepKey, channel, target, payloadHash, status, attempts, createdAt, updatedAt)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'planned', 0, ?, ?)`,
      id,
      uid,
      ownerKind,
      ownerId,
      occurrenceSeq,
      stepKey,
      channel,
      String(target || ''),
      payloadHash,
      ts,
      ts,
    )
    return getById(id)
  }

  function markVerified(id, receipt = { ok: true }) {
    const ts = now()
    run(
      `UPDATE external_effects
       SET status='verified', receipt=?, nextRetryAt=NULL, lastError=NULL, updatedAt=?
       WHERE id=?`,
      JSON.stringify(receipt ?? { ok: true }),
      ts,
      id,
    )
    return getById(id)
  }

  function markUnknown(id, reason = 'Interrupted after dispatch; destination delivery uncertain.') {
    const ts = now()
    run(
      `UPDATE external_effects
       SET status='unknown_delivery', nextRetryAt=NULL, lastError=?, updatedAt=?
       WHERE id=? AND status='executing'`,
      String(reason).slice(0, 500),
      ts,
      id,
    )
    return getById(id)
  }

  // Reconcile an interrupted `executing` row during startup/turn recovery BEFORE any retry decision.
  async function reconcileInterrupted(effect, { inspectDestination } = {}) {
    const current = getById(effect.id)
    if (!current || current.status !== 'executing') return current
    if (typeof inspectDestination === 'function') {
      try {
        run('UPDATE external_effects SET inquiries = inquiries + 1, updatedAt = ? WHERE id = ?', now(), current.id)
        const probe = await inspectDestination(getById(current.id))
        if (probe?.delivered === true) {
          return markVerified(current.id, probe.receipt ?? { ok: true, reconciled: true })
        }
        if (probe?.delivered === false) {
          const ts = now()
          run(
            `UPDATE external_effects SET status='planned', lastError='Verified absent at destination; safe to execute', updatedAt=? WHERE id=? AND status='executing'`,
            ts,
            current.id,
          )
          return getById(current.id)
        }
      } catch {
        // Inspection itself failed/unreachable -> fall through to conservative unknown_delivery!
      }
    }
    return markUnknown(current.id)
  }

  // Execute or resume an effect safely according to the 4-state durability contract.
  // - `perform({ effectId })`: invokes the external destination
  // - `inspectDestination(effect)`: optional read-only destination check used when recovering an `executing` row
  // - `atomicVerify(effect, markVerifiedFn)`: optional callback to commit internal DB effect + `markVerified` in one transaction
  async function execute(spec, { perform, inspectDestination, atomicVerify } = {}) {
    let row = plan(spec)

    if (row.status === 'verified') {
      return { status: 'verified', effectId: row.id, receipt: row.receipt, replayedReceipt: true, telemetry: buildTelemetry(row) }
    }
    if (row.status === 'unknown_delivery') {
      return { status: 'unknown_delivery', effectId: row.id, error: row.lastError || 'تحویل این اقدام در مقصد نامشخص است.', telemetry: buildTelemetry(row) }
    }
    if (row.status === 'failed') {
      return { status: 'failed', effectId: row.id, error: row.lastError || 'مقصد این درخواست را نپذیرفت.', telemetry: buildTelemetry(row) }
    }

    // If a previous process crashed while `status === 'executing'`, reconcile first — NEVER blindly re-fire!
    if (row.status === 'executing') {
      row = await reconcileInterrupted(row, { inspectDestination })
      if (row.status === 'verified') {
        return { status: 'verified', effectId: row.id, receipt: row.receipt, reconciled: true, telemetry: buildTelemetry(row) }
      }
      if (row.status === 'unknown_delivery') {
        return { status: 'unknown_delivery', effectId: row.id, error: row.lastError, telemetry: buildTelemetry(row) }
      }
    }

    // Atomic atomicVerify path for purely local-SQLite transactional effects (e.g. inserting internal chat alert turn + receipt together)
    if (typeof atomicVerify === 'function') {
      const ts = now()
      db.exec('BEGIN IMMEDIATE')
      try {
        const fresh = getById(row.id)
        if (fresh.status === 'verified') {
          db.exec('COMMIT')
          return { status: 'verified', effectId: fresh.id, receipt: fresh.receipt, replayedReceipt: true }
        }
        const receipt = atomicVerify(fresh)
        run(
          `UPDATE external_effects
           SET status='verified', attempts=attempts+1, receipt=?, nextRetryAt=NULL, lastError=NULL, updatedAt=?
           WHERE id=?`,
          JSON.stringify(receipt ?? { ok: true }),
          ts,
          row.id,
        )
        db.exec('COMMIT')
        return { status: 'verified', effectId: row.id, receipt }
      } catch (err) {
        db.exec('ROLLBACK')
        throw err
      }
    }

    // Durable pre-dispatch claim: transition `planned | retryable_failed -> executing` BEFORE calling destination!
    const tsBegin = now()
    const claimed = run(
      `UPDATE external_effects
       SET status='executing', attempts=attempts+1, updatedAt=?
       WHERE id=? AND status IN ('planned','retryable_failed')`,
      tsBegin,
      row.id,
    )
    if (!claimed.changes) {
      const latest = getById(row.id)
      if (latest?.status === 'verified') return { status: 'verified', effectId: latest.id, receipt: latest.receipt, replayedReceipt: true }
      return { status: latest?.status || 'unknown_delivery', effectId: row.id, error: latest?.lastError }
    }
    row = getById(row.id)

    try {
      const receipt = await perform({ effectId: row.id, attempt: row.attempts })
      const verified = markVerified(row.id, receipt)
      return { status: 'verified', effectId: verified.id, receipt: verified.receipt, telemetry: buildTelemetry(verified) }
    } catch (error) {
      const kind = classifyEffectError(error)
      const tsErr = now()
      const errMsg = String(error?.message || 'External action failed').slice(0, 500)

      if (kind === 'retryable' && row.attempts <= maxRetries) {
        const delayMs = DEFAULT_EFFECT_BACKOFF_MS[Math.min(row.attempts - 1, DEFAULT_EFFECT_BACKOFF_MS.length - 1)]
        const nextRetryAt = tsErr + delayMs
        run(
          `UPDATE external_effects
           SET status='retryable_failed', nextRetryAt=?, lastError=?, updatedAt=?
           WHERE id=?`,
          nextRetryAt,
          errMsg,
          tsErr,
          row.id,
        )
        return { status: 'retryable_failed', effectId: row.id, nextRetryAt, attempts: row.attempts, telemetry: buildTelemetry(getById(row.id)), error: errMsg, cause: error }
      }

      if (kind === 'retryable' || kind === 'permanent') {
        // Definite rejection (either permanent 4xx or retry cap exhausted): side effect did NOT occur, mark `failed`.
        run(
          `UPDATE external_effects
           SET status='failed', nextRetryAt=NULL, lastError=?, updatedAt=?
           WHERE id=?`,
          errMsg,
          tsErr,
          row.id,
        )
        return { status: 'failed', effectId: row.id, attempts: row.attempts, telemetry: buildTelemetry(getById(row.id)), error: errMsg, cause: error }
      }

      // Ambiguous transport drop after dispatch began -> inspect destination if possible, else halt at `unknown_delivery`!
      const reconciled = await reconcileInterrupted(row, { inspectDestination })
      if (reconciled?.status === 'verified') {
        return { status: 'verified', effectId: reconciled.id, receipt: reconciled.receipt, reconciled: true, telemetry: buildTelemetry(reconciled) }
      }
      const latestRow = getById(row.id)
      return { status: 'unknown_delivery', effectId: row.id, attempts: row.attempts, telemetry: buildTelemetry(latestRow), error: errMsg, cause: error }
    }
  }

  return {
    plan,
    findEffect,
    getById,
    listForOwner,
    markVerified,
    markUnknown,
    reconcileInterrupted,
    execute,
  }
}
