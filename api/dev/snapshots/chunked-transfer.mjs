// Two-Way Resumable Chunked Transfer with Missing-Chunk Resume, Concurrent Mutation Guard & Atomic Seal (T062 · FR03, FR11 · A12, A22).
//
// Invariants (contracts/execution.md §2.3–2.5 & tasks.md T062):
//   1. Manifest splits every file into deterministic ordered chunks (`chunkSizeBytes`), deduplicated
//      STRICTLY within the same `owner_id` (`dev_transfer_chunks(owner_id, chunk_sha256)`).
//   2. On disconnect (e.g., at 40%), `getUploadStatus` returns the exact `missingChunkShas`; resuming
//      transfers ONLY missing chunks — already-verified chunks are NEVER uploaded twice!
//   3. Concurrent mutation guard: if any source file changes on the device while transfer is in progress
//      (detected via pre/post fingerprint check or mismatched chunk/file SHA), the upload session is
//      marked `'invalidated'` (`409 concurrent_source_mutation`) so mixed outputs can NEVER be sealed!
//   4. Two-way download (`initDownloadSession` / `readDownloadChunk` / `assembleVerifiedDownload`)
//      allows devices to pull result snapshots/patches chunk-by-chunk with resume and atomic seal.

import {
  mkdirSync,
  writeFileSync,
  readFileSync,
  renameSync,
  existsSync,
} from 'node:fs'
import { join, resolve } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { fail } from '../../store.mjs'
import { migrateUp } from '../runs/schema.mjs'
import { notFoundOrDenied } from '../policy/acl.mjs'
import { verifyInventoryUnchangedOnDisk } from './local-inventory.mjs'

export const DEFAULT_TRANSFER_CHUNK_BYTES = 64 * 1024 // 64 KB

function sha256Hex(buf) {
  return createHash('sha256').update(buf).digest('hex')
}

export function splitBufferIntoChunks(buffer, chunkSizeBytes = DEFAULT_TRANSFER_CHUNK_BYTES) {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(String(buffer), 'utf8')
  const step = Math.max(8, Number(chunkSizeBytes) || DEFAULT_TRANSFER_CHUNK_BYTES)
  if (buf.length === 0) {
    const emptySha = sha256Hex(Buffer.alloc(0))
    return [{ index: 0, sha256: emptySha, size: 0, buffer: Buffer.alloc(0) }]
  }
  const chunks = []
  let idx = 0
  for (let offset = 0; offset < buf.length; offset += step) {
    const slice = buf.subarray(offset, Math.min(offset + step, buf.length))
    chunks.push({
      index: idx++,
      sha256: sha256Hex(slice),
      size: slice.length,
      buffer: slice,
    })
  }
  return chunks
}

export function buildChunkedTransferManifest(inventory, { chunkSizeBytes = DEFAULT_TRANSFER_CHUNK_BYTES } = {}) {
  const manifestFiles = []
  const chunkPayloads = new Map() // chunkSha -> Buffer

  for (const item of inventory.included) {
    const raw = inventory.files.get(item.path)
    if (!raw) fail(422, `فایل موجودی در حافظه یافت نشد: ${item.path}`)
    const chunks = splitBufferIntoChunks(raw, chunkSizeBytes)
    for (const c of chunks) {
      if (!chunkPayloads.has(c.sha256)) {
        chunkPayloads.set(c.sha256, c.buffer)
      }
    }
    manifestFiles.push({
      path: item.path,
      mode: item.mode,
      kind: item.kind,
      linkTarget: item.linkTarget || null,
      size: item.size,
      fileSha256: item.sha256,
      chunkShas: chunks.map(c => c.sha256),
    })
  }

  return {
    baseSha: inventory.baseSha || '',
    omissions: inventory.omitted || [],
    chunkSizeBytes,
    files: manifestFiles,
    uniqueChunkCount: chunkPayloads.size,
    chunkPayloads,
  }
}

