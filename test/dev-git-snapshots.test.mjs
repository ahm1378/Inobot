import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, chmodSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openStore } from '../api/store.mjs'
import { createPolicyEngine } from '../api/dev/policy/acl.mjs'
import { createRunStore } from '../api/dev/runs/schema.mjs'
import { createConnectionBindings } from '../api/dev/connections/bindings.mjs'
import { createConnectionProfiles } from '../api/dev/connections/profiles.mjs'
import { checkoutPinnedGitRepository, resolveGitRefToSha } from '../api/dev/git/checkout.mjs'
import { createSnapshotStore } from '../api/dev/snapshots/store.mjs'

function initTestGitRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'git-src-'))
  const git = args =>
    execFileSync('git', args, {
      cwd: dir,
      env: {
        PATH: process.env.PATH,
        HOME: dir,
        GIT_AUTHOR_NAME: 'Test',
        GIT_AUTHOR_EMAIL: 'test@example.com',
        GIT_COMMITTER_NAME: 'Test',
        GIT_COMMITTER_EMAIL: 'test@example.com',
      },
      stdio: 'pipe',
    })
      .toString()
      .trim()

  git(['init', '-b', 'main'])
  mkdirSync(join(dir, 'src'), { recursive: true })
  mkdirSync(join(dir, 'scripts'), { recursive: true })
  writeFileSync(join(dir, 'src/math.js'), 'export const add = (a, b) => a + b;\n')
  writeFileSync(join(dir, 'scripts/run.sh'), '#!/bin/sh\necho ok\n')
  chmodSync(join(dir, 'scripts/run.sh'), 0o755)
  // Binary file to verify classification & policy exclusion:
  writeFileSync(join(dir, 'asset.bin'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02]))
  git(['add', '.'])
  git(['commit', '-m', 'initial commit'])
  const sha1 = git(['rev-parse', 'HEAD'])
  return { dir, git, sha1 }
}

test('T019 / A03, A09: open socket with logged-out account is never marked ready, and owner server profile cannot be accessed by another member', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'dev-profiles-'))
  const store = openStore(dir)
  t.after(() => {
    store.db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  store.run('INSERT INTO accounts(id,name) VALUES (?,?)', 'u_owner', 'u_owner')
  store.run('INSERT INTO accounts(id,name) VALUES (?,?)', 'u_member', 'u_member')
  store.put('u_owner', 'owner', true)

  const policy = createPolicyEngine(store)
  const bindings = createConnectionBindings(store)
  let loggedIn = false
  const profiles = createConnectionProfiles(store, {
    policy,
    bindings,
    probes: {
      antigravity: async () => ({
        transport: { socketUp: true, busy: false, capabilities: ['code_edit', 'plan'] },
        identity: loggedIn
          ? { authenticated: true, rawSubject: 'owner@acme.dev', scopes: ['repo_agent'] }
          : { authenticated: false, rawSubject: null, scopes: [] },
      }),
    },
  })

  const ownerProf = profiles.registerProfile({
    ownerId: 'u_owner',
    provider: 'antigravity',
    profileLabel: 'پروفایل ابری مالک',
    executorScope: 'server',
  })

  // Socket is UP, but account is logged out -> health='auth_required', ready=false!
  const probedLoggedOut = await profiles.probeProfile('u_owner', ownerProf.id)
  assert.equal(probedLoggedOut.socketUp, true)
  assert.equal(probedLoggedOut.authenticated, false)
  assert.equal(probedLoggedOut.health, 'auth_required')
  assert.equal(probedLoggedOut.ready, false)

  // Now account logs in -> ready=true!
  loggedIn = true
  const probedLoggedIn = await profiles.probeProfile('u_owner', ownerProf.id)
  assert.equal(probedLoggedIn.ready, true)
  assert.equal(probedLoggedIn.health, 'ready')

  // Member CANNOT probe or bind owner's personal profile!
  await assert.rejects(() => profiles.probeProfile('u_member', ownerProf.id), { status: 404 })
  await assert.rejects(
    () =>
      profiles.resolveBindingForRun('u_member', {
        requestedProfileId: ownerProf.id,
      }),
    { status: 403 },
  )
})

