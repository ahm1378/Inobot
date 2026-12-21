import { randomUUID } from 'node:crypto'

const ORDINAL_PATTERNS = [
  [/(?<![\p{L}\p{N}])(?:اولی|گزینه\s*اول|مورد\s*اول|شماره\s*1|شماره\s*یک|first\s+one)(?![\p{L}\p{N}])/iu, 0],
  [/(?<![\p{L}\p{N}])(?:دومی|گزینه\s*دوم|مورد\s*دوم|شماره\s*2|شماره\s*دو|second\s+one)(?![\p{L}\p{N}])/iu, 1],
  [/(?<![\p{L}\p{N}])(?:سومی|گزینه\s*سوم|مورد\s*سوم|شماره\s*3|شماره\s*سه|third\s+one)(?![\p{L}\p{N}])/iu, 2],
  [/(?<![\p{L}\p{N}])(?:چهارمی|گزینه\s*چهارم|مورد\s*چهارم|شماره\s*4|شماره\s*چهار|fourth\s+one)(?![\p{L}\p{N}])/iu, 3],
  [/(?<![\p{L}\p{N}])(?:آخری|گزینه\s*آخر|مورد\s*آخر|last\s+one)(?![\p{L}\p{N}])/iu, -1],
]

const ANAPHORA_CUE_RE =
  /(?:همون(?:و|ی)?|اون(?:و|ی)?|این\s+یکی|قبلی|ادامه(?:‌ش|‌اش)?\s+بده|خلاصه(?:‌ش|‌اش)?\s+کن|درستش\s+کن|وضعیتش|\b(?:that\s+one|same\s+one|continue\s+it)\b)/iu

/**
 * Display-Versioned Conversational Reference Registry (`T027`, `contracts/decision.md`).
 *
 * Binds ordinals ("اولی", "دومی", "آخری"), prior cards, files, projects, and devices
 * strictly to `(uid, sessionId, bot)` with explicit TTL expiry so intervening turns never scramble display order.
 */
