import { randomUUID } from 'node:crypto'
import { normalize, terms, entityKey } from './language.mjs'

export const ENTITY_TYPES = Object.freeze(['person', 'organization', 'project', 'place', 'topic'])
export const MEMORY_CATEGORIES = Object.freeze([
  'fact',
  'standing_rule',
  'preference',
  'decision',
  'commitment',
  'habit',
  'project',
  'person',
  'deadline',
])
export const TYPED_MEMORY_CLASSES = Object.freeze(['fact', 'preference', 'decision', 'commitment', 'habit'])
const SELF = entityKey('person', 'من')
const FACT = 'id, subject, predicate, object, subjectType, objectType, category, standing, source, sourceTurn, createdAt, updatedAt, expiresAt'
const ACTIVE = '(expiresAt IS NULL OR expiresAt>?)'
const RECENT = 'updatedAt DESC, rowid DESC'
const placeholders = values => values.map(() => '?').join(',')
const hydrate = row => row && ({ ...row, standing: Boolean(row.standing) })

function assertOwner(userId) {
  // Never normalize authentication identifiers.
  if (typeof userId !== 'string' || !userId.trim() || !userId.isWellFormed() || userId.includes('\0')) {
    throw new TypeError('شناسهٔ کاربر معتبر نیست.')
  }
}

function field(value, maxLength) {
  if (typeof value !== 'string' || !value.isWellFormed() || value.length > maxLength ||
      /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u202a-\u202e\u2066-\u2069]/u.test(value) ||
      !normalize(value)) {
    throw new TypeError('متن حافظه خالی، طولانی یا نامعتبر است.')
  }
  return value.trim()
}

function bounded(limit) {
  if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError('تعداد نتیجه معتبر نیست.')
  return Math.min(limit, 200)
}

// Canonical UTC values sort chronologically in SQLite, including at the boundary.
function expiry(value) {
  if (value == null) return null
  if (typeof value === 'string' && Number.isFinite(Date.parse(value))) {
    const iso = new Date(value).toISOString()
    if (iso.length === 24 && (iso === value || iso.replace('.000Z','Z') === value)) return iso
  }
  throw new TypeError('زمان پایان اعتبار معتبر نیست.')
}

// Each typed entity key is a vertex within one owner. Facts are directed
// edges or literal properties. There is no shared corpus or global name map.
export class MemoryGraph {
  #db

  constructor(db) {
    this.#db = db
    db.exec(`
      CREATE TABLE IF NOT EXISTS memory_facts (
        owner TEXT NOT NULL,
        id TEXT NOT NULL,
        subject TEXT NOT NULL, predicate TEXT NOT NULL, object TEXT NOT NULL,
        subjectType TEXT NOT NULL, objectType TEXT NOT NULL,
        category TEXT NOT NULL DEFAULT 'fact', standing INTEGER NOT NULL DEFAULT 0,
        subjectKey TEXT NOT NULL, predicateKey TEXT NOT NULL, objectKey TEXT NOT NULL,
        source TEXT NOT NULL, createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL,
        expiresAt TEXT, sourceTurn TEXT,
        PRIMARY KEY (owner, id),
        UNIQUE (owner, subjectKey, predicateKey, objectKey)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS memory_recent ON memory_facts(owner, updatedAt);
      CREATE INDEX IF NOT EXISTS memory_incoming ON memory_facts(owner, objectKey);
      CREATE TABLE IF NOT EXISTS memory_terms (
        owner TEXT NOT NULL, factId TEXT NOT NULL, term TEXT NOT NULL, weight INTEGER NOT NULL,
        PRIMARY KEY (owner, factId, term),
        FOREIGN KEY (owner, factId) REFERENCES memory_facts(owner, id) ON DELETE CASCADE
      ) STRICT, WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS memory_search ON memory_terms(owner, term);
    `)
    if (!db.prepare('PRAGMA foreign_keys').get().foreign_keys) {
      throw new Error('MemoryGraph requires SQLite foreign keys')
    }
    const columns = db.prepare('PRAGMA table_info(memory_facts)').all()
    for (const name of ['expiresAt', 'sourceTurn']) {
      if (!columns.some(col => col.name === name)) db.exec(`ALTER TABLE memory_facts ADD COLUMN ${name} TEXT`)
    }
    if (!columns.some(col => col.name === 'category')) {
      db.exec("ALTER TABLE memory_facts ADD COLUMN category TEXT NOT NULL DEFAULT 'fact'")
    }
    if (!columns.some(col => col.name === 'standing')) {
      db.exec('ALTER TABLE memory_facts ADD COLUMN standing INTEGER NOT NULL DEFAULT 0')
    }
    db.exec('CREATE INDEX IF NOT EXISTS memory_standing ON memory_facts(owner, standing, updatedAt)')
  }

