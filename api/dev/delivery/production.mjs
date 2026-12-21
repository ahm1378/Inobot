// Gated Production Rollout with Fresh Digest-Bound Approval, Progressive Traffic, Health Monitor & Auto-Rollback (T092 · FR17, FR18 · A16, A27).
//
// Invariants (contracts/accounts-git.md §۹ & tasks.md T092):
//   1. NEVER executes a production deployment without a FRESH, single-use production approval bound
//      specifically to `(ownerId, projectId, stagingReleaseId, artifactDigest, environment: 'production')`.
//      Missing, reused, staging-scoped, or digest-mismatched approvals fail closed with
//      `403 fresh_production_approval_required` before touching production!
//   2. Verifies the referenced `stagingReleaseId` actually `'succeeded'` with the exact same `artifactDigest`!
//   3. Executes progressive rollout (`10% -> 50% -> 100%`), monitoring live health metrics (`errorRate`,
//      `p95LatencyMs`, `probeHealthy`) at each step. On ANY health failure, immediately reverts traffic to
//      the last verified healthy production branch/release and verifies post-rollback health (`'rolled_back_verified'`)!

import { createHash, randomUUID } from 'node:crypto'
import { fail } from '../../store.mjs'
import { migrateUp } from '../runs/schema.mjs'
import { notFoundOrDenied } from '../policy/acl.mjs'

function computeProdApprovalDigest({ ownerId, projectId, stagingReleaseId, artifactDigest }) {
  return createHash('sha256')
    .update(`prod_approve:${ownerId}:${projectId}:${stagingReleaseId}:${artifactDigest}`)
    .digest('hex')
}

