// Disposable Server Execution Sandbox (T022 · FR13, FR28 · A11).
//
// Creates per-attempt isolated filesystem & execution roots (`chmod 0700`) with:
//   1. Separate `work/`, `home/`, `tmp/`, and `logs/` directories per attempt (never shared across users or concurrent runs).
//   2. Sanitized environment whitelist: strips `SESSION_SECRET`, `OPENROUTER_API_KEY`, `DATABASE_URL`,
//      `DATA_DIR`, cookies, tokens, and host `HOME`, injecting an isolated `HOME` & `TMPDIR` plus
//      offline proxy poison (`HTTP_PROXY=http://127.0.0.1:1`, `HTTPS_PROXY=http://127.0.0.1:1`, `NO_PROXY=''`)
//      when `networkPolicy === 'offline'`!
//   3. Command & path policy guard (`validateSandboxCommand`): blocks attempts to reference
//      control-plane databases, server `.env`, other users' directories, or control API ports.

import { mkdtempSync, mkdirSync, rmSync, existsSync, readdirSync, lstatSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve, relative, sep, posix } from 'node:path'
import { fail } from '../../store.mjs'

const FORBIDDEN_CMD_PATTERNS = [
  /(?:^|\s|["'=])\/etc\/(?:shadow|passwd|sudoers)/i,
  /(?:^|\s|["'=])(?:\/|\.\.\/)[^"'\s]*\/\.env(?:\.[A-Za-z0-9_-]+)?(?=\s|["']|$)/i,
  /(?:^|\s|["'=])[^"'\s]*hamrah\.sqlite/i,
  /169\.254\.169\.254/,
  /\/run\/hamrah-(?:agy|forge|studio)/i,
]

export function buildSanitizedSandboxEnv({
  homeDir,
  tmpDir,
  networkPolicy = 'offline', // 'offline' | 'allowlisted_registry'
  allowlistedProxyUrl = '',
  extraPathDirs = [],
  extraEnv = {},
} = {}) {
  const basePath = ['/usr/local/bin', '/usr/bin', '/bin', '/opt/homebrew/bin']
  if (process.env.PATH) {
    for (const part of process.env.PATH.split(':')) {
      if (part && !part.includes('.gemini') && !basePath.includes(part)) {
        basePath.push(part)
      }
    }
  }
  const fullPath = [...extraPathDirs, ...basePath].filter(Boolean).join(':')

  const env = {
    PATH: fullPath,
    HOME: homeDir,
    TMPDIR: tmpDir,
    TMP: tmpDir,
    TEMP: tmpDir,
    LANG: 'en_US.UTF-8',
    LC_ALL: 'en_US.UTF-8',
    CI: 'true',
    GIT_TERMINAL_PROMPT: '0',
    PIP_DISABLE_PIP_VERSION_CHECK: '1',
    NPM_CONFIG_AUDIT: 'false',
    NPM_CONFIG_FUND: 'false',
    PYTHONDONTWRITEBYTECODE: '1',
    HAMRAH_NETWORK_POLICY: networkPolicy,
  }

  if (networkPolicy === 'offline') {
    // Force any accidental HTTP/HTTPS/pip/npm client call to fail closed offline immediately:
    env.HTTP_PROXY = 'http://127.0.0.1:9'
    env.HTTPS_PROXY = 'http://127.0.0.1:9'
    env.ALL_PROXY = 'http://127.0.0.1:9'
    env.NO_PROXY = ''
    env.NPM_CONFIG_OFFLINE = 'true'
    env.PIP_NO_INDEX = '1'
  } else if (networkPolicy === 'allowlisted_registry' && allowlistedProxyUrl) {
    env.HTTP_PROXY = allowlistedProxyUrl
    env.HTTPS_PROXY = allowlistedProxyUrl
    env.NO_PROXY = '127.0.0.1,localhost'
  }

  // Only allow safe non-secret extraEnv keys:
  for (const [k, v] of Object.entries(extraEnv || {})) {
    if (/SECRET|TOKEN|KEY|PASSWORD|COOKIE|AUTH|DATA_DIR|FORGE_SOCKET/i.test(k)) continue
    env[k] = String(v)
  }
  return env
}

export function validateSandboxCommand(command, { workspaceDir, controlHostPort = null, forbiddenPaths = [] } = {}) {
  const text = Array.isArray(command) ? command.join(' ') : String(command || '')
  if (!text.trim() || text.length > 8192) {
    fail(400, 'دستور اجرایی خالی یا بیش از حد طولانی است.')
  }
  for (const re of FORBIDDEN_CMD_PATTERNS) {
    if (re.test(text)) {
      throw Object.assign(new Error('دستور شامل مسیر یا منبع سیستمی غیرمجاز است.'), {
        status: 403,
        public: true,
        code: 'sandbox_policy_violation',
      })
    }
  }
  if (controlHostPort && text.includes(`:${controlHostPort}`)) {
    throw Object.assign(new Error('دسترسی مجری به API کنترل سرور ممنوع است.'), {
      status: 403,
      public: true,
      code: 'control_api_access_denied',
    })
  }
  for (const fp of forbiddenPaths) {
    if (fp && text.includes(fp)) {
      throw Object.assign(new Error('دسترسی به مسیر کاربر دیگر یا دادهٔ سرور مجاز نیست.'), {
        status: 403,
        public: true,
        code: 'cross_tenant_path_denied',
      })
    }
  }
  return true
}

export function createSandboxManager({
  sandboxBaseDir = join(tmpdir(), 'hamrah-dev-sandboxes'),
  controlHostPort = null,
  forbiddenPaths = [],
} = {}) {
  const rootBase = resolve(sandboxBaseDir)
  mkdirSync(rootBase, { recursive: true, mode: 0o700 })

  function createDisposableWorkspace({ ownerId, runId, attempt = 1, snapshotStore = null, snapshotId = null }) {
    if (!ownerId || !runId) fail(400, 'شناسهٔ مالک و اجرا برای ساخت محیط ایزوله الزامی است.')
    const attemptRoot = mkdtempSync(join(rootBase, `sbx-${runId.slice(-10)}-a${attempt}-`))
    const workDir = join(attemptRoot, 'work')
    const homeDir = join(attemptRoot, 'home')
    const tmpDir = join(attemptRoot, 'tmp')
    const logsDir = join(attemptRoot, 'logs')

    for (const d of [workDir, homeDir, tmpDir, logsDir]) {
      mkdirSync(d, { recursive: true, mode: 0o700 })
    }

    let snapshotMeta = null
    if (snapshotStore && snapshotId) {
      snapshotMeta = snapshotStore.materializeToDir(ownerId, snapshotId, workDir)
    }

    let disposed = false

    function resolveInsideWork(relCwd = '.') {
      const target = resolve(workDir, relCwd || '.')
      if (target !== workDir && !target.startsWith(workDir + sep)) {
        throw Object.assign(new Error('مسیر کاری خارج از پوشهٔ پروژه مجاز نیست.'), {
          status: 403,
          public: true,
          code: 'cwd_escape_denied',
        })
      }
      return target
    }

    function collectWorkspaceFiles() {
      const out = new Map()
      if (!existsSync(workDir)) return out

      function walk(dir) {
        for (const name of readdirSync(dir).sort()) {
          if (name === '.git' || name === 'node_modules' || name === '.venv' || name === '__pycache__') {
            continue
          }
          const abs = join(dir, name)
          const rel = relative(workDir, abs).split(sep).join(posix.sep)
          const st = lstatSync(abs)
          if (st.isDirectory()) walk(abs)
          else if (st.isFile() && st.size <= 4 * 1024 * 1024) {
            out.set(rel, readFileSync(abs))
          }
        }
      }
      walk(workDir)
      return out
    }

    function dispose() {
      if (disposed) return
      disposed = true
      rmSync(attemptRoot, { recursive: true, force: true })
    }

    return {
      ownerId,
      runId,
      attempt,
      attemptRoot,
      workDir,
      homeDir,
      tmpDir,
      logsDir,
      snapshotMeta,
      resolveInsideWork,
      collectWorkspaceFiles,
      buildEnv: opts =>
        buildSanitizedSandboxEnv({
          homeDir,
          tmpDir,
          ...opts,
        }),
      validateCommand: cmd =>
        validateSandboxCommand(cmd, {
          workspaceDir: workDir,
          controlHostPort,
          forbiddenPaths: [...forbiddenPaths, rootBase !== attemptRoot ? join(rootBase, '__other__') : ''],
        }),
      isDisposed: () => disposed,
      dispose,
    }
  }

  return {
    rootBase,
    createDisposableWorkspace,
  }
}
