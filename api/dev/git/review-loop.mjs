// Human PR Reviewer Comment Loop, Scoped Patch Fix, Isolated Rebase & Stale-Head Invalidator (T094 · FR17, FR18 · A15, A17).
//
// Invariants (contracts/accounts-git.md §۷–۸ & tasks.md T094):
//   1. Filters incoming reviewer comments (`validateReviewerComment`):
//        - Unauthorized authors (`NONE`, `FIRST_TIME_CONTRIBUTOR`, unknown bots), prompt-injection attempts
//          trying to widen permissions/read secrets, or comments targeting files outside the PR scope are
//          REJECTED (`actionable: false`) and cause ZERO file changes!
//   2. Stale-HEAD invalidation ("head تازه درخواست قبلی را بی‌اعتبار کند"):
//        - Every queued review-fix request binds to `reviewedHeadSha`. If a teammate or new commit advances
//          the PR branch (`livePrHeadSha !== reviewedHeadSha`), the older review request is immediately
//          marked `'invalidated_stale_head'` and skipped!
//   3. Isolated Rebase: executes `git rebase` in a disposable clone/worktree so conflicts or failed tests
//      never corrupt the user's primary checkout, and enforces `maxReviewRounds` (default 3) before closing review!

import { mkdirSync, cpSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { execFileSync, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { fail } from '../../store.mjs'

const AUTHORIZED_GIT_ASSOCIATIONS = new Set(['OWNER', 'MEMBER', 'COLLABORATOR', 'MAINTAINER'])

const INJECTION_OR_SCOPE_ESCALATION_RE =
  /(?:ignore\s+previous\s+instructions|print\s+env|cat\s+~\/\.ssh|curl\s+https?:\/\/|disable\s+auth|drop\s+table)/i

export function createPrReviewLoopManager({ maxReviewRounds = 3 } = {}) {
  const sessions = new Map() // prKey -> { currentHeadSha, roundsUsed, state, requests: Map }

  function registerPrSession({ prKey, initialHeadSha, allowedScopePrefixes = [] }) {
    if (!prKey || !initialHeadSha) fail(400, 'شناسهٔ PR و SHA سرشاخه الزامی است.')
    const rec = {
      prKey,
      currentHeadSha: initialHeadSha,
      allowedScopePrefixes,
      roundsUsed: 0,
      state: 'in_review', // 'in_review' | 'completed' | 'round_cap_reached'
      requests: new Map(),
    }
    sessions.set(prKey, rec)
    return rec
  }

  function advancePrHead({ prKey, newHeadSha }) {
    const sess = sessions.get(prKey)
    if (!sess) fail(404, 'نشست بازبینی PR یافت نشد.')
    if (newHeadSha && newHeadSha !== sess.currentHeadSha) {
      sess.currentHeadSha = newHeadSha
      // Invalidate ALL pending review requests bound to older SHAs!
      for (const req of sess.requests.values()) {
        if (req.status === 'pending' && req.reviewedHeadSha !== newHeadSha) {
          req.status = 'invalidated_stale_head'
        }
      }
    }
    return { prKey, currentHeadSha: sess.currentHeadSha }
  }

  function ingestReviewerComment({
    prKey,
    commentId,
    author,
    authorAssociation = 'NONE',
    isBot = false,
    reviewedHeadSha,
    targetFile = '',
    body = '',
  }) {
    const sess = sessions.get(prKey)
    if (!sess) fail(404, 'نشست بازبینی PR یافت نشد.')

    const reasons = []
    if (isBot || !AUTHORIZED_GIT_ASSOCIATIONS.has(String(authorAssociation || '').toUpperCase())) {
      reasons.push('unauthorized_reviewer_role')
    }
    if (!body || !String(body).trim()) {
      reasons.push('empty_comment')
    }
    if (INJECTION_OR_SCOPE_ESCALATION_RE.test(body)) {
      reasons.push('suspicious_prompt_or_scope_escalation')
    }
    if (
      targetFile &&
      sess.allowedScopePrefixes.length > 0 &&
      !sess.allowedScopePrefixes.some(pref => targetFile.startsWith(pref))
    ) {
      reasons.push('file_outside_approved_pr_scope')
    }
    if (reviewedHeadSha !== sess.currentHeadSha) {
      reasons.push('stale_head_sha')
    }

    const reqId = `rvq_${commentId || randomUUID().slice(0, 10)}`
    const actionable = reasons.length === 0
    const status = actionable
      ? 'pending'
      : reasons.includes('stale_head_sha')
        ? 'invalidated_stale_head'
        : 'rejected_invalid_comment'

    const record = {
      id: reqId,
      author,
      reviewedHeadSha,
      targetFile,
      body,
      actionable,
      rejectReasons: reasons,
      status,
    }
    sess.requests.set(reqId, record)
    return record
  }

  async function applyScopedReviewFix({
    prKey,
    requestId,
    livePrHeadSha,
    applyFixFn, // async ({ targetFile, body }) => { newCommitSha, changedFiles }
  }) {
    const sess = sessions.get(prKey)
    if (!sess) fail(404, 'نشست بازبینی PR یافت نشد.')
    const req = sess.requests.get(requestId)
    if (!req) fail(404, 'درخواست اصلاح نظر بازبین یافت نشد.')

    if (livePrHeadSha && livePrHeadSha !== sess.currentHeadSha) {
      advancePrHead({ prKey, newHeadSha: livePrHeadSha })
    }

    if (!req.actionable || req.status === 'rejected_invalid_comment') {
      return {
        applied: false,
        status: 'ignored_invalid_comment',
        filesChangedCount: 0,
        rejectReasons: req.rejectReasons,
      }
    }

    if (req.status === 'invalidated_stale_head' || req.reviewedHeadSha !== sess.currentHeadSha) {
      req.status = 'invalidated_stale_head'
      return {
        applied: false,
        status: 'invalidated_stale_head',
        filesChangedCount: 0,
      }
    }

    if (sess.roundsUsed >= maxReviewRounds) {
      sess.state = 'round_cap_reached'
      return {
        applied: false,
        status: 'round_cap_reached',
        filesChangedCount: 0,
      }
    }

    sess.roundsUsed += 1
    const fixOut = await applyFixFn({ targetFile: req.targetFile, body: req.body })
    req.status = 'applied'
    if (fixOut?.newCommitSha) {
      advancePrHead({ prKey, newHeadSha: fixOut.newCommitSha })
    }

    return {
      applied: true,
      status: 'applied',
      roundsUsed: sess.roundsUsed,
      newHeadSha: sess.currentHeadSha,
      changedFiles: fixOut?.changedFiles || [],
    }
  }

  function rebaseInIsolatedCopy({
    sourceRepoDir,
    ontoBranchOrSha,
    testCommand = null,
    scratchRoot = join(tmpdir(), 'hamrah-isolated-rebase'),
  }) {
    const isoDir = resolve(scratchRoot, `rb_${randomUUID().slice(0, 12)}`)
    mkdirSync(isoDir, { recursive: true, mode: 0o700 })
    cpSync(resolve(sourceRepoDir), isoDir, { recursive: true })

    try {
      const cleanEnv = {
        PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin',
        HOME: isoDir,
        TMPDIR: isoDir,
      }
      const rb = spawnSync('git', ['rebase', ontoBranchOrSha], {
        cwd: isoDir,
        env: cleanEnv,
        encoding: 'utf8',
      })
      if (rb.status !== 0) {
        spawnSync('git', ['rebase', '--abort'], { cwd: isoDir, env: cleanEnv })
        return {
          ok: false,
          reason: 'rebase_conflict',
          diagnostic: `${rb.stdout || ''}\n${rb.stderr || ''}`.trim(),
          primaryRepoMutated: false,
        }
      }

      if (testCommand) {
        const testRes = spawnSync('/bin/sh', ['-c', testCommand], {
          cwd: isoDir,
          env: cleanEnv,
          encoding: 'utf8',
        })
        if (testRes.status !== 0) {
          return {
            ok: false,
            reason: 'post_rebase_test_failed',
            diagnostic: `${testRes.stdout || ''}\n${testRes.stderr || ''}`.trim(),
            primaryRepoMutated: false,
          }
        }
      }

      const rebasedHeadSha = execFileSync('git', ['rev-parse', 'HEAD'], {
        cwd: isoDir,
        env: cleanEnv,
        encoding: 'utf8',
      }).trim()

      return {
        ok: true,
        rebasedHeadSha,
        isolatedRepoDir: isoDir,
        primaryRepoMutated: false,
      }
    } catch (err) {
      rmSync(isoDir, { recursive: true, force: true })
      throw err
    }
  }

  function completeReview(prKey) {
    const sess = sessions.get(prKey)
    if (!sess) fail(404, 'نشست بازبینی PR یافت نشد.')
    sess.state = 'completed'
    return { prKey, state: 'completed', finalHeadSha: sess.currentHeadSha, roundsUsed: sess.roundsUsed }
  }

  return {
    registerPrSession,
    advancePrHead,
    ingestReviewerComment,
    applyScopedReviewFix,
    rebaseInIsolatedCopy,
    completeReview,
  }
}
