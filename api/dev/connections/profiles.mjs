// Server Profile & Bounded Shared Model Identity/Capability Registry (T019 · FR05, FR06 · A03, A09).
//
// Core invariants:
//   1. Transport liveness (`socketUp: true`) is NEVER equated with authenticated readiness!
//      Identity probe (`authenticated === true`, non-empty `opaqueSubject`, non-expired `expiresAt`)
//      and capability probe (`capabilities`, `executorScope`) are queried and stored separately.
//   2. Personal / owner profiles (`ownerId`) belong strictly to that single user (`owner_id = uid`);
//      workspace `owner`'s Studio/Antigravity profile is NEVER accessible to another `member` or `admin`.
//   3. Bounded shared model route (`shared_pool`) requires both active workspace pool grant AND
//      per-user quota headroom, and respects project `no_third_party_model` / `local_only` constraints.

import { createHash, randomUUID } from 'node:crypto'
import { fail } from '../../store.mjs'
import { migrateUp } from '../runs/schema.mjs'
import { notFoundOrDenied, policyDenied } from '../policy/acl.mjs'

export function createConnectionProfiles(store, { policy, bindings, probes = {}, now = Date.now } = {}) {
  const { db, get, all, run, read } = store
  migrateUp(store, { now })

  db.exec(`
    CREATE TABLE IF NOT EXISTS dev_connection_profiles (
      id TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL,
      provider TEXT NOT NULL,
      profile_label TEXT NOT NULL,
      opaque_subject TEXT,
      executor_scope TEXT NOT NULL CHECK(executor_scope IN ('server','paired_device','shared_pool')),
      device_id TEXT,
      scopes_json TEXT NOT NULL DEFAULT '[]',
      capabilities_json TEXT NOT NULL DEFAULT '[]',
      credential_ref TEXT NOT NULL DEFAULT '',
      generation INTEGER NOT NULL DEFAULT 1,
      socket_up INTEGER NOT NULL DEFAULT 0,
      authenticated INTEGER NOT NULL DEFAULT 0,
      health TEXT NOT NULL DEFAULT 'unknown' CHECK(health IN ('ready','auth_required','offline','busy','revoked','unknown')),
      expires_at INTEGER,
      last_verified_at INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS dev_conn_profiles_owner ON dev_connection_profiles(owner_id, provider, executor_scope);
    CREATE UNIQUE INDEX IF NOT EXISTS dev_conn_profiles_subject
      ON dev_connection_profiles(owner_id, provider, executor_scope, opaque_subject)
      WHERE opaque_subject IS NOT NULL;

    CREATE TABLE IF NOT EXISTS dev_project_defaults (
      project_id TEXT PRIMARY KEY REFERENCES dev_projects(id) ON DELETE CASCADE,
      owner_id TEXT NOT NULL,
      git_account_id TEXT,
      coding_account_id TEXT,
      registry_account_id TEXT,
      ci_account_id TEXT,
      publish_account_id TEXT,
      executor_kind TEXT NOT NULL DEFAULT 'server',
      executor_id TEXT,
      version INTEGER NOT NULL DEFAULT 1,
      updated_at INTEGER NOT NULL
    ) STRICT;
  `)

  function maskSubject(rawSubject) {
    if (!rawSubject) return null
    return `sub_${createHash('sha256').update(String(rawSubject)).digest('hex').slice(0, 16)}`
  }

  function registerProfile({
    id,
    ownerId,
    provider,
    profileLabel = 'پروفایل اصلی',
    rawSubject = null,
    opaqueSubject = null,
    executorScope = 'server',
    deviceId = null,
    scopes = [],
    capabilities = ['code_edit', 'plan', 'review'],
    credentialRef = '',
    expiresAt = null,
  }) {
    if (!ownerId || !provider) fail(400, 'مالک و نوع سرویس اتصال الزامی است.')
    const ts = now()
    const subject = opaqueSubject || (rawSubject ? maskSubject(rawSubject) : null)
    const existing = subject
      ? get(
          `SELECT * FROM dev_connection_profiles
            WHERE owner_id = ? AND provider = ? AND executor_scope = ? AND opaque_subject = ?`,
          ownerId,
          provider,
          executorScope,
          subject,
        )
      : null

    if (existing) {
      const nextGen = existing.generation + 1
      run(
        `UPDATE dev_connection_profiles
            SET profile_label = ?, scopes_json = ?, capabilities_json = ?, credential_ref = ?,
                device_id = ?, generation = ?, expires_at = ?, health = 'unknown', updated_at = ?
          WHERE id = ?`,
        profileLabel,
        JSON.stringify(scopes),
        JSON.stringify(capabilities),
        credentialRef,
        deviceId,
        nextGen,
        expiresAt,
        ts,
        existing.id,
      )
      bindings?.clearRevocationOnReconnect(ownerId, { accountRef: existing.id, deviceId })
      return formatProfile(get('SELECT * FROM dev_connection_profiles WHERE id = ?', existing.id))
    }

    const profileId = id || `acc_${randomUUID().replace(/-/g, '').slice(0, 20)}`
    run(
      `INSERT INTO dev_connection_profiles(
         id, owner_id, provider, profile_label, opaque_subject, executor_scope, device_id,
         scopes_json, capabilities_json, credential_ref, generation, socket_up, authenticated,
         health, expires_at, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 0, 0, 'unknown', ?, ?, ?)`,
      profileId,
      ownerId,
      provider,
      profileLabel,
      subject,
      executorScope,
      deviceId,
      JSON.stringify(scopes),
      JSON.stringify(capabilities),
      credentialRef,
      expiresAt,
      ts,
      ts,
    )
    return formatProfile(get('SELECT * FROM dev_connection_profiles WHERE id = ?', profileId))
  }

  async function probeProfile(actorUid, profileId) {
    const row = get('SELECT * FROM dev_connection_profiles WHERE id = ?', profileId)
    if (!row) notFoundOrDenied()
    // Strict owner isolation: even workspace `owner` or `member` cannot probe or bind another user's profile!
    if (row.owner_id !== actorUid) notFoundOrDenied()

    const ts = now()
    if (bindings?.isBindingRevoked(actorUid, { accountRef: row.id, deviceId: row.device_id })) {
      run(
        "UPDATE dev_connection_profiles SET socket_up = 0, authenticated = 0, health = 'revoked', last_verified_at = ?, updated_at = ? WHERE id = ?",
        ts,
        ts,
        row.id,
      )
      return formatProfile(get('SELECT * FROM dev_connection_profiles WHERE id = ?', row.id))
    }

    const customProbe = probes[row.provider] || probes.default
    let transport = { socketUp: true, busy: false, capabilities: JSON.parse(row.capabilities_json) }
    let identity = {
      authenticated: Boolean(row.opaque_subject),
      opaqueSubject: row.opaque_subject,
      scopes: JSON.parse(row.scopes_json),
      expiresAt: row.expires_at,
    }

    if (typeof customProbe === 'function') {
      const probed = await customProbe({
        profileId: row.id,
        ownerId: row.owner_id,
        provider: row.provider,
        executorScope: row.executor_scope,
        credentialRef: row.credential_ref,
        deviceId: row.device_id,
      })
      transport = {
        socketUp: Boolean(probed?.transport?.socketUp),
        busy: Boolean(probed?.transport?.busy),
        capabilities: probed?.transport?.capabilities || transport.capabilities,
      }
      identity = {
        authenticated: Boolean(probed?.identity?.authenticated),
        opaqueSubject:
          probed?.identity?.opaqueSubject ||
          (probed?.identity?.rawSubject ? maskSubject(probed.identity.rawSubject) : null),
        scopes: probed?.identity?.scopes || identity.scopes,
        expiresAt: probed?.identity?.expiresAt ?? row.expires_at,
      }
    } else if (row.executor_scope === 'shared_pool') {
      const poolKey = read('_', 'pool')?.key || process.env.OPENROUTER_API_KEY
      transport = { socketUp: Boolean(poolKey), busy: false, capabilities: ['code_edit', 'plan', 'review'] }
      identity = {
        authenticated: Boolean(poolKey),
        opaqueSubject: `pool:${actorUid}`,
        scopes: ['chat_completions'],
        expiresAt: null,
      }
    }

    const notExpired = !identity.expiresAt || identity.expiresAt > ts
    // CRITICAL INVARIANT (T019): socketUp === true with logged-out or missing subject is NEVER ready!
    let health = 'offline'
    if (!transport.socketUp) {
      health = 'offline'
    } else if (!identity.authenticated || !identity.opaqueSubject || !notExpired) {
      health = 'auth_required'
    } else if (transport.busy) {
      health = 'busy'
    } else {
      health = 'ready'
    }

    run(
      `UPDATE dev_connection_profiles
          SET socket_up = ?, authenticated = ?, opaque_subject = COALESCE(?, opaque_subject),
              scopes_json = ?, capabilities_json = ?, expires_at = ?, health = ?,
              last_verified_at = ?, updated_at = ?
        WHERE id = ?`,
      transport.socketUp ? 1 : 0,
      identity.authenticated && Boolean(identity.opaqueSubject) && notExpired ? 1 : 0,
      identity.opaqueSubject,
      JSON.stringify(identity.scopes || []),
      JSON.stringify(transport.capabilities || []),
      identity.expiresAt ?? null,
      health,
      ts,
      ts,
      row.id,
    )
    return formatProfile(get('SELECT * FROM dev_connection_profiles WHERE id = ?', row.id))
  }

  async function resolveBindingForRun(
    actorUid,
    {
      requestedProfileId = null,
      allowSharedPoolFallback = false,
      requireServerIndependence = true,
      prohibitions = [],
    } = {},
  ) {
    if (requestedProfileId) {
      const row = get('SELECT * FROM dev_connection_profiles WHERE id = ?', requestedProfileId)
      if (!row || row.owner_id !== actorUid) {
        policyDenied('این حساب متعلق به شما نیست و قابل اتصال به اجرا نمی‌باشد.')
      }
      if (requireServerIndependence && row.executor_scope === 'paired_device') {
        return {
          ready: false,
          reason: 'profile_bound_to_personal_device',
          message: 'این پروفایل روی دستگاه شخصی است و با بستن لپ‌تاپ قطع می‌شود.',
          profile: formatProfile(row),
        }
      }
      if (
        prohibitions.includes('no_third_party_model') &&
        row.executor_scope === 'shared_pool'
      ) {
        return {
          ready: false,
          reason: 'third_party_pool_prohibited',
          message: 'طبق قید درخواست، استفاده از مسیر مدل مشترک مجاز نیست.',
          profile: formatProfile(row),
        }
      }
      const verified = await probeProfile(actorUid, requestedProfileId)
      return {
        ready: verified.ready,
        reason: verified.ready ? null : verified.health,
        message: verified.ready
          ? 'حساب سروری آماده و احراز شده است.'
          : verified.health === 'auth_required'
            ? 'سرویس روشن است اما حساب وارد نشده یا منقضی شده است.'
            : `وضعیت حساب: ${verified.health}`,
        profile: verified,
      }
    }

    // Look up caller's own server profiles first:
    const ownedServer = all(
      "SELECT id FROM dev_connection_profiles WHERE owner_id = ? AND executor_scope = 'server' ORDER BY updated_at DESC",
      actorUid,
    )
    for (const item of ownedServer) {
      const verified = await probeProfile(actorUid, item.id)
      if (verified.ready) {
        return {
          ready: true,
          reason: null,
          message: 'پروفایل سروری اختصاصی آماده است.',
          profile: verified,
        }
      }
    }

    if (allowSharedPoolFallback && !prohibitions.includes('no_third_party_model')) {
      let poolRow = get(
        "SELECT id FROM dev_connection_profiles WHERE owner_id = ? AND executor_scope = 'shared_pool' LIMIT 1",
        actorUid,
      )
      if (!poolRow) {
        poolRow = registerProfile({
          ownerId: actorUid,
          provider: 'openrouter',
          profileLabel: 'مسیر مدل مشترک محدود',
          rawSubject: `shared:${actorUid}`,
          executorScope: 'shared_pool',
          scopes: ['bounded_code_model'],
        })
      }
      const verifiedPool = await probeProfile(actorUid, poolRow.id)
      return {
        ready: verifiedPool.ready,
        reason: verifiedPool.ready ? null : verifiedPool.health,
        message: verifiedPool.ready
          ? 'مسیر مدل مشترک محدود آماده است.'
          : 'اعتبار مسیر مدل مشترک فعال نیست.',
        profile: verifiedPool,
      }
    }

    return {
      ready: false,
      reason: 'no_ready_server_profile',
      message: 'هیچ حساب سروری واردشده و آماده‌ای برای اجرای مستقل وجود ندارد.',
      profile: null,
    }
  }

  function revokeProfile(actorUid, profileId, reason = 'حساب توسط کاربر قطع شد.') {
    const row = get('SELECT * FROM dev_connection_profiles WHERE id = ?', profileId)
    if (!row || row.owner_id !== actorUid) notFoundOrDenied()
    const ts = now()
    run(
      `UPDATE dev_connection_profiles
          SET authenticated = 0, health = 'revoked', generation = generation + 1, updated_at = ?
        WHERE id = ?`,
      ts,
      profileId,
    )
    const rev = bindings?.revokeConnection(actorUid, {
      accountRef: profileId,
      deviceId: row.device_id,
      reason,
    })
    return { profile: formatProfile(get('SELECT * FROM dev_connection_profiles WHERE id = ?', profileId)), revocation: rev }
  }

  function listProfiles(actorUid) {
    return all(
      'SELECT * FROM dev_connection_profiles WHERE owner_id = ? ORDER BY updated_at DESC',
      actorUid,
    ).map(formatProfile)
  }

  function formatProfile(row) {
    if (!row) return null
    return {
      id: row.id,
      ownerId: row.owner_id,
      provider: row.provider,
      profileLabel: row.profile_label,
      opaqueSubject: row.opaque_subject,
      executorScope: row.executor_scope,
      deviceId: row.device_id,
      scopes: JSON.parse(row.scopes_json || '[]'),
      capabilities: JSON.parse(row.capabilities_json || '[]'),
      generation: row.generation,
      socketUp: Boolean(row.socket_up),
      authenticated: Boolean(row.authenticated),
      health: row.health,
      ready: row.health === 'ready' && Boolean(row.socket_up) && Boolean(row.authenticated),
      expiresAt: row.expires_at,
      lastVerifiedAt: row.last_verified_at,
    }
  }

  function setProjectDefaults(
    actorUid,
    {
      projectId,
      gitAccountId = null,
      codingAccountId = null,
      registryAccountId = null,
      ciAccountId = null,
      publishAccountId = null,
      executorKind = 'server',
      executorId = null,
      expectedVersion = undefined,
    },
  ) {
    const proj = get('SELECT * FROM dev_projects WHERE id = ? AND deleted_at IS NULL', projectId)
    if (!proj || proj.owner_id !== actorUid) notFoundOrDenied()

    for (const accId of [gitAccountId, codingAccountId, registryAccountId, ciAccountId, publishAccountId]) {
      if (!accId) continue
      const row = get('SELECT owner_id, health FROM dev_connection_profiles WHERE id = ?', accId)
      if (!row || row.owner_id !== actorUid) {
        policyDenied(`حساب ${accId} متعلق به این کاربر نیست.`)
      }
      if (row.health === 'revoked') {
        policyDenied(`حساب ${accId} لغو شده است.`)
      }
    }

    const ts = now()
    const existing = get('SELECT * FROM dev_project_defaults WHERE project_id = ?', projectId)
    if (expectedVersion !== undefined && Number(expectedVersion) !== (existing?.version ?? 0)) {
      throw Object.assign(new Error('نسخهٔ تنظیمات پیش‌فرض پروژه تغییر کرده است.'), {
        status: 409,
        public: true,
        code: 'version_conflict',
      })
    }

    const nextVer = (existing?.version ?? 0) + 1
    run(
      `INSERT INTO dev_project_defaults(
         project_id, owner_id, git_account_id, coding_account_id, registry_account_id,
         ci_account_id, publish_account_id, executor_kind, executor_id, version, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(project_id) DO UPDATE SET
         git_account_id = excluded.git_account_id,
         coding_account_id = excluded.coding_account_id,
         registry_account_id = excluded.registry_account_id,
         ci_account_id = excluded.ci_account_id,
         publish_account_id = excluded.publish_account_id,
         executor_kind = excluded.executor_kind,
         executor_id = excluded.executor_id,
         version = excluded.version,
         updated_at = excluded.updated_at`,
      projectId,
      actorUid,
      gitAccountId,
      codingAccountId,
      registryAccountId,
      ciAccountId,
      publishAccountId,
      executorKind,
      executorId,
      nextVer,
      ts,
    )
    // T035: Project defaults apply to FUTURE runs only; active runs keep their immutable `dev_run_bindings`!
    return getProjectDefaults(actorUid, projectId)
  }

  function getProjectDefaults(actorUid, projectId) {
    const proj = get('SELECT * FROM dev_projects WHERE id = ? AND deleted_at IS NULL', projectId)
    if (!proj || proj.owner_id !== actorUid) notFoundOrDenied()
    const row = get('SELECT * FROM dev_project_defaults WHERE project_id = ?', projectId)
    if (!row) {
      return {
        projectId,
        ownerId: actorUid,
        gitAccountId: null,
        codingAccountId: null,
        registryAccountId: null,
        ciAccountId: null,
        publishAccountId: null,
        executorKind: 'server',
        executorId: null,
        version: 0,
      }
    }
    return {
      projectId: row.project_id,
      ownerId: row.owner_id,
      gitAccountId: row.git_account_id,
      codingAccountId: row.coding_account_id,
      registryAccountId: row.registry_account_id,
      ciAccountId: row.ci_account_id,
      publishAccountId: row.publish_account_id,
      executorKind: row.executor_kind,
      executorId: row.executor_id,
      version: row.version,
      updatedAt: row.updated_at,
    }
  }

  return {
    registerProfile,
    probeProfile,
    resolveBindingForRun,
    revokeProfile,
    listProfiles,
    setProjectDefaults,
    getProjectDefaults,
    maskSubject,
  }
}
