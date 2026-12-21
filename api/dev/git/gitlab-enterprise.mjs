// GitLab & Self-Hosted Enterprise Git Connector: Ref Pin, Scoped Clone, Protected Branches & MR / Patch-Only Fallback (T074 · FR09, FR17 · A10, A15).
//
// Invariants (tasks.md T074 & contracts/accounts-git.md):
//   1. Supports private GitLab & enterprise Git hosts using ephemeral `GIT_ASKPASS` (NEVER embeds token
//      inside `origin` URL or logs!).
//   2. Enforces protected branch rules (`main`, `master`, `production`, `release/*`): direct pushes to
//      protected branches are rejected with `403 protected_branch_push_denied`! All candidate work uses
//      isolated `hamrah/<runId>` branches.
//   3. Enforces scoped token permissions (`read_repository` vs `write_repository` vs `api_merge_request`):
//        - If the enterprise Git host lacks Merge Request API (`supportsMergeRequests === false`, e.g., bare
//          cgit/gitolite/Gitea-restricted) OR the token only has `read_repository` scope, automatically
//          delivers a verified `git format-patch` / unified diff (`deliveryMode: 'patch_only'`) instead of
//          crashing or demanding unnecessary write permissions!

import {
  mkdirSync,
  writeFileSync,
  rmSync,
  chmodSync,
  existsSync,
} from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { fail } from '../../store.mjs'

const DEFAULT_PROTECTED_BRANCH_PATTERNS = [
  /^main$/i,
  /^master$/i,
  /^prod(?:uction)?$/i,
  /^release\/.+$/i,
]

export function isProtectedEnterpriseBranch(branchName, extraProtected = []) {
  const b = String(branchName || '').trim()
  if (DEFAULT_PROTECTED_BRANCH_PATTERNS.some(re => re.test(b))) return true
  return extraProtected.some(p => p.toLowerCase() === b.toLowerCase())
}

