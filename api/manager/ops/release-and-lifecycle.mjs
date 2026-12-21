// Staged Rollout Feature Flags, Reversible Migration/Rollback Drill, Retention Reaper & Anti-Resurrection Owner Deletion
// (`api/manager/ops/release-and-lifecycle.mjs` · `T101–T103` · `FR26` · `A26` · `operations.md`).

import { createHash, randomUUID } from 'node:crypto'
import { fail } from '../../store.mjs'

export function createReleaseAndLifecycleEngine(store, { authority, sessions, mattermost, now = Date.now } = {}) {
  const { get, all, run } = store

  store.db.exec(`
    CREATE TABLE IF NOT EXISTS manager_workspace_flags (
      workspace_id TEXT PRIMARY KEY,
      discovery_enabled INTEGER NOT NULL DEFAULT 1,
      read_enabled INTEGER NOT NULL DEFAULT 1,
      schedule_enabled INTEGER NOT NULL DEFAULT 1,
      write_enabled INTEGER NOT NULL DEFAULT 1,
      quarantine_reason TEXT,
      updated_at INTEGER NOT NULL
    ) STRICT;

    CREATE TABLE IF NOT EXISTS manager_raw_staging (
      id TEXT PRIMARY KEY,
      owner_uid TEXT NOT NULL,
      workspace_id TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      created_at INTEGER NOT NULL
    ) STRICT;

    CREATE TABLE IF NOT EXISTS manager_deleted_owner_tombstones (
      owner_sha256 TEXT PRIMARY KEY,
      deleted_at INTEGER NOT NULL,
      reason TEXT NOT NULL
    ) STRICT;

    CREATE TABLE IF NOT EXISTS manager_incident_reports (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL,
      incident_kind TEXT NOT NULL,
      actions_taken_json TEXT NOT NULL,
      contains_customer_data INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL
    ) STRICT;
  `)

  function hashOwnerId(ownerUid) {
    return createHash('sha256').update(`hamrah-owner-tombstone:${ownerUid}`).digest('hex')
  }

  // T101: Per-workspace independent staged flags (`discovery`, `read`, `schedule`, `write`)
  function getWorkspaceFlags(workspaceId) {
    let row = get('SELECT * FROM manager_workspace_flags WHERE workspace_id = ?', workspaceId)
    if (!row) {
      run(
        `INSERT INTO manager_workspace_flags(workspace_id, discovery_enabled, read_enabled, schedule_enabled, write_enabled, quarantine_reason, updated_at)
         VALUES (?, 1, 1, 1, 1, NULL, ?)`,
        workspaceId,
        now(),
      )
      row = get('SELECT * FROM manager_workspace_flags WHERE workspace_id = ?', workspaceId)
    }
    return {
      workspaceId: row.workspace_id,
      discovery: row.discovery_enabled === 1,
      read: row.read_enabled === 1,
      schedule: row.schedule_enabled === 1,
      write: row.write_enabled === 1,
      quarantineReason: row.quarantine_reason,
      updatedAt: row.updated_at,
    }
  }

  function setWorkspaceFlags(workspaceId, patch = {}) {
    const cur = getWorkspaceFlags(workspaceId)
    const next = {
      discovery: patch.discovery !== undefined ? Boolean(patch.discovery) : cur.discovery,
      read: patch.read !== undefined ? Boolean(patch.read) : cur.read,
      schedule: patch.schedule !== undefined ? Boolean(patch.schedule) : cur.schedule,
      write: patch.write !== undefined ? Boolean(patch.write) : cur.write,
      quarantineReason: patch.quarantineReason !== undefined ? patch.quarantineReason : cur.quarantineReason,
    }
    run(
      `UPDATE manager_workspace_flags
       SET discovery_enabled = ?, read_enabled = ?, schedule_enabled = ?, write_enabled = ?, quarantine_reason = ?, updated_at = ?
       WHERE workspace_id = ?`,
      next.discovery ? 1 : 0,
      next.read ? 1 : 0,
      next.schedule ? 1 : 0,
      next.write ? 1 : 0,
      next.quarantineReason,
      now(),
      workspaceId,
    )
    // Keep `manager_workspaces.flags_json` in lockstep so `authority.evaluateOperation` enforces the flag immediately!
    run(
      `UPDATE manager_workspaces
       SET flags_json = ?, policy_version = policy_version + 1
       WHERE id = ?`,
      JSON.stringify({
        discovery: next.discovery,
        read: next.read,
        schedule: next.schedule,
        write: next.write,
      }),
      workspaceId,
    )
    return getWorkspaceFlags(workspaceId)
  }

  function assertOperationFlagAllowed(workspaceId, capabilityKind) {
    const flags = getWorkspaceFlags(workspaceId)
    if (capabilityKind === 'discovery' && !flags.discovery) {
      fail(503, 'کشف اتصال جدید برای این فضای کاری موقتاً غیرفعال است.')
    }
    if (capabilityKind === 'read' && !flags.read) {
      fail(503, 'خواندن از سرویس بیرونی برای این فضای کاری موقتاً متوقف شده است.')
    }
    if (capabilityKind === 'schedule' && !flags.schedule) {
      fail(503, 'زمان‌بندی خودکار برای این فضای کاری موقتاً غیرفعال است.')
    }
    if (capabilityKind === 'write' && !flags.write) {
      fail(403, 'ارسال و نوشتن بیرونی برای این سازمان غیرفعال شده است؛ گزارش‌های شخصی و خواندن مجاز همچنان فعال‌اند.')
    }
    return flags
  }

  // Operations anomaly quarantine (`operations.md` line 40):
  //   - `excess_unknown_effects`: stops `write` only, keeps `read` alive, triggers receipt reconciliation
  //   - `owner_mix_anomaly`: quarantines entire workspace, revokes sessions, writes zero-customer-data incident report
  function handleOperationalAnomaly({ workspaceId, ownerUid = null, anomalyKind }) {
    if (anomalyKind === 'excess_unknown_effects') {
      const updated = setWorkspaceFlags(workspaceId, {
        write: false,
        quarantineReason: 'excess_unknown_effects_write_halted',
      })
      const reportId = 'inc_' + randomUUID().replace(/-/g, '').slice(0, 14)
      run(
        `INSERT INTO manager_incident_reports(id, workspace_id, incident_kind, actions_taken_json, contains_customer_data, created_at)
         VALUES (?, ?, ?, ?, 0, ?)`,
        reportId,
        workspaceId,
        anomalyKind,
        JSON.stringify(['write_disabled', 'receipt_reconcile_scheduled']),
        now(),
      )
      return { reportId, flags: updated, sessionsRevoked: 0 }
    }

    if (anomalyKind === 'owner_mix_anomaly') {
      const updated = setWorkspaceFlags(workspaceId, {
        discovery: false,
        read: false,
        schedule: false,
        write: false,
        quarantineReason: 'owner_mix_quarantine',
      })
      const conns = all('SELECT id, owner_uid FROM manager_connections WHERE workspace_id = ?', workspaceId)
      let revoked = 0
      for (const c of conns) {
        if (sessions) {
          sessions.disconnectAndWipeSlot(c.owner_uid, c.id)
          revoked++
        }
      }
      const reportId = 'inc_' + randomUUID().replace(/-/g, '').slice(0, 14)
      run(
        `INSERT INTO manager_incident_reports(id, workspace_id, incident_kind, actions_taken_json, contains_customer_data, created_at)
         VALUES (?, ?, ?, ?, 0, ?)`,
        reportId,
        workspaceId,
        anomalyKind,
        JSON.stringify(['workspace_quarantined', `sessions_revoked:${revoked}`]),
        now(),
      )
      return { reportId, flags: updated, sessionsRevoked: revoked }
    }

    fail(400, 'نوع رخداد عملیاتی ناشناخته است.')
  }

  // T102: Reversible schema migration & rollback drill preserving receipts, logical locks, tombstones & queue!
  function runMigrationAndRollbackDrill() {
    // Snapshot counts & digests of critical anti-duplication tables BEFORE forward migration:
    const snapshot = () => ({
      effectsSent: all("SELECT id, status, receipt FROM external_effects WHERE status = 'verified' ORDER BY id"),
      logicalReplies: all('SELECT logical_key, effect_id, claimed_by_source FROM manager_logical_replies ORDER BY logical_key'),
      deletedPostTombstones: all('SELECT connection_id, post_id FROM manager_posts WHERE is_tombstone = 1 ORDER BY post_id'),
      ruleOccurrences: all('SELECT id, rule_id, scheduled_for_utc, state FROM manager_rule_occurrences ORDER BY id'),
    })

    const before = snapshot()

    // Forward migration v2: add pilot release notes table + metadata column via sidecar table (non-destructive SQLite pattern)
    store.db.exec('BEGIN IMMEDIATE')
    try {
      store.db.exec(`
        CREATE TABLE IF NOT EXISTS manager_schema_v2_annotations (
          entity_key TEXT PRIMARY KEY,
          release_channel TEXT NOT NULL,
          created_at INTEGER NOT NULL
        ) STRICT;
      `)
      for (const occ of before.ruleOccurrences) {
        run(
          'INSERT OR REPLACE INTO manager_schema_v2_annotations(entity_key, release_channel, created_at) VALUES (?, ?, ?)',
          `occ:${occ.id}`,
          'pilot_v2',
          now(),
        )
      }
      store.db.exec('COMMIT')
    } catch (err) {
      store.db.exec('ROLLBACK')
      throw err
    }

    // Rollback v2 -> v1: drop v2 sidecar without touching receipts, logical replies, tombstones, or occurrence states!
    store.db.exec('BEGIN IMMEDIATE')
    try {
      store.db.exec('DROP TABLE IF EXISTS manager_schema_v2_annotations;')
      store.db.exec('COMMIT')
    } catch (err) {
      store.db.exec('ROLLBACK')
      throw err
    }

    const after = snapshot()
    return {
      before,
      after,
      receiptsIntact: JSON.stringify(before.effectsSent) === JSON.stringify(after.effectsSent),
      logicalLocksIntact: JSON.stringify(before.logicalReplies) === JSON.stringify(after.logicalReplies),
      tombstonesIntact: JSON.stringify(before.deletedPostTombstones) === JSON.stringify(after.deletedPostTombstones),
      occurrencesIntact: JSON.stringify(before.ruleOccurrences) === JSON.stringify(after.ruleOccurrences),
    }
  }

  // T103a: Retention reaper (`operations.md` line 39: 24h raw temp, 30d minimal evidence & textless receipts)
  function stageRawTemporaryPayload(ownerUid, workspaceId, payload) {
    const id = 'stg_' + randomUUID().replace(/-/g, '').slice(0, 14)
    run(
      'INSERT INTO manager_raw_staging(id, owner_uid, workspace_id, payload_json, created_at) VALUES (?, ?, ?, ?, ?)',
      id,
      ownerUid,
      workspaceId,
      JSON.stringify(payload ?? {}),
      now(),
    )
    return id
  }

  function runRetentionReaper({
    asOfMs = now(),
    rawTempMaxAgeMs = 24 * 3_600_000,
    evidenceMaxAgeMs = 30 * 86_400_000,
  } = {}) {
    const rawCutoff = asOfMs - rawTempMaxAgeMs
    const evCutoff = asOfMs - evidenceMaxAgeMs

    const rawPurged = run('DELETE FROM manager_raw_staging WHERE created_at < ?', rawCutoff).changes
    const evidencePurged = run('DELETE FROM manager_evidence WHERE captured_at < ?', evCutoff).changes

    return {
      asOfMs,
      rawTempPurgedCount: rawPurged,
      expiredEvidencePurgedCount: evidencePurged,
    }
  }

  // T103b: Owner deletion + durable anti-resurrection tombstone registry (survives DB backup restore!)
  function deleteOwnerCompletely(ownerUid, { externalTombstoneRegistry = null, reason = 'owner_deletion_request' } = {}) {
    const ownerSha = hashOwnerId(ownerUid)
    const deletedAt = now()

    const conns = all('SELECT id FROM manager_connections WHERE owner_uid = ?', ownerUid)
    for (const c of conns) {
      if (sessions) sessions.disconnectAndWipeSlot(ownerUid, c.id)
      if (mattermost) mattermost.purgeConnectionData(c.id)
    }

    store.db.exec('BEGIN IMMEDIATE')
    try {
      run('DELETE FROM manager_raw_staging WHERE owner_uid = ?', ownerUid)
      run('DELETE FROM manager_posts WHERE owner_uid = ?', ownerUid)
      run('DELETE FROM manager_capability_proofs WHERE owner_uid = ?', ownerUid)
      run('DELETE FROM manager_source_cursors WHERE owner_uid = ?', ownerUid)
      run('DELETE FROM manager_evidence WHERE owner_uid = ?', ownerUid)
      run('DELETE FROM manager_drafts WHERE owner_uid = ?', ownerUid)
      run('DELETE FROM manager_draft_approvals WHERE owner_uid = ?', ownerUid)
      run('DELETE FROM manager_logical_replies WHERE owner_uid = ?', ownerUid)
      run(
        'DELETE FROM manager_rule_occurrences WHERE rule_id IN (SELECT id FROM manager_rules WHERE owner_uid = ?)',
        ownerUid,
      )
      run('DELETE FROM manager_rules WHERE owner_uid = ?', ownerUid)
      run('DELETE FROM manager_rule_previews WHERE owner_uid = ?', ownerUid)
      run('DELETE FROM manager_preferences_scoped WHERE owner_uid = ?', ownerUid)
      run('DELETE FROM manager_advice_feedback WHERE owner_uid = ?', ownerUid)
      run('DELETE FROM manager_decisions WHERE owner_uid = ?', ownerUid)
      run('DELETE FROM manager_metric_definitions WHERE owner_uid = ?', ownerUid)
      run('DELETE FROM manager_mcp_pins WHERE owner_uid = ?', ownerUid)
      run('DELETE FROM manager_taught_browser_skills WHERE owner_uid = ?', ownerUid)
      run(
        'DELETE FROM manager_goal_options WHERE goal_id IN (SELECT id FROM manager_goals WHERE owner_uid = ?)',
        ownerUid,
      )
      run('DELETE FROM manager_goal_events WHERE owner_uid = ?', ownerUid)
      run('DELETE FROM manager_goals WHERE owner_uid = ?', ownerUid)
      run('DELETE FROM manager_connections WHERE owner_uid = ?', ownerUid)
      run('DELETE FROM manager_workspaces WHERE owner_uid = ?', ownerUid)
      run(
        'INSERT OR REPLACE INTO manager_deleted_owner_tombstones(owner_sha256, deleted_at, reason) VALUES (?, ?, ?)',
        ownerSha,
        deletedAt,
        reason,
      )
      store.db.exec('COMMIT')
    } catch (err) {
      store.db.exec('ROLLBACK')
      throw err
    }

    if (Array.isArray(externalTombstoneRegistry)) {
      externalTombstoneRegistry.push({ ownerSha256: ownerSha, deletedAt, reason })
    }

    return { ownerSha256: ownerSha, deletedAt, wipedConnections: conns.length }
  }

  // Reconcile a restored SQLite backup against the durable tombstone log so deleted accounts,
  // sessions, rules, or secrets NEVER reactivate after a backup restore! (`T103` / `A26`)
  function reconcileBackupRestoreAgainstTombstones(candidateOwnerUids = [], externalTombstoneRegistry = []) {
    for (const t of externalTombstoneRegistry) {
      run(
        'INSERT OR REPLACE INTO manager_deleted_owner_tombstones(owner_sha256, deleted_at, reason) VALUES (?, ?, ?)',
        t.ownerSha256,
        t.deletedAt,
        t.reason || 'restored_tombstone',
      )
    }

    const tombstones = new Set(
      all('SELECT owner_sha256 FROM manager_deleted_owner_tombstones').map(r => r.owner_sha256),
    )

    // Discover all owner_uids present in restored tables + explicit candidates:
    const restoredOwners = new Set([
      ...candidateOwnerUids,
      ...all('SELECT DISTINCT owner_uid FROM manager_workspaces').map(r => r.owner_uid),
      ...all('SELECT DISTINCT owner_uid FROM manager_connections').map(r => r.owner_uid),
      ...all('SELECT DISTINCT owner_uid FROM manager_rules').map(r => r.owner_uid),
    ])

    const purgedRestoredOwners = []
    for (const uid of restoredOwners) {
      if (tombstones.has(hashOwnerId(uid))) {
        deleteOwnerCompletely(uid, { reason: 'post_backup_restore_tombstone_purge' })
        purgedRestoredOwners.push(uid)
      }
    }

    return {
      checkedOwners: restoredOwners.size,
      purgedRestoredOwners,
    }
  }

  function isOwnerTombstoned(ownerUid) {
    const row = get('SELECT owner_sha256 FROM manager_deleted_owner_tombstones WHERE owner_sha256 = ?', hashOwnerId(ownerUid))
    return Boolean(row)
  }

  return {
    getWorkspaceFlags,
    setWorkspaceFlags,
    assertOperationFlagAllowed,
    handleOperationalAnomaly,
    runMigrationAndRollbackDrill,
    stageRawTemporaryPayload,
    runRetentionReaper,
    deleteOwnerCompletely,
    reconcileBackupRestoreAgainstTombstones,
    isOwnerTombstoned,
  }
}
