// Standard Setup & Test Discovery + Baseline Verification Recorder (T028 · FR13, FR14 · A04, A13).
//
// Discovers canonical `setupCommand` and `testCommand` from:
//   1. Explicit user directives (`userSetupCommand`, `userTestCommand`)
//   2. Project manifests (`package.json`, `pyproject.toml`, `pytest.ini`, `setup.cfg`, `Makefile`)
//   3. CI workflow definitions (`.github/workflows/*.yml` / `*.yaml`)
//
// Runs the baseline suite inside the disposable sandbox (`networkPolicy: 'offline'` for tests)
// and records exact `passed`, `failed`, `skipped`, `failingTests`, `exitCode`, and `envDigest`.

import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { executeBoundedCommand } from '../runtime/exec.mjs'
import { parseTestLogCounts } from './verdict.mjs'
import { parseSuiteSummary } from '../../repo-jobs.mjs'

function discoverFromCiWorkflows(workDir) {
  const wfDir = join(workDir, '.github', 'workflows')
  if (!existsSync(wfDir)) return { setupCommand: '', testCommand: '' }
  const files = readdirSync(wfDir)
    .filter(f => /\.ya?ml$/i.test(f))
    .sort()

  let setupCommand = ''
  let testCommand = ''
  for (const name of files) {
    const text = readFileSync(join(wfDir, name), 'utf8')
    for (const m of text.matchAll(/^\s*-\s*run:\s*(.+)$/gm)) {
      const cmd = m[1].trim().replace(/^["']|["']$/g, '')
      if (!setupCommand && /^(?:npm\s+(?:ci|install)|pnpm\s+install|yarn\s+install|pip\s+install)\b/.test(cmd)) {
        setupCommand = cmd
      }
      if (!testCommand && /^(?:npm\s+test|npm\s+run\s+test|pnpm\s+test|yarn\s+test|pytest\b|python3?\s+-m\s+(?:pytest|unittest))/.test(cmd)) {
        testCommand = cmd
      }
    }
  }
  return { setupCommand, testCommand }
}

export function discoverProjectCommands(
  workDir,
  { userSetupCommand = '', userTestCommand = '' } = {},
) {
  let setupCommand = String(userSetupCommand || '').trim()
  let testCommand = String(userTestCommand || '').trim()
  let source = userTestCommand ? 'user_directive' : 'manifest'

  const ci = discoverFromCiWorkflows(workDir)

  // Node.js `package.json`
  const pkgPath = join(workDir, 'package.json')
  if (existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'))
      const hasDeps =
        Object.keys(pkg.dependencies || {}).length > 0 ||
        Object.keys(pkg.devDependencies || {}).length > 0
      if (!setupCommand && hasDeps && !existsSync(join(workDir, 'node_modules'))) {
        setupCommand =
          ci.setupCommand ||
          (existsSync(join(workDir, 'package-lock.json')) ? 'npm ci' : 'npm install')
      }
      if (!testCommand) {
        if (pkg.scripts?.test && !pkg.scripts.test.includes('no test specified')) {
          // If scripts.test directly runs `node --test`, preserve tap/spec readability
          testCommand = pkg.scripts.test === 'node --test' ? 'node --test' : 'npm test'
          source = 'package.json'
        } else if (ci.testCommand) {
          testCommand = ci.testCommand
          source = 'github_workflow'
        } else {
          testCommand = 'node --test'
          source = 'node_default'
        }
      }
    } catch {}
  }

  // Python manifests (`pyproject.toml`, `pytest.ini`, `setup.cfg`, `requirements.txt`)
  const hasPyproject = existsSync(join(workDir, 'pyproject.toml'))
  const hasPytestIni = existsSync(join(workDir, 'pytest.ini'))
  const hasReqs = existsSync(join(workDir, 'requirements.txt'))
  if (!testCommand && (hasPyproject || hasPytestIni || hasReqs || existsSync(join(workDir, 'tests')))) {
    if (!setupCommand && hasReqs) {
      setupCommand = ci.setupCommand || 'python3 -m pip install -r requirements.txt'
    }
    if (ci.testCommand) {
      testCommand = ci.testCommand
      source = 'github_workflow'
    } else if (hasPytestIni || (hasPyproject && /pytest/i.test(readFileSync(join(workDir, 'pyproject.toml'), 'utf8')))) {
      testCommand = 'python3 -m pytest'
      source = 'pyproject'
    } else {
      testCommand = 'python3 -m unittest discover'
      source = 'python_unittest_default'
    }
  }

  // Makefile fallback
  if (!testCommand && existsSync(join(workDir, 'Makefile'))) {
    const mk = readFileSync(join(workDir, 'Makefile'), 'utf8')
    if (/^test:/m.test(mk)) {
      testCommand = 'make test'
      source = 'Makefile'
    }
  }

  return {
    setupCommand,
    testCommand,
    discoveredFrom: source,
  }
}

export function extractFailingTestIds(log = '') {
  const summary = parseSuiteSummary(log)
  if (summary?.ids?.size) return [...summary.ids]

  const ids = new Set()
  // Pytest `FAILED path::test_name`
  for (const m of String(log).matchAll(/^FAILED\s+([^\s]+)/gm)) ids.add(m[1])
  // Python unittest `FAIL: test_foo (tests.test_bar.TestBar.test_foo)`
  for (const m of String(log).matchAll(/^(?:FAIL|ERROR):\s+([^\r\n]+)/gm)) ids.add(m[1].trim())
  // Node `--test` `✖ test name (1.2ms)`
  for (const m of String(log).matchAll(/^✖\s+([^\r\n(]+)/gm)) {
    const label = m[1].trim()
    if (label && !label.startsWith('failing tests:')) ids.add(label)
  }
  return [...ids]
}

export async function discoverAndRunBaseline({
  sandbox,
  profileManager,
  ownerId,
  userSetupCommand = '',
  userTestCommand = '',
  setupTimeoutMs = 180_000,
  testTimeoutMs = 120_000,
}) {
  const discovered = discoverProjectCommands(sandbox.workDir, {
    userSetupCommand,
    userTestCommand,
  })
  const cachePlan = profileManager.prepareCacheForWorkspace(ownerId, sandbox)

  let setupResult = null
  if (discovered.setupCommand) {
    setupResult = await executeBoundedCommand({
      sandbox,
      command: discovered.setupCommand,
      env: cachePlan.installPlan.env,
      networkPolicy: 'allowlisted_registry',
      timeoutMs: setupTimeoutMs,
    })
  }

  let testResult = null
  let counts = { passed: 0, failed: 0, skipped: 0 }
  let failingTests = []

  if (discovered.testCommand && (!setupResult || setupResult.ok)) {
    testResult = await executeBoundedCommand({
      sandbox,
      command: discovered.testCommand,
      env: cachePlan.testPlan.env,
      networkPolicy: 'offline',
      timeoutMs: testTimeoutMs,
    })
    counts = parseTestLogCounts(testResult.combinedTail)
    failingTests = extractFailingTestIds(testResult.combinedTail)
  }

  return {
    discovered,
    runtimeProfile: cachePlan.profile,
    envDigest: cachePlan.profile.envDigest,
    setupResult,
    baselineTest: testResult
      ? {
          command: discovered.testCommand,
          ok: testResult.ok,
          exitCode: testResult.exitCode,
          durationMs: testResult.durationMs,
          counts,
          failingTests,
          logPath: testResult.logPath,
          logExcerpt: testResult.combinedTail.slice(-4000),
        }
      : null,
  }
}
