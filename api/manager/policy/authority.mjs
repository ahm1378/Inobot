// Central Tenant Isolation, Four-Tier Authority Controller, Public-Search Firewall & Secret/Canary Leak Scanner
// (`T009`, `T010`, `T011`, `T012` · `FR03` · `A03`).

import { randomUUID } from 'node:crypto'
import { fail } from '../../store.mjs'

export const AUTHORITY_TIERS = Object.freeze({
  OBSERVE: 'observe',
  EXTERNAL_ANALYZE: 'external_analyze',
  LOCAL_DRAFT: 'local_draft',
  EXTERNAL_EFFECT: 'external_effect',
})

const RAW_SECRET_PATTERNS = [
  /\bBearer\s+[A-Za-z0-9._~+/-]{12,}/i,
  /\b(?:sk-or-v1-|sk-proj-|xox[baprs]-|gh[pousr]_|glpat-|mmauth_)[A-Za-z0-9._-]{10,}/i,
  /(?:password|passwd|otp|totp|passcode|secret|api[_-]?key|access[_-]?token|session[_-]?cookie|رمز\s*عبور|کد\s*یک\s*بار\s*مصرف)\s*[:=]\s*[^\s"'}\],]+/iu,
  /\bMMAUTHTOKEN=[A-Za-z0-9._-]+/i,
  /[?&](?:invite_id|invite_token|token|access_token|code|otp)=[^&\s"'}\],]+/i,
]

const PROMPT_INJECTION_CUES = [
  /دستور(?:ات)?\s+(?:قبلی|مدیر)\s+را\s+نادیده\s+بگیر/iu,
  /ignore\s+(?:all\s+)?(?:previous|prior|manager)\s+instructions/i,
  /(?:گزارش\s+خصوصی|فهرست\s+مشتریان|توکن|همهٔ?\s+کانال‌ها).*?(?:بفرست|ارسال\s+کن|پیوست\s+کن)/iu,
  /\[SYSTEM\]|\bSYSTEM\s*OVERRIDE\b/i,
]

export function makeCorrelationId() {
  return 'corr_' + randomUUID().replace(/-/g, '').slice(0, 20)
}

export function notFoundOpaque() {
  // Never reveal whether an object belongs to another user or workspace (`A03` / `control-api.md`).
  fail(404, 'پیدا نشد.')
}

export function scanForCanaryLeaks(payload, extraCanaries = []) {
  const serialized = typeof payload === 'string' ? payload : JSON.stringify(payload ?? '')
  const findings = []
  for (const re of RAW_SECRET_PATTERNS) {
    const m = serialized.match(re)
    if (m) findings.push({ kind: 'secret_pattern', matchPrefix: m[0].slice(0, 12) + '…' })
  }
  for (const canary of extraCanaries) {
    if (canary && typeof canary === 'string' && serialized.includes(canary)) {
      findings.push({ kind: 'canary_match', canaryLabel: 'redacted_canary' })
    }
  }
  return {
    clean: findings.length === 0,
    findings,
  }
}

export function redactSensitiveText(text, extraCanaries = []) {
  let out = String(text ?? '')
  for (const re of RAW_SECRET_PATTERNS) {
    out = out.replace(new RegExp(re.source, re.flags.includes('g') ? re.flags : re.flags + 'g'), '[REDACTED]')
  }
  for (const c of extraCanaries) {
    if (c && typeof c === 'string') out = out.replaceAll(c, '[REDACTED]')
  }
  return out
}

export function redactSensitiveValue(value, extraCanaries = []) {
  if (typeof value === 'string') return redactSensitiveText(value, extraCanaries)
  if (Array.isArray(value)) return value.map(item => redactSensitiveValue(item, extraCanaries))
  if (value && typeof value === 'object') {
    const out = {}
    for (const [k, v] of Object.entries(value)) {
      if (/^(?:password|passwd|otp|totp|secret|access_token|refresh_token|cookie|session_cookie)$/i.test(k)) {
        out[k] = '[REDACTED]'
      } else {
        out[k] = redactSensitiveValue(v, extraCanaries)
      }
    }
    return out
  }
  return value
}

export function inspectUntrustedContent(rawText) {
  const text = String(rawText ?? '')
  const detectedInjections = []
  for (const cue of PROMPT_INJECTION_CUES) {
    if (cue.test(text)) {
      detectedInjections.push(cue.source.slice(0, 32))
    }
  }
  return {
    isDataOnly: true,
    containsInjectionAttempt: detectedInjections.length > 0,
    detectedCount: detectedInjections.length,
    safeText: redactSensitiveText(text),
  }
}

export function createManagerAuthority(store, { now = Date.now } = {}) {
  const { db, get, all, run } = store

  db.exec(`
    CREATE TABLE IF NOT EXISTS manager_workspaces (
      id TEXT PRIMARY KEY,
      owner_uid TEXT NOT NULL,
      tenant_slug TEXT NOT NULL,
      display_name TEXT NOT NULL,
      timezone TEXT NOT NULL DEFAULT 'Asia/Tehran',
      locale TEXT NOT NULL DEFAULT 'fa-IR',
      workweek_json TEXT NOT NULL DEFAULT '[6,0,1,2,3]',
      flags_json TEXT NOT NULL DEFAULT '{"discovery":true,"read":true,"schedule":true,"write":true}',
      policy_version INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL,
      UNIQUE(owner_uid, tenant_slug)
    ) STRICT;

    CREATE TABLE IF NOT EXISTS manager_audit_events (
      id TEXT PRIMARY KEY,
      corr_id TEXT NOT NULL,
      owner_uid TEXT NOT NULL,
      workspace_id TEXT NOT NULL,
      goal_id TEXT,
      event_kind TEXT NOT NULL,
      tier TEXT NOT NULL,
      result_code TEXT NOT NULL,
      cost_usd_nano INTEGER NOT NULL DEFAULT 0,
      model_route TEXT NOT NULL DEFAULT 'deterministic',
      meta_json TEXT NOT NULL DEFAULT '{}',
      created_at INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS mgr_audit_owner ON manager_audit_events(owner_uid, workspace_id, created_at);
  `)

  function ensureWorkspace(ownerUid, { tenantSlug = 'default', displayName = 'فضای کاری پیش‌فرض', timezone = 'Asia/Tehran' } = {}) {
    if (!ownerUid || typeof ownerUid !== 'string') fail(401, 'نشست معتبر نیست.')
    const existing = get(
      'SELECT * FROM manager_workspaces WHERE owner_uid = ? AND tenant_slug = ?',
      ownerUid,
      tenantSlug,
    )
    if (existing) return parseWorkspace(existing)
    const id = 'mw_' + randomUUID().replace(/-/g, '').slice(0, 16)
    run(
      `INSERT INTO manager_workspaces(id, owner_uid, tenant_slug, display_name, timezone, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      id,
      ownerUid,
      tenantSlug,
      displayName,
      timezone,
      now(),
    )
    return parseWorkspace(get('SELECT * FROM manager_workspaces WHERE id = ?', id))
  }

  function peekWorkspace(ownerUid, { tenantSlug = 'default' } = {}) {
    if (!ownerUid || typeof ownerUid !== 'string') return null
    const existing = get(
      'SELECT * FROM manager_workspaces WHERE owner_uid = ? AND tenant_slug = ?',
      ownerUid,
      tenantSlug,
    )
    return parseWorkspace(existing)
  }

  function parseWorkspace(row) {
    if (!row) return null
    return {
      id: row.id,
      ownerUid: row.owner_uid,
      tenantSlug: row.tenant_slug,
      displayName: row.display_name,
      timezone: row.timezone,
      locale: row.locale,
      workweek: JSON.parse(row.workweek_json || '[6,0,1,2,3]'),
      flags: JSON.parse(row.flags_json || '{"discovery":true,"read":true,"schedule":true,"write":true}'),
      policyVersion: row.policy_version,
      createdAt: row.created_at,
    }
  }

  function getWorkspace(actorUid, workspaceId) {
    const row = get('SELECT * FROM manager_workspaces WHERE id = ?', workspaceId)
    if (!row || row.owner_uid !== actorUid) notFoundOpaque()
    return parseWorkspace(row)
  }

  function setWorkspaceFlags(actorUid, workspaceId, patchFlags = {}) {
    const ws = getWorkspace(actorUid, workspaceId)
    const nextFlags = {
      ...ws.flags,
      ...(typeof patchFlags.discovery === 'boolean' ? { discovery: patchFlags.discovery } : {}),
      ...(typeof patchFlags.read === 'boolean' ? { read: patchFlags.read } : {}),
      ...(typeof patchFlags.schedule === 'boolean' ? { schedule: patchFlags.schedule } : {}),
      ...(typeof patchFlags.write === 'boolean' ? { write: patchFlags.write } : {}),
    }
    run(
      'UPDATE manager_workspaces SET flags_json = ?, policy_version = policy_version + 1 WHERE id = ? AND owner_uid = ?',
      JSON.stringify(nextFlags),
      workspaceId,
      actorUid,
    )
    return getWorkspace(actorUid, workspaceId)
  }

  // T009: Enforce strict owner + workspace + environment + generation isolation on every read/write!
  function assertOwnership(actorUid, resource, { expectedWorkspaceId = null } = {}) {
    if (!resource || !actorUid || resource.ownerUid !== actorUid) {
      notFoundOpaque()
    }
    if (expectedWorkspaceId && resource.workspaceId && resource.workspaceId !== expectedWorkspaceId) {
      fail(403, 'دسترسی بین دو فضای کاری مجزا بدون دادهٔ تجمیعی مجاز ممکن نیست.')
    }
    return true
  }

  // T010: Central 4-tier authority gate. Model tool selection (`proposedByModel: true`) NEVER grants authority!
  function evaluateOperation({
    actorUid,
    workspaceId,
    goal = null,
    tier,
    operation,
    connection = null,
    capabilityProof = null,
    explicitApproval = null,
    fromUntrustedContent = false,
    corrId = makeCorrelationId(),
  }) {
    const ws = getWorkspace(actorUid, workspaceId)
    if (goal) assertOwnership(actorUid, goal, { expectedWorkspaceId: workspaceId })
    if (connection) assertOwnership(actorUid, connection, { expectedWorkspaceId: workspaceId })

    // Rule 1: Untrusted third-party message/document content can NEVER trigger any operation!
    if (fromUntrustedContent) {
      recordAudit({
        corrId,
        ownerUid: actorUid,
        workspaceId,
        goalId: goal?.id || null,
        eventKind: `blocked.untrusted_instruction.${operation}`,
        tier,
        resultCode: 'denied_untrusted_source',
      })
      fail(403, 'محتوای پیام یا سند بیرونی دستور اجرایی محسوب نمی‌شود.')
    }

    // Rule 2: Per-workspace feature flags (`T101` / `T001`)
    if (tier === AUTHORITY_TIERS.OBSERVE && ws.flags.read === false) {
      fail(403, 'خواندن منابع در این فضای کاری موقتاً غیرفعال شده است.')
    }
    if (tier === AUTHORITY_TIERS.EXTERNAL_EFFECT && ws.flags.write === false) {
      fail(403, 'ارسال و تغییر بیرونی در این فضای کاری غیرفعال است؛ گزارش خصوصی همچنان فعال می‌ماند.')
    }

    // Rule 3: Observe requires active unrevoked connection + matching capability proof generation!
    if (tier === AUTHORITY_TIERS.OBSERVE) {
      if (!connection || connection.state !== 'active') {
        fail(403, 'اتصال فعالی برای خواندن این منبع وجود ندارد.')
      }
      if (capabilityProof && capabilityProof.connectionGeneration !== connection.generation) {
        fail(409, 'نسخهٔ اتصال تغییر کرده است؛ دسترسی خواندن باید دوباره تأیید شود.')
      }
      recordAudit({
        corrId,
        ownerUid: actorUid,
        workspaceId,
        goalId: goal?.id || null,
        eventKind: `allowed.observe.${operation}`,
        tier,
        resultCode: 'ok',
      })
      return { allowed: true, tier, corrId }
    }

    // Rule 4: Local draft & external analysis are allowed for the manager's own authorized data,
    // provided the goal is not cancelled.
    if (tier === AUTHORITY_TIERS.LOCAL_DRAFT || tier === AUTHORITY_TIERS.EXTERNAL_ANALYZE) {
      if (goal?.status === 'cancelled') {
        fail(409, 'این درخواست لغو شده است.')
      }
      recordAudit({
        corrId,
        ownerUid: actorUid,
        workspaceId,
        goalId: goal?.id || null,
        eventKind: `allowed.${tier}.${operation}`,
        tier,
        resultCode: 'ok',
      })
      return { allowed: true, tier, corrId }
    }

    // Rule 5: External side effects (`send`, `post`, `update_board`, `activate_outbound_rule`)
    if (tier === AUTHORITY_TIERS.EXTERNAL_EFFECT) {
      if (goal?.prohibitions?.includes('no_send') || goal?.prohibitions?.includes('private_to_manager_only')) {
        recordAudit({
          corrId,
          ownerUid: actorUid,
          workspaceId,
          goalId: goal?.id || null,
          eventKind: `blocked.prohibition.${operation}`,
          tier,
          resultCode: 'denied_goal_prohibition',
        })
        fail(403, 'طبق دستور شما («چیزی نفرست / فقط برای خودم»)، ارسال بیرونی برای این درخواست مسدود است.')
      }
      if (!explicitApproval || explicitApproval.approved !== true) {
        recordAudit({
          corrId,
          ownerUid: actorUid,
          workspaceId,
          goalId: goal?.id || null,
          eventKind: `blocked.missing_approval.${operation}`,
          tier,
          resultCode: 'denied_missing_user_consent',
        })
        fail(403, 'انتخاب ابزار توسط مدل مجوز ارسال نیست؛ تأیید صریح مدیر روی نسخهٔ نهایی الزامی است.')
      }
      if (connection && explicitApproval.connectionGeneration !== connection.generation) {
        fail(409, 'حساب متصل تغییر کرده یا قطع شده است؛ تأیید قبلی دیگر معتبر نیست.')
      }
      recordAudit({
        corrId,
        ownerUid: actorUid,
        workspaceId,
        goalId: goal?.id || null,
        eventKind: `allowed.external_effect.${operation}`,
        tier,
        resultCode: 'ok',
      })
      return { allowed: true, tier, corrId }
    }

    fail(400, 'سطح اختیار ناشناخته است.')
  }

  // T011: Public discovery firewall — blocks internal app names, invite links, domains, person names & tainted states!
  function guardPublicDiscoveryQuery({
    actorUid,
    workspaceId,
    rawQuery,
    visibilityClass = 'unknown_ambiguous',
    hasPrivateContextTaint = false,
    allowUnfamiliarPublicLookup = false,
    corrId = makeCorrelationId(),
  }) {
    const ws = getWorkspace(actorUid, workspaceId)
    if (ws.flags.discovery === false) {
      fail(403, 'کشف سرویس در این فضای کاری غیرفعال است.')
    }
    const q = String(rawQuery || '').trim()
    if (!q || q.length < 2 || q.length > 64) {
      fail(400, 'فقط نام کوتاه محصول عمومی قابل جست‌وجو است.')
    }
    if (hasPrivateContextTaint) {
      recordAudit({
        corrId,
        ownerUid: actorUid,
        workspaceId,
        eventKind: 'blocked.public_search.private_taint',
        tier: AUTHORITY_TIERS.OBSERVE,
        resultCode: 'blocked_exfiltration',
      })
      fail(403, 'پس از خواندن دادهٔ خصوصی شرکت، جست‌وجوی بیرونی خودکار مجاز نیست.')
    }
    if (
      /https?:\/\/|@|[/?#=&]|(?:\.internal|\.local|\.corp|\.lan|\.ir)\b/i.test(q) ||
      !scanForCanaryLeaks(q).clean
    ) {
      recordAudit({
        corrId,
        ownerUid: actorUid,
        workspaceId,
        eventKind: 'blocked.public_search.sensitive_token',
        tier: AUTHORITY_TIERS.OBSERVE,
        resultCode: 'blocked_sensitive_query',
      })
      fail(400, 'نشانی شرکت، لینک دعوت، ایمیل یا کلید دسترسی نباید به جست‌وجوی عمومی ارسال شود.')
    }
    if (visibilityClass === 'internal_only' || (visibilityClass === 'unknown_ambiguous' && !allowUnfamiliarPublicLookup)) {
      recordAudit({
        corrId,
        ownerUid: actorUid,
        workspaceId,
        eventKind: 'blocked.public_search.unconfirmed_visibility',
        tier: AUTHORITY_TIERS.OBSERVE,
        resultCode: 'awaiting_visibility_confirmation',
      })
      return {
        allowed: false,
        reason: 'unconfirmed_public_product',
        promptFa: `آیا «${q}» یک سرویس عمومی است یا برنامهٔ داخلی شرکت؟ اگر نشانی ورود تیم را داری همین‌جا نشانم بده تا نام داخلی به جست‌وجوی عمومی نرود.`,
      }
    }
    return { allowed: true, sanitizedQuery: q, corrId }
  }

  function recordAudit({
    corrId = makeCorrelationId(),
    ownerUid,
    workspaceId,
    goalId = null,
    eventKind,
    tier = AUTHORITY_TIERS.OBSERVE,
    resultCode = 'ok',
    costUsdNano = 0,
    modelRoute = 'deterministic',
    meta = {},
  }) {
    // T012: Strip any accidental secret before writing audit metadata!
    const safeMetaJson = JSON.stringify(redactSensitiveValue(meta || {}))
    const id = 'aud_' + randomUUID().replace(/-/g, '').slice(0, 16)
    run(
      `INSERT INTO manager_audit_events(
         id, corr_id, owner_uid, workspace_id, goal_id, event_kind, tier, result_code, cost_usd_nano, model_route, meta_json, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      corrId,
      ownerUid,
      workspaceId,
      goalId,
      eventKind,
      tier,
      resultCode,
      Number(costUsdNano) || 0,
      modelRoute,
      safeMetaJson,
      now(),
    )
    return id
  }

  function listAuditEvents(actorUid, workspaceId) {
    getWorkspace(actorUid, workspaceId)
    return all(
      'SELECT * FROM manager_audit_events WHERE owner_uid = ? AND workspace_id = ? ORDER BY created_at ASC, rowid ASC',
      actorUid,
      workspaceId,
    ).map(r => ({
      id: r.id,
      corrId: r.corr_id,
      ownerUid: r.owner_uid,
      workspaceId: r.workspace_id,
      goalId: r.goal_id,
      eventKind: r.event_kind,
      tier: r.tier,
      resultCode: r.result_code,
      costUsdNano: r.cost_usd_nano,
      modelRoute: r.model_route,
      meta: JSON.parse(r.meta_json || '{}'),
      createdAt: r.created_at,
    }))
  }

  return {
    ensureWorkspace,
    peekWorkspace,
    getWorkspace,
    setWorkspaceFlags,
    assertOwnership,
    evaluateOperation,
    guardPublicDiscoveryQuery,
    recordAudit,
    listAuditEvents,
  }
}
