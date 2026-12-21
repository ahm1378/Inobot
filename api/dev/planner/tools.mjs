// Hash-Guarded Repository Exploration & Patch Tools (T029 · FR13, FR14 · A13).
//
// Provides structured tools for multi-directory repositories (`contracts/verification.md` §3):
//   - `tree`: bounded directory/file listing with byte sizes
//   - `search`: fast literal or regex search across subtrees with file:line excerpts
//   - `readRange`: reads `[startLine, endLine]` and returns the file's current SHA-256 `fileSha256`
//   - `writeFile`: creates or updates a file, conditioned on `expectedSha256` (`409 stale_file_hash` if changed!)
//   - `applyPatch`: applies one or more exact block replacements atomically, conditioned on `expectedSha256`
//     and protecting pre-existing baseline test files unless explicitly unlocked in `mutableTestPaths`!

import {
  readdirSync,
  lstatSync,
  readFileSync,
  writeFileSync,
  mkdirSync,
  existsSync,
} from 'node:fs'
import { join, relative, dirname, sep, posix } from 'node:path'
import { createHash } from 'node:crypto'
import { fail } from '../../store.mjs'

const IGNORED_DIRS = new Set(['.git', 'node_modules', '.venv', '__pycache__', '.pytest_cache', 'dist', '.next'])

function sha256Hex(bufOrStr) {
  return createHash('sha256').update(bufOrStr).digest('hex')
}

function staleHashError(relPath, expected, actual) {
  throw Object.assign(
    new Error(`فایل ${relPath} از زمان خواندن تغییر کرده است (انتظار ${expected}، فعلی ${actual}). ابتدا نسخهٔ جدید را بخوان.`),
    {
      status: 409,
      public: true,
      code: 'stale_file_hash',
      retryable: true,
      details: { path: relPath, expected, actual },
    },
  )
}

