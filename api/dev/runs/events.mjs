// Atomic Versioned Run Command, RunEvent & Transactional Outbox Engine (T010 · FR26 · A06).
//
// Guarantees:
//   1. Every mutating command carries `(ownerId, requestId, expectedVersion)`.
//   2. Re-sending the exact same `(ownerId, requestId)` with identical `payloadHash` returns
//      the cached logical response without bumping `version` or appending a second `seq`.
//   3. Re-using `requestId` with a different payload throws 409 (`idempotency_conflict`).
//   4. Mismatched `expectedVersion` throws 409 (`version_conflict`).
//   5. State transition, `version + 1`, `dev_run_events(run_id, seq)`, `dev_outbox`, and
//      `dev_command_receipts` commit in a single `BEGIN IMMEDIATE` SQLite transaction.

import { createHash, randomUUID } from 'node:crypto'
import { fail } from '../../store.mjs'
import { assertValidRunTransition, migrateUp } from './schema.mjs'
import { notFoundOrDenied } from '../policy/acl.mjs'

const SECRET_RE =
  /-----BEGIN [^\n]*PRIVATE KEY|\b(?:sk-[\w-]{15,}|gh[pousr]_[A-Za-z0-9_]{20,}|AKIA[A-Z\d]{16}|Bearer\s+\S+|AIza[\w-]{25,})/g

const FORBIDDEN_RAW_KEYS = new Set([
  'rawSource',
  'rawLog',
  'secret',
  'token',
  'password',
  'cookie',
  'authorization',
  'privateKey',
])

function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  const keys = Object.keys(value)
    .filter(k => value[k] !== undefined)
    .sort()
  return `{${keys.map(k => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`
}

export function hashPayload(payload) {
  return createHash('sha256').update(canonicalJson(payload)).digest('hex')
}

export function sanitizeEventBody(body) {
  if (!body || typeof body !== 'object') return {}
  const clean = {}
  for (const [k, v] of Object.entries(body)) {
    if (FORBIDDEN_RAW_KEYS.has(k)) continue
    if (typeof v === 'string') {
      clean[k] = v.slice(0, 1024).replace(SECRET_RE, '[REDACTED]')
    } else if (typeof v === 'number' || typeof v === 'boolean' || v === null) {
      clean[k] = v
    } else if (Array.isArray(v)) {
      clean[k] = v.slice(0, 50).map(item =>
        typeof item === 'string'
          ? item.slice(0, 256).replace(SECRET_RE, '[REDACTED]')
          : typeof item === 'object' && item !== null
            ? sanitizeEventBody(item)
            : item,
      )
    } else if (typeof v === 'object') {
      clean[k] = sanitizeEventBody(v)
    }
  }
  return clean
}

function conflictError(code, message) {
  throw Object.assign(new Error(message), {
    status: 409,
    public: true,
    code,
    retryable: false,
  })
}

