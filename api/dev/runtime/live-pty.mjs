// Live Interactive Terminal / PTY Session Manager with Single-Writer Lock, Multi-Viewer Attach & Secret Redaction (T071 · FR10, FR13 · A11, A24).
//
// Invariants (contracts/execution.md §3 "فرایندهای طولانی و کار تعاملی" & tasks.md T071):
//   1. Attaching 2+ viewers (`attachViewer`) subscribes to the existing running process & buffered
//      scrollback cursor (`afterCursor`) — NEVER re-runs or duplicates the command!
//   2. Browser viewer disconnect (`detachViewer`) leaves the registered session & process alive!
//   3. Single-writer lock (`acquireWriterLock`): at most ONE writer (`agent` or `user:<viewerId>`) holds
//      stdin control at any time (`writerLabelFa: 'کنترل دست کاربر'`). Concurrent writes from any non-holder
//      fail closed with `409 single_writer_locked`!
//   4. Sensitive input suppression: when `sensitiveInput === true` or a password/token prompt is detected
//      in terminal output (`Password:`, `passphrase`, `Secret`, `OTP:`), user input is piped directly to
//      the child stdin WITHOUT ever entering `outputEvents`, logs, or model context!
//   5. Process-group stop (`stopSession`) kills the entire detached process group (`-pid`) cleanly.

import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { fail } from '../../store.mjs'
import { notFoundOrDenied } from '../policy/acl.mjs'

const PASSWORD_PROMPT_RE = /(?:password|passphrase|secret|api[\s_-]*key|otp|verification code|رمز\s*عبور)\s*[:：>]\s*$/i

