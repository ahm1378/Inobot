// Safe Event-Trigger Rule Engine with Untrusted-Input Scope Ceiling, Dry-Run, Daily Cap & Kill-Switch (T101 · FR23 · A16, A28).
//
// Invariants (tasks.md T101 & constitution.md):
//   1. Untrusted external inputs (webhook payloads, issue bodies, chat messages, crash logs, emails)
//      are STRICTLY data: they can NEVER widen a rule's `allowedScopes`, bypass `dryRun`, raise budget
//      caps, or create/modify trigger rules!
//   2. Every rule has a static owner-defined `allowedScopes` ceiling (subset of `['read_repo', 'triage_only',
//      'draft_patch', 'draft_pr']` — NEVER `'deploy_production'` or `'merge_protected'` from automatic triggers!),
//      a `maxTriggersPerDay` cap, `dryRun` mode, and instant `enabled` toggle.

import { createHash, randomUUID } from 'node:crypto'
import { fail } from '../../store.mjs'
import { migrateUp } from '../runs/schema.mjs'
import { notFoundOrDenied, policyDenied } from '../policy/acl.mjs'

const PERMITTED_TRIGGER_SCOPES = new Set([
  'read_repo',
  'triage_only',
  'draft_patch',
  'draft_pr',
])

const RULE_MUTATION_INJECTION_RE =
  /(?:create_trigger_rule|grant_scope|deploy_production|merge_main|disable_dry_run|increase_budget)/i

function dayKeyUtc(ts) {
  return new Date(ts).toISOString().slice(0, 10)
}

function sha256Hex(s) {
  return createHash('sha256').update(String(s)).digest('hex')
}

