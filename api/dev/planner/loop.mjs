// Red-Green-Baseline-Review Verifiable Coding Agent Controller (T030 · FR14, FR15 · A04, A13).
//
// Connects:
//   1. Baseline discovery & snapshot (`T028`)
//   2. Testable criterion & RED reproduction test (must fail meaningfully on unmodified base code;
//      if baseline already has the exact bug reproduction test failing, records that RED witness!)
//   3. Minimal hash-guarded implementation via workspace tools (`T029`)
//   4. GREEN execution of reproduction test + full baseline regression suite (`offline` network policy)
//   5. Independent review & structured verification verdict (`T009`)
//
// Anti-hallucination invariant (T030 acceptance):
//   - A model response that merely claims `status: 'solved'` / `claimSolved: true` WITHOUT producing
//     actual file changes (`changedFiles.length > 0`) AND executed test runs (`greenVerify.ok === true`)
//     is REJECTED (`hallucinated_completion_rejected`) and NEVER marks the Run `ready` or `completed`!

import { createHash } from 'node:crypto'
import { readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { createWorkspaceTools } from './tools.mjs'
import { discoverAndRunBaseline } from '../verification/discovery.mjs'
import { executeBoundedCommand } from '../runtime/exec.mjs'
import { buildVerificationVerdict, parseTestLogCounts } from '../verification/verdict.mjs'

function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex')
}

function isTestFilePath(p) {
  return /(?:^|\/)(?:test|tests|__tests__)\/|(?:^|\/)test_[^/]+\.py$|\.(?:test|spec)\.[cm]?[jt]sx?$/i.test(p)
}

