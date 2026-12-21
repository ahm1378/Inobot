// Operational Chaos & Bounded Fault Recovery Controller (T049 · FR26, FR27 · A06, A07).
//
// Handles the 6 production fault classes from operations.md §رخداد و بازیابی:
//   1. `key_rotated` / `session_expired` -> marks binding/run `blocked`, preserves intermediate
//      checkpoint, requires re-auth on same subject (zero silent cross-account fallback!).
//   2. `rate_limited_429` -> honors `Retry-After` + bounded exponential backoff + deterministic jitter,
//      frees worker slot (`queued` with `next_try`), NEVER switches accounts!
//   3. `upstream_503` / `network_disconnected` -> if an ambiguous paid hold or external effect was
//      already in flight (`inFlightHoldId` / `inFlightEffectId`), locks it as `unknown` and moves
//      Run to `reconciling` (ZERO auto-retry of uncertain charges!). If pre-dispatch, schedules
//      bounded retry up to `maxTransientRetries` without busy loops!
//   4. `disk_low` -> pauses new build admissions (`admissionsPaused = true`), reaps ONLY unreferenced
//      temp sandboxes (NEVER deleting active leased sandboxes or sealed checkpoint blobs!), and
//      re-opens admissions once free bytes >= `minFreeBytes`!

import { readdirSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { migrateUp } from '../runs/schema.mjs'

export function computeBoundedBackoffMs({
  attempt = 1,
  retryAfterSeconds = null,
  baseDelayMs = 2000,
  maxDelayMs = 120_000,
  jitterSeed = 0.25, // deterministic [0..1) in tests, Math.random() in prod
}) {
  if (retryAfterSeconds !== null && Number.isFinite(Number(retryAfterSeconds)) && Number(retryAfterSeconds) > 0) {
    const base = Math.min(maxDelayMs, Math.ceil(Number(retryAfterSeconds) * 1000))
    const jitter = Math.floor(base * 0.1 * jitterSeed)
    return Math.min(maxDelayMs, base + jitter)
  }
  const exp = Math.min(maxDelayMs, baseDelayMs * 2 ** Math.max(0, attempt - 1))
  const jitter = Math.floor(exp * 0.2 * jitterSeed)
  return Math.min(maxDelayMs, exp + jitter)
}

export function createOperationalRecovery(
  store,
  {
    usageLedger,
    eventEngine = null,
    sandboxBaseDir = null,
    minFreeDiskBytes = 256 * 1024 * 1024, // 256 MiB emergency floor
    maxTransientRetries = 4,
    jitterFn = () => 0.25,
    now = Date.now,
  } = {},
) {
  const { db, get, run } = store
  migrateUp(store, { now })

  let buildAdmissionsPaused = false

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

  function handleStepFault({
    ownerId,
    runId,
    stepId = null,
    faultKind, // 'key_rotated' | 'session_expired' | 'rate_limited_429' | 'upstream_503' | 'network_disconnected' | 'disk_low'
    attempt = 1,
    retryAfterSeconds = null,
    inFlightHoldId = null,
    hasUncertainExternalEffect = false,
    freeDiskBytes = null,
    activeSandboxDirs = new Set(),
  }) {
    const ts = now()

    // 1. If a paid API call or external side-effect was ALREADY in flight when transport dropped or 503 arrived,
    //    NEVER auto-retry! Mark hold `unknown` and transition Run to `reconciling`.
    if (inFlightHoldId || hasUncertainExternalEffect) {
      if (inFlightHoldId && usageLedger) {
        try {
          usageLedger.markUnknown({
            ownerId,
            holdId: inFlightHoldId,
            note: `fault_during_inflight_call:${faultKind}`,
          })
        } catch {}
      }
      tx(() => {
        if (stepId) {
          run(
            "UPDATE dev_steps SET status = 'reconciling', lease_owner = NULL, lease_until = NULL, updated_at = ? WHERE id = ?",
            ts,
            stepId,
          )
        }
        run(
          "UPDATE dev_runs SET state = 'reconciling', version = version + 1, updated_at = ? WHERE id = ?",
          ts,
          runId,
        )
      })
      eventEngine?.appendSystemEvent({
        ownerId,
        runId,
        actor: 'recovery',
        kind: 'run.reconciling',
        body: { faultKind, inFlightHoldId, autoRetryBlocked: true },
      })
      return {
        action: 'halt_for_reconciliation',
        nextState: 'reconciling',
        autoRetry: false,
        nextTryAt: null,
      }
    }

    // 2. Credential key rotation or session expiry -> block cleanly, preserve checkpoint, require same-subject re-auth:
    if (faultKind === 'key_rotated' || faultKind === 'session_expired') {
      tx(() => {
        if (stepId) {
          run(
            "UPDATE dev_steps SET status = 'queued', lease_owner = NULL, lease_until = NULL, updated_at = ? WHERE id = ?",
            ts,
            stepId,
          )
        }
        run(
          "UPDATE dev_runs SET state = 'blocked', version = version + 1, updated_at = ? WHERE id = ?",
          ts,
          runId,
        )
      })
      eventEngine?.appendSystemEvent({
        ownerId,
        runId,
        actor: 'recovery',
        kind: 'run.blocked',
        body: { reason: faultKind, checkpointPreserved: true },
      })
      return {
        action: 'block_for_reauth',
        nextState: 'blocked',
        autoRetry: false,
        accountSwitched: false,
      }
    }

    // 3. Low disk emergency -> pause build admissions, reap unreferenced temp dirs ONLY, preserve checkpoints!
    if (faultKind === 'disk_low') {
      const diskRecovery = handleLowDiskPressure({
        freeBytesBefore: freeDiskBytes ?? 0,
        activeSandboxDirs,
      })
      const nextState = diskRecovery.admissionsOpen ? 'queued' : 'blocked'
      const nextTryAt = diskRecovery.admissionsOpen ? ts + 5000 : null
      tx(() => {
        if (stepId) {
          run(
            'UPDATE dev_steps SET status = ?, lease_owner = NULL, lease_until = NULL, next_try = COALESCE(?, next_try), updated_at = ? WHERE id = ?',
            'queued',
            nextTryAt,
            ts,
            stepId,
          )
        }
        run(
          'UPDATE dev_runs SET state = ?, version = version + 1, updated_at = ? WHERE id = ?',
          nextState,
          ts,
          runId,
        )
      })
      return {
        action: diskRecovery.admissionsOpen ? 'reaped_and_requeued' : 'paused_on_low_disk',
        nextState,
        diskRecovery,
        nextTryAt,
      }
    }

    // 4. Rate limit (429), transient 503, or pre-dispatch network drop -> bounded backoff without busy loop!
    if (attempt > maxTransientRetries) {
      tx(() => {
        if (stepId) {
          run(
            "UPDATE dev_steps SET status = 'failed', lease_owner = NULL, lease_until = NULL, updated_at = ? WHERE id = ?",
            ts,
            stepId,
          )
        }
        run(
          "UPDATE dev_runs SET state = 'blocked', version = version + 1, updated_at = ? WHERE id = ?",
          ts,
          runId,
        )
      })
      eventEngine?.appendSystemEvent({
        ownerId,
        runId,
        actor: 'recovery',
        kind: 'run.blocked',
        body: { reason: `retry_cap_exceeded:${faultKind}`, attempts: attempt },
      })
      return {
        action: 'retry_cap_reached_blocked',
        nextState: 'blocked',
        autoRetry: false,
        accountSwitched: false,
      }
    }

    const delayMs = computeBoundedBackoffMs({
      attempt,
      retryAfterSeconds: faultKind === 'rate_limited_429' ? retryAfterSeconds : null,
      jitterSeed: jitterFn(),
    })
    const nextTryAt = ts + delayMs

    tx(() => {
      if (stepId) {
        run(
          "UPDATE dev_steps SET status = 'queued', lease_owner = NULL, lease_until = NULL, next_try = ?, updated_at = ? WHERE id = ?",
          nextTryAt,
          ts,
          stepId,
        )
      }
      run(
        "UPDATE dev_runs SET state = 'queued', next_try = ?, version = version + 1, updated_at = ? WHERE id = ?",
        nextTryAt,
        ts,
        runId,
      )
    })

    return {
      action: 'scheduled_backoff_retry',
      nextState: 'queued',
      autoRetry: true,
      delayMs,
      nextTryAt,
      accountSwitched: false,
    }
  }

  function handleLowDiskPressure({
    freeBytesBefore,
    freeBytesAfterReapFn = null,
    activeSandboxDirs = new Set(),
  }) {
    if (freeBytesBefore >= minFreeDiskBytes) {
      buildAdmissionsPaused = false
      return { admissionsOpen: true, reapedCount: 0, reclaimedBytes: 0 }
    }

    buildAdmissionsPaused = true
    let reapedCount = 0
    let reclaimedBytes = 0

    if (sandboxBaseDir) {
      let entries = []
      try {
        entries = readdirSync(sandboxBaseDir)
      } catch {}
      for (const name of entries) {
        const full = join(sandboxBaseDir, name)
        if (activeSandboxDirs.has(full)) continue // NEVER touch an active leased sandbox!
        try {
          const st = statSync(full)
          reclaimedBytes += st.size || 4096
          rmSync(full, { recursive: true, force: true })
          reapedCount++
        } catch {}
      }
    }

    const freeAfter =
      typeof freeBytesAfterReapFn === 'function'
        ? freeBytesAfterReapFn(reclaimedBytes)
        : freeBytesBefore + reclaimedBytes

    if (freeAfter >= minFreeDiskBytes) {
      buildAdmissionsPaused = false
    }

    return {
      admissionsOpen: !buildAdmissionsPaused,
      reapedCount,
      reclaimedBytes,
      freeAfter,
    }
  }

  function isBuildAdmissionOpen() {
    return !buildAdmissionsPaused
  }

  return {
    handleStepFault,
    handleLowDiskPressure,
    isBuildAdmissionOpen,
    computeBoundedBackoffMs,
  }
}
