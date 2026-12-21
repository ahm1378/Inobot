// Personal & Enterprise Runner Registry, One-Time Pairing, Version Gate & Heartbeat Fencing (T057 · FR08, FR10 · A21).
//
// Invariants (contracts/execution.md §3 & §4):
//   1. Pairing uses a short-lived, single-use pairing code scoped to `ownerId`. Reusing a code or
//      presenting an unverified/forged runner bearer token fails closed with 401!
//   2. Enforces `minProtocolVersion` (default `3`) and explicit verified capabilities (`git`, `posix_shell`,
//      `wsl2`, `windows_native`, `xcode_signing`, `local_model`, `docker`); an outdated runner
//      (`protocolVersion < minProtocolVersion`), expired heartbeat (`now() - lastHeartbeat > heartbeatTtlMs`),
//      or revoked runner (`revoked_at IS NOT NULL`) CANNOT claim any job!

import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { fail } from '../../api/store.mjs'
import { migrateUp } from '../../api/dev/runs/schema.mjs'
import { notFoundOrDenied, policyDenied } from '../../api/dev/policy/acl.mjs'

export const CURRENT_RUNNER_PROTOCOL_VERSION = 3
export const DEFAULT_RUNNER_HEARTBEAT_TTL_MS = 45_000

export const KNOWN_RUNNER_CAPABILITIES = new Set([
  'git',
  'posix_shell',
  'windows_native',
  'wsl2',
  'node',
  'python',
  'docker',
  'xcode_signing',
  'keychain_auth',
  'local_model',
  'private_network',
  'pty_interactive',
])

function sha256Hex(val) {
  return createHash('sha256').update(String(val)).digest('hex')
}

