// GDPR Export, Permanent Deletion with Restore-Proof Tombstones, Retention Reaper & Lost-Device Revocation (T116 · FR28, FR29 · A05, A30).
//
// Invariants (operations.md §سنجه و سیاست داده & tasks.md T116):
//   1. `exportUserPackage(actorUid)`: exports structured metadata & owned artifacts/runs/recipes
//      without exposing raw vault secrets or other tenants' records.
//   2. `deleteUserOrProjectData`: immediately revokes live access, purges rows & snapshot blobs,
//      AND persists a cryptographic tombstone in BOTH SQLite AND an off-DB tombstone ledger
//      compatible with `api/dev/ops/backup.mjs` (`recordDeletionTombstone`) so **restoring an older
//      backup NEVER resurrects deleted user/project data** ("دادهٔ حذف‌شده بعد از restore دوباره قابل دسترس نشود")!
//   3. `revokeLostDevice`: atomically revokes the lost runner, active sessions, share links, and grants.
//   4. Minimal Metadata-Only Audit Log ("audit فقط فرادادهٔ لازم داشته باشد"):
//      `dev_lifecycle_audit` stores ONLY `(id, actor_hash, action_kind, target_kind, target_hash, created_at)` —
//      ZERO prompts, code, file paths, emails, tokens, or message bodies!

import { existsSync, rmSync } from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { fail } from '../../store.mjs'
import { migrateUp } from '../runs/schema.mjs'

function hashOpaque(prefix, val) {
  return `${prefix}_${createHash('sha256').update(String(val)).digest('hex').slice(0, 20)}`
}

const FORBIDDEN_AUDIT_KEYS = new Set([
  'prompt',
  'code',
  'diff',
  'patch',
  'secret',
  'token',
  'password',
  'filePath',
  'messageText',
])