export function createWorkspaceTools(
  sandbox,
  { protectedTestPaths = new Set(), mutableNewTestPaths = new Set() } = {},
) {
  function assertMutablePath(relPath) {
    const norm = relPath.replace(/\\/g, '/').replace(/^\.\//, '')
    if (protectedTestPaths.has(norm) && !mutableNewTestPaths.has(norm)) {
      throw Object.assign(
        new Error(`ویرایش فایل آزمون قدیمی (${norm}) برای سبز کردن نتیجه مجاز نیست.`),
        {
          status: 403,
          public: true,
          code: 'protected_test_file',
        },
      )
    }
    return norm
  }

  function tree({ subdir = '.', maxDepth = 4, maxEntries = 300 } = {}) {
    const startDir = sandbox.resolveInsideWork(subdir)
    const entries = []
    let truncated = false

    function walk(dir, depth) {
      if (depth > maxDepth || truncated) return
      for (const name of readdirSync(dir).sort()) {
        if (IGNORED_DIRS.has(name)) continue
        if (entries.length >= maxEntries) {
          truncated = true
          return
        }
        const abs = join(dir, name)
        const rel = relative(sandbox.workDir, abs).split(sep).join(posix.sep)
        const st = lstatSync(abs)
        if (st.isDirectory()) {
          entries.push({ path: rel + '/', kind: 'dir', size: 0 })
          walk(abs, depth + 1)
        } else if (st.isFile()) {
          entries.push({ path: rel, kind: 'file', size: st.size })
        }
      }
    }

    if (existsSync(startDir)) walk(startDir, 1)
    return { subdir, entries, truncated }
  }

  function search({ query, isRegex = false, subdir = '.', maxMatches = 50 } = {}) {
    if (!query || typeof query !== 'string') fail(400, 'عبارت جست‌وجو الزامی است.')
    const startDir = sandbox.resolveInsideWork(subdir)
    const matcher = isRegex ? new RegExp(query, 'i') : null
    const needleLower = query.toLowerCase()
    const matches = []

    function walk(dir) {
      if (matches.length >= maxMatches) return
      for (const name of readdirSync(dir).sort()) {
        if (IGNORED_DIRS.has(name)) continue
        if (matches.length >= maxMatches) return
        const abs = join(dir, name)
        const st = lstatSync(abs)
        if (st.isDirectory()) {
          walk(abs)
        } else if (st.isFile() && st.size <= 1024 * 1024) {
          const buf = readFileSync(abs)
          if (buf.includes(0)) continue
          const lines = buf.toString('utf8').split(/\r?\n/)
          const rel = relative(sandbox.workDir, abs).split(sep).join(posix.sep)
          for (let i = 0; i < lines.length; i++) {
            const hit = matcher ? matcher.test(lines[i]) : lines[i].toLowerCase().includes(needleLower)
            if (hit) {
              matches.push({
                path: rel,
                line: i + 1,
                preview: lines[i].slice(0, 240),
              })
              if (matches.length >= maxMatches) return
            }
          }
        }
      }
    }

    if (existsSync(startDir)) walk(startDir)
    return { query, count: matches.length, matches }
  }

  function readRange({ path: relPath, startLine = 1, endLine = 200 }) {
    if (!relPath) fail(400, 'مسیر فایل برای خواندن الزامی است.')
    const abs = sandbox.resolveInsideWork(relPath)
    if (!existsSync(abs)) {
      throw Object.assign(new Error(`فایل پیدا نشد: ${relPath}`), {
        status: 404,
        public: true,
        code: 'file_not_found',
      })
    }
    const buf = readFileSync(abs)
    const fileSha256 = sha256Hex(buf)
    const allLines = buf.toString('utf8').split('\n')
    const s = Math.max(1, Number(startLine) || 1)
    const e = Math.min(allLines.length, Math.max(s, Number(endLine) || s + 199))
    const slice = allLines.slice(s - 1, e)
    return {
      path: relPath.replace(/\\/g, '/').replace(/^\.\//, ''),
      fileSha256,
      totalLines: allLines.length,
      startLine: s,
      endLine: e,
      content: slice.join('\n'),
    }
  }

  function writeFile({ path: relPath, content, expectedSha256 = null, createOnly = false }) {
    if (!relPath || typeof content !== 'string') fail(400, 'مسیر و محتوای فایل الزامی است.')
    const norm = assertMutablePath(relPath)
    const abs = sandbox.resolveInsideWork(norm)
    const exists = existsSync(abs)

    if (createOnly && exists) {
      throw Object.assign(new Error(`فایل از قبل وجود دارد: ${norm}`), {
        status: 409,
        public: true,
        code: 'file_already_exists',
      })
    }
    if (exists) {
      const currentSha = sha256Hex(readFileSync(abs))
      if (!expectedSha256 || expectedSha256 !== currentSha) {
        staleHashError(norm, expectedSha256 || '(missing)', currentSha)
      }
    } else if (expectedSha256) {
      staleHashError(norm, expectedSha256, '(nonexistent)')
    }

    mkdirSync(dirname(abs), { recursive: true, mode: 0o700 })
    const buf = Buffer.from(content, 'utf8')
    writeFileSync(abs, buf, { mode: 0o644 })
    const newSha256 = sha256Hex(buf)
    return { path: norm, previousExisted: exists, fileSha256: newSha256, bytes: buf.length }
  }

  function applyPatch({ path: relPath, expectedSha256, edits = [] }) {
    if (!relPath || !expectedSha256 || !Array.isArray(edits) || edits.length === 0) {
      fail(400, 'مسیر فایل، expectedSha256 و فهرست تغییرات الزامی است.')
    }
    const norm = assertMutablePath(relPath)
    const abs = sandbox.resolveInsideWork(norm)
    if (!existsSync(abs)) {
      throw Object.assign(new Error(`فایل هدف برای Patch پیدا نشد: ${norm}`), {
        status: 404,
        public: true,
        code: 'file_not_found',
      })
    }

    const currentBuf = readFileSync(abs)
    const currentSha = sha256Hex(currentBuf)
    if (currentSha !== expectedSha256) {
      staleHashError(norm, expectedSha256, currentSha)
    }

    let working = currentBuf.toString('utf8')
    for (const edit of edits) {
      const before = String(edit.before ?? '')
      const after = String(edit.after ?? '')
      if (!before) fail(422, 'بخش before در ویرایش نمی‌تواند خالی باشد.')
      const idx = working.indexOf(before)
      if (idx === -1) {
        throw Object.assign(
          new Error(`بخش مورد نظر در فایل ${norm} پیدا نشد.`),
          { status: 422, public: true, code: 'hunk_not_found' },
        )
      }
      if (working.indexOf(before, idx + before.length) !== -1) {
        throw Object.assign(
          new Error(`بخش مورد نظر در فایل ${norm} بیش از یک بار تکرار شده؛ خطوط اطراف را اضافه کن.`),
          { status: 422, public: true, code: 'ambiguous_hunk' },
        )
      }
      working = working.slice(0, idx) + after + working.slice(idx + before.length)
    }

    const outBuf = Buffer.from(working, 'utf8')
    writeFileSync(abs, outBuf, { mode: 0o644 })
    return {
      path: norm,
      previousSha256: currentSha,
      fileSha256: sha256Hex(outBuf),
      editsApplied: edits.length,
    }
  }

  return {
    tree,
    search,
    readRange,
    writeFile,
    applyPatch,
  }
}
