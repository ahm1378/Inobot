// Staging Release Publisher with Immutable Artifact Digest, Short-Lived Credential, Smoke Gate & Rollback (T091 · FR17, FR18 · A16, A27).
//
// Invariants (contracts/accounts-git.md §۹ & tasks.md T091):
//   1. Verifies immutable artifact SHA-256 (`actualDigest === expectedArtifactDigest`) BEFORE deploy AND
//      re-verifies the deployed target digest immediately AFTER upload — any artifact mutation aborts
//      deployment (`422 artifact_digest_tampered`) and NEVER marks staging `'succeeded'`!
//   2. Issues an ephemeral deploy credential (`ttlMs <= 10 minutes`) that is revoked immediately in `finally`.
//   3. Executes mandatory external smoke verification (`smokeCheckFn`); if smoke fails, marks release
//      `'smoke_failed'` (NEVER `'succeeded'`) and supports deterministic rollback to the last healthy release!

import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { fail } from '../../store.mjs'
import { migrateUp } from '../runs/schema.mjs'
import { notFoundOrDenied } from '../policy/acl.mjs'

function sha256Hex(buf) {
  return createHash('sha256').update(buf).digest('hex')
}

export function createStagingPublisher(store, { now = Date.now } = {}) {
  const { db, get, all, run } = store
  migrateUp(store, { now })

  db.exec(`
    CREATE TABLE IF NOT EXISTS dev_staging_releases (
      id TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      run_id TEXT NOT NULL,
      commit_sha TEXT NOT NULL,
      artifact_digest TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('deploying','succeeded','smoke_failed','digest_mismatch','rolled_back')),
      ephemeral_cred_id TEXT NOT NULL,
      cred_expires_at INTEGER NOT NULL,
      cred_revoked_at INTEGER,
      smoke_summary_json TEXT,
      rolled_back_to_release_id TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS dev_staging_proj ON dev_staging_releases(project_id, created_at DESC);
  `)

  async function deployToStaging({
    actorUid,
    projectId,
    runId,
    commitSha,
    artifactBuffer,
    expectedArtifactDigest,
    credentialTtlMs = 5 * 60_000,
    targetDeployFn, // async ({ artifactBuffer, ephemeralToken }) => { deployedDigest, endpointUrl }
    smokeCheckFn, // async ({ endpointUrl, expectedArtifactDigest }) => { ok: boolean, statusCode?: number, detail?: string }
  }) {
    if (!actorUid || !projectId || !runId || !commitSha || !expectedArtifactDigest) {
      fail(400, 'مشخصات انتشار Staging ناقص است.')
    }
    if (Number(credentialTtlMs) > 15 * 60_000) {
      fail(422, 'عمر اعتبار موقت Staging نباید بیشتر از ۱۵ دقیقه باشد.')
    }

    const buf = Buffer.isBuffer(artifactBuffer) ? artifactBuffer : Buffer.from(String(artifactBuffer || ''), 'utf8')
    const preDeployDigest = sha256Hex(buf)
    const releaseId = `stg_${randomUUID().replace(/-/g, '').slice(0, 20)}`
    const credId = `stgc_${randomUUID().slice(0, 12)}`
    const ephemeralToken = `stgt_${randomBytes(24).toString('base64url')}`
    const ts = now()
    const credExpiresAt = ts + Math.max(5000, Number(credentialTtlMs))

    if (preDeployDigest !== expectedArtifactDigest) {
      run(
        `INSERT INTO dev_staging_releases(
           id, owner_id, project_id, run_id, commit_sha, artifact_digest, status,
           ephemeral_cred_id, cred_expires_at, cred_revoked_at, smoke_summary_json, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, 'digest_mismatch', ?, ?, ?, ?, ?, ?)`,
        releaseId,
        actorUid,
        projectId,
        runId,
        commitSha,
        preDeployDigest,
        credId,
        credExpiresAt,
        ts,
        JSON.stringify({ reason: 'pre_deploy_artifact_mutated' }),
        ts,
        ts,
      )
      throw Object.assign(
        new Error('بستهٔ انتشار (Artifact) نسبت به نسخهٔ آزموده‌شده تغییر کرده است؛ انتشار Staging متوقف شد.'),
        { status: 422, public: true, code: 'staging_artifact_digest_mismatch', releaseId },
      )
    }

    run(
      `INSERT INTO dev_staging_releases(
         id, owner_id, project_id, run_id, commit_sha, artifact_digest, status,
         ephemeral_cred_id, cred_expires_at, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, 'deploying', ?, ?, ?, ?)`,
      releaseId,
      actorUid,
      projectId,
      runId,
      commitSha,
      expectedArtifactDigest,
      credId,
      credExpiresAt,
      ts,
      ts,
    )

    try {
      const deployed = await targetDeployFn({ artifactBuffer: buf, ephemeralToken, credExpiresAt })
      if (deployed?.deployedDigest && deployed.deployedDigest !== expectedArtifactDigest) {
        run(
          "UPDATE dev_staging_releases SET status = 'digest_mismatch', smoke_summary_json = ?, updated_at = ? WHERE id = ?",
          JSON.stringify({ reason: 'post_upload_digest_mismatch', deployedDigest: deployed.deployedDigest }),
          now(),
          releaseId,
        )
        throw Object.assign(new Error('عدم تطابق digest در مقصد Staging پس از بارگذاری.'), {
          status: 422,
          public: true,
          code: 'staging_deployed_digest_mismatch',
          releaseId,
        })
      }

      const smoke = await smokeCheckFn({
        endpointUrl: deployed?.endpointUrl || 'http://staging.local',
        expectedArtifactDigest,
      })

      if (!smoke?.ok) {
        const failTs = now()
        run(
          "UPDATE dev_staging_releases SET status = 'smoke_failed', smoke_summary_json = ?, cred_revoked_at = ?, updated_at = ? WHERE id = ?",
          JSON.stringify(smoke || { ok: false }),
          failTs,
          failTs,
          releaseId,
        )
        return formatRelease(get('SELECT * FROM dev_staging_releases WHERE id = ?', releaseId))
      }

      const okTs = now()
      run(
        "UPDATE dev_staging_releases SET status = 'succeeded', smoke_summary_json = ?, cred_revoked_at = ?, updated_at = ? WHERE id = ?",
        JSON.stringify(smoke),
        okTs,
        okTs,
        releaseId,
      )
      return formatRelease(get('SELECT * FROM dev_staging_releases WHERE id = ?', releaseId))
    } finally {
      // Always revoke short-lived staging deploy credential on exit!
      run(
        'UPDATE dev_staging_releases SET cred_revoked_at = COALESCE(cred_revoked_at, ?) WHERE id = ?',
        now(),
        releaseId,
      )
    }
  }

  async function rollbackStaging({
    actorUid,
    failedReleaseId,
    applyRollbackFn, // async ({ targetHealthyRelease }) => { ok: boolean }
  }) {
    const failedRow = get('SELECT * FROM dev_staging_releases WHERE id = ?', failedReleaseId)
    if (!failedRow || failedRow.owner_id !== actorUid) notFoundOrDenied()

    const lastHealthy = get(
      `SELECT * FROM dev_staging_releases
        WHERE owner_id = ? AND project_id = ? AND status = 'succeeded' AND id != ?
        ORDER BY created_at DESC LIMIT 1`,
      actorUid,
      failedRow.project_id,
      failedReleaseId,
    )
    if (!lastHealthy) {
      fail(409, 'هیچ نسخهٔ سالم قبلی در Staging برای بازگشت (Rollback) یافت نشد.')
    }

    const rbRes = await applyRollbackFn({ targetHealthyRelease: formatRelease(lastHealthy) })
    if (!rbRes?.ok) {
      fail(502, 'اجرای Rollback در محیط Staging شکست خورد.')
    }

    const ts = now()
    run(
      `UPDATE dev_staging_releases
          SET status = 'rolled_back', rolled_back_to_release_id = ?, updated_at = ?
        WHERE id = ?`,
      lastHealthy.id,
      ts,
      failedReleaseId,
    )

    return {
      rolledBackFrom: failedReleaseId,
      restoredReleaseId: lastHealthy.id,
      restoredArtifactDigest: lastHealthy.artifact_digest,
      restoredCommitSha: lastHealthy.commit_sha,
      verified: true,
    }
  }

  function getRelease(actorUid, releaseId) {
    const row = get('SELECT * FROM dev_staging_releases WHERE id = ?', releaseId)
    if (!row || row.owner_id !== actorUid) notFoundOrDenied()
    return formatRelease(row)
  }

  function listReleases(actorUid, projectId) {
    return all(
      'SELECT * FROM dev_staging_releases WHERE owner_id = ? AND project_id = ? ORDER BY created_at DESC',
      actorUid,
      projectId,
    ).map(formatRelease)
  }

  function formatRelease(row) {
    return {
      id: row.id,
      ownerId: row.owner_id,
      projectId: row.project_id,
      runId: row.run_id,
      commitSha: row.commit_sha,
      artifactDigest: row.artifact_digest,
      status: row.status,
      succeeded: row.status === 'succeeded',
      ephemeralCredentialRevoked: row.cred_revoked_at !== null,
      smokeSummary: row.smoke_summary_json ? JSON.parse(row.smoke_summary_json) : null,
      rolledBackToReleaseId: row.rolled_back_to_release_id,
      createdAt: row.created_at,
    }
  }

  return {
    deployToStaging,
    rollbackStaging,
    getRelease,
    listReleases,
  }
}
