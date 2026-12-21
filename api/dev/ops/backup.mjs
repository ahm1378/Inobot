// Encrypted Off-Host Backup, Clean-Room Restore & Post-Restore Effect/Spend Reconciler (T051 · FR26, FR28 · A05, A06).
//
// Invariants (operations.md §رخداد و بازیابی & §سنجه و سیاست داده #2, #4):
//   1. Produces an atomic SQLite snapshot via `VACUUM INTO` + all `dev-snapshots` & `dev-artifacts`
//      files + store key material, computes per-file SHA-256 checksums, and encrypts the entire
//      archive with **AES-256-GCM** using a 32-byte `offHostKey` stored SEPARATELY from the bundle!
//   2. Restores into a brand-new clean directory, verifies the AES-GCM auth tag AND every entry's
//      SHA-256 checksum before opening the store.
//   3. Runs post-restore safety fencing & reconciliation (`reconcileRestoredStore`):
//      - Applies any out-of-band deletion tombstones (`tombstoneProjectIds` / `tombstoneRunIds`)
//        BEFORE exposing the restored database!
//      - Sweeps stale `leased` steps and converts any interrupted `executing` external effects
//        into `unknown` (`reconciling`) + reconciles against destination (`inspectRemoteEffectFn`)
//        and provider usage (`inspectRemoteChargeFn`) so restore NEVER causes a duplicate PR or
//        duplicate API charge!

import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
} from 'node:crypto'
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  lstatSync,
  readFileSync,
  writeFileSync,
  existsSync,
  rmSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, dirname, resolve, sep, posix } from 'node:path'
import { gzipSync, gunzipSync } from 'node:zlib'
import { openStore, fail } from '../../store.mjs'
import { createDevWorkspace } from '../index.mjs'
import { createDevEffectLedger } from '../delivery/effects-ledger.mjs'

const BACKUP_MAGIC = 'HAMRAH_ENC_BKP_V1'

function sha256Hex(buf) {
  return createHash('sha256').update(buf).digest('hex')
}

function walkFilesRelative(baseDir) {
  const out = []
  if (!existsSync(baseDir)) return out
  function walk(dir) {
    for (const name of readdirSync(dir).sort()) {
      const abs = join(dir, name)
      const st = lstatSync(abs)
      if (st.isDirectory()) walk(abs)
      else if (st.isFile()) {
        const rel = relative(baseDir, abs).split(sep).join(posix.sep)
        out.push({ rel, abs })
      }
    }
  }
  walk(baseDir)
  return out
}

export function generateOffHostBackupKey() {
  return randomBytes(32)
}

