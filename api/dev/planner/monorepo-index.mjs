// Project-Isolated Incremental Monorepo Symbol, Import, Reference, Ownership & Related-Test Indexer (T081 · FR13, FR24 · A10, A25).
//
// Invariants (tasks.md T081):
//   1. Strictly partitioned by `(owner_id, project_id)` — querying symbols, references, or tests for
//      `project_A` NEVER returns any entry from `project_B` (even for the same user or same symbol name)!
//   2. Package-aware incremental indexing: tracks per-file SHA-256 content digest and package root
//      (`packages/<pkg>`, `apps/<app>`, `services/<svc>`, or `root`). Updating a file in `packages/billing`
//      re-parses ONLY `packages/billing` (`reindexedFiles`, `reindexedPackages: ['packages/billing']`),
//      leaving `packages/auth` untouched (`untouchedPackages`)!
//   3. Extracts exported symbols, imports, cross-file references, CODEOWNERS ownership rules, and
//      transitively affected test files (`*.test.*`, `*.spec.*`, `test_*`).

import { existsSync, readdirSync, readFileSync, lstatSync } from 'node:fs'
import { join, resolve, relative, sep, posix } from 'node:path'
import { createHash } from 'node:crypto'
import { fail } from '../../store.mjs'
import { migrateUp } from '../runs/schema.mjs'

const CODE_EXT_RE = /\.(?:m?js|cjs|tsx?|jsx?|py|go|rs|java|kt|cs)$/i
const TEST_FILE_RE = /(?:^|\/)(?:test_[^/]+\.py|[^/]+\.(?:test|spec)\.(?:m?js|cjs|tsx?|jsx?)|[^/]+_test\.(?:go|rs))$/i
const SKIP_DIRS = new Set(['.git', 'node_modules', 'dist', 'build', '.next', '__pycache__', 'target'])

function sha256Hex(buf) {
  return createHash('sha256').update(buf).digest('hex')
}

function detectPackageKey(relPosixPath) {
  const parts = relPosixPath.split('/')
  if (parts.length >= 2 && ['packages', 'apps', 'services', 'crates', 'libs'].includes(parts[0])) {
    return `${parts[0]}/${parts[1]}`
  }
  return 'root'
}

function parseCodeSymbolsAndImports(sourceText) {
  const exportsList = new Set()
  const importsList = new Set()
  const identifiers = new Set()

  // JS/TS exports: `export function foo`, `export const bar`, `export class Baz`
  for (const m of sourceText.matchAll(/\bexport\s+(?:async\s+)?(?:function|const|let|var|class|type|interface)\s+([A-Za-z_$][A-Za-z0-9_$]*)/g)) {
    exportsList.add(m[1])
  }
  // Python/Go/Rust top-level defs: `def foo(`, `func Foo(`, `pub fn foo(`
  for (const m of sourceText.matchAll(/^(?:def|func|pub\s+fn|pub\s+struct)\s+([A-Za-z_][A-Za-z0-9_]*)/gm)) {
    exportsList.add(m[1])
  }
  // JS/TS imports: `from '...'` or `import('...')`
  for (const m of sourceText.matchAll(/\bfrom\s+['"]([^'"]+)['"]|\bimport\(\s*['"]([^'"]+)['"]\s*\)/g)) {
    importsList.add(m[1] || m[2])
  }
  // Python imports: `from pkg.mod import x` or `import pkg`
  for (const m of sourceText.matchAll(/^\s*from\s+([A-Za-z0-9_.]+)\s+import/gm)) {
    importsList.add(m[1])
  }
  // Identifier tokens for cross-reference lookup:
  for (const m of sourceText.matchAll(/\b([A-Za-z_][A-Za-z0-9_]{2,})\b/g)) {
    identifiers.add(m[1])
  }

  return {
    exports: [...exportsList],
    imports: [...importsList],
    identifiers: [...identifiers],
  }
}

