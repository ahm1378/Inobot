// Scoped Project Knowledge Graph with Provenance, Domain Boundary & Source-Deletion Purge (T107 · FR24 · A05, A29).
//
// Invariants (contracts/verification.md §یادگیری معتبر & tasks.md T107):
//   1. Models typed project facts & relations (`project_uses_service`, `module_has_owner`,
//      `command_runs_suite`, `requires_sdk_version`, `error_fixed_by_change`, `architectural_decision`)
//      with mandatory `provenanceSourceId` (e.g. `file:package.json@sha`, `run:run_123`, `doc:ADR-01`),
//      `domainScope` (`'personal'` vs `'enterprise_org'`), `projectId`, and optional `expiresAt`.
//   2. Domain & Project Isolation ("ترجیح پروژهٔ شخصی وارد کار شرکتی نشود"):
//      Querying facts for an `'enterprise_org'` project NEVER retrieves `'personal'` domain preferences
//      or facts from another `projectId`!
//   3. Provenance Deletion & Expiry ("منبع حذف‌شده در بازیابی نیاید"):
//      Calling `deleteProvenanceSource(actorUid, provenanceSourceId)` tombstones & deletes every edge
//      derived from that source so zero stale/deleted facts ever appear in retrieval!

import { randomUUID } from 'node:crypto'
import { fail } from '../../store.mjs'
import { migrateUp } from '../runs/schema.mjs'
import { notFoundOrDenied } from '../policy/acl.mjs'

const ALLOWED_RELATIONS = new Set([
  'project_uses_service',
  'module_has_owner',
  'command_runs_suite',
  'requires_sdk_version',
  'error_fixed_by_change',
  'architectural_decision',
  'coding_preference',
])

