/**
 * Lightweight Single-Owner Acyclic Task Dependency Graph (`T048`, `contracts/evidence.md`).
 *
 * Connects execution steps with explicit goal, required proof, deadline, stop condition,
 * device requirement, and grant expiry. Rejects cross-owner nodes and dependency cycles.
 */
export function createTaskDependencyGraph({ ownerUid, now = Date.now } = {}) {
  if (!ownerUid || typeof ownerUid !== 'string') {
    throw new Error('TaskDependencyGraph requires a valid ownerUid')
  }
  const nodes = new Map()

  function validateAcyclic() {
    // 0 = unvisited, 1 = visiting (gray), 2 = visited (black)
    const color = new Map()

    function dfs(id) {
      const st = color.get(id) || 0
      if (st === 1) {
        throw new Error(`Cycle detected in task dependency graph at node "${id}"`)
      }
      if (st === 2) return
      color.set(id, 1)
      const node = nodes.get(id)
      if (node) {
        for (const depId of node.dependsOn) {
          dfs(depId)
        }
      }
      color.set(id, 2)
    }

    for (const id of nodes.keys()) {
      if ((color.get(id) || 0) === 0) dfs(id)
    }
    return true
  }

  function addNode({
    id,
    ownerUid: nodeOwner,
    goal,
    proofKind = 'tool_receipt',
    deadlineAt = null,
    stopCondition = null,
    requiredDevice = null,
    grantExpiresAt = null,
    dependsOn = [],
    status = 'pending',
    receiptRef = null,
  }) {
    if (!id || typeof id !== 'string') throw new Error('TaskNode id is required')
    if (nodeOwner !== ownerUid) {
      throw new Error(`Cross-owner task node forbidden: expected owner "${ownerUid}", got "${nodeOwner}"`)
    }
    if (nodes.has(id)) {
      throw new Error(`Duplicate TaskNode id "${id}"`)
    }
    if (dependsOn.includes(id)) {
      throw new Error(`Cycle detected: TaskNode "${id}" cannot depend on itself`)
    }
    const record = {
      id,
      ownerUid,
      goal: String(goal || id),
      proofKind,
      deadlineAt: deadlineAt ?? null,
      stopCondition: stopCondition ?? null,
      requiredDevice: requiredDevice ?? null,
      grantExpiresAt: grantExpiresAt ?? null,
      dependsOn: [...new Set(dependsOn)],
      status,
      receiptRef,
      createdAt: now(),
    }
    nodes.set(id, record)
    try {
      // Validate cycle immediately whenever all referenced dependencies are already registered
      if (record.dependsOn.every(d => nodes.has(d))) {
        validateAcyclic()
      }
    } catch (err) {
      nodes.delete(id)
      throw err
    }
    return record
  }

  function markNodeVerified(id, receiptRef) {
    const n = nodes.get(id)
    if (!n) throw new Error(`Unknown TaskNode "${id}"`)
    n.status = 'verified'
    n.receiptRef = receiptRef || null
    n.verifiedAt = now()
    return n
  }

  function serializeNodes() {
    validateAcyclic()
    return [...nodes.values()].map(n => ({ ...n, dependsOn: [...n.dependsOn] }))
  }

  return {
    ownerUid,
    addNode,
    markNodeVerified,
    validateAcyclic,
    serializeNodes,
  }
}
