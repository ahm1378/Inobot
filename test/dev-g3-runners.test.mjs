// Unit & integration tests for G3 Batch A (`T057–T060`):
//   - T057: Personal & enterprise runner registry, single-use pairing code, version gate, heartbeat TTL, revocation
//   - T058: macOS runner (LaunchAgent plist, Keychain vault, folder permission jail, non-mutating copy execution, logout abort + reconnect)
//   - T059: Linux & enterprise outbound-only runner (systemd user unit, path jail, intranet host allowlist)
//   - T060: Windows native bridge & separate WSL2 backend (spaces, Persian Unicode, case collision, UNC/reserved names, WSL disconnect)

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, readFileSync, rmSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { openStore } from '../api/store.mjs'
import { createRunnerRegistry } from '../devices/runner/protocol.mjs'
import {
  generateMacLaunchAgentPlist,
  createInMemoryKeychainAdapter,
  createMacOsRunner,
} from '../devices/runner/macos-runner.mjs'
import {
  generateLinuxSystemdUserUnit,
  createEnterpriseLinuxRunner,
} from '../devices/runner/linux-enterprise-runner.mjs'
import {
  normalizeWindowsPath,
  windowsPathToWslMount,
  detectCaseInsensitiveCollisions,
  createWindowsRunnerBridge,
} from '../devices/runner/windows-wsl-runner.mjs'

function makeTestStore() {
  const dir = mkdtempSync(join(tmpdir(), 'hamrah-g3-runners-'))
  const store = openStore(dir)
  return { dir, store }
}

