// Developer Workspace Subsystem Coordinator (`api/dev/index.mjs` — G0 + G1).
//
// Wires together:
//   - G0: `policy`, `runStore`, `legacyAdapter`, `eventEngine`, `usageLedger`, `bindings`
//   - G1: `parseDeveloperIntent`, `resolver`, `extractStructuredPlan`, `grants`, `profiles`,
//         `snapshotStore`, `sandboxManager`, `profileManager`, `scheduler`, `checkpoints`,
//         `preflight`, `exporter`, `controls`, plus `executeNextServerStep` (standalone worker execution).

import { join } from 'node:path'
import { createPolicyEngine } from './policy/acl.mjs'
import { createGrantManager } from './policy/grants.mjs'
import { createRunStore, migrateUp, migrateDown } from './runs/schema.mjs'
import { createLegacyRunAdapter } from './runs/legacy-adapter.mjs'
import { createRunEventEngine } from './runs/events.mjs'
import { createUsageLedger } from './usage/ledger.mjs'
import { createConnectionBindings } from './connections/bindings.mjs'
import { createConnectionProfiles } from './connections/profiles.mjs'
import { parseDeveloperIntent } from './intents/parse.mjs'
import { createReferenceResolver } from './intents/resolve.mjs'
import { extractStructuredPlan } from './intents/plan.mjs'
import { checkoutPinnedGitRepository, resolveGitRefToSha } from './git/checkout.mjs'
import { createSnapshotStore } from './snapshots/store.mjs'
import { createSandboxManager } from './runtime/sandbox.mjs'
import { createRuntimeProfileManager } from './runtime/profiles.mjs'
import { createStepScheduler } from './runs/scheduler.mjs'
import { createCheckpointManager } from './runs/checkpoints.mjs'
import { createPreflightManager } from './runtime/preflight.mjs'
import { runVerifiableCodingLoop } from './planner/loop.mjs'
import { createLiveDevModelDriver } from './planner/live-driver.mjs'
import { createArtifactExporter } from './git/patch-export.mjs'
import { createRunController } from './runs/controls.mjs'
import { formatDeliverySummary } from './verification/verdict.mjs'

