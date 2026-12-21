// Unit & integration tests for G3 Batch B (`T061–T066`):
//   - T061: Local workspace inventory (HEAD / staged / unstaged / untracked / plain-folder + secret / ignore / oversize / outside-root filters)
//   - T062: Two-way resumable chunked transfer (40% disconnect resume without re-sending healthy chunks + concurrent file mutation invalidation)
//   - T063: Mac/Enterprise -> Server handover (disconnect before seal = incomplete, disconnect after seal before receipt = non-independent, post-confirmed = server-only completion)
//   - T064: Server -> Device & runner switch with epoch fencing (zero dual writers, zero lost patches on target crash or stale message)
//   - T065: 3-OS patch return preserving uncommitted local user edits + isolated conflict checkout & retest
//   - T066: Confidential local-only mode across router, model, tools, logs & memory with zero-egress capture & missing-local-model blocker

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, readFileSync, rmSync, mkdirSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { execFileSync } from 'node:child_process'
import { openStore } from '../api/store.mjs'
import { createRunStore } from '../api/dev/runs/schema.mjs'
import { createRunEventEngine } from '../api/dev/runs/events.mjs'
import { createSnapshotStore } from '../api/dev/snapshots/store.mjs'
import { createConnectionProfiles } from '../api/dev/connections/profiles.mjs'
import { createUsageLedger } from '../api/dev/usage/ledger.mjs'
import { createStepScheduler } from '../api/dev/runs/scheduler.mjs'
import { createCheckpointManager } from '../api/dev/runs/checkpoints.mjs'
import { createSandboxManager } from '../api/dev/runtime/sandbox.mjs'
import { createPreflightManager } from '../api/dev/runtime/preflight.mjs'
import { createRunnerRegistry } from '../devices/runner/protocol.mjs'
import { buildLocalWorkspaceInventory } from '../api/dev/snapshots/local-inventory.mjs'
import {
  buildChunkedTransferManifest,
  createChunkedTransferManager,
} from '../api/dev/snapshots/chunked-transfer.mjs'
import { createDeviceToServerHandover } from '../api/dev/runtime/handover-to-server.mjs'
import { createRunnerSwitchManager } from '../api/dev/runtime/handover-to-device.mjs'
import {
  applyReturnedPatchToDevice,
  resolveDevicePatchConflict,
} from '../api/dev/git/device-patch-apply.mjs'
import { createLocalOnlyEnforcer } from '../api/dev/policy/local-only.mjs'

function initGitRepo(repoDir) {
  mkdirSync(repoDir, { recursive: true })
  execFileSync('git', ['init'], { cwd: repoDir })
  execFileSync('git', ['config', 'user.email', 'test@hamrah.local'], { cwd: repoDir })
  execFileSync('git', ['config', 'user.name', 'Hamrah Test'], { cwd: repoDir })
}

