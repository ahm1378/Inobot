// Unit & integration tests for G4 Batch A (`T077–T083`):
//   - T077: Acyclic multi-stage DAG planner with versioned I/O contracts & scoped downstream failure isolation
//   - T078: Isolated competing-hypothesis runners capped strictly by parent budget (no doubling!)
//   - T079: Independent judge + counterexample rejection + inconclusive handling + non-blocking theoretical review note
//   - T080: Deadlock/stall detector, root-cause classifier & bounded strategy switcher
//   - T081: Project-isolated incremental monorepo symbol/import/ownership/test indexer
//   - T082: Read-only architecture/bug-trace/PR-review with verified commit:file:line citations & zero mutation
//   - T083: Refactor, API diff & legacy consumer compatibility matrix

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, readFileSync, rmSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { execFileSync } from 'node:child_process'
import { openStore } from '../api/store.mjs'
import { createRunStore } from '../api/dev/runs/schema.mjs'
import { createUsageLedger } from '../api/dev/usage/ledger.mjs'
import { createSnapshotStore } from '../api/dev/snapshots/store.mjs'
import { createSandboxManager } from '../api/dev/runtime/sandbox.mjs'
import { validateAndSortSubtaskDag, executeSubtaskDag } from '../api/dev/planner/dag.mjs'
import { runCompetingHypotheses } from '../api/dev/planner/hypotheses.mjs'
import { adjudicateCandidates } from '../api/dev/verification/judge.mjs'
import { createStallBreaker } from '../api/dev/planner/stall-breaker.mjs'
import { createMonorepoIndexer } from '../api/dev/planner/monorepo-index.mjs'
import { runReadOnlyCodeReview } from '../api/dev/planner/readonly-review.mjs'
import { executeConsumerCompatibilityMatrix } from '../api/dev/planner/compat-matrix.mjs'

test('T077: subtask DAG rejects cycles and isolates failures strictly to dependent downstream branches', async () => {
  // 1. Cycle (`A -> B -> C -> A`) MUST be rejected with 422 `cyclic_subtask_dependency`:
  assert.throws(
    () =>
      validateAndSortSubtaskDag([
        { id: 'A', dependsOn: ['C'] },
        { id: 'B', dependsOn: ['A'] },
        { id: 'C', dependsOn: ['B'] },
      ]),
    err => err.status === 422 && err.code === 'cyclic_subtask_dependency',
  )

  // 2. Diamond/branching DAG where `db_migrate` fails: `api_endpoint` (depends on `db_migrate`) is blocked,
  //    while independent `ui_theme` and `docs_build` complete and preserve versioned outputs!
  const dagRes = await executeSubtaskDag({
    initialInputs: { baseVersion: '1.0' },
    nodes: [
      { id: 'schema_gen', dependsOn: [], requiredInputs: ['baseVersion'], expectedOutputs: ['schemaSql'] },
      { id: 'db_migrate', dependsOn: ['schema_gen'], requiredInputs: ['schemaSql'], expectedOutputs: ['migrated'] },
      { id: 'api_endpoint', dependsOn: ['db_migrate'], requiredInputs: ['migrated'], expectedOutputs: ['apiReady'] },
      { id: 'ui_theme', dependsOn: [], requiredInputs: ['baseVersion'], expectedOutputs: ['cssBundle'] },
      { id: 'docs_build', dependsOn: ['ui_theme'], requiredInputs: ['cssBundle'], expectedOutputs: ['docsHtml'] },
    ],
    executeNodeFn: async ({ node }) => {
      if (node.id === 'schema_gen') return { schemaSql: 'CREATE TABLE t(id INT);' }
      if (node.id === 'db_migrate') throw new Error('migration_constraint_error')
      if (node.id === 'ui_theme') return { cssBundle: 'body{direction:rtl}' }
      if (node.id === 'docs_build') return { docsHtml: '<h1>Docs</h1>' }
      return { apiReady: true }
    },
  })

  assert.equal(dagRes.allCompleted, false)
  assert.deepEqual(dagRes.failedIds, ['db_migrate'])
  assert.deepEqual(dagRes.blockedIds, ['api_endpoint'])
  assert.deepEqual(dagRes.completedIds.sort(), ['docs_build', 'schema_gen', 'ui_theme'])
  assert.ok(dagRes.resultsById.docs_build.outputVersionDigest)
})

