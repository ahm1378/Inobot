// Authorized Merge, Release Notes, Annotated Tag & Deduplicated Registry Package Publisher (T095 · FR17, FR18 · A15, A17).
//
// Invariants (contracts/accounts-git.md §۸ & tasks.md T095):
//   1. Accepts ONLY an explicitly approved `approvedCommitSha` (`liveCommitSha === approvedCommitSha`);
//      any newer unapproved commit or mismatched SHA fails closed (`409 unapproved_commit_sha`)!
//   2. Verifies ALL required CI check names (`requiredCiChecks`) report `'success'` on that exact
//      `approvedCommitSha` — pending, cancelled, failed, or older-SHA CI results fail closed
//      (`409 required_ci_incomplete`)!
//   3. Enforces idempotent tag & package registry deduplication (`UNIQUE(project_id, tag_name)`):
//      submitting a duplicate tag NEVER triggers a second merge, tag push, or package registry upload!

import { createHash, randomUUID } from 'node:crypto'
import { fail } from '../../store.mjs'
import { migrateUp } from '../runs/schema.mjs'
import { notFoundOrDenied } from '../policy/acl.mjs'

function sha256Hex(val) {
  return createHash('sha256').update(val).digest('hex')
}

export function generateReleaseNotesMarkdown({ tagName, commitSha, changes = [], breakingChanges = [] }) {
  const lines = [
    `# نسخهٔ ${tagName}`,
    '',
    `- **شناسهٔ Commit تصویب‌شده:** \`${commitSha.slice(0, 12)}\``,
    '',
    '## تغییرات کلیدی',
    ...(changes.length > 0 ? changes.map(c => `- ${c}`) : ['- بهبود پایداری و رفع ایرادهای گزارش‌شده']),
  ]
  if (breakingChanges.length > 0) {
    lines.push('', '## تغییرات ناسازگار (Breaking Changes)', ...breakingChanges.map(b => `- ⚠️ ${b}`))
  }
  return lines.join('\n')
}

export function createReleasePublisher(store, { now = Date.now } = {}) {
  const { db, get, run } = store
  migrateUp(store, { now })

  db.exec(`
    CREATE TABLE IF NOT EXISTS dev_published_releases (
      id TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      tag_name TEXT NOT NULL,
      commit_sha TEXT NOT NULL,
      package_name TEXT NOT NULL DEFAULT '',
      package_digest TEXT NOT NULL,
      release_notes_md TEXT NOT NULL,
      registry_receipt TEXT,
      published_at INTEGER NOT NULL,
      UNIQUE(project_id, tag_name)
    ) STRICT;
  `)

  async function publishApprovedRelease({
    actorUid,
    projectId,
    tagName, // e.g. 'v1.4.0'
    liveCommitSha,
    approvedCommitSha,
    requiredCiChecks = ['unit_tests', 'build'],
    ciStatusesForSha = [], // [{ checkName, commitSha, state: 'success'|'pending'|'failed'|'cancelled' }]
    changes = [],
    breakingChanges = [],
    packageName = '',
    packageBytes = '',
    mergeAndTagFn = null, // async ({ tagName, commitSha, releaseNotesMd }) => void
    registryPublishFn = null, // async ({ packageName, tagName, packageDigest }) => { receiptId }
  }) {
    if (!actorUid || !projectId || !tagName || !liveCommitSha || !approvedCommitSha) {
      fail(400, 'مشخصات انتشار نسخه و تگ ناقص است.')
    }
    if (!/^v?\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/.test(tagName)) {
      fail(422, `فرمت تگ نسخه معتبر نیست: ${tagName}`)
    }

    // 1. Exact approved SHA check (`T095`: "فقط SHA تصویب‌شده"):
    if (liveCommitSha !== approvedCommitSha) {
      throw Object.assign(
        new Error(
          `شناسهٔ Commit فعلی (${liveCommitSha.slice(0, 10)}) با SHA تصویب‌شده (${approvedCommitSha.slice(0, 10)}) مطابقت ندارد.`,
        ),
        { status: 409, public: true, code: 'unapproved_commit_sha' },
      )
    }

    // 2. Mandatory CI completeness on that exact SHA (`T095`: "CI الزامی کامل پذیرفته شود"):
    const missingOrFailedChecks = []
    for (const reqCheck of requiredCiChecks) {
      const match = ciStatusesForSha.find(
        c => c.checkName === reqCheck && c.commitSha === approvedCommitSha && c.state === 'success',
      )
      if (!match) missingOrFailedChecks.push(reqCheck)
    }
    if (missingOrFailedChecks.length > 0) {
      throw Object.assign(
        new Error(`چک‌های الزامی CI روی این SHA کامل نیستند: ${missingOrFailedChecks.join(', ')}`),
        {
          status: 409,
          public: true,
          code: 'required_ci_incomplete',
          missingOrFailedChecks,
        },
      )
    }

    // 3. Duplicate tag protection (`T095`: "tag تکراری انتشار دوم ایجاد نکند"):
    const existingTag = get(
      'SELECT * FROM dev_published_releases WHERE project_id = ? AND tag_name = ?',
      projectId,
      tagName,
    )
    if (existingTag) {
      if (existingTag.owner_id !== actorUid) notFoundOrDenied()
      return {
        releaseId: existingTag.id,
        tagName: existingTag.tag_name,
        commitSha: existingTag.commit_sha,
        packageDigest: existingTag.package_digest,
        registryReceipt: existingTag.registry_receipt,
        alreadyPublished: true,
        duplicatePublishPrevented: true,
      }
    }

    const releaseNotesMd = generateReleaseNotesMarkdown({
      tagName,
      commitSha: approvedCommitSha,
      changes,
      breakingChanges,
    })
    const pkgBuf = Buffer.isBuffer(packageBytes)
      ? packageBytes
      : Buffer.from(String(packageBytes || `${packageName}@${tagName}:${approvedCommitSha}`), 'utf8')
    const packageDigest = sha256Hex(pkgBuf)

    if (typeof mergeAndTagFn === 'function') {
      await mergeAndTagFn({ tagName, commitSha: approvedCommitSha, releaseNotesMd })
    }

    let registryReceipt = null
    if (packageName && typeof registryPublishFn === 'function') {
      const pub = await registryPublishFn({
        packageName,
        tagName,
        packageDigest,
        packageBuffer: pkgBuf,
      })
      registryReceipt = pub?.receiptId || `reg_${tagName}`
    }

    const releaseId = `rel_${randomUUID().replace(/-/g, '').slice(0, 20)}`
    const ts = now()
    run(
      `INSERT INTO dev_published_releases(
         id, owner_id, project_id, tag_name, commit_sha, package_name,
         package_digest, release_notes_md, registry_receipt, published_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      releaseId,
      actorUid,
      projectId,
      tagName,
      approvedCommitSha,
      packageName,
      packageDigest,
      releaseNotesMd,
      registryReceipt,
      ts,
    )

    return {
      releaseId,
      tagName,
      commitSha: approvedCommitSha,
      packageDigest,
      releaseNotesMd,
      registryReceipt,
      alreadyPublished: false,
      duplicatePublishPrevented: false,
    }
  }

  return {
    publishApprovedRelease,
  }
}
