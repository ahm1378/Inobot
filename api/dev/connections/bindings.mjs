// Connection & Account Binding Registry + Unified Revocation Dependency Lookup (T008 · FR07, FR28 · A03).
//
// Separates:
//   1. Changing the user's FUTURE default route/account (never cancels or migrates active jobs).
//   2. Explicit device detach / account revoke (`revokeConnection`), which performs a cross-subsystem
//      dependency lookup across `dev_runs`, `coding_jobs`, and `repo_jobs` and fences every dependent
//      in-flight or queued job BEFORE its next step can execute.

import { TERMINAL_RUN_STATES, migrateUp } from '../runs/schema.mjs'

const ACTIVE_CODING_SQL = "('queued','running','paused')"
const ACTIVE_REPO_SQL = "('waiting','queued','retry','working','paused')"

export function createConnectionBindings(store, { eventEngine = null, now = Date.now } = {}) {
  const { db, get, all, run, read, put, open, seal } = store
  migrateUp(store, { now })

  db.exec(`
    CREATE TABLE IF NOT EXISTS dev_revoked_bindings (
      owner_id TEXT NOT NULL,
      binding_kind TEXT NOT NULL CHECK(binding_kind IN ('device','account')),
      binding_ref TEXT NOT NULL,
      generation INTEGER NOT NULL DEFAULT 1,
      reason TEXT NOT NULL,
      revoked_at INTEGER NOT NULL,
      PRIMARY KEY(owner_id, binding_kind, binding_ref)
    ) STRICT;
  `)

  function tableExists(name) {
    return Boolean(
      get("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", name),
    )
  }

  function findDependentJobs(uid, { deviceId = null, accountRef = null } = {}) {
    const codingJobIds = []
    const repoJobIds = []
    const devRunIds = []

    if (deviceId && tableExists('coding_jobs')) {
      for (const row of all(
        `SELECT id FROM coding_jobs WHERE uid = ? AND device = ? AND status IN ${ACTIVE_CODING_SQL}`,
        uid,
        deviceId,
      )) {
        codingJobIds.push(row.id)
      }
    }

    const matchAccountRefs = new Set()
    if (accountRef) matchAccountRefs.add(accountRef)
    if (deviceId) {
      matchAccountRefs.add(deviceId)
      matchAccountRefs.add(`cloud:${deviceId}`)
    }

    if (matchAccountRefs.size > 0 && tableExists('repo_jobs')) {
      for (const row of all(
        `SELECT id, payload FROM repo_jobs WHERE uid = ? AND status IN ${ACTIVE_REPO_SQL}`,
        uid,
      )) {
        try {
          const payload = open(`repo/${uid}/${row.id}/job`, row.payload)
          if (payload?.studio && matchAccountRefs.has(payload.studio)) {
            repoJobIds.push(row.id)
          }
        } catch {}
      }
    }

    if (tableExists('dev_runs') && tableExists('dev_run_bindings')) {
      const candidates = all(
        'SELECT id, state, current_revision FROM dev_runs WHERE owner_id = ?',
        uid,
      ).filter(r => !TERMINAL_RUN_STATES.has(r.state))

      for (const r of candidates) {
        const b = get(
          'SELECT executor_id, account_bindings_json FROM dev_run_bindings WHERE run_id = ? AND revision = ?',
          r.id,
          r.current_revision,
        )
        if (!b) continue
        const matchesDevice = Boolean(deviceId && b.executor_id === deviceId)
        let matchesAccount = false
        if (matchAccountRefs.size > 0) {
          try {
            const accs = JSON.parse(b.account_bindings_json || '[]')
            matchesAccount = accs.some(
              a =>
                (a?.accountId && matchAccountRefs.has(a.accountId)) ||
                (a?.accountRef && matchAccountRefs.has(a.accountRef)) ||
                (a?.deviceId && matchAccountRefs.has(a.deviceId)),
            )
          } catch {}
        }
        if (matchesDevice || matchesAccount) {
          devRunIds.push(r.id)
        }
      }
    }

    return { codingJobIds, repoJobIds, devRunIds }
  }

  function revokeConnection(
    uid,
    {
      deviceId = null,
      accountRef = null,
      reason = 'اتصال دستگاه یا حساب کدنویسی قطع شد.',
    } = {},
  ) {
    const ts = now()
    const deps = findDependentJobs(uid, { deviceId, accountRef })

    db.exec('BEGIN IMMEDIATE')
    try {
      if (deviceId) {
        if (read(uid, 'coding-route')?.device === deviceId) {
          put(uid, 'coding-route', null)
        }
        run(
          `INSERT INTO dev_revoked_bindings(owner_id, binding_kind, binding_ref, generation, reason, revoked_at)
           VALUES (?, 'device', ?, 1, ?, ?)
           ON CONFLICT(owner_id, binding_kind, binding_ref)
           DO UPDATE SET generation = dev_revoked_bindings.generation + 1, reason = excluded.reason, revoked_at = excluded.revoked_at`,
          uid,
          deviceId,
          reason,
          ts,
        )
      }
      if (accountRef) {
        run(
          `INSERT INTO dev_revoked_bindings(owner_id, binding_kind, binding_ref, generation, reason, revoked_at)
           VALUES (?, 'account', ?, 1, ?, ?)
           ON CONFLICT(owner_id, binding_kind, binding_ref)
           DO UPDATE SET generation = dev_revoked_bindings.generation + 1, reason = excluded.reason, revoked_at = excluded.revoked_at`,
          uid,
          accountRef,
          reason,
          ts,
        )
      }

      if (deviceId && deps.codingJobIds.length > 0) {
        run(
          `UPDATE coding_jobs
              SET status = 'cancelled', lease = NULL, note = ?
            WHERE uid = ? AND device = ? AND status IN ${ACTIVE_CODING_SQL}`,
          reason,
          uid,
          deviceId,
        )
      }

      for (const repoId of deps.repoJobIds) {
        const row = get('SELECT id, uid, revision, payload FROM repo_jobs WHERE uid = ? AND id = ?', uid, repoId)
        if (!row) continue
        const p = open(`repo/${uid}/${repoId}/job`, row.payload)
        p.error = reason
        p.phase = 'نیاز به اتصال مجدد حساب'
        run(
          `UPDATE repo_jobs
              SET status = 'paused', payload = ?, revision = revision + 1, due = ?
            WHERE uid = ? AND id = ? AND revision = ?`,
          seal(`repo/${uid}/${repoId}/job`, p),
          ts,
          uid,
          repoId,
          row.revision,
        )
        if (tableExists('repo_progress')) {
          const view = {
            name: p.name,
            phase: p.phase,
            steps: p.steps,
            limit: p.limit,
            changed: p.changed,
            commit: p.commit,
            deadline: p.deadline,
            error: p.error,
            checks: p.checks,
            omitted: p.omitted,
            days: p.days,
            canDownload: !!p.ready,
            ...(p.verdict ? { verdict: p.verdict } : {}),
          }
          run(
            'INSERT OR REPLACE INTO repo_progress VALUES (?, ?)',
            repoId,
            seal(`repo/${uid}/${repoId}/view`, view),
          )
        }
      }

      for (const runId of deps.devRunIds) {
        const r = get('SELECT id, state, current_revision FROM dev_runs WHERE id = ? AND owner_id = ?', runId, uid)
        if (!r || TERMINAL_RUN_STATES.has(r.state) || r.state === 'blocked') continue
        const nextState = r.state === 'cancelling' ? 'cancelled' : 'blocked'
        run(
          `UPDATE dev_runs
              SET state = ?, version = version + 1, updated_at = ?
            WHERE id = ?`,
          nextState,
          ts,
          runId,
        )
      }

      db.exec('COMMIT')
    } catch (err) {
      try {
        db.exec('ROLLBACK')
      } catch {}
      throw err
    }

    if (eventEngine) {
      for (const runId of deps.devRunIds) {
        try {
          eventEngine.appendSystemEvent({
            ownerId: uid,
            runId,
            actor: 'system',
            kind: 'binding.revoked',
            body: {
              deviceId,
              accountRef,
              reason,
            },
          })
        } catch {}
      }
    }

    return {
      revokedAt: ts,
      affected: deps,
    }
  }

  function isBindingRevoked(uid, { deviceId = null, accountRef = null, sinceTimestamp = 0 } = {}) {
    if (deviceId) {
      const row = get(
        "SELECT revoked_at FROM dev_revoked_bindings WHERE owner_id = ? AND binding_kind = 'device' AND binding_ref = ?",
        uid,
        deviceId,
      )
      if (row && row.revoked_at >= sinceTimestamp) return true
    }
    if (accountRef) {
      const row = get(
        "SELECT revoked_at FROM dev_revoked_bindings WHERE owner_id = ? AND binding_kind = 'account' AND binding_ref = ?",
        uid,
        accountRef,
      )
      if (row && row.revoked_at >= sinceTimestamp) return true
    }
    return false
  }

  function clearRevocationOnReconnect(uid, { deviceId = null, accountRef = null } = {}) {
    if (deviceId) {
      run(
        "DELETE FROM dev_revoked_bindings WHERE owner_id = ? AND binding_kind = 'device' AND binding_ref = ?",
        uid,
        deviceId,
      )
    }
    if (accountRef) {
      run(
        "DELETE FROM dev_revoked_bindings WHERE owner_id = ? AND binding_kind = 'account' AND binding_ref = ?",
        uid,
        accountRef,
      )
    }
  }

  return {
    findDependentJobs,
    revokeConnection,
    isBindingRevoked,
    clearRevocationOnReconnect,
  }
}
