// Local Workspace & Git Inventory with Staged/Unstaged/Untracked/Plain-Folder Modes & Secret/Ignore/Size Filter (T061 · FR09, FR11 · A10, A22).
//
// Invariants (contracts/execution.md §2.1 & §2.2, tasks.md T061):
//   1. Supports both Git repositories (`head_only` vs `working_tree` with `HEAD`, `staged`, `unstaged`,
//      and selected `untracked`) and non-Git plain directories (`plain_folder`).
//   2. Excludes `.git/`, `.gitignore`-matched files, secret filenames/contents (`.env*`, `*.pem`, `*.key`,
//      private keys, API tokens), files exceeding `maxFileBytes`, and escaping symlinks/paths!
//   3. Returns an exact item & byte preview (`included`, `omitted`, `rejected`, `countsBySource`, `totalBytes`)
//      plus per-file pre-read fingerprint (`size`, `mtimeMs`, `sha256`) for concurrent mutation detection in T062.

import {
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  readlinkSync,
} from 'node:fs'
import { join, resolve, relative, sep, posix, dirname } from 'node:path'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { fail } from '../../store.mjs'

export const DEFAULT_MAX_SNAPSHOT_FILE_BYTES = 5 * 1024 * 1024 // 5 MB

const SECRET_PATH_PATTERNS = [
  /(?:^|\/)\.env(?:\..+)?$/i,
  /(?:^|\/)id_(?:rsa|ed25519|ecdsa|dsa)(?:\.pub)?$/i,
  /\.(?:pem|key|p12|pfx|keystore|jks)$/i,
  /(?:^|\/)(?:credentials|service[-_]?account|client[-_]?secret)[^/]*\.json$/i,
  /(?:^|\/)\.npmrc$/i,
  /(?:^|\/)\.pypirc$/i,
  /(?:^|\/)\.netrc$/i,
]

const SECRET_CONTENT_PATTERNS = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/,
  /\bgh[pousr]_[A-Za-z0-9]{24,}\b/,
  /\bsk-(?:ant|proj|live)-[A-Za-z0-9_-]{20,}\b/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bxox[baprs]-[A-Za-z0-9-]{20,}\b/,
]

const DEFAULT_PLAIN_IGNORE_DIRS = new Set([
  '.git',
  'node_modules',
  '.next',
  'dist',
  'build',
  '__pycache__',
  '.venv',
  'venv',
  '.pytest_cache',
])

function sha256Hex(buf) {
  return createHash('sha256').update(buf).digest('hex')
}

function toPosixRel(rootDir, targetPath) {
  const rel = relative(rootDir, targetPath)
  if (!rel || rel.startsWith('..') || rel.includes('\0')) {
    return null
  }
  return rel.split(sep).join(posix.sep)
}

