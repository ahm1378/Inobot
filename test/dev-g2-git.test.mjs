import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync, readFileSync, mkdirSync, chmodSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openStore } from '../api/store.mjs'
import { createPolicyEngine } from '../api/dev/policy/acl.mjs'
import { createRunStore } from '../api/dev/runs/schema.mjs'
import { createRunEventEngine } from '../api/dev/runs/events.mjs'
import { createConnectionProfiles } from '../api/dev/connections/profiles.mjs'
import { createCredentialBroker } from '../api/dev/connections/broker.mjs'
import { createGitHubAppConnector } from '../api/dev/git/github-app.mjs'
import { createGitWorktreeManager } from '../api/dev/git/worktree.mjs'
import { checkoutPinnedGitRepository } from '../api/dev/git/checkout.mjs'
import { inspectSpecialGitTree, parseGitNameStatusRenames } from '../api/dev/git/special-files.mjs'
import { createSnapshotStore } from '../api/dev/snapshots/store.mjs'
import { createCheckpointManager } from '../api/dev/runs/checkpoints.mjs'
import { createGrantManager } from '../api/dev/policy/grants.mjs'
import { createArtifactExporter } from '../api/dev/git/patch-export.mjs'
import { parseUnifiedDiff, createSelectiveDiffRevision, compareSnapshotRevisions } from '../api/dev/git/diff-select.mjs'

function makeGitRepo(prefix = 'g2-repo-') {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  const git = args =>
    execFileSync('git', args, {
      cwd: dir,
      env: {
        PATH: process.env.PATH,
        HOME: dir,
        GIT_AUTHOR_NAME: 'Test',
        GIT_AUTHOR_EMAIL: 'test@acme.dev',
        GIT_COMMITTER_NAME: 'Test',
        GIT_COMMITTER_EMAIL: 'test@acme.dev',
      },
      stdio: 'pipe',
    })
      .toString()
      .trim()
  git(['init', '-b', 'main'])
  return { dir, git }
}

