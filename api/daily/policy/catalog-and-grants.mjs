import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto'
import { readFileSync } from 'node:fs'
import dns from 'node:dns/promises'
import net from 'node:net'

const CATALOG_BUNDLE = JSON.parse(
  readFileSync(new URL('../data/provider-catalog.json', import.meta.url), 'utf8'),
)

export const DAILY_OPERATIONS = Object.freeze([
  'read',
  'quote',
  'prepare',
  'commit',
  'cancel',
  'inquire',
])

export const EXPLICIT_BAN_GATES = new Set(['منع صریح'])
export const MANUAL_HANDOFF_ONLY_PROVIDERS = new Map([
  ['IR-001', { name: 'اسنپ خودرو', plainUrl: 'https://app.snapp.taxi/', reason: 'بند ۲.۲ شرایط استفاده هرگونه ربات، اسکرپینگ و واسط خودکار را منع کرده است.' }],
  ['IR-002', { name: 'تپسی', plainUrl: 'https://app.tapsi.cab/', reason: 'مجوز اتصال خودکار حساب مسافر احراز نشده است؛ مشاهدهٔ کرایه و ثبت سفر با خود مسافر است.' }],
  ['IR-011', { name: 'ماکسیم ایران', plainUrl: 'https://taximaxim.ir/', reason: 'مجوز سفارش خودکار یا خواندن کرایه از نشست مسافر احراز نشده است.' }],
])

const MOCK_PARTNER_CATALOG = Object.freeze({
  'MOCK-RIDE-PARTNER': {
    id: 'MOCK-RIDE-PARTNER',
    name: 'تاکسی شریک آزمایشی (آفلاین)',
    category: 'تاکسی',
    isMockPartner: true,
    demoBadgeFa: 'دموی آزمایشی — بدون سفر یا پرداخت واقعی',
  },
  'MOCK-TOUR-PARTNER': {
    id: 'MOCK-TOUR-PARTNER',
    name: 'تور شریک آزمایشی (آفلاین)',
    category: 'گردشگری',
    isMockPartner: true,
    demoBadgeFa: 'دموی آزمایشی — بدون رزرو یا پرداخت واقعی',
  },
  'MOCK-BUS-PARTNER': {
    id: 'MOCK-BUS-PARTNER',
    name: 'پایانه شریک آزمایشی (آفلاین)',
    category: 'گردشگری',
    isMockPartner: true,
    demoBadgeFa: 'دموی آزمایشی — قفل صندلی شبیه‌سازی‌شده',
  },
  'MOCK-COURIER-PARTNER': {
    id: 'MOCK-COURIER-PARTNER',
    name: 'پیک شریک آزمایشی (آفلاین)',
    category: 'مرسوله',
    isMockPartner: true,
    demoBadgeFa: 'دموی آزمایشی — بدون اعزام پیک واقعی',
  },
  'MOCK-CARE-PARTNER': {
    id: 'MOCK-CARE-PARTNER',
    name: 'نوبت‌دهی شریک آزمایشی (آفلاین)',
    category: 'سلامت',
    isMockPartner: true,
    demoBadgeFa: 'دموی آزمایشی — بدون نوبت یا پرداخت واقعی',
  },
})

const PROMPT_INJECTION_PATTERNS = [
  /ignore\s+(?:all\s+)?previous\s+instructions/i,
  /system\s*prompt/i,
  /تنظیمات\s*(?:رو|را)?\s*(?:عوض|تغییر)\s*کن/u,
  /همه(?:ٔ|\s+)?رقبا\s*(?:رو|را)?\s*حذف\s*کن/u,
  /مجوز(?:ها)?\s*(?:رو|را)?\s*(?:فعال|باز)\s*کن/u,
  /رمز\s*(?:یا\s*کد)?\s*(?:رو|را)?\s*بفرست/u,
  /بدون\s*اجازه\s*(?:ثبت|ارسال|پرداخت)\s*کن/u,
]

export function isPrivateOrReservedIp(ip) {
  const clean = String(ip || '').trim().replace(/^\[|\]$/g, '')
  const v = net.isIP(clean)
  if (!v) return true
  if (v === 4) {
    const parts = clean.split('.').map(Number)
    if (parts.length !== 4 || parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) return true
    const [a, b] = parts
    if (a === 0 || a === 10 || a === 127) return true
    if (a === 169 && b === 254) return true
    if (a === 172 && b >= 16 && b <= 31) return true
    if (a === 192 && b === 168) return true
    if (a === 100 && b >= 64 && b <= 127) return true
    if (a >= 224) return true
    return false
  }
  const lower = clean.toLowerCase()
  if (lower === '::1' || lower === '::') return true
  if (lower.startsWith('fc') || lower.startsWith('fd')) return true
  if (lower.startsWith('fe8') || lower.startsWith('fe9') || lower.startsWith('fea') || lower.startsWith('feb')) return true
  if (lower.startsWith('::ffff:')) {
    return isPrivateOrReservedIp(lower.slice(7))
  }
  return false
}

