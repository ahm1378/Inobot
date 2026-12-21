// Allowlist Proposal Validator & Digest/Time-Bound Approval Binder (T016 · FR03, FR28 · A05, A08).
//
// Invariants:
//   1. Model/client proposals are matched against the caller's server-verified allowlist of
//      `projectIds`, `accountIds`, `executorIds`, `snapshotIds`, and `dataPolicy`. Any unknown
//      or unauthorized identifier is rejected (403/404).
//   2. Every approval is cryptographically bound to a canonical SHA-256 `grantDigest` covering:
//        (projectId, runId, revision, filesDigest/snapshotId, accountIds, executorId,
//         budgetLimits, deliveryTarget, prohibitions)
//      plus a hard `expiresAt` timestamp.
//   3. Mutating even ONE file, account, budget limit, or delivery target produces a different
//      `grantDigest`, immediately invalidating any previously issued approval!

import { createHash, randomUUID } from 'node:crypto'
import { fail } from '../../store.mjs'
import { migrateUp } from '../runs/schema.mjs'
import { notFoundOrDenied, policyDenied } from './acl.mjs'

function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  const keys = Object.keys(value)
    .filter(k => value[k] !== undefined)
    .sort()
  return `{${keys.map(k => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`
}

export function computeGrantDigest(spec) {
  const bound = {
    projectId: spec.projectId || '',
    runId: spec.runId || '',
    revision: Number(spec.revision || 1),
    snapshotDigest: spec.snapshotDigest || '',
    filesDigest: spec.filesDigest || '',
    accountBindings: spec.accountBindings || [],
    executorTarget: spec.executorTarget || 'server',
    budgetLimits: spec.budgetLimits || {},
    deliveryTarget: spec.deliveryTarget || { kind: 'patch' },
    prohibitions: [...(spec.prohibitions || [])].sort(),
  }
  return createHash('sha256').update(canonicalJson(bound)).digest('hex')
}

