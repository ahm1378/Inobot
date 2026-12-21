import { z } from 'zod'

export const INTELLIGENCE_MODES = Object.freeze(['legacy', 'shadow', 'candidate_b', 'candidate'])

export const DEFAULT_COMPONENTS = Object.freeze({
  unifiedIntent: true,
  stagedTools: true,
  scopedMemory: true,
  selectiveReview: true,
  costRouting: true,
  boundedRepair: true,
  experienceTransfer: true,
})

const modeUpdateSchema = z.strictObject({
  targetUid: z.string().min(1).max(120).optional(),
  mode: z.enum(['legacy', 'shadow', 'candidate_b', 'candidate']),
  ablate: z.array(z.enum([
    'unifiedIntent',
    'stagedTools',
    'scopedMemory',
    'selectiveReview',
    'costRouting',
    'boundedRepair',
    'experienceTransfer',
  ])).max(10).optional(),
})

export function createIntelligenceFlagController(store, { env = process.env, opts = {}, now = Date.now } = {}) {
  const { db, read, put, run, all } = store

  db.exec(`
    CREATE TABLE IF NOT EXISTS intelligence_shadow_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      uid TEXT NOT NULL,
      turn_id TEXT NOT NULL,
      mode TEXT NOT NULL,
      proposed_route TEXT NOT NULL,
      speech_acts_json TEXT NOT NULL,
      constraints_count INTEGER NOT NULL DEFAULT 0,
      has_ambiguity INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS idx_intel_shadow_uid ON intelligence_shadow_logs(uid, turn_id);
  `)

  function parseEnvAblations() {
    const raw = opts.intelligenceAblate || env.INTELLIGENCE_ABLATE || ''
    if (Array.isArray(raw)) return raw.filter(k => Object.hasOwn(DEFAULT_COMPONENTS, k))
    if (typeof raw === 'string' && raw.trim()) {
      return raw.split(',').map(s => s.trim()).filter(k => Object.hasOwn(DEFAULT_COMPONENTS, k))
    }
    return []
  }

  // Default to 'legacy' for real production accounts until G5 gate approval (`HANDOFF` §2).
  function defaultGlobalMode() {
    const configured = opts.intelligenceMode || env.INTELLIGENCE_MODE
    if (INTELLIGENCE_MODES.includes(configured)) return configured
    const globalSaved = read('_', 'intelligence-mode')
    if (globalSaved && INTELLIGENCE_MODES.includes(globalSaved.mode)) return globalSaved.mode
    return 'legacy'
  }

  function resolveForAccount(uid) {
    const acct = uid ? read(uid, 'intelligence-mode') : null
    const globalCfg = read('_', 'intelligence-mode')
    const mode = (acct && INTELLIGENCE_MODES.includes(acct.mode)) ? acct.mode : defaultGlobalMode()
    const ablatedList = [
      ...new Set([
        ...parseEnvAblations(),
        ...(Array.isArray(globalCfg?.ablate) ? globalCfg.ablate : []),
        ...(Array.isArray(acct?.ablate) ? acct.ablate : []),
      ]),
    ]

    // Arm B (`candidate_b`) enables ONLY `unifiedIntent` with existing tools/memory/review (`research.md`, `acceptance.md`).
    const baseComponents =
      mode === 'legacy'
        ? {
            unifiedIntent: false,
            stagedTools: false,
            scopedMemory: false,
            selectiveReview: false,
            costRouting: false,
            boundedRepair: false,
            experienceTransfer: false,
          }
        : mode === 'candidate_b'
          ? {
              unifiedIntent: true,
              stagedTools: false,
              scopedMemory: false,
              selectiveReview: false,
              costRouting: false,
              boundedRepair: false,
              experienceTransfer: false,
            }
          : { ...DEFAULT_COMPONENTS }

    for (const k of ablatedList) {
      if (Object.hasOwn(baseComponents, k)) baseComponents[k] = false
    }

    return {
      mode,
      isLegacyExecution: mode === 'legacy' || mode === 'shadow',
      isShadow: mode === 'shadow',
      isCandidateExecution: mode === 'candidate_b' || mode === 'candidate',
      ablated: ablatedList,
      components: baseComponents,
    }
  }

  function configureByAdmin(body) {
    const parsed = modeUpdateSchema.parse(body || {})
    const scopeUid = parsed.targetUid || '_'
    put(scopeUid, 'intelligence-mode', {
      mode: parsed.mode,
      ablate: parsed.ablate || [],
      updatedAt: now(),
    })
    return resolveForAccount(parsed.targetUid || null)
  }

  // Strictly zero-PII, zero-effect, zero-billing shadow decision recorder (`T007`, `constitution.md` #6).
  function recordShadowDecision(uid, turnId, frameSummary = {}) {
    if (!uid || !turnId) return
    run(
      `INSERT INTO intelligence_shadow_logs (
        uid, turn_id, mode, proposed_route, speech_acts_json, constraints_count, has_ambiguity, created_at
      ) VALUES (?, ?, 'shadow', ?, ?, ?, ?, ?)`,
      uid,
      turnId,
      String(frameSummary.proposedRoute || 'unknown').slice(0, 60),
      JSON.stringify(Array.isArray(frameSummary.speechActs) ? frameSummary.speechActs.slice(0, 8) : []),
      Number(frameSummary.constraintsCount || 0),
      frameSummary.hasAmbiguity ? 1 : 0,
      now(),
    )
  }

  function listShadowLogs(uid, limit = 50) {
    return all(
      'SELECT turn_id AS turnId, mode, proposed_route AS proposedRoute, speech_acts_json AS speechActsJson, constraints_count AS constraintsCount, has_ambiguity AS hasAmbiguity, created_at AS createdAt FROM intelligence_shadow_logs WHERE uid=? ORDER BY id DESC LIMIT ?',
      uid,
      Math.min(200, Math.max(1, Number(limit) || 50)),
    ).map(r => ({
      ...r,
      speechActs: JSON.parse(r.speechActsJson || '[]'),
      hasAmbiguity: Boolean(r.hasAmbiguity),
    }))
  }

  return {
    resolveForAccount,
    configureByAdmin,
    recordShadowDecision,
    listShadowLogs,
  }
}
