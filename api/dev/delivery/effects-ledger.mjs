// External Effect Ledger with `unknown` Reconciliation & Deadline Boundary Guard (T043 · FR17, FR18, FR26 · A16).
//
// Covers external side effects: 'push' | 'draft_pr' | 'deploy' | 'notice'.
//
// Invariants (data-model.md §وضعیت‌های مجاز & §1 Effect/Receipt):
//   1. Unique key `(owner_id, target, logical_key)` persisted in `BEGIN IMMEDIATE` BEFORE calling
//      any external destination!
//   2. If the Run's `deadline` has elapsed (`now() >= runDeadlineMs`), ZERO new effects may transition
//      into `executing` (`409 deadline_expired`).
//   3. If transport drops after dispatch begins, status becomes `unknown` (NEVER auto-retried!).
//      Attempting to execute again while `unknown` throws `409 effect_unknown`.
//   4. Read-only reconciliation (`reconcileEffect`) queries the destination (`inspectRemoteFn`):
//      - Allowed even after `runDeadlineMs` up to `reconcileGraceMs`!
//      - Separately records `remote_completed_at` (when destination executed the action) and
//        `receipt_arrived_at` (when Hamrah received proof).
//      - If the Run already expired (`runRow.state === 'expired'`) when a late receipt arrives,
//        records `late_receipt_json` on the effect WITHOUT reviving the Run or starting new steps!

import { createHash, randomUUID } from 'node:crypto'
import { fail } from '../../store.mjs'
import { migrateUp, TERMINAL_RUN_STATES } from '../runs/schema.mjs'
import { notFoundOrDenied } from '../policy/acl.mjs'

export const EFFECT_TYPES = Object.freeze(['push', 'draft_pr', 'deploy', 'notice'])

function hashObj(obj) {
  return createHash('sha256').update(JSON.stringify(obj || {})).digest('hex')
}