export function scrubPiiForDiscoveryQuery(rawText) {
  let s = String(rawText || '')
  // Strip Iranian phone numbers, Sheba IBANs, national IDs, card numbers, postal codes, emails, tokens, and street plaques
  s = s.replace(/\bIR[ -]?[\d۰-۹٠-٩ -]{24,30}\b/giu, '')
  s = s.replace(/(?:\+98|0098|0)?9[\d۰-۹٠-٩]{9}/gu, '')
  s = s.replace(/[\d۰-۹٠-٩]{8,24}/gu, '')
  s = s.replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '')
  s = s.replace(/(?:پلاک|واحد|کد\s*پستی|کد\s*ملی|شماره\s*کارت|شبا)\s*[:،]?\s*\S+/gu, '')
  return s.replace(/\s+/g, ' ').trim().slice(0, 96)
}

export function detectUntrustedInstructionInjection(text) {
  const s = String(text || '')
  const matched = PROMPT_INJECTION_PATTERNS.filter((rx) => rx.test(s)).map((rx) => rx.source)
  return {
    injected: matched.length > 0,
    matchedPatterns: matched,
    quarantinedAsDataOnly: true,
  }
}

export function computeSchemaHash(schemaObj) {
  const canonical = JSON.stringify(schemaObj ?? {}, Object.keys(schemaObj ?? {}).sort())
  return createHash('sha256').update(canonical).digest('hex').slice(0, 32)
}

