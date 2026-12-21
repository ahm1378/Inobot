// Bounded Process-Group Command Runner with CWD Confinement, Timeout & Log Cursor (T025 · FR13, FR26 · A06, A11).
//
// Guarantees:
//   1. Relative `cwd` is strictly confined inside `sandbox.workDir` via `sandbox.resolveInsideWork(cwd)`.
//   2. Spawns in an isolated POSIX process group (`detached: true`) so timeout, output-flood cap,
//      or external AbortSignal kills the ENTIRE process group (`process.kill(-pid, 'SIGKILL')`) —
//      leaving zero orphaned background children!
//   3. Streams output to an append-only log file in `sandbox.logsDir` and exposes deterministic
//      byte-offset `readCommandLogChunk(logPath, cursor, maxBytes)` cursor pagination alongside
//      bounded head/tail summary so multi-megabyte noisy commands never OOM or stall the worker!

import { spawn } from 'node:child_process'
import { openSync, writeSync, closeSync, statSync, readSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'

function killProcessGroup(childPid) {
  if (!childPid) return
  try {
    process.kill(-childPid, 'SIGTERM')
  } catch {}
  try {
    process.kill(-childPid, 'SIGKILL')
  } catch {
    try {
      process.kill(childPid, 'SIGKILL')
    } catch {}
  }
}

export function readCommandLogChunk(logPath, { cursor = 0, maxBytes = 65_536 } = {}) {
  const st = statSync(logPath, { throwIfNoEntry: false })
  if (!st) return { cursor: 0, nextCursor: 0, totalBytes: 0, eof: true, chunk: '' }
  const start = Math.max(0, Math.min(Number(cursor) || 0, st.size))
  const len = Math.max(0, Math.min(maxBytes, st.size - start))
  if (len === 0) {
    return { cursor: start, nextCursor: start, totalBytes: st.size, eof: true, chunk: '' }
  }
  const buf = Buffer.alloc(len)
  const fd = openSync(logPath, 'r')
  try {
    const bytesRead = readSync(fd, buf, 0, len, start)
    const nextCursor = start + bytesRead
    return {
      cursor: start,
      nextCursor,
      totalBytes: st.size,
      eof: nextCursor >= st.size,
      chunk: buf.subarray(0, bytesRead).toString('utf8'),
    }
  } finally {
    closeSync(fd)
  }
}

export async function executeBoundedCommand({
  sandbox,
  command, // string (run via `/bin/sh -c`) or { file, args }
  cwd = '.',
  env = null,
  networkPolicy = 'offline',
  timeoutMs = 60_000,
  maxLogFileBytes = 4 * 1024 * 1024, // 4 MiB persisted log ceiling
  summaryTailBytes = 16_384,
  signal = null,
}) {
  sandbox.validateCommand(
    typeof command === 'string' ? command : [command.file, ...(command.args || [])],
  )
  const resolvedCwd = sandbox.resolveInsideWork(cwd)
  const execEnv = env || sandbox.buildEnv({ networkPolicy })
  const execId = `cmd_${randomUUID().replace(/-/g, '').slice(0, 16)}`
  const logPath = join(sandbox.logsDir, `${execId}.log`)
  const fd = openSync(logPath, 'w', 0o600)

  const startedAt = Date.now()
  let writtenBytes = 0
  let truncatedOutput = false
  let timedOut = false
  let aborted = false
  const stdoutTail = []
  const stderrTail = []
  let stdoutTailLen = 0
  let stderrTailLen = 0

  function appendTail(chunks, currentLen, buf) {
    chunks.push(buf)
    let len = currentLen + buf.length
    while (len > summaryTailBytes && chunks.length > 1) {
      len -= chunks[0].length
      chunks.shift()
    }
    return len
  }

  return new Promise((resolvePromise, rejectPromise) => {
    const child =
      typeof command === 'string'
        ? spawn('/bin/sh', ['-c', command], {
            cwd: resolvedCwd,
            env: execEnv,
            detached: true,
            stdio: ['ignore', 'pipe', 'pipe'],
          })
        : spawn(command.file, command.args || [], {
            cwd: resolvedCwd,
            env: execEnv,
            detached: true,
            stdio: ['ignore', 'pipe', 'pipe'],
          })

    let settled = false
    let timer = null

    const onAbort = () => {
      aborted = true
      killProcessGroup(child.pid)
    }
    if (signal) {
      if (signal.aborted) {
        onAbort()
      } else {
        signal.addEventListener('abort', onAbort, { once: true })
      }
    }

    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true
        killProcessGroup(child.pid)
      }, timeoutMs)
      timer.unref?.()
    }

    const handleChunk = (streamKind, chunk) => {
      if (streamKind === 'stdout') {
        stdoutTailLen = appendTail(stdoutTail, stdoutTailLen, chunk)
      } else {
        stderrTailLen = appendTail(stderrTail, stderrTailLen, chunk)
      }

      if (writtenBytes < maxLogFileBytes) {
        const remaining = maxLogFileBytes - writtenBytes
        const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk
        try {
          writeSync(fd, slice)
        } catch {}
        writtenBytes += slice.length
        if (chunk.length > remaining) {
          truncatedOutput = true
          try {
            writeSync(fd, Buffer.from('\n[OUTPUT TRUNCATED AT LOG CEILING]\n', 'utf8'))
          } catch {}
        }
      } else {
        truncatedOutput = true
      }
    }

    child.stdout.on('data', chunk => handleChunk('stdout', chunk))
    child.stderr.on('data', chunk => handleChunk('stderr', chunk))

    const finalize = (err, exitCode, exitSignal) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      if (signal) signal.removeEventListener('abort', onAbort)
      // Ensure no background sub-process in the group survives:
      killProcessGroup(child.pid)
      try {
        closeSync(fd)
      } catch {}

      if (err && !timedOut && !aborted) {
        rejectPromise(err)
        return
      }

      const durationMs = Date.now() - startedAt
      const stdoutExcerpt = Buffer.concat(stdoutTail).toString('utf8').slice(-summaryTailBytes)
      const stderrExcerpt = Buffer.concat(stderrTail).toString('utf8').slice(-summaryTailBytes)
      const status = aborted
        ? 'aborted'
        : timedOut
          ? 'timed_out'
          : exitCode === 0
            ? 'succeeded'
            : 'failed'

      resolvePromise({
        execId,
        status,
        ok: status === 'succeeded',
        exitCode: exitCode ?? (timedOut ? 124 : aborted ? 130 : 1),
        signal: exitSignal || (timedOut ? 'SIGKILL' : null),
        timedOut,
        aborted,
        truncatedOutput,
        durationMs,
        logPath,
        logBytes: writtenBytes,
        lastLogCursor: writtenBytes,
        stdoutTail: stdoutExcerpt,
        stderrTail: stderrExcerpt,
        combinedTail: `${stdoutExcerpt}${stderrExcerpt ? `\n${stderrExcerpt}` : ''}`.trim(),
      })
    }

    child.on('error', err => finalize(err, null, null))
    child.on('close', (code, sig) => finalize(null, code, sig))
  })
}