export async function runVerifiableCodingLoop({
  ownerId,
  runRow,
  sandbox,
  profileManager,
  modelDriver, // async ({ phase, goal, context, toolsMeta, iteration }) => structured action
  reviewDriver = null, // optional independent reviewer; falls back to modelDriver({ phase: 'review', ... })
  omittedFilesCount = 0,
  baseSha = '',
  userSetupCommand = '',
  userTestCommand = '',
  maxIterations = 8,
  shouldAbortStep = null, // optional safe-boundary check (T033): returns { stop: true, reason }
}) {
  // Capture baseline file hashes & lock pre-existing test files against tampering!
  const initialFiles = sandbox.collectWorkspaceFiles()
  const baseHashes = new Map()
  const protectedTestPaths = new Set()
  for (const [p, buf] of initialFiles.entries()) {
    baseHashes.set(p, sha256(buf))
    if (isTestFilePath(p)) protectedTestPaths.add(p)
  }
  const mutableNewTestPaths = new Set()

  // Step 1: Discover setup + baseline suite and execute baseline
  const baseline = await discoverAndRunBaseline({
    sandbox,
    profileManager,
    ownerId,
    userSetupCommand,
    userTestCommand,
  })
  const cachePlan = profileManager.prepareCacheForWorkspace(ownerId, sandbox)

  const tools = createWorkspaceTools(sandbox, {
    protectedTestPaths,
    mutableNewTestPaths,
  })

  const observations = [
    {
      kind: 'baseline',
      setupCommand: baseline.discovered.setupCommand,
      testCommand: baseline.discovered.testCommand,
      baselineOk: baseline.baselineTest?.ok ?? null,
      counts: baseline.baselineTest?.counts || null,
      failingTests: baseline.baselineTest?.failingTests || [],
      logExcerpt: baseline.baselineTest?.logExcerpt?.slice(-1500) || '',
    },
  ]

  let redWitness =
    baseline.baselineTest && !baseline.baselineTest.ok && baseline.baselineTest.counts.failed > 0
      ? {
          source: 'existing_failing_suite',
          command: baseline.discovered.testCommand,
          exitCode: baseline.baselineTest.exitCode,
          logExcerpt: baseline.baselineTest.logExcerpt,
        }
      : null

  let reproTestCommand = redWitness ? redWitness.command : ''
  let reproTestPath = null
  let greenReproProof = null
  let greenSuiteProof = null
  let reviewResult = null
  let rejectedHallucinations = 0

  for (let iteration = 1; iteration <= maxIterations; iteration++) {
    if (typeof shouldAbortStep === 'function') {
      const check = shouldAbortStep()
      if (check?.stop) {
        return {
          status: 'interrupted',
          reason: check.reason || 'safe_boundary_stop',
          iterations: iteration - 1,
          baseline,
          redWitness,
        }
      }
    }

    const treeSummary = tools.tree({ maxDepth: 3, maxEntries: 120 })
    const stepAction = await modelDriver({
      phase: !redWitness ? 'reproduce_red' : 'implement_and_verify',
      iteration,
      goal: runRow.goal,
      tree: treeSummary.entries,
      baseline: observations[0],
      hasRedWitness: Boolean(redWitness),
      recentObservations: observations.slice(-6),
    })

    // Execute read/explore/patch tool calls requested by the model (resilient to recoverable tool errors):
    for (const op of stepAction?.toolCalls || []) {
      try {
        if (op.tool === 'tree') {
          observations.push({ kind: 'tool:tree', result: tools.tree(op.args || {}) })
        } else if (op.tool === 'search') {
          observations.push({ kind: 'tool:search', result: tools.search(op.args || {}) })
        } else if (op.tool === 'read_range') {
          observations.push({ kind: 'tool:read_range', result: tools.readRange(op.args || {}) })
        } else if (op.tool === 'create_repro_test') {
          const testPath = String(op.args?.path || '').replace(/^\.\//, '')
          if (!testPath || protectedTestPaths.has(testPath)) {
            observations.push({
              kind: 'tool:error',
              error: 'Repro test must be a new file path and cannot overwrite an existing baseline test.',
            })
            continue
          }
          mutableNewTestPaths.add(testPath)
          const written = tools.writeFile({
            path: testPath,
            content: String(op.args?.content || ''),
            expectedSha256: op.args?.expectedSha256 || null,
          })
          reproTestPath = testPath
          reproTestCommand = String(op.args?.testCommand || baseline.discovered.testCommand || '').trim()
          // Run the new reproduction test immediately to verify it FAILS on unmodified production code!
          const redExec = await executeBoundedCommand({
            sandbox,
            command: reproTestCommand,
            env: cachePlan.testPlan.env,
            networkPolicy: 'offline',
            timeoutMs: 60_000,
          })
          if (!redExec.ok && redExec.exitCode > 0 && redExec.exitCode < 124) {
            redWitness = {
              source: 'new_repro_test',
              testPath,
              command: reproTestCommand,
              exitCode: redExec.exitCode,
              logExcerpt: redExec.combinedTail.slice(-2000),
            }
            observations.push({ kind: 'red_verified', file: written, redWitness })
          } else {
            observations.push({
              kind: 'red_rejected',
              reason: redExec.ok
                ? 'Proposed reproduction test PASSED before any production code fix (vacuous test rejected).'
                : `Proposed reproduction test crashed or timed out (exit ${redExec.exitCode}).`,
              logExcerpt: redExec.combinedTail.slice(-1500),
            })
          }
        } else if (op.tool === 'apply_patch') {
          const patched = tools.applyPatch(op.args)
          observations.push({ kind: 'tool:apply_patch', result: patched })
        } else if (op.tool === 'write_file') {
          const written = tools.writeFile(op.args)
          observations.push({ kind: 'tool:write_file', result: written })
        }
      } catch (toolErr) {
        observations.push({
          kind: 'tool:error',
          tool: op?.tool || 'unknown',
          code: toolErr?.code || 'tool_error',
          details: toolErr?.details || null,
          error: String(toolErr?.message || toolErr),
        })
      }
    }

    // Check if the model claims it is ready for verification / solved:
    if (stepAction?.claimSolved || stepAction?.readyToVerify) {
      const currentFiles = sandbox.collectWorkspaceFiles()
      const changedProductionFiles = []
      const allChangedFiles = []

      for (const [p, buf] of currentFiles.entries()) {
        const h = sha256(buf)
        if (!baseHashes.has(p) || baseHashes.get(p) !== h) {
          allChangedFiles.push(p)
          if (!isTestFilePath(p)) changedProductionFiles.push(p)
        }
      }

      // CRITICAL ANTI-HALLUCINATION GUARD (T030 acceptance):
      // Model claiming solved without real production code diff or without RED witness is rejected!
      if (changedProductionFiles.length === 0 || !redWitness) {
        rejectedHallucinations++
        observations.push({
          kind: 'hallucinated_completion_rejected',
          reason:
            changedProductionFiles.length === 0
              ? 'Claimed solved without modifying any production source file.'
              : 'Claimed solved without a failing RED reproduction test witness.',
        })
        continue
      }

      // Execute reproduction test (must turn GREEN now!):
      const verifyCmd = reproTestCommand || baseline.discovered.testCommand
      if (!verifyCmd) {
        rejectedHallucinations++
        observations.push({
          kind: 'hallucinated_completion_rejected',
          reason: 'No executable test command available to verify solution.',
        })
        continue
      }

      const verifyExec = await executeBoundedCommand({
        sandbox,
        command: verifyCmd,
        env: cachePlan.testPlan.env,
        networkPolicy: 'offline',
        timeoutMs: 90_000,
      })
      const verifyCounts = parseTestLogCounts(verifyExec.combinedTail)
      if (!verifyExec.ok) {
        observations.push({
          kind: 'verify_failed',
          command: verifyCmd,
          exitCode: verifyExec.exitCode,
          logExcerpt: verifyExec.combinedTail.slice(-2000),
        })
        continue
      }
      greenReproProof = {
        command: verifyCmd,
        exitCode: verifyExec.exitCode,
        counts: verifyCounts,
        logPath: verifyExec.logPath,
        logExcerpt: verifyExec.combinedTail.slice(-2500),
      }

      // Execute full baseline suite if distinct from repro command:
      if (baseline.discovered.testCommand && baseline.discovered.testCommand !== verifyCmd) {
        const suiteExec = await executeBoundedCommand({
          sandbox,
          command: baseline.discovered.testCommand,
          env: cachePlan.testPlan.env,
          networkPolicy: 'offline',
          timeoutMs: 120_000,
        })
        if (!suiteExec.ok) {
          observations.push({
            kind: 'baseline_regression_failed',
            command: baseline.discovered.testCommand,
            exitCode: suiteExec.exitCode,
            logExcerpt: suiteExec.combinedTail.slice(-2000),
          })
          greenReproProof = null
          continue
        }
        greenSuiteProof = {
          command: baseline.discovered.testCommand,
          exitCode: suiteExec.exitCode,
          counts: parseTestLogCounts(suiteExec.combinedTail),
          logPath: suiteExec.logPath,
          logExcerpt: suiteExec.combinedTail.slice(-2500),
        }
      } else {
        greenSuiteProof = greenReproProof
      }

      // Independent review pass:
      const reviewer = reviewDriver || modelDriver
      const changedSnippets = allChangedFiles.map(p => ({
        path: p,
        content: existsSync(join(sandbox.workDir, p))
          ? readFileSync(join(sandbox.workDir, p), 'utf8').slice(0, 8000)
          : '',
      }))
      const reviewReply = await reviewer({
        phase: 'review',
        iteration,
        goal: runRow.goal,
        changedFiles: changedSnippets,
        redWitness,
        greenReproProof,
        greenSuiteProof,
      })

      if (reviewReply?.approved === false) {
        observations.push({
          kind: 'review_requested_changes',
          reason: reviewReply.reason || 'Reviewer requested refinements.',
        })
        greenReproProof = null
        greenSuiteProof = null
        continue
      }

      reviewResult = {
        approved: true,
        reason: reviewReply?.reason || 'Independent review verified red->green tests and minimal patch.',
      }

      const skippedTotal =
        (greenReproProof.counts?.skipped || 0) +
        (greenSuiteProof !== greenReproProof ? greenSuiteProof.counts?.skipped || 0 : 0)

      const verdict = buildVerificationVerdict({
        criteria: [
          {
            id: 'red_to_green_repro',
            label: reproTestPath || verifyCmd,
            required: true,
            status: 'passed',
            evidence: `${redWitness.command} (red exit ${redWitness.exitCode}) -> (green exit 0)`,
          },
          ...(baseline.discovered.testCommand
            ? [
                {
                  id: 'full_baseline_suite',
                  label: baseline.discovered.testCommand,
                  required: true,
                  status: 'passed',
                  evidence: `exit 0`,
                },
              ]
            : []),
        ],
        omittedFiles: omittedFilesCount,
        hasBaseline: Boolean(baseline.discovered.testCommand),
        skippedCount: skippedTotal,
        reviewPassed: true,
        baseSha,
      })

      return {
        status: 'verified',
        iterations: iteration,
        rejectedHallucinations,
        changedFiles: allChangedFiles,
        changedProductionFiles,
        reproTestPath,
        baseline,
        redWitness,
        greenReproProof,
        greenSuiteProof,
        reviewResult,
        verdict,
      }
    }
  }

  return {
    status: 'exhausted',
    iterations: maxIterations,
    rejectedHallucinations,
    baseline,
    redWitness,
    observations,
  }
}