export function createDevEffectLedger(
  store,
  { eventEngine = null, policy = null, reconcileGraceMs = 30 * 60_000, now = Date.now } = {},
) {
  const { db, get, all, run } = store
  migrateUp(store, { now })

  db.exec(`
    CREATE TABLE IF NOT EXISTS dev_effects (
      id TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL,
      run_id TEXT NOT NULL REFERENCES dev_runs(id) ON DELETE CASCADE,
      revision INTEGER NOT NULL,
      effect_type TEXT NOT NULL CHECK(effect_type IN ('push','draft_pr','deploy','notice')),
      target TEXT NOT NULL,
      logical_key TEXT NOT NULL,
      expected_head TEXT,
      approval_digest TEXT,
      status TEXT NOT NULL CHECK(status IN ('planned','executing','unknown','confirmed','rejected','compensated')),
      remote_id TEXT,
      remote_url TEXT,
      response_hash TEXT,
      payload_json TEXT NOT NULL DEFAULT '{}',
      error_message TEXT,
      started_at INTEGER,
      remote_completed_at INTEGER,
      receipt_arrived_at INTEGER,
      late_receipt_json TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      UNIQUE(owner_id, target, logical_key)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS dev_effects_run_status ON dev_effects(run_id, status);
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

  async function executeOrReuseEffect({
    ownerId,
    runId,
    effectType,
    target,
    logicalKey,
    expectedHead = null,
    approvalDigest = null,
    payload = {},
    performRemoteFn, // async ({ effectId, target, logicalKey, expectedHead, payload }) => { remoteId, remoteUrl, remoteCompletedAt?, rawResponse? }
    inspectRemoteFn = null, // optional pre-check before first dispatch
  }) {
    if (!EFFECT_TYPES.includes(effectType)) fail(400, `نوع اثر بیرونی نامعتبر: ${effectType}`)
    if (!ownerId || !runId || !target || !logicalKey) {
      fail(400, 'مشخصات ثبت اثر بیرونی ناقص است.')
    }

    const ts = now()
    const planned = tx(() => {
      const existing = get(
        'SELECT * FROM dev_effects WHERE owner_id = ? AND target = ? AND logical_key = ?',
        ownerId,
        target,
        logicalKey,
      )
      if (existing) {
        if (existing.status === 'confirmed') {
          return { action: 'return_confirmed', row: existing }
        }
        if (existing.status === 'unknown' || existing.status === 'executing') {
          throw Object.assign(
            new Error('نتیجهٔ ارسال قبلی هنوز نامشخص است؛ ارسال تکراری تا تطبیق با مقصد مسدود است.'),
            {
              status: 409,
              public: true,
              code: 'effect_unknown',
              retryable: false,
              effectId: existing.id,
            },
          )
        }
      }

      const runRow = get('SELECT * FROM dev_runs WHERE id = ? AND owner_id = ?', runId, ownerId)
      if (!runRow) notFoundOrDenied()

      if (TERMINAL_RUN_STATES.has(runRow.state)) {
        throw Object.assign(new Error(`اجرا در وضعیت نهایی (${runRow.state}) است و اثر تازه آغاز نمی‌شود.`), {
          status: 409,
          public: true,
          code: 'run_already_terminal',
        })
      }
      if (runRow.deadline && ts >= runRow.deadline) {
        throw Object.assign(new Error('مهلت اجرا به پایان رسیده و آغاز اثر بیرونی تازه ممنوع است.'), {
          status: 409,
          public: true,
          code: 'deadline_expired',
        })
      }

      if (existing) {
        run(
          "UPDATE dev_effects SET status = 'executing', started_at = ?, updated_at = ? WHERE id = ?",
          ts,
          ts,
          existing.id,
        )
        return { action: 'execute', row: get('SELECT * FROM dev_effects WHERE id = ?', existing.id), runRow }
      }

      const id = `eff_${randomUUID().replace(/-/g, '')}`
      run(
        `INSERT INTO dev_effects(
           id, owner_id, run_id, revision, effect_type, target, logical_key,
           expected_head, approval_digest, status, payload_json, started_at, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'executing', ?, ?, ?, ?)`,
        id,
        ownerId,
        runId,
        runRow.current_revision,
        effectType,
        target,
        logicalKey,
        expectedHead,
        approvalDigest,
        JSON.stringify(payload),
        ts,
        ts,
        ts,
      )
      return { action: 'execute', row: get('SELECT * FROM dev_effects WHERE id = ?', id), runRow }
    })

    if (planned.action === 'return_confirmed') {
      return { ...formatEffect(planned.row), replayed: true }
    }

    const effectRow = planned.row

    // Optional pre-dispatch destination read check (contracts/accounts-git.md §Git #6):
    if (typeof inspectRemoteFn === 'function') {
      try {
        const alreadyThere = await inspectRemoteFn({
          effectId: effectRow.id,
          target,
          logicalKey,
          expectedHead,
        })
        if (alreadyThere?.exists) {
          const arrivalTs = now()
          run(
            `UPDATE dev_effects
                SET status = 'confirmed', remote_id = ?, remote_url = ?, response_hash = ?,
                    remote_completed_at = ?, receipt_arrived_at = ?, updated_at = ?
              WHERE id = ?`,
            alreadyThere.remoteId || null,
            alreadyThere.remoteUrl || null,
            hashObj(alreadyThere),
            alreadyThere.remoteCompletedAt || arrivalTs,
            arrivalTs,
            arrivalTs,
            effectRow.id,
          )
          return { ...formatEffect(get('SELECT * FROM dev_effects WHERE id = ?', effectRow.id)), replayed: true }
        }
      } catch {}
    }

    try {
      const remoteRes = await performRemoteFn({
        effectId: effectRow.id,
        target,
        logicalKey,
        expectedHead,
        payload,
      })

      const arrivalTs = now()
      const remoteDoneTs = remoteRes?.remoteCompletedAt || arrivalTs
      run(
        `UPDATE dev_effects
            SET status = 'confirmed',
                remote_id = ?,
                remote_url = ?,
                response_hash = ?,
                remote_completed_at = ?,
                receipt_arrived_at = ?,
                error_message = NULL,
                updated_at = ?
          WHERE id = ?`,
        remoteRes?.remoteId || null,
        remoteRes?.remoteUrl || null,
        hashObj(remoteRes?.rawResponse || remoteRes),
        remoteDoneTs,
        arrivalTs,
        arrivalTs,
        effectRow.id,
      )

      eventEngine?.appendSystemEvent({
        ownerId,
        runId,
        actor: 'effects',
        kind: 'effect.reconciled',
        body: {
          effectId: effectRow.id,
          effectType,
          status: 'confirmed',
          remoteId: remoteRes?.remoteId || null,
          remoteUrl: remoteRes?.remoteUrl || null,
        },
      })

      return { ...formatEffect(get('SELECT * FROM dev_effects WHERE id = ?', effectRow.id)), replayed: false }
    } catch (err) {
      const failTs = now()
      // Definite destination rejection (e.g., 4xx validation / branch protected / non-fast-forward) -> `rejected`
      if (err?.definiteRejection === true) {
        run(
          `UPDATE dev_effects
              SET status = 'rejected', error_message = ?, receipt_arrived_at = ?, updated_at = ?
            WHERE id = ?`,
          String(err.message || err).slice(0, 500),
          failTs,
          failTs,
          effectRow.id,
        )
        throw err
      }

      // Ambiguous transport drop / timeout / 5xx -> `unknown` + transition active Run to `reconciling`!
      tx(() => {
        run(
          `UPDATE dev_effects
              SET status = 'unknown', error_message = ?, updated_at = ?
            WHERE id = ?`,
          String(err?.message || err).slice(0, 500),
          failTs,
          effectRow.id,
        )
        const r = get('SELECT state, deadline FROM dev_runs WHERE id = ?', runId)
        if (r && ['running', 'delivering', 'waiting_external', 'ready'].includes(r.state)) {
          run(
            "UPDATE dev_runs SET state = 'reconciling', version = version + 1, updated_at = ? WHERE id = ?",
            failTs,
            runId,
          )
        }
      })

      eventEngine?.appendSystemEvent({
        ownerId,
        runId,
        actor: 'effects',
        kind: 'effect.unknown',
        body: {
          effectId: effectRow.id,
          effectType,
          target,
          deadlineReached: Boolean(planned.runRow.deadline && failTs >= planned.runRow.deadline),
        },
      })

      throw Object.assign(
        new Error('پاسخ مقصد قطع شد؛ وضعیت اثر unknown ثبت گردید و ارسال تکراری تا تطبیق مسدود است.'),
        {
          status: 409,
          public: true,
          code: 'effect_unknown',
          effectId: effectRow.id,
          cause: err,
        },
      )
    }
  }

  async function reconcileEffect({
    actorUid,
    effectId,
    inspectRemoteFn, // READ-ONLY destination lookup: async ({ effect }) => { outcome: 'confirmed'|'not_found'|'still_unknown', remoteId?, remoteUrl?, remoteCompletedAt? }
  }) {
    const row = get('SELECT * FROM dev_effects WHERE id = ?', effectId)
    if (!row || row.owner_id !== actorUid) notFoundOrDenied()
    if (row.status === 'confirmed') return { ...formatEffect(row), alreadyConfirmed: true }

    const runRow = get('SELECT * FROM dev_runs WHERE id = ?', row.run_id)
    const ts = now()

    // Check deadline + read-only reconciliation window (`data-model.md` §وضعیت‌های مجاز):
    const pastGrace =
      runRow?.deadline && ts > runRow.deadline + reconcileGraceMs

    const inspected = await inspectRemoteFn({ effect: formatEffect(row) })
    const arrivalTs = now()

    if (inspected?.outcome === 'confirmed') {
      const remoteDoneTs = inspected.remoteCompletedAt || row.started_at || arrivalTs
      // If Run ALREADY transitioned to `expired` before this late receipt arrived, attach `late_receipt_json`
      // WITHOUT changing Run terminal state or allowing any new step!
      if (runRow && TERMINAL_RUN_STATES.has(runRow.state)) {
        run(
          `UPDATE dev_effects
              SET status = 'confirmed',
                  remote_id = COALESCE(?, remote_id),
                  remote_url = COALESCE(?, remote_url),
                  remote_completed_at = ?,
                  receipt_arrived_at = ?,
                  late_receipt_json = ?,
                  updated_at = ?
            WHERE id = ?`,
          inspected.remoteId || null,
          inspected.remoteUrl || null,
          remoteDoneTs,
          arrivalTs,
          JSON.stringify({ arrivedAfterTerminalState: runRow.state, remoteDoneTs, arrivalTs }),
          arrivalTs,
          effectId,
        )
        return {
          ...formatEffect(get('SELECT * FROM dev_effects WHERE id = ?', effectId)),
          lateReceiptAttachedToTerminalRun: true,
          runStateUnchanged: runRow.state,
        }
      }

      tx(() => {
        run(
          `UPDATE dev_effects
              SET status = 'confirmed',
                  remote_id = ?,
                  remote_url = ?,
                  response_hash = ?,
                  remote_completed_at = ?,
                  receipt_arrived_at = ?,
                  error_message = NULL,
                  updated_at = ?
            WHERE id = ?`,
          inspected.remoteId || null,
          inspected.remoteUrl || null,
          hashObj(inspected),
          remoteDoneTs,
          arrivalTs,
          arrivalTs,
          effectId,
        )
        if (runRow && runRow.state === 'reconciling') {
          // If deadline passed while reconciling, do NOT start new work; mark completed ONLY if this was the final delivery, else expired!
          const nextRunState =
            runRow.deadline && arrivalTs >= runRow.deadline ? 'completed' : 'waiting_external'
          run(
            'UPDATE dev_runs SET state = ?, version = version + 1, updated_at = ? WHERE id = ?',
            nextRunState,
            arrivalTs,
            runRow.id,
          )
        }
      })

      eventEngine?.appendSystemEvent({
        ownerId: actorUid,
        runId: row.run_id,
        actor: 'reconciler',
        kind: 'effect.reconciled',
        body: {
          effectId,
          status: 'confirmed',
          remoteId: inspected.remoteId || null,
          remoteCompletedAt: remoteDoneTs,
          receiptArrivedAt: arrivalTs,
        },
      })
      return formatEffect(get('SELECT * FROM dev_effects WHERE id = ?', effectId))
    }

    if (inspected?.outcome === 'not_found') {
      run(
        `UPDATE dev_effects
            SET status = 'rejected', error_message = 'verified_absent_at_destination', receipt_arrived_at = ?, updated_at = ?
          WHERE id = ?`,
        arrivalTs,
        arrivalTs,
        effectId,
      )
      if (runRow && runRow.state === 'reconciling') {
        const nextRunState = runRow.deadline && arrivalTs >= runRow.deadline ? 'expired' : 'blocked'
        run(
          'UPDATE dev_runs SET state = ?, version = version + 1, updated_at = ? WHERE id = ?',
          nextRunState,
          arrivalTs,
          runRow.id,
        )
      }
      return formatEffect(get('SELECT * FROM dev_effects WHERE id = ?', effectId))
    }

    // Still ambiguous / unknown: if reconciliation grace expired, keep effect `unknown` and expire Run!
    if (pastGrace && runRow && !TERMINAL_RUN_STATES.has(runRow.state)) {
      run(
        "UPDATE dev_runs SET state = 'expired', version = version + 1, updated_at = ? WHERE id = ?",
        arrivalTs,
        runRow.id,
      )
    }
    return formatEffect(get('SELECT * FROM dev_effects WHERE id = ?', effectId))
  }

  function getEffect(actorUid, effectId) {
    const row = get('SELECT * FROM dev_effects WHERE id = ?', effectId)
    if (!row) notFoundOrDenied()
    if (policy) {
      const runRow = get('SELECT project_id FROM dev_runs WHERE id = ?', row.run_id)
      policy.authorize(policy.userPrincipal(actorUid), 'run:read', {
        kind: 'run',
        id: row.run_id,
        ownerId: row.owner_id,
        projectId: runRow?.project_id,
      })
    } else if (row.owner_id !== actorUid) {
      notFoundOrDenied()
    }
    return formatEffect(row)
  }

  function listRunEffects(actorUid, runId) {
    const runRow = get('SELECT owner_id FROM dev_runs WHERE id = ?', runId)
    if (!runRow || runRow.owner_id !== actorUid) notFoundOrDenied()
    return all('SELECT * FROM dev_effects WHERE run_id = ? ORDER BY created_at ASC', runId).map(
      formatEffect,
    )
  }

  function formatEffect(row) {
    return {
      id: row.id,
      ownerId: row.owner_id,
      runId: row.run_id,
      revision: row.revision,
      effectType: row.effect_type,
      target: row.target,
      logicalKey: row.logical_key,
      expectedHead: row.expected_head,
      approvalDigest: row.approval_digest,
      status: row.status,
      remoteId: row.remote_id,
      remoteUrl: row.remote_url,
      responseHash: row.response_hash,
      payload: JSON.parse(row.payload_json || '{}'),
      errorMessage: row.error_message,
      startedAt: row.started_at,
      remoteCompletedAt: row.remote_completed_at,
      receiptArrivedAt: row.receipt_arrived_at,
      lateReceipt: row.late_receipt_json ? JSON.parse(row.late_receipt_json) : null,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }
  }

  return {
    executeOrReuseEffect,
    reconcileEffect,
    getEffect,
    listRunEffects,
  }
}
