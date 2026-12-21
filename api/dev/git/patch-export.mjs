// ACL-Guarded Unified Git Patch, Changed-File Manifest & Artifact Exporter (T031 · FR17, FR19 · A13).
//
// Produces a clean, `git apply`-compatible unified diff patch between the pinned `baseSnapshotId`
// and the verified `finalSnapshotId` (using temporary clean directories + `git diff --no-index`
// or `git init` + `git diff --binary`), alongside:
//   - structured changed-files manifest (`added`, `modified`, `deleted`, `mode`, `sha256`, `bytes`)
//   - full content bundle of changed files + SHA-256 checksums
//   - central ACL enforcement (`artifact:read` / `delivery:patch`) so another workspace user
//     (including workspace `owner`/`admin` who isn't a project member) receives 404 `not_found`!

import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { fail } from '../../store.mjs'
import { migrateUp } from '../runs/schema.mjs'
import { notFoundOrDenied } from '../policy/acl.mjs'

const execFileAsync = promisify(execFile)

function sha256Hex(buf) {
  return createHash('sha256').update(buf).digest('hex')
}

async function generateGitUnifiedPatch(baseDir, finalDir, changedEntries) {
  const gitRoot = mkdtempSync(join(tmpdir(), 'hamrah-patch-gen-'))
  const gitEnv = {
    PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin',
    HOME: gitRoot,
    GIT_AUTHOR_NAME: 'Hamrah Bot',
    GIT_AUTHOR_EMAIL: 'bot@hamrah.local',
    GIT_COMMITTER_NAME: 'Hamrah Bot',
    GIT_COMMITTER_EMAIL: 'bot@hamrah.local',
    LC_ALL: 'C',
  }
  const runGit = (args, cwd = gitRoot) =>
    execFileAsync('git', args, { cwd, env: gitEnv, maxBuffer: 32 * 1024 * 1024 })

  try {
    await runGit(['init', '--quiet', '-b', 'main'])
    // Copy base files into gitRoot:
    const { cpSync } = await import('node:fs')
    cpSync(baseDir, gitRoot, {
      recursive: true,
      filter: src => !src.endsWith('/.git'),
    })
    await runGit(['add', '-A'])
    await runGit(['commit', '--quiet', '--allow-empty', '-m', 'base'])

    // Remove deleted files and copy final files so untouched files stay 100% identical:
    for (const item of changedEntries) {
      if (item.changeType === 'deleted') {
        rmSync(join(gitRoot, item.path), { force: true })
      }
    }
    cpSync(finalDir, gitRoot, {
      recursive: true,
      filter: src => !src.endsWith('/.git'),
    })
    await runGit(['add', '-A'])
    const { stdout } = await runGit(['diff', '--cached', '--full-index', '--no-color'])
    return stdout
  } finally {
    rmSync(gitRoot, { recursive: true, force: true })
  }
}

