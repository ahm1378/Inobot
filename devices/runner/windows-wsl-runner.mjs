// Windows Native Bridge & Separate WSL2 Backend Adapter (T060 · FR08, FR10 · A21).
//
// Invariants (contracts/execution.md §4 & tasks.md T060):
//   1. Explicitly separates `windows_native` capabilities (PowerShell/cmd, node/python native,
//      NO assumed POSIX `/bin/sh`!) from `wsl2` capabilities (`posix_shell`, Linux toolchains).
//   2. Handles Windows paths containing spaces, Persian/Unicode characters (`C:\Users\کاربر نمونه\پروژه ۱`),
//      drive letters, UNC rejections, reserved device names (`CON`, `PRN`, `AUX`, `NUL`, `COM1`),
//      and case-insensitive filesystem collisions (`App.ts` vs `app.ts`)!
//   3. Translates Windows paths deterministically to WSL2 mount paths (`/mnt/c/...`) and handles
//      WSL2 backend disconnect cleanly (`wsl_disconnected`) without corrupting jobs or falling back
//      silently to broken POSIX commands on `cmd.exe`!

import { fail } from '../../api/store.mjs'

const WINDOWS_RESERVED_BASENAME_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\..*)?$/i

export function normalizeWindowsPath(rawPath) {
  const s = String(rawPath || '').trim().normalize('NFC')
  if (!s || s.includes('\0')) fail(400, 'مسیر فایل در ویندوز خالی یا نامعتبر است.')
  if (s.startsWith('\\\\')) {
    throw Object.assign(new Error('مسیر شبکهٔ UNC بدون مجوز سازمانی مجاز نیست.'), {
      status: 403,
      public: true,
      code: 'unc_path_denied',
    })
  }
  const unified = s.replace(/\//g, '\\').replace(/\\+$/, '')
  const segments = unified.split('\\').filter(Boolean)
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]
    if (i === 0 && /^[A-Za-z]:$/.test(seg)) continue
    if (seg === '..') {
      throw Object.assign(new Error('عبور از ریشهٔ پوشه در مسیر ویندوز مجاز نیست.'), {
        status: 403,
        public: true,
        code: 'windows_path_traversal',
      })
    }
    if (WINDOWS_RESERVED_BASENAME_RE.test(seg)) {
      throw Object.assign(new Error(`نام فایل رزروشدهٔ سیستم‌عامل ویندوز مجاز نیست: ${seg}`), {
        status: 422,
        public: true,
        code: 'windows_reserved_device_name',
      })
    }
  }
  return unified
}

export function windowsPathToWslMount(winPath) {
  const clean = normalizeWindowsPath(winPath)
  const m = clean.match(/^([A-Za-z]):(?:\\(.*))?$/)
  if (!m) {
    fail(422, `مسیر ویندوز فاقد درایو معتبر برای تبدیل به WSL2 است: ${winPath}`)
  }
  const drive = m[1].toLowerCase()
  const rest = (m[2] || '').split('\\').filter(Boolean).join('/')
  return rest ? `/mnt/${drive}/${rest}` : `/mnt/${drive}`
}

export function detectCaseInsensitiveCollisions(paths = []) {
  const seen = new Map() // lowerFold -> original
  const collisions = []
  for (const p of paths) {
    const norm = String(p).normalize('NFC').replace(/\\/g, '/')
    const key = norm.toLowerCase()
    if (seen.has(key) && seen.get(key) !== norm) {
      collisions.push({ first: seen.get(key), second: norm })
    } else {
      seen.set(key, norm)
    }
  }
  return collisions
}

