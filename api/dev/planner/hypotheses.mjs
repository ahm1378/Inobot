// Isolated Competing-Hypothesis Runners Capped Strictly by Parent Budget (T078 · FR15, FR25 · A14, A18).
//
// Invariants (contracts/verification.md §کدام مدل و چند تلاش & tasks.md T078):
//   1. At most `maxBranches` (default 2) competing hypotheses materialize into completely SEPARATE
//      disposable workspaces from the SAME base snapshot — contradictory edits to the exact same file
//      in Branch A vs Branch B NEVER overwrite or contaminate each other!
//   2. Parent budget ceiling is NEVER doubled! The parent run's approved budget (`parentMaxUsdNano`,
//      `parentMaxModelCalls`) is partitioned across the branches (or reserved against the single
//      parent run budget row in `usageLedger`), guaranteeing `sum(branchSpend) <= parentMaxUsdNano`!

import { createHash } from 'node:crypto'
import { fail } from '../../store.mjs'

function sha256Hex(buf) {
  return createHash('sha256').update(buf).digest('hex')
}

export async function runCompetingHypotheses({
  ownerId,
  runId,
  snapshotStore,
  baseSnapshotId,
  sandboxManager,
  usageLedger = null,
  parentBudgetCap = { usd_nano: 10_000_000, model_calls: 4, cpu_seconds: 60 },
  hypotheses = [], // [{ id, description, executeFn: async ({ sandbox, branchBudgetCap, spendFromBranch }) => { summary } }]
  maxBranches = 2,
}) {
  if (!ownerId || !runId || !baseSnapshotId) {
    fail(400, 'مشخصات اجرای فرضیه‌های موازی ناقص است.')
  }
  if (!Array.isArray(hypotheses) || hypotheses.length === 0) {
    fail(400, 'حداقل یک فرضیه برای اجرا لازم است.')
  }
  if (hypotheses.length > maxBranches) {
    fail(422, `حداکثر ${maxBranches} فرضیهٔ موازی مجاز است (درخواست‌شده: ${hypotheses.length}).`)
  }

  // Partition parent budget across branches so aggregate spend NEVER exceeds `parentBudgetCap`!
  const count = hypotheses.length
  const perBranchCap = {
    usd_nano: Math.floor(Number(parentBudgetCap.usd_nano || 0) / count),
    model_calls: Math.max(1, Math.floor(Number(parentBudgetCap.model_calls || count) / count)),
    cpu_seconds: Math.max(1, Math.floor(Number(parentBudgetCap.cpu_seconds || count) / count)),
  }

  let totalSpentUsdNano = 0
  let totalSpentCalls = 0

  const branchTasks = hypotheses.map(async (hyp, index) => {
    const sandbox = sandboxManager.createDisposableWorkspace({
      ownerId,
      runId: `${runId}_hyp_${hyp.id || index + 1}`,
      attempt: index + 1,
      snapshotStore,
      snapshotId: baseSnapshotId,
    })

    let branchSpentUsdNano = 0
    let branchSpentCalls = 0

    function spendFromBranch({ stepKey = 'model_turn', usdNano = 0, modelCalls = 1, cpuSeconds = 1 }) {
      const reqUsd = Number(usdNano || 0)
      const reqCalls = Number(modelCalls || 0)
      if (
        branchSpentUsdNano + reqUsd > perBranchCap.usd_nano ||
        branchSpentCalls + reqCalls > perBranchCap.model_calls ||
        totalSpentUsdNano + reqUsd > parentBudgetCap.usd_nano
      ) {
        throw Object.assign(
          new Error(`سقف بودجهٔ تخصیص‌یافته به فرضیه (${hyp.id}) از بودجهٔ والد به پایان رسید.`),
          {
            status: 402,
            public: true,
            code: 'hypothesis_budget_exceeded',
          },
        )
      }

      if (usageLedger) {
        const hold = usageLedger.reserve({
          ownerId,
          runId,
          stepKey: `hyp:${hyp.id}:${stepKey}:${branchSpentCalls + 1}`,
          callId: `${runId}:${hyp.id}:${branchSpentCalls + 1}`,
          amounts: { usd_nano: reqUsd, model_calls: reqCalls, cpu_seconds: cpuSeconds },
        })
        usageLedger.settle({
          ownerId,
          holdId: hold.id,
          actual: { usd_nano: reqUsd, model_calls: reqCalls, cpu_seconds: cpuSeconds },
          providerReceipt: `hyp_rcpt_${hyp.id}_${branchSpentCalls + 1}`,
        })
      }

      branchSpentUsdNano += reqUsd
      branchSpentCalls += reqCalls
      totalSpentUsdNano += reqUsd
      totalSpentCalls += reqCalls
    }

    try {
      const out = await hyp.executeFn({
        sandbox,
        branchBudgetCap: perBranchCap,
        spendFromBranch,
      })

      const finalFiles = sandbox.collectWorkspaceFiles()
      const fileDigests = {}
      const filesObject = {}
      for (const [relPath, buf] of finalFiles.entries()) {
        fileDigests[relPath] = sha256Hex(buf)
        filesObject[relPath] = buf
      }

      return {
        hypothesisId: hyp.id,
        description: hyp.description || '',
        status: 'completed',
        workspaceDir: sandbox.workDir,
        spentUsdNano: branchSpentUsdNano,
        spentModelCalls: branchSpentCalls,
        files: filesObject,
        fileDigests,
        output: out || {},
      }
    } catch (err) {
      return {
        hypothesisId: hyp.id,
        description: hyp.description || '',
        status: err?.code === 'hypothesis_budget_exceeded' ? 'budget_capped' : 'failed',
        spentUsdNano: branchSpentUsdNano,
        spentModelCalls: branchSpentCalls,
        files: {},
        fileDigests: {},
        error: String(err?.message || err),
        errorCode: err?.code || 'hypothesis_failed',
      }
    } finally {
      sandbox.dispose()
    }
  })

  const branches = await Promise.all(branchTasks)

  return {
    parentBudgetCap,
    perBranchCap,
    totalSpentUsdNano,
    totalSpentCalls,
    withinParentCap:
      totalSpentUsdNano <= parentBudgetCap.usd_nano &&
      totalSpentCalls <= parentBudgetCap.model_calls,
    branches,
  }
}
