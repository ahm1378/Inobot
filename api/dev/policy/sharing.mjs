// Teammate Help Request, Sanitized Diff Sharing, Project Ownership Transfer & Instant Departure Revocation (T111 · FR25, FR28 · A05, A18).
//
// Invariants (tasks.md T111):
//   1. Sanitized Diff Sharing (`createSanitizedDiffShare`): strips inline secrets/tokens from diff hunks
//      and issues a token bound to `(projectId, creatorUid, recipientUid, expiresAt)`.
//   2. Member Departure Revocation ("خروج عضو token و لینک وی را بی‌اثر کند"):
//      Removing a member (`removeMemberAndRevokeAccess`) atomically revokes their `dev_project_acl` row
//      AND invalidates every share link/token created BY or FOR that member!
//   3. Ownership Transfer without Personal Account Leakage ("حساب شخصی‌اش به جانشین منتقل نشود"):
//      `transferProjectOwnership` transfers `dev_projects.owner_id` and active project runs to the
//      successor teammate while keeping `0` of the former owner's personal `dev_connection_profiles`
//      accessible to the successor (clearing personal `dev_project_defaults` bindings)!

import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { fail } from '../../store.mjs'
import { migrateUp } from '../runs/schema.mjs'
import { notFoundOrDenied, policyDenied } from './acl.mjs'

const DIFF_SECRET_REDACT_RE =
  /(?:sk-(?:or|ant|proj|live)-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{16,}|glpat-[A-Za-z0-9_-]{12,}|AKIA[0-9A-Z]{16}|Bearer\s+[A-Za-z0-9._-]{16,})/g

function sha256Hex(val) {
  return createHash('sha256').update(String(val)).digest('hex')
}

export function sanitizeSharedDiff(rawDiffText) {
  return String(rawDiffText || '').replace(DIFF_SECRET_REDACT_RE, '[REDACTED_SECRET]')
}