function parseSimpleGitignoreRules(rootDir) {
  const igPath = join(rootDir, '.gitignore')
  if (!existsSync(igPath)) return []
  const lines = readFileSync(igPath, 'utf8')
    .split(/\r?\n/)
    .map(l => l.trim())
    .filter(l => l && !l.startsWith('#'))
  return lines.map(pattern => {
    const clean = pattern.replace(/^\//, '').replace(/\/$/, '')
    const escaped = clean
      .replace(/[.+^${}()|[\]\\]/g, '\\$&')
      .replace(/\*\*/g, '.*')
      .replace(/\*/g, '[^/]*')
    return new RegExp(`(?:^|/)${escaped}(?:/|$)`)
  })
}

export function isLikelySecretFile(relPath, buffer = null) {
  // Allow `.env.example` / `.env.sample` / `.env.template` unless content holds a real secret:
  const isTemplateEnv = /(?:^|\/)\.env\.(?:example|sample|template)$/i.test(relPath)
  if (!isTemplateEnv && SECRET_PATH_PATTERNS.some(re => re.test(relPath))) {
    return { secret: true, reason: 'secret_filename_pattern' }
  }
  if (buffer && buffer.length <= 512 * 1024) {
    // Only scan UTF-8-ish text slices:
    const sample = buffer.subarray(0, 65536)
    if (!sample.includes(0)) {
      const text = sample.toString('utf8')
      for (const re of SECRET_CONTENT_PATTERNS) {
        if (re.test(text)) {
          return { secret: true, reason: 'secret_content_detected' }
        }
      }
    }
  }
  return { secret: false, reason: null }
}

function runGit(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'buffer',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
}

function detectGitRepo(rootDir) {
  if (!existsSync(join(rootDir, '.git'))) return false
  try {
    const out = runGit(rootDir, ['rev-parse', '--is-inside-work-tree']).toString('utf8').trim()
    return out === 'true'
  } catch {
    return false
  }
}

export function buildLocalWorkspaceInventory({
  rootDir,
  mode = 'working_tree', // 'working_tree' | 'head_only' | 'plain_folder'
  selectedUntracked = null, // null = include non-ignored untracked; Array<string> = explicit subset only
  excludePaths = [],
  extraCandidatePaths = [], // explicit test/caller candidate paths (rejected if outside root!)
  maxFileBytes = DEFAULT_MAX_SNAPSHOT_FILE_BYTES,
}) {
  if (!rootDir) fail(400, 'مسیر پوشهٔ محلی الزامی است.')
  const absRoot = resolve(rootDir)
  if (!existsSync(absRoot)) fail(404, `پوشهٔ پروژه پیدا نشد: ${rootDir}`)

  const excludedByCaller = new Set(excludePaths.map(p => String(p).replace(/\\/g, '/')))
  const isGit = mode !== 'plain_folder' && detectGitRepo(absRoot)

  const rejected = []
  for (const extra of extraCandidatePaths) {
    const candidateAbs = resolve(absRoot, extra)
    const rel = toPosixRel(absRoot, candidateAbs)
    if (!rel) {
      rejected.push({ path: String(extra), reason: 'outside_project_root' })
    }
  }

  const included = []
  const omitted = []
  const files = new Map() // relPath -> Buffer
  const fingerprints = new Map() // relPath -> { size, mtimeMs, sha256 }
  const countsBySource = {
    head: 0,
    staged: 0,
    unstaged: 0,
    untracked: 0,
    plain: 0,
  }
  let baseSha = ''

  if (isGit && mode === 'head_only') {
    try {
      baseSha = runGit(absRoot, ['rev-parse', 'HEAD']).toString('utf8').trim()
    } catch {
      baseSha = ''
    }
    if (baseSha) {
      const treeRaw = runGit(absRoot, ['ls-tree', '-r', '-z', 'HEAD']).toString('utf8')
      const records = treeRaw.split('\0').filter(Boolean)
      for (const rec of records) {
        // format: "<mode> <type> <object>\t<file>"
        const tabIdx = rec.indexOf('\t')
        if (tabIdx === -1) continue
        const metaPart = rec.slice(0, tabIdx).trim().split(/\s+/)
        const relPath = rec.slice(tabIdx + 1).normalize('NFC')
        const gitMode = metaPart[0]
        const objType = metaPart[1]
        const objSha = metaPart[2]
        if (excludedByCaller.has(relPath)) {
          omitted.push({ path: relPath, size: 0, omittedReason: 'user_excluded' })
          continue
        }
        if (objType === 'commit') {
          omitted.push({ path: relPath, size: 0, kind: 'submodule', omittedReason: 'submodule_reference' })
          continue
        }
        const blobBuf = runGit(absRoot, ['cat-file', 'blob', objSha])
        const sec = isLikelySecretFile(relPath, blobBuf)
        if (sec.secret) {
          omitted.push({ path: relPath, size: blobBuf.length, omittedReason: sec.reason, secretRef: relPath })
          continue
        }
        if (blobBuf.length > maxFileBytes) {
          omitted.push({ path: relPath, size: blobBuf.length, kind: 'omitted_large', omittedReason: 'exceeds_max_file_bytes' })
          continue
        }
        const digest = sha256Hex(blobBuf)
        countsBySource.head++
        files.set(relPath, blobBuf)
        fingerprints.set(relPath, { size: blobBuf.length, mtimeMs: 0, sha256: digest, fromGitHead: true })
        included.push({
          path: relPath,
          source: 'head',
          mode: gitMode === '100755' ? '100755' : gitMode === '120000' ? '120000' : '100644',
          kind: gitMode === '120000' ? 'symlink' : blobBuf.includes(0) ? 'binary' : 'regular_text',
          size: blobBuf.length,
          sha256: digest,
        })
      }
    }
  } else if (isGit) {
    try {
      baseSha = runGit(absRoot, ['rev-parse', 'HEAD']).toString('utf8').trim()
    } catch {
      baseSha = ''
    }

    // Classify status via `git status --porcelain=v1 -z --ignored=matching`
    const statusMap = new Map() // relPath -> 'staged' | 'unstaged' | 'untracked' | 'ignored'
    const statusBuf = runGit(absRoot, ['status', '--porcelain=v1', '-z', '--ignored'])
    const tokens = statusBuf.toString('utf8').split('\0').filter(Boolean)
    for (let i = 0; i < tokens.length; i++) {
      const entry = tokens[i]
      const xy = entry.slice(0, 2)
      const relPath = entry.slice(3).normalize('NFC')
      if (xy[0] === 'R' || xy[0] === 'C') i++ // skip old path token in -z rename output
      if (xy === '!!') statusMap.set(relPath, 'ignored')
      else if (xy === '??') statusMap.set(relPath, 'untracked')
      else if (xy[1] !== ' ' && xy[1] !== '?') statusMap.set(relPath, 'unstaged')
      else if (xy[0] !== ' ') statusMap.set(relPath, 'staged')
    }

    // Tracked + untracked non-ignored files from git ls-files:
    const trackedPaths = runGit(absRoot, ['ls-files', '-z'])
      .toString('utf8')
      .split('\0')
      .filter(Boolean)
      .map(p => p.normalize('NFC'))
    const untrackedPaths = runGit(absRoot, ['ls-files', '--others', '--exclude-standard', '-z'])
      .toString('utf8')
      .split('\0')
      .filter(Boolean)
      .map(p => p.normalize('NFC'))

    // Record ignored items in omitted preview so user sees exact omissions:
    const ignoredPaths = runGit(absRoot, ['ls-files', '--others', '-i', '--exclude-standard', '-z'])
      .toString('utf8')
      .split('\0')
      .filter(Boolean)
      .map(p => p.normalize('NFC'))
    for (const ig of ignoredPaths) {
      omitted.push({ path: ig, size: 0, omittedReason: 'gitignored' })
    }

    const selectedUntrackedSet = Array.isArray(selectedUntracked)
      ? new Set(selectedUntracked.map(p => p.replace(/\\/g, '/').normalize('NFC')))
      : null

    const candidateList = []
    for (const p of trackedPaths) {
      const st = statusMap.get(p) || 'head'
      candidateList.push({ relPath: p, source: st })
    }
    for (const p of untrackedPaths) {
      if (selectedUntrackedSet && !selectedUntrackedSet.has(p)) {
        omitted.push({ path: p, size: 0, omittedReason: 'unselected_untracked' })
        continue
      }
      candidateList.push({ relPath: p, source: 'untracked' })
    }

    const seen = new Set()
    for (const { relPath, source } of candidateList) {
      if (seen.has(relPath)) continue
      seen.add(relPath)
      if (excludedByCaller.has(relPath)) {
        omitted.push({ path: relPath, size: 0, omittedReason: 'user_excluded' })
        continue
      }
      const fullPath = resolve(absRoot, relPath)
      if (!toPosixRel(absRoot, fullPath)) {
        rejected.push({ path: relPath, reason: 'outside_project_root' })
        continue
      }
      if (!existsSync(fullPath)) continue // deleted in working tree
      inspectAndCollectFsEntry({
        absRoot,
        fullPath,
        relPath,
        source,
        maxFileBytes,
        included,
        omitted,
        rejected,
        files,
        fingerprints,
        countsBySource,
      })
    }
  } else {
    // Plain non-Git folder traversal:
    const ignoreRegexes = parseSimpleGitignoreRules(absRoot)
    function walk(currentDir) {
      const entries = readdirSync(currentDir, { withFileTypes: true }).sort((a, b) =>
        a.name.localeCompare(b.name),
      )
      for (const d of entries) {
        if (DEFAULT_PLAIN_IGNORE_DIRS.has(d.name)) {
          const relIgnored = toPosixRel(absRoot, join(currentDir, d.name))
          if (relIgnored && d.name !== '.git') {
            omitted.push({ path: relIgnored, size: 0, omittedReason: 'ignored_directory' })
          }
          continue
        }
        const fullPath = join(currentDir, d.name)
        const relPath = toPosixRel(absRoot, fullPath)?.normalize('NFC')
        if (!relPath) {
          rejected.push({ path: d.name, reason: 'outside_project_root' })
          continue
        }
        if (ignoreRegexes.some(re => re.test(relPath))) {
          omitted.push({ path: relPath, size: 0, omittedReason: 'gitignored' })
          continue
        }
        if (excludedByCaller.has(relPath)) {
          omitted.push({ path: relPath, size: 0, omittedReason: 'user_excluded' })
          continue
        }
        const st = lstatSync(fullPath)
        if (st.isDirectory()) {
          walk(fullPath)
        } else {
          inspectAndCollectFsEntry({
            absRoot,
            fullPath,
            relPath,
            source: 'plain',
            maxFileBytes,
            included,
            omitted,
            rejected,
            files,
            fingerprints,
            countsBySource,
          })
        }
      }
    }
    walk(absRoot)
  }

  const totalBytes = included.reduce((acc, i) => acc + i.size, 0)
  return {
    rootDir: absRoot,
    isGitRepo: isGit,
    mode: isGit ? mode : 'plain_folder',
    baseSha,
    totalFiles: included.length,
    totalBytes,
    countsBySource,
    included,
    omitted,
    rejected,
    files,
    fingerprints,
  }
}

function inspectAndCollectFsEntry({
  absRoot,
  fullPath,
  relPath,
  source,
  maxFileBytes,
  included,
  omitted,
  rejected,
  files,
  fingerprints,
  countsBySource,
}) {
  const st = lstatSync(fullPath)
  if (st.isSymbolicLink()) {
    const linkTarget = readlinkSync(fullPath)
    const resolvedTarget = resolve(dirname(fullPath), linkTarget)
    if (resolvedTarget !== absRoot && !resolvedTarget.startsWith(absRoot + sep)) {
      rejected.push({ path: relPath, reason: 'escaping_symlink', target: linkTarget })
      return
    }
    const buf = Buffer.from(linkTarget, 'utf8')
    const digest = sha256Hex(buf)
    countsBySource[source] = (countsBySource[source] || 0) + 1
    files.set(relPath, buf)
    fingerprints.set(relPath, { size: buf.length, mtimeMs: st.mtimeMs, sha256: digest, isSymlink: true })
    included.push({
      path: relPath,
      source,
      mode: '120000',
      kind: 'symlink',
      linkTarget,
      size: buf.length,
      sha256: digest,
    })
    return
  }

  if (!st.isFile()) {
    rejected.push({ path: relPath, reason: 'unsupported_special_device_file' })
    return
  }

  if (st.size > maxFileBytes) {
    omitted.push({
      path: relPath,
      size: st.size,
      kind: 'omitted_large',
      omittedReason: 'exceeds_max_file_bytes',
    })
    return
  }

  const preSize = st.size
  const preMtimeMs = st.mtimeMs
  const buf = readFileSync(fullPath)
  const postStat = lstatSync(fullPath)
  if (postStat.size !== preSize || postStat.mtimeMs !== preMtimeMs) {
    throw Object.assign(
      new Error(`فایل (${relPath}) حین خواندن اولیه تغییر کرد؛ لطفاً دوباره موجودی بگیر.`),
      { status: 409, public: true, code: 'concurrent_read_mutation' },
    )
  }

  const sec = isLikelySecretFile(relPath, buf)
  if (sec.secret) {
    omitted.push({
      path: relPath,
      size: buf.length,
      omittedReason: sec.reason,
      secretRef: relPath,
    })
    return
  }

  const digest = sha256Hex(buf)
  const execBit = (st.mode & 0o111) !== 0
  countsBySource[source] = (countsBySource[source] || 0) + 1
  files.set(relPath, buf)
  fingerprints.set(relPath, { size: buf.length, mtimeMs: postStat.mtimeMs, sha256: digest })
  included.push({
    path: relPath,
    source,
    mode: execBit ? '100755' : '100644',
    kind: buf.includes(0) ? 'binary' : 'regular_text',
    size: buf.length,
    sha256: digest,
  })
}

export function verifyInventoryUnchangedOnDisk(inventory) {
  const changedPaths = []
  for (const [relPath, fp] of inventory.fingerprints.entries()) {
    if (fp.fromGitHead) continue
    const full = join(inventory.rootDir, relPath)
    if (!existsSync(full)) {
      changedPaths.push({ path: relPath, reason: 'deleted_during_transfer' })
      continue
    }
    const st = lstatSync(full)
    if (fp.isSymlink) {
      if (!st.isSymbolicLink()) {
        changedPaths.push({ path: relPath, reason: 'type_changed_during_transfer' })
        continue
      }
      const targetBuf = Buffer.from(readlinkSync(full), 'utf8')
      if (sha256Hex(targetBuf) !== fp.sha256) {
        changedPaths.push({ path: relPath, reason: 'symlink_changed_during_transfer' })
      }
      continue
    }
    const buf = readFileSync(full)
    if (st.size !== fp.size || sha256Hex(buf) !== fp.sha256) {
      changedPaths.push({ path: relPath, reason: 'content_mutated_during_transfer' })
    }
  }
  return {
    unchanged: changedPaths.length === 0,
    changedPaths,
  }
}