test('T078 & T079 & T080: isolated competing hypotheses cap parent budget; independent judge rejects counterexample & ignores unsubstantiated guess; stall breaker switches strategy', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hamrah-t078-t080-'))
  const store = openStore(dir)

  try {
    const runStore = createRunStore(store)
    const usageLedger = createUsageLedger(store)
    const snapshotStore = createSnapshotStore(store, { rootDir: join(dir, 'snaps') })
    const sandboxManager = createSandboxManager({ sandboxBaseDir: join(dir, 'sandboxes') })

    const runObj = runStore.createRun({ ownerId: 'u_1', goal: 'Fix integer division rounding' })
    const baseSnap = snapshotStore.createSnapshot({
      ownerId: 'u_1',
      projectId: runObj.projectId,
      files: { 'calc.js': 'export const roundDiv = (a, b) => a / b;\n' },
    })

    // --- T078: Two contradictory edits on `calc.js` under a single parent budget cap (`10_000_000` usd_nano) ---
    const hypRes = await runCompetingHypotheses({
      ownerId: 'u_1',
      runId: runObj.id,
      snapshotStore,
      baseSnapshotId: baseSnap.id,
      sandboxManager,
      usageLedger,
      parentBudgetCap: { usd_nano: 10_000_000, model_calls: 4, cpu_seconds: 20 },
      hypotheses: [
        {
          id: 'hyp_floor_buggy_on_negatives',
          description: 'Use Math.floor(a / b)',
          executeFn: async ({ sandbox, spendFromBranch }) => {
            spendFromBranch({ usdNano: 4_000_000, modelCalls: 1 })
            writeFileSync(join(sandbox.workDir, 'calc.js'), 'export const roundDiv = (a, b) => Math.floor(a / b);\n')
            return { fn: (a, b) => Math.floor(a / b) }
          },
        },
        {
          id: 'hyp_trunc_exact',
          description: 'Use Math.trunc(a / b) + attempt extra overspend to test budget cap',
          executeFn: async ({ sandbox, spendFromBranch }) => {
            spendFromBranch({ usdNano: 4_500_000, modelCalls: 1 })
            writeFileSync(join(sandbox.workDir, 'calc.js'), 'export const roundDiv = (a, b) => Math.trunc(a / b);\n')
            // Attempting to spend another 2_000_000 (which would exceed per-branch half of 5_000_000) MUST throw `hypothesis_budget_exceeded`!
            assert.throws(
              () => spendFromBranch({ usdNano: 2_000_000, modelCalls: 1 }),
              err => err.code === 'hypothesis_budget_exceeded',
            )
            return { fn: (a, b) => Math.trunc(a / b) }
          },
        },
      ],
    })

    assert.equal(hypRes.withinParentCap, true)
    assert.equal(hypRes.totalSpentUsdNano, 8_500_000) // <= 10_000_000 parent cap (NEVER doubled!)
    // Verify the two sandboxes stayed completely isolated on `calc.js`:
    assert.notEqual(hypRes.branches[0].fileDigests['calc.js'], hypRes.branches[1].fileDigests['calc.js'])
    assert.match(hypRes.branches[0].files['calc.js'].toString('utf8'), /Math\.floor/)
    assert.match(hypRes.branches[1].files['calc.js'].toString('utf8'), /Math\.trunc/)

    // --- T079: Independent Judge with Counterexample & Non-Blocking Theoretical Guess ---
    // Both candidates pass positive baseline test `(7, 2) -> 3`,
    // BUT `hyp_floor_buggy_on_negatives` fails counterexample `(-7, 2) -> expected -3 (towards zero)`, returning `-4`!
    // Meanwhile a reviewer expresses a theoretical stylistic concern against `hyp_trunc_exact` WITHOUT a counterexample.
    const judged = await adjudicateCandidates({
      candidates: [
        {
          id: 'hyp_floor_buggy_on_negatives',
          diffChangedLines: 2,
          spentUsdNano: 4_000_000,
          runSuiteFn: async () => ({ baselinePassed: true, hiddenPassed: true, executedChecks: 3 }),
          evaluateInputFn: async ([a, b]) => Math.floor(a / b),
        },
        {
          id: 'hyp_trunc_exact',
          diffChangedLines: 2,
          spentUsdNano: 4_500_000,
          runSuiteFn: async () => ({ baselinePassed: true, hiddenPassed: true, executedChecks: 3 }),
          evaluateInputFn: async ([a, b]) => Math.trunc(a / b),
        },
      ],
      counterexampleInputs: [
        { id: 'pos_7_2', input: [7, 2], expectedPredicate: out => out === 3 },
        { id: 'neg_7_2_counterexample', input: [-7, 2], expectedPredicate: out => out === -3 },
        { id: 'filtered_invalid', input: null, validInput: false },
      ],
      reviewerOpinions: [
        {
          candidateId: 'hyp_trunc_exact',
          approved: false,
          hasReproducibleCounterexample: false,
          note: 'Perhaps BigInt division might be nicer one day (theoretical guess only)',
        },
      ],
    })

    assert.equal(judged.decision, 'selected')
    assert.equal(judged.selectedCandidateId, 'hyp_trunc_exact')
    assert.equal(judged.disagreements.length, 1)
    assert.equal(judged.disagreements[0].probeId, 'neg_7_2_counterexample')
    assert.equal(judged.candidates.find(c => c.id === 'hyp_floor_buggy_on_negatives').verdict, 'rejected_by_counterexample')
    // Correct candidate was NOT blocked by reviewer's unsubstantiated guess, and note was preserved:
    assert.equal(judged.secondaryRiskNotes.length, 1)

    // Inconclusive check when evidence < minRequiredProbes:
    const inconc = await adjudicateCandidates({
      candidates: [
        {
          id: 'c_no_tests',
          runSuiteFn: async () => ({ baselinePassed: true, hiddenPassed: true, executedChecks: 0 }),
        },
      ],
      counterexampleInputs: [],
      minRequiredProbes: 2,
    })
    assert.equal(inconc.decision, 'inconclusive')

    // --- T080: Deadlock / Repeated-Error Breaker ---
    let savedCheckpointOnHalt = null
    const breaker = createStallBreaker({
      maxRepeatedBeforeSwitch: 2,
      maxStrategySwitches: 1,
      onCheckpointRequired: ({ category }) => {
        savedCheckpointOnHalt = `chk_halt_${category}`
        return savedCheckpointOnHalt
      },
    })

    const a1 = breaker.recordAttempt({
      errorMessage: 'TypeError: Cannot read properties of undefined (reading "id")',
      patchText: 'patch-v1',
      failingTests: ['auth.test.js'],
      passedTestsCount: 5,
    })
    assert.equal(a1.action, 'continue_current_strategy')

    // 2nd identical error -> switches strategy!
    const a2 = breaker.recordAttempt({
      errorMessage: 'TypeError: Cannot read properties of undefined (reading "id")',
      patchText: 'patch-v2',
      failingTests: ['auth.test.js'],
      passedTestsCount: 5,
    })
    assert.equal(a2.action, 'switch_strategy')
    assert.equal(a2.nextStrategy, 'spawn_competing_hypothesis')
    assert.equal(a2.forbidIdenticalRetry, true)

    // Still repeating after strategy switch -> halts safely with checkpoint & user decision!
    const a3 = breaker.recordAttempt({
      errorMessage: 'TypeError: Cannot read properties of undefined (reading "id")',
      patchText: 'patch-v3',
      failingTests: ['auth.test.js'],
      passedTestsCount: 5,
    })
    assert.equal(a3.action, 'halt_with_checkpoint')
    assert.equal(a3.checkpointId, 'chk_halt_code_bug')
  } finally {
    store.db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('T081, T082, T083: incremental monorepo index with project isolation, zero-patch readonly review citations & legacy consumer compat matrix', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hamrah-t081-t083-'))
  const store = openStore(dir)
  const monoA = join(dir, 'mono-a')
  const monoB = join(dir, 'mono-b')

  try {
    // --- T081: Monorepo A (2 packages: `packages/billing` & `packages/auth`) + Separate Project B ---
    mkdirSync(join(monoA, 'packages', 'billing'), { recursive: true })
    mkdirSync(join(monoA, 'packages', 'auth'), { recursive: true })
    mkdirSync(join(monoB, 'packages', 'secret'), { recursive: true })

    writeFileSync(join(monoA, 'CODEOWNERS'), 'packages/billing @fintech-team\npackages/auth @sec-team\n', 'utf8')
    writeFileSync(
      join(monoA, 'packages', 'billing', 'invoice.js'),
      'export function computeInvoiceTotal(amount) {\n  return amount * 1.09;\n}\n',
      'utf8',
    )
    writeFileSync(
      join(monoA, 'packages', 'billing', 'invoice.test.js'),
      'import { computeInvoiceTotal } from "./invoice.js";\ncomputeInvoiceTotal(100);\n',
      'utf8',
    )
    writeFileSync(
      join(monoA, 'packages', 'auth', 'session.js'),
      'export function verifyJwtToken(tok) {\n  const q = `SELECT * FROM users WHERE token = \'${tok}\'`;\n  return q;\n}\n',
      'utf8',
    )

    // Project B has a symbol with the SAME name `computeInvoiceTotal` — MUST NOT leak into Project A queries!
    writeFileSync(
      join(monoB, 'packages', 'secret', 'other.js'),
      'export function computeInvoiceTotal() { return "PROJECT_B_LEAK"; }\n',
      'utf8',
    )

    const indexer = createMonorepoIndexer(store)
    const idx1 = indexer.indexWorkspace({ actorUid: 'u_1', projectId: 'prj_A', workspaceDir: monoA })
    indexer.indexWorkspace({ actorUid: 'u_1', projectId: 'prj_B', workspaceDir: monoB })
    assert.equal(idx1.totalIndexedFiles, 3)

    // Mutate ONLY `packages/billing/invoice.js` -> incremental reindex touches ONLY `packages/billing`, leaving `packages/auth` untouched!
    writeFileSync(
      join(monoA, 'packages', 'billing', 'invoice.js'),
      'export function computeInvoiceTotal(amount, taxRate = 0.09) {\n  return amount * (1 + taxRate);\n}\n',
      'utf8',
    )
    const idx2 = indexer.indexWorkspace({ actorUid: 'u_1', projectId: 'prj_A', workspaceDir: monoA })
    assert.deepEqual(idx2.reindexedPackages, ['packages/billing'])
    assert.deepEqual(idx2.untouchedPackages, ['packages/auth'])

    // Symbol lookup in `prj_A` returns ONLY `prj_A` files (zero leakage from `prj_B`!):
    const sym = indexer.findSymbol({ actorUid: 'u_1', projectId: 'prj_A', symbolName: 'computeInvoiceTotal' })
    assert.equal(sym.definitions.length, 1)
    assert.equal(sym.definitions[0].projectId, 'prj_A')
    assert.deepEqual(sym.definitions[0].owners, ['@fintech-team'])
    assert.equal(sym.references.length, 1)
    assert.equal(sym.references[0].path, 'packages/billing/invoice.test.js')

    const relTests = indexer.findRelatedTests({
      actorUid: 'u_1',
      projectId: 'prj_A',
      changedPaths: ['packages/billing/invoice.js'],
    })
    assert.deepEqual(relTests.relatedTests.map(t => t.path), ['packages/billing/invoice.test.js'])

    // --- T082: Read-Only PR Review & Bug Trace with Commit:File:Line Citations & Zero Patch ---
    execFileSync('git', ['init'], { cwd: monoA })
    execFileSync('git', ['config', 'user.email', 'rev@hamrah.local'], { cwd: monoA })
    execFileSync('git', ['config', 'user.name', 'Reviewer'], { cwd: monoA })
    execFileSync('git', ['add', '.'], { cwd: monoA })
    execFileSync('git', ['commit', '-m', 'monorepo snapshot'], { cwd: monoA })

    const review = await runReadOnlyCodeReview({
      repoDir: monoA,
      requestedCommitRef: 'HEAD',
      mode: 'pr_review',
    })
    assert.equal(review.workspaceMutated, false)
    // Must detect the SQL injection on line 2 of `packages/auth/session.js` with valid citation:
    const sqlFinding = review.findings.find(f => f.ruleId === 'sql_string_interpolation')
    assert.ok(sqlFinding)
    assert.equal(sqlFinding.file, 'packages/auth/session.js')
    assert.equal(sqlFinding.startLine, 2)
    assert.match(sqlFinding.citation, /packages\/auth\/session\.js#L2-L2/)

    // Invalid citation line in custom inspector MUST be rejected with 422:
    await assert.rejects(
      () =>
        runReadOnlyCodeReview({
          repoDir: monoA,
          requestedCommitRef: 'HEAD',
          customInspectorFn: async () => [
            { file: 'packages/auth/session.js', startLine: 999, endLine: 1000, titleFa: 'Fake line' },
          ],
        }),
      err => err.status === 422 && err.code === 'invalid_code_citation_line',
    )

    // --- T083: Refactor & Multi-Version Consumer Compatibility Matrix ---
    const compatDir = join(dir, 'compat-ws')
    mkdirSync(compatDir, { recursive: true })
    const beforeApi = 'export function createClient(endpoint, timeoutMs = 5000) { return { endpoint, timeoutMs }; }\n'
    // Breaking refactor: `apiVersion` became a new 2nd REQUIRED parameter, and old consumer fails!
    const afterBreakingApi = 'export function createClient(endpoint, apiVersion) { if (!apiVersion) throw new Error("apiVersion required"); return { endpoint, apiVersion }; }\n'
    writeFileSync(join(compatDir, 'sdk.mjs'), afterBreakingApi, 'utf8')
    writeFileSync(
      join(compatDir, 'consumer-v1.mjs'),
      'import { createClient } from "./sdk.mjs";\ncreateClient("https://api.example.com");\n',
      'utf8',
    )
    writeFileSync(
      join(compatDir, 'consumer-v2.mjs'),
      'import { createClient } from "./sdk.mjs";\ncreateClient("https://api.example.com", "v2");\n',
      'utf8',
    )

    const matrix = executeConsumerCompatibilityMatrix({
      workspaceDir: compatDir,
      beforeApiSource: beforeApi,
      afterApiSource: afterBreakingApi,
      dependencyUpgrades: [{ pkg: 'undici', fromVersion: '6.0.0', toVersion: '7.0.0' }],
      consumers: [
        { id: 'legacy_v1', label: 'مصرف‌کنندهٔ قدیمی نسخه ۱', versionTarget: '1.x', testCommand: 'node consumer-v1.mjs' },
        { id: 'modern_v2', label: 'مصرف‌کنندهٔ جدید نسخه ۲', versionTarget: '2.x', testCommand: 'node consumer-v2.mjs' },
      ],
    })

    assert.equal(matrix.hasBreakingChange, true)
    assert.ok(matrix.breakingChanges.some(b => b.reason === 'increased_required_parameters'))
    assert.ok(matrix.breakingChanges.some(b => b.reason === 'legacy_consumer_test_failed'))
    assert.equal(matrix.consumerResults.find(c => c.id === 'legacy_v1').passed, false)
    assert.equal(matrix.consumerResults.find(c => c.id === 'modern_v2').passed, true)
  } finally {
    store.db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
