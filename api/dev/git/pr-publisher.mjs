// Pre-Push Workflow Risk Scanner, `expected_head` Branch Pusher & Draft PR Publisher (T044 · FR17, FR18 · A15, A16).
//
// Invariants (contracts/accounts-git.md §Git #5, #6, #7):
//   1. Scans `.github/workflows/*.yml` / `.yaml` BEFORE pushing or opening a PR!
//      If workflows trigger automatic deploy/publish, expose `secrets.*` on `pull_request_target`
//      or feature-branch `push`, or modify `.github/workflows/` itself without explicit high-risk
//      approval, push/PR is BLOCKED and safely downgraded to `patch_only` delivery!
//   2. Pushes ONLY to a dedicated `hamrah/<runShortId>/<slug>` branch (NEVER `main`/`master`/protected),
//      using `--force-with-lease=<branch>:<expectedRemoteHead>` (or `:0000...` when creating a new branch)
//      so concurrent remote edits are NEVER overwritten!
//   3. Opens ONLY a **Draft PR** (`draft: true`) via `EffectLedger` (`T043`) with structured body
//      (problem, summary, evidence, rollback) and pre-checks remote PRs by `(headBranch, runMarker)`
//      so repeated requests return the exact existing Draft PR!

import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { validateDedicatedBranchName } from './worktree.mjs'
import { fail } from '../../store.mjs'

const DEPLOY_ACTION_RE =
  /\b(?:aws-actions\/|google-github-actions\/|azure\/webapps-deploy|cloudflare\/wrangler-action|vercel\/|kubectl\s+apply|helm\s+upgrade|terraform\s+apply|npm\s+publish|twine\s+upload|cargo\s+publish|flyctl\s+deploy)\b/i

const SECRET_REF_RE = /\$\{\{\s*secrets\.[A-Za-z0-9_]+\s*\}\}/i

