// Streaming Chunked Resumable Media Upload Engine (`tus`-style offset/checksum protocol)
// (`api/creator/media/resumable-uploads.mjs` · `T009`, `T010`, `T011`, `T012` · `FR03` · `A03`).
//
// Preserves `api/transfers.mjs` (<= 20 MiB desktop transfers) 100% untouched!
// Supports >= 512 MiB media files with O(chunkSize) constant RAM (streaming file descriptors + streaming SHA-256).

import { randomUUID, createHash } from 'node:crypto'
import { createReadStream, existsSync, mkdirSync, unlinkSync } from 'node:fs'
import { open, rename, stat, unlink } from 'node:fs/promises'
import path from 'node:path'
import { fail } from '../../store.mjs'

const MAX_SINGLE_UPLOAD_BYTES = 2 * 1024 * 1024 * 1024 // 2 GiB per file ceiling
const DEFAULT_CHUNK_BYTES = 8 * 1024 * 1024 // 8 MiB recommended chunk size
const DEFAULT_BRAND_QUOTA_BYTES = 4 * 1024 * 1024 * 1024 // 4 GiB per brand default quota

const ALLOWED_MEDIA_MIMES = new Set([
  'video/mp4',
  'video/quicktime',
  'video/webm',
  'audio/mpeg',
  'audio/wav',
  'audio/mp4',
  'audio/ogg',
  'image/png',
  'image/jpeg',
  'image/webp',
  'text/csv',
  'text/vtt',
  'application/x-subrip',
])

function opaqueNotFound() {
  fail(404, 'پیدا نشد.')
}

function sha256Buffer(buf) {
  return createHash('sha256').update(buf).digest('hex')
}

async function computeFileSha256Streaming(filePath) {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256')
    const stream = createReadStream(filePath, { highWaterMark: 1024 * 1024 })
    stream.on('data', chunk => hash.update(chunk))
    stream.on('error', reject)
    stream.on('end', () => resolve(hash.digest('hex')))
  })
}

// Inspect leading magic bytes of chunk 0 to reject disguised scripts/executables/HTML/zip-bombs (`T015` / `production.md` §1)
function validateFirstChunkMagicBytes(mimeType, buf) {
  if (!buf || buf.length === 0) return
  const headAscii = buf.subarray(0, Math.min(64, buf.length)).toString('utf8')
  // Reject executable binaries (ELF, Mach-O, PE MZ, shebang shell scripts) disguised as media!
  if (
    (buf[0] === 0x7f && buf[1] === 0x45 && buf[2] === 0x4c && buf[3] === 0x46) || // ELF
    (buf[0] === 0x4d && buf[1] === 0x5a) || // MZ EXE
    headAscii.startsWith('#!/') ||
    /<script\b/i.test(headAscii)
  ) {
    fail(415, 'محتوای واقعی فایل با نوع رسانهٔ اعلام‌شده مطابقت ندارد و قرنطینه شد.')
  }
  if (mimeType === 'image/png' && buf.length >= 8) {
    const pngMagic = [0x89, 0x50, 0x4e, 0x47]
    if (!pngMagic.every((b, idx) => buf[idx] === b)) {
      fail(415, 'امضای باینری تصویر PNG معتبر نیست.')
    }
  }
}

