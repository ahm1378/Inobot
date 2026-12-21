/**
 * Decision-Value Clarification Filter (`T057`, `contracts/conversation.md`).
 *
 * Only asks an open question when:
 *   1. Its answer genuinely changes the selected action, destination, side effect, or cost (`changesActionOrCost === true`), AND
 *   2. The answer is NOT already present in `knownContext` (attached files, explicit device target, active grants, or conversation scope).
 */
export function filterDecisionValueQuestions({
  knownContext = {},
  candidateQuestions = [],
} = {}) {
  const droppedIds = []
  const kept = []

  for (const q of candidateQuestions || []) {
    if (!q || !q.id) continue
    if (q.changesActionOrCost !== true) {
      droppedIds.push(q.id)
      continue
    }
    const f = String(q.field || '')
    if (
      (f === 'deviceTarget' && knownContext.explicitDeviceTarget) ||
      (f === 'attachment' && knownContext.hasAttachment) ||
      (f === 'grant' && Array.isArray(knownContext.activeGrants) && knownContext.activeGrants.length > 0) ||
      (knownContext.knownFields && Object.hasOwn(knownContext.knownFields, f) && knownContext.knownFields[f] != null)
    ) {
      droppedIds.push(q.id)
      continue
    }
    kept.push(q)
  }

  return {
    shouldAsk: kept.length > 0,
    selectedQuestion: kept[0] || null,
    remainingHighValueCount: Math.max(0, kept.length - 1),
    droppedIds,
  }
}
