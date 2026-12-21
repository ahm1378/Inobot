// Central Multi-Principal Access Control & Policy Matrix (T005 · FR28 · Constitution #3 & #4).
//
// Principals:
//   - user roles: 'owner' | 'admin' | 'member' (workspace-level role)
//   - scoped actors: 'bot' | 'connector' | 'worker'
//
// Core non-negotiable invariants:
//   1. Workspace `owner` and `admin` manage seats/telemetry ONLY — they are NEVER implicitly
//      members of another user's private Project, Run, Snapshot, Artifact, Evidence, or Account.
//   2. Unauthorized access and non-existent resource lookups return the IDENTICAL 404 response
//      (`notFoundOrDenied`) so private resource existence cannot be enumerated.
//   3. `bot`, `connector`, and `worker` principals only possess explicit, narrower grants/leases;
//      a worker can only touch its actively leased `(runId, stepKey, epoch)`.

import { fail } from '../../store.mjs'

export const WORKSPACE_ROLES = Object.freeze(['owner', 'admin', 'member'])
export const PRINCIPAL_KINDS = Object.freeze(['user', 'bot', 'connector', 'worker'])
export const PROJECT_ROLES = Object.freeze(['project_owner', 'publisher', 'writer', 'reviewer', 'reader'])

const ROLE_ACTIONS = Object.freeze({
  project_owner: new Set([
    'project:read', 'project:write', 'project:manage_members', 'project:delete',
    'snapshot:read', 'snapshot:write',
    'run:read', 'run:create', 'run:control', 'run:steer',
    'artifact:read', 'evidence:read',
    'review:write',
    'delivery:patch', 'delivery:branch_pr', 'delivery:staging', 'delivery:production',
  ]),
  publisher: new Set([
    'project:read', 'snapshot:read', 'snapshot:write',
    'run:read', 'run:create', 'run:control', 'run:steer',
    'artifact:read', 'evidence:read',
    'review:write',
    'delivery:patch', 'delivery:branch_pr', 'delivery:staging', 'delivery:production',
  ]),
  writer: new Set([
    'project:read', 'snapshot:read', 'snapshot:write',
    'run:read', 'run:create', 'run:control', 'run:steer',
    'artifact:read', 'evidence:read',
    'delivery:patch', 'delivery:branch_pr',
  ]),
  reviewer: new Set([
    'project:read', 'snapshot:read',
    'run:read', 'artifact:read', 'evidence:read',
    'review:write', 'delivery:patch',
  ]),
  reader: new Set([
    'project:read', 'snapshot:read',
    'run:read', 'artifact:read', 'evidence:read',
  ]),
})

const BOT_ALLOWED_ACTIONS = new Set([
  'project:read', 'snapshot:read', 'run:read', 'artifact:read', 'evidence:read',
])

export function notFoundOrDenied() {
  const err = Object.assign(new Error('این مورد پیدا نشد.'), {
    status: 404,
    public: true,
    code: 'not_found',
    retryable: false,
  })
  throw err
}

export function policyDenied(message = 'دسترسی مجاز نیست.') {
  const err = Object.assign(new Error(message), {
    status: 403,
    public: true,
    code: 'policy_denied',
    retryable: false,
  })
  throw err
}

