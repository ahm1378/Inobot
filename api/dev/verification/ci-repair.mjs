// CI Failure Classifier & Bounded CI Repair Loop (T046 · FR14, FR18 · A13, A17).
//
// Invariants (contracts/accounts-git.md §Git #8 & tasks.md T046):
//   1. Separates CI failures into:
//      - `infrastructure`: runner crash, Docker pull 429/502/503, npm/PyPI registry outage, GitHub
//        Actions runner lost communication, disk full on runner -> NEVER edits code! Returns
//        `{ action: 'wait_or_rerun_ci', codeModified: false }`!
//      - `code_or_test`: assertion failure, type/lint error, compile error, uncaught exception ->
//        eligible for bounded repair!
//   2. Enforces a hard `maxRepairCycles` (default 2) and reserves/checks `usageLedger` budget BEFORE
//      invoking the repair loop so runaway CI ping-pong is impossible!

import { executeBoundedCommand } from '../runtime/exec.mjs'
import { createWorkspaceTools } from '../planner/tools.mjs'

const INFRA_FAILURE_PATTERNS = [
  /runner\s+has\s+received\s+a\s+shutdown\s+signal/i,
  /lost\s+communication\s+with\s+the\s+server/i,
  /toomanyrequests:\s+you\s+have\s+reached\s+your\s+pull\s+rate\s+limit/i,
  /(?:502\s+Bad\s+Gateway|503\s+Service\s+Unavailable|504\s+Gateway\s+Timeout)\s+from\s+(?:registry|pypi|npmjs|ghcr|docker)/i,
  /ECONNRESET|ETIMEDOUT|EAI_AGAIN\s+registry\./i,
  /No\s+space\s+left\s+on\s+device\s+\(os\s+error\s+28\)/i,
]

export function classifyCiFailure(ciSummary) {
  const failedChecks = (ciSummary?.checks || []).filter(c => c.state === 'failed')
  if (failedChecks.length === 0) {
    return { category: 'none', failedChecks: [] }
  }

  const combinedLogs = failedChecks.map(c => `${c.name}\n${c.failureLogExcerpt || ''}`).join('\n')
  for (const re of INFRA_FAILURE_PATTERNS) {
    if (re.test(combinedLogs)) {
      return {
        category: 'infrastructure',
        matchedPattern: re.source,
        failedChecks,
      }
    }
  }

  return {
    category: 'code_or_test',
    failedChecks,
  }
}

export function createCiRepairController({
  usageLedger,
  prPublisher,
  defaultMaxCycles = 2,
}) {
  const cycleCounts = new Map() // `${runId}:${revision}` -> number

  async function handleCiFailure({
    actorUid,
    runId,
    revision = 1,
    ciSummary,
    worktree,
    sandbox,
    testCommand = 'node --test',
    repairDriver, // async ({ ciFailureLogs, tools, cycle }) => { patchedPaths: string[], summary: string, usageUsdNano? }
    publishParams, // forwarded to prPublisher.publishBranchAndDraftPr
    maxCycles = defaultMaxCycles,
  }) {
    const classification = classifyCiFailure(ciSummary)
    if (classification.category === 'none') {
      return { action: 'noop_not_failed', codeModified: false }
    }

    // CRITICAL INVARIANT (T046 acceptance): Infrastructure failure NEVER triggers code edits!
    if (classification.category === 'infrastructure') {
      return {
        action: 'wait_or_rerun_ci',
        category: 'infrastructure',
        codeModified: false,
        reason: 'شکست CI ناشی از خطای زیرساخت/شبکهٔ سرویس بیرونی است و کد پروژه تغییر داده نشد.',
      }
    }

    const cycleKey = `${runId}:r${revision}`
    const usedCycles = cycleCounts.get(cycleKey) || 0
    if (usedCycles >= maxCycles) {
      return {
        action: 'halted_at_cycle_cap',
        category: 'code_or_test',
        codeModified: false,
        cyclesUsed: usedCycles,
        maxCycles,
        reason: `به سقف مجاز چرخهٔ اصلاح CI (${maxCycles} بار) رسیدم؛ آخرین وضعیت برای تصمیم کاربر متوقف شد.`,
      }
    }

    const nextCycle = usedCycles + 1
    cycleCounts.set(cycleKey, nextCycle)

    // Reserve budget BEFORE running repair model call:
    const hold = usageLedger.reserve({
      ownerId: actorUid,
      runId,
      stepKey: `ci_repair_c${nextCycle}`,
      callId: `ci_repair_${runId}_r${revision}_c${nextCycle}`,
      provider: 'ci_repair',
      amounts: { usd_nano: 3_000_000, model_calls: 1, cpu_seconds: 15 },
    })

    let repairOut
    try {
      const tools = createWorkspaceTools(sandbox)
      const ciFailureLogs = classification.failedChecks
        .map(c => `[${c.name}] ${c.failureLogExcerpt}`)
        .join('\n\n')
      repairOut = await repairDriver({
        ciFailureLogs,
        tools,
        cycle: nextCycle,
      })
      usageLedger.settle({
        ownerId: actorUid,
        holdId: hold.id,
        actual: {
          usd_nano: Number(repairOut?.usageUsdNano ?? 2_000_000),
          model_calls: 1,
          cpu_seconds: 5,
        },
        providerReceipt: `ci_rep_rcpt_${nextCycle}`,
      })
    } catch (err) {
      usageLedger.markUnknown({ ownerId: actorUid, holdId: hold.id, note: String(err?.message || err) })
      throw err
    }

    if (!repairOut?.patchedPaths?.length) {
      return {
        action: 'no_patch_produced',
        category: 'code_or_test',
        codeModified: false,
        cyclesUsed: nextCycle,
      }
    }

    // Reproduce & verify locally in sandbox before pushing to CI!
    const localVerify = await executeBoundedCommand({
      sandbox,
      command: testCommand,
      networkPolicy: 'offline',
      timeoutMs: 90_000,
    })
    if (!localVerify.ok) {
      return {
        action: 'local_reproduction_still_failing',
        category: 'code_or_test',
        codeModified: true,
        pushed: false,
        cyclesUsed: nextCycle,
        logExcerpt: localVerify.combinedTail.slice(-1500),
      }
    }

    // Sync repaired files into `worktree`, commit, and push with `expectedRemoteHead = previousHeadSha`!
    const { copyFileSync, mkdirSync } = await import('node:fs')
    const { dirname, join } = await import('node:path')
    for (const relPath of repairOut.patchedPaths) {
      const dst = join(worktree.workDir, relPath)
      mkdirSync(dirname(dst), { recursive: true })
      copyFileSync(join(sandbox.workDir, relPath), dst)
    }

    const prevHead = (await worktree.getStatusAndDiff()).head
    const committed = await worktree.commitAllChanges(
      `fix(ci): repair CI check failure (cycle ${nextCycle})`,
    )

    let publishRes = null
    if (committed.committed && prPublisher && publishParams) {
      publishRes = await prPublisher.publishBranchAndDraftPr({
        ...publishParams,
        actorUid,
        runId,
        revision,
        worktree,
        expectedRemoteHead: prevHead,
        changedPaths: repairOut.patchedPaths,
      })
    }

    return {
      action: 'repaired_and_pushed',
      category: 'code_or_test',
      codeModified: true,
      pushed: Boolean(publishRes?.published),
      cyclesUsed: nextCycle,
      newHeadSha: committed.headSha,
      publishResult: publishRes,
    }
  }

  return {
    classifyCiFailure,
    handleCiFailure,
  }
}