export function createWindowsRunnerBridge({
  runnerRegistry,
  runnerToken,
  allowedWindowsRoots = [],
  wslAvailableInitial = true,
  nativeExecutorFn = null, // async ({ cwdWin, command }) => { exitCode, stdout }
  wslExecutorFn = null, // async ({ cwdWsl, command }) => { exitCode, stdout }
}) {
  const allowedRootsLower = allowedWindowsRoots.map(r => normalizeWindowsPath(r).toLowerCase())
  let wslHealthy = Boolean(wslAvailableInitial)

  function getDeclaredCapabilities() {
    // Separate declaration of native vs WSL2 capabilities (`T060` acceptance: "قابلیت native جدا اعلام شود"):
    return {
      nativeCapabilities: ['git', 'windows_native', 'node', 'python'],
      wsl2Capabilities: wslHealthy ? ['wsl2', 'posix_shell', 'git', 'node', 'python'] : [],
      combinedCapabilities: wslHealthy
        ? ['git', 'windows_native', 'wsl2', 'posix_shell', 'node', 'python']
        : ['git', 'windows_native', 'node', 'python'],
      posixAssumedOnNative: false,
      wslHealthy,
    }
  }

  function assertWindowsFolderAllowed(folderWinPath) {
    const norm = normalizeWindowsPath(folderWinPath)
    const lower = norm.toLowerCase()
    const ok = allowedRootsLower.some(
      root => lower === root || lower.startsWith(root + '\\'),
    )
    if (!ok) {
      throw Object.assign(
        new Error(`دسترسی فایل در ویندوز برای مسیر (${norm}) مجاز نشده است.`),
        {
          status: 403,
          public: true,
          code: 'windows_acl_denied',
        },
      )
    }
    return norm
  }

  function setWslConnectionState(connected) {
    wslHealthy = Boolean(connected)
    const caps = getDeclaredCapabilities()
    runnerRegistry.heartbeat({
      runnerToken,
      capabilities: caps.combinedCapabilities,
      statusOverride: wslHealthy ? 'ready' : 'ready', // native stays ready while `wsl2` capability is withdrawn!
    })
    return caps
  }

  async function executeTask({
    backend = 'wsl2', // 'wsl2' | 'windows_native'
    folderWinPath,
    projectFiles = [],
    command,
    requiresPosix = false,
  }) {
    const safeWinPath = assertWindowsFolderAllowed(folderWinPath)

    const collisions = detectCaseInsensitiveCollisions(projectFiles)
    if (collisions.length > 0) {
      throw Object.assign(
        new Error(
          `برخورد نام فایل حساس به حروف بزرگ/کوچک در فایل‌سیستم ویندوز: ${collisions[0].first} و ${collisions[0].second}`,
        ),
        {
          status: 422,
          public: true,
          code: 'windows_case_collision',
        },
      )
    }

    if (backend === 'windows_native') {
      if (requiresPosix) {
        throw Object.assign(
          new Error('پشتیبانی POSIX روی محیط Windows Native مفروض نیست؛ از مسیر WSL2 یا سرور لینوکس استفاده کن.'),
          {
            status: 422,
            public: true,
            code: 'posix_unsupported_on_windows_native',
          },
        )
      }
      runnerRegistry.authorizeTaskClaim({
        runnerToken,
        requiredCapabilities: ['windows_native'],
      })
      if (typeof nativeExecutorFn === 'function') {
        return nativeExecutorFn({ cwdWin: safeWinPath, command })
      }
      return { ok: true, backend: 'windows_native', cwdWin: safeWinPath, exitCode: 0 }
    }

    // WSL2 Backend:
    if (!wslHealthy) {
      throw Object.assign(
        new Error('ارتباط با محیط WSL2 قطع شده است؛ کار بدون اجرای ناقص در Windows Native متوقف شد.'),
        {
          status: 503,
          public: true,
          code: 'wsl2_disconnected',
          retryable: true,
        },
      )
    }
    runnerRegistry.authorizeTaskClaim({
      runnerToken,
      requiredCapabilities: ['wsl2', 'posix_shell'],
    })
    const cwdWsl = windowsPathToWslMount(safeWinPath)
    if (typeof wslExecutorFn === 'function') {
      return wslExecutorFn({ cwdWsl, cwdWin: safeWinPath, command })
    }
    return { ok: true, backend: 'wsl2', cwdWin: safeWinPath, cwdWsl, exitCode: 0 }
  }

  return {
    getDeclaredCapabilities,
    assertWindowsFolderAllowed,
    setWslConnectionState,
    executeTask,
  }
}
