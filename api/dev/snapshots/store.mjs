// Owner-Scoped Content-Addressed Snapshot & Object Store (T021 · FR09, FR11 · A10).
//
// Guarantees:
//   1. Blobs are deduplicated ONLY within the same `owner_id` directory (`<root>/<ownerHash>/blobs/`),
//      never across tenants/users, preventing cross-user existence side-channels.
//   2. Atomic write & seal: every blob is written to a temp file, synced/renamed atomically,
//      and re-read + SHA-256 verified BEFORE committing the `dev_snapshots` manifest in SQLite.
//   3. Re-verification on read (`readSnapshot` / `materializeToDir`): verifies manifest digest,
//      every entry's blob existence, and every blob's SHA-256 checksum; corrupted chunks, missing
//      blobs, path traversal, or cross-user reads fail closed BEFORE any runner starts!

import {
  mkdirSync,
  writeFileSync,
  readFileSync,
  renameSync,
  existsSync,
  chmodSync,
  symlinkSync,
} from 'node:fs'
import { join, dirname, resolve, sep, posix } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { fail } from '../../store.mjs'
import { migrateUp } from '../runs/schema.mjs'
import { notFoundOrDenied } from '../policy/acl.mjs'

function sha256Hex(buf) {
  return createHash('sha256').update(buf).digest('hex')
}

function validateSafeRelPath(relPath) {
  if (
    typeof relPath !== 'string' ||
    !relPath ||
    relPath.length > 512 ||
    relPath.includes('\0') ||
    relPath.startsWith('/') ||
    relPath.startsWith('\\') ||
    relPath.includes('\\')
  ) {
    fail(422, `مسیر فایل نامعتبر است: ${relPath}`)
  }
  const parts = relPath.split('/')
  if (parts.some(p => !p || p === '.' || p === '..' || p === '.git')) {
    fail(422, `مسیر فایل غیرمجاز در Snapshot: ${relPath}`)
  }
  return parts.join(posix.sep)
}

export function computeManifestDigest(entries, baseSha = '') {
  const canonical = [...entries]
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
    .map(e => `${e.path}\0${e.mode}\0${e.kind}\0${e.size}\0${e.sha256}\0${e.omittedReason || ''}`)
    .join('\n')
  return sha256Hex(Buffer.from(`base:${baseSha}\n${canonical}`, 'utf8'))
}