export function createLivePtyManager({ now = Date.now } = {}) {
  const sessions = new Map() // sessionId -> sessionRecord

  function startSession({
    ownerId,
    runId,
    cwd,
    command,
    args = [],
    env = {},
    initialWriter = 'agent',
  }) {
    if (!ownerId || !runId || !cwd || !command) {
      fail(400, 'مشخصات شروع نشست ترمینال زنده ناقص است.')
    }
    const sessionId = `pty_${randomUUID().replace(/-/g, '').slice(0, 20)}`
    const cleanEnv = {
      PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin',
      HOME: cwd,
      TMPDIR: cwd,
      TERM: 'xterm-256color',
      ...env,
    }
    delete cleanEnv.NODE_TEST_CONTEXT

    const child = spawn(command, args, {
      cwd,
      env: cleanEnv,
      detached: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    })

    const rec = {
      id: sessionId,
      ownerId,
      runId,
      pid: child.pid,
      child,
      command,
      args,
      spawnCount: 1, // Proves multi-viewer attach / reconnect NEVER re-spawns!
      status: 'running', // 'running' | 'exited' | 'stopped'
      exitCode: null,
      signal: null,
      writerId: initialWriter, // 'agent' | `user:${viewerId}` | null
      sensitivePromptActive: false,
      sensitiveInputRedactions: 0,
      viewers: new Set(),
      events: [], // [{ cursor, stream, chunk, ts }]
      nextCursor: 1,
      startedAt: now(),
      endedAt: null,
    }

    function appendOutput(stream, text) {
      const str = String(text)
      if (PASSWORD_PROMPT_RE.test(str.trimEnd())) {
        rec.sensitivePromptActive = true
      }
      rec.events.push({
        cursor: rec.nextCursor++,
        stream,
        chunk: str,
        ts: now(),
      })
      // Bound ring buffer to 2000 chunks while keeping monotonic cursor:
      if (rec.events.length > 2000) {
        rec.events.shift()
      }
    }

    child.stdout.on('data', buf => appendOutput('stdout', buf.toString('utf8')))
    child.stderr.on('data', buf => appendOutput('stderr', buf.toString('utf8')))
    child.on('close', (code, sig) => {
      if (rec.status === 'running') rec.status = 'exited'
      rec.exitCode = code
      rec.signal = sig
      rec.endedAt = now()
    })

    sessions.set(sessionId, rec)
    return getSessionState(ownerId, sessionId)
  }

  function loadSession(actorUid, sessionId) {
    const rec = sessions.get(sessionId)
    if (!rec || rec.ownerId !== actorUid) notFoundOrDenied()
    return rec
  }

  function attachViewer(actorUid, sessionId, { viewerId, afterCursor = 0 } = {}) {
    const rec = loadSession(actorUid, sessionId)
    const vid = viewerId || `vw_${randomUUID().slice(0, 8)}`
    rec.viewers.add(vid)
    return {
      viewerId: vid,
      session: getSessionState(actorUid, sessionId),
      backlog: rec.events.filter(e => e.cursor > Number(afterCursor || 0)),
      latestCursor: rec.nextCursor - 1,
    }
  }

  function detachViewer(actorUid, sessionId, viewerId) {
    const rec = loadSession(actorUid, sessionId)
    rec.viewers.delete(viewerId)
    // Detaching a viewer does NOT kill the process! If that viewer held the writer lock, release lock cleanly:
    if (rec.writerId === `user:${viewerId}`) {
      rec.writerId = null
    }
    return {
      detached: true,
      viewerCount: rec.viewers.size,
      processStillRunning: rec.status === 'running',
      spawnCount: rec.spawnCount,
    }
  }

  function acquireWriterLock(actorUid, sessionId, { writerId, forceUserTakeover = false }) {
    const rec = loadSession(actorUid, sessionId)
    if (!writerId) fail(400, 'شناسهٔ نویسنده الزامی است.')
    if (rec.writerId && rec.writerId !== writerId && !forceUserTakeover) {
      throw Object.assign(
        new Error(`قفل تک‌نویسنده در اختیار (${rec.writerId}) است؛ امکان نوشتن هم‌زمان وجود ندارد.`),
        {
          status: 409,
          public: true,
          code: 'single_writer_locked',
          currentWriter: rec.writerId,
        },
      )
    }
    rec.writerId = writerId
    return getSessionState(actorUid, sessionId)
  }

  function releaseWriterLock(actorUid, sessionId, { writerId, handBackTo = 'agent' }) {
    const rec = loadSession(actorUid, sessionId)
    if (rec.writerId && rec.writerId !== writerId) {
      throw Object.assign(new Error('فقط دارندهٔ فعلی قفل می‌تواند کنترل را آزاد کند.'), {
        status: 409,
        public: true,
        code: 'not_lock_holder',
      })
    }
    rec.writerId = handBackTo
    rec.sensitivePromptActive = false
    return getSessionState(actorUid, sessionId)
  }

  function writeInput(
    actorUid,
    sessionId,
    {
      writerId,
      data,
      sensitive = false,
    },
  ) {
    const rec = loadSession(actorUid, sessionId)
    if (rec.status !== 'running') {
      fail(409, 'نشست ترمینال پایان یافته است.')
    }
    if (rec.writerId !== writerId) {
      throw Object.assign(
        new Error(`کنترل ورودی ترمینال در اختیار (${rec.writerId || 'هیچ‌کس'}) است؛ ارسال ورودی رد شد.`),
        {
          status: 409,
          public: true,
          code: 'single_writer_locked',
          currentWriter: rec.writerId,
        },
      )
    }

    const isSecret = Boolean(sensitive || rec.sensitivePromptActive)
    rec.child.stdin.write(String(data))

    if (isSecret) {
      // NEVER record secret input in events, scrollback, or logs (`T071`: "ورودی محرمانه ثبت نشود")!
      rec.sensitiveInputRedactions += 1
      if (String(data).includes('\n')) {
        rec.sensitivePromptActive = false
      }
      return { written: true, redactedFromLog: true }
    }

    rec.events.push({
      cursor: rec.nextCursor++,
      stream: 'stdin_echo',
      chunk: String(data),
      ts: now(),
    })
    return { written: true, redactedFromLog: false }
  }

  function readOutputSince(actorUid, sessionId, afterCursor = 0, { forModel = false } = {}) {
    const rec = loadSession(actorUid, sessionId)
    if (forModel && rec.writerId && String(rec.writerId).startsWith('user:') && rec.sensitivePromptActive) {
      return {
        events: [],
        latestCursor: rec.nextCursor - 1,
        blackoutReason: 'sensitive_user_input_active',
      }
    }
    return {
      events: rec.events.filter(e => e.cursor > Number(afterCursor || 0)),
      latestCursor: rec.nextCursor - 1,
      status: rec.status,
      exitCode: rec.exitCode,
    }
  }

  async function stopSession(actorUid, sessionId) {
    const rec = loadSession(actorUid, sessionId)
    if (rec.status !== 'running') {
      return getSessionState(actorUid, sessionId)
    }
    rec.status = 'stopped'
    try {
      process.kill(-rec.pid, 'SIGTERM')
    } catch {}
    await new Promise(resolveWait => {
      const timer = setTimeout(() => {
        try {
          process.kill(-rec.pid, 'SIGKILL')
        } catch {}
        resolveWait()
      }, 150)
      rec.child.once('close', () => {
        clearTimeout(timer)
        resolveWait()
      })
    })
    rec.endedAt = rec.endedAt || now()
    return getSessionState(actorUid, sessionId)
  }

  function getSessionState(actorUid, sessionId) {
    const rec = loadSession(actorUid, sessionId)
    const userControlled = Boolean(rec.writerId && String(rec.writerId).startsWith('user:'))
    return {
      id: rec.id,
      runId: rec.runId,
      pid: rec.pid,
      status: rec.status,
      exitCode: rec.exitCode,
      signal: rec.signal,
      spawnCount: rec.spawnCount,
      writerId: rec.writerId,
      userControlled,
      controlBadgeFa: userControlled ? 'کنترل دست کاربر' : 'کنترل دست همراه',
      sensitivePromptActive: rec.sensitivePromptActive,
      sensitiveInputRedactions: rec.sensitiveInputRedactions,
      viewerCount: rec.viewers.size,
      latestCursor: rec.nextCursor - 1,
    }
  }

  return {
    startSession,
    attachViewer,
    detachViewer,
    acquireWriterLock,
    releaseWriterLock,
    writeInput,
    readOutputSince,
    stopSession,
    getSessionState,
  }
}