test('T057: single-use pairing, forged token rejection, outdated protocol gate, expired heartbeat & revocation', () => {
  const { dir, store } = makeTestStore()
  let clock = 1_700_000_000_000
  try {
    const registry = createRunnerRegistry(store, {
      minProtocolVersion: 3,
      heartbeatTtlMs: 30_000,
      now: () => clock,
    })

    // 1. Single-use pairing code:
    const issued = registry.issuePairingCode('u_owner', {
      locality: 'macos_personal',
      allowedRoots: ['/Users/ali/Projects'],
    })
    const paired = registry.pairRunner({
      code: issued.code,
      name: 'MacBook Pro M3',
      platform: 'darwin',
      arch: 'arm64',
      protocolVersion: 3,
      runnerVersion: '3.1.0',
      publicIdentity: 'ed25519:mac1',
      capabilities: ['git', 'posix_shell', 'xcode_signing'],
    })
    assert.equal(paired.health, 'ready')
    assert.equal(paired.upgradeRequired, false)

    // Reusing the same pairing code MUST fail with 401:
    assert.throws(
      () =>
        registry.pairRunner({
          code: issued.code,
          name: 'Replay Attacker',
          platform: 'darwin',
          protocolVersion: 3,
          publicIdentity: 'ed25519:attacker',
          capabilities: ['git'],
        }),
      err => err.status === 401 && err.code === 'invalid_or_used_pair_code',
    )

    // Forged runner token MUST fail with 401:
    assert.throws(
      () => registry.authorizeTaskClaim({ runnerToken: 'hrt_forged_fake_token_123456', requiredCapabilities: ['git'] }),
      err => err.status === 401,
    )

    // Valid fresh runner can claim tasks with matching capabilities:
    const claimed = registry.authorizeTaskClaim({
      runnerToken: paired.runnerToken,
      requiredCapabilities: ['git', 'xcode_signing'],
    })
    assert.equal(claimed.online, true)

    // Missing capability fails closed:
    assert.throws(
      () =>
        registry.authorizeTaskClaim({
          runnerToken: paired.runnerToken,
          requiredCapabilities: ['docker'],
        }),
      err => err.status === 403,
    )

    // 2. Outdated runner (`protocolVersion < 3`) cannot claim jobs (426 runner_upgrade_required):
    const oldCode = registry.issuePairingCode('u_owner', { locality: 'linux_personal' })
    const oldPaired = registry.pairRunner({
      code: oldCode.code,
      name: 'Old Linux Laptop',
      platform: 'linux',
      protocolVersion: 2,
      publicIdentity: 'ed25519:oldlinux',
      capabilities: ['git', 'posix_shell'],
    })
    assert.equal(oldPaired.health, 'outdated')
    assert.equal(oldPaired.upgradeRequired, true)
    assert.throws(
      () =>
        registry.authorizeTaskClaim({
          runnerToken: oldPaired.runnerToken,
          requiredCapabilities: ['git'],
        }),
      err => err.status === 426 && err.code === 'runner_upgrade_required',
    )

    // 3. Expired heartbeat blocks task claim until fresh heartbeat arrives:
    clock += 35_000
    assert.throws(
      () =>
        registry.authorizeTaskClaim({
          runnerToken: paired.runnerToken,
          requiredCapabilities: ['git'],
        }),
      err => err.status === 409 && err.code === 'runner_heartbeat_expired',
    )
    registry.heartbeat({ runnerToken: paired.runnerToken })
    assert.equal(
      registry.authorizeTaskClaim({ runnerToken: paired.runnerToken, requiredCapabilities: ['git'] }).online,
      true,
    )

    // 4. Non-owner cannot revoke; owner revocation permanently blocks token:
    assert.throws(
      () => registry.revokeRunner('u_stranger', paired.runnerId),
      err => err.status === 404,
    )
    const rev = registry.revokeRunner('u_owner', paired.runnerId)
    assert.equal(rev.revoked, true)
    assert.throws(
      () => registry.authorizeTaskClaim({ runnerToken: paired.runnerToken, requiredCapabilities: ['git'] }),
      err => err.status === 401 && err.code === 'runner_revoked',
    )
  } finally {
    store.db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('T058: macOS runner LaunchAgent, Keychain, folder jail, zero mutation of primary folder, logout abort & reconnect', async () => {
  const { dir, store } = makeTestStore()
  const primaryProject = join(dir, 'user-mac-project')
  const forbiddenFolder = join(dir, 'private-tax-docs')
  const scratchDir = join(dir, 'mac-scratch')
  mkdirSync(primaryProject, { recursive: true })
  mkdirSync(forbiddenFolder, { recursive: true })
  writeFileSync(join(primaryProject, 'app.js'), 'export const v = 1;\n', 'utf8')
  writeFileSync(join(forbiddenFolder, 'secret.txt'), 'TOP_SECRET', 'utf8')

  try {
    const plist = generateMacLaunchAgentPlist({
      runnerScriptPath: '/Applications/Hamrah.app/Contents/Resources/runner.mjs',
      serverUrl: 'https://app.inobot.example',
      logDir: '/Users/ali/Library/Logs/Hamrah',
    })
    assert.match(plist, /<key>LimitLoadToSessionType<\/key>\s*<string>Aqua<\/string>/)

    const registry = createRunnerRegistry(store)
    const code = registry.issuePairingCode('u_mac')
    const paired = registry.pairRunner({
      code: code.code,
      name: 'Ali Mac',
      platform: 'darwin',
      protocolVersion: 3,
      publicIdentity: 'ed25519:alimac',
      capabilities: ['git', 'posix_shell', 'keychain_auth'],
    })

    const keychain = createInMemoryKeychainAdapter()
    const macRunner = createMacOsRunner({
      runnerRegistry: registry,
      keychain,
      scratchRoot: scratchDir,
    })
    macRunner.storePairingToken(paired.runnerToken)
    macRunner.grantFolderAccess(primaryProject, 'isolated_worktree')

    // Unapproved folder MUST be denied:
    await assert.rejects(
      () =>
        macRunner.executeInIsolatedCopy({
          taskId: 't_denied',
          primaryFolderPath: forbiddenFolder,
          command: 'cat secret.txt',
        }),
      err => err.status === 403 && err.code === 'folder_permission_denied',
    )

    // Approved folder runs in isolated copy: primary folder remains 100% untouched!
    const res = await macRunner.executeInIsolatedCopy({
      taskId: 't_edit',
      primaryFolderPath: primaryProject,
      command: 'printf "export const v = 2;\\n" > app.js && cat app.js',
    })
    assert.equal(res.state, 'completed')
    assert.match(res.output, /v = 2/)
    assert.equal(readFileSync(join(primaryProject, 'app.js'), 'utf8'), 'export const v = 1;\n')

    // Start a long-running process and simulate macOS GUI logout:
    const runningPromise = macRunner.executeInIsolatedCopy({
      taskId: 't_long',
      primaryFolderPath: primaryProject,
      command: 'sleep 15',
    })
    await new Promise(r => setTimeout(r, 80))
    const logoutStatus = macRunner.simulateUserLogout()
    assert.equal(logoutStatus.loggedIn, false)

    const interrupted = await runningPromise
    assert.equal(interrupted.state, 'paused_on_logout')
    assert.equal(interrupted.interruptedByLogout, true)

    // Registry sees `logged_out` so new claims fail while logged out:
    const listedLoggedOut = registry.listRunners('u_mac')[0]
    assert.equal(listedLoggedOut.health, 'logged_out')
    await assert.rejects(
      () =>
        macRunner.executeInIsolatedCopy({
          taskId: 't_while_out',
          primaryFolderPath: primaryProject,
          command: 'echo hi',
        }),
      err => err.status === 409 && err.code === 'mac_session_logged_out',
    )

    // Reconnect after login restores ready status and reports exact interrupted task summary:
    const reconnected = macRunner.reconnectAfterLogin()
    assert.equal(reconnected.loggedIn, true)
    assert.equal(reconnected.runnerStatus.health, 'ready')
    assert.equal(reconnected.lastTaskSummary.taskId, 't_long')
    assert.equal(reconnected.lastTaskSummary.state, 'paused_on_logout')
    macRunner.cleanupScratch()
  } finally {
    store.db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('T059: Linux & enterprise outbound-only runner enforces path and intranet destination allowlists', async () => {
  const { dir, store } = makeTestStore()
  const corpRepo = join(dir, 'corp-workspace', 'payments-service')
  const outsideDir = join(dir, 'etc-shadow-sim')
  mkdirSync(corpRepo, { recursive: true })
  mkdirSync(outsideDir, { recursive: true })
  writeFileSync(join(corpRepo, 'service.py'), 'print("CORP_OK")\n', 'utf8')

  try {
    const unit = generateLinuxSystemdUserUnit({
      runnerScriptPath: '/opt/hamrah-runner/index.mjs',
      serverUrl: 'https://app.inobot.example',
      workingDirectory: '/home/dev/.hamrah',
    })
    assert.match(unit, /NoNewPrivileges=yes/)
    assert.match(unit, /PrivateTmp=yes/)

    const registry = createRunnerRegistry(store)
    const code = registry.issuePairingCode('u_ent', {
      locality: 'enterprise_host',
      allowedRoots: [join(dir, 'corp-workspace')],
    })
    const paired = registry.pairRunner({
      code: code.code,
      name: 'Corp Intranet Runner 01',
      platform: 'linux',
      protocolVersion: 3,
      publicIdentity: 'ed25519:corp01',
      capabilities: ['git', 'posix_shell', 'private_network'],
    })

    const entRunner = createEnterpriseLinuxRunner({
      runnerRegistry: registry,
      runnerToken: paired.runnerToken,
      allowedRootPaths: [join(dir, 'corp-workspace')],
      allowedInternalHosts: ['git.corp.internal', 'artifactory.corp.internal'],
      scratchRoot: join(dir, 'ent-scratch'),
    })

    // Inside allowed path & allowed internal host -> succeeds:
    const okRes = await entRunner.runEnterpriseTask({
      taskId: 'job_1',
      projectDir: corpRepo,
      targetEndpoints: ['https://git.corp.internal/payments/repo.git'],
      command: 'cat service.py',
    })
    assert.equal(okRes.ok, true)
    assert.equal(okRes.outboundOnly, true)
    assert.match(okRes.stdout, /CORP_OK/)

    // Outside allowed path -> 403 denied:
    await assert.rejects(
      () =>
        entRunner.runEnterpriseTask({
          taskId: 'job_bad_path',
          projectDir: outsideDir,
          targetEndpoints: [],
          command: 'ls',
        }),
      err => err.status === 403 && err.code === 'enterprise_path_outside_policy',
    )

    // Unapproved network host -> 403 denied:
    await assert.rejects(
      () =>
        entRunner.runEnterpriseTask({
          taskId: 'job_exfil',
          projectDir: corpRepo,
          targetEndpoints: ['https://evil-exfil.example.com/upload'],
          command: 'ls',
        }),
      err => err.status === 403 && err.code === 'enterprise_network_destination_denied',
    )

    entRunner.dispose()
  } finally {
    store.db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('T060: Windows native bridge & separate WSL2 backend (spaces, Persian Unicode, case collision & WSL disconnect)', async () => {
  const { dir, store } = makeTestStore()
  try {
    // 1. Spaced & Persian Unicode Windows path normalization and WSL2 translation:
    const winPersian = 'C:\\Users\\کاربر نمونه\\Projects\\پروژه همراه ۱\\'
    const norm = normalizeWindowsPath(winPersian)
    assert.equal(norm, 'C:\\Users\\کاربر نمونه\\Projects\\پروژه همراه ۱')
    assert.equal(
      windowsPathToWslMount(winPersian),
      '/mnt/c/Users/کاربر نمونه/Projects/پروژه همراه ۱',
    )

    // UNC & reserved device names rejected:
    assert.throws(
      () => normalizeWindowsPath('\\\\corp-fileserver\\share\\repo'),
      err => err.status === 403 && err.code === 'unc_path_denied',
    )
    assert.throws(
      () => normalizeWindowsPath('C:\\Projects\\CON.txt'),
      err => err.status === 422 && err.code === 'windows_reserved_device_name',
    )

    // Case-insensitive collision detection:
    const cols = detectCaseInsensitiveCollisions(['src/components/Button.tsx', 'src/components/button.tsx'])
    assert.equal(cols.length, 1)

    // 2. Separate native vs WSL2 capability declaration & execution behavior:
    const registry = createRunnerRegistry(store)
    const code = registry.issuePairingCode('u_win', { locality: 'windows_personal' })
    const paired = registry.pairRunner({
      code: code.code,
      name: 'Win11 Workstation',
      platform: 'win32',
      protocolVersion: 3,
      publicIdentity: 'ed25519:win11',
      capabilities: ['git', 'windows_native', 'wsl2', 'posix_shell', 'node'],
    })

    const bridge = createWindowsRunnerBridge({
      runnerRegistry: registry,
      runnerToken: paired.runnerToken,
      allowedWindowsRoots: ['C:\\Users\\کاربر نمونه\\Projects'],
      wslAvailableInitial: true,
      nativeExecutorFn: async ({ cwdWin, command }) => ({ ok: true, backend: 'windows_native', cwdWin, command }),
      wslExecutorFn: async ({ cwdWsl, command }) => ({ ok: true, backend: 'wsl2', cwdWsl, command }),
    })

    const caps0 = bridge.getDeclaredCapabilities()
    assert.equal(caps0.posixAssumedOnNative, false)
    assert.ok(caps0.nativeCapabilities.includes('windows_native'))
    assert.ok(!caps0.nativeCapabilities.includes('posix_shell'))
    assert.ok(caps0.wsl2Capabilities.includes('wsl2'))

    // POSIX task on windows_native MUST fail explicitly rather than assuming `/bin/sh`:
    await assert.rejects(
      () =>
        bridge.executeTask({
          backend: 'windows_native',
          folderWinPath: 'C:\\Users\\کاربر نمونه\\Projects\\پروژه همراه ۱',
          command: 'bash ./build.sh',
          requiresPosix: true,
        }),
      err => err.status === 422 && err.code === 'posix_unsupported_on_windows_native',
    )

    // Case-colliding files fail before execution:
    await assert.rejects(
      () =>
        bridge.executeTask({
          backend: 'wsl2',
          folderWinPath: 'C:\\Users\\کاربر نمونه\\Projects\\پروژه همراه ۱',
          projectFiles: ['src/App.ts', 'src/app.ts'],
          command: 'npm test',
        }),
      err => err.status === 422 && err.code === 'windows_case_collision',
    )

    // Healthy WSL2 execution receives translated `/mnt/c/...` path:
    const wslRes = await bridge.executeTask({
      backend: 'wsl2',
      folderWinPath: 'C:\\Users\\کاربر نمونه\\Projects\\پروژه همراه ۱',
      projectFiles: ['src/App.ts', 'src/index.ts'],
      command: 'npm test',
    })
    assert.equal(wslRes.backend, 'wsl2')
    assert.equal(wslRes.cwdWsl, '/mnt/c/Users/کاربر نمونه/Projects/پروژه همراه ۱')

    // Simulate WSL2 disconnect mid-session: WSL2 task pauses cleanly (`503 wsl2_disconnected`), while native still works!
    bridge.setWslConnectionState(false)
    await assert.rejects(
      () =>
        bridge.executeTask({
          backend: 'wsl2',
          folderWinPath: 'C:\\Users\\کاربر نمونه\\Projects\\پروژه همراه ۱',
          command: 'npm test',
        }),
      err => err.status === 503 && err.code === 'wsl2_disconnected',
    )
    const nativeRes = await bridge.executeTask({
      backend: 'windows_native',
      folderWinPath: 'C:\\Users\\کاربر نمونه\\Projects\\پروژه همراه ۱',
      command: 'node --version',
      requiresPosix: false,
    })
    assert.equal(nativeRes.backend, 'windows_native')
  } finally {
    store.db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