test('T020 & T021 / A10: Git ref pins to immutable SHA unaffected by later branch pushes, and owner-scoped SnapshotStore rejects corrupt chunks, missing blobs, and cross-user reads', async t => {
  const repo = initTestGitRepo()
  const storeDir = mkdtempSync(join(tmpdir(), 'dev-snap-'))
  const store = openStore(storeDir)
  t.after(() => {
    store.db.close()
    rmSync(storeDir, { recursive: true, force: true })
    rmSync(repo.dir, { recursive: true, force: true })
  })
  store.run('INSERT INTO accounts(id,name) VALUES (?,?)', 'u1', 'u1')
  store.run('INSERT INTO accounts(id,name) VALUES (?,?)', 'u2', 'u2')

  const policy = createPolicyEngine(store)
  const runStore = createRunStore(store, { policy })
  const snapStore = createSnapshotStore(store, {
    rootDir: join(storeDir, 'snapshots'),
    policy,
  })
  const project = runStore.ensureProject({ ownerId: 'u1', name: 'math-pkg', canonicalRemote: repo.dir })

  // Resolve `main` to pinned SHA1:
  const pinnedSha = await resolveGitRefToSha(repo.dir, 'main')
  assert.equal(pinnedSha, repo.sha1)

  // Push a NEW commit onto `main` AFTER pinning!
  writeFileSync(join(repo.dir, 'src/math.js'), 'export const add = (a, b) => a * 999;\n')
  repo.git(['add', '.'])
  repo.git(['commit', '-m', 'breaking change after intake'])
  const sha2 = repo.git(['rev-parse', 'HEAD'])
  assert.notEqual(sha1AndSha2(pinnedSha, sha2), true)

  // Checkout using `pinnedSha` ignores the later branch mutation and classifies files & omissions:
  const checkedOut = await checkoutPinnedGitRepository({
    remoteUrl: repo.dir,
    ref: 'main',
    pinnedSha,
  })
  assert.equal(checkedOut.baseSha, repo.sha1)
  assert.equal(
    checkedOut.files.get('src/math.js').toString('utf8'),
    'export const add = (a, b) => a + b;\n',
  )
  assert.equal(checkedOut.omittedCount, 1) // asset.bin excluded by default binary policy
  assert.equal(checkedOut.omissions[0].path, 'asset.bin')

  // Seal into owner-scoped SnapshotStore:
  const snap = snapStore.createSnapshot({
    ownerId: 'u1',
    projectId: project.id,
    baseSha: checkedOut.baseSha,
    files: checkedOut.files,
    entries: checkedOut.entries,
    omissions: checkedOut.omissions,
  })
  assert.equal(snap.fileCount, 2)
  assert.equal(snap.omittedCount, 1)

  // Cross-user read by `u2` is rejected with uniform 404:
  assert.throws(() => snapStore.getSnapshotMeta('u2', snap.id), { status: 404 })
  assert.throws(() => snapStore.readVerifiedSnapshotFiles('u2', snap.id), { status: 404 })

  // Corrupt chunk at write time is rejected BEFORE committing snapshot:
  assert.throws(
    () =>
      snapStore.createSnapshot({
        ownerId: 'u1',
        projectId: project.id,
        files: new Map([['a.js', Buffer.from('hello')]]),
        entries: [{ path: 'a.js', mode: '100644', kind: 'regular_text', size: 5, sha256: '0'.repeat(64) }],
      }),
    err => err.status === 422 && err.code === 'corrupt_chunk',
  )

  // Missing file declared in manifest is rejected:
  assert.throws(
    () =>
      snapStore.createSnapshot({
        ownerId: 'u1',
        projectId: project.id,
        files: new Map(),
        entries: [{ path: 'missing.js', mode: '100644', kind: 'regular_text', size: 3, sha256: 'a'.repeat(64) }],
      }),
    err => err.status === 422 && err.code === 'missing_manifest_file',
  )

  // Bit-rot / tampered blob on disk is detected on read before execution:
  const mathEntry = snap.entries.find(e => e.path === 'src/math.js')
  const diskBlob = snapStore.blobPath('u1', mathEntry.sha256)
  writeFileSync(diskBlob, 'TAMPERED BYTES')
  assert.throws(
    () => snapStore.readVerifiedSnapshotFiles('u1', snap.id),
    err => err.status === 422 && err.code === 'corrupt_blob',
  )

  // Missing blob on disk is detected on read:
  unlinkSync(diskBlob)
  assert.throws(
    () => snapStore.readVerifiedSnapshotFiles('u1', snap.id),
    err => err.status === 422 && err.code === 'missing_blob',
  )
})

function sha1AndSha2(a, b) {
  return a === b
}