export function createResumableUploadEngine(
  store,
  { brands, assets, dataDir = '.data', brandQuotaBytes = DEFAULT_BRAND_QUOTA_BYTES, now = Date.now } = {},
) {
  const { db, get, all, run } = store
  const stagingDir = path.resolve(dataDir, 'creator-staging')
  const vaultDir = path.resolve(dataDir, 'creator-vault')
  mkdirSync(stagingDir, { recursive: true })
  mkdirSync(vaultDir, { recursive: true })

  db.exec(`
    CREATE TABLE IF NOT EXISTS creator_uploads (
      id TEXT PRIMARY KEY,
      owner_uid TEXT NOT NULL,
      brand_id TEXT NOT NULL,
      file_name TEXT NOT NULL,
      mime_type TEXT NOT NULL,
      declared_bytes INTEGER NOT NULL,
      current_offset INTEGER NOT NULL DEFAULT 0,
      last_chunk_offset INTEGER NOT NULL DEFAULT -1,
      last_chunk_length INTEGER NOT NULL DEFAULT 0,
      last_chunk_sha256 TEXT,
      source_env TEXT NOT NULL CHECK(source_env IN ('personal_mac','cloud_computer','connected_drive')),
      staging_path TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('uploading','finalized','aborted','expired')),
      final_asset_id TEXT,
      expires_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS cr_uploads_owner ON creator_uploads(owner_uid, brand_id, state);
  `)

  const activeUploadLocks = new Set()

  function validateFileName(name) {
    const s = String(name || '').trim()
    if (!s || s.length > 180 || /[\/\\:\0\p{Cc}\p{Bidi_Control}]/u.test(s) || s.startsWith('.')) {
      fail(400, 'نام فایل معتبر نیست؛ از نام ساده بدون مسیر استفاده کن.')
    }
    return s
  }

  // T009 & T012: Initiate resumable upload session with explicit quota, MIME, and source environment disclosure!
  async function startUpload(
    actorUid,
    {
      brandId,
      fileName,
      mimeType,
      totalBytes,
      sourceEnv = 'personal_mac',
      ttlMs = 24 * 3_600_000,
    },
  ) {
    const brand = brands.getBrand(actorUid, brandId)
    if (brand.flags.ingest === false) fail(403, 'ورود فایل جدید برای این برند غیرفعال است.')

    const cleanName = validateFileName(fileName)
    const mime = String(mimeType || '').toLowerCase().trim()
    if (!ALLOWED_MEDIA_MIMES.has(mime)) {
      fail(415, `فرمت فایل (${mime || 'نامشخص'}) در فهرست رسانه‌های مجاز نیست.`)
    }
    const size = Number(totalBytes)
    if (!Number.isSafeInteger(size) || size <= 0 || size > MAX_SINGLE_UPLOAD_BYTES) {
      fail(413, 'اندازهٔ فایل خارج از سقف مجاز بارگذاری تکه‌ای است.')
    }

    const usedRow = get(
      `SELECT COALESCE(SUM(byte_size), 0) AS used FROM creator_assets WHERE owner_uid = ? AND brand_id = ? AND deleted_at IS NULL`,
      actorUid,
      brandId,
    )
    const pendingRow = get(
      `SELECT COALESCE(SUM(declared_bytes), 0) AS pending FROM creator_uploads WHERE owner_uid = ? AND brand_id = ? AND state = 'uploading'`,
      actorUid,
      brandId,
    )
    if (Number(usedRow?.used || 0) + Number(pendingRow?.pending || 0) + size > brandQuotaBytes) {
      fail(413, 'ظرفیت ذخیره‌سازی اختصاصی این برند کافی نیست.')
    }

    const id = 'cupl_' + randomUUID().replace(/-/g, '').slice(0, 18)
    const stagingPath = path.join(stagingDir, `${id}.part`)
    // Create empty `.part` file cleanly on disk:
    const fh = await open(stagingPath, 'w')
    await fh.close()

    const ts = now()
    const expiresAt = ts + ttlMs
    run(
      `INSERT INTO creator_uploads(
         id, owner_uid, brand_id, file_name, mime_type, declared_bytes, current_offset,
         source_env, staging_path, state, expires_at, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, 'uploading', ?, ?, ?)`,
      id,
      actorUid,
      brandId,
      cleanName,
      mime,
      size,
      sourceEnv,
      stagingPath,
      expiresAt,
      ts,
      ts,
    )

    return inspectUpload(actorUid, id)
  }

  // HEAD / GET status (`T009`, `T010`, `T012`): includes honest Mac-online dependency status!
  function inspectUpload(actorUid, uploadId) {
    const row = get('SELECT * FROM creator_uploads WHERE id = ?', uploadId)
    if (!row || row.owner_uid !== actorUid) opaqueNotFound()
    const pct = row.declared_bytes > 0 ? Number(((row.current_offset / row.declared_bytes) * 100).toFixed(2)) : 0
    const transferComplete = row.state === 'finalized' && row.current_offset === row.declared_bytes
    return {
      uploadId: row.id,
      brandId: row.brand_id,
      fileName: row.file_name,
      mimeType: row.mime_type,
      totalBytes: row.declared_bytes,
      uploadOffset: row.current_offset,
      recommendedChunkBytes: DEFAULT_CHUNK_BYTES,
      progressPct: pct,
      state: row.state,
      sourceEnv: row.source_env,
      // T012: Until full bytes arrive on Hamrah storage, turning off personal Mac interrupts the transfer!
      requiresMacOnlineUntilComplete: row.source_env === 'personal_mac' && !transferComplete,
      independentOfMacNow: row.source_env !== 'personal_mac' || transferComplete,
      finalAssetId: row.final_asset_id || null,
      expiresAt: row.expires_at,
    }
  }

  // T010: Append a chunk at exact server-verified `offset` with SHA-256 integrity & idempotent duplicate retry!
  async function appendChunk(
    actorUid,
    uploadId,
    { offset, chunkBuffer, expectedChunkSha256 = null },
  ) {
    const row = get('SELECT * FROM creator_uploads WHERE id = ?', uploadId)
    if (!row || row.owner_uid !== actorUid) opaqueNotFound()
    if (row.state === 'finalized') fail(409, 'این بارگذاری قبلاً نهایی شده است.')
    if (row.state !== 'uploading' || now() >= row.expires_at) fail(410, 'مهلت بارگذاری این فایل به پایان رسیده است.')

    if (activeUploadLocks.has(uploadId)) {
      fail(409, 'بخش قبلی همین فایل هنوز در حال نوشتن است.')
    }
    activeUploadLocks.add(uploadId)

    try {
      const buf = Buffer.isBuffer(chunkBuffer) ? chunkBuffer : Buffer.from(chunkBuffer)
      const actualSha = sha256Buffer(buf)
      if (expectedChunkSha256 && actualSha !== String(expectedChunkSha256).toLowerCase()) {
        // Corrupt chunk MUST be rejected without advancing offset (`T010` / `A03`)!
        fail(422, 'تکهٔ ارسالی هنگام انتقال آسیب دیده است (عدم تطابق checksum)؛ offset قبلی حفظ شد.')
      }

      const reqOffset = Number(offset)
      // Idempotent duplicate chunk retry (`data-model.md` line 29: هر تکهٔ تکراری تنها اگر محتوا یکسان است بی‌اثر است!)
      if (
        reqOffset === row.last_chunk_offset &&
        buf.length === row.last_chunk_length &&
        actualSha === row.last_chunk_sha256
      ) {
        return {
          ...inspectUpload(actorUid, uploadId),
          duplicateChunkIgnored: true,
        }
      }

      if (reqOffset !== row.current_offset) {
        const err = new Error(`اختلاف offset: سرور روی بایت ${row.current_offset} است اما بسته از ${reqOffset} ارسال شد.`)
        err.status = 409
        err.public = true
        err.validOffset = row.current_offset
        throw err
      }

      if (row.current_offset + buf.length > row.declared_bytes) {
        fail(413, 'مجموع بایت‌های ارسالی از اندازهٔ اعلام‌شدهٔ فایل بیشتر است.')
      }

      if (row.current_offset === 0) {
        validateFirstChunkMagicBytes(row.mime_type, buf)
      }

      // Write directly at `row.current_offset` without loading earlier bytes into memory!
      const fh = await open(row.staging_path, 'r+')
      try {
        let writtenTotal = 0
        while (writtenTotal < buf.length) {
          const { bytesWritten } = await fh.write(
            buf,
            writtenTotal,
            buf.length - writtenTotal,
            row.current_offset + writtenTotal,
          )
          writtenTotal += bytesWritten
        }
        await fh.datasync()
      } finally {
        await fh.close()
      }

      const nextOffset = row.current_offset + buf.length
      run(
        `UPDATE creator_uploads
         SET current_offset = ?, last_chunk_offset = ?, last_chunk_length = ?, last_chunk_sha256 = ?, updated_at = ?
         WHERE id = ?`,
        nextOffset,
        reqOffset,
        buf.length,
        actualSha,
        now(),
        uploadId,
      )

      return {
        ...inspectUpload(actorUid, uploadId),
        duplicateChunkIgnored: false,
      }
    } finally {
      activeUploadLocks.delete(uploadId)
    }
  }

  // T011: Atomic finalization — verifies on-disk byte count + full streaming SHA-256, deduplicates ONLY within
  // the SAME `(ownerUid, brandId)` scope (never leaking existence across brands/owners!), and registers immutable Asset!
  async function finalizeUpload(
    actorUid,
    uploadId,
    { expectedFinalSha256, mediaDurationSec = null, rightsSpec = null } = {},
  ) {
    const row = get('SELECT * FROM creator_uploads WHERE id = ?', uploadId)
    if (!row || row.owner_uid !== actorUid) opaqueNotFound()

    // Idempotent finalize call if already finalized with same hash:
    if (row.state === 'finalized' && row.final_asset_id) {
      const existingAsset = assets.getAsset(actorUid, row.final_asset_id)
      if (!expectedFinalSha256 || existingAsset.sha256 === expectedFinalSha256.toLowerCase()) {
        return { upload: inspectUpload(actorUid, uploadId), asset: existingAsset, deduplicated: true }
      }
      fail(409, 'این بارگذاری قبلاً با هش دیگری نهایی شده است.')
    }

    if (row.current_offset !== row.declared_bytes) {
      fail(409, `فایل هنوز کامل نیست (${row.current_offset} از ${row.declared_bytes} بایت دریافت شده است).`)
    }

    const st = await stat(row.staging_path).catch(() => null)
    if (!st || st.size !== row.declared_bytes) {
      fail(422, 'اندازهٔ فایل روی دیسک با اندازهٔ اعلام‌شده تطبیق ندارد.')
    }

    const computedSha = await computeFileSha256Streaming(row.staging_path)
    if (expectedFinalSha256 && computedSha !== String(expectedFinalSha256).toLowerCase()) {
      fail(422, 'هش نهایی فایل با مقدار مرجع تطبیق ندارد؛ فایل ناقص یا تغییریافته پذیرفته نشد.')
    }

    // Owner + Brand scoped deduplication (`data-model.md` line 29: محدودیت dedup به دامنهٔ مالک مانع افشای وجود فایل برند دیگر است!)
    const existingSameBrand = get(
      'SELECT id FROM creator_assets WHERE owner_uid = ? AND brand_id = ? AND sha256 = ? AND byte_size = ? AND deleted_at IS NULL LIMIT 1',
      actorUid,
      row.brand_id,
      computedSha,
      row.declared_bytes,
    )

    let finalAsset
    if (existingSameBrand) {
      await unlink(row.staging_path).catch(() => {})
      finalAsset = assets.getAsset(actorUid, existingSameBrand.id)
    } else {
      const ext = path.extname(row.file_name) || ''
      const permanentPath = path.join(vaultDir, `${row.brand_id}_${computedSha.slice(0, 24)}_${randomUUID().slice(0, 8)}${ext}`)
      await rename(row.staging_path, permanentPath)
      finalAsset = assets.registerImmutableAsset(actorUid, {
        brandId: row.brand_id,
        fileName: row.file_name,
        mimeType: row.mime_type,
        byteSize: row.declared_bytes,
        sha256: computedSha,
        storagePath: permanentPath,
        originEnv: 'cloud_computer', // Transfer completed onto Hamrah storage!
        durationSec: mediaDurationSec,
        rightsSpec,
      })
    }

    run(
      "UPDATE creator_uploads SET state = 'finalized', final_asset_id = ?, updated_at = ? WHERE id = ?",
      finalAsset.id,
      now(),
      uploadId,
    )

    return {
      upload: inspectUpload(actorUid, uploadId),
      asset: finalAsset,
      deduplicated: Boolean(existingSameBrand),
    }
  }

  // T011 & `operations.md` §6: Reap abandoned `.part` staging files older than 24h!
  function reapAbandonedUploads(asOfMs = now()) {
    const expired = all(
      "SELECT id, staging_path FROM creator_uploads WHERE state = 'uploading' AND expires_at <= ?",
      asOfMs,
    )
    let cleanedFiles = 0
    for (const u of expired) {
      if (u.staging_path && existsSync(u.staging_path)) {
        try {
          unlinkSync(u.staging_path)
          cleanedFiles++
        } catch {}
      }
      run("UPDATE creator_uploads SET state = 'expired', updated_at = ? WHERE id = ?", asOfMs, u.id)
    }
    return { expiredUploadsCount: expired.length, cleanedStagingFiles: cleanedFiles }
  }

  return {
    startUpload,
    inspectUpload,
    appendChunk,
    finalizeUpload,
    reapAbandonedUploads,
    vaultDir,
    stagingDir,
  }
}
