// Pinned-SHA Clean Git Checkout & File Classifier (T020 · FR09 · A10).
//
// Guarantees:
//   1. Resolves requested Git `ref` (branch, tag, HEAD, or commit SHA) to an exact 40-hex
//      immutable `baseSha` BEFORE checkout. Subsequent commits/pushes to the source branch
//      never mutate the input of an in-flight or queued Run!
//   2. Produces a clean checkout into an isolated directory, inspects every file entry
//      (regular text, executable mode, binary, symlink, submodule, Git LFS pointer),
//      rejects escaping symlinks or unsafe paths, and returns a structured manifest + omissions list.

import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import {
  mkdtempSync,
  rmSync,
  readdirSync,
  lstatSync,
  readFileSync,
  readlinkSync,
  existsSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, resolve, sep, posix } from 'node:path'
import { createHash } from 'node:crypto'
import { fail } from '../../store.mjs'

const execFileAsync = promisify(execFile)
const HEX40_RE = /^[0-9a-f]{40}$/i
const LFS_HEADER_RE = /^version https:\/\/git-lfs\.github\.com\/spec\/v1\r?\noid sha256:([0-9a-f]{64})\r?\nsize (\d+)/

const DEFAULT_MAX_FILE_BYTES = 2 * 1024 * 1024 // 2 MiB per single file in G1 default snapshot
const DEFAULT_MAX_TOTAL_BYTES = 32 * 1024 * 1024 // 32 MiB per checkout snapshot

function normalizeRelPath(rel) {
  return rel.split(sep).join(posix.sep)
}

function isBinaryBuffer(buf) {
  const sample = buf.subarray(0, Math.min(buf.length, 8192))
  for (let i = 0; i < sample.length; i++) {
    if (sample[i] === 0) return true
  }
  return false
}

async function runGit(args, { cwd, env = {}, timeoutMs = 60_000 } = {}) {
  const cleanEnv = {
    PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin',
    HOME: tmpdir(),
    GIT_TERMINAL_PROMPT: '0',
    LC_ALL: 'C',
    ...env,
  }
  const { stdout, stderr } = await execFileAsync('git', args, {
    cwd,
    env: cleanEnv,
    timeout: timeoutMs,
    maxBuffer: 16 * 1024 * 1024,
  })
  return { stdout: stdout.trim(), stderr: stderr.trim() }
}

export async function resolveGitRefToSha(remoteUrl, ref = 'HEAD', { gitEnv = {} } = {}) {
  if (!remoteUrl || typeof remoteUrl !== 'string') {
    fail(400, 'نشانی مخزن Git معتبر نیست.')
  }
  if (HEX40_RE.test(ref)) return ref.toLowerCase()

  const { stdout } = await runGit(['ls-remote', '--', remoteUrl, ref, `refs/heads/${ref}`, `refs/tags/${ref}`, `refs/tags/${ref}^{}`], {
    env: gitEnv,
  })
  if (!stdout) {
    fail(422, `شاخه یا مرجع Git (${ref}) در مخزن پیدا نشد.`)
  }
  const lines = stdout
    .split(/\r?\n/)
    .map(l => l.trim().split(/\s+/))
    .filter(parts => parts.length >= 2 && HEX40_RE.test(parts[0]))
  if (!lines.length) {
    fail(422, `نتوانستم مرجع (${ref}) را به SHA ثابت تبدیل کنم.`)
  }
  // Prefer peeled annotated tag (`^{}`), then exact ref/heads, then first match:
  const peeled = lines.find(([, name]) => name.endsWith('^{}'))
  if (peeled) return peeled[0].toLowerCase()
  const head = lines.find(([, name]) => name === `refs/heads/${ref}` || name === ref)
  return (head ? head[0] : lines[0][0]).toLowerCase()
}