export function createReferenceRegistry(store, { now = Date.now, defaultTtlMs = 4 * 3600_000 } = {}) {
  const { db, get, all, run } = store

  db.exec(`
    CREATE TABLE IF NOT EXISTS intelligence_ref_lists (
      id TEXT PRIMARY KEY,
      uid TEXT NOT NULL,
      session_id TEXT NOT NULL,
      bot TEXT NOT NULL,
      list_version INTEGER NOT NULL,
      surface TEXT NOT NULL,
      card_id TEXT,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS idx_intel_ref_lists_scope ON intelligence_ref_lists(uid, session_id, bot, list_version DESC);

    CREATE TABLE IF NOT EXISTS intelligence_ref_items (
      id TEXT PRIMARY KEY,
      list_id TEXT,
      uid TEXT NOT NULL,
      session_id TEXT NOT NULL,
      bot TEXT NOT NULL,
      ordinal_index INTEGER,
      entity_id TEXT NOT NULL,
      entity_kind TEXT NOT NULL,
      label TEXT NOT NULL,
      card_id TEXT,
      file_id TEXT,
      device_id TEXT,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS idx_intel_ref_items_scope ON intelligence_ref_items(uid, session_id, bot, created_at DESC);

    CREATE TABLE IF NOT EXISTS intelligence_turn_breadcrumbs (
      id TEXT PRIMARY KEY,
      uid TEXT NOT NULL,
      session_id TEXT NOT NULL,
      bot TEXT NOT NULL,
      turn_id TEXT NOT NULL,
      topic TEXT NOT NULL,
      created_at INTEGER NOT NULL
    ) STRICT;
  `)

  function recordDisplayList({
    uid,
    sessionId = 'default',
    bot = 'assistant',
    surface = 'card',
    cardId = null,
    items = [],
    ttlMs = defaultTtlMs,
  }) {
    const ts = now()
    const expiresAt = ts + Math.max(60_000, Number(ttlMs) || defaultTtlMs)
    const prev = get(
      'SELECT COALESCE(MAX(list_version), 0) AS maxVer FROM intelligence_ref_lists WHERE uid=? AND session_id=? AND bot=?',
      uid,
      sessionId,
      bot,
    )
    const listVersion = Number(prev?.maxVer || 0) + 1
    const listId = `rlist_${randomUUID()}`

    db.exec('SAVEPOINT record_ref_list')
    try {
      run(
        `INSERT INTO intelligence_ref_lists (
          id, uid, session_id, bot, list_version, surface, card_id, created_at, expires_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        listId,
        uid,
        sessionId,
        bot,
        listVersion,
        surface,
        cardId,
        ts,
        expiresAt,
      )
      for (let i = 0; i < items.length; i++) {
        const it = items[i]
        run(
          `INSERT INTO intelligence_ref_items (
            id, list_id, uid, session_id, bot, ordinal_index, entity_id, entity_kind, label, card_id, file_id, device_id, created_at, expires_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          `ritem_${randomUUID()}`,
          listId,
          uid,
          sessionId,
          bot,
          i,
          String(it.entityId),
          String(it.entityKind || 'entity'),
          String(it.label || it.entityId),
          it.cardId || cardId || null,
          it.fileId || null,
          it.deviceId || null,
          ts,
          expiresAt,
        )
      }
      db.exec('RELEASE record_ref_list')
    } catch (e) {
      db.exec('ROLLBACK TO record_ref_list; RELEASE record_ref_list')
      throw e
    }

    return { listId, listVersion, count: items.length, expiresAt }
  }

  function recordStandaloneEntity({
    uid,
    sessionId = 'default',
    bot = 'assistant',
    entityId,
    entityKind = 'entity',
    label = '',
    cardId = null,
    fileId = null,
    deviceId = null,
    ttlMs = defaultTtlMs,
  }) {
    const ts = now()
    const expiresAt = ts + Math.max(60_000, Number(ttlMs) || defaultTtlMs)
    const id = `ritem_${randomUUID()}`
    run(
      `INSERT INTO intelligence_ref_items (
        id, list_id, uid, session_id, bot, ordinal_index, entity_id, entity_kind, label, card_id, file_id, device_id, created_at, expires_at
      ) VALUES (?, NULL, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      uid,
      sessionId,
      bot,
      String(entityId),
      String(entityKind),
      String(label || entityId),
      cardId,
      fileId,
      deviceId,
      ts,
      expiresAt,
    )
    return { id, entityId, expiresAt }
  }

  function recordTurnBreadcrumb({ uid, sessionId = 'default', bot = 'assistant', turnId, topic = '' }) {
    run(
      `INSERT INTO intelligence_turn_breadcrumbs (id, uid, session_id, bot, turn_id, topic, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      `rbc_${randomUUID()}`,
      uid,
      sessionId,
      bot,
      String(turnId),
      String(topic).slice(0, 240),
      now(),
    )
  }

  function resolveReference({ uid, sessionId = 'default', bot = 'assistant', utterance = '' }) {
    const ts = now()
    const text = String(utterance || '').trim()

    // 1. Check display-order ordinal ("اولی", "دومی", "سومی", "آخری")
    for (const [rx, ord] of ORDINAL_PATTERNS) {
      if (!rx.test(text)) continue
      const latestList = get(
        `SELECT * FROM intelligence_ref_lists
         WHERE uid=? AND session_id=? AND bot=?
         ORDER BY list_version DESC LIMIT 1`,
        uid,
        sessionId,
        bot,
      )
      if (!latestList) return { status: 'unresolved', reason: 'no_display_list' }
      if (latestList.expires_at <= ts) {
        return { status: 'expired', listVersion: latestList.list_version }
      }
      const listItems = all(
        `SELECT * FROM intelligence_ref_items
         WHERE list_id=? AND uid=? ORDER BY ordinal_index ASC`,
        latestList.id,
        uid,
      )
      const picked = ord === -1 ? listItems.at(-1) : listItems[ord]
      if (!picked) return { status: 'unresolved', reason: 'ordinal_out_of_range', listVersion: latestList.list_version }
      return {
        status: 'resolved',
        target: {
          entityId: picked.entity_id,
          entityKind: picked.entity_kind,
          label: picked.label,
          ordinalIndex: picked.ordinal_index,
          listVersion: latestList.list_version,
          cardId: picked.card_id,
          fileId: picked.file_id,
          deviceId: picked.device_id,
        },
      }
    }

    // 2. Check deictic anaphora ("همونو", "این یکی", "قبلی") across active non-expired standalone/list items
    if (ANAPHORA_CUE_RE.test(text)) {
      const candidates = all(
        `SELECT * FROM intelligence_ref_items
         WHERE uid=? AND session_id=? AND bot=? AND expires_at > ?
         ORDER BY created_at DESC, rowid DESC LIMIT 6`,
        uid,
        sessionId,
        bot,
        ts,
      )
      const uniqueByEntity = []
      const seen = new Set()
      for (const c of candidates) {
        if (!seen.has(c.entity_id)) {
          seen.add(c.entity_id)
          uniqueByEntity.push(c)
        }
      }
      if (uniqueByEntity.length === 0) {
        const anyExpired = get(
          'SELECT 1 FROM intelligence_ref_items WHERE uid=? AND session_id=? AND bot=? AND expires_at <= ? LIMIT 1',
          uid,
          sessionId,
          bot,
          ts,
        )
        return { status: anyExpired ? 'expired' : 'unresolved' }
      }

      // Check if user mentioned one label's distinguishing token
      const narrowed = uniqueByEntity.filter(c => c.label && text.includes(c.label))
      if (narrowed.length === 1) {
        const p = narrowed[0]
        return {
          status: 'resolved',
          target: {
            entityId: p.entity_id,
            entityKind: p.entity_kind,
            label: p.label,
            cardId: p.card_id,
            fileId: p.file_id,
            deviceId: p.device_id,
          },
        }
      }

      if (uniqueByEntity.length === 1) {
        const p = uniqueByEntity[0]
        return {
          status: 'resolved',
          target: {
            entityId: p.entity_id,
            entityKind: p.entity_kind,
            label: p.label,
            cardId: p.card_id,
            fileId: p.file_id,
            deviceId: p.device_id,
          },
        }
      }

      const topTwo = uniqueByEntity.slice(0, 2).map(c => ({
        entityId: c.entity_id,
        entityKind: c.entity_kind,
        label: c.label,
      }))
      return {
        status: 'ambiguous',
        candidates: topTwo,
        questionFa: `منظورت «${topTwo[0].label}» است یا «${topTwo[1].label}»؟`,
      }
    }

    return { status: 'not_anaphoric' }
  }

  return {
    recordDisplayList,
    recordStandaloneEntity,
    recordTurnBreadcrumb,
    resolveReference,
  }
}