function withEphemeralGitAskPass(token, username = 'oauth2', fn) {
  if (!token) return fn({})
  const dir = resolve(tmpdir(), `hamrah-gl-askpass-${randomUUID()}`)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const scriptPath = join(dir, 'askpass.sh')
  const tokFile = join(dir, 'token.sec')
  writeFileSync(tokFile, String(token), { mode: 0o600 })
  writeFileSync(
    scriptPath,
    `#!/bin/sh
case "$1" in
  *Username*) printf '%s\\n' "${username}" ;;
  *) cat "${tokFile}" ;;
esac
`,
    { mode: 0o700 },
  )
  chmodSync(scriptPath, 0o700)
  try {
    return fn({
      GIT_ASKPASS: scriptPath,
      GIT_TERMINAL_PROMPT: '0',
    })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

export function createEnterpriseGitConnector({
  providerKind = 'gitlab_enterprise', // 'gitlab_enterprise' | 'bare_enterprise_git'
  hostBaseUrl = 'https://gitlab.corp.internal',
  supportsMergeRequests = true,
  extraProtectedBranches = [],
  gitLabApiClient = null, // { getPipelineStatus({ projectPath, sha, token }), createMergeRequest({ projectPath, sourceBranch, targetBranch, title, draft, token }) }
} = {}) {
  function resolveRefAndClonePrivate({
    remoteRepoUrlOrPath,
    ref = 'HEAD',
    targetDir,
    accessToken = '',
    tokenScopes = ['read_repository'],
  }) {
    if (!tokenScopes.includes('read_repository')) {
      throw Object.assign(new Error('توکن Git سازمانی فاقد مجوز خواندن مخزن (read_repository) است.'), {
        status: 403,
        public: true,
        code: 'git_token_missing_read_scope',
      })
    }

    const dest = resolve(targetDir)
    mkdirSync(dest, { recursive: true, mode: 0o700 })

    return withEphemeralGitAskPass(accessToken, 'oauth2', askEnv => {
      const env = {
        PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin',
        HOME: dest,
        ...askEnv,
      }
      execFileSync('git', ['clone', '--no-checkout', remoteRepoUrlOrPath, dest], {
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      let pinnedSha = ''
      for (const candidateRef of [`${ref}^{commit}`, `origin/${ref}^{commit}`, `refs/remotes/origin/${ref}^{commit}`]) {
        try {
          pinnedSha = execFileSync('git', ['rev-parse', '--verify', candidateRef], {
            cwd: dest,
            env,
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'pipe'],
          }).trim()
          if (pinnedSha) break
        } catch {
          // Try next ref candidate
        }
      }
      if (!pinnedSha) {
        throw new Error(`Unable to resolve Git ref '${ref}' in cloned repository`)
      }
      execFileSync('git', ['checkout', '--detach', pinnedSha], {
        cwd: dest,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
      })

      // Ensure remote URL in `.git/config` contains ZERO embedded secret token!
      const originUrl = execFileSync('git', ['remote', 'get-url', 'origin'], {
        cwd: dest,
        env,
        encoding: 'utf8',
      }).trim()
      if (accessToken && originUrl.includes(accessToken)) {
        fail(500, 'نشت توکن در URL مخزن شناسایی و مسدود شد.')
      }

      return {
        providerKind,
        hostBaseUrl,
        pinnedSha,
        checkedOutDir: dest,
        tokenEmbeddedInConfig: false,
      }
    })
  }

  async function readPipelineStatus({ projectPath, sha, accessToken, tokenScopes = ['read_repository'] }) {
    if (!tokenScopes.includes('read_repository') && !tokenScopes.includes('read_api')) {
      throw Object.assign(new Error('توکن فاقد دسترسی خواندن وضعیت CI در GitLab است.'), {
        status: 403,
        public: true,
        code: 'gitlab_token_missing_status_scope',
      })
    }
    if (!gitLabApiClient?.getPipelineStatus) {
      return { supported: false, state: 'unavailable', sha }
    }
    const status = await gitLabApiClient.getPipelineStatus({ projectPath, sha, token: accessToken })
    return {
      supported: true,
      projectPath,
      sha,
      state: status.state, // 'success' | 'failed' | 'running' | 'pending'
      pipelineId: status.pipelineId || null,
      webUrl: status.webUrl || null,
    }
  }

  async function deliverEnterpriseChange({
    worktreeDir,
    projectPath,
    baseSha,
    targetBranch = 'main',
    candidateBranch, // e.g., `hamrah/run_123`
    directPushRequestedBranch = null,
    title,
    accessToken = '',
    tokenScopes = ['read_repository'], // e.g., ['read_repository', 'write_repository', 'api_merge_request']
  }) {
    if (!worktreeDir || !existsSync(worktreeDir)) {
      fail(404, 'محیط کاری Git سازمانی پیدا نشد.')
    }

    // 1. Protected branch guard (`T074`: "شاخهٔ محافظت‌شده"):
    const branchToPush = directPushRequestedBranch || candidateBranch
    if (isProtectedEnterpriseBranch(branchToPush, extraProtectedBranches)) {
      throw Object.assign(
        new Error(`ارسال مستقیم (Push) به شاخهٔ محافظت‌شدهٔ (${branchToPush}) مسدود است؛ از شاخهٔ جداگانهٔ hamrah/* یا Patch استفاده کن.`),
        {
          status: 403,
          public: true,
          code: 'protected_branch_push_denied',
          branch: branchToPush,
        },
      )
    }

    // Always generate a deterministic unified patch from `baseSha..HEAD` so patch fallback is ready:
    const patchText = execFileSync('git', ['diff', `${baseSha}..HEAD`], {
      cwd: worktreeDir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    })

    const canWriteRepo = tokenScopes.includes('write_repository')
    const canCreateMr =
      supportsMergeRequests &&
      providerKind !== 'bare_enterprise_git' &&
      tokenScopes.includes('api_merge_request') &&
      Boolean(gitLabApiClient?.createMergeRequest)

    // 2. Destination without MR support OR restricted read-only/no-MR token -> clean Patch-Only delivery!
    if (!canWriteRepo || !canCreateMr) {
      const fallbackReason = !supportsMergeRequests || providerKind === 'bare_enterprise_git'
        ? 'host_does_not_support_merge_requests'
        : !canWriteRepo
          ? 'token_ lacks_write_repository_scope'
          : 'token_lacks_merge_request_scope'

      return {
        deliveryMode: 'patch_only',
        fallbackReason: fallbackReason.replace(/\s+/g, ''),
        patchText,
        baseSha,
        headSha: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: worktreeDir, encoding: 'utf8' }).trim(),
        mergeRequest: null,
      }
    }

    // 3. Push candidate branch via ephemeral GIT_ASKPASS and open Draft Merge Request:
    const headSha = withEphemeralGitAskPass(accessToken, 'oauth2', askEnv => {
      const env = {
        PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin',
        HOME: worktreeDir,
        ...askEnv,
      }
      execFileSync('git', ['push', 'origin', `HEAD:refs/heads/${branchToPush}`], {
        cwd: worktreeDir,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      return execFileSync('git', ['rev-parse', 'HEAD'], {
        cwd: worktreeDir,
        env,
        encoding: 'utf8',
      }).trim()
    })

    const mr = await gitLabApiClient.createMergeRequest({
      projectPath,
      sourceBranch: branchToPush,
      targetBranch,
      title: title.startsWith('Draft:') ? title : `Draft: ${title}`,
      draft: true,
      headSha,
      token: accessToken,
    })

    return {
      deliveryMode: 'draft_merge_request',
      fallbackReason: null,
      sourceBranch: branchToPush,
      targetBranch,
      baseSha,
      headSha,
      patchText,
      mergeRequest: {
        iid: mr.iid,
        webUrl: mr.webUrl,
        draft: true,
      },
    }
  }

  return {
    resolveRefAndClonePrivate,
    readPipelineStatus,
    deliverEnterpriseChange,
  }
}
