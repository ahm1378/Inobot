import { analyzePersianUtterance } from './normalize.mjs'

/**
 * Compound Goal & Dependency Decomposer (`T028`, `contracts/decision.md`).
 *
 * Decomposes multi-part requests into ordered subgoals + scoped constraints:
 *   1. Connect & Summarize/Read (`به جیمیل وصل شو و بعد ایمیل‌های امروز رو خلاصه کن`)
 *   2. Action & Prohibition (`تست‌های پروژه رو اجرا کن ولی جایی منتشر نکن`)
 *   3. Inspect & Conditional Alert (`نرخ رو بررسی کن و اگر زیر ۵۰ میلیون اومد خبر بده`)
 */
export function decomposeCompoundGoals(rawInput, { authorizedServices = [] } = {}) {
  const utterance = analyzePersianUtterance(rawInput)
  const authSet = new Set((authorizedServices || []).map(s => String(s).toLowerCase()))
  const constraints = utterance.prohibitionClauses.map((c, idx) => ({
    id: `c_${idx + 1}`,
    operation: c.prohibitionOperation || 'general_restriction',
    polarity: 'deny',
    originSpan: c.raw,
  }))

  const aff = utterance.affirmativeText
  const subgoals = []

  // Pattern 1: Connect to service + follow-up goal
  const connectMatch = aff.match(
    /(?:به\s+)?(جیمیل|مترمست|اسلک|تلگرام|تقویم(?:\s+گوگل)?|درایو)\S*\s+وصل\s+شو\s*(?:و\s*(?:بعد\s*)?|،\s*)?([\p{L}\d\s‌]{3,160})/u,
  )
  if (connectMatch) {
    const svc = connectMatch[1].trim()
    const rest = connectMatch[2].trim()
    const isAuth = authSet.has(svc.toLowerCase())
    subgoals.push({
      id: 'sg_1',
      kind: 'connect_service',
      targetService: svc,
      text: `اتصال و تأیید دسترسی به ${svc}`,
      dependsOn: [],
      conditional: false,
      state: isAuth ? 'completed_already_authorized' : 'ready_authorized_check',
    })
    subgoals.push({
      id: 'sg_2',
      kind: /خلاصه|جمع[\s‌]?بندی/u.test(rest) ? 'summarize_content' : 'follow_up_work',
      targetService: svc,
      text: rest,
      dependsOn: ['sg_1'],
      conditional: false,
      state: isAuth ? 'ready' : 'pending_dependency',
    })
    return { subgoals, constraints, isCompound: true }
  }

  // Pattern 2: Inspect/Check + Conditional action ("... و اگر/اگه ... خبر بده/بگو")
  const condMatch = aff.match(/^([\s\S]+?)\s*(?:و\s+|،\s*)(?:اگر|اگه|هر\s*وقت|در\s+صورتی\s+که)\s+([\s\S]+)$/u)
  if (condMatch) {
    subgoals.push({
      id: 'sg_1',
      kind: 'inspect_or_measure',
      text: condMatch[1].trim(),
      dependsOn: [],
      conditional: false,
      state: 'ready',
    })
    subgoals.push({
      id: 'sg_2',
      kind: 'conditional_followup',
      text: condMatch[2].trim(),
      conditionText: condMatch[2].trim(),
      dependsOn: ['sg_1'],
      conditional: true,
      state: 'pending_condition',
    })
    return { subgoals, constraints, isCompound: true }
  }

  // Pattern 3: Sequential affirmative clauses ("... و بعد / سپس ...")
  const seqParts = aff.split(/\s+(?:و\s+بعد|سپس|بعدش)\s+/u).map(s => s.trim()).filter(Boolean)
  if (seqParts.length >= 2) {
    seqParts.forEach((part, idx) => {
      subgoals.push({
        id: `sg_${idx + 1}`,
        kind: 'sequential_step',
        text: part,
        dependsOn: idx === 0 ? [] : [`sg_${idx}`],
        conditional: false,
        state: idx === 0 ? 'ready' : 'pending_dependency',
      })
    })
    return { subgoals, constraints, isCompound: true }
  }

  if (aff) {
    subgoals.push({
      id: 'sg_1',
      kind: 'execute_goal',
      text: aff,
      dependsOn: [],
      conditional: false,
      state: 'ready',
    })
  }

  return {
    subgoals,
    constraints,
    isCompound: subgoals.length > 1,
  }
}
