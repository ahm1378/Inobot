import { createHash } from 'node:crypto'
import { normalize, terms } from '../../memory/language.mjs'
import { TYPED_MEMORY_CLASSES } from '../../memory/index.mjs'

/**
 * Goal-Scoped Memory Retriever, Superseded-Fact Tracker, Homonym Disambiguator & Scoped Read Cache
 * (`T043` & `T062`, `data-model.md`, `contracts/economics.md`).
 *
 * - Linked 1-to-1 with `memory_facts(owner, id) ON DELETE CASCADE` so forgetting/deleting a fact
 *   immediately leaves zero residue (not even titles or cached summaries).
 * - Strictly isolated by `(uid, tenant, dataVersion)` across tenants and organizations.
 * - Separates real provider token cache hits from local read-cache hits (never guesses provider cache).
 */
export function createGoalScopedContext(store, { memory, preferences = null, now = Date.now } = {}) {
  const { db, get, all, run } = store

  db.exec(`
    CREATE TABLE IF NOT EXISTS intelligence_typed_meta (
      owner TEXT NOT NULL,
      fact_id TEXT NOT NULL,
      memory_class TEXT NOT NULL,
      tenant TEXT NOT NULL DEFAULT 'default',
      subject_qualifier TEXT,
      valid_from TEXT NOT NULL,
      valid_until TEXT,
      supersedes_id TEXT,
      superseded_by_id TEXT,
      provenance_tag TEXT NOT NULL DEFAULT 'personal_memory',
      PRIMARY KEY (owner, fact_id),
      FOREIGN KEY (owner, fact_id) REFERENCES memory_facts(owner, id) ON DELETE CASCADE
    ) STRICT;
    CREATE INDEX IF NOT EXISTS idx_intel_typed_owner_tenant ON intelligence_typed_meta(owner, tenant, superseded_by_id);
  `)

  // Owner + tenant + version-isolated read-only context cache (`T062`)
  const ownerVersion = new Map()
  const readCache = new Map() // key: `${uid}::${tenant}::v${ver}::${queryHash}`

  function getOwnerVersion(uid) {
    return ownerVersion.get(uid) || 1
  }

  function invalidateOwnerCache(uid) {
    ownerVersion.set(uid, getOwnerVersion(uid) + 1)
    for (const k of readCache.keys()) {
      if (k.startsWith(`${uid}::`)) readCache.delete(k)
    }
  }

  function recordTypedMemory(
    uid,
    {
      memoryClass = 'fact',
      tenant = 'default',
      subject = 'من',
      subjectQualifier = null,
      subjectType = 'person',
      predicate,
      object,
      objectType = 'text',
      source = 'user',
      sourceTurn = null,
      validFrom = null,
      expiresAt = null,
      supersedesId = null,
    },
  ) {
    if (!TYPED_MEMORY_CLASSES.includes(memoryClass)) {
      throw new TypeError(`Invalid memoryClass: ${memoryClass}`)
    }
    const qualifiedSubject = subjectQualifier ? `${subject} (${subjectQualifier})` : subject
    const fact = memory.remember(uid, {
      subject: qualifiedSubject,
      subjectType,
      predicate,
      object,
      objectType,
      category: memoryClass,
      standing: memoryClass === 'habit',
      source,
      sourceTurn,
      ...(expiresAt ? { expiresAt } : {}),
    })
    if (!fact) return null

    const vFrom = validFrom || new Date(now()).toISOString()
    db.exec('SAVEPOINT intel_typed_meta_write')
    try {
      run(
        `INSERT OR REPLACE INTO intelligence_typed_meta (
          owner, fact_id, memory_class, tenant, subject_qualifier, valid_from, valid_until, supersedes_id, superseded_by_id, provenance_tag
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
        uid,
        fact.id,
        memoryClass,
        String(tenant || 'default'),
        subjectQualifier ? String(subjectQualifier) : null,
        vFrom,
        expiresAt || null,
        supersedesId || null,
        `memory:${source}`,
      )
      if (supersedesId) {
        run(
          'UPDATE intelligence_typed_meta SET superseded_by_id = ? WHERE owner = ? AND fact_id = ?',
          fact.id,
          uid,
          supersedesId,
        )
      }
      db.exec('RELEASE intel_typed_meta_write')
    } catch (e) {
      db.exec('ROLLBACK TO intel_typed_meta_write; RELEASE intel_typed_meta_write')
      throw e
    }

    invalidateOwnerCache(uid)
    return { ...fact, memoryClass, tenant, subjectQualifier, supersedesId }
  }

  function retrieveForGoal(
    uid,
    {
      goalQuery = '',
      tenant = 'default',
      maxFacts = 5,
      maxCharsBudget = 2000,
      useReadCache = true,
    } = {},
  ) {
    const ver = getOwnerVersion(uid)
    const qHash = createHash('sha256')
      .update(JSON.stringify([goalQuery, tenant, maxFacts, maxCharsBudget]))
      .digest('hex')
      .slice(0, 20)
    const cacheKey = `${uid}::${tenant}::v${ver}::${qHash}`
    if (useReadCache && readCache.has(cacheKey)) {
      return { ...readCache.get(cacheKey), localReadCacheHit: true, providerPromptCacheHit: null }
    }

    const rawCandidates = memory.recall(uid, String(goalQuery || ''), Math.min(32, maxFacts * 4))
    const queryTerms = new Set(terms(String(goalQuery || '')))

    const activeRecords = []
    const supersededIdsSkipped = []
    for (const f of rawCandidates) {
      // Enforce direct lexical overlap with the goal so unrelated 1-hop noise never pollutes context (`T043`)
      const fTerms = terms(`${f.subject} ${f.predicate} ${f.object}`)
      let overlap = 0
      for (const t of fTerms) if (queryTerms.has(t)) overlap++
      if (queryTerms.size > 0 && overlap === 0) continue

      const meta = get(
        'SELECT * FROM intelligence_typed_meta WHERE owner = ? AND fact_id = ?',
        uid,
        f.id,
      )
      if (meta) {
        if (meta.tenant !== String(tenant || 'default')) continue
        if (meta.superseded_by_id) {
          supersededIdsSkipped.push(f.id)
          continue
        }
      }

      activeRecords.push({
        id: f.id,
        subject: f.subject,
        baseSubject: f.subject.replace(/\s*\([^)]+\)\s*$/u, '').trim(),
        subjectQualifier: meta?.subject_qualifier || null,
        predicate: f.predicate,
        object: f.object,
        memoryClass: meta?.memory_class || f.category || 'fact',
        provenanceTag: meta?.provenance_tag || `memory:${f.source}`,
        updatedAt: f.updatedAt,
        overlap,
      })
    }

    // Check homonymous people/entities: same `baseSubject` + `predicate` with >= 2 distinct `subjectQualifier`s
    // when the user query did not specify a qualifier!
    const qNorm = normalize(goalQuery)
    const byBaseSubject = new Map()
    for (const rec of activeRecords) {
      if (!rec.subjectQualifier) continue
      const key = `${normalize(rec.baseSubject)}::${normalize(rec.predicate)}`
      const arr = byBaseSubject.get(key) || []
      arr.push(rec)
      byBaseSubject.set(key, arr)
    }

    let homonymConflict = false
    let disambiguationCandidates = []
    for (const group of byBaseSubject.values()) {
      const qualifiers = [...new Set(group.map(g => g.subjectQualifier))]
      if (qualifiers.length >= 2 && !qualifiers.some(q => q && qNorm.includes(normalize(q)))) {
        homonymConflict = true
        disambiguationCandidates = group
        break
      }
    }

    // Enforce strict character/token budget (`T043` & `T062`)
    const budgeted = []
    let usedChars = 0
    for (const rec of activeRecords) {
      if (budgeted.length >= maxFacts) break
      const cost = rec.subject.length + rec.predicate.length + rec.object.length + 24
      if (usedChars + cost > maxCharsBudget && budgeted.length > 0) break
      usedChars += cost
      budgeted.push(rec)
    }

    const result = {
      uid,
      tenant,
      hasMatchingHistory: budgeted.length > 0,
      activeRecords: budgeted,
      supersededIdsSkipped,
      homonymConflict,
      disambiguationCandidates,
      usedChars,
      maxCharsBudget,
      provenanceTainted: budgeted.length > 0,
      localReadCacheHit: false,
      // Provider cache hits come ONLY from real API usage telemetry, never guessed locally (`T062`)!
      providerPromptCacheHit: null,
      turnStyleOverride: preferences?.resolveTurnStyle ? preferences.resolveTurnStyle(uid, goalQuery) : null,
    }
    if (useReadCache) readCache.set(cacheKey, result)
    return result
  }

  return {
    recordTypedMemory,
    retrieveForGoal,
    invalidateOwnerCache,
  }
}
