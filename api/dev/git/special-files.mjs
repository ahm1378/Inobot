// Versioned Special Git Object Policy: LFS, Submodule, Executable, Unicode, Rename, Symlink & Sparse Checkout (T041 · FR09 · A10).
//
// Invariants (contracts/accounts-git.md §Git #2 & tasks.md T041):
//   1. Parent repository read grant NEVER automatically grants access to a Git submodule!
//      If a submodule or LFS object is marked required (`requiredPaths` or `requireCompleteTree`)
//      and lacks an explicit grant in `authorizedSubmoduleUrls` / `lfsHydrated`, server independence
//      is CLOSED (`blocksServerIndependence: true`)!
//   2. Any unhydrated LFS pointer, skipped submodule, or sparse-checkout exclusion produces an
//      explicit coverage caveat so verification verdicts automatically downgrade to `qualified_pass`.
//   3. Supports Unicode / Persian filenames (NFC normalized), executable mode (`100755`), internal
//      symlinks, rename tracking (`R100 old -> new`), and sparse include filters.

import { posix } from 'node:path'

export const SPECIAL_GIT_POLICY_VERSION = 'git-special.v1'

function matchesSparseFilter(filePath, sparseIncludePaths = null) {
  if (!Array.isArray(sparseIncludePaths) || sparseIncludePaths.length === 0) return true
  const norm = filePath.normalize('NFC')
  return sparseIncludePaths.some(prefix => {
    const clean = String(prefix).replace(/^\/+|\/+$/g, '').normalize('NFC')
    return norm === clean || norm.startsWith(clean + posix.sep)
  })
}

export function parseGitNameStatusRenames(nameStatusOutput = '') {
  const changes = []
  for (const line of String(nameStatusOutput || '').split(/\r?\n/)) {
    if (!line.trim()) continue
    const parts = line.split('\t')
    const code = parts[0]
    if (code.startsWith('R') && parts.length >= 3) {
      changes.push({
        kind: 'renamed',
        similarity: Number(code.slice(1) || 100),
        fromPath: parts[1].normalize('NFC'),
        toPath: parts[2].normalize('NFC'),
      })
    } else if (parts.length >= 2) {
      const map = { A: 'added', M: 'modified', D: 'deleted' }
      changes.push({
        kind: map[code[0]] || 'modified',
        path: parts[1].normalize('NFC'),
      })
    }
  }
  return changes
}

export function inspectSpecialGitTree({
  checkoutResult,
  sparseIncludePaths = null,
  authorizedSubmodulePaths = new Set(),
  lfsHydrated = false,
  requiredPaths = [],
  requireCompleteTree = false,
}) {
  const requiredSet = new Set(requiredPaths.map(p => p.normalize('NFC')))
  const filteredFiles = new Map()
  const filteredEntries = []

  const report = {
    contractVersion: SPECIAL_GIT_POLICY_VERSION,
    baseSha: checkoutResult.baseSha,
    unicodePaths: [],
    executablePaths: [],
    symlinks: [],
    lfsPointers: [],
    submodules: [],
    sparseExcludedPaths: [],
    unauthorizedRequiredItems: [],
    incompleteCoverageReasons: [],
    blocksServerIndependence: false,
    completeCoverage: true,
  }

  for (const rawEntry of checkoutResult.entries || []) {
    const normPath = rawEntry.path.normalize('NFC')
    const hasNonAscii = /[^\x00-\x7f]/.test(normPath)
    if (hasNonAscii) report.unicodePaths.push(normPath)

    if (!matchesSparseFilter(normPath, sparseIncludePaths)) {
      report.sparseExcludedPaths.push(normPath)
      continue
    }

    if (rawEntry.mode === '100755' || rawEntry.kind === 'executable') {
      report.executablePaths.push(normPath)
    }

    if (rawEntry.kind === 'symlink') {
      report.symlinks.push({ path: normPath, target: rawEntry.linkTarget })
    }

    if (rawEntry.kind === 'submodule') {
      const authorized = authorizedSubmodulePaths.has(normPath)
      const isRequired =
        requireCompleteTree ||
        requiredSet.has(normPath) ||
        [...requiredSet].some(r => r.startsWith(normPath + '/'))
      report.submodules.push({
        path: normPath,
        commit: rawEntry.sha256,
        authorized,
        required: isRequired,
      })
      if (!authorized) {
        report.incompleteCoverageReasons.push(`زیرماژول فاقد مجوز جداگانه: ${normPath}`)
        if (isRequired) {
          report.unauthorizedRequiredItems.push({ kind: 'submodule', path: normPath })
        }
      }
      filteredEntries.push({ ...rawEntry, path: normPath })
      continue
    }

    if (rawEntry.kind === 'lfs_pointer') {
      const isRequired = requireCompleteTree || requiredSet.has(normPath)
      report.lfsPointers.push({
        path: normPath,
        lfsOid: rawEntry.lfsOid,
        lfsSize: rawEntry.lfsSize,
        hydrated: lfsHydrated,
        required: isRequired,
      })
      if (!lfsHydrated) {
        report.incompleteCoverageReasons.push(`فایل Git LFS دانلود نشده است: ${normPath}`)
        if (isRequired) {
          report.unauthorizedRequiredItems.push({ kind: 'lfs_pointer', path: normPath })
        }
      }
    }

    filteredEntries.push({ ...rawEntry, path: normPath })
    if (checkoutResult.files.has(rawEntry.path)) {
      filteredFiles.set(normPath, checkoutResult.files.get(rawEntry.path))
    }
  }

  if (report.sparseExcludedPaths.length > 0) {
    report.incompleteCoverageReasons.push(
      `حالت Sparse Checkout فعال است (${report.sparseExcludedPaths.length} مسیر خارج از دامنه)`,
    )
  }
  if ((checkoutResult.omittedCount || 0) > 0) {
    report.incompleteCoverageReasons.push(
      `${checkoutResult.omittedCount} فایل دودویی/حجیم یا خاص خارج از پوشش استاندارد قرار گرفت`,
    )
  }

  report.blocksServerIndependence = report.unauthorizedRequiredItems.length > 0
  report.completeCoverage =
    report.incompleteCoverageReasons.length === 0 && !report.blocksServerIndependence

  return {
    report,
    files: filteredFiles,
    entries: filteredEntries,
    effectiveOmittedCount:
      (checkoutResult.omittedCount || 0) + report.sparseExcludedPaths.length,
  }
}
