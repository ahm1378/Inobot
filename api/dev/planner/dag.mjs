// Multi-Stage Acyclic Subtask DAG Planner with Versioned I/O Contracts & Scoped Failure Isolation (T077 · FR13, FR25 · A18, A25).
//
// Invariants (tasks.md T077):
//   1. Every subtask defines `id`, `dependsOn`, `contractVersion`, required `inputs`, and expected `outputs`.
//   2. Cycles (self-loops or multi-node cycles `A -> B -> C -> A`) and missing dependency IDs are
//      rejected BEFORE execution (`422 cyclic_subtask_dependency` / `unknown_subtask_dependency`)!
//   3. Failure of a node marks ONLY its transitive downstream dependents `'blocked_by_dependency'`;
//      independent sibling nodes & branches continue executing to completion and preserve their versioned outputs!

import { createHash } from 'node:crypto'
import { fail } from '../../store.mjs'

function sha256Hex(val) {
  return createHash('sha256').update(String(val)).digest('hex')
}

export function validateAndSortSubtaskDag(nodes = []) {
  if (!Array.isArray(nodes) || nodes.length === 0) {
    fail(400, 'فهرست زیرکارهای برنامه خالی است.')
  }
  const byId = new Map()
  for (const raw of nodes) {
    const id = String(raw?.id || '').trim()
    if (!id) fail(422, 'شناسهٔ زیرکار نمی‌تواند خالی باشد.')
    if (byId.has(id)) fail(422, `شناسهٔ تکراری زیرکار در برنامه: ${id}`)
    byId.set(id, {
      id,
      title: String(raw.title || id),
      dependsOn: [...new Set((raw.dependsOn || []).map(String))],
      contractVersion: Number(raw.contractVersion || 1),
      requiredInputs: Array.isArray(raw.requiredInputs) ? raw.requiredInputs : [],
      expectedOutputs: Array.isArray(raw.expectedOutputs) ? raw.expectedOutputs : [],
      meta: raw.meta || {},
    })
  }

  for (const node of byId.values()) {
    for (const dep of node.dependsOn) {
      if (!byId.has(dep)) {
        throw Object.assign(new Error(`وابستگی ناشناخته در زیرکار (${node.id} -> ${dep}).`), {
          status: 422,
          public: true,
          code: 'unknown_subtask_dependency',
          nodeId: node.id,
          missingDependency: dep,
        })
      }
    }
  }

  // Kahn's topological sort to prove DAG acyclicity:
  const inDegree = new Map()
  const dependents = new Map()
  for (const node of byId.values()) {
    inDegree.set(node.id, node.dependsOn.length)
    dependents.set(node.id, [])
  }
  for (const node of byId.values()) {
    for (const dep of node.dependsOn) {
      dependents.get(dep).push(node.id)
    }
  }

  const queue = []
  for (const [id, deg] of inDegree.entries()) {
    if (deg === 0) queue.push(id)
  }

  const order = []
  while (queue.length > 0) {
    const cur = queue.shift()
    order.push(byId.get(cur))
    for (const nextId of dependents.get(cur)) {
      const nextDeg = inDegree.get(nextId) - 1
      inDegree.set(nextId, nextDeg)
      if (nextDeg === 0) queue.push(nextId)
    }
  }

  if (order.length !== byId.size) {
    const cycleMembers = [...inDegree.entries()].filter(([, deg]) => deg > 0).map(([id]) => id)
    throw Object.assign(
      new Error(`چرخهٔ غیرمجاز در گراف وابستگی زیرکارها شناسایی شد: ${cycleMembers.join(' -> ')}`),
      {
        status: 422,
        public: true,
        code: 'cyclic_subtask_dependency',
        cycleMembers,
      },
    )
  }

  return { order, byId, dependents }
}

export async function executeSubtaskDag({
  nodes,
  initialInputs = {},
  executeNodeFn, // async ({ node, resolvedInputs, inputVersionDigest }) => outputsObject
}) {
  const { order } = validateAndSortSubtaskDag(nodes)
  const states = new Map() // id -> { status, outputs, outputVersionDigest, error, blockedBy }

  for (const node of order) {
    const failedDeps = node.dependsOn.filter(depId => {
      const st = states.get(depId)?.status
      return st !== 'completed'
    })

    if (failedDeps.length > 0) {
      states.set(node.id, {
        id: node.id,
        status: 'blocked_by_dependency',
        contractVersion: node.contractVersion,
        blockedBy: failedDeps,
        outputs: null,
        outputVersionDigest: null,
        error: null,
      })
      continue
    }

    // Collect upstream outputs & verify requiredInputs contract:
    const mergedUpstream = { ...initialInputs }
    for (const depId of node.dependsOn) {
      Object.assign(mergedUpstream, states.get(depId).outputs || {})
    }

    const missingInputs = node.requiredInputs.filter(k => !(k in mergedUpstream))
    if (missingInputs.length > 0) {
      states.set(node.id, {
        id: node.id,
        status: 'failed',
        contractVersion: node.contractVersion,
        blockedBy: [],
        outputs: null,
        outputVersionDigest: null,
        error: `missing_contract_inputs:${missingInputs.join(',')}`,
      })
      continue
    }

    const inputVersionDigest = sha256Hex(
      JSON.stringify({
        contractVersion: node.contractVersion,
        inputs: Object.fromEntries(node.requiredInputs.map(k => [k, mergedUpstream[k]])),
      }),
    )

    try {
      const rawOut = (await executeNodeFn({ node, resolvedInputs: mergedUpstream, inputVersionDigest })) || {}
      const missingOutputs = node.expectedOutputs.filter(k => !(k in rawOut))
      if (missingOutputs.length > 0) {
        throw new Error(`missing_contract_outputs:${missingOutputs.join(',')}`)
      }
      const outputVersionDigest = sha256Hex(
        JSON.stringify({
          contractVersion: node.contractVersion,
          outputs: rawOut,
        }),
      )
      states.set(node.id, {
        id: node.id,
        status: 'completed',
        contractVersion: node.contractVersion,
        inputVersionDigest,
        outputVersionDigest,
        blockedBy: [],
        outputs: rawOut,
        error: null,
      })
    } catch (err) {
      states.set(node.id, {
        id: node.id,
        status: 'failed',
        contractVersion: node.contractVersion,
        inputVersionDigest,
        outputVersionDigest: null,
        blockedBy: [],
        outputs: null,
        error: String(err?.message || err),
      })
    }
  }

  const results = order.map(n => states.get(n.id))
  return {
    allCompleted: results.every(r => r.status === 'completed'),
    completedIds: results.filter(r => r.status === 'completed').map(r => r.id),
    failedIds: results.filter(r => r.status === 'failed').map(r => r.id),
    blockedIds: results.filter(r => r.status === 'blocked_by_dependency').map(r => r.id),
    resultsById: Object.fromEntries(results.map(r => [r.id, r])),
    results,
  }
}