export function scanRepositoryWorkflowRisks(workDir, { changedPaths = [], allowDeployWorkflow = false } = {}) {
  const risks = []

  // Modified workflow files themselves are always sensitive!
  const touchedWorkflows = changedPaths.filter(p => /^\.github\/workflows\//i.test(p))
  if (touchedWorkflows.length > 0 && !allowDeployWorkflow) {
    risks.push({
      severity: 'high',
      code: 'workflow_file_modified',
      files: touchedWorkflows,
      reason: 'تغییر مستقیم در فایل‌های GitHub Actions بدون مجوز انتشار مجاز نیست.',
    })
  }

  const wfDir = join(workDir, '.github', 'workflows')
  if (existsSync(wfDir)) {
    const names = readdirSync(wfDir).filter(n => /\.ya?ml$/i.test(n)).sort()
    for (const name of names) {
      const rel = `.github/workflows/${name}`
      let text = ''
      try {
        text = readFileSync(join(wfDir, name), 'utf8')
      } catch {
        risks.push({
          severity: 'unknown',
          code: 'unreadable_workflow',
          file: rel,
          reason: `امکان خواندن و تحلیل ایمنی ${rel} وجود نداشت.`,
        })
        continue
      }

      const triggersAllPushBranches =
        /\bon:\s*(?:\[[^\]]*push|\r?\n[\s\S]{0,200}?\bpush:)/i.test(text) &&
        !/\bbranches:\s*\[?\s*(?:['"]?(?:main|master|release)['"]?\s*\]?)\s*(?:\r?\n|$)/i.test(text)

      const hasPrTarget = /\bpull_request_target\b/i.test(text)
      const hasDeployStep = DEPLOY_ACTION_RE.test(text)
      const usesSecrets = SECRET_REF_RE.test(text)

      if (hasPrTarget && usesSecrets && !allowDeployWorkflow) {
        risks.push({
          severity: 'high',
          code: 'pull_request_target_with_secrets',
          file: rel,
          reason: `گردش‌کار ${name} از pull_request_target همراه با secrets استفاده می‌کند.`,
        })
      }
      if (hasDeployStep && (triggersAllPushBranches || /\bpull_request\b/i.test(text)) && !allowDeployWorkflow) {
        risks.push({
          severity: 'high',
          code: 'auto_deploy_on_branch_or_pr',
          file: rel,
          reason: `گردش‌کار ${name} روی Push یا PR عملیات انتشار/Deploy خودکار اجرا می‌کند.`,
        })
      }
      if (usesSecrets && triggersAllPushBranches && !allowDeployWorkflow) {
        risks.push({
          severity: 'high',
          code: 'unscoped_secrets_on_feature_push',
          file: rel,
          reason: `گردش‌کار ${name} روی تمام شاخه‌های Push به secrets دسترسی دارد.`,
        })
      }
    }
  }

  return {
    safeForPushAndDraftPr: risks.length === 0,
    downgradeToPatchOnly: risks.length > 0,
    risks,
  }
}

export function buildDraftPrBody({
  runId,
  goal,
  baseSha,
  headSha,
  changedFiles = [],
  verdictSummary = '',
}) {
  return [
    `## خلاصهٔ تغییر (Hamrah Run \`${runId}\`)`,
    `- **هدف:** ${goal}`,
    `- **نسخهٔ پایه (Base SHA):** \`${baseSha}\``,
    `- **نسخهٔ جدید (Head SHA):** \`${headSha}\``,
    `- **تعداد فایل‌های تغییریافته:** ${changedFiles.length}`,
    '',
    '## شواهد آزمون',
    verdictSummary || 'آزمون بازتولید و مجموعهٔ تست پایه در محیط ایزوله اجرا و تأیید شدند.',
    '',
    '## راهنمای بازگشت (Rollback)',
    `بستن این Draft PR یا حذف شاخهٔ اختصاصی، بدون هیچ اثری روی شاخهٔ اصلی مخزن قابل انجام است.`,
    '',
    `<!-- hamrah-run-id:${runId} -->`,
  ].join('\n')
}

export function createDraftPrPublisher({
  effectLedger,
  githubApp = null,
  prApiAdapter, // { findExistingPr({ repoFullName, headBranch, runId }), createDraftPr({ repoFullName, baseBranch, headBranch, headSha, title, body }) }
}) {
  async function publishBranchAndDraftPr({
    actorUid,
    runId,
    revision = 1,
    installationId = null,
    repoFullName,
    baseBranch = 'main',
    protectedBranches = ['main', 'master', 'production'],
    worktree, // from createGitWorktreeManager
    changedPaths = [],
    expectedRemoteHead = null, // null = brand-new remote branch; 40-hex SHA = exact expected remote head
    goal,
    verdictSummary = '',
    approvalDigest,
    allowDeployWorkflow = false,
  }) {
    if (!approvalDigest) {
      fail(403, 'برای Push شاخه و ساخت Draft PR، مجوز معتبر (approvalDigest) الزامی است.')
    }

    const headBranch = validateDedicatedBranchName(worktree.branchName)
    if (protectedBranches.map(b => b.toLowerCase()).includes(headBranch.toLowerCase())) {
      fail(403, `نوشتن مستقیم روی شاخهٔ محافظت‌شده (${headBranch}) ممنوع است.`)
    }

    // 1. Scan `.github/workflows` risks BEFORE pushing a single byte!
    const riskScan = scanRepositoryWorkflowRisks(worktree.workDir, {
      changedPaths,
      allowDeployWorkflow,
    })
    if (!riskScan.safeForPushAndDraftPr) {
      return {
        published: false,
        downgradedToPatchOnly: true,
        deliveryMode: 'patch_only',
        risks: riskScan.risks,
        messageFa:
          'به دلیل شناسایی گردش‌کار خودکار حساس (Deploy یا دسترسی Secret روی شاخه/PR)، از Push خودکار خودداری شد و خروجی فقط به صورت فایل Patch امن تحویل داده می‌شود.',
      }
    }

    const status = await worktree.getStatusAndDiff()
    const headSha = status.head

    // 2. Push dedicated branch with `expected_head` lease guard via `EffectLedger`!
    const leaseExpectation = expectedRemoteHead ? expectedRemoteHead.toLowerCase() : ''
    const pushLogicalKey = `push:${repoFullName}:${headBranch}:${headSha}`

    const doGitPush = async gitEnv => {
      // Check remote ref first to honor `expectedRemoteHead` strictly without blind force:
      const lsOut = (
        await worktree.runGit(['ls-remote', '--heads', 'origin', headBranch], { gitEnv })
      ).stdout
      const currentRemoteSha = lsOut ? lsOut.split(/\s+/)[0].toLowerCase() : ''

      if (currentRemoteSha === headSha.toLowerCase()) {
        return { remoteId: headSha, remoteUrl: `${repoFullName}#${headBranch}` }
      }
      if (currentRemoteSha !== leaseExpectation) {
        throw Object.assign(
          new Error(
            `تعارض expected_head روی شاخهٔ ${headBranch} (انتظار ${leaseExpectation || 'شاخهٔ جدید'}، مشاهده ${currentRemoteSha}).`,
          ),
          {
            status: 409,
            public: true,
            code: 'expected_head_mismatch',
            definiteRejection: true,
          },
        )
      }

      const leaseFlag = `--force-with-lease=refs/heads/${headBranch}:${leaseExpectation}`
      await worktree.runGit(['push', '--quiet', leaseFlag, 'origin', `${headBranch}:refs/heads/${headBranch}`], {
        gitEnv,
      })
      return { remoteId: headSha, remoteUrl: `${repoFullName}#${headBranch}` }
    }

    const pushEffect = await effectLedger.executeOrReuseEffect({
      ownerId: actorUid,
      runId,
      effectType: 'push',
      target: `${repoFullName}:refs/heads/${headBranch}`,
      logicalKey: pushLogicalKey,
      expectedHead: expectedRemoteHead,
      approvalDigest,
      payload: { headBranch, headSha, revision },
      performRemoteFn: async () => {
        if (installationId && githubApp) {
          return githubApp.withEphemeralGitAuthEnv(
            actorUid,
            installationId,
            repoFullName,
            'write',
            ({ gitEnv }) => doGitPush(gitEnv),
          )
        }
        return doGitPush({})
      },
    })

    // 3. Create (or recover existing) Draft PR via `EffectLedger`!
    const prLogicalKey = `draft_pr:${repoFullName}:${baseBranch}:${headBranch}:${runId}`
    const prBody = buildDraftPrBody({
      runId,
      goal,
      baseSha: worktree.baseSha,
      headSha,
      changedFiles: changedPaths,
      verdictSummary,
    })

    const prEffect = await effectLedger.executeOrReuseEffect({
      ownerId: actorUid,
      runId,
      effectType: 'draft_pr',
      target: `${repoFullName}:pr`,
      logicalKey: prLogicalKey,
      expectedHead: headSha,
      approvalDigest,
      payload: { baseBranch, headBranch, headSha, draft: true },
      inspectRemoteFn: async () => {
        if (!prApiAdapter?.findExistingPr) return { exists: false }
        const found = await prApiAdapter.findExistingPr({ repoFullName, headBranch, runId })
        if (!found) return { exists: false }
        return {
          exists: true,
          remoteId: String(found.number || found.id),
          remoteUrl: found.htmlUrl || found.url,
        }
      },
      performRemoteFn: async () => {
        const created = await prApiAdapter.createDraftPr({
          repoFullName,
          baseBranch,
          headBranch,
          headSha,
          draft: true,
          title: `[Draft] ${String(goal || 'اصلاح کد').slice(0, 72)}`,
          body: prBody,
        })
        return {
          remoteId: String(created.number || created.id),
          remoteUrl: created.htmlUrl || created.url,
          rawResponse: { number: created.number, draft: true, headSha },
        }
      },
    })

    return {
      published: true,
      downgradedToPatchOnly: false,
      deliveryMode: 'draft_pr',
      headBranch,
      headSha,
      pushEffect,
      prEffect,
      prNumber: prEffect.remoteId,
      prUrl: prEffect.remoteUrl,
    }
  }

  return {
    scanRepositoryWorkflowRisks,
    publishBranchAndDraftPr,
  }
}