export function createRunnerRegistry(
  store,
  {
    bindings = null,
    minProtocolVersion = CURRENT_RUNNER_PROTOCOL_VERSION,
    heartbeatTtlMs = DEFAULT_RUNNER_HEARTBEAT_TTL_MS,
    now = Date.now,
  } = {},
) {
  const { db, get, all, run } = store
  migrateUp(store, { now })

  db.exec(`
    CREATE TABLE IF NOT EXISTS dev_runner_pair_codes (
      code_digest TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL,
      locality TEXT NOT NULL CHECK(locality IN ('macos_personal','linux_personal','windows_personal','enterprise_host')),
      allowed_roots_json TEXT NOT NULL DEFAULT '[]',
      expires_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL
    ) STRICT;

    CREATE TABLE IF NOT EXISTS dev_runners (
      id TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL,
      name TEXT NOT NULL,
      locality TEXT NOT NULL,
      platform TEXT NOT NULL,
      arch TEXT NOT NULL,
      protocol_version INTEGER NOT NULL,
      runner_version TEXT NOT NULL,
      token_digest TEXT NOT NULL UNIQUE,
      public_identity TEXT NOT NULL,
      capabilities_json TEXT NOT NULL,
      allowed_roots_json TEXT NOT NULL DEFAULT '[]',
      trust_level TEXT NOT NULL DEFAULT 'personal' CHECK(trust_level IN ('personal','enterprise','restricted')),
      health TEXT NOT NULL DEFAULT 'ready' CHECK(health IN ('ready','offline','outdated','logged_out','wsl_disconnected','revoked')),
      last_heartbeat INTEGER,
      revoked_at INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS dev_runners_owner ON dev_runners(owner_id, revoked_at);
  `)

  function issuePairingCode(
    ownerId,
    {
      locality = 'macos_personal',
      allowedRoots = [],
      ttlMs = 5 * 60_000,
    } = {},
  ) {
    if (!ownerId) fail(401, 'مالک برای صدور کد جفت‌سازی الزامی است.')
    const ts = now()
    run('DELETE FROM dev_runner_pair_codes WHERE expires_at <= ?', ts)

    const raw = randomBytes(15).toString('hex').toUpperCase()
    const formattedCode = raw.match(/.{5}/g).join('-')
    const digest = sha256Hex(raw)

    run(
      `INSERT INTO dev_runner_pair_codes(code_digest, owner_id, locality, allowed_roots_json, expires_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      digest,
      ownerId,
      locality,
      JSON.stringify(allowedRoots),
      ts + Math.max(30_000, Number(ttlMs) || 300_000),
      ts,
    )

    return {
      code: formattedCode,
      locality,
      expiresAt: ts + Math.max(30_000, Number(ttlMs) || 300_000),
    }
  }

  function pairRunner({
    code,
    name,
    platform,
    arch = 'x64',
    protocolVersion,
    runnerVersion = '1.0.0',
    publicIdentity,
    capabilities = [],
  }) {
    if (!code || !name || !platform || !publicIdentity) {
      fail(400, 'اطلاعات جفت‌سازی عامل دستگاه ناقص است.')
    }
    const cleanCode = String(code).replace(/[-\s]/g, '').toUpperCase()
    const codeDigest = sha256Hex(cleanCode)
    const ts = now()

    const validCaps = [...new Set(capabilities.filter(c => KNOWN_RUNNER_CAPABILITIES.has(c)))]
    if (validCaps.length === 0) {
      fail(400, 'حداقل یک قابلیت معتبر برای عامل لازم است.')
    }

    let runnerId
    let rawToken
    let health

    db.exec('BEGIN IMMEDIATE')
    try {
      const codeRow = get(
        'SELECT * FROM dev_runner_pair_codes WHERE code_digest = ? AND expires_at > ?',
        codeDigest,
        ts,
      )
      if (!codeRow) {
        throw Object.assign(new Error('کد جفت‌سازی نامعتبر، مصرف‌شده یا منقضی است.'), {
          status: 401,
          public: true,
          code: 'invalid_or_used_pair_code',
        })
      }
      // Single-use deletion inside the same transaction!
      run('DELETE FROM dev_runner_pair_codes WHERE code_digest = ?', codeDigest)

      runnerId = `runr_${randomUUID().replace(/-/g, '').slice(0, 20)}`
      rawToken = `hrt_${randomBytes(32).toString('base64url')}`
      const proto = Number(protocolVersion || 0)
      health = proto < minProtocolVersion ? 'outdated' : 'ready'
      const trustLevel = codeRow.locality === 'enterprise_host' ? 'enterprise' : 'personal'

      run(
        `INSERT INTO dev_runners(
           id, owner_id, name, locality, platform, arch, protocol_version, runner_version,
           token_digest, public_identity, capabilities_json, allowed_roots_json,
           trust_level, health, last_heartbeat, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        runnerId,
        codeRow.owner_id,
        String(name).trim().slice(0, 80),
        codeRow.locality,
        platform,
        arch,
        proto,
        runnerVersion,
        sha256Hex(rawToken),
        publicIdentity,
        JSON.stringify(validCaps),
        codeRow.allowed_roots_json,
        trustLevel,
        health,
        ts,
        ts,
        ts,
      )
      db.exec('COMMIT')
    } catch (err) {
      try {
        db.exec('ROLLBACK')
      } catch {}
      throw err
    }

    return {
      runnerId,
      runnerToken: rawToken,
      health,
      minProtocolVersion,
      upgradeRequired: health === 'outdated',
    }
  }

  function authenticateRunner(rawToken) {
    if (!rawToken || typeof rawToken !== 'string' || !rawToken.startsWith('hrt_')) {
      throw Object.assign(new Error('توکن عامل دستگاه معتبر نیست.'), {
        status: 401,
        public: true,
        code: 'invalid_runner_token',
      })
    }
    const row = get('SELECT * FROM dev_runners WHERE token_digest = ?', sha256Hex(rawToken))
    if (!row) {
      throw Object.assign(new Error('عامل دستگاه شناخته نشد.'), {
        status: 401,
        public: true,
        code: 'unknown_runner',
      })
    }
    if (row.revoked_at !== null || row.health === 'revoked') {
      throw Object.assign(new Error('مجوز این عامل دستگاه لغو شده است.'), {
        status: 401,
        public: true,
        code: 'runner_revoked',
      })
    }
    return row
  }

  function heartbeat({
    runnerToken,
    protocolVersion = null,
    runnerVersion = null,
    capabilities = null,
    statusOverride = null, // e.g., 'logged_out' | 'wsl_disconnected' | 'ready'
  }) {
    const row = authenticateRunner(runnerToken)
    const ts = now()
    const proto = protocolVersion !== null ? Number(protocolVersion) : row.protocol_version
    const caps = Array.isArray(capabilities)
      ? [...new Set(capabilities.filter(c => KNOWN_RUNNER_CAPABILITIES.has(c)))]
      : JSON.parse(row.capabilities_json)

    let nextHealth = 'ready'
    if (proto < minProtocolVersion) nextHealth = 'outdated'
    else if (statusOverride && ['logged_out', 'wsl_disconnected', 'offline', 'ready'].includes(statusOverride)) {
      nextHealth = statusOverride
    }

    run(
      `UPDATE dev_runners
          SET protocol_version = ?,
              runner_version = COALESCE(?, runner_version),
              capabilities_json = ?,
              health = ?,
              last_heartbeat = ?,
              updated_at = ?
        WHERE id = ?`,
      proto,
      runnerVersion,
      JSON.stringify(caps),
      nextHealth,
      ts,
      ts,
      row.id,
    )

    return formatRunner(get('SELECT * FROM dev_runners WHERE id = ?', row.id))
  }

  function authorizeTaskClaim({
    runnerToken,
    requiredCapabilities = [],
  }) {
    const row = authenticateRunner(runnerToken)
    const ts = now()

    if (row.protocol_version < minProtocolVersion || row.health === 'outdated') {
      throw Object.assign(
        new Error(`نسخهٔ پروتکل عامل (${row.protocol_version}) قدیمی است؛ حداقل نسخهٔ ${minProtocolVersion} لازم است.`),
        {
          status: 426,
          public: true,
          code: 'runner_upgrade_required',
        },
      )
    }
    if (!row.last_heartbeat || ts - row.last_heartbeat > heartbeatTtlMs) {
      throw Object.assign(new Error('ضربان قلب (Heartbeat) عامل منقضی شده است؛ ابتدا Heartbeat تازه بفرست.'), {
        status: 409,
        public: true,
        code: 'runner_heartbeat_expired',
      })
    }
    if (row.health !== 'ready') {
      throw Object.assign(new Error(`عامل در وضعیت آماده نیست (${row.health}).`), {
        status: 409,
        public: true,
        code: `runner_${row.health}`,
      })
    }

    const runnerCaps = new Set(JSON.parse(row.capabilities_json || '[]'))
    const missing = requiredCapabilities.filter(c => !runnerCaps.has(c))
    if (missing.length > 0) {
      policyDenied(`این عامل قابلیت‌های لازم (${missing.join(', ')}) را ندارد.`)
    }

    return formatRunner(row)
  }

  function revokeRunner(actorUid, runnerId, reason = 'لغو عامل دستگاه توسط مالک') {
    const row = get('SELECT * FROM dev_runners WHERE id = ?', runnerId)
    if (!row || row.owner_id !== actorUid) notFoundOrDenied()
    const ts = now()
    run(
      "UPDATE dev_runners SET health = 'revoked', revoked_at = ?, updated_at = ? WHERE id = ?",
      ts,
      ts,
      runnerId,
    )
    const rev = bindings?.revokeConnection(actorUid, { deviceId: runnerId, reason })
    return { runnerId, revoked: true, revokedAt: ts, affected: rev?.affected || null }
  }

  function listRunners(actorUid) {
    const ts = now()
    return all(
      'SELECT * FROM dev_runners WHERE owner_id = ? ORDER BY updated_at DESC',
      actorUid,
    ).map(r => formatRunner(r, ts))
  }

  function formatRunner(row, ts = now()) {
    const heartbeatFresh = Boolean(row.last_heartbeat && ts - row.last_heartbeat <= heartbeatTtlMs)
    const effectiveHealth =
      row.revoked_at !== null
        ? 'revoked'
        : row.protocol_version < minProtocolVersion
          ? 'outdated'
          : row.health === 'ready' && !heartbeatFresh
            ? 'offline'
            : row.health

    return {
      id: row.id,
      ownerId: row.owner_id,
      name: row.name,
      locality: row.locality,
      platform: row.platform,
      arch: row.arch,
      protocolVersion: row.protocol_version,
      runnerVersion: row.runner_version,
      publicIdentity: row.public_identity,
      capabilities: JSON.parse(row.capabilities_json || '[]'),
      allowedRoots: JSON.parse(row.allowed_roots_json || '[]'),
      trustLevel: row.trust_level,
      health: effectiveHealth,
      online: heartbeatFresh && effectiveHealth === 'ready',
      lastHeartbeat: row.last_heartbeat,
      revokedAt: row.revoked_at,
    }
  }

  return {
    issuePairingCode,
    pairRunner,
    authenticateRunner,
    heartbeat,
    authorizeTaskClaim,
    revokeRunner,
    listRunners,
  }
}
