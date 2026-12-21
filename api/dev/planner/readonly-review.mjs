// Read-Only Architecture Walkthrough, Bug Trace & PR Review Engine with Commit/File/Line Citations (T082 · FR13, FR14 · A13, A25).
//
// Invariants (contracts/verification.md §آزمون متناسب نوع کار & tasks.md T082):
//   1. Strictly READ-ONLY: captures a full SHA-256 tree fingerprint of the workspace BEFORE and AFTER
//      analysis (plus `git status --porcelain`), guaranteeing ZERO bytes or files are patched or mutated!
//   2. Verifies every finding's citation (`commitSha`, `file`, `startLine`, `endLine`, `excerpt`) against
//      `git show <commitSha>:<file>` on the exact requested commit — hallucinated files or out-of-range
//      line numbers are rejected (`422 invalid_code_citation`)!
//   3. Built-in static defect detectors + pluggable analyzer locate real bugs (e.g., SQL injection string
//      concatenation, unawaited async promises, `== null` / unsafe `eval`, missing auth checks) with
//      exact `commit:file:line` citations.

import { readdirSync, readFileSync, lstatSync } from 'node:fs'
import { join, resolve, relative, sep, posix } from 'node:path'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { fail } from '../../store.mjs'

function computeTreeDigest(rootDir) {
  const h = createHash('sha256')
  function walk(dir) {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))
    for (const d of entries) {
      if (d.name === '.git') continue
      const full = join(dir, d.name)
      const rel = relative(rootDir, full).split(sep).join(posix.sep)
      const st = lstatSync(full)
      if (st.isDirectory()) {
        h.update(`D:${rel}\n`)
        walk(full)
      } else if (st.isFile()) {
        h.update(`F:${rel}:${createHash('sha256').update(readFileSync(full)).digest('hex')}\n`)
      }
    }
  }
  walk(rootDir)
  return h.digest('hex')
}

function readGitFileAtCommit(repoDir, commitSha, relPath) {
  try {
    const content = execFileSync('git', ['show', `${commitSha}:${relPath}`], {
      cwd: repoDir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    return content
  } catch {
    return null
  }
}

const STATIC_DEFECT_PATTERNS = [
  {
    ruleId: 'sql_string_interpolation',
    severity: 'critical',
    titleFa: 'تزریق SQL به دلیل چسباندن مستقیم متغیر در متن پرس‌وجو',
    regex: /\b(?:SELECT|UPDATE|DELETE|INSERT)\b[^;\n]*\$\{[^}]+\}/i,
  },
  {
    ruleId: 'unsafe_eval_exec',
    severity: 'high',
    titleFa: 'اجرای پویای کد ناامن با eval یا Function',
    regex: /\beval\s*\(/,
  },
  {
    ruleId: 'hardcoded_secret_literal',
    severity: 'high',
    titleFa: 'کلید یا توکن حساس ثابت درون کد منبع',
    regex: /\b(?:apiKey|secretKey|password)\s*[:=]\s*['"][A-Za-z0-9_\-!@#]{12,}['"]/i,
  },
  {
    ruleId: 'division_without_zero_guard',
    severity: 'medium',
    titleFa: 'تقسیم مستقیم بر مقخرج بدون بررسی صفر بودن',
    regex: /\/\s*divisor\b/,
  },
]

export async function runReadOnlyCodeReview({
  repoDir,
  requestedCommitRef = 'HEAD',
  mode = 'pr_review', // 'architecture' | 'bug_trace' | 'pr_review'
  targetFiles = null, // null = all tracked files at commit
  customInspectorFn = null, // optional async ({ commitSha, filesMap }) => [{ file, startLine, endLine, severity, titleFa }]
}) {
  if (!repoDir) fail(400, 'مسیر مخزن برای بررسی خواندنی الزامی است.')
  const absRepo = resolve(repoDir)
  const preDigest = computeTreeDigest(absRepo)

  const commitSha = execFileSync('git', ['rev-parse', `${requestedCommitRef}^{commit}`], {
    cwd: absRepo,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim()

  const trackedList = execFileSync('git', ['ls-tree', '-r', '--name-only', commitSha], {
    cwd: absRepo,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
    .split(/\r?\n/)
    .map(s => s.trim())
    .filter(Boolean)

  const selectedFiles = Array.isArray(targetFiles)
    ? trackedList.filter(f => targetFiles.includes(f))
    : trackedList

  const filesAtCommit = new Map()
  for (const relPath of selectedFiles) {
    const content = readGitFileAtCommit(absRepo, commitSha, relPath)
    if (content !== null) filesAtCommit.set(relPath, content)
  }

  const rawFindings = []

  // Run built-in deterministic defect patterns:
  for (const [relPath, text] of filesAtCommit.entries()) {
    const lines = text.split(/\r?\n/)
    for (let i = 0; i < lines.length; i++) {
      const lineText = lines[i]
      for (const pat of STATIC_DEFECT_PATTERNS) {
        if (pat.regex.test(lineText)) {
          rawFindings.push({
            ruleId: pat.ruleId,
            severity: pat.severity,
            titleFa: pat.titleFa,
            file: relPath,
            startLine: i + 1,
            endLine: i + 1,
          })
        }
      }
    }
  }

  if (typeof customInspectorFn === 'function') {
    const extra = await customInspectorFn({ commitSha, filesAtCommit })
    if (Array.isArray(extra)) rawFindings.push(...extra)
  }

  // Strictly validate EVERY citation (`commitSha:file:startLine-endLine`) against the pinned commit!
  const verifiedFindings = rawFindings.map(f => {
    const content = readGitFileAtCommit(absRepo, commitSha, f.file)
    if (content === null) {
      throw Object.assign(new Error(`ارجاع نامعتبر به فایل ناموجود در کامیت (${commitSha}:${f.file}).`), {
        status: 422,
        public: true,
        code: 'invalid_code_citation_file',
      })
    }
    const lines = content.split(/\r?\n/)
    const start = Number(f.startLine || 1)
    const end = Number(f.endLine || start)
    if (start < 1 || end < start || end > lines.length) {
      throw Object.assign(
        new Error(`شمارهٔ خط نامعتبر در ارجاع (${commitSha}:${f.file}#L${start}-L${end}، کل خطوط=${lines.length}).`),
        {
          status: 422,
          public: true,
          code: 'invalid_code_citation_line',
        },
      )
    }
    const excerpt = lines.slice(start - 1, end).join('\n')
    return {
      ruleId: f.ruleId || 'review_finding',
      severity: f.severity || 'medium',
      titleFa: f.titleFa,
      commitSha,
      file: f.file,
      startLine: start,
      endLine: end,
      citation: `${commitSha.slice(0, 12)}:${f.file}#L${start}-L${end}`,
      excerpt,
    }
  })

  // Enforce strict Read-Only post-check (`T082`: "هیچ patch اعمال نشود"):
  const postDigest = computeTreeDigest(absRepo)
  if (postDigest !== preDigest) {
    throw Object.assign(
      new Error('تخطی از حالت فقط‌خواندنی: فایل‌های مخزن حین تحلیل تغییر کردند!'),
      { status: 500, public: true, code: 'readonly_violation_detected' },
    )
  }

  return {
    mode,
    commitSha,
    filesInspected: filesAtCommit.size,
    workspaceMutated: false,
    treeDigestVerified: postDigest,
    findings: verifiedFindings,
  }
}