export function createChunkedTransferManager(
  store,
  {
    snapshotStore,
    rootDir,
    maxUnpackedBytes = 64 * 1024 * 1024,
    uploadTtlMs = 2 * 3600_000,
    now = Date.now,
  } = {},
) {
  const { db, get, all, run } = store
  migrateUp(store, { now })
  const chunkRoot = resolve(rootDir || join(process.env.DATA_DIR || '.data', 'dev-transfer-chunks'))
  mkdirSync(chunkRoot, { recursive: true, mode: 0o700 })

  db.exec(`
    CREATE TABLE IF NOT EXISTS dev_transfer_uploads (
      id TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      base_sha TEXT NOT NULL DEFAULT '',
      state TEXT NOT NULL CHECK(state IN ('uploading','sealed','invalidated','expired')),
      manifest_json TEXT NOT NULL,
      omissions_json TEXT NOT NULL DEFAULT '[]',
      required_chunks_json TEXT NOT NULL,
      total_bytes INTEGER NOT NULL,
      sealed_snapshot_id TEXT,
      invalidation_reason TEXT,
      expires_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    ) STRICT;

    CREATE TABLE IF NOT EXISTS dev_transfer_chunks (
      owner_id TEXT NOT NULL,
      chunk_sha256 TEXT NOT NULL,
      size INTEGER NOT NULL,
      stored_at INTEGER NOT NULL,
      PRIMARY KEY(owner_id, chunk_sha256)
    ) STRICT;
  `)

  function ownerChunkPath(ownerId, chunkSha) {
    if (!/^[0-9a-f]{64}$/.test(chunkSha)) fail(422, 'شناسهٔ قطعه نامعتبر است.')
    const ownerHash = sha256Hex(Buffer.from(`chunk-owner:${ownerId}`, 'utf8')).slice(0, 32)
    const dir = join(chunkRoot, ownerHash, chunkSha.slice(0, 2))
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    return join(dir, chunkSha)
  }

  function hasVerifiedOwnerChunk(ownerId, chunkSha) {
    const row = get(
      'SELECT size FROM dev_transfer_chunks WHERE owner_id = ? AND chunk_sha256 = ?',
      ownerId,
      chunkSha,
    )
    if (!row) return false
    const p = ownerChunkPath(ownerId, chunkSha)
    if (!existsSync(p)) return false
    const buf = readFileSync(p)
    return buf.length === row.size && sha256Hex(buf) === chunkSha
  }

  function initUpload({
    actorUid,
    projectId,
    baseSha = '',
    files = [], // [{ path, mode, kind, linkTarget, size, fileSha256, chunkShas }]
    omissions = [],
  }) {
    if (!actorUid || !projectId) fail(400, 'شناسهٔ کاربر و پروژه برای انتقال الزامی است.')
    let totalBytes = 0
    const requiredChunksSet = new Set()
    for (const f of files) {
      totalBytes += Number(f.size || 0)
      for (const c of f.chunkShas || []) {
        if (!/^[0-9a-f]{64}$/.test(c)) fail(422, `شناسهٔ قطعه نامعتبر در Manifest: ${c}`)
        requiredChunksSet.add(c)
      }
    }
    if (totalBytes > maxUnpackedBytes) {
      fail(413, `حجم کل انتقال (${totalBytes} بایت) از سقف مجاز (${maxUnpackedBytes} بایت) بیشتر است.`)
    }

    const requiredChunks = [...requiredChunksSet]
    const alreadyPresent = requiredChunks.filter(sha => hasVerifiedOwnerChunk(actorUid, sha))
    const missingChunks = requiredChunks.filter(sha => !alreadyPresent.includes(sha))

    const uploadId = `upl_${randomUUID().replace(/-/g, '')}`
    const ts = now()
    run(
      `INSERT INTO dev_transfer_uploads(
         id, owner_id, project_id, base_sha, state, manifest_json, omissions_json,
         required_chunks_json, total_bytes, expires_at, created_at, updated_at
       ) VALUES (?, ?, ?, ?, 'uploading', ?, ?, ?, ?, ?, ?, ?)`,
      uploadId,
      actorUid,
      projectId,
      baseSha,
      JSON.stringify(files),
      JSON.stringify(omissions),
      JSON.stringify(requiredChunks),
      totalBytes,
      ts + uploadTtlMs,
      ts,
      ts,
    )

    return {
      uploadId,
      state: 'uploading',
      totalRequiredChunks: requiredChunks.length,
      alreadyPresentCount: alreadyPresent.length,
      missingChunks,
      totalBytes,
    }
  }

  function loadAuthorizedUpload(actorUid, uploadId) {
    const row = get('SELECT * FROM dev_transfer_uploads WHERE id = ?', uploadId)
    if (!row || row.owner_id !== actorUid) notFoundOrDenied()
    const ts = now()
    if (row.state === 'uploading' && row.expires_at <= ts) {
      run("UPDATE dev_transfer_uploads SET state = 'expired', updated_at = ? WHERE id = ?", ts, uploadId)
      fail(410, 'مهلت نشست بارگذاری منقضی شده است؛ نشست تازه آغاز کن.')
    }
    return row
  }

  function putChunk({ actorUid, uploadId, chunkSha256, data }) {
    const row = loadAuthorizedUpload(actorUid, uploadId)
    if (row.state !== 'uploading') {
      throw Object.assign(new Error(`نشست بارگذاری در وضعیت قابل دریافت قطعه نیست (${row.state}).`), {
        status: 409,
        public: true,
        code: `upload_${row.state}`,
      })
    }

    const required = new Set(JSON.parse(row.required_chunks_json || '[]'))
    if (!required.has(chunkSha256)) {
      fail(422, 'این قطعه جزو Manifest اعلام‌شدهٔ نشست نیست.')
    }

    // Never re-write if owner already has a verified copy:
    if (hasVerifiedOwnerChunk(actorUid, chunkSha256)) {
      return { chunkSha256, deduplicated: true, verified: true }
    }

    const buf = Buffer.isBuffer(data) ? data : Buffer.from(data)
    const actualSha = sha256Hex(buf)
    if (actualSha !== chunkSha256) {
      throw Object.assign(
        new Error(`عدم تطابق checksum قطعهٔ انتقالی (انتظار ${chunkSha256}، دریافت ${actualSha}).`),
        { status: 422, public: true, code: 'chunk_checksum_mismatch' },
      )
    }

    const dest = ownerChunkPath(actorUid, actualSha)
    const tmp = `${dest}.tmp.${randomUUID()}`
    writeFileSync(tmp, buf, { mode: 0o600 })
    renameSync(tmp, dest)

    const reread = readFileSync(dest)
    if (sha256Hex(reread) !== actualSha) {
      fail(500, 'بازخوانی قطعهٔ ذخیره‌شده روی دیسک شکست خورد.')
    }

    const ts = now()
    run(
      `INSERT INTO dev_transfer_chunks(owner_id, chunk_sha256, size, stored_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(owner_id, chunk_sha256) DO UPDATE SET stored_at = excluded.stored_at`,
      actorUid,
      actualSha,
      buf.length,
      ts,
    )
    run('UPDATE dev_transfer_uploads SET updated_at = ? WHERE id = ?', ts, uploadId)

    return { chunkSha256: actualSha, size: buf.length, deduplicated: false, verified: true }
  }

  function getUploadStatus(actorUid, uploadId) {
    const row = loadAuthorizedUpload(actorUid, uploadId)
    const required = JSON.parse(row.required_chunks_json || '[]')
    const present = []
    const missing = []
    for (const sha of required) {
      if (hasVerifiedOwnerChunk(actorUid, sha)) present.push(sha)
      else missing.push(sha)
    }
    return {
      uploadId: row.id,
      state: row.state,
      totalRequiredChunks: required.length,
      receivedChunksCount: present.length,
      missingChunks: missing,
      sealedSnapshotId: row.sealed_snapshot_id,
      invalidationReason: row.invalidation_reason,
    }
  }

  function invalidateUpload({ actorUid, uploadId, reason = 'concurrent_source_mutation' }) {
    const row = loadAuthorizedUpload(actorUid, uploadId)
    if (row.state === 'sealed') {
      fail(409, 'نشست قبلاً مهروموم (Seal) شده است و قابل ابطال نیست.')
    }
    const ts = now()
    run(
      "UPDATE dev_transfer_uploads SET state = 'invalidated', invalidation_reason = ?, updated_at = ? WHERE id = ?",
      reason,
      ts,
      uploadId,
    )
    return { uploadId, state: 'invalidated', reason }
  }

  function sealUpload({ actorUid, uploadId, liveSourceInventory = null }) {
    const row = loadAuthorizedUpload(actorUid, uploadId)
    if (row.state === 'sealed' && row.sealed_snapshot_id) {
      return {
        uploadId,
        state: 'sealed',
        snapshot: snapshotStore.getSnapshotMeta(actorUid, row.sealed_snapshot_id),
        replayed: true,
      }
    }
    if (row.state !== 'uploading') {
      throw Object.assign(new Error(`امکان Seal برای نشست در وضعیت (${row.state}) وجود ندارد.`), {
        status: 409,
        public: true,
        code: `upload_${row.state}`,
      })
    }

    // Check concurrent source mutation if liveSourceInventory is supplied (`T062` invariant!):
    if (liveSourceInventory) {
      const check = verifyInventoryUnchangedOnDisk(liveSourceInventory)
      if (!check.unchanged) {
        invalidateUpload({
          actorUid,
          uploadId,
          reason: `concurrent_source_mutation:${check.changedPaths.map(c => c.path).join(',')}`,
        })
        throw Object.assign(
          new Error(
            `فایل منبع حین انتقال تغییر کرد (${check.changedPaths.map(c => c.path).join(', ')})؛ نشست باطل شد تا Snapshot مخلوط ساخته نشود.`,
          ),
          {
            status: 409,
            public: true,
            code: 'concurrent_source_mutation',
            changedPaths: check.changedPaths,
          },
        )
      }
    }

    const status = getUploadStatus(actorUid, uploadId)
    if (status.missingChunks.length > 0) {
      throw Object.assign(
        new Error(`${status.missingChunks.length} قطعه هنوز منتقل نشده است؛ امکان Seal وجود ندارد.`),
        {
          status: 409,
          public: true,
          code: 'incomplete_chunks',
          missingChunks: status.missingChunks,
        },
      )
    }

    // Reconstruct & verify every file's full SHA-256 BEFORE committing pointer to snapshotStore:
    const manifestFiles = JSON.parse(row.manifest_json || '[]')
    const omissions = JSON.parse(row.omissions_json || '[]')
    const reassembledFiles = new Map()
    const richEntries = []

    for (const f of manifestFiles) {
      const buffers = f.chunkShas.map(sha => {
        const p = ownerChunkPath(actorUid, sha)
        const b = readFileSync(p)
        if (sha256Hex(b) !== sha) {
          fail(500, `قطعهٔ ذخیره‌شده دچار خرابی شده است: ${sha}`)
        }
        return b
      })
      const fullBuf = Buffer.concat(buffers)
      const actualFileSha = sha256Hex(fullBuf)
      if (actualFileSha !== f.fileSha256 || fullBuf.length !== f.size) {
        invalidateUpload({ actorUid, uploadId, reason: `reassembly_mismatch:${f.path}` })
        throw Object.assign(new Error(`عدم تطابق فایل بازسازی‌شده پیش از Seal: ${f.path}`), {
          status: 422,
          public: true,
          code: 'file_reassembly_mismatch',
        })
      }
      reassembledFiles.set(f.path, fullBuf)
      richEntries.push({
        path: f.path,
        mode: f.mode || '100644',
        kind: f.kind || 'regular_text',
        linkTarget: f.linkTarget || null,
        size: fullBuf.length,
        sha256: actualFileSha,
      })
    }

    const snapshot = snapshotStore.createSnapshot({
      ownerId: actorUid,
      projectId: row.project_id,
      baseSha: row.base_sha,
      files: reassembledFiles,
      entries: richEntries,
      omissions,
    })

    const ts = now()
    run(
      "UPDATE dev_transfer_uploads SET state = 'sealed', sealed_snapshot_id = ?, updated_at = ? WHERE id = ?",
      snapshot.id,
      ts,
      uploadId,
    )

    return {
      uploadId,
      state: 'sealed',
      snapshot,
      replayed: false,
    }
  }

  // Two-way Download (Server -> Personal Device resumable chunk export):
  function createDownloadManifest(actorUid, snapshotId, { chunkSizeBytes = DEFAULT_TRANSFER_CHUNK_BYTES } = {}) {
    const { meta, files } = snapshotStore.readVerifiedSnapshotFiles(actorUid, snapshotId)
    const downloadFiles = []
    const chunkMap = new Map() // sha -> Buffer

    for (const [relPath, info] of files.entries()) {
      const chunks = splitBufferIntoChunks(info.buffer, chunkSizeBytes)
      for (const c of chunks) {
        chunkMap.set(c.sha256, c.buffer)
      }
      downloadFiles.push({
        path: relPath,
        mode: info.mode,
        kind: info.kind,
        linkTarget: info.linkTarget || null,
        size: info.buffer.length,
        fileSha256: sha256Hex(info.buffer),
        chunkShas: chunks.map(c => c.sha256),
      })
    }

    return {
      snapshotId: meta.id,
      manifestDigest: meta.manifestDigest,
      baseSha: meta.baseSha,
      files: downloadFiles,
      totalChunks: chunkMap.size,
      readChunk(chunkSha) {
        const b = chunkMap.get(chunkSha)
        if (!b) notFoundOrDenied()
        return b
      },
    }
  }

  function assembleVerifiedDownload({ downloadManifest, receivedChunksMap }) {
    const missing = []
    for (const f of downloadManifest.files) {
      for (const sha of f.chunkShas) {
        const buf = receivedChunksMap.get(sha)
        if (!buf || sha256Hex(buf) !== sha) {
          missing.push(sha)
        }
      }
    }
    if (missing.length > 0) {
      throw Object.assign(new Error(`${missing.length} قطعه در دانلود ناقص است.`), {
        status: 409,
        public: true,
        code: 'incomplete_download_chunks',
        missingChunks: [...new Set(missing)],
      })
    }

    const verifiedFiles = new Map()
    for (const f of downloadManifest.files) {
      const full = Buffer.concat(f.chunkShas.map(sha => receivedChunksMap.get(sha)))
      if (full.length !== f.size || sha256Hex(full) !== f.fileSha256) {
        throw Object.assign(new Error(`راستی‌آزمایی فایل دانلودی شکست خورد: ${f.path}`), {
          status: 422,
          public: true,
          code: 'corrupt_download_file',
        })
      }
      verifiedFiles.set(f.path, { buffer: full, mode: f.mode, kind: f.kind, linkTarget: f.linkTarget })
    }
    return verifiedFiles
  }

  return {
    initUpload,
    putChunk,
    getUploadStatus,
    invalidateUpload,
    sealUpload,
    createDownloadManifest,
    assembleVerifiedDownload,
    hasVerifiedOwnerChunk,
  }
}