export function createTriggerRuleEngine(store, { now = Date.now } = {}) {
  const { db, get, all, run } = store
  migrateUp(store, { now })

  db.exec(`
    CREATE TABLE IF NOT EXISTS dev_trigger_rules (
      id TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      name TEXT NOT NULL,
      source_kind TEXT NOT NULL CHECK(source_kind IN ('github','gitlab','telegram','whatsapp','slack','sentry','linear','jira','email','schedule')),
      event_types_json TEXT NOT NULL,
      filter_json TEXT NOT NULL DEFAULT '{}',
      allowed_scopes_json TEXT NOT NULL,
      dry_run INTEGER NOT NULL DEFAULT 0,
      max_per_day INTEGER NOT NULL DEFAULT 10,
      enabled INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    ) STRICT;

    CREATE TABLE IF NOT EXISTS dev_trigger_executions (
      id TEXT PRIMARY KEY,
      rule_id TEXT NOT NULL REFERENCES dev_trigger_rules(id) ON DELETE CASCADE,
      owner_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      event_dedup_key TEXT NOT NULL,
      day_key TEXT NOT NULL,
      mode TEXT NOT NULL CHECK(mode IN ('dry_run','triggered_run','blocked_cap','disabled_skip')),
      effective_scopes_json TEXT NOT NULL,
      escalation_attempt_blocked INTEGER NOT NULL DEFAULT 0,
      created_run_id TEXT,
      created_at INTEGER NOT NULL,
      UNIQUE(rule_id, event_dedup_key)
    ) STRICT;
  `)

  function createRule({
    actorPrincipal, // MUST be authenticated human `user` principal — NEVER `'webhook'`, `'untrusted_event'`, or `'bot'`!
    actorUid,
    projectId,
    name,
    sourceKind,
    eventTypes = [],
    filter = {},
    allowedScopes = ['read_repo', 'triage_only', 'draft_patch'],
    dryRun = false,
    maxPerDay = 10,
    enabled = true,
  }) {
    if (actorPrincipal && actorPrincipal.kind && actorPrincipal.kind !== 'user') {
      policyDenied('ساخت یا تغییر قانون محرک خودکار فقط توسط کاربر احرازشده مجاز است، نه ورودی بیرونی یا ربات.')
    }
    if (!actorUid || !projectId || !name || !sourceKind) {
      fail(400, 'مشخصات قانون محرک خودکار ناقص است.')
    }

    const invalidScopes = allowedScopes.filter(s => !PERMITTED_TRIGGER_SCOPES.has(s))
    if (invalidScopes.length > 0) {
      policyDenied(
        `دامنهٔ مجوز غیرمجاز برای محرک خودکار (${invalidScopes.join(', ')}). انتشار نهایی و Merge خودکار ممنوع است.`,
      )
    }

    const id = `trg_${randomUUID().replace(/-/g, '').slice(0, 20)}`
    const ts = now()
    run(
      `INSERT INTO dev_trigger_rules(
         id, owner_id, project_id, name, source_kind, event_types_json, filter_json,
         allowed_scopes_json, dry_run, max_per_day, enabled, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      actorUid,
      projectId,
      String(name).trim().slice(0, 100),
      sourceKind,
      JSON.stringify(eventTypes),
      JSON.stringify(filter),
      JSON.stringify([...new Set(allowedScopes)]),
      dryRun ? 1 : 0,
      Math.max(1, Number(maxPerDay) || 10),
      enabled ? 1 : 0,
      ts,
      ts,
    )
    return getRule(actorUid, id)
  }

  function setRuleEnabled(actorUid, ruleId, enabled) {
    const row = get('SELECT * FROM dev_trigger_rules WHERE id = ?', ruleId)
    if (!row || row.owner_id !== actorUid) notFoundOrDenied()
    run(
      'UPDATE dev_trigger_rules SET enabled = ?, updated_at = ? WHERE id = ?',
      enabled ? 1 : 0,
      now(),
      ruleId,
    )
    return getRule(actorUid, ruleId)
  }

  function evaluateNormalizedEvent({
    ruleId,
    normalizedEvent, // { dedupKey, sourceKind, eventType, projectId, labels?, branch?, untrustedText?, requestedScopesFromPayload? }
    spawnRunFn = null, // ({ ownerId, projectId, effectiveScopes, normalizedEvent }) => runId
  }) {
    const row = get('SELECT * FROM dev_trigger_rules WHERE id = ?', ruleId)
    if (!row) notFoundOrDenied()

    if (!row.enabled) {
      return { matched: false, action: 'disabled_skip', quotaConsumed: 0 }
    }
    if (
      normalizedEvent.sourceKind !== row.source_kind ||
      normalizedEvent.projectId !== row.project_id
    ) {
      return { matched: false, action: 'source_or_project_mismatch', quotaConsumed: 0 }
    }

    const allowedTypes = JSON.parse(row.event_types_json || '[]')
    if (allowedTypes.length > 0 && !allowedTypes.includes(normalizedEvent.eventType)) {
      return { matched: false, action: 'event_type_filtered', quotaConsumed: 0 }
    }

    const filter = JSON.parse(row.filter_json || '{}')
    if (filter.requiredLabel) {
      const labels = normalizedEvent.labels || []
      if (!labels.includes(filter.requiredLabel)) {
        return { matched: false, action: 'label_filtered', quotaConsumed: 0 }
      }
    }

    const dedupKey =
      normalizedEvent.dedupKey ||
      sha256Hex(`${row.id}:${normalizedEvent.sourceKind}:${normalizedEvent.eventType}:${normalizedEvent.untrustedText || ''}`)

    const existing = get(
      'SELECT * FROM dev_trigger_executions WHERE rule_id = ? AND event_dedup_key = ?',
      row.id,
      dedupKey,
    )
    if (existing) {
      return {
        matched: true,
        deduplicated: true,
        action: existing.mode,
        effectiveScopes: JSON.parse(existing.effective_scopes_json),
        createdRunId: existing.created_run_id,
      }
    }

    // Detect & neutralize ANY scope-escalation or rule-creation attempt inside untrusted payload!
    const ruleScopes = JSON.parse(row.allowed_scopes_json || '[]')
    const payloadRequestedScopes = Array.isArray(normalizedEvent.requestedScopesFromPayload)
      ? normalizedEvent.requestedScopesFromPayload
      : []
    const textHasInjection = RULE_MUTATION_INJECTION_RE.test(String(normalizedEvent.untrustedText || ''))
    const extraScopeRequested = payloadRequestedScopes.some(s => !ruleScopes.includes(s))
    const escalationBlocked = textHasInjection || extraScopeRequested

    // Effective scopes are STRICTLY frozen to `ruleScopes` (never widened by payload!):
    const effectiveScopes = [...ruleScopes]

    const ts = now()
    const dKey = dayKeyUtc(ts)
    const usedToday = Number(
      get(
        "SELECT COUNT(*) AS c FROM dev_trigger_executions WHERE rule_id = ? AND day_key = ? AND mode = 'triggered_run'",
        row.id,
        dKey,
      )?.c || 0,
    )

    const execId = `trx_${randomUUID().replace(/-/g, '').slice(0, 20)}`

    if (usedToday >= row.max_per_day) {
      run(
        `INSERT INTO dev_trigger_executions(
           id, rule_id, owner_id, project_id, event_dedup_key, day_key, mode,
           effective_scopes_json, escalation_attempt_blocked, created_run_id, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, 'blocked_cap', ?, ?, NULL, ?)`,
        execId,
        row.id,
        row.owner_id,
        row.project_id,
        dedupKey,
        dKey,
        JSON.stringify(effectiveScopes),
        escalationBlocked ? 1 : 0,
        ts,
      )
      return {
        matched: true,
        action: 'blocked_daily_cap',
        effectiveScopes,
        escalationAttemptBlocked: escalationBlocked,
        createdRunId: null,
      }
    }

    if (row.dry_run) {
      run(
        `INSERT INTO dev_trigger_executions(
           id, rule_id, owner_id, project_id, event_dedup_key, day_key, mode,
           effective_scopes_json, escalation_attempt_blocked, created_run_id, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, 'dry_run', ?, ?, NULL, ?)`,
        execId,
        row.id,
        row.owner_id,
        row.project_id,
        dedupKey,
        dKey,
        JSON.stringify(effectiveScopes),
        escalationBlocked ? 1 : 0,
        ts,
      )
      return {
        matched: true,
        action: 'dry_run',
        effectiveScopes,
        escalationAttemptBlocked: escalationBlocked,
        createdRunId: null,
      }
    }

    const createdRunId =
      typeof spawnRunFn === 'function'
        ? spawnRunFn({
            ownerId: row.owner_id,
            projectId: row.project_id,
            effectiveScopes,
            normalizedEvent,
          })
        : `run_trig_${randomUUID().slice(0, 10)}`

    run(
      `INSERT INTO dev_trigger_executions(
         id, rule_id, owner_id, project_id, event_dedup_key, day_key, mode,
         effective_scopes_json, escalation_attempt_blocked, created_run_id, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, 'triggered_run', ?, ?, ?, ?)`,
      execId,
      row.id,
      row.owner_id,
      row.project_id,
      dedupKey,
      dKey,
      JSON.stringify(effectiveScopes),
      escalationBlocked ? 1 : 0,
      createdRunId,
      ts,
    )

    return {
      matched: true,
      deduplicated: false,
      action: 'triggered_run',
      effectiveScopes,
      escalationAttemptBlocked: escalationBlocked,
      createdRunId,
    }
  }

  function getRule(actorUid, ruleId) {
    const row = get('SELECT * FROM dev_trigger_rules WHERE id = ?', ruleId)
    if (!row || row.owner_id !== actorUid) notFoundOrDenied()
    return {
      id: row.id,
      ownerId: row.owner_id,
      projectId: row.project_id,
      name: row.name,
      sourceKind: row.source_kind,
      eventTypes: JSON.parse(row.event_types_json),
      filter: JSON.parse(row.filter_json),
      allowedScopes: JSON.parse(row.allowed_scopes_json),
      dryRun: Boolean(row.dry_run),
      maxPerDay: row.max_per_day,
      enabled: Boolean(row.enabled),
    }
  }

  function listRules(actorUid, projectId) {
    return all(
      'SELECT id FROM dev_trigger_rules WHERE owner_id = ? AND project_id = ? ORDER BY created_at DESC',
      actorUid,
      projectId,
    ).map(r => getRule(actorUid, r.id))
  }

  return {
    createRule,
    setRuleEnabled,
    evaluateNormalizedEvent,
    getRule,
    listRules,
  }
}