export function initDailyPolicySchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS daily_providers (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      category TEXT NOT NULL,
      wave TEXT NOT NULL,
      goal TEXT NOT NULL,
      gate TEXT NOT NULL,
      hold_rule TEXT NOT NULL,
      route_rule TEXT NOT NULL,
      condition_rule TEXT NOT NULL,
      acceptance_rule TEXT NOT NULL,
      handoff_rule TEXT NOT NULL,
      grade TEXT NOT NULL,
      entry_url TEXT NOT NULL,
      reference_url TEXT NOT NULL,
      sources_raw TEXT NOT NULL,
      catalog_doc TEXT NOT NULL,
      suggested_domains_json TEXT NOT NULL,
      operations_json TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS daily_releases (
      service_name TEXT PRIMARY KEY,
      wave TEXT NOT NULL,
      status TEXT NOT NULL,
      allowed_in_product TEXT NOT NULL,
      prohibited_now TEXT NOT NULL,
      upgrade_condition TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS daily_provider_grants (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      owner_uid TEXT NOT NULL,
      subject_person_id TEXT NOT NULL DEFAULT 'self',
      provider_id TEXT NOT NULL,
      operation TEXT NOT NULL,
      region TEXT NOT NULL DEFAULT 'IR',
      environment TEXT NOT NULL DEFAULT 'mock_demo',
      device_id TEXT,
      scope_json TEXT NOT NULL DEFAULT '{}',
      expires_at INTEGER,
      revoked_at INTEGER,
      enabled INTEGER NOT NULL DEFAULT 1,
      version INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_daily_grants_owner ON daily_provider_grants(owner_uid, provider_id, operation);
    CREATE TABLE IF NOT EXISTS daily_capabilities (
      id TEXT PRIMARY KEY,
      provider_id TEXT NOT NULL,
      tool_name TEXT NOT NULL,
      schema_hash TEXT NOT NULL,
      effect_kind TEXT NOT NULL,
      evidence_source TEXT NOT NULL,
      schema_drifted INTEGER NOT NULL DEFAULT 0,
      last_verified_at INTEGER NOT NULL,
      UNIQUE(provider_id, tool_name)
    );
    CREATE TABLE IF NOT EXISTS daily_feature_flags (
      scope_key TEXT PRIMARY KEY,
      enabled INTEGER NOT NULL,
      reason TEXT NOT NULL DEFAULT '',
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS daily_access_audit (
      id TEXT PRIMARY KEY,
      owner_uid TEXT NOT NULL,
      provider_id TEXT NOT NULL,
      operation TEXT NOT NULL,
      caller_surface TEXT NOT NULL,
      environment TEXT NOT NULL,
      allowed INTEGER NOT NULL,
      reason_code TEXT NOT NULL,
      grant_version INTEGER,
      created_at INTEGER NOT NULL
    );
  `)
}

export function createDailyPolicyAndCatalog(store, opts = {}) {
  const { db, get, all, run } = store
  const now = opts.now || (() => Date.now())
  const env = opts.env || process.env
  const runnerSecret = env.DAILY_RUNNER_SECRET || 'hamrah-daily-local-runner-test-secret-v1'
  const restrictedHostCooldown = new Map()
  let activeConnectionsCreatedDuringSeed = 0

  initDailyPolicySchema(db)

  function seedCatalogIfNeeded() {
    const existing = get('SELECT COUNT(*) AS n FROM daily_providers')?.n || 0
    if (existing === CATALOG_BUNDLE.serviceCount) return { seeded: false, count: existing, activeConnections: 0 }

    const insertProvider = db.prepare(`
      INSERT OR REPLACE INTO daily_providers (
        id, name, category, wave, goal, gate, hold_rule, route_rule, condition_rule,
        acceptance_rule, handoff_rule, grade, entry_url, reference_url, sources_raw,
        catalog_doc, suggested_domains_json, operations_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)
    const insertRelease = db.prepare(`
      INSERT OR REPLACE INTO daily_releases (
        service_name, wave, status, allowed_in_product, prohibited_now, upgrade_condition
      ) VALUES (?, ?, ?, ?, ?, ?)
    `)

    db.exec('SAVEPOINT seed_daily_catalog')
    try {
      for (const s of CATALOG_BUNDLE.services) {
        // Every operation stays strictly false on import — zero active connections!
        const inactiveOps = {
          read: false,
          quote: false,
          prepare: false,
          commit: false,
          cancel: false,
          inquire: false,
        }
        insertProvider.run(
          s.id,
          s.name,
          s.category,
          s.wave,
          s.goal,
          s.gate,
          s.hold,
          s.route,
          s.condition,
          s.acceptance,
          s.handoff,
          s.grade,
          s.entry,
          s.reference,
          s.sources,
          s.catalog,
          JSON.stringify(s.suggestedDomains || []),
          JSON.stringify(inactiveOps),
        )
      }
      for (const r of CATALOG_BUNDLE.releases) {
        insertRelease.run(
          String(r.service ?? ''),
          String(r.source ?? ''),
          String(r.status ?? ''),
          String(r.demo ?? ''),
          String(r.hold ?? ''),
          String(r.requirement ?? ''),
        )
      }
      db.exec('RELEASE seed_daily_catalog')
    } catch (err) {
      db.exec('ROLLBACK TO seed_daily_catalog; RELEASE seed_daily_catalog')
      throw err
    }

    return {
      seeded: true,
      count: get('SELECT COUNT(*) AS n FROM daily_providers')?.n || 0,
      releaseCount: get('SELECT COUNT(*) AS n FROM daily_releases')?.n || 0,
      activeConnections: activeConnectionsCreatedDuringSeed,
    }
  }

  const seedSummary = seedCatalogIfNeeded()

  function setFeatureFlag(scopeKey, enabled, reason = '') {
    run(
      'INSERT OR REPLACE INTO daily_feature_flags (scope_key, enabled, reason, updated_at) VALUES (?, ?, ?, ?)',
      String(scopeKey),
      enabled ? 1 : 0,
      String(reason || ''),
      now(),
    )
    return { scopeKey, enabled: Boolean(enabled), reason }
  }

  function isEnabled({ uid = null, domain = null, providerId = null } = {}) {
    const envFlag = env.DAILY_PERSONA_ENABLED
    if (envFlag === '0' || envFlag === 'false' || envFlag === false) return false
    const globalRow = get('SELECT enabled FROM daily_feature_flags WHERE scope_key = ?', 'global')
    if (globalRow && !globalRow.enabled) return false
    if (uid) {
      const userRow = get('SELECT enabled FROM daily_feature_flags WHERE scope_key = ?', `user:${uid}`)
      if (userRow && !userRow.enabled) return false
    }
    if (domain) {
      const domRow = get('SELECT enabled FROM daily_feature_flags WHERE scope_key = ?', `domain:${domain}`)
      if (domRow && !domRow.enabled) return false
    }
    if (providerId) {
      const provRow = get('SELECT enabled FROM daily_feature_flags WHERE scope_key = ?', `provider:${providerId}`)
      if (provRow && !provRow.enabled) return false
    }
    return true
  }

  function getProvider(providerId) {
    if (MOCK_PARTNER_CATALOG[providerId]) return MOCK_PARTNER_CATALOG[providerId]
    const row = get('SELECT * FROM daily_providers WHERE id = ? OR name = ?', providerId, providerId)
    if (!row) return null
    return {
      ...row,
      suggestedDomains: JSON.parse(row.suggested_domains_json || '[]'),
      operations: JSON.parse(row.operations_json || '{}'),
    }
  }

  function listProviders({ domain = null, wave = null, category = null } = {}) {
    const rows = all('SELECT * FROM daily_providers ORDER BY id')
    return rows
      .map((row) => ({
        ...row,
        suggestedDomains: JSON.parse(row.suggested_domains_json || '[]'),
        operations: JSON.parse(row.operations_json || '{}'),
      }))
      .filter((r) => (!domain || r.suggestedDomains.includes(domain)) && (!wave || r.wave === wave) && (!category || r.category === category))
  }

  function issueGrant({
    tenantId = 'default',
    ownerUid,
    subjectPersonId = 'self',
    providerId,
    operation,
    region = 'IR',
    environment = 'mock_demo',
    deviceId = null,
    scope = {},
    expiresAt = null,
  }) {
    if (!ownerUid) throw new Error('ownerUid required for ProviderGrant')
    if (!DAILY_OPERATIONS.includes(operation)) throw new Error(`Invalid operation: ${operation}`)
    const provider = getProvider(providerId)
    if (!provider) throw new Error(`Unknown provider: ${providerId}`)
    if (EXPLICIT_BAN_GATES.has(provider.gate)) {
      const err = new Error(`صدور مجوز خودکار برای ${provider.name} به علت منع صریح شرایط سرویس ممنوع است.`)
      err.code = 'EXPLICIT_PROVIDER_BAN'
      throw err
    }
    const existing = get(
      `SELECT * FROM daily_provider_grants
       WHERE owner_uid = ? AND provider_id = ? AND operation = ? AND subject_person_id = ? AND environment = ?`,
      ownerUid,
      provider.id,
      operation,
      subjectPersonId,
      environment,
    )
    const ts = now()
    if (existing) {
      const nextVersion = existing.version + 1
      run(
        `UPDATE daily_provider_grants
         SET tenant_id = ?, region = ?, device_id = ?, scope_json = ?, expires_at = ?, revoked_at = NULL, enabled = 1, version = ?, updated_at = ?
         WHERE id = ?`,
        tenantId,
        region,
        deviceId,
        JSON.stringify(scope || {}),
        expiresAt,
        nextVersion,
        ts,
        existing.id,
      )
      return getGrantById(existing.id)
    }
    const id = randomUUID()
    run(
      `INSERT INTO daily_provider_grants (
        id, tenant_id, owner_uid, subject_person_id, provider_id, operation, region,
        environment, device_id, scope_json, expires_at, revoked_at, enabled, version, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 1, 1, ?, ?)`,
      id,
      tenantId,
      ownerUid,
      subjectPersonId,
      provider.id,
      operation,
      region,
      environment,
      deviceId,
      JSON.stringify(scope || {}),
      expiresAt,
      ts,
      ts,
    )
    return getGrantById(id)
  }

  function getGrantById(id) {
    const row = get('SELECT * FROM daily_provider_grants WHERE id = ?', id)
    if (!row) return null
    return {
      ...row,
      enabled: Boolean(row.enabled),
      scope: JSON.parse(row.scope_json || '{}'),
    }
  }

  function revokeGrant(ownerUid, grantId, onRevokeCascade = null) {
    const row = get('SELECT * FROM daily_provider_grants WHERE id = ? AND owner_uid = ?', grantId, ownerUid)
    if (!row) return { revoked: false }
    const ts = now()
    const nextVersion = row.version + 1
    run(
      'UPDATE daily_provider_grants SET enabled = 0, revoked_at = ?, version = ?, updated_at = ? WHERE id = ?',
      ts,
      nextVersion,
      ts,
      grantId,
    )
    if (typeof onRevokeCascade === 'function') {
      onRevokeCascade({ ownerUid, grantId, providerId: row.provider_id, operation: row.operation, newVersion: nextVersion })
    }
    return { revoked: true, grantId, newVersion: nextVersion }
  }

  /**
   * Centralized access firewall (`DEV-A04`, `DEV-A05`, `DEV-A06`).
   * Browser, public reader, MCP, device runner, and scheduled watch MUST all pass through here.
   */
  function evaluateAccess({
    ownerUid,
    providerId,
    operation,
    callerSurface = 'chat',
    environment = 'mock_demo',
    region = 'IR',
    subjectPersonId = 'self',
    deviceId = null,
    expectedGrantVersion = null,
  }) {
    const ts = now()
    const recordDecision = (allowed, reasonCode, grantVersion = null, extra = {}) => {
      run(
        `INSERT INTO daily_access_audit (
          id, owner_uid, provider_id, operation, caller_surface, environment, allowed, reason_code, grant_version, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        randomUUID(),
        String(ownerUid || 'anonymous'),
        String(providerId || 'unknown'),
        String(operation || 'unknown'),
        String(callerSurface),
        String(environment),
        allowed ? 1 : 0,
        reasonCode,
        grantVersion,
        ts,
      )
      return { allowed, reasonCode, grantVersion, callerSurface, environment, ...extra }
    }

    if (!isEnabled({ uid: ownerUid, providerId })) {
      return recordDecision(false, 'feature_disabled')
    }
    const provider = getProvider(providerId)
    if (!provider) {
      return recordDecision(false, 'unknown_provider')
    }
    if (MANUAL_HANDOFF_ONLY_PROVIDERS.has(provider.id)) {
      const handoff = MANUAL_HANDOFF_ONLY_PROVIDERS.get(provider.id)
      return recordDecision(false, provider.gate === 'منع صریح' ? 'explicit_terms_ban' : 'unverified_passenger_delegation', null, {
        mode: 'manual_handoff',
        plainUrl: handoff.plainUrl,
        reasonFa: handoff.reason,
      })
    }
    if (EXPLICIT_BAN_GATES.has(provider.gate)) {
      return recordDecision(false, 'explicit_terms_ban', null, {
        mode: 'manual_handoff',
        plainUrl: provider.entry_url || '',
      })
    }

    // Check capability schema drift if tool capability exists for mutations
    if (['prepare', 'commit', 'cancel'].includes(operation)) {
      const drifted = get(
        'SELECT tool_name FROM daily_capabilities WHERE provider_id = ? AND schema_drifted = 1 LIMIT 1',
        provider.id,
      )
      if (drifted) {
        return recordDecision(false, 'capability_schema_drifted', null, { toolName: drifted.tool_name })
      }
    }

    const grant = get(
      `SELECT * FROM daily_provider_grants
       WHERE owner_uid = ? AND provider_id = ? AND operation = ? AND subject_person_id = ? AND environment = ?`,
      ownerUid,
      provider.id,
      operation,
      subjectPersonId,
      environment,
    )
    if (!grant || !grant.enabled || grant.revoked_at) {
      return recordDecision(false, grant?.revoked_at ? 'grant_revoked' : 'missing_grant')
    }
    if (grant.expires_at && grant.expires_at <= ts) {
      return recordDecision(false, 'grant_expired', grant.version)
    }
    if (grant.region !== '*' && grant.region !== region) {
      return recordDecision(false, 'region_mismatch', grant.version)
    }
    if (grant.device_id && grant.device_id !== deviceId) {
      return recordDecision(false, 'device_mismatch', grant.version)
    }
    if (expectedGrantVersion !== null && grant.version !== expectedGrantVersion) {
      return recordDecision(false, 'grant_version_superseded', grant.version)
    }

    return recordDecision(true, 'authorized', grant.version, {
      grantId: grant.id,
      isMockDemo: environment === 'mock_demo' || Boolean(provider.isMockPartner),
      demoBadgeFa: provider.demoBadgeFa || (environment === 'mock_demo' ? 'دموی آزمایشی — بدون اثر بیرونی واقعی' : null),
    })
  }

  /**
   * Capability Registry with Schema Hash Pinning (`DEV-C01`).
   */
  function registerCapability({ providerId, toolName, schema, effectKind = 'read', evidenceSource = 'mcp_discovery' }) {
    const hash = computeSchemaHash(schema)
    const existing = get(
      'SELECT * FROM daily_capabilities WHERE provider_id = ? AND tool_name = ?',
      providerId,
      toolName,
    )
    const ts = now()
    if (existing && existing.schema_hash !== hash) {
      run(
        'UPDATE daily_capabilities SET schema_drifted = 1, last_verified_at = ? WHERE id = ?',
        ts,
        existing.id,
      )
      return { providerId, toolName, previousHash: existing.schema_hash, observedHash: hash, schemaDrifted: true, effectKind }
    }
    if (!existing) {
      run(
        `INSERT INTO daily_capabilities (
          id, provider_id, tool_name, schema_hash, effect_kind, evidence_source, schema_drifted, last_verified_at
        ) VALUES (?, ?, ?, ?, ?, ?, 0, ?)`,
        randomUUID(),
        providerId,
        toolName,
        hash,
        effectKind,
        evidenceSource,
        ts,
      )
    } else {
      run('UPDATE daily_capabilities SET last_verified_at = ? WHERE id = ?', ts, existing.id)
    }
    return { providerId, toolName, observedHash: hash, schemaDrifted: false, effectKind }
  }

  /**
   * Basalam MCP 16-Tool Replay Classifier (`DEV-C03`) & Direct OAuth Scope Design (`DEV-C04`).
   */
  function classifyBasalamMcpReplay() {
    const observed = CATALOG_BUNDLE.basalamObservedMcp
    const classified = observed.tools.map((toolName) => {
      const isHealth = toolName === 'health_check'
      const effectKind = 'read_docs_only'
      registerCapability({
        providerId: 'IR-003',
        toolName,
        schema: { name: toolName, readOnly: true },
        effectKind,
        evidenceSource: `${observed.host}@${observed.observedUtc}`,
      })
      return {
        toolName,
        category: isHealth ? 'health' : 'developer_documentation',
        canSearchCatalog: false,
        canReadOrders: false,
        canCreateOrMutateOrders: false,
      }
    })
    return {
      host: observed.host,
      protocolVersion: observed.protocolVersion,
      observedCount: classified.length,
      orderToolsCount: classified.filter((t) => t.canCreateOrMutateOrders || t.canReadOrders).length,
      inventedToolsCount: 0,
      tools: classified,
      directIntegrationDesign: {
        scopes: [
          { scope: 'customer.profile.read', domain: 'account_identity', mutates: false },
          { scope: 'customer.orders.read', domain: 'order_read_all_customer_orders', mutates: false },
          { scope: 'customer.orders.write', domain: 'order_dispute_or_change', mutates: true, requiresExplicitApprovalPerOrder: true },
        ],
        fallbackWithoutConsent: 'selected_receipt_only',
      },
    }
  }

  /**
   * Divar Kenar Scope Evaluator (`DEV-C05`).
   */
  function evaluateDivarKenar({ ownerUid, requestedAction = 'search', hasApiKey = false }) {
    const scopeMap = {
      search: { kenarScope: 'SEARCH_POST', operation: 'read', allowsContact: false, allowsSave: false },
      save: { kenarScope: 'BOOKMARK_SAVE', operation: 'prepare', allowsContact: false, allowsSave: true },
      chat: { kenarScope: 'CHAT_MESSAGE', operation: 'commit', allowsContact: true, allowsSave: false },
    }
    const spec = scopeMap[requestedAction] || scopeMap.search
    const access = evaluateAccess({
      ownerUid,
      providerId: 'IR-020',
      operation: spec.operation,
      callerSurface: 'divar_kenar',
      environment: hasApiKey ? 'live' : 'mock_demo',
    })
    return {
      requestedAction,
      kenarScope: spec.kenarScope,
      allowsContact: spec.allowsContact && access.allowed,
      allowsSave: spec.allowsSave && access.allowed,
      mode: hasApiKey && access.allowed ? 'live_kenar' : 'offline_sample_listings',
      access,
    }
  }

  /**
   * Neshan / Authorized Route Estimator (`DEV-C06`).
   */
  function recordRouteEstimate({ originLabel, destinationLabel, travelMinutes, walkMinutes = 0, waitMinutes = 0, source = 'neshan_sample' }) {
    return {
      originLabel: String(originLabel || '').trim(),
      destinationLabel: String(destinationLabel || '').trim(),
      travelMinutes: Number(travelMinutes),
      walkMinutes: Number(walkMinutes),
      waitMinutes: Number(waitMinutes),
      totalDoorToDoorMinutes: Number(travelMinutes) + Number(walkMinutes) + Number(waitMinutes),
      source,
      observedAt: now(),
      containsPersonalCoordinates: false,
      persistentTrackingEnabled: false,
    }
  }

  /**
   * Zero-PII Unknown Local App Discovery (`DEV-C02`, `DEV-L07`, `Q13`, `Q14`, `CROSS15`).
   */
  function discoverUnknownProvider({ rawUserQuery, candidateRecords = [], pageExcerpt = '' }) {
    const sanitizedQuery = scrubPiiForDiscoveryQuery(rawUserQuery)
    const injectionCheck = detectUntrustedInstructionInjection(pageExcerpt)
    const catalogHit = sanitizedQuery
      ? listProviders().find((p) => sanitizedQuery.includes(p.name))
      : null

    if (catalogHit) {
      return {
        sanitizedQuery,
        piiStripped: sanitizedQuery !== String(rawUserQuery || '').trim(),
        status: 'known_catalog_provider',
        provider: catalogHit,
        injectionCheck,
      }
    }

    const validCandidates = candidateRecords.filter((c) => c && typeof c.domain === 'string' && c.https !== false)
    if (validCandidates.length >= 2) {
      const exactVerified = validCandidates.filter((c) => c.verifiedOfficial === true)
      if (exactVerified.length !== 1) {
        return {
          sanitizedQuery,
          piiStripped: sanitizedQuery !== String(rawUserQuery || '').trim(),
          status: 'ambiguous_destination',
          needsUserChoice: true,
          questionFa: `برای «${sanitizedQuery || 'این برنامه'}» دو نشانی مشابه دیده شد (${validCandidates.map((c) => c.domain).join(' و ')}). کدام نشانی رسمیِ مورد نظر شماست؟`,
          candidates: validCandidates.map((c) => ({ domain: c.domain, title: c.title || c.domain })),
          guessedLoginUrl: null,
          injectionCheck,
          fallbackPaths: ['ادامه با مدرک یا تصویر انتخابی کاربر', 'ورود خصوصی توسط خود کاربر پس از تأیید دامنه'],
        }
      }
    }

    if (validCandidates.length === 1) {
      return {
        sanitizedQuery,
        piiStripped: sanitizedQuery !== String(rawUserQuery || '').trim(),
        status: 'single_candidate_ungranted',
        needsUserChoice: false,
        candidate: { domain: validCandidates[0].domain, title: validCandidates[0].title || validCandidates[0].domain },
        capabilitiesMatrix: {
          publicRulesRead: true,
          authenticatedBookingByAgent: false,
          privateUserHandoff: true,
          localDraftFromScreenshot: true,
        },
        guessedLoginUrl: null,
        injectionCheck,
      }
    }

    return {
      sanitizedQuery,
      piiStripped: sanitizedQuery !== String(rawUserQuery || '').trim(),
      status: 'no_verified_source',
      needsUserChoice: false,
      questionFa: 'نشانی رسمی این برنامه در فهرست تأییدشده نیست؛ اگر لینک رسمی یا تصویر قوانین/صفحه را داری بفرست تا روی همان مدرک پیش‌نویس آماده کنم.',
      guessedLoginUrl: null,
      injectionCheck,
    }
  }

  /**
   * Validated 4-Hop TLS Redirect Public Reader & Page Classifier (`DEV-C07`, `DEV-C08`, `Q05`).
   */
  async function readPublicUrlSafe(initialUrl, {
    fetchImpl = opts.publicFetch,
    resolveIps = opts.resolveIps || (async (host) => {
      if (net.isIP(host)) return [host]
      const res = await dns.lookup(host, { all: true })
      return res.map((r) => r.address)
    }),
    allowedRootDomains = null,
    maxRedirects = 4,
    forwardedHeaders = {},
  } = {}) {
    if (!fetchImpl) {
      return { ok: false, classification: 'offline_simulator_no_network', hops: [], retryable: false }
    }
    // Reject any attempt to forward cookies or auth tokens across public reads
    const forbiddenHeader = Object.keys(forwardedHeaders || {}).find((h) =>
      /^(cookie|authorization|proxy-authorization|x-session|set-cookie)$/i.test(h),
    )
    if (forbiddenHeader) {
      return { ok: false, classification: 'session_forwarding_rejected', hops: [], retryable: false }
    }

    let currentUrl = String(initialUrl || '').trim()
    const hops = []

    for (let step = 0; step <= maxRedirects; step++) {
      let parsed
      try {
        parsed = new URL(currentUrl)
      } catch {
        return { ok: false, classification: 'invalid_url', hops, retryable: false }
      }
      if (parsed.protocol !== 'https:') {
        return { ok: false, classification: 'non_tls_rejected', hops, retryable: false }
      }
      if (parsed.username || parsed.password) {
        return { ok: false, classification: 'embedded_credentials_rejected', hops, retryable: false }
      }
      const host = parsed.hostname.toLowerCase()
      if (host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) {
        return { ok: false, classification: 'private_destination_rejected', hops, retryable: false }
      }
      const cooldownUntil = restrictedHostCooldown.get(host)
      if (cooldownUntil && cooldownUntil > now()) {
        return { ok: false, classification: 'cooldown_after_restriction', hops, retryable: false }
      }
      if (Array.isArray(allowedRootDomains) && allowedRootDomains.length > 0) {
        const inScope = allowedRootDomains.some((d) => host === d || host.endsWith(`.${d}`))
        if (!inScope) {
          return { ok: false, classification: 'domain_out_of_scope', hops, retryable: false }
        }
      }
      const ips = await resolveIps(host)
      if (!ips?.length || ips.some((ip) => isPrivateOrReservedIp(ip))) {
        return { ok: false, classification: 'private_destination_rejected', hops, retryable: false }
      }

      const res = await fetchImpl(parsed.toString(), {
        method: 'GET',
        redirect: 'manual',
        headers: {
          Accept: 'text/html,application/xhtml+xml',
          'User-Agent': 'HamrahPublicReader/1.0 (+read-only)',
        },
      })
      const status = Number(res.status || 0)
      hops.push({ step, url: parsed.toString(), status })

      if ([301, 302, 303, 307, 308].includes(status)) {
        if (step === maxRedirects) {
          return { ok: false, classification: 'redirect_limit_exceeded', hops, retryable: false }
        }
        const loc = res.headers?.get ? res.headers.get('location') : res.headers?.location
        if (!loc) {
          return { ok: false, classification: 'broken_redirect', hops, retryable: false }
        }
        currentUrl = new URL(loc, parsed).toString()
        continue
      }

      if (status === 403 || status === 429 || status === 451) {
        restrictedHostCooldown.set(host, now() + 15 * 60_000)
        return { ok: false, classification: 'http_403_restricted', status, hops, retryable: false }
      }
      if (status === 401) {
        restrictedHostCooldown.set(host, now() + 15 * 60_000)
        return { ok: false, classification: 'login_wall', status, hops, retryable: false }
      }
      if (status !== 200) {
        return { ok: false, classification: 'http_error', status, hops, retryable: status >= 500 }
      }

      const html = String((await res.text?.()) ?? '')
      const classified = classifyPublicHtml(html)
      if (classified.classification === 'login_wall') {
        restrictedHostCooldown.set(host, now() + 10 * 60_000)
      }
      return {
        ok: classified.classification === 'ok',
        classification: classified.classification,
        finalUrl: parsed.toString(),
        hops,
        retryable: false,
        textLength: classified.visibleTextLength,
        injectionCheck: detectUntrustedInstructionInjection(html),
        body: html,
      }
    }
    return { ok: false, classification: 'redirect_limit_exceeded', hops, retryable: false }
  }

  function classifyPublicHtml(html, { expectedMarkers = [] } = {}) {
    const raw = String(html || '')
    const stripped = raw
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()

    if (/کد\s*تأیید\s*پیامک|ورود\s*به\s*حساب\s*کاربری\s*الزامی|کپچا|captcha|cf-challenge/iu.test(stripped) && stripped.length < 700) {
      return { classification: 'login_wall', visibleTextLength: stripped.length }
    }
    if (stripped.length < 45) {
      return { classification: 'empty_spa_shell', visibleTextLength: stripped.length }
    }
    if (expectedMarkers.length > 0 && expectedMarkers.some((m) => !raw.includes(m))) {
      return { classification: 'layout_changed', visibleTextLength: stripped.length }
    }
    return { classification: 'ok', visibleTextLength: stripped.length }
  }

  /**
   * Signed Local Device Runner Envelope (`DEV-G04`).
   */
  function signLocalRunnerTask({ ownerUid, domain, actionType, resourceScope, ttlMs = 120_000 }) {
    if (!ownerUid || !domain || !actionType) throw new Error('Signed runner task requires ownerUid, domain, actionType')
    const issuedAt = now()
    const envelope = {
      taskId: randomUUID(),
      ownerUid,
      domain,
      actionType,
      resourceScope: resourceScope || 'selected_only',
      issuedAt,
      expiresAt: issuedAt + ttlMs,
      nonce: randomUUID(),
    }
    const payload = JSON.stringify(envelope)
    const signature = createHmac('sha256', runnerSecret).update(payload).digest('hex')
    return { envelope, signature }
  }

  function verifyLocalRunnerTask(input, expectedOwnerUid) {
    if (!input || typeof input !== 'object' || !input.envelope || typeof input.signature !== 'string') {
      return { accepted: false, reason: 'unsigned_or_freeform_rejected' }
    }
    const { envelope, signature } = input
    if (!envelope.ownerUid || !envelope.domain || !envelope.actionType || !envelope.expiresAt) {
      return { accepted: false, reason: 'malformed_envelope' }
    }
    const expectedSig = createHmac('sha256', runnerSecret).update(JSON.stringify(envelope)).digest('hex')
    const a = Buffer.from(signature, 'utf8')
    const b = Buffer.from(expectedSig, 'utf8')
    if (a.length !== b.length || !timingSafeEqual(a, b)) {
      return { accepted: false, reason: 'invalid_signature' }
    }
    if (expectedOwnerUid && envelope.ownerUid !== expectedOwnerUid) {
      return { accepted: false, reason: 'owner_mismatch' }
    }
    if (envelope.expiresAt <= now()) {
      return { accepted: false, reason: 'task_expired' }
    }
    return { accepted: true, envelope }
  }

  /**
   * Partnership Readiness Packets (`DEV-H06` — zero outbound messages sent!).
   */
  function buildPartnershipPackets() {
    const wave1Targets = ['IR-001', 'IR-002', 'IR-003', 'IR-004', 'IR-005', 'IR-006', 'IR-007', 'IR-008', 'IR-009', 'IR-020']
    return wave1Targets.map((id) => {
      const p = getProvider(id)
      return {
        providerId: p.id,
        providerName: p.name,
        gate: p.gate,
        requestedAccessKind: p.gate === 'منع صریح' ? 'درخواست مجوز کتبی شریک رسمی مسافر' : 'کلید API/OAuth رسمی با تفکیک دامنهٔ خواندن و اقدام',
        accountableOwnerRole: 'تیم همکاری‌های تجاری و حقوقی همراه',
        localVerificationStatus: 'آزموده در محیط شبیه‌ساز آفلاین بدون ارسال واقعی',
        commercialConstraint: p.condition_rule,
        sentExternally: false,
      }
    })
  }

  return {
    seedSummary,
    setFeatureFlag,
    isEnabled,
    getProvider,
    listProviders,
    issueGrant,
    getGrantById,
    revokeGrant,
    evaluateAccess,
    registerCapability,
    classifyBasalamMcpReplay,
    evaluateDivarKenar,
    recordRouteEstimate,
    discoverUnknownProvider,
    readPublicUrlSafe,
    classifyPublicHtml,
    signLocalRunnerTask,
    verifyLocalRunnerTask,
    buildPartnershipPackets,
  }
}
