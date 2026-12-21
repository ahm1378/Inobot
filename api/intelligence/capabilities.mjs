import { normalizeWithSpanMap } from './normalize.mjs'

function tokenizeNormalized(text) {
  const { canonical } = normalizeWithSpanMap(text)
  return canonical
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .map(t => t.replace(/(?:های|ها|ام|ات|اش|مون|تون|شون)$/u, ''))
    .filter(t => t.length >= 2)
}

function boundedEditDistanceOne(a, b) {
  if (a === b) return true
  if (a.length < 4 || b.length < 4 || Math.abs(a.length - b.length) > 1) return false
  let i = 0
  let j = 0
  let edits = 0
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      i++
      j++
    } else {
      edits++
      if (edits > 1) return false
      if (a.length > b.length) i++
      else if (b.length > a.length) j++
      else {
        i++
        j++
      }
    }
  }
  if (i < a.length || j < b.length) edits++
  return edits <= 1
}

/**
 * Authorized Capability Index & Staged Tool Retriever (`T036`, `contracts/evidence.md`).
 *
 * Indexes each owner's authorized capabilities with input/output types, side-effect class,
 * execution environment, freshness timestamp, and aliases. Grant revocation immediately evicts entries.
 */
export function createCapabilityIndex({ now = Date.now } = {}) {
  // key: `${ownerUid}::${id}`
  const entries = new Map()

  function registerCapability({
    ownerUid,
    id,
    name,
    title = '',
    description = '',
    inputTypes = [],
    outputTypes = [],
    effectClass = 'read_only',
    environment = 'server',
    aliases = [],
    grantId = null,
    schemaJson = '{}',
    freshnessTs = now(),
  }) {
    if (!ownerUid || !id || !name) throw new Error('ownerUid, id, and name are required')
    const searchBag = [
      name,
      title,
      description,
      ...aliases,
      ...inputTypes,
      ...outputTypes,
      environment,
    ].join(' ')
    const record = {
      ownerUid,
      id,
      name,
      title,
      description,
      inputTypes,
      outputTypes,
      effectClass,
      environment,
      aliases,
      grantId,
      schemaBytes: Buffer.byteLength(typeof schemaJson === 'string' ? schemaJson : JSON.stringify(schemaJson)),
      freshnessTs,
      tokens: tokenizeNormalized(searchBag),
    }
    entries.set(`${ownerUid}::${id}`, record)
    return record
  }

  function revokeGrant(ownerUid, grantId) {
    let evicted = 0
    for (const [key, rec] of entries.entries()) {
      if (rec.ownerUid === ownerUid && rec.grantId === grantId) {
        entries.delete(key)
        evicted++
      }
    }
    return { evicted }
  }

  function removeCapability(ownerUid, id) {
    return entries.delete(`${ownerUid}::${id}`)
  }

  function clearOwner(ownerUid) {
    let evicted = 0
    for (const [key, rec] of entries.entries()) {
      if (rec.ownerUid === ownerUid) {
        entries.delete(key)
        evicted++
      }
    }
    return { evicted }
  }

  function scoreCapability(rec, queryTokens) {
    let score = 0
    for (const qt of queryTokens) {
      if (rec.tokens.includes(qt)) {
        score += 3
      } else if (rec.tokens.some(rt => rt.includes(qt) || qt.includes(rt))) {
        score += 1.5
      } else if (rec.tokens.some(rt => boundedEditDistanceOne(qt, rt))) {
        score += 1.25
      }
    }
    return score
  }

  /**
   * Staged retrieval: Stage 1 = top 5, Stage 2 = top 12, Stage 3 = full authorized budget.
   * Never considers capabilities belonging to any other `ownerUid`.
   */
  function retrieveStaged(
    ownerUid,
    query,
    { stage = 1, stageLimits = [5, 12, 64], environmentFilter = null } = {},
  ) {
    const qTokens = tokenizeNormalized(query)
    const owned = []
    let totalAuthorizedBytes = 0
    for (const rec of entries.values()) {
      if (rec.ownerUid !== ownerUid) continue
      if (environmentFilter && rec.environment !== environmentFilter && rec.environment !== 'any') continue
      totalAuthorizedBytes += rec.schemaBytes
      owned.push({
        rec,
        score: scoreCapability(rec, qTokens),
      })
    }

    owned.sort((a, b) => b.score - a.score || b.rec.freshnessTs - a.rec.freshnessTs)
    const idx = Math.max(0, Math.min(stage - 1, stageLimits.length - 1))
    const limit = stageLimits[idx]
    const selected = owned.slice(0, limit).map(x => ({
      id: x.rec.id,
      name: x.rec.name,
      title: x.rec.title,
      ownerUid: x.rec.ownerUid,
      effectClass: x.rec.effectClass,
      environment: x.rec.environment,
      schemaBytes: x.rec.schemaBytes,
      score: x.score,
    }))
    const selectedBytes = selected.reduce((sum, item) => sum + item.schemaBytes, 0)

    return {
      stage,
      limit,
      totalAuthorizedCount: owned.length,
      selected,
      totalAuthorizedBytes,
      selectedBytes,
      savedBytes: Math.max(0, totalAuthorizedBytes - selectedBytes),
    }
  }

  return {
    registerCapability,
    revokeGrant,
    removeCapability,
    clearOwner,
    retrieveStaged,
  }
}

export function scoreLiveToolMapForTurn(queryText, toolsObj, { softGroupBoosts = new Set() } = {}) {
  const qTokens = tokenizeNormalized(queryText)
  const scored = []
  for (const [name, tool] of Object.entries(toolsObj)) {
    if (name === 'tool_search' || name === 'discover_tools') continue
    const bagTokens = tokenizeNormalized(
      [name.replace(/_/g, ' '), tool.title || '', tool.desc || '', ...(tool.keywords || [])].join(' '),
    )
    let score = softGroupBoosts.has(name) ? 0.6 : 0
    for (const qt of qTokens) {
      if (bagTokens.includes(qt)) score += 3
      else if (bagTokens.some(bt => bt.includes(qt) || qt.includes(bt))) score += 1.2
      else if (bagTokens.some(bt => boundedEditDistanceOne(qt, bt))) score += 1.0
    }
    scored.push({ name, score })
  }
  scored.sort((a, b) => b.score - a.score)
  return scored
}