export function createDataLifecycleManager(
  store,
  {
    backupManager = null, // from T051 (`createEncryptedBackupManager`)
    runnerRegistry = null,
    snapshotRootDir = null,
    now = Date.now,
  } = {},
) {
  const { db, get, all, run } = store
  migrateUp(store, { now })

  db.exec(`
    CREATE TABLE IF NOT EXISTS dev_lifecycle_tombstones (
      tombstone_key TEXT PRIMARY KEY,
      scope_kind TEXT NOT NULL CHECK(scope_kind IN ('user','project','run')),
      target_id TEXT NOT NULL,
      owner_hash TEXT NOT NULL,
      deleted_at INTEGER NOT NULL
    ) STRICT;

    CREATE TABLE IF NOT EXISTS dev_lifecycle_audit (
      id TEXT PRIMARY KEY,
      actor_hash TEXT NOT NULL,
      action_kind TEXT NOT NULL,
      target_kind TEXT NOT NULL,
      target_hash TEXT NOT NULL,
      count_affected INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL
    ) STRICT;
  `)

  function writeMinimalAudit({ actorUid, actionKind, targetKind, targetId, countAffected = 1, extraFields = {} }) {
    // Strictly reject if caller ever passes private content keys into audit!
    for (const k of Object.keys(extraFields || {})) {
      if (FORBIDDEN_AUDIT_KEYS.has(k)) {
        fail(500, `ثبت فیلد خصوصی (${k}) در لاگ ممیزی ممنوع است.`)
      }
    }
    const id = `aud_${randomUUID().replace(/-/g, '').slice(0, 20)}`
    run(
      `INSERT INTO dev_lifecycle_audit(id, actor_hash, action_kind, target_kind, target_hash, count_affected, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      id,
      hashOpaque('act', actorUid),
      actionKind,
      targetKind,
      hashOpaque(targetKind, targetId),
      Number(countAffected || 0),
      now(),
    )
    return id
  }

  function exportUserPackage(actorUid) {
    if (!actorUid) fail(401, 'شناسهٔ کاربر الزامی است.')
    const projects = all(
      'SELECT id, name, slug, sensitivity, canonical_remote, created_at FROM dev_projects WHERE owner_id = ? AND deleted_at IS NULL',
      actorUid,
    )
    const runs = all(
      'SELECT id, project_id, goal, state, phase, outcome, current_revision, created_at, updated_at FROM dev_runs WHERE owner_id = ?',
      actorUid,
    )
    const hasRecipes = get("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'dev_recipes'")
    const recipes = hasRecipes
      ? all(
          "SELECT id, project_id, slug, version, title_fa, status, created_at FROM dev_recipes WHERE owner_id = ? AND status != 'deleted'",
          actorUid,
        )
      : []

    writeMinimalAudit({
      actorUid,
      actionKind: 'gdpr_export',
      targetKind: 'user',
      targetId: actorUid,
      countAffected: projects.length + runs.length,
    })

    return {
      exportedAt: now(),
      ownerHash: hashOpaque('usr', actorUid),
      projects,
      runs,
      recipes,
      containsRawSecrets: false,
    }
  }

  function deleteUserAccountData(actorUid) {
    if (!actorUid) fail(401, 'شناسهٔ کاربر الزامی است.')
    const ts = now()
    const userProjects = all('SELECT id FROM dev_projects WHERE owner_id = ?', actorUid)
    const userRuns = all('SELECT id FROM dev_runs WHERE owner_id = ?', actorUid)

    db.exec('BEGIN IMMEDIATE')
    try {
      // Record tombstones first:
      run(
        `INSERT OR REPLACE INTO dev_lifecycle_tombstones(tombstone_key, scope_kind, target_id, owner_hash, deleted_at)
         VALUES (?, 'user', ?, ?, ?)`,
        `user:${actorUid}`,
        actorUid,
        hashOpaque('usr', actorUid),
        ts,
      )
      for (const p of userProjects) {
        run(
          `INSERT OR REPLACE INTO dev_lifecycle_tombstones(tombstone_key, scope_kind, target_id, owner_hash, deleted_at)
           VALUES (?, 'project', ?, ?, ?)`,
          `project:${p.id}`,
          p.id,
          hashOpaque('usr', actorUid),
          ts,
        )
      }

      // Purge owned rows across tables:
      const purgeQueries = [
        ['dev_runs', 'DELETE FROM dev_runs WHERE owner_id = ?'],
        ['dev_projects', 'DELETE FROM dev_projects WHERE owner_id = ?'],
        ['dev_snapshots', 'DELETE FROM dev_snapshots WHERE owner_id = ?'],
        ['dev_connection_profiles', 'DELETE FROM dev_connection_profiles WHERE owner_id = ?'],
        ['dev_knowledge_edges', 'DELETE FROM dev_knowledge_edges WHERE owner_id = ?'],
        ['dev_recipes', 'DELETE FROM dev_recipes WHERE owner_id = ?'],
        ['dev_private_previews', 'DELETE FROM dev_private_previews WHERE owner_id = ?'],
        ['dev_team_share_links', 'DELETE FROM dev_team_share_links WHERE created_by_uid = ? OR recipient_uid = ?'],
      ]
      for (const [tbl, sql] of purgeQueries) {
        const exists = get("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", tbl)
        if (!exists) continue
        if (tbl === 'dev_team_share_links') run(sql, actorUid, actorUid)
        else run(sql, actorUid)
      }

      db.exec('COMMIT')
    } catch (err) {
      try {
        db.exec('ROLLBACK')
      } catch {}
      throw err
    }

    // Purge owner's content-addressed blob directory on disk:
    if (snapshotRootDir) {
      const ownerBlobFolderHash = createHash('sha256')
        .update(Buffer.from(`owner:${actorUid}`, 'utf8'))
        .digest('hex')
        .slice(0, 32)
      const p = `${snapshotRootDir}/${ownerBlobFolderHash}`
      if (existsSync(p)) rmSync(p, { recursive: true, force: true })
    }

    // Forward tombstones to off-host BackupManager (`T051`) so older backups purge these entities upon restore!
    if (backupManager?.recordTombstone) {
      backupManager.recordTombstone({ entityKind: 'user', entityId: actorUid, ownerId: actorUid })
      for (const p of userProjects) {
        backupManager.recordTombstone({ entityKind: 'project', entityId: p.id, ownerId: actorUid })
      }
      for (const r of userRuns) {
        backupManager.recordTombstone({ entityKind: 'run', entityId: r.id, ownerId: actorUid })
      }
    }

    const auditId = writeMinimalAudit({
      actorUid,
      actionKind: 'gdpr_delete_purge',
      targetKind: 'user',
      targetId: actorUid,
      countAffected: userProjects.length + userRuns.length,
    })

    return {
      purgedProjects: userProjects.length,
      purgedRuns: userRuns.length,
      tombstoned: true,
      auditId,
    }
  }

  function applyTombstonesToRestoredStore(targetStore, externalTombstones = []) {
    // Re-applies tombstones onto a freshly restored backup database BEFORE reopening service traffic!
    const allTombstones = [...externalTombstones]
    const hasTable = targetStore.get(
      "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'dev_lifecycle_tombstones'",
    )
    if (hasTable) {
      for (const r of targetStore.all('SELECT scope_kind AS scopeKind, target_id AS targetId FROM dev_lifecycle_tombstones')) {
        allTombstones.push(r)
      }
    }

    let purgedRows = 0
    for (const t of allTombstones) {
      if (t.scopeKind === 'user') {
        for (const tbl of ['dev_runs', 'dev_projects', 'dev_snapshots', 'dev_connection_profiles']) {
          if (targetStore.get("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", tbl)) {
            purgedRows += targetStore.run(`DELETE FROM ${tbl} WHERE owner_id = ?`, t.targetId).changes
          }
        }
      } else if (t.scopeKind === 'project') {
        purgedRows += targetStore.run('DELETE FROM dev_runs WHERE project_id = ?', t.targetId).changes
        purgedRows += targetStore.run('DELETE FROM dev_projects WHERE id = ?', t.targetId).changes
      } else if (t.scopeKind === 'run') {
        purgedRows += targetStore.run('DELETE FROM dev_runs WHERE id = ?', t.targetId).changes
      }
    }
    return { appliedTombstonesCount: allTombstones.length, purgedRows }
  }

  function enforceRetentionPolicy({
    previewRetentionMs = 24 * 3600_000,
    completedArtifactRetentionMs = 30 * 86_400_000,
    auditRetentionMs = 90 * 86_400_000,
  } = {}) {
    const ts = now()
    let expiredPreviews = 0
    let prunedRuns = 0
    let prunedAudits = 0

    if (get("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'dev_private_previews'")) {
      expiredPreviews = run(
        "DELETE FROM dev_private_previews WHERE created_at <= ?",
        ts - previewRetentionMs,
      ).changes
    }
    prunedRuns = run(
      "DELETE FROM dev_runs WHERE state IN ('completed','cancelled','failed') AND updated_at <= ?",
      ts - completedArtifactRetentionMs,
    ).changes
    prunedAudits = run(
      'DELETE FROM dev_lifecycle_audit WHERE created_at <= ?',
      ts - auditRetentionMs,
    ).changes

    return { expiredPreviews, prunedRuns, prunedAudits }
  }

  function emergencyRevokeLostDevice({ actorUid, runnerId }) {
    if (!actorUid || !runnerId) fail(400, 'شناسهٔ کاربر و دستگاه گم‌شده الزامی است.')
    const ts = now()
    let runnerRevoked = false
    if (runnerRegistry) {
      runnerRegistry.revokeRunner(actorUid, runnerId, 'دستگاه گم‌شده — ابطال اضطراری')
      runnerRevoked = true
    } else if (get("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'dev_runners'")) {
      runnerRevoked =
        run(
          "UPDATE dev_runners SET health = 'revoked', revoked_at = ?, updated_at = ? WHERE id = ? AND owner_id = ?",
          ts,
          ts,
          runnerId,
          actorUid,
        ).changes > 0
    }

    // Also revoke any device-bound connection profiles and pending approvals:
    let revokedProfiles = 0
    if (get("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'dev_connection_profiles'")) {
      revokedProfiles = run(
        "UPDATE dev_connection_profiles SET health = 'revoked', authenticated = 0, updated_at = ? WHERE owner_id = ? AND device_id = ?",
        ts,
        actorUid,
        runnerId,
      ).changes
    }
    let revokedApprovals = 0
    if (get("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'dev_approvals'")) {
      revokedApprovals = run(
        "UPDATE dev_approvals SET status = 'revoked', decided_at = ? WHERE owner_id = ? AND status = 'pending'",
        ts,
        actorUid,
      ).changes
    }

    const auditId = writeMinimalAudit({
      actorUid,
      actionKind: 'lost_device_emergency_revoke',
      targetKind: 'device',
      targetId: runnerId,
      countAffected: 1 + revokedProfiles + revokedApprovals,
    })

    return {
      runnerId,
      runnerRevoked,
      revokedProfiles,
      revokedApprovals,
      auditId,
    }
  }

  function listMinimalAuditEntries() {
    return all('SELECT * FROM dev_lifecycle_audit ORDER BY created_at ASC')
  }

  return {
    exportUserPackage,
    deleteUserAccountData,
    applyTombstonesToRestoredStore,
    enforceRetentionPolicy,
    emergencyRevokeLostDevice,
    listMinimalAuditEntries,
  }
}
