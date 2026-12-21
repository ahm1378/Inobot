// Sentry / Error-Service, Jira / Linear & Email Bug Report Normalizer with Crash Grouping & Manual Split (T104 · FR23 · A16, A28).
//
// Invariants (tasks.md T104):
//   1. Normalizes heterogeneous bug inputs (`sentry`, `linear`, `jira`, `email`) into a standard
//      `NormalizedBugEvent` with extracted `exceptionClass`, `topFrame`, and sanitized `summary`.
//   2. Computes a deterministic `crashSignature` so multiple occurrences of the SAME underlying fault
//      (even arriving across Sentry + Email + Jira) group into ONE actionable triage proposal
//      (`occurrenceCount`, `events`) rather than spawning N duplicate jobs!
//   3. Supports `splitEventIntoIndependentGroup(actorUid, { groupId, eventId })` ("رویداد مستقل قابل جداکردن باشد")
//      so an operator can detach any ambiguous/independent event into its own standalone proposal!

import { createHash, randomUUID } from 'node:crypto'
import { fail } from '../../store.mjs'
import { migrateUp } from '../runs/schema.mjs'
import { notFoundOrDenied } from '../policy/acl.mjs'

function computeCrashSignature({ projectId, exceptionClass = '', topFrame = '', normalizedTitle = '' }) {
  // Strip volatile memory addresses, UUIDs, numbers, and timestamps from normalizedTitle:
  const stableTitle = String(normalizedTitle || '')
    .toLowerCase()
    .replace(/\b[0-9a-f]{8}-[0-9a-f-]{27}\b/gi, '<uuid>')
    .replace(/\b0x[0-9a-f]+\b/gi, '<hex>')
    .replace(/\b\d+\b/g, '<n>')
    .trim()
  const key = `${projectId}||${String(exceptionClass).toLowerCase()}||${String(topFrame).toLowerCase()}||${stableTitle}`
  return `csig_${createHash('sha256').update(key).digest('hex').slice(0, 20)}`
}

