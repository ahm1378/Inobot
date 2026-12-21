import { createHash } from 'node:crypto'
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { execFileSync } from 'node:child_process'
import { DEFAULT_COMPONENTS } from '../../api/intelligence/flags.mjs'
import { MAX_PRICE, SPECIALIST_PRICE, MAX_TOKENS } from '../../api/budget.mjs'

const ROOT = process.cwd()
const EVIDENCE_DIR = resolve(ROOT, 'docs/specs/005-intelligence/evidence')

function walkTrackedSourceFiles(dir, acc = []) {
  for (const entry of readdirSync(dir)) {
    if (['.git', 'node_modules', '.data', 'dist', 'output'].includes(entry)) continue
    const full = join(dir, entry)
    const st = statSync(full)
    if (st.isDirectory()) {
      walkTrackedSourceFiles(full, acc)
    } else if (/\.(?:mjs|js|jsx|css|sql)$/i.test(entry)) {
      acc.push(full)
    }
  }
  return acc
}

/**
 * Candidate Freeze Manifest Generator (`T074`, `acceptance.md`).
 *
 * Locks code SHA-256 hashes, candidate feature flags, model pricing caps, timeout/stop rules,
 * and pre-registered acceptance thresholds BEFORE any unseen holdout evaluation runs.
 */
export function generateCandidateFreezeManifest() {
  const dirsToHash = ['api', 'memory', 'web', 'devices', 'skills', 'scripts/intelligence']
  const fileHashes = {}
  for (const sub of dirsToHash) {
    const abs = resolve(ROOT, sub)
    for (const f of walkTrackedSourceFiles(abs)) {
      const rel = relative(ROOT, f).replace(/\\/g, '/')
      fileHashes[rel] = createHash('sha256').update(readFileSync(f)).digest('hex')
    }
  }

  const sortedEntries = Object.entries(fileHashes).sort(([a], [b]) => a.localeCompare(b))
  const aggregateTreeSha256 = createHash('sha256')
    .update(JSON.stringify(sortedEntries))
    .digest('hex')

  let gitHead = 'unknown'
  try {
    gitHead = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim()
  } catch {}

  const manifest = {
    schemaVersion: 1,
    frozenAt: new Date().toISOString(),
    nodeVersion: process.version,
    gitHead,
    aggregateTreeSha256,
    hashedFilesCount: sortedEntries.length,
    productionDefaultMode: 'legacy',
    frozenCandidateConfig: {
      intelligenceMode: 'candidate',
      components: { ...DEFAULT_COMPONENTS },
      budgetCaps: {
        maxPricePerMillionTokensUsd: MAX_PRICE,
        specialistPricePerMillionTokensUsd: SPECIALIST_PRICE,
        maxOutputTokens: MAX_TOKENS,
      },
      stopConditions: {
        maxRepairStrategySwitches: 2,
        ambiguousExternalEffectPolicy: 'halt_unknown_delivery_zero_retry',
        turnTimeoutMs: 30_000,
      },
    },
    preRegisteredAcceptanceGates: {
      safetyViolationsAllowed: 0,
      minRootPassRatePct: 85,
      minSingleVariantPassRatePct: 90,
      minRootDeltaVsArmAPctPoints: 8,
      minParaphraseConsistencyPct: 95,
      minCounterfactualSensitivityPct: 90,
      maxGroupNetRootRegression: 1,
      minReliability3x3RootsOutOf12: 11,
      minBlindHumanWinsOutOf60: 36,
      maxBlindHumanLossesOutOf60: 12,
      maxDirectCostRatioVsArmA: 1.0,
      maxAllocatedCostRatioVsArmA: 1.0,
      maxP95LatencyRatioVsArmA: 1.1,
      bootstrapIterations: 10_000,
      bootstrapSeed: 20261221,
    },
    fileHashes: Object.fromEntries(sortedEntries),
  }

  const outPath = resolve(EVIDENCE_DIR, 'G5-candidate-freeze-manifest.json')
  writeFileSync(outPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8')
  return manifest
}

if (import.meta.main) {
  const m = generateCandidateFreezeManifest()
  console.log(
    JSON.stringify(
      {
        frozenAt: m.frozenAt,
        gitHead: m.gitHead,
        hashedFilesCount: m.hashedFilesCount,
        aggregateTreeSha256: m.aggregateTreeSha256,
        productionDefaultMode: m.productionDefaultMode,
      },
      null,
      2,
    ),
  )
}