export function createTeamSharingAndTransferManager(store, { policy, now = Date.now } = {}) {
  const { db, get, run } = store
  migrateUp(store, { now })

  db.exec(`
    CREATE TABLE IF NOT EXISTS dev_team_share_links (
      id TEXT PRIMARY KEY,
      token_digest TEXT NOT NULL UNIQUE,
      project_id TEXT NOT NULL,
      run_id TEXT NOT NULL,
      created_by_uid TEXT NOT NULL,
      recipient_uid TEXT,
      note_fa TEXT NOT NULL DEFAULT '',
      sanitized_diff TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      revoked_at INTEGER,
      created_at INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS dev_share_proj_member ON dev_team_share_links(project_id, created_by_uid, recipient_uid);
  `)

  function createHelpShareLink({
    actorUid,
    projectId,
    projectOwnerId,
    runId,
    recipientUid = null,
    rawDiffText,
    noteFa = 'درخواست هم‌فکری روی این تغییر',
    ttlMs = 24 * 3600_000,
  }) {
    policy.authorize(policy.userPrincipal(actorUid), 'artifact:read', {
      kind: 'run',
      id: runId,
      ownerId: projectOwnerId,
      projectId,
    })

    if (recipientUid) {
      const recRole = policy.effectiveProjectRole(recipientUid, { ownerId: projectOwnerId, projectId })
      if (!recRole) {
        policyDenied('گیرندهٔ لینک اشتراک باید عضو مجاز همین پروژه باشد.')
      }
    }

    const rawToken = `shl_${randomBytes(24).toString('base64url')}`
    const id = `shr_${randomUUID().replace(/-/g, '').slice(0, 20)}`
    const ts = now()
    const cleanDiff = sanitizeSharedDiff(rawDiffText)

    run(
      `INSERT INTO dev_team_share_links(
         id, token_digest, project_id, run_id, created_by_uid, recipient_uid,
         note_fa, sanitized_diff, expires_at, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      sha256Hex(rawToken),
      projectId,
      runId,
      actorUid,
      recipientUid,
      noteFa,
      cleanDiff,
      ts + ttlMs,
      ts,
    )

    return {
      shareId: id,
      shareToken: rawToken,
      sanitizedDiff: cleanDiff,
      expiresAt: ts + ttlMs,
    }
  }

  function readSharedDiffByToken({ actorUid, shareToken, projectOwnerId }) {
    if (!shareToken) notFoundOrDenied()
    const row = get('SELECT * FROM dev_team_share_links WHERE token_digest = ?', sha256Hex(shareToken))
    if (!row) notFoundOrDenied()

    const ts = now()
    if (row.revoked_at !== null || row.expires_at <= ts) {
      throw Object.assign(new Error('لینک اشتراک منقضی یا لغو شده است.'), {
        status: 410,
        public: true,
        code: 'share_link_revoked_or_expired',
      })
    }

    if (row.recipient_uid && row.recipient_uid !== actorUid) {
      notFoundOrDenied()
    }

    // Verify viewer STILL holds live active membership on the project!
    const liveRole = policy.effectiveProjectRole(actorUid, {
      ownerId: projectOwnerId,
      projectId: row.project_id,
    })
    if (!liveRole) notFoundOrDenied()

    return {
      shareId: row.id,
      projectId: row.project_id,
      runId: row.run_id,
      noteFa: row.note_fa,
      sanitizedDiff: row.sanitized_diff,
    }
  }

  function removeMemberAndRevokeAccess({
    actorUid,
    projectId,
    projectOwnerId,
    departingUid,
  }) {
    policy.revokeProjectRole({
      actorUid,
      projectId,
      projectOwnerId,
      targetUid: departingUid,
      now: now(),
    })

    const ts = now()
    const invalidated = run(
      `UPDATE dev_team_share_links
          SET revoked_at = ?
        WHERE project_id = ?
          AND revoked_at IS NULL
          AND (created_by_uid = ? OR recipient_uid = ?)`,
      ts,
      projectId,
      departingUid,
      departingUid,
    )

    return {
      projectId,
      departingUid,
      roleRevoked: true,
      invalidatedShareLinksCount: invalidated.changes,
    }
  }

  function transferProjectOwnership({
    currentOwnerUid,
    projectId,
    newOwnerUid,
    retainFormerOwnerRole = 'reviewer', // or null to remove former owner completely
  }) {
    const proj = get('SELECT * FROM dev_projects WHERE id = ?', projectId)
    if (!proj || proj.owner_id !== currentOwnerUid) notFoundOrDenied()
    if (currentOwnerUid === newOwnerUid) fail(400, 'مالک جدید باید کاربر متفاوتی باشد.')

    // Successor must exist in `accounts` and be an active project member:
    const successorRole = policy.effectiveProjectRole(newOwnerUid, {
      ownerId: currentOwnerUid,
      projectId,
    })
    if (!successorRole) {
      policyDenied('جانشین مالکیت باید ابتدا عضو پروژه باشد.')
    }

    const ts = now()
    db.exec('BEGIN IMMEDIATE')
    try {
      // 1. Update project owner:
      run('UPDATE dev_projects SET owner_id = ?, updated_at = ? WHERE id = ?', newOwnerUid, ts, projectId)
      run('UPDATE dev_project_acl SET owner_id = ? WHERE project_id = ?', newOwnerUid, projectId)

      // 2. Remove newOwner's subordinate ACL row (they are now `project_owner` via `dev_projects.owner_id`)
      //    and set or revoke former owner's access:
      run('DELETE FROM dev_project_acl WHERE project_id = ? AND uid = ?', projectId, newOwnerUid)
      if (retainFormerOwnerRole) {
        run(
          `INSERT INTO dev_project_acl(project_id, owner_id, uid, role, granted_by, created_at, revoked_at)
           VALUES (?, ?, ?, ?, ?, ?, NULL)
           ON CONFLICT(project_id, uid) DO UPDATE SET owner_id = excluded.owner_id, role = excluded.role, revoked_at = NULL`,
          projectId,
          newOwnerUid,
          currentOwnerUid,
          retainFormerOwnerRole,
          newOwnerUid,
          ts,
        )
      }

      // 3. CRITICAL T111 INVARIANT ("حساب شخصی‌اش به جانشین منتقل نشود"):
      //    NEVER transfer `dev_connection_profiles` (`owner_id = currentOwnerUid` stays strictly with `currentOwnerUid`!),
      //    AND clear any project-default bindings pointing to `currentOwnerUid`'s personal accounts!
      const hasProjectDefaults = get(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'dev_project_defaults'",
      )
      if (hasProjectDefaults) {
        run('DELETE FROM dev_project_defaults WHERE project_id = ?', projectId)
      }

      // Also scrub personal account bindings on unfinished draft/paused runs of this project so successor cannot execute under former owner's personal credentials:
      run(
        `UPDATE dev_run_bindings
            SET account_bindings_json = '[]'
          WHERE run_id IN (SELECT id FROM dev_runs WHERE project_id = ? AND state NOT IN ('completed','cancelled','failed'))`,
        projectId,
      )

      db.exec('COMMIT')
    } catch (err) {
      try {
        db.exec('ROLLBACK')
      } catch {}
      throw err
    }

    return {
      projectId,
      previousOwnerUid: currentOwnerUid,
      newOwnerUid,
      personalAccountsTransferredCount: 0,
      formerOwnerPersonalDefaultsCleared: true,
    }
  }

  return {
    createHelpShareLink,
    readSharedDiffByToken,
    removeMemberAndRevokeAccess,
    transferProjectOwnership,
  }
}