export function createDevWorkspace(ctx) {
  const { store, env = process.env } = ctx
  const now = ctx.devNow || Date.now
  const dataDir = env.DATA_DIR || '.data'
  migrateUp(store, { now })

  const policy = createPolicyEngine(store)
  const runStore = createRunStore(store, { policy, now })
  const eventEngine = createRunEventEngine(store, { policy, now })
  const usageLedger = createUsageLedger(store, { now })
  const bindings = createConnectionBindings(store, { eventEngine, now })
  const legacyAdapter = createLegacyRunAdapter(store, runStore, { now })
  const resolver = createReferenceResolver(store, { policy, runStore, now })
  const grants = createGrantManager(store, { policy, now })
  const profiles = createConnectionProfiles(store, {
    policy,
    bindings,
    probes: ctx.devProfileProbes || {},
    now,
  })
  const snapshotStore = createSnapshotStore(store, {
    rootDir: join(dataDir, 'dev-snapshots'),
    policy,
    now,
  })
  const controlPort = ctx.baseUrl ? Number(new URL(ctx.baseUrl).port || 0) || null : null
  const sandboxManager = createSandboxManager({
    sandboxBaseDir: join(dataDir, 'dev-sandboxes'),
    controlHostPort: controlPort,
    forbiddenPaths: [dataDir],
  })
  const profileManager = createRuntimeProfileManager({
    cacheBaseDir: join(dataDir, 'dev-dep-cache'),
    allowlistedProxyUrl: env.REPO_HTTP_PROXY || '',
  })
  const scheduler = createStepScheduler(store, { eventEngine, now })
  const checkpoints = createCheckpointManager(store, {
    snapshotStore,
    eventEngine,
    policy,
    now,
  })
  const preflight = createPreflightManager(store, {
    policy,
    runStore,
    snapshotStore,
    profiles,
    usageLedger,
    grants,
    checkpoints,
    scheduler,
    eventEngine,
    sandboxManager,
    now,
  })
  const exporter = createArtifactExporter(store, {
    snapshotStore,
    policy,
    artifactsRootDir: join(dataDir, 'dev-artifacts'),
    now,
  })
  const controls = createRunController(store, {
    runStore,
    eventEngine,
    scheduler,
    checkpoints,
    grants,
    now,
  })

  // Idempotent backfill of pre-existing legacy rows:
  legacyAdapter.backfillAll()
  const liveModelDriver = createLiveDevModelDriver({ env })

  // Execute one queued server step end-to-end (usable both by embedded loop and standalone worker process!):
  async function executeNextServerStep({
    workerId = 'srv-worker-1',
    modelDriver = ctx.devModelDriver ||
      (env.OPENROUTER_API_KEY || env.HAMRAH_DEV_USE_LOCAL_MODEL === '1' ? liveModelDriver : null),
    ownerIdFilter = null,
  } = {}) {
    if (typeof modelDriver !== 'function') return null
    const step = scheduler.claimNextStep({
      workerId,
      executorTarget: 'server',
      ownerIdFilter,
    })
    if (!step) return null

    const runObj = runStore.getRun(step.ownerId, step.runId)
    const baseSnapshotId = step.payload?.snapshotId
    const latestChk = checkpoints.getLatestHealthyCheckpoint(step.ownerId, step.runId)
    const startSnapshotId = latestChk?.snapshotId || baseSnapshotId

    if (!startSnapshotId) {
      scheduler.finishStep({
        stepId: step.id,
        workerId,
        epoch: step.epoch,
        outcome: 'failed',
        output: { error: 'missing_snapshot_id' },
      })
      return { stepId: step.id, runId: step.runId, status: 'failed' }
    }

    const baseMeta = snapshotStore.getSnapshotMeta(step.ownerId, baseSnapshotId || startSnapshotId)
    const sandbox = sandboxManager.createDisposableWorkspace({
      ownerId: step.ownerId,
      runId: step.runId,
      attempt: step.attempt,
      snapshotStore,
      snapshotId: startSnapshotId,
    })

    try {
      // Check binding health before consuming any model step:
      if (
        step.payload?.profileId &&
        bindings.isBindingRevoked(step.ownerId, { accountRef: step.payload.profileId })
      ) {
        scheduler.finishStep({
          stepId: step.id,
          workerId,
          epoch: step.epoch,
          outcome: 'failed',
          output: { error: 'account_revoked' },
        })
        return { stepId: step.id, runId: step.runId, status: 'blocked' }
      }

      const plan = runObj.revision?.plan || {}
      let callSeq = 0
      const wrappedDriver = async promptInput => {
        // Safe-boundary heartbeat check before every model turn (T033):
        const hb = scheduler.heartbeatStep({
          stepId: step.id,
          workerId,
          epoch: step.epoch,
        })
        if (!hb.ok) {
          const abortErr = Object.assign(new Error(`step_aborted:${hb.directive}`), {
            code: 'safe_boundary_aborted',
            directive: hb.directive,
          })
          throw abortErr
        }

        callSeq++
        const hold = usageLedger.reserve({
          ownerId: step.ownerId,
          runId: step.runId,
          stepKey: `${step.stepKey}:m${callSeq}:e${step.epoch}`,
          callId: `${step.id}:e${step.epoch}:c${callSeq}`,
          provider: 'server_profile',
          accountId: step.payload?.profileId || '',
          amounts: { usd_nano: 2_000_000, model_calls: 1, cpu_seconds: 5 },
        })
        try {
          const out = await modelDriver(promptInput)
          usageLedger.settle({
            ownerId: step.ownerId,
            holdId: hold.id,
            actual: {
              usd_nano: Number(out?.usageUsdNano ?? 1_500_000),
              model_calls: 1,
              cpu_seconds: 2,
            },
            providerReceipt: out?.providerReceipt || `drv_${step.epoch}_${callSeq}`,
          })
          return out
        } catch (err) {
          if (err?.definiteRejection) {
            usageLedger.release({ ownerId: step.ownerId, holdId: hold.id, note: 'provider_rejected' })
          } else {
            usageLedger.markUnknown({ ownerId: step.ownerId, holdId: hold.id, note: String(err?.message || err) })
          }
          throw err
        }
      }

      const solveRes = await runVerifiableCodingLoop({
        ownerId: step.ownerId,
        runRow: runObj,
        sandbox,
        profileManager,
        modelDriver: wrappedDriver,
        omittedFilesCount: baseMeta.omittedCount || 0,
        baseSha: baseMeta.baseSha || '',
        userSetupCommand: plan?.directives?.setupCommand || '',
        userTestCommand: plan?.directives?.testCommand || '',
        shouldAbortStep: () => {
          try {
            const hb = scheduler.heartbeatStep({
              stepId: step.id,
              workerId,
              epoch: step.epoch,
            })
            return hb.ok ? { stop: false } : { stop: true, reason: hb.directive }
          } catch {
            return { stop: true, reason: 'stale_epoch' }
          }
        },
      })

      if (solveRes.status === 'interrupted') {
        return { stepId: step.id, runId: step.runId, status: 'interrupted', reason: solveRes.reason }
      }

      if (solveRes.status !== 'verified') {
        scheduler.finishStep({
          stepId: step.id,
          workerId,
          epoch: step.epoch,
          outcome: 'failed',
          output: { status: solveRes.status, iterations: solveRes.iterations },
        })
        const currentRun = runStore.getRun(step.ownerId, step.runId)
        eventEngine.applyCommand({
          actorUid: step.ownerId,
          runId: step.runId,
          requestId: `worker_fail_${step.id}_e${step.epoch}`,
          expectedVersion: currentRun.version,
          command: 'worker_exhausted',
          nextState: 'failed',
          nextPhase: 'review',
          nextOutcome: 'failed',
          eventKind: 'run.finished',
          eventBody: { outcome: 'failed', iterations: solveRes.iterations },
        })
        return { stepId: step.id, runId: step.runId, status: 'failed' }
      }

      // Verified! Commit atomic final checkpoint, export patch artifacts, and advance Run -> verifying -> ready!
      const finalChk = checkpoints.commitCheckpoint({
        ownerId: step.ownerId,
        runId: step.runId,
        revision: step.revision,
        stage: 'verified_final',
        baseSha: baseMeta.baseSha,
        parentSnapshotId: startSnapshotId,
        files: sandbox.collectWorkspaceFiles(),
        envDigest: solveRes.baseline.envDigest,
        testSpec: {
          reproTestPath: solveRes.reproTestPath,
          verdict: solveRes.verdict,
        },
      })

      const exported = await exporter.exportPatchArtifacts({
        ownerId: step.ownerId,
        runId: step.runId,
        baseSnapshotId: baseSnapshotId || startSnapshotId,
        finalSnapshotId: finalChk.snapshotId,
        verdict: solveRes.verdict,
      })

      scheduler.finishStep({
        stepId: step.id,
        workerId,
        epoch: step.epoch,
        outcome: 'completed',
        output: {
          checkpointId: finalChk.id,
          patchArtifactId: exported.patchArtifact.id,
          verdictOutcome: solveRes.verdict.outcome,
        },
      })

      const afterChkRun = runStore.getRun(step.ownerId, step.runId)
      const verifyingStep = eventEngine.applyCommand({
        actorUid: step.ownerId,
        runId: step.runId,
        requestId: `worker_verifying_${step.id}_e${step.epoch}`,
        expectedVersion: afterChkRun.version,
        command: 'enter_verifying',
        nextState: 'verifying',
        nextPhase: 'review',
        nextOutcome: solveRes.verdict.outcome,
        checkpointId: finalChk.id,
        eventKind: 'evidence.recorded',
        eventBody: {
          verdict: solveRes.verdict.outcome,
          releaseEligible: solveRes.verdict.releaseEligible,
          changedCount: exported.changedFiles.length,
          patchArtifactId: exported.patchArtifact.id,
        },
      })

      eventEngine.applyCommand({
        actorUid: step.ownerId,
        runId: step.runId,
        requestId: `worker_ready_${step.id}_e${step.epoch}`,
        expectedVersion: verifyingStep.version,
        command: 'mark_ready',
        nextState: 'ready',
        nextPhase: 'publish',
        nextOutcome: solveRes.verdict.outcome,
        nextDeliveryState: 'patch_ready',
        checkpointId: finalChk.id,
        eventKind: 'run.finished',
        eventBody: {
          state: 'ready',
          outcome: solveRes.verdict.outcome,
          releaseEligible: solveRes.verdict.releaseEligible,
          summaryFa: formatDeliverySummary(solveRes.verdict),
          patchArtifactId: exported.patchArtifact.id,
          patchSha256: exported.patchSha256,
        },
      })

      return {
        stepId: step.id,
        runId: step.runId,
        status: 'ready',
        verdict: solveRes.verdict,
        patchArtifact: exported.patchArtifact,
      }
    } finally {
      sandbox.dispose()
    }
  }

  return {
    policy,
    runStore,
    legacyAdapter,
    eventEngine,
    usageLedger,
    bindings,
    parseDeveloperIntent,
    resolver,
    extractStructuredPlan,
    grants,
    profiles,
    checkoutPinnedGitRepository,
    resolveGitRefToSha,
    snapshotStore,
    sandboxManager,
    profileManager,
    scheduler,
    checkpoints,
    preflight,
    exporter,
    controls,
    liveModelDriver,
    executeNextServerStep,
    migrateUp: opts => migrateUp(store, { now, ...opts }),
    migrateDown: opts => migrateDown(store, opts),
  }
}