test('T061: staged, unstaged, untracked, head_only & plain-folder inventory filters secrets, ignored, oversized & escaping paths', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hamrah-t061-'))
  const repoDir = join(dir, 'repo')
  const plainDir = join(dir, 'plain-no-git')

  try {
    initGitRepo(repoDir)
    writeFileSync(join(repoDir, '.gitignore'), 'ignored-cache.log\nbuild/\n', 'utf8')
    writeFileSync(join(repoDir, 'src-head.js'), 'export const head = 1;\n', 'utf8')
    writeFileSync(join(repoDir, 'src-unstaged.js'), 'export const x = 1;\n', 'utf8')
    execFileSync('git', ['add', '.'], { cwd: repoDir })
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir })

    // Create staged file:
    writeFileSync(join(repoDir, 'src-staged.js'), 'export const staged = true;\n', 'utf8')
    execFileSync('git', ['add', 'src-staged.js'], { cwd: repoDir })

    // Modify unstaged file:
    writeFileSync(join(repoDir, 'src-unstaged.js'), 'export const x = 2;\n', 'utf8')

    // Create untracked files:
    writeFileSync(join(repoDir, 'notes-untracked.md'), '# Notes\n', 'utf8')
    writeFileSync(join(repoDir, 'skip-untracked.md'), '# Skip me\n', 'utf8')

    // Ignored file:
    writeFileSync(join(repoDir, 'ignored-cache.log'), 'cache line\n', 'utf8')

    // Synthetic secrets (filename & inline private key):
    writeFileSync(join(repoDir, '.env.local'), 'DATABASE_URL=postgres://secret\n', 'utf8')
    writeFileSync(
      join(repoDir, 'embedded-secret.txt'),
      `-----BEGIN ${'OPENSSH'} PRIVATE KEY-----\nFAKE_SYNTHETIC_KEY_FOR_TEST\n`,
      'utf8',
    )

    // Oversized file (> 1024 bytes when maxFileBytes = 1024):
    writeFileSync(join(repoDir, 'huge.bin'), Buffer.alloc(2048, 0x41))

    // Escaping symlink pointing outside project root:
    writeFileSync(join(dir, 'outside.txt'), 'OUTSIDE', 'utf8')
    symlinkSync('../outside.txt', join(repoDir, 'escape-link'))

    const inv = buildLocalWorkspaceInventory({
      rootDir: repoDir,
      mode: 'working_tree',
      selectedUntracked: ['notes-untracked.md', 'embedded-secret.txt', 'huge.bin', 'escape-link'],
      extraCandidatePaths: ['../outside.txt'],
      maxFileBytes: 1024,
    })

    const includedPaths = inv.included.map(i => i.path).sort()
    assert.deepEqual(includedPaths, [
      '.gitignore',
      'notes-untracked.md',
      'src-head.js',
      'src-staged.js',
      'src-unstaged.js',
    ])
    assert.equal(inv.countsBySource.staged, 1)
    assert.equal(inv.countsBySource.unstaged, 1)
    assert.equal(inv.countsBySource.untracked, 1)
    assert.ok(inv.totalBytes > 0)

    // Verify secrets, ignored, unselected untracked, oversized & outside-root were all excluded/rejected!
    assert.ok(!inv.files.has('.env.local'))
    assert.ok(!inv.files.has('embedded-secret.txt'))
    assert.ok(!inv.files.has('ignored-cache.log'))
    assert.ok(!inv.files.has('huge.bin'))
    assert.ok(!inv.files.has('escape-link'))
    assert.ok(inv.omitted.some(o => o.path === 'ignored-cache.log' && o.omittedReason === 'gitignored'))
    assert.ok(inv.omitted.some(o => o.path === 'embedded-secret.txt' && o.omittedReason === 'secret_content_detected'))
    assert.ok(inv.omitted.some(o => o.path === 'huge.bin' && o.omittedReason === 'exceeds_max_file_bytes'))
    assert.ok(inv.rejected.some(r => r.reason === 'outside_project_root'))
    assert.ok(inv.rejected.some(r => r.path === 'escape-link' && r.reason === 'escaping_symlink'))

    // `head_only` mode MUST NOT include working-tree unstaged/staged/untracked edits:
    const headOnly = buildLocalWorkspaceInventory({ rootDir: repoDir, mode: 'head_only' })
    assert.ok(!headOnly.files.has('src-staged.js'))
    assert.ok(!headOnly.files.has('notes-untracked.md'))
    assert.equal(headOnly.files.get('src-unstaged.js').toString('utf8'), 'export const x = 1;\n')

    // Plain folder (non-Git) inventory:
    mkdirSync(join(plainDir, 'sub'), { recursive: true })
    writeFileSync(join(plainDir, 'sub', 'calc.py'), 'def add(a, b): return a + b\n', 'utf8')
    writeFileSync(join(plainDir, '.env'), 'SECRET=123\n', 'utf8')
    const plainInv = buildLocalWorkspaceInventory({ rootDir: plainDir, mode: 'plain_folder' })
    assert.equal(plainInv.isGitRepo, false)
    assert.deepEqual(plainInv.included.map(i => i.path), ['sub/calc.py'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('T062: 40% disconnect resumes only missing chunks without repeating healthy chunks; concurrent file edit invalidates mixed output', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hamrah-t062-'))
  const store = openStore(dir)
  const srcDir = join(dir, 'src-folder')
  mkdirSync(srcDir, { recursive: true })

  try {
    // Write 10 distinct 16-byte blocks across files -> 10 unique chunks of 16 bytes!
    writeFileSync(
      join(srcDir, 'alpha.txt'),
      'CHUNK_01_AAAAAAA' + 'CHUNK_02_BBBBBBB' + 'CHUNK_03_CCCCCCC' + 'CHUNK_04_DDDDDDD' + 'CHUNK_05_EEEEEEE',
      'utf8',
    )
    writeFileSync(
      join(srcDir, 'beta.txt'),
      'CHUNK_06_FFFFFFF' + 'CHUNK_07_GGGGGGG' + 'CHUNK_08_HHHHHHH' + 'CHUNK_09_IIIIIII' + 'CHUNK_10_JJJJJJJ',
      'utf8',
    )

    const snapshotStore = createSnapshotStore(store, { rootDir: join(dir, 'snaps') })
    const transfer = createChunkedTransferManager(store, {
      snapshotStore,
      rootDir: join(dir, 'chunks'),
    })

    const inv = buildLocalWorkspaceInventory({ rootDir: srcDir, mode: 'plain_folder' })
    const manifest = buildChunkedTransferManifest(inv, { chunkSizeBytes: 16 })
    assert.equal(manifest.uniqueChunkCount, 10)

    const session = transfer.initUpload({
      actorUid: 'u_1',
      projectId: 'prj_1',
      files: manifest.files,
      omissions: manifest.omissions,
    })
    assert.equal(session.missingChunks.length, 10)

    // 1. Upload 40% (4 of 10 chunks), then simulate network disconnect:
    const first40Pct = session.missingChunks.slice(0, 4)
    for (const sha of first40Pct) {
      const r = transfer.putChunk({
        actorUid: 'u_1',
        uploadId: session.uploadId,
        chunkSha256: sha,
        data: manifest.chunkPayloads.get(sha),
      })
      assert.equal(r.deduplicated, false)
    }

    // Premature seal at 40% MUST fail:
    assert.throws(
      () => transfer.sealUpload({ actorUid: 'u_1', uploadId: session.uploadId }),
      err => err.status === 409 && err.code === 'incomplete_chunks',
    )

    // Reconnect & query status -> exact 6 missing chunks, first 4 never need re-sending!
    const resumedStatus = transfer.getUploadStatus('u_1', session.uploadId)
    assert.equal(resumedStatus.receivedChunksCount, 4)
    assert.equal(resumedStatus.missingChunks.length, 6)
    for (const alreadySent of first40Pct) {
      assert.ok(!resumedStatus.missingChunks.includes(alreadySent))
    }

    // Send ONLY the 6 remaining missing chunks and seal cleanly:
    for (const sha of resumedStatus.missingChunks) {
      transfer.putChunk({
        actorUid: 'u_1',
        uploadId: session.uploadId,
        chunkSha256: sha,
        data: manifest.chunkPayloads.get(sha),
      })
    }
    const sealed = transfer.sealUpload({
      actorUid: 'u_1',
      uploadId: session.uploadId,
      liveSourceInventory: inv,
    })
    assert.equal(sealed.state, 'sealed')
    assert.equal(sealed.snapshot.fileCount, 2)

    // 2. Concurrent source mutation mid-transfer MUST invalidate session and prevent mixed snapshot!
    const inv2 = buildLocalWorkspaceInventory({ rootDir: srcDir, mode: 'plain_folder' })
    const manifest2 = buildChunkedTransferManifest(inv2, { chunkSizeBytes: 16 })
    const session2 = transfer.initUpload({
      actorUid: 'u_1',
      projectId: 'prj_1',
      files: manifest2.files,
    })
    // Modify `beta.txt` on disk BEFORE sealing `session2`:
    writeFileSync(join(srcDir, 'beta.txt'), 'MUTATED_CONCURRENTLY_DURING_UPLOAD_123456', 'utf8')
    assert.throws(
      () =>
        transfer.sealUpload({
          actorUid: 'u_1',
          uploadId: session2.uploadId,
          liveSourceInventory: inv2,
        }),
      err => err.status === 409 && err.code === 'concurrent_source_mutation',
    )
    assert.equal(transfer.getUploadStatus('u_1', session2.uploadId).state, 'invalidated')

    // 3. Two-way download back to device with missing-chunk check & checksum verification:
    const dl = transfer.createDownloadManifest('u_1', sealed.snapshot.id, { chunkSizeBytes: 16 })
    assert.equal(dl.totalChunks, 10)
    const partialDownload = new Map()
    const allDlShas = [...new Set(dl.files.flatMap(f => f.chunkShas))]
    for (const sha of allDlShas.slice(0, 4)) {
      partialDownload.set(sha, dl.readChunk(sha))
    }
    assert.throws(
      () => transfer.assembleVerifiedDownload({ downloadManifest: dl, receivedChunksMap: partialDownload }),
      err => err.status === 409 && err.code === 'incomplete_download_chunks',
    )
    for (const sha of allDlShas.slice(4)) {
      partialDownload.set(sha, dl.readChunk(sha))
    }
    const assembled = transfer.assembleVerifiedDownload({
      downloadManifest: dl,
      receivedChunksMap: partialDownload,
    })
    assert.ok(assembled.get('alpha.txt').buffer.toString('utf8').startsWith('CHUNK_01_AAAAAAA'))
  } finally {
    store.db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('T063 & T064: Mac->Server handover 3-stage independence boundary + Server->Device runner switch with epoch fencing', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hamrah-t063-t064-'))
  const store = openStore(dir)
  const macFolder = join(dir, 'mac-repo')
  mkdirSync(macFolder, { recursive: true })
  writeFileSync(join(macFolder, 'index.js'), 'export const sum = (a, b) => a + b;\n', 'utf8')

  try {
    const runStore = createRunStore(store)
    const eventEngine = createRunEventEngine(store)
    const snapshotStore = createSnapshotStore(store, { rootDir: join(dir, 'snaps') })
    const transferManager = createChunkedTransferManager(store, {
      snapshotStore,
      rootDir: join(dir, 'chunks'),
    })
    const profiles = createConnectionProfiles(store)
    const usageLedger = createUsageLedger(store)
    const scheduler = createStepScheduler(store, { eventEngine })
    const checkpoints = createCheckpointManager(store, { snapshotStore, eventEngine })
    const sandboxManager = createSandboxManager({ sandboxBaseDir: join(dir, 'sandboxes') })
    const preflightManager = createPreflightManager(store, {
      runStore,
      snapshotStore,
      profiles,
      usageLedger,
      checkpoints,
      scheduler,
      eventEngine,
      sandboxManager,
    })

    const serverProfile = profiles.registerProfile({
      ownerId: 'u_dev',
      profileLabel: 'Server OpenRouter Key',
      provider: 'openrouter',
      executorScope: 'server',
      rawSubject: 'dev@inobot.example',
    })
    await profiles.probeProfile('u_dev', serverProfile.id)

    const proj = runStore.ensureProject({ ownerId: 'u_dev', name: 'handover-proj' })
    const createdRun = runStore.createRun({
      ownerId: 'u_dev',
      projectId: proj.id,
      goal: 'افزودن تابع تفریق و تست روی سرور پس از خاموشی مک',
    })

    const handover = createDeviceToServerHandover({
      transferManager,
      preflightManager,
      eventEngine,
    })

    const inv = buildLocalWorkspaceInventory({ rootDir: macFolder, mode: 'plain_folder' })
    const started = handover.startTransferFromInventory({
      actorUid: 'u_dev',
      projectId: proj.id,
      runId: createdRun.id,
      inventory: inv,
      chunkSizeBytes: 12,
    })
    assert.equal(started.canCloseLaptop, false)

    // Case 1: Disconnect BEFORE seal -> incomplete, NOT independent!
    handover.uploadChunksBatch({
      actorUid: 'u_dev',
      uploadId: started.uploadId,
      manifest: started.manifest,
      chunkShasToSend: started.missingChunks.slice(0, 1),
    })
    const discBeforeSeal = handover.inspectStatusOnDeviceDisconnect({
      actorUid: 'u_dev',
      runId: createdRun.id,
      uploadId: started.uploadId,
    })
    assert.equal(discBeforeSeal.phase, 'disconnected_before_seal')
    assert.equal(discBeforeSeal.canCloseLaptop, false)
    assert.equal(discBeforeSeal.independent, false)

    // Finish uploading remaining chunks and SEAL, then disconnect BEFORE confirmServerHandover:
    const rem = transferManager.getUploadStatus('u_dev', started.uploadId).missingChunks
    handover.uploadChunksBatch({
      actorUid: 'u_dev',
      uploadId: started.uploadId,
      manifest: started.manifest,
      chunkShasToSend: rem,
    })
    const sealedOnly = handover.sealSourceOnly({
      actorUid: 'u_dev',
      uploadId: started.uploadId,
      liveSourceInventory: inv,
    })
    assert.equal(sealedOnly.canCloseLaptop, false)

    // Case 2: Disconnect AFTER seal BEFORE durable handover receipt -> STILL NOT independent!
    const discAfterSeal = handover.inspectStatusOnDeviceDisconnect({
      actorUid: 'u_dev',
      runId: createdRun.id,
      uploadId: started.uploadId,
    })
    assert.equal(discAfterSeal.phase, 'disconnected_after_seal_before_receipt')
    assert.equal(discAfterSeal.canCloseLaptop, false)
    assert.equal(discAfterSeal.independent, false)

    // Case 3: Confirm durable server handover (`handover.confirmed`) -> NOW independent, Mac goes offline & server finishes!
    const confirmed = await handover.confirmServerHandover({
      actorUid: 'u_dev',
      runId: createdRun.id,
      uploadId: started.uploadId,
      requestId: 'idem_handover_001',
      profileId: serverProfile.id,
    })
    assert.equal(confirmed.canCloseLaptop, true)
    assert.equal(confirmed.independent, true)
    assert.ok(confirmed.confirmedEventSeq >= 1)

    // Claim & execute the queued server step with Mac completely offline:
    const serverStep = scheduler.claimNextStep({ workerId: 'srv-worker-1', executorTarget: 'server' })
    assert.ok(serverStep)
    assert.equal(serverStep.runId, createdRun.id)

    // T064: Runner switch (Server -> Personal Runner) with target crash rollback & stale epoch rejection!
    const runnerRegistry = createRunnerRegistry(store)
    const pairCode = runnerRegistry.issuePairingCode('u_dev', { locality: 'macos_personal' })
    const macRunner = runnerRegistry.pairRunner({
      code: pairCode.code,
      name: 'Dev Mac',
      platform: 'darwin',
      protocolVersion: 3,
      publicIdentity: 'ed25519:devmac',
      capabilities: ['git', 'posix_shell'],
    })

    const switchMgr = createRunnerSwitchManager(store, {
      checkpoints,
      scheduler,
      runnerRegistry,
      transferManager,
      eventEngine,
    })
    const initialOwn = switchMgr.ensureOwnershipRow('u_dev', createdRun.id, 'server')
    assert.equal(initialOwn.ownershipEpoch, 1)

    // Attempt 1: Target runner crashes mid-receive -> latest patch MUST survive in checkpoint AND old server lease MUST be fenced off!
    await assert.rejects(
      () =>
        switchMgr.switchExecutor({
          actorUid: 'u_dev',
          runId: createdRun.id,
          targetExecutor: `runner:${macRunner.runnerId}`,
          targetRunnerToken: macRunner.runnerToken,
          latestWorkspaceFiles: {
            'index.js': 'export const sum = (a, b) => a + b;\nexport const sub = (a, b) => a - b;\n',
          },
          targetReceiveHook: async () => {
            throw new Error('target_disk_io_crash_during_receive')
          },
        }),
      err => err.code === 'runner_switch_target_failed' && Boolean(err.preservedCheckpointId),
    )

    // Late message from old server worker (`epoch = 1`) MUST fail with 409 `stale_epoch` (zero dual writers!):
    assert.throws(
      () =>
        scheduler.finishStep({
          stepId: serverStep.id,
          workerId: 'srv-worker-1',
          epoch: serverStep.epoch,
          outcome: 'completed',
        }),
      err => err.status === 409 && err.code === 'stale_epoch',
    )
    assert.throws(
      () =>
        switchMgr.validateWriterSubmission({
          runId: createdRun.id,
          executorId: 'server',
          ownershipEpoch: 1,
        }),
      err => err.status === 409 && err.code === 'stale_epoch',
    )

    // Verify latest patch was NOT lost despite target crash:
    const latestChk = checkpoints.getLatestHealthyCheckpoint('u_dev', createdRun.id)
    const savedFiles = snapshotStore.readVerifiedSnapshotFiles('u_dev', latestChk.snapshotId)
    assert.match(savedFiles.files.get('index.js').buffer.toString('utf8'), /export const sub/)

    // Attempt 2: Target runner recovers -> switch completes cleanly & new epoch accepts ONLY target runner!
    const switched = await switchMgr.switchExecutor({
      actorUid: 'u_dev',
      runId: createdRun.id,
      targetExecutor: `runner:${macRunner.runnerId}`,
      targetRunnerToken: macRunner.runnerToken,
    })
    assert.equal(switched.activeExecutor, `runner:${macRunner.runnerId}`)
    assert.equal(
      switchMgr.validateWriterSubmission({
        runId: createdRun.id,
        executorId: `runner:${macRunner.runnerId}`,
        ownershipEpoch: switched.ownershipEpoch,
      }),
      true,
    )
  } finally {
    store.db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('T065: 3-OS patch return preserves uncommitted user edits and isolates conflicts for human resolution + retest', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hamrah-t065-'))
  const repoDir = join(dir, 'device-repo')

  try {
    initGitRepo(repoDir)
    writeFileSync(join(repoDir, 'math.js'), 'export function mul(a, b) {\n  return a * b;\n}\n', 'utf8')
    writeFileSync(join(repoDir, 'math.test.js'), 'import test from "node:test";\nimport assert from "node:assert/strict";\nimport { mul } from "./math.js";\ntest("mul", () => assert.equal(mul(2, 3), 6));\n', 'utf8')
    writeFileSync(join(repoDir, 'user-wip.js'), 'export const wip = "saved";\n', 'utf8')
    execFileSync('git', ['add', '.'], { cwd: repoDir })
    execFileSync('git', ['commit', '-m', 'base'], { cwd: repoDir })
    const baseSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf8' }).trim()

    // Make an unrelated uncommitted user edit in `user-wip.js`:
    writeFileSync(join(repoDir, 'user-wip.js'), 'export const wip = "UNCOMMITTED_USER_WORK";\n', 'utf8')

    // 1. Clean non-overlapping patch (with Windows CRLF line endings simulated on win32) applies cleanly AND preserves `user-wip.js`!
    const cleanPatch = [
      'diff --git a/div.js b/div.js',
      'new file mode 100644',
      '--- /dev/null',
      '+++ b/div.js',
      '@@ -0,0 +1,3 @@',
      '+export function div(a, b) {',
      '+  return a / b;',
      '+}',
      '',
    ].join('\r\n')

    const cleanRes = applyReturnedPatchToDevice({
      devicePlatform: 'win32',
      workspaceDir: repoDir,
      patchText: cleanPatch,
      patchBaseSha: baseSha,
      isolationRoot: join(dir, 'iso-1'),
    })
    assert.equal(cleanRes.status, 'applied_cleanly')
    assert.equal(readFileSync(join(repoDir, 'user-wip.js'), 'utf8'), 'export const wip = "UNCOMMITTED_USER_WORK";\n')
    assert.match(readFileSync(join(repoDir, 'div.js'), 'utf8'), /export function div/)

    // 2. Now user also has uncommitted edits in `math.js`, AND incoming patch touches `math.js`!
    writeFileSync(
      join(repoDir, 'math.js'),
      'export function mul(a, b) {\n  // User local comment\n  return a * b;\n}\n',
      'utf8',
    )
    const conflictingPatch = [
      'diff --git a/math.js b/math.js',
      '--- a/math.js',
      '+++ b/math.js',
      '@@ -1,3 +1,6 @@',
      ' export function mul(a, b) {',
      '-  return a * b;',
      '+  return Number(a) * Number(b);',
      ' }',
      '+export function square(x) {',
      '+  return mul(x, x);',
      '+}',
      '',
    ].join('\n')

    const conflictRes = applyReturnedPatchToDevice({
      devicePlatform: 'darwin',
      workspaceDir: repoDir,
      patchText: conflictingPatch,
      patchBaseSha: baseSha,
      isolationRoot: join(dir, 'iso-2'),
    })
    assert.equal(conflictRes.status, 'conflict_isolated')
    assert.equal(conflictRes.reason, 'overlaps_uncommitted_user_edits')
    // Primary workspace `math.js` MUST still have user's exact uncommitted content untouched!
    assert.match(readFileSync(join(repoDir, 'math.js'), 'utf8'), /User local comment/)
    assert.ok(!readFileSync(join(repoDir, 'math.js'), 'utf8').includes('square'))

    // Broken human resolution (fails test) MUST reject without touching primary folder:
    assert.throws(
      () =>
        resolveDevicePatchConflict({
          conflictSession: conflictRes.conflictSession,
          humanResolvedFiles: {
            'math.js': 'export function mul(a, b) { return 999; }\n',
          },
          retestCommand: 'node --test math.test.js',
        }),
      err => err.status === 422 && err.code === 'conflict_retest_failed',
    )
    assert.match(readFileSync(join(repoDir, 'math.js'), 'utf8'), /User local comment/)

    // Valid human resolution combining both user comment & agent `square(x)` passes re-test and updates cleanly:
    const resolved = resolveDevicePatchConflict({
      conflictSession: conflictRes.conflictSession,
      humanResolvedFiles: {
        'math.js':
          'export function mul(a, b) {\n  // User local comment\n  return Number(a) * Number(b);\n}\nexport function square(x) {\n  return mul(x, x);\n}\n',
      },
      retestCommand: 'node --test math.test.js',
    })
    assert.equal(resolved.status, 'conflict_resolved_and_verified')
    assert.equal(resolved.testPassed, true)
    assert.match(readFileSync(join(repoDir, 'math.js'), 'utf8'), /User local comment/)
    assert.match(readFileSync(join(repoDir, 'math.js'), 'utf8'), /export function square/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('T066: confidential local_only mode blocks missing local model and proves zero external egress across router, model, tools, logs & memory', async () => {
  // 1. Missing local model MUST block explicitly (`422 local_model_required`):
  const noModelEnforcer = createLocalOnlyEnforcer({
    localModels: [{ id: 'cloud-claude', provider: 'openrouter', endpoint: 'https://openrouter.ai/api/v1' }],
  })
  assert.throws(
    () => noModelEnforcer.selectLocalModel(),
    err => err.status === 422 && err.code === 'local_model_required',
  )

  // 2. With healthy loopback local model, all external routes/tools/network/memory syncs are blocked and 0 external bytes leave!
  const enforcer = createLocalOnlyEnforcer({
    localModels: [
      {
        id: 'qwen2.5-coder-14b-mlx',
        provider: 'mlx',
        endpoint: 'http://127.0.0.1:11434/api/generate',
        healthy: true,
      },
    ],
  })

  assert.throws(
    () => enforcer.guardRoute({ targetLocality: 'server', action: 'offload_run' }),
    err => err.status === 403 && err.code === 'local_only_route_denied',
  )
  assert.throws(
    () => enforcer.guardToolCall({ toolName: 'upload_snapshot' }),
    err => err.status === 403 && err.code === 'local_only_tool_denied',
  )
  assert.throws(
    () => enforcer.guardNetworkRequest({ url: 'https://api.openai.com/v1/responses', payloadSummary: 'secret code' }),
    err => err.status === 403 && err.code === 'local_only_egress_blocked',
  )
  assert.throws(
    () => enforcer.guardMemoryWrite({ destination: 'cloud_sync', fact: { text: 'secret' } }),
    err => err.status === 403 && err.code === 'local_only_memory_sync_denied',
  )

  const execRes = await enforcer.executeConfidentialLocalTask({
    runId: 'run_secret_1',
    projectPath: '/Users/ali/ConfidentialBankCore/ledger.rs',
    prompt: 'Refactor private settlement key calculation',
    codeContent: 'fn calc_bank_hmac() { /* top secret */ }',
    imageBuffer: Buffer.from('FAKE_PNG_SCREENSHOT'),
    localModelInvokeFn: async ({ model }) => ({
      answer: `Locally solved by ${model.id}`,
    }),
  })

  assert.equal(execRes.ok, true)
  assert.equal(execRes.modelUsed, 'qwen2.5-coder-14b-mlx')
  assert.equal(execRes.networkCaptureReport.externalPacketsSent, 0)
  assert.equal(execRes.networkCaptureReport.externalBytesSent, 0)
  assert.equal(execRes.networkCaptureReport.blockedEgressCount, 4)

  // Verify control summary contains ZERO code, paths, prompts, or image bytes:
  const summaryJson = JSON.stringify(execRes.safeControlSummary)
  assert.ok(!summaryJson.includes('ConfidentialBankCore'))
  assert.ok(!summaryJson.includes('calc_bank_hmac'))
  assert.ok(!summaryJson.includes('settlement'))
  assert.ok(!summaryJson.includes('FAKE_PNG_SCREENSHOT'))
})