export function createRunEventEngine(store, { policy, now = Date.now } = {}) {
  const { db, get, all, run } = store
  migrateUp(store, { now })

  function authorizeRun(actorUid, runRow, action = 'run:read') {
    if (!runRow) notFoundOrDenied()
    if (policy) {
      policy.authorize(policy.userPrincipal(actorUid), action, {
        kind: 'run',
        id: runRow.id,
        ownerId: runRow.owner_id,
        projectId: runRow.project_id,
      })
    } else if (runRow.owner_id !== actorUid) {
      notFoundOrDenied()
    }
  }

  function applyCommand({
    actorUid,
    runId,
    requestId,
    expectedVersion,
    command,
    nextState,
    nextPhase,
    nextOutcome,
    nextDeliveryState,
    checkpointId,
    eventKind,
    eventBody = {},
    outboxChannels = ['sse'],
    mutateInTx = null,
    hooks = null,
  }) {
    if (!actorUid || !runId || !requestId || !command) {
      fail(400, 'شناسهٔ فرمان، اجرا و درخواست الزامی است.')
    }
    const payloadDigest = hashPayload({
      runId,
      command,
      expectedVersion: expectedVersion ?? null,
      nextState: nextState ?? null,
      nextPhase: nextPhase ?? null,
      nextOutcome: nextOutcome ?? null,
      nextDeliveryState: nextDeliveryState ?? null,
      checkpointId: checkpointId ?? null,
      eventKind: eventKind || command,
      eventBody,
    })

    let response
    db.exec('BEGIN IMMEDIATE')
    try {
      const existingReceipt = get(
        'SELECT * FROM dev_command_receipts WHERE owner_id = ? AND request_id = ?',
        actorUid,
        String(requestId),
      )
      if (existingReceipt) {
        if (existingReceipt.payload_hash !== payloadDigest) {
          conflictError(
            'idempotency_conflict',
            'این شناسهٔ درخواست قبلاً برای فرمان متفاوتی ثبت شده است.',
          )
        }
        db.exec('COMMIT')
        return { ...JSON.parse(existingReceipt.response_json), replayed: true }
      }

      const row = get('SELECT * FROM dev_runs WHERE id = ?', runId)
      authorizeRun(actorUid, row, 'run:control')

      if (expectedVersion !== undefined && expectedVersion !== null) {
        if (Number(expectedVersion) !== row.version) {
          conflictError(
            'version_conflict',
            `نسخهٔ اجرا تغییر کرده است (انتظار ${expectedVersion}، فعلی ${row.version}).`,
          )
        }
      }

      const targetState = nextState ?? row.state
      if (targetState !== row.state) {
        assertValidRunTransition(row.state, targetState)
      }

      const ts = now()
      const newVersion = row.version + 1
      const targetPhase = nextPhase ?? row.phase
      const targetOutcome = nextOutcome ?? row.outcome
      const targetDelivery = nextDeliveryState ?? row.delivery_state
      const targetCheckpoint =
        checkpointId !== undefined ? checkpointId : row.current_checkpoint_id

      const updated = run(
        `UPDATE dev_runs
            SET state = ?, phase = ?, outcome = ?, delivery_state = ?,
                current_checkpoint_id = ?, version = ?, updated_at = ?
          WHERE id = ? AND version = ?`,
        targetState,
        targetPhase,
        targetOutcome,
        targetDelivery,
        targetCheckpoint,
        newVersion,
        ts,
        row.id,
        row.version,
      )
      if (!updated.changes) {
        conflictError('version_conflict', 'تعارض هم‌زمانی در تغییر نسخهٔ اجرا.')
      }

      let extra = {}
      if (typeof mutateInTx === 'function') {
        extra = mutateInTx({ run: row, newVersion, now: ts }) || {}
      }

      const seqRow = get(
        'SELECT COALESCE(MAX(seq), 0) + 1 AS nextSeq FROM dev_run_events WHERE run_id = ?',
        row.id,
      )
      const seq = Number(seqRow.nextSeq)
      const eventId = `evt_${randomUUID().replace(/-/g, '')}`
      const cleanBody = sanitizeEventBody({
        command,
        fromState: row.state,
        toState: targetState,
        phase: targetPhase,
        outcome: targetOutcome,
        deliveryState: targetDelivery,
        version: newVersion,
        ...eventBody,
        ...extra,
      })

      run(
        `INSERT INTO dev_run_events(
           run_id, seq, event_id, owner_id, kind, actor, revision, body_json, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        row.id,
        seq,
        eventId,
        row.owner_id,
        eventKind || `run.${command}`,
        actorUid,
        row.current_revision,
        JSON.stringify(cleanBody),
        ts,
      )

      const outboxIds = []
      for (const ch of outboxChannels) {
        const outboxId = `obx_${randomUUID().replace(/-/g, '')}`
        const deliveryKey = `${row.id}:${seq}:${ch}`
        run(
          `INSERT INTO dev_outbox(
             id, run_id, seq, owner_id, delivery_key, channel, payload_json,
             status, attempts, next_try, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?)`,
          outboxId,
          row.id,
          seq,
          row.owner_id,
          deliveryKey,
          ch,
          JSON.stringify({
            eventId,
            runId: row.id,
            seq,
            kind: eventKind || `run.${command}`,
            revision: row.current_revision,
            body: cleanBody,
            createdAt: ts,
          }),
          ts,
          ts,
        )
        outboxIds.push(outboxId)
      }

      response = {
        ok: true,
        replayed: false,
        runId: row.id,
        state: targetState,
        phase: targetPhase,
        outcome: targetOutcome,
        deliveryState: targetDelivery,
        version: newVersion,
        revision: row.current_revision,
        seq,
        eventId,
        outboxIds,
      }

      run(
        `INSERT INTO dev_command_receipts(
           owner_id, request_id, run_id, command, payload_hash, status_code, response_json, created_at
         ) VALUES (?, ?, ?, ?, ?, 200, ?, ?)`,
        actorUid,
        String(requestId),
        row.id,
        command,
        payloadDigest,
        JSON.stringify(response),
        ts,
      )

      if (typeof hooks?.beforeCommit === 'function') {
        hooks.beforeCommit({ seq, version: newVersion })
      }
      db.exec('COMMIT')
    } catch (err) {
      try {
        db.exec('ROLLBACK')
      } catch {}
      throw err
    }

    if (typeof hooks?.afterCommit === 'function') {
      hooks.afterCommit(response)
    }
    return response
  }

  function appendSystemEvent({
    ownerId,
    runId,
    actor = 'system',
    kind,
    body = {},
    outboxChannels = ['sse'],
  }) {
    const ts = now()
    db.exec('BEGIN IMMEDIATE')
    try {
      const row = get('SELECT * FROM dev_runs WHERE id = ? AND owner_id = ?', runId, ownerId)
      if (!row) notFoundOrDenied()
      const seq = Number(
        get('SELECT COALESCE(MAX(seq), 0) + 1 AS nextSeq FROM dev_run_events WHERE run_id = ?', runId)
          .nextSeq,
      )
      const eventId = `evt_${randomUUID().replace(/-/g, '')}`
      const cleanBody = sanitizeEventBody(body)
      run(
        `INSERT INTO dev_run_events(
           run_id, seq, event_id, owner_id, kind, actor, revision, body_json, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        runId,
        seq,
        eventId,
        ownerId,
        kind,
        actor,
        row.current_revision,
        JSON.stringify(cleanBody),
        ts,
      )
      for (const ch of outboxChannels) {
        run(
          `INSERT INTO dev_outbox(
             id, run_id, seq, owner_id, delivery_key, channel, payload_json,
             status, attempts, next_try, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?)`,
          `obx_${randomUUID().replace(/-/g, '')}`,
          runId,
          seq,
          ownerId,
          `${runId}:${seq}:${ch}`,
          ch,
          JSON.stringify({
            eventId,
            runId,
            seq,
            kind,
            revision: row.current_revision,
            body: cleanBody,
            createdAt: ts,
          }),
          ts,
          ts,
        )
      }
      db.exec('COMMIT')
      return { eventId, runId, seq, kind, body: cleanBody, createdAt: ts }
    } catch (err) {
      try {
        db.exec('ROLLBACK')
      } catch {}
      throw err
    }
  }

  function listEvents(actorUid, runId, { afterSeq = 0, limit = 100 } = {}) {
    const row = get('SELECT * FROM dev_runs WHERE id = ?', runId)
    authorizeRun(actorUid, row, 'run:read')
    const maxLimit = Math.min(Math.max(1, Number(limit) || 100), 500)
    const rows = all(
      `SELECT seq, event_id, kind, actor, revision, body_json, created_at
         FROM dev_run_events
        WHERE run_id = ? AND seq > ?
        ORDER BY seq ASC
        LIMIT ?`,
      runId,
      Math.max(0, Number(afterSeq) || 0),
      maxLimit,
    )
    const latestSeq = Number(
      get('SELECT COALESCE(MAX(seq), 0) AS s FROM dev_run_events WHERE run_id = ?', runId).s,
    )
    return {
      runId,
      afterSeq: Math.max(0, Number(afterSeq) || 0),
      latestSeq,
      events: rows.map(r => ({
        seq: r.seq,
        eventId: r.event_id,
        kind: r.kind,
        actor: r.actor,
        revision: r.revision,
        body: JSON.parse(r.body_json),
        createdAt: r.created_at,
      })),
    }
  }

  async function drainOutbox(deliverFn, { batchSize = 25, maxAttempts = 5, retryDelayMs = 5000 } = {}) {
    const ts = now()
    const pending = all(
      `SELECT * FROM dev_outbox
        WHERE status = 'pending' AND next_try <= ?
        ORDER BY created_at ASC, seq ASC
        LIMIT ?`,
      ts,
      batchSize,
    )
    let delivered = 0
    let retried = 0
    let failed = 0
    for (const item of pending) {
      try {
        await deliverFn({
          id: item.id,
          deliveryKey: item.delivery_key,
          channel: item.channel,
          ownerId: item.owner_id,
          runId: item.run_id,
          seq: item.seq,
          payload: JSON.parse(item.payload_json),
        })
        run(
          `UPDATE dev_outbox
              SET status = 'delivered', attempts = attempts + 1, delivered_at = ?, last_error = NULL
            WHERE id = ? AND status = 'pending'`,
          now(),
          item.id,
        )
        delivered++
      } catch (err) {
        const nextAttempts = item.attempts + 1
        const nextStatus = nextAttempts >= maxAttempts ? 'failed' : 'pending'
        run(
          `UPDATE dev_outbox
              SET status = ?, attempts = ?, next_try = ?, last_error = ?
            WHERE id = ?`,
          nextStatus,
          nextAttempts,
          now() + retryDelayMs * nextAttempts,
          String(err?.message || err).slice(0, 500),
          item.id,
        )
        if (nextStatus === 'failed') failed++
        else retried++
      }
    }
    return { scanned: pending.length, delivered, retried, failed }
  }

  return {
    applyCommand,
    appendSystemEvent,
    listEvents,
    drainOutbox,
  }
}