test('T039 / A09, A15: GitHub App installation allows selected private repo, refreshes short-lived token under same identity, and blocks unselected repos and revoked installations', async t => {
  const allowedRepo = makeGitRepo('g2-priv-allowed-')
  const forbiddenRepo = makeGitRepo('g2-priv-forbidden-')
  const storeDir = mkdtempSync(join(tmpdir(), 'g2-gh-app-'))
  const store = openStore(storeDir)
  t.after(() => {
    store.db.close()
    rmSync(storeDir, { recursive: true, force: true })
    rmSync(allowedRepo.dir, { recursive: true, force: true })
    rmSync(forbiddenRepo.dir, { recursive: true, force: true })
  })

  writeFileSync(join(allowedRepo.dir, 'secret_service.py'), 'VALUE = 42\n')
  allowedRepo.git(['add', '.'])
  allowedRepo.git(['commit', '-m', 'init private'])

  writeFileSync(join(forbiddenRepo.dir, 'other.py'), 'SECRET = 99\n')
  forbiddenRepo.git(['add', '.'])
  forbiddenRepo.git(['commit', '-m', 'init other'])

  let clock = 1_700_000_000_000
  store.run('INSERT INTO accounts(id,name) VALUES (?,?)', 'u1', 'u1')
  const policy = createPolicyEngine(store)
  const profiles = createConnectionProfiles(store, { policy, now: () => clock })
  const broker = createCredentialBroker(store, { profiles, now: () => clock })

  let mintCount = 0
  let returnedRawSubject = 'gh_install_subject_acme_1'
  const ghApp = createGitHubAppConnector(store, {
    profiles,
    broker,
    now: () => clock,
    mintInstallationTokenFn: async () => {
      mintCount++
      return {
        token: `ghs_short_lived_token_${mintCount}`,
        expiresAt: clock + 15 * 60_000, // 15 minutes
        rawSubject: returnedRawSubject,
      }
    },
  })

  const ghProfile = profiles.registerProfile({
    ownerId: 'u1',
    provider: 'github_app',
    profileLabel: 'Acme Org Installation',
    rawSubject: 'gh_install_subject_acme_1',
    executorScope: 'server',
  })

  const inst = ghApp.registerInstallation({
    ownerId: 'u1',
    accountProfileId: ghProfile.id,
    installationExternalId: 'inst_778899',
    accountLogin: 'acme-org',
    accountType: 'Organization',
    rawSubject: 'gh_install_subject_acme_1',
    selectedRepos: ['acme-org/private-payments'],
  })

  // 1. Selected private repo fetches cleanly with short-lived token:
  const fetched = await ghApp.checkoutAuthorizedPrivateRepo({
    actorUid: 'u1',
    installationId: inst.id,
    repoFullName: 'acme-org/private-payments',
    remoteUrl: allowedRepo.dir,
    ref: 'main',
  })
  assert.equal(fetched.files.get('secret_service.py').toString('utf8'), 'VALUE = 42\n')
  assert.equal(mintCount, 1)

  // 2. Token cached within TTL; advancing clock past TTL triggers same-identity refresh:
  const cachedTok = await ghApp.getValidShortLivedToken('u1', inst.id, 'acme-org/private-payments')
  assert.equal(cachedTok.refreshed, false)
  assert.equal(mintCount, 1)

  clock += 16 * 60_000
  const refreshedTok = await ghApp.getValidShortLivedToken('u1', inst.id, 'acme-org/private-payments')
  assert.equal(refreshedTok.refreshed, true)
  assert.equal(mintCount, 2)

  // 3. Refresh with mismatched identity fails closed (409 refresh_identity_mismatch):
  clock += 16 * 60_000
  returnedRawSubject = 'gh_attacker_different_subject'
  await assert.rejects(
    () => ghApp.getValidShortLivedToken('u1', inst.id, 'acme-org/private-payments'),
    err => err.status === 409 && err.code === 'refresh_identity_mismatch',
  )
  returnedRawSubject = 'gh_install_subject_acme_1'

  // 4. Unselected private repo in the SAME org is denied (403):
  await assert.rejects(
    () =>
      ghApp.checkoutAuthorizedPrivateRepo({
        actorUid: 'u1',
        installationId: inst.id,
        repoFullName: 'acme-org/unselected-hr-records',
        remoteUrl: forbiddenRepo.dir,
        ref: 'main',
      }),
    { status: 403 },
  )

  // 5. Revoked installation immediately blocks previously selected repo (403 installation_revoked):
  ghApp.revokeInstallation('u1', inst.id)
  await assert.rejects(
    () =>
      ghApp.checkoutAuthorizedPrivateRepo({
        actorUid: 'u1',
        installationId: inst.id,
        repoFullName: 'acme-org/private-payments',
        remoteUrl: allowedRepo.dir,
        ref: 'main',
      }),
    err => err.status === 403 && err.code === 'installation_revoked',
  )
})