export async function checkoutPinnedGitRepository({
  remoteUrl,
  ref = 'HEAD',
  pinnedSha = null,
  maxFileBytes = DEFAULT_MAX_FILE_BYTES,
  maxTotalBytes = DEFAULT_MAX_TOTAL_BYTES,
  includeBinary = false,
  gitEnv = {},
}) {
  const baseSha = (pinnedSha && HEX40_RE.test(pinnedSha)
    ? pinnedSha.toLowerCase()
    : await resolveGitRefToSha(remoteUrl, ref, { gitEnv }))

  const workRoot = mkdtempSync(join(tmpdir(), 'hamrah-git-pin-'))
  const checkoutDir = join(workRoot, 'repo')

  try {
    await runGit(['init', '--quiet', checkoutDir])
    await runGit(['remote', 'add', 'origin', remoteUrl], { cwd: checkoutDir })
    await runGit(['fetch', '--quiet', '--depth=1', 'origin', baseSha], {
      cwd: checkoutDir,
      env: gitEnv,
      timeoutMs: 120_000,
    })
    await runGit(['checkout', '--quiet', '--detach', 'FETCH_HEAD'], { cwd: checkoutDir })

    const verifiedHead = (
      await runGit(['rev-parse', 'HEAD'], { cwd: checkoutDir })
    ).stdout.toLowerCase()
    if (verifiedHead !== baseSha) {
      fail(409, `عدم تطابق SHA پس از checkout (انتظار ${baseSha}، مشاهده ${verifiedHead}).`)
    }

    // Detect git submodules if `.gitmodules` or mode 160000 entries exist:
    const lsTree = (await runGit(['ls-tree', '-r', baseSha], { cwd: checkoutDir })).stdout
    const submodulePaths = new Map()
    for (const line of lsTree.split(/\r?\n/)) {
      if (!line) continue
      const m = line.match(/^(\d+)\s+(\w+)\s+([0-9a-f]{40})\t(.+)$/)
      if (m && m[1] === '160000') {
        submodulePaths.set(m[4], m[3])
      }
    }

    const entries = []
    const files = new Map() // relPath -> Buffer
    const omissions = []
    let totalBytes = 0

    function walk(currentDir) {
      const names = readdirSync(currentDir).sort()
      for (const name of names) {
        if (name === '.git') continue
        const abs = join(currentDir, name)
        const rel = normalizeRelPath(relative(checkoutDir, abs))
        const st = lstatSync(abs)

        if (submodulePaths.has(rel)) {
          omissions.push({
            path: rel,
            kind: 'submodule',
            reason: 'submodule_not_fetched_in_g1',
            commit: submodulePaths.get(rel),
          })
          entries.push({
            path: rel,
            kind: 'submodule',
            mode: '160000',
            size: 0,
            sha256: submodulePaths.get(rel),
            omittedReason: 'submodule_not_fetched_in_g1',
          })
          continue
        }

        if (st.isSymbolicLink()) {
          const target = readlinkSync(abs)
          const resolvedTarget = resolve(currentDir, target)
          const insideRoot =
            resolvedTarget === checkoutDir ||
            resolvedTarget.startsWith(checkoutDir + sep)
          if (!insideRoot) {
            fail(422, `پیوند نمادین خارج از ریشهٔ مخزن مجاز نیست: ${rel}`)
          }
          const buf = Buffer.from(target, 'utf8')
          const digest = createHash('sha256').update(buf).digest('hex')
          entries.push({
            path: rel,
            kind: 'symlink',
            mode: '120000',
            size: buf.length,
            sha256: digest,
            linkTarget: target,
            omittedReason: null,
          })
          files.set(rel, buf)
          continue
        }

        if (st.isDirectory()) {
          walk(abs)
          continue
        }

        if (!st.isFile()) {
          omissions.push({ path: rel, kind: 'special_file', reason: 'unsupported_special_inode' })
          continue
        }

        const mode = (st.mode & 0o111) !== 0 ? '100755' : '100644'
        if (st.size > maxFileBytes) {
          omissions.push({ path: rel, kind: 'oversize_file', reason: 'exceeds_max_file_bytes', size: st.size })
          entries.push({
            path: rel,
            kind: 'omitted_large',
            mode,
            size: st.size,
            sha256: '',
            omittedReason: 'exceeds_max_file_bytes',
          })
          continue
        }
        if (totalBytes + st.size > maxTotalBytes) {
          omissions.push({ path: rel, kind: 'quota_omitted', reason: 'exceeds_max_total_bytes', size: st.size })
          entries.push({
            path: rel,
            kind: 'omitted_large',
            mode,
            size: st.size,
            sha256: '',
            omittedReason: 'exceeds_max_total_bytes',
          })
          continue
        }

        const buf = readFileSync(abs)
        const digest = createHash('sha256').update(buf).digest('hex')
        const headText = buf.subarray(0, Math.min(buf.length, 256)).toString('utf8')
        const lfsMatch = LFS_HEADER_RE.exec(headText)
        if (lfsMatch) {
          omissions.push({
            path: rel,
            kind: 'lfs_pointer',
            reason: 'lfs_object_unhydrated',
            lfsOid: lfsMatch[1],
            lfsSize: Number(lfsMatch[2]),
          })
          entries.push({
            path: rel,
            kind: 'lfs_pointer',
            mode,
            size: buf.length,
            sha256: digest,
            lfsOid: lfsMatch[1],
            lfsSize: Number(lfsMatch[2]),
            omittedReason: 'lfs_object_unhydrated',
          })
          files.set(rel, buf)
          totalBytes += buf.length
          continue
        }

        const binary = isBinaryBuffer(buf)
        if (binary && !includeBinary) {
          omissions.push({ path: rel, kind: 'binary', reason: 'binary_excluded_by_policy', size: buf.length })
          entries.push({
            path: rel,
            kind: 'binary',
            mode,
            size: buf.length,
            sha256: digest,
            omittedReason: 'binary_excluded_by_policy',
          })
          continue
        }

        totalBytes += buf.length
        entries.push({
          path: rel,
          kind: binary ? 'binary' : mode === '100755' ? 'executable' : 'regular_text',
          mode,
          size: buf.length,
          sha256: digest,
          omittedReason: null,
        })
        files.set(rel, buf)
      }
    }

    if (existsSync(checkoutDir)) walk(checkoutDir)

    return {
      remoteUrl,
      requestedRef: ref,
      baseSha,
      totalBytes,
      fileCount: files.size,
      omittedCount: omissions.length,
      entries,
      omissions,
      files,
    }
  } finally {
    rmSync(workRoot, { recursive: true, force: true })
  }
}