export function createProductionRolloutManager(
  store,
  {
    stagingPublisher,
    approvalTtlMs = 15 * 60_000,
    now = Date.now,
  } = {},
) {
  const { db, get, run } = store
  migrateUp(store, { now })

  db.exec(`
    CREATE TABLE IF NOT EXISTS dev_prod_approvals (
      id TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      staging_release_id TEXT NOT NULL,
      artifact_digest TEXT NOT NULL,
      environment TEXT NOT NULL CHECK(environment = 'production'),
      binding_digest TEXT NOT NULL,
      consumed_at INTEGER,
      expires_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL
    ) STRICT;

    CREATE TABLE IF NOT EXISTS dev_prod_releases (
      id TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      staging_release_id TEXT NOT NULL,
      commit_sha TEXT NOT NULL,
      artifact_digest TEXT NOT NULL,
      approval_id TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('rolling_out','live_healthy','rolled_back_verified','failed_unverified')),
      max_traffic_percent INTEGER NOT NULL DEFAULT 0,
      rolled_back_to_release_id TEXT,
      health_history_json TEXT NOT NULL DEFAULT '[]',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    ) STRICT;
  `)

  function issueFreshProductionApproval({
    actorUid,
    projectId,
    stagingReleaseId,
    artifactDigest,
    environment = 'production',
  }) {
    if (environment !== 'production') {
      fail(422, 'مجوز انتشار اصلی باید صریحاً برای محیط production صادر شود.')
    }
    const stg = stagingPublisher.getRelease(actorUid, stagingReleaseId)
    if (!stg.succeeded || stg.artifactDigest !== artifactDigest) {
      fail(409, 'فقط نسخهٔ Staging که Smoke را با همان digest پاس کرده قابل تأیید برای Production است.')
    }

    const id = `pap_${randomUUID().replace(/-/g, '').slice(0, 20)}`
    const ts = now()
    const bindingDigest = computeProdApprovalDigest({
      ownerId: actorUid,
      projectId,
      stagingReleaseId,
      artifactDigest,
    })

    run(
      `INSERT INTO dev_prod_approvals(
         id, owner_id, project_id, staging_release_id, artifact_digest,
         environment, binding_digest, expires_at, created_at
       ) VALUES (?, ?, ?, ?, ?, 'production', ?, ?, ?)`,
      id,
      actorUid,
      projectId,
      stagingReleaseId,
      artifactDigest,
      bindingDigest,
      ts + approvalTtlMs,
      ts,
    )
    return { approvalId: id, bindingDigest, expiresAt: ts + approvalTtlMs }
  }

  async function executeProductionRollout({
    actorUid,
    projectId,
    stagingReleaseId,
    artifactDigest,
    approvalId,
    rolloutPercentages = [10, 50, 100],
    maxErrorRate = 0.02,
    maxP95LatencyMs = 800,
    applyTrafficStepFn, // async ({ artifactDigest, trafficPercent }) => void
    probeHealthFn, // async ({ artifactDigest, trafficPercent }) => { probeHealthy: boolean, errorRate: number, p95LatencyMs: number }
    rollbackTargetFn, // async ({ healthyArtifactDigest, healthyCommitSha }) => { rollbackApplied: boolean }
  }) {
    if (!approvalId) {
      throw Object.assign(new Error('انتشار در Production بدون مجوز تازه و اختصاصی کاربر ممنوع است.'), {
        status: 403,
        public: true,
        code: 'fresh_production_approval_required',
      })
    }

    const ts = now()
    const expectedBinding = computeProdApprovalDigest({
      ownerId: actorUid,
      projectId,
      stagingReleaseId,
      artifactDigest,
    })

    // Atomically validate & consume single-use fresh approval BEFORE touching production!
    db.exec('BEGIN IMMEDIATE')
    try {
      const app = get('SELECT * FROM dev_prod_approvals WHERE id = ?', approvalId)
      if (
        !app ||
        app.owner_id !== actorUid ||
        app.consumed_at !== null ||
        app.expires_at <= ts ||
        app.binding_digest !== expectedBinding
      ) {
        throw Object.assign(
          new Error('مجوز Production نامعتبر، منقضی، مصرف‌شده یا متعلق به نسخهٔ دیگری است.'),
          { status: 403, public: true, code: 'fresh_production_approval_required' },
        )
      }
      run('UPDATE dev_prod_approvals SET consumed_at = ? WHERE id = ?', ts, approvalId)
      db.exec('COMMIT')
    } catch (err) {
      try {
        db.exec('ROLLBACK')
      } catch {}
      throw err
    }

    const stg = stagingPublisher.getRelease(actorUid, stagingReleaseId)
    if (!stg.succeeded || stg.artifactDigest !== artifactDigest) {
      fail(409, 'نسخهٔ Staging معتبر نیست.')
    }

    const prevHealthyProd = get(
      `SELECT * FROM dev_prod_releases
        WHERE owner_id = ? AND project_id = ? AND status = 'live_healthy'
        ORDER BY created_at DESC LIMIT 1`,
      actorUid,
      projectId,
    )

    const prodReleaseId = `prd_${randomUUID().replace(/-/g, '').slice(0, 20)}`
    run(
      `INSERT INTO dev_prod_releases(
         id, owner_id, project_id, staging_release_id, commit_sha, artifact_digest,
         approval_id, status, max_traffic_percent, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, 'rolling_out', 0, ?, ?)`,
      prodReleaseId,
      actorUid,
      projectId,
      stagingReleaseId,
      stg.commitSha,
      artifactDigest,
      approvalId,
      ts,
      ts,
    )

    const healthHistory = []
    let maxReached = 0

    for (const pct of rolloutPercentages) {
      await applyTrafficStepFn?.({ artifactDigest, trafficPercent: pct })
      maxReached = pct
      const health = await probeHealthFn({ artifactDigest, trafficPercent: pct })
      const stepHealthy =
        Boolean(health?.probeHealthy) &&
        Number(health?.errorRate ?? 0) <= maxErrorRate &&
        Number(health?.p95LatencyMs ?? 0) <= maxP95LatencyMs

      healthHistory.push({ trafficPercent: pct, ...health, stepHealthy })

      if (!stepHealthy) {
        // Health breach! Trigger immediate rollback to previous healthy production release and verify health!
        if (prevHealthyProd && typeof rollbackTargetFn === 'function') {
          const rb = await rollbackTargetFn({
            healthyReleaseId: prevHealthyProd.id,
            healthyArtifactDigest: prevHealthyProd.artifact_digest,
            healthyCommitSha: prevHealthyProd.commit_sha,
          })
          const postRollbackHealth = await probeHealthFn({
            artifactDigest: prevHealthyProd.artifact_digest,
            trafficPercent: 100,
            afterRollback: true,
          })
          const rbVerified = Boolean(rb?.rollbackApplied && postRollbackHealth?.probeHealthy)
          healthHistory.push({ phase: 'post_rollback_verify', ...postRollbackHealth, rbVerified })

          const finalStatus = rbVerified ? 'rolled_back_verified' : 'failed_unverified'
          run(
            `UPDATE dev_prod_releases
                SET status = ?, max_traffic_percent = ?, rolled_back_to_release_id = ?,
                    health_history_json = ?, updated_at = ?
              WHERE id = ?`,
            finalStatus,
            maxReached,
            prevHealthyProd.id,
            JSON.stringify(healthHistory),
            now(),
            prodReleaseId,
          )
          return getProdRelease(actorUid, prodReleaseId)
        }

        run(
          `UPDATE dev_prod_releases
              SET status = 'failed_unverified', max_traffic_percent = ?, health_history_json = ?, updated_at = ?
            WHERE id = ?`,
          maxReached,
          JSON.stringify(healthHistory),
          now(),
          prodReleaseId,
        )
        return getProdRelease(actorUid, prodReleaseId)
      }
    }

    run(
      `UPDATE dev_prod_releases
          SET status = 'live_healthy', max_traffic_percent = 100, health_history_json = ?, updated_at = ?
        WHERE id = ?`,
      JSON.stringify(healthHistory),
      now(),
      prodReleaseId,
    )
    return getProdRelease(actorUid, prodReleaseId)
  }

  function getProdRelease(actorUid, prodReleaseId) {
    const row = get('SELECT * FROM dev_prod_releases WHERE id = ?', prodReleaseId)
    if (!row || row.owner_id !== actorUid) notFoundOrDenied()
    return {
      id: row.id,
      projectId: row.project_id,
      stagingReleaseId: row.staging_release_id,
      commitSha: row.commit_sha,
      artifactDigest: row.artifact_digest,
      status: row.status,
      liveHealthy: row.status === 'live_healthy',
      maxTrafficPercent: row.max_traffic_percent,
      rolledBackToReleaseId: row.rolled_back_to_release_id,
      healthHistory: JSON.parse(row.health_history_json || '[]'),
    }
  }

  return {
    issueFreshProductionApproval,
    executeProductionRollout,
    getProdRelease,
  }
}
