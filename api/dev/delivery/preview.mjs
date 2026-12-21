// Ephemeral Private Preview Manager with ACL Non-Enumeration, Quota, Health, TTL & Teardown (T090 · FR17, FR18 · A16, A27).
//
// Invariants (contracts/accounts-git.md §۹ & tasks.md T090):
//   1. Non-members attempting to inspect or open a preview URL receive uniform `404 not_found`
//      ("غیرعضو لینک را نبیند").
//   2. Once `now() >= expiresAt` or `destroyPreview()` is called, opening the preview fails closed
//      with `410 preview_expired` ("پس از انقضا باز نشود").
//   3. Enforces per-preview request quota (`maxRequests`) and serves the exact immutable `artifactDigest`!

import { createHash, randomUUID } from 'node:crypto'
import { fail } from '../../store.mjs'
import { migrateUp } from '../runs/schema.mjs'
import { notFoundOrDenied } from '../policy/acl.mjs'

function sha256Hex(val) {
  return createHash('sha256').update(val).digest('hex')
}

export function createPrivatePreviewManager(
  store,
  {
    policy = null,
    defaultTtlMs = 2 * 3600_000,
    defaultMaxRequests = 200,
    maxActivePreviewsPerOwner = 5,
    now = Date.now,
  } = {},
) {
  const { db, get, all, run } = store
  migrateUp(store, { now })
  const payloadByPreview = new Map() // previewId -> Buffer

  db.exec(`
    CREATE TABLE IF NOT EXISTS dev_private_previews (
      id TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      run_id TEXT NOT NULL,
      revision INTEGER NOT NULL DEFAULT 1,
      artifact_digest TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('healthy','unhealthy','expired','deleted')),
      requests_used INTEGER NOT NULL DEFAULT 0,
      max_requests INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      deleted_at INTEGER,
      created_at INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS dev_previews_owner ON dev_private_previews(owner_id, status);
  `)

  function authorizePreviewAccess(actorUid, row, action = 'artifact:read') {
    if (!row) notFoundOrDenied()
    if (policy) {
      policy.authorize(policy.userPrincipal(actorUid), action, {
        kind: 'artifact',
        id: row.id,
        ownerId: row.owner_id,
        projectId: row.project_id,
      })
    } else if (row.owner_id !== actorUid) {
      notFoundOrDenied()
    }
  }

  function createPreview({
    actorUid,
    projectId,
    runId,
    revision = 1,
    htmlOrBundleContent,
    expectedDigest = null,
    ttlMs = defaultTtlMs,
    maxRequests = defaultMaxRequests,
    healthy = true,
  }) {
    if (!actorUid || !projectId || !runId || htmlOrBundleContent === undefined) {
      fail(400, 'مشخصات ساخت پیش‌نمایش خصوصی ناقص است.')
    }
    const ts = now()

    // Expire old previews before checking active quota:
    run(
      "UPDATE dev_private_previews SET status = 'expired' WHERE status = 'healthy' AND expires_at <= ?",
      ts,
    )

    const activeCount = Number(
      get(
        "SELECT COUNT(*) AS c FROM dev_private_previews WHERE owner_id = ? AND status = 'healthy'",
        actorUid,
      )?.c || 0,
    )
    if (activeCount >= maxActivePreviewsPerOwner) {
      throw Object.assign(
        new Error(`سقف پیش‌نمایش‌های هم‌زمان فعال (${maxActivePreviewsPerOwner}) پر شده است.`),
        { status: 429, public: true, code: 'preview_quota_exceeded' },
      )
    }

    const buf = Buffer.isBuffer(htmlOrBundleContent)
      ? htmlOrBundleContent
      : Buffer.from(String(htmlOrBundleContent), 'utf8')
    const actualDigest = sha256Hex(buf)
    if (expectedDigest && expectedDigest !== actualDigest) {
      fail(422, 'عدم تطابق digest محتوای پیش‌نمایش.')
    }

    const id = `prv_${randomUUID().replace(/-/g, '').slice(0, 22)}`
    const expiresAt = ts + Math.max(1000, Number(ttlMs) || defaultTtlMs)

    run(
      `INSERT INTO dev_private_previews(
         id, owner_id, project_id, run_id, revision, artifact_digest,
         status, requests_used, max_requests, expires_at, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`,
      id,
      actorUid,
      projectId,
      runId,
      revision,
      actualDigest,
      healthy ? 'healthy' : 'unhealthy',
      Math.max(1, Number(maxRequests) || defaultMaxRequests),
      expiresAt,
      ts,
    )
    payloadByPreview.set(id, buf)

    return {
      previewId: id,
      url: `/api/dev/v1/previews/${id}`,
      artifactDigest: actualDigest,
      status: healthy ? 'healthy' : 'unhealthy',
      expiresAt,
      maxRequests,
    }
  }

  function openPreview(actorUid, previewId) {
    const row = get('SELECT * FROM dev_private_previews WHERE id = ?', previewId)
    // Strict non-enumeration: unauthorized users ALWAYS get 404 before seeing expiry/digest!
    authorizePreviewAccess(actorUid, row, 'artifact:read')

    const ts = now()
    if (row.status === 'deleted' || row.deleted_at !== null) {
      throw Object.assign(new Error('این پیش‌نمایش حذف شده است.'), {
        status: 410,
        public: true,
        code: 'preview_deleted',
      })
    }
    if (row.status === 'expired' || ts >= row.expires_at) {
      run("UPDATE dev_private_previews SET status = 'expired' WHERE id = ?", previewId)
      throw Object.assign(new Error('مهلت پیش‌نمایش موقت منقضی شده است.'), {
        status: 410,
        public: true,
        code: 'preview_expired',
      })
    }
    if (row.requests_used >= row.max_requests) {
      throw Object.assign(new Error('سهمیهٔ بازدید این لینک پیش‌نمایش تمام شده است.'), {
        status: 429,
        public: true,
        code: 'preview_request_quota_exhausted',
      })
    }
    if (row.status !== 'healthy') {
      throw Object.assign(new Error('سرویس پیش‌نمایش در وضعیت سالم نیست.'), {
        status: 503,
        public: true,
        code: 'preview_unhealthy',
      })
    }

    const buf = payloadByPreview.get(previewId)
    if (!buf || sha256Hex(buf) !== row.artifact_digest) {
      fail(500, 'یکپارچگی محتوای پیش‌نمایش تأیید نشد.')
    }

    run('UPDATE dev_private_previews SET requests_used = requests_used + 1 WHERE id = ?', previewId)
    return {
      previewId: row.id,
      runId: row.run_id,
      revision: row.revision,
      artifactDigest: row.artifact_digest,
      content: buf.toString('utf8'),
      requestsUsed: row.requests_used + 1,
      expiresAt: row.expires_at,
    }
  }

  function destroyPreview(actorUid, previewId) {
    const row = get('SELECT * FROM dev_private_previews WHERE id = ?', previewId)
    authorizePreviewAccess(actorUid, row, 'run:control')
    const ts = now()
    payloadByPreview.delete(previewId)
    run(
      "UPDATE dev_private_previews SET status = 'deleted', deleted_at = ? WHERE id = ?",
      ts,
      previewId,
    )
    return { previewId, deleted: true, deletedAt: ts }
  }

  function listProjectPreviews(actorUid, projectId) {
    return all(
      'SELECT * FROM dev_private_previews WHERE owner_id = ? AND project_id = ? ORDER BY created_at DESC',
      actorUid,
      projectId,
    )
  }

  return {
    createPreview,
    openPreview,
    destroyPreview,
    listProjectPreviews,
  }
}