export function createEncryptedOffHostBackup({
  store,
  dataDir,
  offHostKey, // 32-byte Buffer or 64-hex string, kept separate from backup file!
  outputFilePath,
}) {
  const keyBuf = Buffer.isBuffer(offHostKey) ? offHostKey : Buffer.from(String(offHostKey), 'hex')
  if (keyBuf.length !== 32) {
    fail(400, 'کلید رمزنگاری پشتیبان خارج از میزبان باید دقیقاً ۳۲ بایت (AES-256) باشد.')
  }

  const stageDir = mkdtempSync(join(tmpdir(), 'hamrah-bkp-stage-'))
  try {
    const vacuumDbPath = join(stageDir, 'hamrah.sqlite')
    // Atomic consistent online SQLite backup via `VACUUM INTO`:
    const escapedPath = vacuumDbPath.replace(/'/g, "''")
    store.db.exec(`VACUUM INTO '${escapedPath}'`)

    const entries = []
    const dbBuf = readFileSync(vacuumDbPath)
    entries.push({
      path: 'hamrah.sqlite',
      sha256: sha256Hex(dbBuf),
      size: dbBuf.length,
      base64: dbBuf.toString('base64'),
    })

    // Include store encryption key (`secret.key` or `master.key` in dataDir) + `dev-snapshots` + `dev-artifacts`:
    const resolvedData = resolve(dataDir)
    for (const topEntry of readdirSync(resolvedData).sort()) {
      if (topEntry.startsWith('hamrah.sqlite') || topEntry.startsWith('app.db') || topEntry === 'dev-sandboxes') {
        continue
      }
      const absTop = join(resolvedData, topEntry)
      const st = lstatSync(absTop)
      if (st.isFile()) {
        const b = readFileSync(absTop)
        entries.push({
          path: topEntry,
          sha256: sha256Hex(b),
          size: b.length,
          base64: b.toString('base64'),
        })
      } else if (st.isDirectory() && ['dev-snapshots', 'dev-artifacts'].includes(topEntry)) {
        for (const f of walkFilesRelative(absTop)) {
          const b = readFileSync(f.abs)
          entries.push({
            path: `${topEntry}/${f.rel}`,
            sha256: sha256Hex(b),
            size: b.length,
            base64: b.toString('base64'),
          })
        }
      }
    }

    // Note: Check how `openStore` names its SQLite file (`app.db` vs `hamrah.sqlite`):
    const actualSqliteName = existsSync(join(resolvedData, 'app.db')) ? 'app.db' : 'hamrah.sqlite'
    entries[0].path = actualSqliteName

    const manifestDigest = sha256Hex(
      Buffer.from(entries.map(e => `${e.path}:${e.sha256}:${e.size}`).join('\n'), 'utf8'),
    )
    const payloadJson = JSON.stringify({
      magic: BACKUP_MAGIC,
      createdAt: Date.now(),
      manifestDigest,
      entryCount: entries.length,
      entries,
    })

    const compressed = gzipSync(Buffer.from(payloadJson, 'utf8'))
    const iv = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', keyBuf, iv)
    cipher.setAAD(Buffer.from(BACKUP_MAGIC, 'utf8'))
    const ciphertext = Buffer.concat([cipher.update(compressed), cipher.final()])
    const authTag = cipher.getAuthTag()

    // Envelope format: [17B magic][12B iv][16B tag][ciphertext]
    const magicBuf = Buffer.from(BACKUP_MAGIC, 'utf8')
    const bundle = Buffer.concat([magicBuf, iv, authTag, ciphertext])
    mkdirSync(dirname(resolve(outputFilePath)), { recursive: true, mode: 0o700 })
    writeFileSync(resolve(outputFilePath), bundle, { mode: 0o600 })

    return {
      outputFilePath: resolve(outputFilePath),
      bundleBytes: bundle.length,
      bundleSha256: sha256Hex(bundle),
      manifestDigest,
      entryCount: entries.length,
    }
  } finally {
    rmSync(stageDir, { recursive: true, force: true })
  }
}

export async function restoreAndReconcileBackup({
  backupFilePath,
  offHostKey,
  targetRestoreDir,
  tombstones = { deletedRunIds: [], deletedProjectIds: [] },
  inspectRemoteEffectFn = null,
  inspectRemoteChargeFn = null,
}) {
  const keyBuf = Buffer.isBuffer(offHostKey) ? offHostKey : Buffer.from(String(offHostKey), 'hex')
  if (keyBuf.length !== 32) {
    fail(400, 'کلید بازیابی نامعتبر است.')
  }
  const bundle = readFileSync(resolve(backupFilePath))
  const magicLen = Buffer.byteLength(BACKUP_MAGIC, 'utf8')
  if (bundle.length < magicLen + 28 || bundle.subarray(0, magicLen).toString('utf8') !== BACKUP_MAGIC) {
    fail(422, 'قالب بستهٔ پشتیبان معتبر نیست.')
  }

  const iv = bundle.subarray(magicLen, magicLen + 12)
  const authTag = bundle.subarray(magicLen + 12, magicLen + 28)
  const ciphertext = bundle.subarray(magicLen + 28)

  let decompressed
  try {
    const decipher = createDecipheriv('aes-256-gcm', keyBuf, iv)
    decipher.setAAD(Buffer.from(BACKUP_MAGIC, 'utf8'))
    decipher.setAuthTag(authTag)
    const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()])
    decompressed = gunzipSync(decrypted)
  } catch {
    throw Object.assign(new Error('رمزگشایی پشتیبان شکست خورد (کلید نادرست یا فایل دست‌کاری شده است).'), {
      status: 401,
      public: true,
      code: 'backup_decryption_failed',
    })
  }

  const parsed = JSON.parse(decompressed.toString('utf8'))
  const recomputedDigest = sha256Hex(
    Buffer.from(parsed.entries.map(e => `${e.path}:${e.sha256}:${e.size}`).join('\n'), 'utf8'),
  )
  if (recomputedDigest !== parsed.manifestDigest) {
    fail(422, 'عدم تطابق Checksum فهرست پشتیبان.')
  }

  const cleanDir = resolve(targetRestoreDir)
  mkdirSync(cleanDir, { recursive: true, mode: 0o700 })

  for (const entry of parsed.entries) {
    const dest = resolve(cleanDir, entry.path)
    if (dest !== cleanDir && !dest.startsWith(cleanDir + sep)) {
      fail(422, `مسیر غیرمجاز در پشتیبان: ${entry.path}`)
    }
    const buf = Buffer.from(entry.base64, 'base64')
    if (buf.length !== entry.size || sha256Hex(buf) !== entry.sha256) {
      fail(422, `خرابی Checksum در فایل بازیابی‌شده: ${entry.path}`)
    }
    mkdirSync(dirname(dest), { recursive: true, mode: 0o700 })
    writeFileSync(dest, buf, { mode: 0o600 })
  }

  // Open restored store & apply tombstones + sweep leases + reconcile effects & holds BEFORE accepting traffic!
  const restoredStore = openStore(cleanDir)
  const dev = createDevWorkspace({ store: restoredStore, env: { DATA_DIR: cleanDir } })
  const effects = createDevEffectLedger(restoredStore, {
    eventEngine: dev.eventEngine,
    policy: dev.policy,
  })

  // 1. Apply deletion tombstones (`operations.md`: "restore باید tombstoneهای جدید را قبل از بازگشایی اعمال کند"):
  for (const rId of tombstones.deletedRunIds || []) {
    restoredStore.run('DELETE FROM dev_runs WHERE id = ?', rId)
  }
  for (const pId of tombstones.deletedProjectIds || []) {
    restoredStore.run('UPDATE dev_projects SET deleted_at = ? WHERE id = ?', Date.now(), pId)
  }

  // 2. Fence any `executing` external effects interrupted by host crash into `unknown` -> reconcile:
  restoredStore.run(
    "UPDATE dev_effects SET status = 'unknown', error_message = 'interrupted_before_backup' WHERE status = 'executing'",
  )
  let reconciledEffects = 0
  if (typeof inspectRemoteEffectFn === 'function') {
    const unknowns = restoredStore.all("SELECT id, owner_id FROM dev_effects WHERE status = 'unknown'")
    for (const u of unknowns) {
      await effects.reconcileEffect({
        actorUid: u.owner_id,
        effectId: u.id,
        inspectRemoteFn: inspectRemoteEffectFn,
      })
      reconciledEffects++
    }
  }

  // 3. Fence any `held` API reservations interrupted mid-flight into `unknown` -> reconcile if receipt available:
  let reconciledHolds = 0
  const openHolds = restoredStore.all("SELECT id, owner_id, call_id, settlement_state FROM dev_usage_holds WHERE settlement_state IN ('held','unknown')")
  for (const h of openHolds) {
    if (h.settlement_state === 'held') {
      dev.usageLedger.markUnknown({
        ownerId: h.owner_id,
        holdId: h.id,
        note: 'fenced_on_backup_restore',
      })
    }
    if (typeof inspectRemoteChargeFn === 'function') {
      const check = await inspectRemoteChargeFn({ holdId: h.id, callId: h.call_id, ownerId: h.owner_id })
      if (check?.known) {
        dev.usageLedger.reconcileUnknown({
          ownerId: h.owner_id,
          holdId: h.id,
          resolution: check.charged ? 'settled' : 'not_charged',
          actual: check.actual || {},
          providerReceipt: check.providerReceipt,
        })
        reconciledHolds++
      }
    }
  }

  // 4. Sweep expired step leases safely:
  dev.scheduler.sweepExpiredLeases({
    hasUncertainSideEffect: step =>
      Boolean(
        restoredStore.get(
          "SELECT 1 FROM dev_effects WHERE run_id = ? AND status = 'unknown' LIMIT 1",
          step.runId,
        ),
      ),
  })

  return {
    restoredStore,
    dev,
    effects,
    manifestDigest: parsed.manifestDigest,
    entryCount: parsed.entries.length,
    reconciledEffects,
    reconciledHolds,
  }
}
