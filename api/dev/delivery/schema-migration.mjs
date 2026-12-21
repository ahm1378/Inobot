// Safe Database Schema Migration Rehearsal: Dry-Run, Backward-Compat Gate, Backup & Live Restore/Rollback Drill (T093 · FR18 · A16, A26).
//
// Invariants (contracts/accounts-git.md §۹ & tasks.md T093):
//   1. Never touches the live database directly during validation; clones live/baseline SQLite DB
//      into an isolated rehearsal environment (`VACUUM INTO`), creating a verified backup + SHA-256 digest!
//   2. Applies `upMigrationSql`, then tests **N-1 backward compatibility** (`previousAppQueries`: queries
//      and inserts representing the currently running application version during rolling deploy).
//      Destructive or incompatible changes (e.g., `DROP COLUMN`, `DROP TABLE`, or adding `NOT NULL` column
//      without `DEFAULT` breaking N-1 inserts) are STOPPED BEFORE RELEASE (`releasePermitted: false`)!
//   3. Actually executes the rollback plan (`downMigrationSql` AND clean backup restore rehearsal) in
//      the scratch environment and verifies post-restore row checksums match the pre-migration snapshot!

import { mkdirSync, readFileSync, rmSync, cpSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import { createHash, randomUUID } from 'node:crypto'
import { fail } from '../../store.mjs'

function sha256File(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

function dumpCanonicalRows(db) {
  const tables = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name ASC")
    .all()
    .map(r => r.name)
  const snapshot = {}
  for (const t of tables) {
    snapshot[t] = db.prepare(`SELECT * FROM "${t}"`).all()
  }
  return createHash('sha256').update(JSON.stringify(snapshot)).digest('hex')
}

export function rehearseSchemaMigration({
  baselineDbPath,
  upMigrationSql,
  downMigrationSql = '',
  previousAppCompatibilityQueries = [], // Array<string> of SQL statements representing N-1 running app traffic
  scratchRoot = join(tmpdir(), 'hamrah-schema-rehearsal'),
}) {
  if (!baselineDbPath || !upMigrationSql) {
    fail(400, 'مسیر پایگاه دادهٔ پایه و دستور Migration برای Dry-Run الزامی است.')
  }

  const workDir = resolve(scratchRoot, `mig_${randomUUID().slice(0, 12)}`)
  mkdirSync(workDir, { recursive: true, mode: 0o700 })

  const backupFile = join(workDir, 'pre-migration-backup.sqlite')
  const dryRunFile = join(workDir, 'dry-run.sqlite')
  const restoreDrillFile = join(workDir, 'restore-drill.sqlite')

  try {
    // 1. Consistent backup via `VACUUM INTO` from baseline DB (zero mutation of baseline!):
    const srcDb = new DatabaseSync(resolve(baselineDbPath))
    const preDataDigest = dumpCanonicalRows(srcDb)
    srcDb.exec(`VACUUM INTO '${backupFile.replace(/'/g, "''")}'`)
    srcDb.close()
    const backupSha256 = sha256File(backupFile)

    cpSync(backupFile, dryRunFile)
    const dryDb = new DatabaseSync(dryRunFile)

    let upSucceeded = false
    let upError = null
    const compatFailures = []
    let downRollbackSucceeded = false
    let downError = null

    try {
      // 2. Dry-run `upMigrationSql`:
      try {
        dryDb.exec(upMigrationSql)
        upSucceeded = true
      } catch (err) {
        upError = String(err?.message || err)
      }

      // 3. Test N-1 backward compatibility against the migrated schema:
      if (upSucceeded) {
        for (const sql of previousAppCompatibilityQueries) {
          try {
            dryDb.exec('SAVEPOINT compat_probe')
            dryDb.exec(sql)
            dryDb.exec('ROLLBACK TO SAVEPOINT compat_probe')
            dryDb.exec('RELEASE SAVEPOINT compat_probe')
          } catch (err) {
            try {
              dryDb.exec('ROLLBACK TO SAVEPOINT compat_probe')
              dryDb.exec('RELEASE SAVEPOINT compat_probe')
            } catch {}
            compatFailures.push({
              query: sql,
              error: String(err?.message || err),
            })
          }
        }
      }

      // 4. Rehearse `downMigrationSql` if provided:
      if (upSucceeded && downMigrationSql.trim()) {
        try {
          dryDb.exec(downMigrationSql)
          const afterDownDigest = dumpCanonicalRows(dryDb)
          downRollbackSucceeded = afterDownDigest === preDataDigest
          if (!downRollbackSucceeded) {
            downError = 'down_migration_data_digest_mismatch'
          }
        } catch (err) {
          downError = String(err?.message || err)
        }
      }
    } finally {
      dryDb.close()
    }

    // 5. Always rehearse full backup restore in clean restore file and verify exact data digest:
    cpSync(backupFile, restoreDrillFile)
    const restoredDb = new DatabaseSync(restoreDrillFile)
    const restoredDataDigest = dumpCanonicalRows(restoredDb)
    restoredDb.close()
    const backupRestoreVerified = restoredDataDigest === preDataDigest

    const backwardCompatible = upSucceeded && compatFailures.length === 0
    const rollbackPlanVerified = downMigrationSql.trim()
      ? downRollbackSucceeded && backupRestoreVerified
      : backupRestoreVerified

    const releasePermitted = upSucceeded && backwardCompatible && rollbackPlanVerified

    return {
      releasePermitted,
      upSucceeded,
      upError,
      backwardCompatible,
      compatFailures,
      downRollbackSucceeded: downMigrationSql.trim() ? downRollbackSucceeded : null,
      downError,
      backupSha256,
      backupRestoreVerified,
      preDataDigest,
      summaryFa: releasePermitted
        ? 'Dry-run تغییر Schema، سازگاری عقب‌رو (N-1) و تمرین بازگردانی پشتیبان با موفقیت تأیید شد.'
        : `تغییر Schema پیش از انتشار متوقف شد (${upError || compatFailures[0]?.error || downError || 'ناسازگار'}).`,
    }
  } finally {
    rmSync(workDir, { recursive: true, force: true })
  }
}
