// Node & Python Runtime Profiles + Lockfile-Versioned Dependency Cache (T023 · FR13 · A11).
//
// Guarantees:
//   1. Computes a deterministic `cacheKey` from:
//        (profileVersion, platform, arch, runtimeKind, lockfileKind, lockfileSha256)
//      Changing a single dependency or lockfile byte produces a brand-new `cacheKey` and isolated
//      cache directory (`<cacheRoot>/<ownerHash>/<cacheKey>`).
//   2. Strictly separates dependency installation (`networkPolicy: 'allowlisted_registry'`)
//      from test/verification execution (`networkPolicy: 'offline'`).

import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

export const RUNTIME_PROFILE_VERSION = 'g1.v1'

const NODE_LOCKFILES = ['package-lock.json', 'npm-shrinkwrap.json', 'pnpm-lock.yaml', 'yarn.lock']
const PYTHON_LOCKFILES = ['uv.lock', 'poetry.lock', 'Pipfile.lock', 'requirements.txt', 'pyproject.toml', 'setup.cfg', 'setup.py']

function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex')
}

export function detectRuntimeProfile(workDir) {
  const root = resolve(workDir)
  const hasNode = existsSync(join(root, 'package.json'))
  const hasPython = PYTHON_LOCKFILES.some(name => existsSync(join(root, name)))

  const nodeLock = NODE_LOCKFILES.find(name => existsSync(join(root, name))) || (hasNode ? 'package.json' : null)
  const pyLock = PYTHON_LOCKFILES.find(name => existsSync(join(root, name))) || null

  const lockEntries = []
  if (nodeLock) {
    const content = readFileSync(join(root, nodeLock))
    lockEntries.push({ runtime: 'node', file: nodeLock, sha256: sha256(content) })
  }
  if (pyLock) {
    const content = readFileSync(join(root, pyLock))
    lockEntries.push({ runtime: 'python', file: pyLock, sha256: sha256(content) })
  }

  const primaryRuntime = hasNode && hasPython ? 'polyglot_node_python' : hasNode ? 'node' : hasPython ? 'python' : 'generic'
  const fingerprintPayload = JSON.stringify({
    profileVersion: RUNTIME_PROFILE_VERSION,
    platform: process.platform,
    arch: process.arch,
    primaryRuntime,
    lockEntries,
  })
  const cacheKey = `cache_${sha256(Buffer.from(fingerprintPayload, 'utf8')).slice(0, 24)}`

  return {
    profileVersion: RUNTIME_PROFILE_VERSION,
    primaryRuntime,
    hasNode,
    hasPython,
    lockEntries,
    cacheKey,
    envDigest: sha256(Buffer.from(fingerprintPayload, 'utf8')),
  }
}

export function createRuntimeProfileManager({
  cacheBaseDir = join(process.env.DATA_DIR || '.data', 'dev-dep-cache'),
  allowlistedProxyUrl = '',
} = {}) {
  const rootCache = resolve(cacheBaseDir)
  mkdirSync(rootCache, { recursive: true, mode: 0o700 })

  function prepareCacheForWorkspace(ownerId, sandbox) {
    const profile = detectRuntimeProfile(sandbox.workDir)
    const ownerHash = sha256(Buffer.from(`owner:${ownerId}`, 'utf8')).slice(0, 24)
    const cacheDir = join(rootCache, ownerHash, profile.cacheKey)
    const npmCacheDir = join(cacheDir, 'npm-cache')
    const pipCacheDir = join(cacheDir, 'pip-cache')
    const venvDir = join(cacheDir, 'py-venv')

    mkdirSync(npmCacheDir, { recursive: true, mode: 0o700 })
    mkdirSync(pipCacheDir, { recursive: true, mode: 0o700 })

    // Install policy: allowlisted registry access ONLY during setup phase
    const installPlan = {
      phase: 'install',
      networkPolicy: 'allowlisted_registry',
      cacheKey: profile.cacheKey,
      cacheDir,
      env: sandbox.buildEnv({
        networkPolicy: 'allowlisted_registry',
        allowlistedProxyUrl,
        extraPathDirs: existsSync(join(venvDir, 'bin')) ? [join(venvDir, 'bin')] : [],
        extraEnv: {
          NPM_CONFIG_CACHE: npmCacheDir,
          PIP_CACHE_DIR: pipCacheDir,
          VIRTUAL_ENV: venvDir,
          PYTHONPATH: sandbox.workDir,
        },
      }),
    }

    // Test/Verify policy: strictly OFFLINE (`networkPolicy: 'offline'`)
    const testPlan = {
      phase: 'test',
      networkPolicy: 'offline',
      cacheKey: profile.cacheKey,
      cacheDir,
      env: sandbox.buildEnv({
        networkPolicy: 'offline',
        extraPathDirs: [
          join(sandbox.workDir, 'node_modules', '.bin'),
          ...(existsSync(join(venvDir, 'bin')) ? [join(venvDir, 'bin')] : []),
        ],
        extraEnv: {
          NPM_CONFIG_CACHE: npmCacheDir,
          PIP_CACHE_DIR: pipCacheDir,
          PYTHONPATH: sandbox.workDir,
        },
      }),
    }

    return {
      profile,
      cacheDir,
      installPlan,
      testPlan,
    }
  }

  return {
    rootCache,
    detectRuntimeProfile,
    prepareCacheForWorkspace,
  }
}