test('T040 & T041 / A10, A15: concurrent isolated Git worktrees edit the same file without collision while preserving main, and special Git objects (LFS, unauthorized submodule, Persian Unicode, executable, symlink, sparse) enforce independence & coverage contracts', async t => {
  const repo = makeGitRepo('g2-wt-special-')
  const subRepo = makeGitRepo('g2-submod-')
  const wtRoot = mkdtempSync(join(tmpdir(), 'g2-wt-root-'))
  t.after(() => {
    rmSync(repo.dir, { recursive: true, force: true })
    rmSync(subRepo.dir, { recursive: true, force: true })
    rmSync(wtRoot, { recursive: true, force: true })
  })

  // Prepare submodule repo:
  writeFileSync(join(subRepo.dir, 'lib.js'), 'export const sub = 1;\n')
  subRepo.git(['add', '.'])
  subRepo.git(['commit', '-m', 'sub init'])

  // Populate main repo with shared file, Persian Unicode filename, executable script, internal symlink, LFS pointer, and submodule:
  mkdirSync(join(repo.dir, 'src'), { recursive: true })
  mkdirSync(join(repo.dir, 'گزارش‌ها'), { recursive: true })
  mkdirSync(join(repo.dir, 'bin'), { recursive: true })
  const sharedHeader = '// Shared configuration module\n// Copyright Acme\nexport const version = 1;\n'
  writeFileSync(join(repo.dir, 'src/shared.js'), `${sharedHeader}export const mode = "original";\n`)
  writeFileSync(join(repo.dir, 'گزارش‌ها/خلاصه-مالی.md'), '# گزارش مالی\nردیف اول\n')
  writeFileSync(join(repo.dir, 'bin/deploy-check.sh'), '#!/bin/sh\necho check\n')
  chmodSync(join(repo.dir, 'bin/deploy-check.sh'), 0o755)
  symlinkSync('../src/shared.js', join(repo.dir, 'bin/shared-link.js'))
  // Synthetic Git LFS pointer file:
  writeFileSync(
    join(repo.dir, 'models/weights.bin'),
    (() => {
      mkdirSync(join(repo.dir, 'models'), { recursive: true })
      return `version https://git-lfs.github.com/spec/v1\noid sha256:${'e'.repeat(64)}\nsize 104857600\n`
    })(),
  )
  // Add Git submodule (`-c protocol.file.allow=always` for local test repo):
  execFileSync('git', ['-c', 'protocol.file.allow=always', 'submodule', 'add', '--quiet', subRepo.dir, 'vendor/priv-sub'], {
    cwd: repo.dir,
    env: {
      PATH: process.env.PATH,
      HOME: repo.dir,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@acme.dev',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@acme.dev',
    },
  })
  repo.git(['add', '-A'])
  repo.git(['commit', '-m', 'populate special objects'])
  const baseSha = repo.git(['rev-parse', 'HEAD'])

  // T040: Launch TWO concurrent attempts on the SAME repo & baseSha, both editing `src/shared.js`!
  const wtMgr = createGitWorktreeManager({ worktreesRootDir: wtRoot })
  const [wt1, wt2] = await Promise.all([
    wtMgr.createAttemptWorktree({ remoteUrl: repo.dir, baseSha, runId: 'run_concurrent99', attempt: 1, slug: 'hyp-alpha' }),
    wtMgr.createAttemptWorktree({ remoteUrl: repo.dir, baseSha, runId: 'run_concurrent99', attempt: 2, slug: 'hyp-beta' }),
  ])
  t.after(() => {
    wt1.dispose()
    wt2.dispose()
  })

  await Promise.all([
    (async () => {
      writeFileSync(join(wt1.workDir, 'src/shared.js'), `${sharedHeader}export const mode = "attempt-alpha";\n`)
      await wt1.commitAllChanges('alpha edit')
    })(),
    (async () => {
      writeFileSync(join(wt2.workDir, 'src/shared.js'), `${sharedHeader}export const mode = "attempt-beta";\n`)
      // Also test rename detection in wt2:
      await wt2.runGit(['mv', 'src/shared.js', 'src/shared-renamed.js'])
      await wt2.commitAllChanges('beta edit + rename')
    })(),
  ])

  const st1 = await wt1.getStatusAndDiff()
  const st2 = await wt2.getStatusAndDiff()
  assert.match(st1.branch, /^hamrah\/concurrent\/hyp-alpha-a1$/)
  assert.match(st2.branch, /^hamrah\/concurrent\/hyp-beta-a2$/)
  assert.equal(readFileSync(join(wt1.workDir, 'src/shared.js'), 'utf8'), `${sharedHeader}export const mode = "attempt-alpha";\n`)
  assert.equal(readFileSync(join(wt2.workDir, 'src/shared-renamed.js'), 'utf8'), `${sharedHeader}export const mode = "attempt-beta";\n`)
  const renames = parseGitNameStatusRenames(st2.nameStatus)
  assert.ok(renames.some(r => r.kind === 'renamed' && r.fromPath === 'src/shared.js' && r.toPath === 'src/shared-renamed.js'))
  // Upstream `main` in `repo.dir` is 100% untouched:
  assert.equal(readFileSync(join(repo.dir, 'src/shared.js'), 'utf8'), `${sharedHeader}export const mode = "original";\n`)
  assert.equal(repo.git(['rev-parse', 'HEAD']), baseSha)

  // T041: Inspect special Git objects & verify unauthorized required submodule/LFS closes independence!
  const checkedOut = await checkoutPinnedGitRepository({ remoteUrl: repo.dir, ref: 'main', pinnedSha: baseSha })
  const blockedInspection = inspectSpecialGitTree({
    checkoutResult: checkedOut,
    authorizedSubmodulePaths: new Set(), // Submodule NOT authorized!
    lfsHydrated: false,
    requiredPaths: ['vendor/priv-sub/lib.js'],
  })
  assert.equal(blockedInspection.report.blocksServerIndependence, true)
  assert.equal(blockedInspection.report.completeCoverage, false)
  assert.ok(blockedInspection.report.unicodePaths.includes('گزارش‌ها/خلاصه-مالی.md'))
  assert.ok(blockedInspection.report.executablePaths.includes('bin/deploy-check.sh'))
  assert.equal(blockedInspection.report.symlinks[0].path, 'bin/shared-link.js')
  assert.equal(blockedInspection.report.lfsPointers[0].path, 'models/weights.bin')
  assert.equal(blockedInspection.report.submodules[0].path, 'vendor/priv-sub')

  // Sparse checkout keeps only `src` & `گزارش‌ها` while explicitly flagging incomplete coverage:
  const sparseInspection = inspectSpecialGitTree({
    checkoutResult: checkedOut,
    sparseIncludePaths: ['src', 'گزارش‌ها'],
  })
  assert.equal(sparseInspection.report.blocksServerIndependence, false)
  assert.equal(sparseInspection.report.completeCoverage, false)
  assert.ok(sparseInspection.report.sparseExcludedPaths.length >= 2)
  assert.ok(sparseInspection.files.has('گزارش‌ها/خلاصه-مالی.md'))
  assert.equal(sparseInspection.files.has('bin/deploy-check.sh'), false)
})

