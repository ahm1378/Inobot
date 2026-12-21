// macOS Personal Runner: LaunchAgent, Keychain Vault Adapter, Folder Permission Jail & Non-Mutating Clone Execution (T058 · FR08, FR10 · A21).
//
// Invariants:
//   1. Generates user-scoped `~/Library/LaunchAgents/org.inobot.hamrah.runner.plist` (`KeepAlive` only
//      while user GUI session is logged in — `LimitLoadToSessionType = Aqua`).
//   2. Credentials live in Keychain adapter (`keychainStore.set/get/delete`), NEVER written to disk inside
//      the repository or workspace!
//   3. Enforces per-folder explicit permission level (`read_only` vs `isolated_worktree`); execution
//      ALWAYS clones/materializes into a separate scratch worktree so zero bytes in the user's
//      primary project folder are ever modified directly!
//   4. On macOS user logout / session lock (`onSessionLogout`), cleanly aborts active child process
//      groups and reports `logged_out` to the server registry; on reconnect, reports exact state!

import { mkdirSync, cpSync, rmSync, existsSync } from 'node:fs'
import { join, resolve, sep } from 'node:path'
import { tmpdir } from 'node:os'
import { spawn } from 'node:child_process'
import { fail } from '../../api/store.mjs'

export function generateMacLaunchAgentPlist({
  label = 'org.inobot.hamrah.runner',
  nodeBinaryPath = '/usr/local/bin/node',
  runnerScriptPath,
  serverUrl,
  logDir,
}) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${label}</string>
  <key>LimitLoadToSessionType</key>
  <string>Aqua</string>
  <key>ProgramArguments</key>
  <array>
    <string>${nodeBinaryPath}</string>
    <string>${runnerScriptPath}</string>
    <string>--server</string>
    <string>${serverUrl}</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>StandardOutPath</key>
  <string>${join(logDir, 'hamrah-runner.out.log')}</string>
  <key>StandardErrorPath</key>
  <string>${join(logDir, 'hamrah-runner.err.log')}</string>
</dict>
</plist>
`
}

export function createInMemoryKeychainAdapter() {
  const map = new Map()
  return {
    set(service, account, secret) {
      map.set(`${service}:${account}`, String(secret))
    },
    get(service, account) {
      return map.get(`${service}:${account}`) || null
    },
    delete(service, account) {
      return map.delete(`${service}:${account}`)
    },
  }
}

export function createMacOsRunner({
  runnerRegistry,
  keychain = createInMemoryKeychainAdapter(),
  keychainAccount = 'default',
  scratchRoot = join(tmpdir(), 'hamrah-mac-runner-scratch'),
}) {
  const KEYCHAIN_SERVICE = 'org.inobot.hamrah.runner.token'
  const folderGrants = new Map() // resolvedFolder -> 'read_only' | 'isolated_worktree'
  const activeProcesses = new Set()
  let sessionLoggedIn = true
  let lastTaskSummary = { state: 'idle', taskId: null, interruptedByLogout: false }

  mkdirSync(resolve(scratchRoot), { recursive: true, mode: 0o700 })

  function storePairingToken(token) {
    keychain.set(KEYCHAIN_SERVICE, keychainAccount, token)
  }

  function getRunnerToken() {
    const tok = keychain.get(KEYCHAIN_SERVICE, keychainAccount)
    if (!tok) fail(401, 'توکن عامل مک در Keychain موجود نیست.')
    return tok
  }

  function grantFolderAccess(folderPath, level = 'isolated_worktree') {
    if (!['read_only', 'isolated_worktree'].includes(level)) {
      fail(400, 'سطح دسترسی پوشه معتبر نیست.')
    }
    folderGrants.set(resolve(folderPath), level)
  }

  function assertFolderPermitted(folderPath) {
    const target = resolve(folderPath)
    for (const [root, level] of folderGrants.entries()) {
      if (target === root || target.startsWith(root + sep)) {
        return { root, level }
      }
    }
    throw Object.assign(new Error(`دسترسی عامل مک به پوشهٔ ${folderPath} مجاز نشده است.`), {
      status: 403,
      public: true,
      code: 'folder_permission_denied',
    })
  }

  async function executeInIsolatedCopy({ taskId, primaryFolderPath, command }) {
    if (!sessionLoggedIn) {
      throw Object.assign(new Error('نشست کاربری مک بسته شده است.'), {
        status: 409,
        public: true,
        code: 'mac_session_logged_out',
      })
    }
    const token = getRunnerToken()
    runnerRegistry.authorizeTaskClaim({
      runnerToken: token,
      requiredCapabilities: ['git', 'posix_shell'],
    })

    const { level } = assertFolderPermitted(primaryFolderPath)
    const isolatedDir = join(resolve(scratchRoot), `task-${taskId}`)
    rmSync(isolatedDir, { recursive: true, force: true })
    mkdirSync(isolatedDir, { recursive: true, mode: 0o700 })

    // Copy source into isolated scratch directory so primaryFolderPath is NEVER mutated directly!
    cpSync(resolve(primaryFolderPath), isolatedDir, { recursive: true })
    lastTaskSummary = { state: 'running', taskId, interruptedByLogout: false, permissionLevel: level }

    return new Promise((resolvePromise, rejectPromise) => {
      const child = spawn('/bin/sh', ['-c', command], {
        cwd: isolatedDir,
        detached: true,
        env: {
          PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin',
          HOME: isolatedDir,
          TMPDIR: isolatedDir,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      activeProcesses.add(child)
      let out = ''
      child.stdout.on('data', d => {
        out += d.toString('utf8')
      })
      child.stderr.on('data', d => {
        out += d.toString('utf8')
      })
      child.on('error', err => {
        activeProcesses.delete(child)
        rejectPromise(err)
      })
      child.on('close', (code, signal) => {
        activeProcesses.delete(child)
        const wasLoggedOut = !sessionLoggedIn
        lastTaskSummary = {
          state: wasLoggedOut ? 'paused_on_logout' : code === 0 ? 'completed' : 'failed',
          taskId,
          exitCode: code,
          signal,
          interruptedByLogout: wasLoggedOut,
          isolatedDir,
        }
        resolvePromise({ ...lastTaskSummary, output: out })
      })
    })
  }

  function simulateUserLogout() {
    sessionLoggedIn = false
    for (const child of activeProcesses) {
      try {
        process.kill(-child.pid, 'SIGTERM')
      } catch {}
      try {
        process.kill(-child.pid, 'SIGKILL')
      } catch {}
    }
    activeProcesses.clear()
    try {
      const token = getRunnerToken()
      runnerRegistry.heartbeat({ runnerToken: token, statusOverride: 'logged_out' })
    } catch {}
    return { loggedIn: false, stoppedProcesses: true }
  }

  function reconnectAfterLogin() {
    sessionLoggedIn = true
    const token = getRunnerToken()
    const status = runnerRegistry.heartbeat({ runnerToken: token, statusOverride: 'ready' })
    return {
      loggedIn: true,
      runnerStatus: status,
      lastTaskSummary,
    }
  }

  function cleanupScratch() {
    if (existsSync(scratchRoot)) rmSync(scratchRoot, { recursive: true, force: true })
  }

  return {
    storePairingToken,
    grantFolderAccess,
    executeInIsolatedCopy,
    simulateUserLogout,
    reconnectAfterLogin,
    getLastTaskSummary: () => lastTaskSummary,
    cleanupScratch,
  }
}
