// Isolated Per-Attempt Git Worktree & Dedicated Branch Manager (T040 · FR09, FR13 · A10, A15).
//
// Invariants (contracts/accounts-git.md §Git #3 & research.md):
//   1. Every attempt gets its own isolated working tree with intact `.git` metadata, detached/branched
//      at the exact pinned `baseSha` onto `hamrah/<runShortId>/<slug>`.
//   2. `core.hooksPath` is pinned to an empty read-only directory so untrusted repository Git hooks
//      NEVER execute during checkout, commit, or diff!
//   3. Two concurrent attempts editing the exact same file operate in completely separate trees;
//      neither mutates the other's working state or the upstream `main` branch!

import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fail } from '../../store.mjs'

const execFileAsync = promisify(execFile)
const PROTECTED_BRANCH_RE = /^(?:main|master|production|prod|release|develop|staging)$/i

export function buildDedicatedBranchName(runId, slug = 'task') {
  const shortId = String(runId || 'run')
    .replace(/^run_/, '')
    .replace(/[^a-zA-Z0-9]/g, '')
    .slice(0, 10)
    .toLowerCase() || 'task'
  const cleanSlug = String(slug || 'fix')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40) || 'fix'

  const branch = `hamrah/${shortId}/${cleanSlug}`
  validateDedicatedBranchName(branch)
  return branch
}

export function validateDedicatedBranchName(branch) {
  if (
    typeof branch !== 'string' ||
    !branch.startsWith('hamrah/') ||
    branch.length > 100 ||
    branch.includes('..') ||
    branch.includes(' ') ||
    branch.includes('~') ||
    branch.includes('^') ||
    branch.includes(':') ||
    branch.includes('\\') ||
    branch.endsWith('.lock') ||
    branch.endsWith('/') ||
    PROTECTED_BRANCH_RE.test(branch)
  ) {
    fail(422, `نام شاخهٔ اختصاصی معتبر نیست: ${branch}`)
  }
  return branch
}

export function createGitWorktreeManager({
  worktreesRootDir = join(tmpdir(), 'hamrah-dev-worktrees'),
} = {}) {
  const rootBase = resolve(worktreesRootDir)
  mkdirSync(rootBase, { recursive: true, mode: 0o700 })
  const inertHooksDir = join(rootBase, '_empty_hooks')
  mkdirSync(inertHooksDir, { recursive: true, mode: 0o700 })

  async function runGit(args, { cwd, gitEnv = {}, timeoutMs = 90_000 } = {}) {
    const env = {
      PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin',
      HOME: rootBase,
      GIT_TERMINAL_PROMPT: '0',
      GIT_CONFIG_NOSYSTEM: '1',
      LC_ALL: 'C',
      ...gitEnv,
    }
    const { stdout, stderr } = await execFileAsync('git', args, {
      cwd,
      env,
      timeout: timeoutMs,
      maxBuffer: 32 * 1024 * 1024,
    })
    return { stdout: stdout.trim(), stderr: stderr.trim() }
  }

  async function createAttemptWorktree({
    remoteUrl,
    baseSha,
    runId,
    attempt = 1,
    slug = 'fix',
    authorName = 'Hamrah Developer Agent',
    authorEmail = 'agent@hamrah.local',
    gitEnv = {},
  }) {
    if (!remoteUrl || !/^[0-9a-f]{40}$/i.test(baseSha)) {
      fail(400, 'نشانی مخزن و SHA ثابت ۴۰ رقمی برای ساخت Worktree الزامی است.')
    }
    const branchName = buildDedicatedBranchName(runId, `${slug}-a${attempt}`)
    const containerDir = mkdtempSync(join(rootBase, `wt-${String(runId).slice(-8)}-a${attempt}-`))
    const bareMirrorDir = join(containerDir, 'mirror.git')
    const treeDir = join(containerDir, 'tree')
    mkdirSync(treeDir, { recursive: true, mode: 0o700 })

    // 1. Initialize isolated bare object store with inert hooks (`core.hooksPath`)
    await runGit(['init', '--bare', '--quiet', bareMirrorDir])
    await runGit(['config', 'core.hooksPath', inertHooksDir], { cwd: bareMirrorDir })
    await runGit(['remote', 'add', 'origin', remoteUrl], { cwd: bareMirrorDir })
    await runGit(['fetch', '--quiet', '--depth=1', 'origin', baseSha], {
      cwd: bareMirrorDir,
      gitEnv,
    })

    // 2. Attach dedicated worktree on new branch `hamrah/<shortId>/<slug>-a<attempt>` at `baseSha`
    //    Notice: credentials from `gitEnv` are NOT persisted into `treeDir` config!
    await runGit(['worktree', 'add', '--quiet', '-b', branchName, treeDir, 'FETCH_HEAD'], {
      cwd: bareMirrorDir,
    })
    await runGit(['config', 'core.hooksPath', inertHooksDir], { cwd: treeDir })
    await runGit(['config', 'user.name', authorName], { cwd: treeDir })
    await runGit(['config', 'user.email', authorEmail], { cwd: treeDir })

    const headSha = (await runGit(['rev-parse', 'HEAD'], { cwd: treeDir })).stdout.toLowerCase()
    if (headSha !== baseSha.toLowerCase()) {
      rmSync(containerDir, { recursive: true, force: true })
      fail(409, 'SHA محیط کاری با نسخهٔ پایهٔ مورد انتظار تطابق ندارد.')
    }

    let disposed = false

    async function commitAllChanges(message = 'chore: verified changes') {
      await runGit(['add', '-A'], { cwd: treeDir })
      const status = (await runGit(['status', '--porcelain'], { cwd: treeDir })).stdout
      if (!status) return { committed: false, headSha: (await runGit(['rev-parse', 'HEAD'], { cwd: treeDir })).stdout }
      await runGit(['commit', '--quiet', '--no-verify', '-m', message], { cwd: treeDir })
      const newHead = (await runGit(['rev-parse', 'HEAD'], { cwd: treeDir })).stdout
      return { committed: true, headSha: newHead, branchName }
    }

    async function getStatusAndDiff() {
      const branch = (await runGit(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: treeDir })).stdout
      const head = (await runGit(['rev-parse', 'HEAD'], { cwd: treeDir })).stdout
      const diff = (await runGit(['diff', '-M', baseSha], { cwd: treeDir })).stdout
      const nameStatus = (await runGit(['diff', '-M', '--name-status', baseSha], { cwd: treeDir })).stdout
      return { branch, head, baseSha, diff, nameStatus }
    }

    function dispose() {
      if (disposed) return
      disposed = true
      rmSync(containerDir, { recursive: true, force: true })
    }

    return {
      containerDir,
      bareMirrorDir,
      workDir: treeDir,
      branchName,
      baseSha: baseSha.toLowerCase(),
      commitAllChanges,
      getStatusAndDiff,
      runGit: (args, opts = {}) => runGit(args, { cwd: treeDir, ...opts }),
      dispose,
    }
  }

  return {
    rootBase,
    createAttemptWorktree,
    buildDedicatedBranchName,
    validateDedicatedBranchName,
  }
}