function parseCodeowners(rootDir) {
  const candidates = [
    join(rootDir, 'CODEOWNERS'),
    join(rootDir, '.github', 'CODEOWNERS'),
    join(rootDir, 'docs', 'CODEOWNERS'),
  ]
  const found = candidates.find(p => existsSync(p))
  if (!found) return []
  return readFileSync(found, 'utf8')
    .split(/\r?\n/)
    .map(l => l.trim())
    .filter(l => l && !l.startsWith('#'))
    .map(line => {
      const parts = line.split(/\s+/)
      const pattern = parts[0].replace(/^\//, '').replace(/\/\*?$/, '')
      const owners = parts.slice(1)
      return { pattern, owners }
    })
}

function resolveOwnersForPath(relPath, codeownerRules) {
  let matched = []
  for (const rule of codeownerRules) {
    if (!rule.pattern || rule.pattern === '*' || relPath === rule.pattern || relPath.startsWith(`${rule.pattern}/`)) {
      matched = rule.owners
    }
  }
  return matched
}

export function createMonorepoIndexer(store, { now = Date.now } = {}) {
  const { db, get, all, run } = store
  migrateUp(store, { now })

  db.exec(`
    CREATE TABLE IF NOT EXISTS dev_monorepo_files (
      owner_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      rel_path TEXT NOT NULL,
      package_key TEXT NOT NULL,
      content_sha256 TEXT NOT NULL,
      is_test INTEGER NOT NULL DEFAULT 0,
      exports_json TEXT NOT NULL,
      imports_json TEXT NOT NULL,
      identifiers_json TEXT NOT NULL,
      owners_json TEXT NOT NULL DEFAULT '[]',
      indexed_at INTEGER NOT NULL,
      PRIMARY KEY(owner_id, project_id, rel_path)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS dev_monorepo_pkg ON dev_monorepo_files(owner_id, project_id, package_key);
  `)

  function indexWorkspace({ actorUid, projectId, workspaceDir }) {
    if (!actorUid || !projectId || !workspaceDir) {
      fail(400, 'شناسهٔ کاربر، پروژه و مسیر مخزن برای نمایه‌سازی الزامی است.')
    }
    const absRoot = resolve(workspaceDir)
    if (!existsSync(absRoot)) fail(404, `مسیر مخزن یافت نشد: ${workspaceDir}`)

    const codeownerRules = parseCodeowners(absRoot)
    const existingRows = all(
      'SELECT rel_path, package_key, content_sha256 FROM dev_monorepo_files WHERE owner_id = ? AND project_id = ?',
      actorUid,
      projectId,
    )
    const prevByPath = new Map(existingRows.map(r => [r.rel_path, r]))
    const seenPaths = new Set()
    const reindexedFiles = []
    const reindexedPackages = new Set()
    const allPackages = new Set()

    function walk(dir) {
      const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))
      for (const d of entries) {
        if (SKIP_DIRS.has(d.name)) continue
        const full = join(dir, d.name)
        const st = lstatSync(full)
        if (st.isSymbolicLink()) continue
        if (st.isDirectory()) {
          walk(full)
          continue
        }
        if (!st.isFile() || !CODE_EXT_RE.test(d.name) || st.size > 1024 * 1024) continue

        const relPath = relative(absRoot, full).split(sep).join(posix.sep)
        seenPaths.add(relPath)
        const pkgKey = detectPackageKey(relPath)
        allPackages.add(pkgKey)

        const buf = readFileSync(full)
        const sha = sha256Hex(buf)
        const prev = prevByPath.get(relPath)
        if (prev && prev.content_sha256 === sha) {
          // Incremental skip: unchanged file is NOT re-parsed or rewritten!
          continue
        }

        const parsed = parseCodeSymbolsAndImports(buf.toString('utf8'))
        const owners = resolveOwnersForPath(relPath, codeownerRules)
        const isTest = TEST_FILE_RE.test(relPath) ? 1 : 0
        const ts = now()

        run(
          `INSERT INTO dev_monorepo_files(
             owner_id, project_id, rel_path, package_key, content_sha256, is_test,
             exports_json, imports_json, identifiers_json, owners_json, indexed_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(owner_id, project_id, rel_path) DO UPDATE SET
             package_key = excluded.package_key,
             content_sha256 = excluded.content_sha256,
             is_test = excluded.is_test,
             exports_json = excluded.exports_json,
             imports_json = excluded.imports_json,
             identifiers_json = excluded.identifiers_json,
             owners_json = excluded.owners_json,
             indexed_at = excluded.indexed_at`,
          actorUid,
          projectId,
          relPath,
          pkgKey,
          sha,
          isTest,
          JSON.stringify(parsed.exports),
          JSON.stringify(parsed.imports),
          JSON.stringify(parsed.identifiers),
          JSON.stringify(owners),
          ts,
        )
        reindexedFiles.push(relPath)
        reindexedPackages.add(pkgKey)
      }
    }

    walk(absRoot)

    // Purge deleted files strictly within `(actorUid, projectId)`:
    const deletedFiles = []
    for (const [oldPath, oldRow] of prevByPath.entries()) {
      if (!seenPaths.has(oldPath)) {
        run(
          'DELETE FROM dev_monorepo_files WHERE owner_id = ? AND project_id = ? AND rel_path = ?',
          actorUid,
          projectId,
          oldPath,
        )
        deletedFiles.push(oldPath)
        reindexedPackages.add(oldRow.package_key)
      }
    }

    const untouchedPackages = [...allPackages].filter(p => !reindexedPackages.has(p))
    return {
      projectId,
      totalIndexedFiles: seenPaths.size,
      reindexedFiles,
      deletedFiles,
      reindexedPackages: [...reindexedPackages],
      untouchedPackages,
    }
  }

  function findSymbol({ actorUid, projectId, symbolName }) {
    const rows = all(
      'SELECT * FROM dev_monorepo_files WHERE owner_id = ? AND project_id = ? ORDER BY rel_path ASC',
      actorUid,
      projectId,
    )
    const definitions = []
    const references = []
    for (const r of rows) {
      const exps = JSON.parse(r.exports_json || '[]')
      const ids = JSON.parse(r.identifiers_json || '[]')
      if (exps.includes(symbolName)) {
        definitions.push({
          projectId: r.project_id,
          path: r.rel_path,
          packageKey: r.package_key,
          owners: JSON.parse(r.owners_json || '[]'),
        })
      } else if (ids.includes(symbolName)) {
        references.push({
          projectId: r.project_id,
          path: r.rel_path,
          packageKey: r.package_key,
          isTest: Boolean(r.is_test),
        })
      }
    }
    return { symbolName, definitions, references }
  }

  function findRelatedTests({ actorUid, projectId, changedPaths = [] }) {
    const rows = all(
      'SELECT * FROM dev_monorepo_files WHERE owner_id = ? AND project_id = ? ORDER BY rel_path ASC',
      actorUid,
      projectId,
    )
    const changedSet = new Set(changedPaths)
    const affectedPackages = new Set()
    const exportedSymbolsFromChanged = new Set()

    for (const r of rows) {
      if (changedSet.has(r.rel_path)) {
        affectedPackages.add(r.package_key)
        for (const sym of JSON.parse(r.exports_json || '[]')) {
          exportedSymbolsFromChanged.add(sym)
        }
      }
    }

    const relatedTests = []
    for (const r of rows) {
      if (!r.is_test) continue
      const ids = new Set(JSON.parse(r.identifiers_json || '[]'))
      const samePkg = affectedPackages.has(r.package_key)
      const refsChangedSym = [...exportedSymbolsFromChanged].some(s => ids.has(s))
      if (samePkg || refsChangedSym) {
        relatedTests.push({
          path: r.rel_path,
          packageKey: r.package_key,
          reason: refsChangedSym ? 'references_changed_symbol' : 'same_package',
        })
      }
    }

    return {
      affectedPackages: [...affectedPackages],
      relatedTests,
    }
  }

  function getFileOwnership({ actorUid, projectId, relPath }) {
    const row = get(
      'SELECT owners_json, package_key FROM dev_monorepo_files WHERE owner_id = ? AND project_id = ? AND rel_path = ?',
      actorUid,
      projectId,
      relPath,
    )
    if (!row) return null
    return {
      path: relPath,
      packageKey: row.package_key,
      owners: JSON.parse(row.owners_json || '[]'),
    }
  }

  return {
    indexWorkspace,
    findSymbol,
    findRelatedTests,
    getFileOwnership,
  }
}