export function createPolicyEngine(store) {
  const { db, get, run, all, read } = store

  db.exec(`
    CREATE TABLE IF NOT EXISTS dev_project_acl (
      project_id TEXT NOT NULL,
      owner_id TEXT NOT NULL,
      uid TEXT NOT NULL,
      role TEXT NOT NULL CHECK(role IN ('project_owner','publisher','writer','reviewer','reader')),
      granted_by TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      revoked_at INTEGER,
      PRIMARY KEY(project_id, uid)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS dev_acl_by_user ON dev_project_acl(uid, revoked_at);
  `)

  function workspaceRole(uid) {
    if (!uid || typeof uid !== 'string') return null
    if (read(uid, 'owner')) return 'owner'
    if (read(uid, 'admin')) return 'admin'
    const exists = get('SELECT 1 FROM accounts WHERE id=?', uid)
    return exists ? 'member' : null
  }

  function userPrincipal(uid) {
    const wsRole = workspaceRole(uid)
    if (!wsRole) fail(401, 'لطفاً دوباره وارد شو.')
    return { kind: 'user', uid, workspaceRole: wsRole }
  }

  function botPrincipal({ uid, botId, projectIds = [], allowedActions = [...BOT_ALLOWED_ACTIONS] }) {
    if (!uid || !botId) notFoundOrDenied()
    return {
      kind: 'bot',
      uid,
      botId,
      projectIds: new Set(projectIds),
      allowedActions: new Set(allowedActions.filter(a => BOT_ALLOWED_ACTIONS.has(a))),
    }
  }

  function connectorPrincipal({ ownerId, connectorId, projectIds = [], allowedEffects = [] }) {
    if (!ownerId || !connectorId) notFoundOrDenied()
    return {
      kind: 'connector',
      ownerId,
      connectorId,
      projectIds: new Set(projectIds),
      allowedEffects: new Set(allowedEffects),
    }
  }

  function workerPrincipal({ executorId, ownerId, runId, stepKey, epoch }) {
    if (!executorId || !ownerId) notFoundOrDenied()
    return { kind: 'worker', executorId, ownerId, runId: runId || null, stepKey: stepKey || null, epoch: epoch ?? null }
  }

  function grantProjectRole({ actorUid, projectId, projectOwnerId, targetUid, role, now = Date.now() }) {
    if (!PROJECT_ROLES.includes(role) || role === 'project_owner') {
      policyDenied('نقش عضویت معتبر نیست.')
    }
    if (actorUid !== projectOwnerId) {
      const actorRow = get(
        'SELECT role FROM dev_project_acl WHERE project_id=? AND uid=? AND revoked_at IS NULL',
        projectId,
        actorUid,
      )
      if (actorRow?.role !== 'project_owner') notFoundOrDenied()
    }
    if (!get('SELECT 1 FROM accounts WHERE id=?', targetUid)) notFoundOrDenied()
    run(
      `INSERT INTO dev_project_acl(project_id, owner_id, uid, role, granted_by, created_at, revoked_at)
       VALUES (?, ?, ?, ?, ?, ?, NULL)
       ON CONFLICT(project_id, uid) DO UPDATE SET role=excluded.role, granted_by=excluded.granted_by, revoked_at=NULL`,
      projectId,
      projectOwnerId,
      targetUid,
      role,
      actorUid,
      now,
    )
    return { projectId, uid: targetUid, role }
  }

  function revokeProjectRole({ actorUid, projectId, projectOwnerId, targetUid, now = Date.now() }) {
    if (targetUid === projectOwnerId) policyDenied('مالک اصلی پروژه قابل حذف از پروژهٔ خودش نیست.')
    if (actorUid !== projectOwnerId) {
      const actorRow = get(
        'SELECT role FROM dev_project_acl WHERE project_id=? AND uid=? AND revoked_at IS NULL',
        projectId,
        actorUid,
      )
      if (actorRow?.role !== 'project_owner') notFoundOrDenied()
    }
    run(
      'UPDATE dev_project_acl SET revoked_at=? WHERE project_id=? AND uid=? AND revoked_at IS NULL',
      now,
      projectId,
      targetUid,
    )
    return { projectId, uid: targetUid, revoked: true }
  }

  function effectiveProjectRole(uid, resource) {
    if (!uid || !resource) return null
    if (resource.ownerId === uid) return 'project_owner'
    if (!resource.projectId) return null
    const row = get(
      'SELECT role FROM dev_project_acl WHERE project_id=? AND uid=? AND revoked_at IS NULL',
      resource.projectId,
      uid,
    )
    return row?.role || null
  }

  // Evaluate access on a target resource descriptor:
  // resource = { kind: 'project'|'run'|'snapshot'|'artifact'|'evidence'|'account'|'effect',
  //              id, ownerId, projectId?, activeLease?: { executorId, stepKey, epoch }, effectType?, accountOwnerId? }
  function authorize(principal, action, resource) {
    if (!principal || !PRINCIPAL_KINDS.includes(principal.kind) || !resource || !resource.ownerId) {
      notFoundOrDenied()
    }

    // Personal credentials/accounts NEVER share across users, even among project teammates or workspace owners!
    if (resource.kind === 'account' || action.startsWith('account:')) {
      if (principal.kind !== 'user' || principal.uid !== resource.ownerId) notFoundOrDenied()
      return { allowed: true, role: 'account_owner' }
    }

    if (principal.kind === 'user') {
      const role = effectiveProjectRole(principal.uid, resource)
      // Workspace owner/admin has ZERO implicit access to another member's private project/run/artifact!
      if (!role) notFoundOrDenied()
      const allowedSet = ROLE_ACTIONS[role]
      if (!allowedSet?.has(action)) {
        // Member can see the project, so return 403 policy_denied for insufficient role (e.g. reviewer trying production deploy)
        policyDenied('نقش شما در این پروژه اجازهٔ این عملیات را ندارد.')
      }
      // Production/external delivery additionally requires the actor to own the publishing account if specified
      if (resource.accountOwnerId && resource.accountOwnerId !== principal.uid) {
        policyDenied('نمی‌توان با حساب شخصی کاربر دیگر انتشار یا ارسال انجام داد.')
      }
      return { allowed: true, role }
    }

    if (principal.kind === 'bot') {
      const userRole = effectiveProjectRole(principal.uid, resource)
      if (!userRole) notFoundOrDenied()
      if (resource.projectId && !principal.projectIds.has(resource.projectId)) notFoundOrDenied()
      if (!principal.allowedActions.has(action) || !ROLE_ACTIONS[userRole]?.has(action)) {
        policyDenied('دستیار مجوز انجام این عملیات را ندارد.')
      }
      return { allowed: true, role: 'bot' }
    }

    if (principal.kind === 'connector') {
      if (principal.ownerId !== resource.ownerId) notFoundOrDenied()
      if (resource.projectId && !principal.projectIds.has(resource.projectId)) notFoundOrDenied()
      if (action === 'effect:deliver' && resource.effectType && principal.allowedEffects.has(resource.effectType)) {
        return { allowed: true, role: 'connector' }
      }
      if (action === 'trigger:ingest' && resource.projectId && principal.projectIds.has(resource.projectId)) {
        return { allowed: true, role: 'connector' }
      }
      policyDenied('کانکتور مجوز این عملیات را ندارد.')
    }

    if (principal.kind === 'worker') {
      if (principal.ownerId !== resource.ownerId) notFoundOrDenied()
      const lease = resource.activeLease
      if (
        !lease ||
        lease.executorId !== principal.executorId ||
        resource.id !== principal.runId ||
        lease.stepKey !== principal.stepKey ||
        lease.epoch !== principal.epoch
      ) {
        notFoundOrDenied()
      }
      if (!['worker:read_snapshot', 'worker:heartbeat', 'worker:checkpoint', 'worker:finish'].includes(action)) {
        policyDenied('مجری اجازهٔ عملیات کنترلی یا انتشار بیرونی را ندارد.')
      }
      return { allowed: true, role: 'worker' }
    }

    notFoundOrDenied()
  }

  function listMembers(actorUid, projectId, projectOwnerId) {
    const role = effectiveProjectRole(actorUid, { ownerId: projectOwnerId, projectId })
    if (!role) notFoundOrDenied()
    return all(
      'SELECT uid, role, granted_by AS grantedBy, created_at AS createdAt FROM dev_project_acl WHERE project_id=? AND revoked_at IS NULL ORDER BY created_at',
      projectId,
    )
  }

  return {
    workspaceRole,
    userPrincipal,
    botPrincipal,
    connectorPrincipal,
    workerPrincipal,
    grantProjectRole,
    revokeProjectRole,
    effectiveProjectRole,
    authorize,
    listMembers,
  }
}