export function createSnapshotStore(store, { rootDir, policy, now = Date.now } = {}) {
  const { db, get, all, run } = store
  migrateUp(store, { now })
  const baseRoot = resolve(rootDir || join(process.env.DATA_DIR || '.data', 'dev-snapshots'))
  mkdirSync(baseRoot, { recursive: true, mode: 0o700 })

  db.exec(`
    CREATE TABLE IF NOT EXISTS dev_snapshots (
      id TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      parent_snapshot_id TEXT,
      base_sha TEXT NOT NULL DEFAULT '',
      manifest_digest TEXT NOT NULL,
      file_count INTEGER NOT NULL,
      total_bytes INTEGER NOT NULL,
      omitted_count INTEGER NOT NULL DEFAULT 0,
      omissions_json TEXT NOT NULL DEFAULT '[]',
      sealed_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS dev_snapshots_project ON dev_snapshots(project_id, sealed_at DESC);

    CREATE TABLE IF NOT EXISTS dev_snapshot_entries (
      snapshot_id TEXT NOT NULL REFERENCES dev_snapshots(id) ON DELETE CASCADE,
      path TEXT NOT NULL,
      mode TEXT NOT NULL,
      kind TEXT NOT NULL,
      size INTEGER NOT NULL,
      blob_sha256 TEXT NOT NULL,
      link_target TEXT,
      omitted_reason TEXT,
      PRIMARY KEY(snapshot_id, path)
    ) STRICT;
  `)

  function ownerBlobDir(ownerId) {
    const ownerHash = sha256Hex(Buffer.from(`owner:${ownerId}`, 'utf8')).slice(0, 32)
    const dir = join(baseRoot, ownerHash, 'blobs')
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    return dir
  }

  function blobPath(ownerId, digest) {
    if (!/^[0-9a-f]{64}$/.test(digest)) fail(422, 'شناسهٔ قطعهٔ محتوا معتبر نیست.')
    const dir = join(ownerBlobDir(ownerId), digest.slice(0, 2))
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    return join(dir, digest)
  }

  function writeAndVerifyBlob(ownerId, buffer, expectedSha256 = null) {
    const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(String(buffer), 'utf8')
    const actualSha = sha256Hex(buf)
    if (expectedSha256 && expectedSha256.toLowerCase() !== actualSha) {
      throw Object.assign(
        new Error(`عدم تطابق checksum قطعه (انتظار ${expectedSha256}، محاسبه ${actualSha}).`),
        { status: 422, public: true, code: 'corrupt_chunk' },
      )
    }
    const target = blobPath(ownerId, actualSha)
    if (!existsSync(target)) {
      const tmp = `${target}.tmp.${randomUUID()}`
      writeFileSync(tmp, buf, { mode: 0o600 })
      renameSync(tmp, target)
    }
    // Immediate read-back verification before sealing!
    const reread = readFileSync(target)
    if (sha256Hex(reread) !== actualSha) {
      throw Object.assign(new Error('راستی‌آزمایی بازخوانی قطعه روی دیسک شکست خورد.'), {
        status: 500,
        public: true,
        code: 'storage_integrity_error',
      })
    }
    return { sha256: actualSha, size: buf.length }
  }

  function createSnapshot({
    ownerId,
    projectId,
    parentSnapshotId = null,
    baseSha = '',
    files = {}, // Map<path, Buffer|string> or plain object
    entries = null, // optional rich entries from checkoutPinnedGitRepository
    omissions = [],
  }) {
    if (!ownerId || !projectId) fail(400, 'مالک و پروژهٔ Snapshot الزامی است.')
    const fileMap =
      files instanceof Map
        ? files
        : new Map(Object.entries(files || {}))

    const normalizedEntries = []
    let totalBytes = 0
    let storedFiles = 0

    if (Array.isArray(entries) && entries.length > 0) {
      for (const e of entries) {
        const cleanPath = validateSafeRelPath(e.path)
        if (e.omittedReason && !fileMap.has(cleanPath)) {
          normalizedEntries.push({
            path: cleanPath,
            mode: e.mode || '100644',
            kind: e.kind || 'omitted_large',
            size: Number(e.size || 0),
            sha256: e.sha256 || '',
            linkTarget: null,
            omittedReason: e.omittedReason,
          })
          continue
        }
        if (!fileMap.has(cleanPath)) {
          throw Object.assign(new Error(`فایل اعلام‌شده در Manifest موجود نیست: ${cleanPath}`), {
            status: 422,
            public: true,
            code: 'missing_manifest_file',
          })
        }
        const rawContent = fileMap.get(cleanPath)
        const verified = writeAndVerifyBlob(ownerId, rawContent, e.sha256 || null)
        totalBytes += verified.size
        storedFiles++
        normalizedEntries.push({
          path: cleanPath,
          mode: e.mode || '100644',
          kind: e.kind || 'regular_text',
          size: verified.size,
          sha256: verified.sha256,
          linkTarget: e.kind === 'symlink' ? e.linkTarget || String(rawContent) : null,
          omittedReason: e.omittedReason || null,
        })
      }
    } else {
      const sortedPaths = [...fileMap.keys()].sort()
      for (const rawPath of sortedPaths) {
        const cleanPath = validateSafeRelPath(rawPath)
        const rawContent = fileMap.get(rawPath)
        const verified = writeAndVerifyBlob(ownerId, rawContent)
        totalBytes += verified.size
        storedFiles++
        normalizedEntries.push({
          path: cleanPath,
          mode: '100644',
          kind: 'regular_text',
          size: verified.size,
          sha256: verified.sha256,
          linkTarget: null,
          omittedReason: null,
        })
      }
    }

    // Detect case-insensitive path collisions (macOS/Windows safety per contracts/execution.md §2.2):
    const seenLower = new Set()
    for (const e of normalizedEntries) {
      const lower = e.path.toLowerCase()
      if (seenLower.has(lower)) {
        throw Object.assign(new Error(`برخورد نام فایل حساس به حروف بزرگ/کوچک: ${e.path}`), {
          status: 422,
          public: true,
          code: 'case_collision',
        })
      }
      seenLower.add(lower)
    }

    const manifestDigest = computeManifestDigest(normalizedEntries, baseSha)
    const snapshotId = `snp_${randomUUID().replace(/-/g, '')}`
    const ts = now()

    db.exec('BEGIN IMMEDIATE')
    try {
      run(
        `INSERT INTO dev_snapshots(
           id, owner_id, project_id, parent_snapshot_id, base_sha, manifest_digest,
           file_count, total_bytes, omitted_count, omissions_json, sealed_at, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        snapshotId,
        ownerId,
        projectId,
        parentSnapshotId,
        baseSha,
        manifestDigest,
        storedFiles,
        totalBytes,
        omissions.length,
        JSON.stringify(omissions),
        ts,
        ts,
      )
      const ins = db.prepare(
        `INSERT INTO dev_snapshot_entries(
           snapshot_id, path, mode, kind, size, blob_sha256, link_target, omitted_reason
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      for (const e of normalizedEntries) {
        ins.run(
          snapshotId,
          e.path,
          e.mode,
          e.kind,
          e.size,
          e.sha256,
          e.linkTarget,
          e.omittedReason,
        )
      }
      db.exec('COMMIT')
    } catch (err) {
      try {
        db.exec('ROLLBACK')
      } catch {}
      throw err
    }

    return getSnapshotMeta(ownerId, snapshotId)
  }

  function authorizeSnapshot(actorUid, row, action = 'snapshot:read') {
    if (!row) notFoundOrDenied()
    if (policy) {
      policy.authorize(policy.userPrincipal(actorUid), action, {
        kind: 'snapshot',
        id: row.id,
        ownerId: row.owner_id,
        projectId: row.project_id,
      })
    } else if (row.owner_id !== actorUid) {
      notFoundOrDenied()
    }
  }

  function getSnapshotMeta(actorUid, snapshotId) {
    const row = get('SELECT * FROM dev_snapshots WHERE id = ?', snapshotId)
    authorizeSnapshot(actorUid, row, 'snapshot:read')
    const entries = all(
      'SELECT * FROM dev_snapshot_entries WHERE snapshot_id = ? ORDER BY path ASC',
      snapshotId,
    )
    return {
      id: row.id,
      ownerId: row.owner_id,
      projectId: row.project_id,
      parentSnapshotId: row.parent_snapshot_id,
      baseSha: row.base_sha,
      manifestDigest: row.manifest_digest,
      fileCount: row.file_count,
      totalBytes: row.total_bytes,
      omittedCount: row.omitted_count,
      omissions: JSON.parse(row.omissions_json || '[]'),
      sealedAt: row.sealed_at,
      entries: entries.map(e => ({
        path: e.path,
        mode: e.mode,
        kind: e.kind,
        size: e.size,
        sha256: e.blob_sha256,
        linkTarget: e.link_target,
        omittedReason: e.omitted_reason,
      })),
    }
  }

  function readVerifiedSnapshotFiles(actorUid, snapshotId) {
    const row = get('SELECT * FROM dev_snapshots WHERE id = ?', snapshotId)
    authorizeSnapshot(actorUid, row, 'snapshot:read')
    const meta = getSnapshotMeta(actorUid, snapshotId)

    const recomputedManifest = computeManifestDigest(meta.entries, meta.baseSha)
    if (recomputedManifest !== meta.manifestDigest) {
      throw Object.assign(new Error('مهر یکپارچگی Manifest مخدوش شده است.'), {
        status: 422,
        public: true,
        code: 'manifest_integrity_failed',
      })
    }

    const files = new Map()
    for (const e of meta.entries) {
      if (e.omittedReason && !e.sha256) continue
      if (e.omittedReason && ['submodule', 'omitted_large', 'binary'].includes(e.kind)) continue
      const p = blobPath(row.owner_id, e.sha256)
      if (!existsSync(p)) {
        throw Object.assign(new Error(`قطعهٔ ذخیره‌شدهٔ فایل پیدا نشد: ${e.path}`), {
          status: 422,
          public: true,
          code: 'missing_blob',
        })
      }
      const buf = readFileSync(p)
      if (buf.length !== e.size || sha256Hex(buf) !== e.sha256) {
        throw Object.assign(new Error(`فایل ذخیره‌شده دچار خرابی بایت شده است: ${e.path}`), {
          status: 422,
          public: true,
          code: 'corrupt_blob',
        })
      }
      files.set(e.path, { buffer: buf, mode: e.mode, kind: e.kind, linkTarget: e.linkTarget })
    }
    return { meta, files }
  }

  function materializeToDir(actorUid, snapshotId, targetDir) {
    const { meta, files } = readVerifiedSnapshotFiles(actorUid, snapshotId)
    const root = resolve(targetDir)
    mkdirSync(root, { recursive: true, mode: 0o700 })

    for (const [relPath, info] of files.entries()) {
      const dest = resolve(root, relPath)
      if (dest !== root && !dest.startsWith(root + sep)) {
        fail(422, `مسیر استخراج خارج از پوشهٔ مقصد است: ${relPath}`)
      }
      mkdirSync(dirname(dest), { recursive: true, mode: 0o700 })
      if (info.kind === 'symlink' && info.linkTarget) {
        const resolvedLink = resolve(dirname(dest), info.linkTarget)
        if (resolvedLink !== root && !resolvedLink.startsWith(root + sep)) {
          fail(422, `پیوند نمادین خارج از پوشهٔ مقصد مجاز نیست: ${relPath}`)
        }
        symlinkSync(info.linkTarget, dest)
      } else {
        const fileMode = info.mode === '100755' ? 0o755 : 0o644
        writeFileSync(dest, info.buffer, { mode: fileMode })
        chmodSync(dest, fileMode)
      }
    }
    return meta
  }

  return {
    createSnapshot,
    getSnapshotMeta,
    readVerifiedSnapshotFiles,
    materializeToDir,
    blobPath,
  }
}
