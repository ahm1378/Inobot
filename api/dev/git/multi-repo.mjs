// Coordinated Multi-Repo Change Graph, Consumer Contract Verification & Ordered Release Gate (T096 · FR25 · A18, A25).
//
// Invariants (tasks.md T096 & platform-matrix.md):
//   1. Models producer -> consumer repository dependencies as a DAG, computing the exact topological
//      build, contract-test, and publish order (`publishOrder`).
//   2. BEFORE allowing ANY repository in a coupled dependency chain to publish/deliver as final, runs
//      every consumer's contract verification against its upstream producer's candidate output!
//   3. CRITICAL ACCEPTANCE INVARIANT ("شکست مصرف‌کننده مانع تحویل زنجیرهٔ ناسازگار شود و خروجی موفق دیگر حفظ شود"):
//      If consumer repo `C` fails contract verification against producer repo `P`, BOTH `P` and `C`
//      (the entire incompatible connected chain) are withheld from final delivery (`blockedChainRepos`),
//      while verified independent repositories (`independentRepoD`) preserve their successful deliverables!

import { validateAndSortSubtaskDag } from '../planner/dag.mjs'

export async function executeCoordinatedMultiRepoPlan({
  repos = [], // [{ repoId, dependsOnRepos: [], buildAndTestFn: async ({ upstreamOutputs }) => { patch, contractExport, passed } }]
}) {
  const dagNodes = repos.map(r => ({
    id: r.repoId,
    dependsOn: r.dependsOnRepos || [],
  }))
  const { order, byId, dependents } = validateAndSortSubtaskDag(dagNodes)
  const repoSpecs = new Map(repos.map(r => [r.repoId, r]))

  const buildOutcomes = new Map() // repoId -> { passed, patch, contractExport, error }

  // Phase 1: Topological build & consumer contract verification across all repos:
  for (const node of order) {
    const spec = repoSpecs.get(node.id)
    const upstreamFailed = node.dependsOn.some(depId => !buildOutcomes.get(depId)?.passed)
    if (upstreamFailed) {
      buildOutcomes.set(node.id, {
        repoId: node.id,
        passed: false,
        reason: 'upstream_producer_failed',
        patch: null,
        contractExport: null,
      })
      continue
    }

    const upstreamOutputs = {}
    for (const depId of node.dependsOn) {
      upstreamOutputs[depId] = buildOutcomes.get(depId).contractExport
    }

    try {
      const res = await spec.buildAndTestFn({ upstreamOutputs })
      buildOutcomes.set(node.id, {
        repoId: node.id,
        passed: res?.passed !== false,
        reason: res?.passed === false ? res?.reason || 'consumer_contract_failed' : null,
        patch: res?.patch || '',
        contractExport: res?.contractExport || {},
      })
    } catch (err) {
      buildOutcomes.set(node.id, {
        repoId: node.id,
        passed: false,
        reason: String(err?.message || err),
        patch: null,
        contractExport: null,
      })
    }
  }

  // Phase 2: Backward & forward chain propagation!
  // If a consumer fails against a producer, the producer MUST NOT publish a breaking contract either!
  const blockedChainSet = new Set()

  function markUpstreamAndDownstreamBlocked(startId) {
    const stack = [startId]
    while (stack.length > 0) {
      const cur = stack.pop()
      if (blockedChainSet.has(cur)) continue
      blockedChainSet.add(cur)
      const node = byId.get(cur)
      for (const up of node?.dependsOn || []) {
        if (!blockedChainSet.has(up)) stack.push(up)
      }
      for (const down of dependents.get(cur) || []) {
        if (!blockedChainSet.has(down)) stack.push(down)
      }
    }
  }

  for (const [repoId, out] of buildOutcomes.entries()) {
    if (!out.passed) {
      markUpstreamAndDownstreamBlocked(repoId)
    }
  }

  const publishOrder = order.map(n => n.id).filter(id => !blockedChainSet.has(id))
  const deliverableRepos = publishOrder.map(id => ({
    repoId: id,
    status: 'ready_to_deliver',
    patch: buildOutcomes.get(id).patch,
  }))
  const blockedChainRepos = order
    .map(n => n.id)
    .filter(id => blockedChainSet.has(id))
    .map(id => ({
      repoId: id,
      status: buildOutcomes.get(id).passed ? 'held_by_consumer_contract_failure' : 'failed_verification',
      reason: buildOutcomes.get(id).reason || 'downstream_consumer_incompatible',
      preservedDraftPatch: buildOutcomes.get(id).patch,
    }))

  return {
    allChainsCompatible: blockedChainSet.size === 0,
    publishOrder,
    deliverableRepos,
    blockedChainRepos,
  }
}