export function createArtifactExporter(
  store,
  { snapshotStore, policy, artifactsRootDir, now = Date.now } = {},
) {
  const { db, get, all, run } = store
  migrateUp(store, { now })
  const rootDir = resolve(
    artifactsRootDir || join(process.env.DATA_DIR || '.data', 'dev-artifacts'),
  )
  mkdirSync(rootDir, { recursive: true, mode: 0o700 })

  db.exec(`
    CREATE TABLE IF NOT EXISTS dev_artifacts (
      id TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      run_id TEXT NOT NULL REFERENCES dev_runs(id) ON DELETE CASCADE,
      revision INTEGER NOT NULL,
      kind TEXT NOT NULL CHECK(kind IN ('git_patch','changed_files_bundle','verification_report')),
      filename TEXT NOT NULL,
      content_type TEXT NOT NULL,
      size_bytes INTEGER NOT NULL,
      sha256 TEXT NOT NULL,
      base_sha TEXT NOT NULL DEFAULT '',
      disk_path TEXT NOT NULL,
      metadata_json TEXT NOT NULL DEFAULT '{}',
      created_at INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS dev_artifacts_run ON dev_artifacts(run_id, revision, created_at ASC);
  `)

  async function exportPatchArtifacts({
    ownerId,
    runId,
    baseSnapshotId,
    finalSnapshotId,
    verdict = null,
  }) {
    const runRow = get('SELECT * FROM dev_runs WHERE id = ? AND owner_id = ?', runId, ownerId)
    if (!runRow) notFoundOrDenied()

    const baseRead = snapshotStore.readVerifiedSnapshotFiles(ownerId, baseSnapshotId)
    const finalRead = snapshotStore.readVerifiedSnapshotFiles(ownerId, finalSnapshotId)

    const allPaths = new Set([...baseRead.files.keys(), ...finalRead.files.keys()])
    const changedManifest = []
    const fullChangedFiles = {}

    for (const p of [...allPaths].sort()) {
      const b = baseRead.files.get(p)
      const f = finalRead.files.get(p)
      if (!b && f) {
        const digest = sha256Hex(f.buffer)
        changedManifest.push({
          path: p,
          changeType: 'added',
          mode: f.mode,
          bytes: f.buffer.length,
          sha256: digest,
        })
        fullChangedFiles[p] = f.buffer.toString('utf8')
      } else if (b && !f) {
        changedManifest.push({
          path: p,
          changeType: 'deleted',
          mode: b.mode,
          bytes: 0,
          sha256: '',
        })
      } else if (b && f) {
        const bSha = sha256Hex(b.buffer)
        const fSha = sha256Hex(f.buffer)
        if (bSha !== fSha || b.mode !== f.mode) {
          changedManifest.push({
            path: p,
            changeType: 'modified',
            mode: f.mode,
            bytes: f.buffer.length,
            previousSha256: bSha,
            sha256: fSha,
          })
          fullChangedFiles[p] = f.buffer.toString('utf8')
        }
      }
    }

    const tmpCompare = mkdtempSync(join(tmpdir(), 'hamrah-diff-mat-'))
    let patchText = ''
    try {
      const baseDir = join(tmpCompare, 'base')
      const finalDir = join(tmpCompare, 'final')
      snapshotStore.materializeToDir(ownerId, baseSnapshotId, baseDir)
      snapshotStore.materializeToDir(ownerId, finalSnapshotId, finalDir)
      patchText = await generateGitUnifiedPatch(baseDir, finalDir, changedManifest)
    } finally {
      rmSync(tmpCompare, { recursive: true, force: true })
    }

    const ownerDir = join(
      rootDir,
      sha256Hex(Buffer.from(`owner:${ownerId}`, 'utf8')).slice(0, 24),
      runId,
    )
    mkdirSync(ownerDir, { recursive: true, mode: 0o700 })

    const patchBuf = Buffer.from(patchText, 'utf8')
    const patchSha = sha256Hex(patchBuf)
    const patchId = `art_${randomUUID().replace(/-/g, '')}`
    const patchDiskPath = join(ownerDir, `${patchId}.patch`)
    writeFileSync(patchDiskPath, patchBuf, { mode: 0o600 })

    const bundleObj = {
      runId,
      revision: runRow.current_revision,
      baseSha: baseRead.meta.baseSha,
      changedFiles: changedManifest,
      files: fullChangedFiles,
      verdict,
      patchSha256: patchSha,
    }
    const bundleBuf = Buffer.from(JSON.stringify(bundleObj, null, 2) + '\n', 'utf8')
    const bundleSha = sha256Hex(bundleBuf)
    const bundleId = `art_${randomUUID().replace(/-/g, '')}`
    const bundleDiskPath = join(ownerDir, `${bundleId}.bundle.json`)
    writeFileSync(bundleDiskPath, bundleBuf, { mode: 0o600 })

    const ts = now()
    db.exec('BEGIN IMMEDIATE')
    try {
      run(
        `INSERT INTO dev_artifacts(
           id, owner_id, project_id, run_id, revision, kind, filename, content_type,
           size_bytes, sha256, base_sha, disk_path, metadata_json, created_at
         ) VALUES (?, ?, ?, ?, ?, 'git_patch', ?, 'text/x-patch; charset=utf-8', ?, ?, ?, ?, ?, ?)`,
        patchId,
        ownerId,
        runRow.project_id,
        runId,
        runRow.current_revision,
        `${runId}-r${runRow.current_revision}.patch`,
        patchBuf.length,
        patchSha,
        baseRead.meta.baseSha,
        patchDiskPath,
        JSON.stringify({ changedCount: changedManifest.length, changedFiles: changedManifest }),
        ts,
      )
      run(
        `INSERT INTO dev_artifacts(
           id, owner_id, project_id, run_id, revision, kind, filename, content_type,
           size_bytes, sha256, base_sha, disk_path, metadata_json, created_at
         ) VALUES (?, ?, ?, ?, ?, 'changed_files_bundle', ?, 'application/json; charset=utf-8', ?, ?, ?, ?, ?, ?)`,
        bundleId,
        ownerId,
        runRow.project_id,
        runId,
        runRow.current_revision,
        `${runId}-r${runRow.current_revision}-files.json`,
        bundleBuf.length,
        bundleSha,
        baseRead.meta.baseSha,
        bundleDiskPath,
        JSON.stringify({ changedCount: changedManifest.length }),
        ts,
      )
      db.exec('COMMIT')
    } catch (err) {
      try {
        db.exec('ROLLBACK')
      } catch {}
      throw err
    }

    return {
      patchArtifact: getArtifactMeta(ownerId, patchId),
      bundleArtifact: getArtifactMeta(ownerId, bundleId),
      changedFiles: changedManifest,
      patchText,
      patchSha256: patchSha,
    }
  }

  function authorizeArtifact(actorUid, row, action = 'artifact:read') {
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

  function getArtifactMeta(actorUid, artifactId) {
    const row = get('SELECT * FROM dev_artifacts WHERE id = ?', artifactId)
    authorizeArtifact(actorUid, row, 'artifact:read')
    return formatArtifact(row)
  }

  function readArtifactBytes(actorUid, artifactId) {
    const row = get('SELECT * FROM dev_artifacts WHERE id = ?', artifactId)
    authorizeArtifact(
      actorUid,
      row,
      row?.kind === 'git_patch' ? 'delivery:patch' : 'artifact:read',
    )
    if (!existsSync(row.disk_path)) {
      fail(404, 'فایل خروجی روی دیسک یافت نشد.')
    }
    const buf = readFileSync(row.disk_path)
    if (sha256Hex(buf) !== row.sha256) {
      fail(500, 'عدم تطابق checksum فایل خروجی.')
    }
    return { meta: formatArtifact(row), buffer: buf }
  }

  function listRunArtifacts(actorUid, runId, { revision = null } = {}) {
    const runRow = get('SELECT * FROM dev_runs WHERE id = ?', runId)
    if (!runRow) notFoundOrDenied()
    if (policy) {
      policy.authorize(policy.userPrincipal(actorUid), 'artifact:read', {
        kind: 'run',
        id: runRow.id,
        ownerId: runRow.owner_id,
        projectId: runRow.project_id,
      })
    } else if (runRow.owner_id !== actorUid) {
      notFoundOrDenied()
    }
    const rows = revision
      ? all(
          'SELECT * FROM dev_artifacts WHERE run_id = ? AND revision = ? ORDER BY created_at ASC',
          runId,
          Number(revision),
        )
      : all('SELECT * FROM dev_artifacts WHERE run_id = ? ORDER BY created_at ASC', runId)
    return rows.map(formatArtifact)
  }

  function formatArtifact(row) {
    return {
      id: row.id,
      ownerId: row.owner_id,
      projectId: row.project_id,
      runId: row.run_id,
      revision: row.revision,
      kind: row.kind,
      filename: row.filename,
      contentType: row.content_type,
      sizeBytes: row.size_bytes,
      sha256: row.sha256,
      baseSha: row.base_sha,
      metadata: JSON.parse(row.metadata_json || '{}'),
      createdAt: row.created_at,
    }
  }

  return {
    exportPatchArtifacts,
    getArtifactMeta,
    readArtifactBytes,
    listRunArtifacts,
  }
}
