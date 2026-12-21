// Idempotent Legacy Backfill & Read-Model Adapter (T007 · FR20 · A01, A02).
//
// Maps existing `repo_jobs`, `coding_jobs`, and `projects` rows into `dev_projects`,
// `dev_runs`, `dev_run_revisions`, `dev_run_bindings`, and `dev_run_links` using
// deterministic mapping keys so repeated runs are strictly idempotent:
//   - run counts never grow on re-execution,
//   - `budget_requests` spend / holds are never duplicated or mutated,
//   - each active job keeps a single `scheduler_owner` ('legacy_repo' | 'legacy_coding' | 'legacy_project' | 'dev_scheduler')
//     so two workers never contend over the same legacy job.

import { createHash } from 'node:crypto'

function deterministicRunId(kind, id) {
  return `run_leg_${createHash('sha256').update(`${kind}:${id}`).digest('hex').slice(0, 24)}`
}

export function mapRepoStatusToRunState(status) {
  switch (status) {
    case 'waiting':
      return 'awaiting_approval'
    case 'queued':
    case 'retry':
      return 'queued'
    case 'working':
      return 'running'
    case 'paused':
      return 'paused'
    case 'done':
      return 'completed'
    case 'cancelled':
      return 'cancelled'
    case 'failed':
      return 'failed'
    default:
      return 'blocked'
  }
}

export function mapCodingStatusToRunState(status) {
  switch (status) {
    case 'inbox':
      return 'awaiting_approval'
    case 'queued':
      return 'queued'
    case 'running':
      return 'running'
    case 'paused':
      return 'paused'
    case 'done':
      return 'completed'
    case 'cancelled':
      return 'cancelled'
    case 'failed':
      return 'failed'
    default:
      return 'blocked'
  }
}

export function mapProjectStatusToRunState(turnStatus) {
  switch (turnStatus) {
    case 'waiting':
      return 'awaiting_approval'
    case 'running':
    case 'remote':
    case 'replying':
      return 'running'
    case 'cancelled':
      return 'cancelled'
    case 'failed':
      return 'failed'
    case 'done':
    default:
      return 'completed'
  }
}

