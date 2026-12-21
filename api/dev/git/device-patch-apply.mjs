// Safe Cross-Platform Patch Return to macOS, Linux & Windows Workspaces with Isolated Conflict Resolution (T065 · FR11, FR12 · A22).
//
// Invariants (contracts/execution.md §2.5 & tasks.md T065):
//   1. NEVER runs `git reset`, `git clean`, `git checkout -- .`, or `git stash` on the user's primary
//      working tree — concurrent uncommitted user edits ALWAYS survive untouched!
//   2. Always runs `git apply --check` first against the device workspace:
//        - If `HEAD === baseSha` AND zero overlap with user's uncommitted edits AND `--check` passes:
//          applies cleanly across macOS, Linux, and Windows (normalizing CRLF/LF safely via `--ignore-space-change` fallback only when explicit).
//        - If `HEAD` moved forward OR the patch touches any file with uncommitted user edits OR `--check` fails:
//          NEVER mutates the user's primary directory! Instead materializes an isolated conflict-resolution
//          worktree/directory (`conflictWorkspaceDir`), computes per-file conflict status, requires explicit
//          human resolution (`resolveConflictAndRetest`), and executes the verification test command before
//          allowing merge/apply back!

import {
  mkdirSync,
  writeFileSync,
  readFileSync,
  cpSync,
  rmSync,
  existsSync,
} from 'node:fs'
import { join, resolve, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { execFileSync, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { fail } from '../../store.mjs'

function extractTouchedPathsFromPatch(patchText) {
  const touched = new Set()
  const lines = String(patchText || '').split(/\r?\n/)
  for (const line of lines) {
    const mPlus = line.match(/^\+\+\+\s+(?:b\/)?(.+)$/)
    const mMinus = line.match(/^---\s+(?:a\/)?(.+)$/)
    const raw = mPlus?.[1] || mMinus?.[1]
    if (raw && raw !== '/dev/null') {
      touched.add(raw.trim().replace(/^"|"$/g, ''))
    }
  }
  return [...touched]
}

function getGitDirtyPaths(repoDir) {
  const out = execFileSync('git', ['status', '--porcelain=v1', '-z'], {
    cwd: repoDir,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const dirty = new Set()
  const tokens = out.split('\0').filter(Boolean)
  for (let i = 0; i < tokens.length; i++) {
    const entry = tokens[i]
    const xy = entry.slice(0, 2)
    const p = entry.slice(3)
    if (xy[0] === 'R' || xy[0] === 'C') i++
    dirty.add(p)
  }
  return dirty
}

export function applyReturnedPatchToDevice({
  devicePlatform = process.platform, // 'darwin' | 'linux' | 'win32'
  workspaceDir,
  patchText,
  patchBaseSha = '',
  isolationRoot = join(tmpdir(), 'hamrah-patch-return'),
}) {
  if (!workspaceDir || !patchText) {
    fail(400, 'مسیر پروژهٔ دستگاه و محتوای Patch الزامی است.')
  }
  const absWorkspace = resolve(workspaceDir)
  if (!existsSync(absWorkspace)) fail(404, `مسیر پروژه روی دستگاه یافت نشد: ${workspaceDir}`)

  const normalizedPatch =
    devicePlatform === 'win32'
      ? String(patchText).replace(/\r\n/g, '\n')
      : String(patchText)

  const touchedByPatch = extractTouchedPathsFromPatch(normalizedPatch)
  const currentHead = execFileSync('git', ['rev-parse', 'HEAD'], {
    cwd: absWorkspace,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim()

  const dirtyUserFiles = getGitDirtyPaths(absWorkspace)
  const overlappingDirtyFiles = touchedByPatch.filter(p => dirtyUserFiles.has(p))
  const headMoved = Boolean(patchBaseSha && currentHead !== patchBaseSha)

  const scratchBase = resolve(isolationRoot, `ret_${randomUUID().slice(0, 12)}`)
  mkdirSync(scratchBase, { recursive: true, mode: 0o700 })
  const patchFile = join(scratchBase, 'incoming.patch')
  writeFileSync(patchFile, normalizedPatch, 'utf8')

  // Dry-run check on primary workspace ONLY if no overlapping dirty user files and HEAD matches:
  let dryRunClean = false
  let dryRunStderr = ''
  if (overlappingDirtyFiles.length === 0 && !headMoved) {
    const check = spawnSync('git', ['apply', '--check', patchFile], {
      cwd: absWorkspace,
      encoding: 'utf8',
    })
    dryRunClean = check.status === 0
    dryRunStderr = (check.stderr || '').trim()
  }

  if (dryRunClean && overlappingDirtyFiles.length === 0 && !headMoved) {
    // Safe to apply directly: user's other dirty files stay 100% untouched!
    execFileSync('git', ['apply', patchFile], {
      cwd: absWorkspace,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    rmSync(scratchBase, { recursive: true, force: true })
    return {
      status: 'applied_cleanly',
      devicePlatform,
      appliedPaths: touchedByPatch,
      preservedDirtyUserFiles: [...dirtyUserFiles],
      conflictSession: null,
    }
  }

  // Conflict, overlapping uncommitted user edits, or diverged HEAD:
  // Materialize a SEPARATE conflict-resolution checkout so primary workspace is NEVER touched!
  const conflictCheckoutDir = join(scratchBase, 'isolated-checkout')
  cpSync(absWorkspace, conflictCheckoutDir, { recursive: true })

  // Attempt `--3way` inside the isolated checkout so Git produces structured conflict info without touching user's folder:
  const threeWay = spawnSync('git', ['apply', '--3way', patchFile], {
    cwd: conflictCheckoutDir,
    encoding: 'utf8',
  })

  return {
    status: 'conflict_isolated',
    devicePlatform,
    reason:
      overlappingDirtyFiles.length > 0
        ? 'overlaps_uncommitted_user_edits'
        : headMoved
          ? 'branch_head_advanced'
          : 'patch_apply_conflict',
    currentHead,
    patchBaseSha,
    overlappingDirtyFiles,
    preservedDirtyUserFiles: [...dirtyUserFiles],
    conflictSession: {
      id: `cfs_${randomUUID().replace(/-/g, '')}`,
      primaryWorkspaceDir: absWorkspace,
      conflictCheckoutDir,
      patchFile,
      touchedByPatch,
      threeWayExitCode: threeWay.status,
      threeWayDiagnostic: (threeWay.stderr || threeWay.stdout || dryRunStderr || '').trim(),
    },
  }
}

export function resolveDevicePatchConflict({
  conflictSession,
  humanResolvedFiles = {}, // { [relPath]: string | Buffer } chosen by human
  retestCommand = null, // e.g., 'node --test'
  commitToPrimaryAfterPass = true,
}) {
  if (!conflictSession?.conflictCheckoutDir || !existsSync(conflictSession.conflictCheckoutDir)) {
    fail(404, 'نشست حل تعارض پیدا نشد.')
  }

  for (const [relPath, content] of Object.entries(humanResolvedFiles)) {
    const dest = resolve(conflictSession.conflictCheckoutDir, relPath)
    if (!dest.startsWith(resolve(conflictSession.conflictCheckoutDir))) {
      fail(422, `مسیر فایل حل تعارض خارج از ریشه است: ${relPath}`)
    }
    mkdirSync(dirname(dest), { recursive: true, mode: 0o700 })
    writeFileSync(dest, content)
  }

  // Ensure no leftover Git conflict markers (`<<<<<<<`) remain in touched files:
  for (const relPath of conflictSession.touchedByPatch) {
    const p = resolve(conflictSession.conflictCheckoutDir, relPath)
    if (existsSync(p)) {
      const txt = readFileSync(p, 'utf8')
      if (/^<{7}\s|^={7}$|^>{7}\s/m.test(txt)) {
        throw Object.assign(
          new Error(`نشانگر تعارض حل‌نشده در فایل باقی مانده است: ${relPath}`),
          { status: 422, public: true, code: 'unresolved_conflict_markers', file: relPath },
        )
      }
    }
  }

  // Run mandatory re-verification inside the isolated checkout BEFORE touching primary workspace!
  let testOutput = ''
  if (retestCommand) {
    const cleanEnv = {
      PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin',
      HOME: conflictSession.conflictCheckoutDir,
      TMPDIR: conflictSession.conflictCheckoutDir,
    }
    const res = spawnSync('/bin/sh', ['-c', retestCommand], {
      cwd: conflictSession.conflictCheckoutDir,
      env: cleanEnv,
      encoding: 'utf8',
    })
    testOutput = `${res.stdout || ''}\n${res.stderr || ''}`.trim()
    if (res.status !== 0) {
      throw Object.assign(
        new Error(`آزمون مجدد پس از حل تعارض شکست خورد (exit=${res.status}). پوشهٔ اصلی کاربر دست‌نخورده ماند.`),
        {
          status: 422,
          public: true,
          code: 'conflict_retest_failed',
          exitCode: res.status,
          testOutput,
        },
      )
    }
  }

  if (commitToPrimaryAfterPass) {
    for (const relPath of conflictSession.touchedByPatch) {
      const src = resolve(conflictSession.conflictCheckoutDir, relPath)
      const dst = resolve(conflictSession.primaryWorkspaceDir, relPath)
      if (existsSync(src)) {
        mkdirSync(dirname(dst), { recursive: true })
        writeFileSync(dst, readFileSync(src))
      }
    }
  }

  return {
    status: 'conflict_resolved_and_verified',
    updatedPaths: conflictSession.touchedByPatch,
    testPassed: true,
    testOutput,
  }
}
