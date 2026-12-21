// Refactor, Public API Change, Dependency Upgrade & Multi-Version Consumer Compatibility Matrix (T083 · FR13, FR14 · A13, A25).
//
// Invariants (contracts/verification.md §آزمون متناسب نوع کار & tasks.md T083):
//   1. Extracts exported API signatures before vs after refactor/dependency upgrade and identifies
//      removed/renamed exports or changed required parameter arity.
//   2. Executes a multi-consumer compatibility matrix (`consumers`: e.g., `legacy_v1_client`,
//      `current_v2_client`) against the candidate code in clean subprocesses (stripping `NODE_TEST_CONTEXT`).
//   3. If ANY existing consumer breaks or any exported signature is removed/narrowed, explicitly sets
//      `hasBreakingChange = true` with detailed `breakingChanges` & `consumerResults` so silent
//      breaking changes can NEVER ship unannounced!

import { spawnSync } from 'node:child_process'
import { fail } from '../../store.mjs'

export function extractJsExportSignatures(sourceCode) {
  const sigs = new Map() // symbolName -> { kind, minRequiredArgs }
  const src = String(sourceCode || '')

  // Match `export function foo(a, b = 1)` or `export async function foo(a, b)`
  for (const m of src.matchAll(/\bexport\s+(?:async\s+)?function\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*\(([^)]*)\)/g)) {
    const name = m[1]
    const rawParams = m[2]
      .split(',')
      .map(p => p.trim())
      .filter(Boolean)
    const minRequiredArgs = rawParams.filter(p => !p.includes('=') && !p.startsWith('...')).length
    sigs.set(name, { kind: 'function', minRequiredArgs, rawArity: rawParams.length })
  }

  // Match `export const foo = ...` / `export class Foo`
  for (const m of src.matchAll(/\bexport\s+(const|let|class)\s+([A-Za-z_$][A-Za-z0-9_$]*)/g)) {
    if (!sigs.has(m[2])) {
      sigs.set(m[2], { kind: m[1], minRequiredArgs: 0, rawArity: 0 })
    }
  }
  return sigs
}

export function diffPublicApiSignatures(beforeSource, afterSource) {
  const beforeMap = extractJsExportSignatures(beforeSource)
  const afterMap = extractJsExportSignatures(afterSource)
  const breakingChanges = []
  const additions = []

  for (const [name, beforeInfo] of beforeMap.entries()) {
    const afterInfo = afterMap.get(name)
    if (!afterInfo) {
      breakingChanges.push({
        symbol: name,
        reason: 'removed_public_export',
        detailFa: `نماد عمومی «${name}» حذف یا تغییر نام داده شده است.`,
      })
      continue
    }
    if (afterInfo.minRequiredArgs > beforeInfo.minRequiredArgs) {
      breakingChanges.push({
        symbol: name,
        reason: 'increased_required_parameters',
        beforeRequired: beforeInfo.minRequiredArgs,
        afterRequired: afterInfo.minRequiredArgs,
        detailFa: `تعداد آرگومان‌های اجباری تابع «${name}» از ${beforeInfo.minRequiredArgs} به ${afterInfo.minRequiredArgs} افزایش یافته است.`,
      })
    }
  }

  for (const name of afterMap.keys()) {
    if (!beforeMap.has(name)) additions.push(name)
  }

  return {
    breakingChanges,
    additions,
    isBackwardCompatibleApi: breakingChanges.length === 0,
  }
}

export function executeConsumerCompatibilityMatrix({
  workspaceDir,
  beforeApiSource = '',
  afterApiSource = '',
  dependencyUpgrades = [], // [{ pkg, fromVersion, toVersion }]
  consumers = [], // [{ id, label, versionTarget, testCommand }]
}) {
  if (!workspaceDir) fail(400, 'مسیر محیط اجرای ماتریس سازگاری الزامی است.')
  const apiDiff = diffPublicApiSignatures(beforeApiSource, afterApiSource)
  const consumerResults = []

  const cleanEnv = {
    PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin',
    HOME: workspaceDir,
    TMPDIR: workspaceDir,
  }

  for (const consumer of consumers) {
    const res = spawnSync('/bin/sh', ['-c', consumer.testCommand], {
      cwd: workspaceDir,
      env: cleanEnv,
      encoding: 'utf8',
    })
    const passed = res.status === 0
    consumerResults.push({
      id: consumer.id,
      label: consumer.label || consumer.id,
      versionTarget: consumer.versionTarget || 'legacy',
      passed,
      exitCode: res.status,
      output: `${res.stdout || ''}\n${res.stderr || ''}`.trim().slice(0, 1200),
    })
  }

  const brokenConsumers = consumerResults.filter(c => !c.passed)
  const allBreaking = [
    ...apiDiff.breakingChanges,
    ...brokenConsumers.map(c => ({
      symbol: `consumer:${c.id}`,
      reason: 'legacy_consumer_test_failed',
      detailFa: `مصرف‌کنندهٔ «${c.label}» (${c.versionTarget}) پس از تغییر شکست خورد.`,
    })),
  ]

  const hasBreakingChange = allBreaking.length > 0
  return {
    hasBreakingChange,
    backwardCompatible: !hasBreakingChange,
    breakingChanges: allBreaking,
    addedExports: apiDiff.additions,
    dependencyUpgrades,
    consumerResults,
    summaryFa: hasBreakingChange
      ? `هشدار Breaking Change: ${allBreaking.length} ناسازگاری در API یا مصرف‌کنندگان قدیمی شناسایی شد.`
      : `سازگاری کامل با هر ${consumerResults.length} مصرف‌کننده تأیید شد.`,
  }
}