test('T042 / A13, A15: line/hunk diff parser and partial hunk selection create a new revision and invalidate prior approvals and test verdicts', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'g2-diff-sel-'))
  const store = openStore(dir)
  t.after(() => {
    store.db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  store.run('INSERT INTO accounts(id,name) VALUES (?,?)', 'u1', 'u1')

  const policy = createPolicyEngine(store)
  const runStore = createRunStore(store, { policy })
  const eventEngine = createRunEventEngine(store, { policy })
  const snapStore = createSnapshotStore(store, { rootDir: join(dir, 'snaps'), policy })
  const checkpoints = createCheckpointManager(store, { snapshotStore: snapStore, eventEngine, policy })
  const grants = createGrantManager(store, { policy })
  const exporter = createArtifactExporter(store, {
    snapshotStore: snapStore,
    policy,
    artifactsRootDir: join(dir, 'arts'),
  })

  const proj = runStore.ensureProject({ ownerId: 'u1', name: 'diff-select-app' })
  // Create a file with two widely separated functions so Git produces 2 distinct hunks in `service.js` + 1 hunk in `extra.js`:
  const filler = Array.from({ length: 14 }, (_, i) => `// line ${i + 1}`).join('\n')
  const baseService = `export function fnOne() {\n  return 1;\n}\n${filler}\nexport function fnTwo() {\n  return 2;\n}\n`
  const finalService = `export function fnOne() {\n  return 100;\n}\n${filler}\nexport function fnTwo() {\n  return 200;\n}\n`

  const baseSnap = snapStore.createSnapshot({
    ownerId: 'u1',
    projectId: proj.id,
    baseSha: 'd'.repeat(40),
    files: { 'service.js': baseService, 'extra.js': 'export const extra = false;\n' },
  })
  const run = runStore.createRun({
    ownerId: 'u1',
    projectId: proj.id,
    requestId: 'diff-sel-run-1',
    goal: 'Update fnOne and fnTwo',
    state: 'ready',
    outcome: 'passed',
  })

  const fullChk = checkpoints.commitCheckpoint({
    ownerId: 'u1',
    runId: run.id,
    revision: 1,
    stage: 'verified_final',
    baseSha: 'd'.repeat(40),
    parentSnapshotId: baseSnap.id,
    files: new Map([
      ['service.js', Buffer.from(finalService)],
      ['extra.js', Buffer.from('export const extra = true;\n')],
    ]),
    testSpec: { verdict: { outcome: 'passed', releaseEligible: true } },
  })

  // Issue and approve a publish grant on revision 1:
  const apr = grants.requestApproval({
    ownerId: 'u1',
    projectId: proj.id,
    runId: run.id,
    revision: 1,
    scopeAction: 'delivery:draft_pr',
    boundSpec: { snapshotDigest: fullChk.sourceDigest },
  })
  grants.decideApproval({
    actorUid: 'u1',
    approvalId: apr.id,
    decision: 'approve',
    expectedGrantDigest: apr.grantDigest,
    expectedRevision: 1,
  })

  const exported = await exporter.exportPatchArtifacts({
    ownerId: 'u1',
    runId: run.id,
    baseSnapshotId: baseSnap.id,
    finalSnapshotId: fullChk.snapshotId,
  })
  const parsed = parseUnifiedDiff(exported.patchText)
  assert.equal(parsed.fileCount, 2)
  assert.equal(parsed.totalHunks, 3)

  // User selects ONLY hunk #1 of `service.js` (`fnOne -> 100`), deselecting `fnTwo -> 200` and `extra.js`!
  const firstHunkId = parsed.files.find(f => f.path === 'service.js').hunks[0].id
  const partial = createSelectiveDiffRevision({
    store,
    runStore,
    snapshotStore: snapStore,
    checkpoints,
    eventEngine,
    actorUid: 'u1',
    runId: run.id,
    baseSnapshotId: baseSnap.id,
    parsedDiff: parsed,
    selectedHunkIds: [firstHunkId],
  })

  assert.equal(partial.isPartial, true)
  assert.equal(partial.newRevision, 2)
  assert.equal(partial.verificationInvalidated, true)
  assert.equal(partial.previousApprovalsInvalidated, true)
  assert.equal(partial.outcome, 'unknown')
  assert.equal(partial.state, 'awaiting_approval')

  // Previous approval on revision 1 is now `invalidated`!
  assert.equal(grants.getApproval('u1', apr.id).status, 'invalidated')

  // Compare revision 1 snapshot vs revision 2 partial snapshot:
  const cmp = compareSnapshotRevisions(snapStore, 'u1', fullChk.snapshotId, partial.snapshotId)
  assert.equal(cmp.changedCount, 2)

  // Verify partial snapshot file content kept `fnOne -> 100` while reverting `fnTwo -> 2` and `extra -> false`!
  const partialFiles = snapStore.readVerifiedSnapshotFiles('u1', partial.snapshotId).files
  const partialServiceText = partialFiles.get('service.js').buffer.toString('utf8')
  assert.match(partialServiceText, /return 100;/)
  assert.match(partialServiceText, /return 2;/)
  assert.equal(partialFiles.get('extra.js').buffer.toString('utf8'), 'export const extra = false;\n')
})