  remember(userId, values) {
    return this.#write(userId, values)
  }

  // Owner-only management reads include expired entries for renewal or deletion.
  get(userId, id) {
    assertOwner(userId)
    if (typeof id !== 'string') return
    const fact = this.#db.prepare(`SELECT ${FACT} FROM memory_facts WHERE owner=? AND id=?`).get(userId, id)
    return hydrate(fact)
  }

  edit(userId, id, changes) {
    const old = this.get(userId, id)
    if (!old || (changes.updatedAt !== undefined && changes.updatedAt !== old.updatedAt)) return
    const standing = changes.standing !== undefined
      ? changes.standing
      : changes.category !== undefined
        ? changes.category === 'standing_rule'
        : old.standing
    const category = changes.category !== undefined
      ? changes.category
      : changes.standing === true && old.category === 'fact'
        ? 'standing_rule'
        : changes.standing === false && old.category === 'standing_rule'
          ? 'fact'
          : old.category
    return this.#write(userId, {
      ...old, ...changes, category, standing, source:old.source, sourceTurn:old.sourceTurn, replace:false
    }, old)
  }

  #write(userId, {
    subject = 'من', predicate, object, subjectType = 'person', objectType = 'text',
    category, standing,
    source = 'user', sourceTurn = null, expiresAt, replace = false,
  }, old) {
    assertOwner(userId)
    const explicitStanding = standing !== undefined
    const explicitCategory = category !== undefined
    if (!ENTITY_TYPES.includes(subjectType) || !(objectType === 'text' || ENTITY_TYPES.includes(objectType)) ||
        typeof replace !== 'boolean' ||
        (explicitStanding && typeof standing !== 'boolean') ||
        (explicitCategory && !MEMORY_CATEGORIES.includes(category))) {
      throw new TypeError('نوع اطلاعات حافظه معتبر نیست.')
    }
    const isStanding = explicitStanding ? standing : category === 'standing_rule'
    const resolvedCategory = explicitCategory
      ? (isStanding && category === 'fact' ? 'standing_rule' : !isStanding && category === 'standing_rule' ? 'fact' : category)
      : (isStanding ? 'standing_rule' : 'fact')
    const standingInt = isStanding ? 1 : 0
    subject = field(subject, 160)
    predicate = field(predicate, 80)
    object = field(object, 2000)
    source = field(source, 256)
    if (sourceTurn !== null) sourceTurn = field(sourceTurn, 256)
    const until = expiry(expiresAt)
    const from = entityKey(subjectType, subject)
    const relation = normalize(predicate)
    const to = entityKey(objectType, object)
    const now = new Date(old ? Math.max(Date.now(), Date.parse(old.updatedAt)+1) : Date.now()).toISOString()
    const db = this.#db

    // A replacement and its index must either both commit or neither do.
    // Savepoints also allow callers to include this operation in their own transaction.
    db.exec('SAVEPOINT memory_write')
    try {
      if (replace) {
        db.prepare(`DELETE FROM memory_facts
          WHERE owner=? AND subjectKey=? AND predicateKey=? AND objectKey<>?`)
          .run(userId, from, relation, to)
      }
      // Editing never merges two rows, overwrites a concurrent edit or changes
      // the original source. Both paths update the term index atomically.
      const fact = old ? db.prepare(`
        UPDATE OR IGNORE memory_facts SET subject=?, predicate=?, object=?, subjectType=?, objectType=?,
          category=?, standing=?, subjectKey=?, predicateKey=?, objectKey=?, updatedAt=?, expiresAt=?
        WHERE owner=? AND id=? AND updatedAt=? RETURNING ${FACT}
      `).get(subject, predicate, object, subjectType, objectType, resolvedCategory, standingInt, from, relation, to, now, until,
        userId, old.id, old.updatedAt) : db.prepare(`
        INSERT INTO memory_facts
          (owner, id, subject, predicate, object, subjectType, objectType, category, standing,
           subjectKey, predicateKey, objectKey, source, sourceTurn, createdAt, updatedAt, expiresAt)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (owner, subjectKey, predicateKey, objectKey) DO UPDATE SET
          subject=excluded.subject, predicate=excluded.predicate, object=excluded.object,
          category=CASE WHEN ? THEN excluded.category WHEN MAX(memory_facts.standing, excluded.standing)=1 AND memory_facts.category='fact' THEN 'standing_rule' ELSE memory_facts.category END,
          standing=CASE WHEN ? THEN excluded.standing ELSE MAX(memory_facts.standing, excluded.standing) END,
          source=excluded.source, sourceTurn=excluded.sourceTurn, updatedAt=excluded.updatedAt,
          expiresAt=CASE WHEN ? OR expiresAt<=excluded.updatedAt THEN excluded.expiresAt ELSE expiresAt END
        RETURNING ${FACT}
      `).get(userId, randomUUID(), subject, predicate, object, subjectType, objectType, resolvedCategory, standingInt,
        from, relation, to, source, sourceTurn, now, now, until,
        Number(explicitCategory || explicitStanding), Number(explicitStanding || explicitCategory), Number(expiresAt !== undefined))

      if (!fact) {
        db.exec('RELEASE memory_write')
        return
      }

      const weights = new Map()
      for (const [value, weight] of [[object, objectType === 'text' ? 2 : 5], [predicate, 4], [subject, 5]]) {
        for (const term of terms(value)) weights.set(term, Math.max(weight, weights.get(term) ?? 0))
      }
      db.prepare('DELETE FROM memory_terms WHERE owner=? AND factId=?').run(userId, fact.id)
      const insert = db.prepare('INSERT INTO memory_terms (owner, factId, term, weight) VALUES (?, ?, ?, ?)')
      for (const [term, weight] of weights) insert.run(userId, fact.id, term, weight)
      db.exec('RELEASE memory_write')
      return hydrate(fact)
    } catch (error) {
      db.exec('ROLLBACK TO memory_write; RELEASE memory_write')
      throw error
    }
  }

  list(userId, limit = 100) {
    assertOwner(userId)
    return this.#db.prepare(`SELECT ${FACT} FROM memory_facts WHERE owner=? AND ${ACTIVE} ORDER BY ${RECENT} LIMIT ?`)
      .all(userId, new Date().toISOString(), bounded(limit)).map(hydrate)
  }

  standingRules(userId, limit = 20) {
    assertOwner(userId)
    return this.#db.prepare(`SELECT ${FACT} FROM memory_facts WHERE owner=? AND standing=1 AND ${ACTIVE} ORDER BY ${RECENT} LIMIT ?`)
      .all(userId, new Date().toISOString(), bounded(limit)).map(hydrate)
  }

  expired(userId, query = '', limit = 100) {
    assertOwner(userId)
    const needle = normalize(query)
    return this.#db.prepare(`SELECT ${FACT} FROM memory_facts WHERE owner=? AND expiresAt<=?
      AND (?='' OR instr(subjectKey,?) OR instr(predicateKey,?) OR instr(objectKey,?))
      ORDER BY expiresAt DESC, rowid DESC LIMIT ?`)
      .all(userId, new Date().toISOString(), needle, needle, needle, needle, bounded(limit)).map(hydrate)
  }

  recall(userId, query, limit = 8) {
    assertOwner(userId)
    limit = bounded(limit)
    if (typeof query !== 'string') throw new TypeError('متن جست‌وجو معتبر نیست.')
    const text = query.slice(0, 8000)
    const now = new Date().toISOString()
    const keys = [...terms(text)].slice(0, 48)
    if (!keys.length) {
      if (!/(^|\s)(من|خودم|me|myself)(?=$|[\s?؟])/u.test(normalize(text))) return []
      return this.#db.prepare(`SELECT ${FACT} FROM memory_facts
        WHERE owner=? AND ${ACTIVE} AND (subjectKey=? OR objectKey=?) ORDER BY standing DESC, ${RECENT} LIMIT ?`)
        .all(userId, now, SELF, SELF, limit).map(hydrate)
    }

    // Hybrid ranking: lexical term coverage outweighs secondary signals;
    // 90-day smooth exponential recency decay (floor 0.05) distinguishes
    // multi-month history; standing rules resist decay and gain a priority
    // boost; connected non-self graph entities receive a bounded degree bonus.
    const selfMentioned = /(^|\s)(من|خودم|me|my|myself)(?=$|[\s?؟])/u.test(normalize(text))
    const candidates = this.#db.prepare(`
      WITH matches AS (
        SELECT owner, factId, SUM(weight + 4) AS _lexical FROM memory_terms
        WHERE owner=? AND term IN (${placeholders(keys)}) GROUP BY owner, factId
      )
      SELECT ${FACT}, subjectKey, objectKey, f.rowid AS _rowid, m._lexical
      FROM memory_facts AS f
      JOIN matches AS m ON m.owner=f.owner AND m.factId=f.id
      WHERE f.owner=? AND ${ACTIVE}
      ORDER BY m._lexical DESC, f.updatedAt DESC, f.rowid DESC
      LIMIT 500
    `).all(userId, ...keys, userId, now)

    const entitySet = new Set()
    for (const row of candidates) {
      if (row.subjectKey !== SELF) entitySet.add(row.subjectKey)
      if (row.objectType !== 'text' && row.objectKey !== SELF) entitySet.add(row.objectKey)
    }
    const degrees = new Map()
    if (entitySet.size) {
      const eKeys = [...entitySet]
      const ph = placeholders(eKeys)
      const degRows = this.#db.prepare(`
        SELECT key, COUNT(*) AS deg FROM (
          SELECT subjectKey AS key FROM memory_facts WHERE owner=? AND ${ACTIVE} AND subjectKey IN (${ph})
          UNION ALL
          SELECT objectKey AS key FROM memory_facts WHERE owner=? AND ${ACTIVE} AND objectType<>'text' AND objectKey IN (${ph})
        ) GROUP BY key
      `).all(userId, now, ...eKeys, userId, now, ...eKeys)
      for (const r of degRows) degrees.set(r.key, r.deg)
    }

    const nowMs = Date.parse(now)
    const hybridScore = row => {
      const ageDays = Math.max(0, (nowMs - Date.parse(row.updatedAt)) / 86_400_000)
      const recency = row.standing ? 1 : Math.max(0.05, Math.min(1, Math.exp(-ageDays / 90)))
      const standingBoost = row.standing ? 1.2 : 0
      const selfBoost = selfMentioned && row.subjectKey === SELF ? 0.35 : 0
      let extraLinks = 0
      if (row.subjectKey !== SELF) extraLinks += Math.max(0, (degrees.get(row.subjectKey) || 1) - 1)
      if (row.objectType !== 'text' && row.objectKey !== SELF) extraLinks += Math.max(0, (degrees.get(row.objectKey) || 1) - 1)
      const centrality = Math.min(0.03, extraLinks * 0.01)
      return row._lexical + recency + standingBoost + selfBoost + centrality
    }

    const rows = candidates
      .map(row => ({ row, total: hybridScore(row) }))
      .sort((a, b) =>
        b.total - a.total ||
        (b.row.updatedAt > a.row.updatedAt ? 1 : b.row.updatedAt < a.row.updatedAt ? -1 : 0) ||
        b.row._rowid - a.row._rowid
      )
      .slice(0, limit)
      .map(({ row }) => row)

    // Expand one hop from strong matches. Never traverse the owner hub
    // or a literal (e.g. a name alone in free text is not an identity).
    const anchors = new Set()
    for (const row of rows.slice(0, 3)) {
      anchors.add(row.subjectKey)
      if (row.objectType !== 'text') anchors.add(row.objectKey)
    }
    anchors.delete(SELF)
    const facts = rows.map(({ subjectKey, objectKey, _rowid, _lexical, ...fact }) => hydrate(fact))
    if (!anchors.size || facts.length === limit) return facts

    const names = [...anchors]
    const ids = facts.map(fact => fact.id)
    const neighbors = this.#db.prepare(`SELECT ${FACT} FROM memory_facts
      WHERE owner=? AND ${ACTIVE} AND (subjectKey IN (${placeholders(names)}) OR objectKey IN (${placeholders(names)}))
        AND id NOT IN (${placeholders(ids)})
      ORDER BY standing DESC, ${RECENT} LIMIT ?`).all(userId, now, ...names, ...names, ...ids, limit - facts.length)
    return facts.concat(neighbors.map(hydrate))
  }

  forget(userId, id) {
    assertOwner(userId)
    if (typeof id !== 'string') return false
    return this.#db.prepare('DELETE FROM memory_facts WHERE owner=? AND id=?').run(userId, id).changes === 1
  }

  clear(userId) {
    assertOwner(userId)
    return this.#db.prepare('DELETE FROM memory_facts WHERE owner=?').run(userId).changes
  }
}

export function createMemory(storeOrDb) {
  return new MemoryGraph(storeOrDb?.db || storeOrDb)
}
