import { z } from 'zod'
import { PROOF_KINDS } from './claims.mjs'

export const SPEECH_ACTS = Object.freeze([
  'ask_explanation',
  'author_text',
  'summarize_or_extract',
  'troubleshoot',
  'inspect_status',
  'compare_or_advise',
  'delegate_or_execute',
  'monitor_or_remind',
  'constrain',
  'steer_or_correct',
  'cancel_or_stop',
  'casual_talk',
])

export const KNOWN_GOAL_OPERATIONS = Object.freeze([
  'explain_concept',
  'draft_text',
  'summarize_content',
  'troubleshoot_device_or_app',
  'inspect_connection_or_readiness',
  'connect_service',
  'purchase_research',
  'price_or_rate_watch',
  'repair_or_warranty_followup',
  'return_or_refund_followup',
  'expense_or_split_calc',
  'route_or_trip_plan',
  'daily_domain_assist',
  'manager_workspace_goal',
  'creator_campaign_goal',
  'code_or_test_task',
  'file_transform_or_archive',
  'schedule_or_remind',
  'steer_active_task',
  'cancel_active_task',
  'casual_conversation',
])

export const CONSTRAINT_OPERATIONS = Object.freeze([
  'external_send',
  'external_publish',
  'deploy',
  'purchase',
  'external_commit',
  'external_cancel',
  'execute',
  'mention_term',
  'general_restriction',
])

const GoalSchema = z.strictObject({
  id: z.string().regex(/^g\d+$/),
  operation: z.enum(KNOWN_GOAL_OPERATIONS),
  subjectRef: z.string().max(160).nullable().optional(),
  subjectTopic: z.string().max(160).nullable().optional(),
  deviceRef: z.string().max(120).nullable().optional(),
  accountRef: z.string().max(120).nullable().optional(),
  revisionRef: z.string().max(120).nullable().optional(),
  destination: z.string().max(120).optional(),
  dependsOn: z.array(z.string().regex(/^g\d+$/)).max(8).default([]),
  doneWhen: z.string().min(2).max(120),
  proofKind: z.enum(PROOF_KINDS).default('draft_text_inline'),
})

const ConstraintSchema = z.strictObject({
  goalId: z.string().regex(/^g\d+$/).nullable().optional(),
  appliesTo: z.array(z.string().regex(/^g\d+$/)).max(12).default([]),
  operation: z.enum(CONSTRAINT_OPERATIONS),
  polarity: z.enum(['deny', 'require']),
  targetRef: z.string().max(120).nullable().optional(),
  scope: z.enum(['turn', 'task', 'today_only', 'persistent']).default('task'),
  expiresAt: z.number().int().nullable().optional(),
  originSpan: z.string().max(240),
})

const OpenQuestionSchema = z.strictObject({
  id: z.string().min(1).max(40),
  field: z.string().min(1).max(80),
  questionFa: z.string().min(4).max(360),
  options: z.array(z.string().min(1).max(120)).max(5).default([]),
  changesActionOrCost: z.boolean().default(true),
})

export const IntentFrameSchema = z.strictObject({
  schemaVersion: z.literal(1),
  speechActs: z.array(z.enum(SPEECH_ACTS)).min(1).max(6),
  goals: z.array(GoalSchema).min(1).max(8),
  constraints: z.array(ConstraintSchema).max(12).default([]),
  references: z
    .array(
      z.strictObject({
        token: z.string().max(120),
        type: z.enum(['project', 'case', 'artifact', 'device', 'account', 'person', 'monitor', 'unknown']),
        canonicalId: z.string().max(160).nullable(),
        ambiguousCandidates: z.array(z.string().max(160)).max(6).default([]),
      }),
    )
    .max(12)
    .default([]),
  openQuestions: z.array(OpenQuestionSchema).max(3).default([]),
  next: z.strictObject({
    kind: z.enum([
      'direct_model_turn',
      'inspect',
      'clarify',
      'execute_domain',
      'compound_connect_then_goal',
      'steer_or_stop',
      'halt',
    ]),
    selectedDomain: z
      .enum(['chat_model', 'daily', 'manager', 'creator', 'developer', 'connections', 'projects', 'csv', 'preferences'])
      .nullable()
      .optional(),
    need: z.string().max(160).optional(),
    targetRef: z.string().max(160).nullable().optional(),
    subjectRef: z.string().max(160).nullable().optional(),
    revisionRef: z.string().max(120).nullable().optional(),
  }),
  replyMode: z.enum(['brief', 'detailed', 'empathetic', 'formal_draft', 'technical']).default('brief'),
})

/**
 * Validates a candidate IntentFrame strictly (`T019`).
 * Unknown operations, cyclic goal dependencies, or unauthorized external IDs fail closed.
 */
export function validateIntentFrame(candidate, { allowedEntityIds = null } = {}) {
  const parsed = IntentFrameSchema.safeParse(candidate)
  if (!parsed.success) {
    return { ok: false, reason: 'invalid_frame_schema', issues: parsed.error.issues }
  }
  const frame = parsed.data
  const goalIds = new Set(frame.goals.map(g => g.id))

  // Verify dependency DAG is acyclic and references existing goal IDs
  const visited = new Set()
  const visiting = new Set()
  const byId = new Map(frame.goals.map(g => [g.id, g]))

  function hasCycle(id) {
    if (visiting.has(id)) return true
    if (visited.has(id)) return false
    visiting.add(id)
    const g = byId.get(id)
    for (const dep of g?.dependsOn || []) {
      if (!goalIds.has(dep) || hasCycle(dep)) return true
    }
    visiting.delete(id)
    visited.add(id)
    return false
  }

  for (const g of frame.goals) {
    if (hasCycle(g.id)) {
      return { ok: false, reason: 'cyclic_or_missing_goal_dependency' }
    }
    if (allowedEntityIds instanceof Set && g.subjectRef && !allowedEntityIds.has(g.subjectRef)) {
      return { ok: false, reason: 'unauthorized_subject_reference', subjectRef: g.subjectRef }
    }
  }

  return { ok: true, frame }
}

/**
 * Bounded JSON repair ONLY for pre-effect structured model frame extraction (`contracts/decision.md` #1).
 * Never invents fields or executes unknown operations.
 */
export function parseOrRepairIntentFrameJson(rawText, opts = {}) {
  if (typeof rawText !== 'string' || !rawText.trim() || rawText.length > 12_000) {
    return { ok: false, repaired: false, reason: 'empty_or_oversized' }
  }
  const stripped = rawText
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim()

  try {
    const direct = JSON.parse(stripped)
    const v = validateIntentFrame(direct, opts)
    return { ...v, repaired: false }
  } catch {
    // Bounded repair: extract first {...} block and strip trailing commas before } or ]
    const firstBrace = stripped.indexOf('{')
    const lastBrace = stripped.lastIndexOf('}')
    if (firstBrace < 0 || lastBrace <= firstBrace) {
      return { ok: false, repaired: false, reason: 'no_json_object' }
    }
    const cleaned = stripped.slice(firstBrace, lastBrace + 1).replace(/,\s*([}\]])/g, '$1')
    try {
      const parsed = JSON.parse(cleaned)
      const v = validateIntentFrame(parsed, opts)
      return { ...v, repaired: true }
    } catch {
      return { ok: false, repaired: false, reason: 'unrecoverable_json' }
    }
  }
}