export function createGrantManager(store, { policy, now = Date.now } = {}) {
  const { db, get, run } = store
  migrateUp(store, { now })

  db.exec(`
    CREATE TABLE IF NOT EXISTS dev_approvals (
      id TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      run_id TEXT NOT NULL,
      revision INTEGER NOT NULL,
      scope_action TEXT NOT NULL,
      grant_digest TEXT NOT NULL,
      bound_spec_json TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('pending','approved','rejected','expired','invalidated','consumed')),
      decided_by TEXT,
      decided_at INTEGER,
      consumed_at INTEGER,
      expires_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS dev_approvals_run ON dev_approvals(run_id, revision, status);
  `)

  function validateProposalAgainstAllowlist({
    actorUid,
    proposal,
    allowedProjectIds,
    allowedAccountIds,
    allowedExecutorIds,
    allowedSnapshotIds,
    projectSensitivity = 'standard',
  }) {
    if (!actorUid || !proposal) policyDenied('طرح پیشنهادی معتبر نیست.')

    if (!allowedProjectIds.has(proposal.projectId)) {
      notFoundOrDenied()
    }
    for (const acc of proposal.accountBindings || []) {
      const id = acc.accountId || acc.accountRef
      if (id && !allowedAccountIds.has(id)) {
        policyDenied(`حساب انتخابی (${id}) برای این کاربر مجاز نیست.`)
      }
    }
    if (proposal.executorId && !allowedExecutorIds.has(proposal.executorId)) {
      policyDenied(`مجری انتخابی (${proposal.executorId}) در فهرست مجاز نیست.`)
    }
    if (proposal.snapshotId && !allowedSnapshotIds.has(proposal.snapshotId)) {
      notFoundOrDenied()
    }
    if (
      projectSensitivity === 'local_only' &&
      (proposal.executorTarget !== 'paired_device' || proposal.allowExternalModel)
    ) {
      policyDenied('پروژهٔ محرمانهٔ local_only اجازهٔ ارسال داده به سرور یا مدل بیرونی را ندارد.')
    }
    return { valid: true, grantDigest: computeGrantDigest(proposal) }
  }

  function requestApproval({
    ownerId,
    projectId,
    runId,
    revision = 1,
    scopeAction = 'run:execute',
    boundSpec,
    ttlMs = 30 * 60 * 1000,
  }) {
    if (!ownerId || !projectId || !runId || !boundSpec) {
      fail(400, 'مشخصات درخواست تأیید ناقص است.')
    }
    const ts = now()
    const fullSpec = { ...boundSpec, projectId, runId, revision }
    const grantDigest = computeGrantDigest(fullSpec)
    const id = `apr_${randomUUID().replace(/-/g, '')}`

    // Invalidate any older pending approvals on previous digests for the same (runId, scopeAction):
    run(
      `UPDATE dev_approvals
          SET status = 'invalidated'
        WHERE run_id = ? AND scope_action = ? AND status = 'pending' AND grant_digest != ?`,
      runId,
      scopeAction,
      grantDigest,
    )

    run(
      `INSERT INTO dev_approvals(
         id, owner_id, project_id, run_id, revision, scope_action,
         grant_digest, bound_spec_json, status, expires_at, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
      id,
      ownerId,
      projectId,
      runId,
      revision,
      scopeAction,
      grantDigest,
      JSON.stringify(fullSpec),
      ts + Math.max(1000, Number(ttlMs) || 1_800_000),
      ts,
    )

    return getApproval(ownerId, id)
  }

  function decideApproval({
    actorUid,
    approvalId,
    decision, // 'approve' | 'reject'
    expectedGrantDigest,
    expectedRevision,
    currentBoundSpec = null,
  }) {
    if (!['approve', 'reject'].includes(decision)) {
      fail(400, 'تصمیم باید approve یا reject باشد.')
    }
    const row = get('SELECT * FROM dev_approvals WHERE id = ?', approvalId)
    if (!row) notFoundOrDenied()

    if (policy) {
      policy.authorize(policy.userPrincipal(actorUid), 'run:control', {
        kind: 'run',
        id: row.run_id,
        ownerId: row.owner_id,
        projectId: row.project_id,
      })
    } else if (row.owner_id !== actorUid) {
      notFoundOrDenied()
    }

    const ts = now()
    if (ts >= row.expires_at) {
      run("UPDATE dev_approvals SET status = 'expired' WHERE id = ? AND status = 'pending'", approvalId)
      throw Object.assign(new Error('مهلت این درخواست تأیید تمام شده است. نسخهٔ تازه را بررسی کن.'), {
        status: 409,
        public: true,
        code: 'approval_expired',
        retryable: false,
      })
    }

    if (row.status !== 'pending') {
      throw Object.assign(new Error(`این درخواست تأیید قبلاً در وضعیت ${row.status} قرار گرفته است.`), {
        status: 409,
        public: true,
        code: 'stale_approval',
        retryable: false,
      })
    }

    if (expectedRevision !== undefined && Number(expectedRevision) !== row.revision) {
      throw Object.assign(new Error('نسخهٔ طرح تغییر کرده است؛ تأیید قبلی معتبر نیست.'), {
        status: 409,
        public: true,
        code: 'stale_revision',
        retryable: false,
      })
    }

    if (!expectedGrantDigest || expectedGrantDigest !== row.grant_digest) {
      throw Object.assign(new Error('مشخصات فایل‌ها، حساب، بودجه یا مقصد تغییر کرده است.'), {
        status: 409,
        public: true,
        code: 'digest_mismatch',
        retryable: false,
      })
    }

    if (currentBoundSpec) {
      const liveDigest = computeGrantDigest({
        ...currentBoundSpec,
        projectId: row.project_id,
        runId: row.run_id,
        revision: row.revision,
      })
      if (liveDigest !== row.grant_digest) {
        run("UPDATE dev_approvals SET status = 'invalidated' WHERE id = ?", approvalId)
        throw Object.assign(
          new Error('فایل‌ها، حساب، بودجه یا مقصد از زمان صدور کارت تغییر کرده‌اند؛ تأیید مجدد لازم است.'),
          {
            status: 409,
            public: true,
            code: 'approval_invalidated',
            retryable: false,
          },
        )
      }
    }

    const nextStatus = decision === 'approve' ? 'approved' : 'rejected'
    run(
      'UPDATE dev_approvals SET status = ?, decided_by = ?, decided_at = ? WHERE id = ?',
      nextStatus,
      actorUid,
      ts,
      approvalId,
    )
    return getApproval(actorUid, approvalId)
  }

  function consumeGrant({ actorUid, approvalId, liveBoundSpec, scopeAction }) {
    const row = get('SELECT * FROM dev_approvals WHERE id = ?', approvalId)
    if (!row || row.owner_id !== actorUid) notFoundOrDenied()
    const ts = now()
    if (ts >= row.expires_at) {
      run("UPDATE dev_approvals SET status = 'expired' WHERE id = ?", approvalId)
      throw Object.assign(new Error('مجوز منقضی شده است.'), {
        status: 409,
        public: true,
        code: 'approval_expired',
      })
    }
    if (row.status !== 'approved') {
      throw Object.assign(new Error('مجوز معتبر و مصرف‌نشده وجود ندارد.'), {
        status: 409,
        public: true,
        code: 'grant_not_approved',
      })
    }
    if (scopeAction && row.scope_action !== scopeAction) {
      policyDenied('مجوز صادرشده برای این عملیات نیست.')
    }
    const liveDigest = computeGrantDigest({
      ...liveBoundSpec,
      projectId: row.project_id,
      runId: row.run_id,
      revision: row.revision,
    })
    if (liveDigest !== row.grant_digest) {
      run("UPDATE dev_approvals SET status = 'invalidated' WHERE id = ?", approvalId)
      throw Object.assign(
        new Error('تغییر فایل، حساب، بودجه یا مقصد باعث ابطال تأیید قبلی شد.'),
        {
          status: 409,
          public: true,
          code: 'approval_invalidated',
        },
      )
    }

    // One-time consumption per data-model.md ("تأیید اثر خاص یک‌بارمصرف است")
    const res = run(
      "UPDATE dev_approvals SET status = 'consumed', consumed_at = ? WHERE id = ? AND status = 'approved'",
      ts,
      approvalId,
    )
    if (!res.changes) {
      throw Object.assign(new Error('این مجوز قبلاً مصرف شده است.'), {
        status: 409,
        public: true,
        code: 'grant_already_consumed',
      })
    }
    return getApproval(actorUid, approvalId)
  }

  function getApproval(actorUid, approvalId) {
    const row = get('SELECT * FROM dev_approvals WHERE id = ?', approvalId)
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
    return {
      id: row.id,
      ownerId: row.owner_id,
      projectId: row.project_id,
      runId: row.run_id,
      revision: row.revision,
      scopeAction: row.scope_action,
      grantDigest: row.grant_digest,
      boundSpec: JSON.parse(row.bound_spec_json),
      status: row.status,
      decidedBy: row.decided_by,
      decidedAt: row.decided_at,
      consumedAt: row.consumed_at,
      expiresAt: row.expires_at,
      createdAt: row.created_at,
    }
  }

  return {
    validateProposalAgainstAllowlist,
    requestApproval,
    decideApproval,
    consumeGrant,
    getApproval,
    computeGrantDigest,
  }
}