export function createLegacyRunAdapter(store, runStore, { now = Date.now } = {}) {
  const { db, get, all, run, open } = store

  function tableExists(name) {
    return Boolean(
      get("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", name),
    )
  }

  function decodeSealed(tag, blob) {
    if (!blob) return null
    try {
      return open(tag, blob)
    } catch {
      return null
    }
  }

  function upsertLegacyRun({
    legacyKind,
    legacyId,
    schedulerOwner,
    ownerId,
    projectName,
    canonicalRemote = '',
    sourceKind = 'git',
    source = 'chat',
    goal,
    state,
    phase = 'prepare',
    outcome = 'unknown',
    deadline = null,
    executorId = null,
    executorKind = 'server',
    accountBindings = [],
    turnId = null,
    createdAt,
  }) {
    if (!ownerId || !legacyId) return null
    const runId = deterministicRunId(legacyKind, legacyId)
    const existing = get('SELECT * FROM dev_runs WHERE id = ?', runId)
    if (existing) {
      if (existing.state !== state || existing.phase !== phase || existing.outcome !== outcome) {
        run(
          `UPDATE dev_runs
              SET state = ?, phase = ?, outcome = ?, deadline = COALESCE(?, deadline),
                  version = version + 1, updated_at = ?
            WHERE id = ?`,
          state,
          phase,
          outcome,
          deadline,
          now(),
          runId,
        )
      }
      return get('SELECT * FROM dev_runs WHERE id = ?', runId)
    }

    const legacyProjectKey = `legacy:${ownerId}:${legacyKind}:${canonicalRemote || projectName}`
    const created = runStore.createRun({
      id: runId,
      ownerId,
      projectSpec: {
        name: projectName,
        canonicalRemote,
        sourceKind,
        legacyKey: legacyProjectKey,
      },
      requestId: `legacy:${legacyKind}:${legacyId}`,
      legacyKind,
      legacyId,
      schedulerOwner,
      source,
      goal: goal || projectName || legacyKind,
      state,
      phase,
      outcome,
      deadline,
      binding: {
        executorId,
        executorKind,
        accountBindings,
      },
      link: turnId
        ? {
            linkKind: 'chat_turn',
            turnId,
          }
        : null,
    })

    if (createdAt && Number.isFinite(createdAt)) {
      run('UPDATE dev_runs SET created_at = ? WHERE id = ?', createdAt, created.id)
    }
    return get('SELECT * FROM dev_runs WHERE id = ?', created.id)
  }

  function syncRepoJob(uid, id) {
    if (!tableExists('repo_jobs')) return null
    const row = get('SELECT * FROM repo_jobs WHERE uid = ? AND id = ?', uid, id)
    if (!row) return null
    const payload = decodeSealed(`repo/${uid}/${id}/job`, row.payload) || {}
    const outcome =
      payload.verdict?.outcome ||
      (row.status === 'done'
        ? Number(payload.omitted || 0) > 0 || payload.omittedBaselineMatch
          ? 'qualified_pass'
          : 'passed'
        : row.status === 'failed'
          ? 'failed'
          : 'unknown')
    return upsertLegacyRun({
      legacyKind: 'repo_job',
      legacyId: row.id,
      schedulerOwner: 'legacy_repo',
      ownerId: row.uid,
      projectName: payload.name || 'مخزن کد',
      canonicalRemote: payload.upload ? '' : payload.source || '',
      sourceKind: payload.upload ? 'archive' : 'git',
      source: 'chat',
      goal: payload.goal || payload.name || 'کار روی مخزن',
      state: mapRepoStatusToRunState(row.status),
      phase: payload.stage || 'prepare',
      outcome,
      deadline: payload.deadline || null,
      executorId: payload.studio || 'server-repo',
      executorKind: 'server',
      accountBindings: payload.studio ? [{ accountRef: payload.studio }] : [],
      turnId: row.id,
    })
  }

  function syncCodingJob(uid, id) {
    if (!tableExists('coding_jobs')) return null
    const row = get('SELECT * FROM coding_jobs WHERE uid = ? AND id = ?', uid, id)
    if (!row) return null
    const text = decodeSealed(`coding/${uid}/${id}`, row.body)
    return upsertLegacyRun({
      legacyKind: 'coding_job',
      legacyId: row.id,
      schedulerOwner: 'legacy_coding',
      ownerId: row.uid,
      projectName: row.workflow === 'agy-web' ? 'صفحهٔ وب Antigravity' : 'کار کدنویسی',
      sourceKind: row.cloud ? 'cloud_workspace' : 'device_workspace',
      source: row.source || 'chat',
      goal: typeof text === 'string' && text.trim() ? text.trim().slice(0, 500) : 'کار کدنویسی',
      state: mapCodingStatusToRunState(row.status),
      phase: row.stage || 'prepare',
      outcome: row.status === 'done' ? 'passed' : row.status === 'failed' ? 'failed' : 'unknown',
      deadline: row.expires || null,
      executorId: row.device || null,
      executorKind: row.cloud ? 'server' : 'paired_device',
      accountBindings: row.provider ? [{ provider: row.provider, deviceId: row.device || null }] : [],
      turnId: null,
      createdAt: row.created,
    })
  }

  function syncProjectRow(uid, id) {
    if (!tableExists('projects')) return null
    const row = get('SELECT * FROM projects WHERE uid = ? AND id = ?', uid, id)
    if (!row) return null
    const data = decodeSealed(`projects/${uid}/${id}`, row.data) || {}
    const turn = tableExists('turns')
      ? get('SELECT id, status, input, created FROM turns WHERE uid = ? AND id = ?', uid, id)
      : null
    return upsertLegacyRun({
      legacyKind: 'project',
      legacyId: row.id,
      schedulerOwner: 'legacy_project',
      ownerId: row.uid,
      projectName: data?.project?.mode ? `پروژه (${data.project.mode})` : 'پروژهٔ همراه',
      sourceKind: 'sandbox',
      source: 'chat',
      goal: turn?.input?.slice(0, 500) || data?.input?.slice(0, 500) || 'پروژهٔ محاسباتی یا وب',
      state: mapProjectStatusToRunState(turn?.status || 'done'),
      phase: data?.project?.phase || 'done',
      outcome: (turn?.status || 'done') === 'done' ? 'passed' : 'unknown',
      executorKind: 'server',
      turnId: turn?.id || null,
      createdAt: turn?.created || null,
    })
  }

  function backfillAll() {
    let repoSynced = 0
    let codingSynced = 0
    let projectsSynced = 0

    if (tableExists('repo_jobs')) {
      for (const r of all('SELECT uid, id FROM repo_jobs')) {
        if (syncRepoJob(r.uid, r.id)) repoSynced++
      }
    }
    if (tableExists('coding_jobs')) {
      for (const r of all('SELECT uid, id FROM coding_jobs')) {
        if (syncCodingJob(r.uid, r.id)) codingSynced++
      }
    }
    if (tableExists('projects')) {
      for (const r of all('SELECT uid, id FROM projects')) {
        if (syncProjectRow(r.uid, r.id)) projectsSynced++
      }
    }

    return {
      repoSynced,
      codingSynced,
      projectsSynced,
      totalRuns: get('SELECT COUNT(*) AS n FROM dev_runs')?.n || 0,
    }
  }

  function summarizeSpendSnapshot(uid = null) {
    const legacy = tableExists('budget_requests')
      ? uid
        ? get(
            'SELECT COUNT(*) AS requests, COALESCE(SUM(cost),0) AS usedNano, COALESCE(SUM(hold) FILTER (WHERE cost IS NULL),0) AS heldNano FROM budget_requests WHERE uid = ?',
            uid,
          )
        : get(
            'SELECT COUNT(*) AS requests, COALESCE(SUM(cost),0) AS usedNano, COALESCE(SUM(hold) FILTER (WHERE cost IS NULL),0) AS heldNano FROM budget_requests',
          )
      : { requests: 0, usedNano: 0, heldNano: 0 }

    const dev = tableExists('dev_usage_holds')
      ? uid
        ? get('SELECT COUNT(*) AS holds FROM dev_usage_holds WHERE owner_id = ?', uid)
        : get('SELECT COUNT(*) AS holds FROM dev_usage_holds')
      : { holds: 0 }

    return {
      legacyRequests: Number(legacy?.requests || 0),
      legacyUsedNano: Number(legacy?.usedNano || 0),
      legacyHeldNano: Number(legacy?.heldNano || 0),
      devUsageHolds: Number(dev?.holds || 0),
    }
  }

  function readUnifiedInbox(uid, { includeArchived = false, limit = 50 } = {}) {
    return runStore.listRuns(uid, { includeArchived, limit }).map(item => {
      const legacyTurnCost =
        item.legacyId && tableExists('budget_requests')
          ? get(
              'SELECT COALESCE(SUM(cost), 0) AS usedNano, COALESCE(SUM(hold) FILTER (WHERE cost IS NULL), 0) AS heldNano FROM budget_requests WHERE uid = ? AND turn = ?',
              uid,
              item.legacyId,
            )
          : { usedNano: 0, heldNano: 0 }
      return {
        ...item,
        usageSummary: {
          usedUsdNano: Number(legacyTurnCost?.usedNano || 0),
          heldUsdNano: Number(legacyTurnCost?.heldNano || 0),
        },
      }
    })
  }

  return {
    syncRepoJob,
    syncCodingJob,
    syncProjectRow,
    backfillAll,
    summarizeSpendSnapshot,
    readUnifiedInbox,
    deterministicRunId,
  }
}