function extractFrameAndException(rawPayload = {}, sourceKind = 'sentry') {
  if (sourceKind === 'sentry') {
    const exc = rawPayload.exception?.values?.[0] || {}
    const frames = exc.stacktrace?.frames || []
    const top = frames[frames.length - 1] || {}
    return {
      exceptionClass: exc.type || rawPayload.errorType || 'Error',
      topFrame: top.filename ? `${top.filename}:${top.function || '?'}` : rawPayload.culprit || '',
      title: exc.value || rawPayload.title || 'Sentry Exception',
    }
  }
  const text = String(rawPayload.description || rawPayload.body || rawPayload.title || '')
  const excMatch = text.match(/\b([A-Z][A-Za-z0-9]*(?:Error|Exception))\s*:\s*([^\n]+)/)
  const frameMatch = text.match(/at\s+([^\s(]+\s*\(?[^):\n]+:\d+)/)
  return {
    exceptionClass: excMatch ? excMatch[1] : rawPayload.issueType || 'BugReport',
    topFrame: frameMatch ? frameMatch[1].replace(/:\d+$/, '') : rawPayload.component || '',
    title: excMatch ? excMatch[2] : rawPayload.title || rawPayload.subject || text.slice(0, 120),
  }
}

export function createIncidentTriageNormalizer(store, { now = Date.now } = {}) {
  const { db, get, all, run } = store
  migrateUp(store, { now })

  db.exec(`
    CREATE TABLE IF NOT EXISTS dev_incident_groups (
      id TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      crash_signature TEXT NOT NULL,
      title TEXT NOT NULL,
      exception_class TEXT NOT NULL,
      top_frame TEXT NOT NULL,
      occurrence_count INTEGER NOT NULL DEFAULT 1,
      linked_run_id TEXT,
      status TEXT NOT NULL DEFAULT 'proposed' CHECK(status IN ('proposed','linked_to_run','dismissed')),
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS dev_incident_sig ON dev_incident_groups(owner_id, project_id, crash_signature);

    CREATE TABLE IF NOT EXISTS dev_incident_events (
      id TEXT PRIMARY KEY,
      group_id TEXT NOT NULL REFERENCES dev_incident_groups(id) ON DELETE CASCADE,
      owner_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      source_kind TEXT NOT NULL CHECK(source_kind IN ('sentry','jira','linear','email')),
      external_event_id TEXT NOT NULL,
      summary TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      UNIQUE(owner_id, source_kind, external_event_id)
    ) STRICT;
  `)

  function ingestIncident({
    actorUid,
    projectId,
    sourceKind = 'sentry', // 'sentry' | 'jira' | 'linear' | 'email'
    externalEventId,
    payload = {},
  }) {
    if (!actorUid || !projectId || !externalEventId) {
      fail(400, 'مشخصات رخداد خطا برای نرمال‌سازی ناقص است.')
    }

    const dupEvent = get(
      'SELECT * FROM dev_incident_events WHERE owner_id = ? AND source_kind = ? AND external_event_id = ?',
      actorUid,
      sourceKind,
      externalEventId,
    )
    if (dupEvent) {
      return {
        deduplicatedEvent: true,
        eventId: dupEvent.id,
        group: getGroup(actorUid, dupEvent.group_id),
      }
    }

    const extracted = extractFrameAndException(payload, sourceKind)
    const crashSignature = computeCrashSignature({
      projectId,
      exceptionClass: extracted.exceptionClass,
      topFrame: extracted.topFrame,
      normalizedTitle: extracted.title,
    })

    const ts = now()
    let group = get(
      'SELECT * FROM dev_incident_groups WHERE owner_id = ? AND project_id = ? AND crash_signature = ? ORDER BY created_at ASC LIMIT 1',
      actorUid,
      projectId,
      crashSignature,
    )

    let groupId
    if (!group) {
      groupId = `icg_${randomUUID().replace(/-/g, '').slice(0, 20)}`
      run(
        `INSERT INTO dev_incident_groups(
           id, owner_id, project_id, crash_signature, title, exception_class, top_frame,
           occurrence_count, status, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, 'proposed', ?, ?)`,
        groupId,
        actorUid,
        projectId,
        crashSignature,
        extracted.title.slice(0, 200),
        extracted.exceptionClass,
        extracted.topFrame,
        ts,
        ts,
      )
    } else {
      groupId = group.id
      run(
        'UPDATE dev_incident_groups SET occurrence_count = occurrence_count + 1, updated_at = ? WHERE id = ?',
        ts,
        groupId,
      )
    }

    const eventId = `ice_${randomUUID().replace(/-/g, '').slice(0, 20)}`
    run(
      `INSERT INTO dev_incident_events(
         id, group_id, owner_id, project_id, source_kind, external_event_id, summary, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      eventId,
      groupId,
      actorUid,
      projectId,
      sourceKind,
      String(externalEventId),
      extracted.title.slice(0, 240),
      ts,
    )

    return {
      deduplicatedEvent: false,
      groupedIntoExisting: Boolean(group),
      eventId,
      group: getGroup(actorUid, groupId),
    }
  }

  function splitEventIntoIndependentGroup(actorUid, { groupId, eventId }) {
    const group = get('SELECT * FROM dev_incident_groups WHERE id = ?', groupId)
    if (!group || group.owner_id !== actorUid) notFoundOrDenied()

    const ev = get('SELECT * FROM dev_incident_events WHERE id = ? AND group_id = ?', eventId, groupId)
    if (!ev) notFoundOrDenied()

    const totalInOld = Number(
      get('SELECT COUNT(*) AS c FROM dev_incident_events WHERE group_id = ?', groupId)?.c || 0,
    )
    if (totalInOld <= 1) {
      fail(409, 'این پیشنهاد فقط یک رخداد دارد و نیازی به جداکردن ندارد.')
    }

    const newGroupId = `icg_${randomUUID().replace(/-/g, '').slice(0, 20)}`
    const detachedSig = `${group.crash_signature}_split_${eventId.slice(-8)}`
    const ts = now()

    db.exec('BEGIN IMMEDIATE')
    try {
      run(
        `INSERT INTO dev_incident_groups(
           id, owner_id, project_id, crash_signature, title, exception_class, top_frame,
           occurrence_count, status, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, 'proposed', ?, ?)`,
        newGroupId,
        actorUid,
        group.project_id,
        detachedSig,
        ev.summary,
        group.exception_class,
        group.top_frame,
        ts,
        ts,
      )
      run('UPDATE dev_incident_events SET group_id = ? WHERE id = ?', newGroupId, eventId)
      run(
        'UPDATE dev_incident_groups SET occurrence_count = occurrence_count - 1, updated_at = ? WHERE id = ?',
        ts,
        groupId,
      )
      db.exec('COMMIT')
    } catch (err) {
      try {
        db.exec('ROLLBACK')
      } catch {}
      throw err
    }

    return {
      originalGroup: getGroup(actorUid, groupId),
      detachedGroup: getGroup(actorUid, newGroupId),
    }
  }

  function getGroup(actorUid, groupId) {
    const row = get('SELECT * FROM dev_incident_groups WHERE id = ?', groupId)
    if (!row || row.owner_id !== actorUid) notFoundOrDenied()
    const events = all(
      'SELECT id, source_kind, external_event_id, summary, created_at FROM dev_incident_events WHERE group_id = ? ORDER BY created_at ASC',
      groupId,
    )
    return {
      id: row.id,
      projectId: row.project_id,
      crashSignature: row.crash_signature,
      title: row.title,
      exceptionClass: row.exception_class,
      topFrame: row.top_frame,
      occurrenceCount: row.occurrence_count,
      linkedRunId: row.linked_run_id,
      status: row.status,
      events,
    }
  }

  return {
    ingestIncident,
    splitEventIntoIndependentGroup,
    getGroup,
  }
}