export function createProjectKnowledgeGraph(store, { now = Date.now } = {}) {
  const { db, get, all, run } = store
  migrateUp(store, { now })

  db.exec(`
    CREATE TABLE IF NOT EXISTS dev_knowledge_edges (
      id TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL,
      domain_scope TEXT NOT NULL CHECK(domain_scope IN ('personal','enterprise_org')),
      project_id TEXT NOT NULL,
      relation TEXT NOT NULL,
      subject_entity TEXT NOT NULL,
      object_entity TEXT NOT NULL,
      detail_json TEXT NOT NULL DEFAULT '{}',
      provenance_source_id TEXT NOT NULL,
      provenance_version TEXT NOT NULL DEFAULT 'v1',
      evidence_ref TEXT NOT NULL DEFAULT '',
      expires_at INTEGER,
      deleted_at INTEGER,
      created_at INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS dev_kg_query ON dev_knowledge_edges(owner_id, domain_scope, project_id, deleted_at);
    CREATE INDEX IF NOT EXISTS dev_kg_source ON dev_knowledge_edges(owner_id, provenance_source_id);

    CREATE TABLE IF NOT EXISTS dev_deleted_provenance_sources (
      owner_id TEXT NOT NULL,
      provenance_source_id TEXT NOT NULL,
      deleted_at INTEGER NOT NULL,
      PRIMARY KEY(owner_id, provenance_source_id)
    ) STRICT;
  `)

  function upsertFact({
    actorUid,
    domainScope = 'personal', // 'personal' | 'enterprise_org'
    projectId,
    relation,
    subjectEntity,
    objectEntity,
    detail = {},
    provenanceSourceId,
    provenanceVersion = 'v1',
    evidenceRef = '',
    expiresAt = null,
  }) {
    if (!actorUid || !projectId || !relation || !subjectEntity || !objectEntity || !provenanceSourceId) {
      fail(400, 'مشخصات ثبت رابطه در گراف دانش پروژه ناقص است.')
    }
    if (!ALLOWED_RELATIONS.has(relation)) {
      fail(422, `نوع رابطه در گراف دانش معتبر نیست: ${relation}`)
    }
    if (!['personal', 'enterprise_org'].includes(domainScope)) {
      fail(422, `دامنهٔ گراف دانش معتبر نیست: ${domainScope}`)
    }

    const sourceDeleted = get(
      'SELECT 1 FROM dev_deleted_provenance_sources WHERE owner_id = ? AND provenance_source_id = ?',
      actorUid,
      provenanceSourceId,
    )
    if (sourceDeleted) {
      fail(409, 'این منبع اطلاعاتی قبلاً حذف شده است و امکان ثبت مجدد بدون منبع تازه ندارد.')
    }

    const id = `kge_${randomUUID().replace(/-/g, '').slice(0, 20)}`
    const ts = now()
    run(
      `INSERT INTO dev_knowledge_edges(
         id, owner_id, domain_scope, project_id, relation, subject_entity, object_entity,
         detail_json, provenance_source_id, provenance_version, evidence_ref, expires_at, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      actorUid,
      domainScope,
      projectId,
      relation,
      subjectEntity,
      objectEntity,
      JSON.stringify(detail),
      provenanceSourceId,
      provenanceVersion,
      evidenceRef,
      expiresAt,
      ts,
    )
    return formatEdge(get('SELECT * FROM dev_knowledge_edges WHERE id = ?', id))
  }

  function queryFacts({
    actorUid,
    domainScope, // strictly filters to exact domain (`'personal'` vs `'enterprise_org'`)!
    projectId,
    relation = null,
    searchTerm = '',
  }) {
    if (!actorUid || !domainScope || !projectId) {
      fail(400, 'دامنه و شناسهٔ پروژه برای بازیابی گراف دانش الزامی است.')
    }
    const ts = now()

    const rows = all(
      `SELECT e.*
         FROM dev_knowledge_edges e
         LEFT JOIN dev_deleted_provenance_sources d
           ON d.owner_id = e.owner_id AND d.provenance_source_id = e.provenance_source_id
        WHERE e.owner_id = ?
          AND e.domain_scope = ?
          AND e.project_id = ?
          AND e.deleted_at IS NULL
          AND d.provenance_source_id IS NULL
          AND (e.expires_at IS NULL OR e.expires_at > ?)
        ORDER BY e.created_at DESC`,
      actorUid,
      domainScope,
      projectId,
      ts,
    )

    const needle = String(searchTerm || '').trim().toLowerCase()
    return rows
      .filter(r => !relation || r.relation === relation)
      .filter(r => {
        if (!needle) return true
        return (
          r.subject_entity.toLowerCase().includes(needle) ||
          r.object_entity.toLowerCase().includes(needle) ||
          r.detail_json.toLowerCase().includes(needle)
        )
      })
      .map(formatEdge)
  }

  function deleteProvenanceSource(actorUid, provenanceSourceId) {
    if (!actorUid || !provenanceSourceId) fail(400, 'شناسهٔ منبع برای حذف الزامی است.')
    const ts = now()
    db.exec('BEGIN IMMEDIATE')
    try {
      run(
        `INSERT INTO dev_deleted_provenance_sources(owner_id, provenance_source_id, deleted_at)
         VALUES (?, ?, ?)
         ON CONFLICT(owner_id, provenance_source_id) DO UPDATE SET deleted_at = excluded.deleted_at`,
        actorUid,
        provenanceSourceId,
        ts,
      )
      const res = run(
        'UPDATE dev_knowledge_edges SET deleted_at = ? WHERE owner_id = ? AND provenance_source_id = ? AND deleted_at IS NULL',
        ts,
        actorUid,
        provenanceSourceId,
      )
      db.exec('COMMIT')
      return { provenanceSourceId, purgedEdgesCount: res.changes, deletedAt: ts }
    } catch (err) {
      try {
        db.exec('ROLLBACK')
      } catch {}
      throw err
    }
  }

  function deleteFactById(actorUid, edgeId) {
    const row = get('SELECT * FROM dev_knowledge_edges WHERE id = ?', edgeId)
    if (!row || row.owner_id !== actorUid) notFoundOrDenied()
    const ts = now()
    run('UPDATE dev_knowledge_edges SET deleted_at = ? WHERE id = ?', ts, edgeId)
    return { id: edgeId, deleted: true }
  }

  function formatEdge(row) {
    return {
      id: row.id,
      ownerId: row.owner_id,
      domainScope: row.domain_scope,
      projectId: row.project_id,
      relation: row.relation,
      subjectEntity: row.subject_entity,
      objectEntity: row.object_entity,
      detail: JSON.parse(row.detail_json || '{}'),
      provenanceSourceId: row.provenance_source_id,
      provenanceVersion: row.provenance_version,
      evidenceRef: row.evidence_ref,
      expiresAt: row.expires_at,
      createdAt: row.created_at,
    }
  }

  return {
    upsertFact,
    queryFacts,
    deleteProvenanceSource,
    deleteFactById,
  }
}
