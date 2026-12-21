// Managerial Advice Prioritizer, 5-Part Evidence/Counter-Evidence Builder & Scoped Preference/Dismissal Memory
// (`T089`, `T090`, `T091`, `T092` · `FR23` · `A23`).

import { randomUUID, createHash } from 'node:crypto'
import { notFoundOpaque } from '../policy/authority.mjs'

export function createAdviceAndMemoryEngine(store, { authority, now = Date.now } = {}) {
  const { db, get, all, run } = store

  db.exec(`
    CREATE TABLE IF NOT EXISTS manager_preferences_scoped (
      id TEXT PRIMARY KEY,
      owner_uid TEXT NOT NULL,
      workspace_id TEXT NOT NULL,
      pref_key TEXT NOT NULL,
      pref_value_json TEXT NOT NULL,
      source_note TEXT NOT NULL,
      expires_at INTEGER,
      updated_at INTEGER NOT NULL,
      UNIQUE(owner_uid, workspace_id, pref_key)
    ) STRICT;

    CREATE TABLE IF NOT EXISTS manager_advice_feedback (
      id TEXT PRIMARY KEY,
      owner_uid TEXT NOT NULL,
      workspace_id TEXT NOT NULL,
      topic_key TEXT NOT NULL,
      action TEXT NOT NULL CHECK(action IN ('dismissed','snoozed','accepted_followup','refined')),
      evidence_digest_at_feedback TEXT NOT NULL,
      snooze_until INTEGER,
      updated_at INTEGER NOT NULL,
      UNIQUE(owner_uid, workspace_id, topic_key)
    ) STRICT;
  `)

  function computeEvidenceDigest(evidenceRefs = []) {
    return createHash('sha256')
      .update(JSON.stringify([...evidenceRefs].sort()))
      .digest('hex')
  }

  // T089 & T090: Prioritize candidates (release blockers & imminent SLA > manager commitments > routine meeting notes),
  // enforce 5 mandatory parts (`contracts/manager-work.md` §پیشنهاد به‌موقع و حافظه), convert evidence-free claims into
  // hypotheses/questions, suppress unchanged dismissed advice (`A23`), and cap daily output at `maxDaily` (default 3)!
  function generatePrioritizedAdvice(
    actorUid,
    workspaceId,
    { candidates = [], activeSourceIds = null, maxDaily = 3 } = {},
  ) {
    authority.getWorkspace(actorUid, workspaceId)
    const ts = now()
    const activeSet = activeSourceIds ? new Set(activeSourceIds) : null

    const processed = []
    const suppressedUnchanged = []
    const downgradedHypotheses = []

    for (const cand of candidates) {
      // T092: Filter out any evidence belonging to a deleted or revoked source!
      const validSupporting = (cand.supportingEvidence || []).filter(
        ev => !activeSet || activeSet.has(ev.sourceId),
      )
      const validCounter = (cand.counterEvidence || []).filter(
        ev => !activeSet || activeSet.has(ev.sourceId),
      )

      // T090: No supporting evidence -> cannot be emitted as a recommendation; becomes a question/hypothesis!
      if (validSupporting.length === 0) {
        downgradedHypotheses.push({
          topicKey: cand.topicKey,
          kind: 'hypothesis_needs_evidence',
          questionFa: `برای «${cand.title}» شاهد معتبری در منابع فعال موجود نیست؛ آیا منبع مرتبط را متصل می‌کنی؟`,
          grantsExecutionAuthority: false,
        })
        continue
      }

      const evDigest = computeEvidenceDigest(validSupporting.map(e => `${e.sourceId}:${e.refId}:${e.revision || 1}`))
      const prevFeedback = get(
        'SELECT * FROM manager_advice_feedback WHERE owner_uid = ? AND workspace_id = ? AND topic_key = ?',
        actorUid,
        workspaceId,
        cand.topicKey,
      )

      // T091 & A23: If manager dismissed or snoozed this topic AND no new material evidence arrived, DO NOT repeat it!
      if (prevFeedback) {
        if (prevFeedback.action === 'snoozed' && prevFeedback.snooze_until && ts < prevFeedback.snooze_until && prevFeedback.evidence_digest_at_feedback === evDigest) {
          suppressedUnchanged.push(cand.topicKey)
          continue
        }
        if (prevFeedback.action === 'dismissed' && prevFeedback.evidence_digest_at_feedback === evDigest) {
          suppressedUnchanged.push(cand.topicKey)
          continue
        }
      }

      // Priority score (`T089`: release blocker / SLA breach > customer impact > commitment due > low-priority notes)
      const severityWeight =
        cand.category === 'release_blocker'
          ? 1000
          : cand.category === 'sla_imminent_breach'
            ? 900
            : cand.category === 'financial_discrepancy'
              ? 750
              : cand.category === 'manager_commitment'
                ? 600
                : 100
      const urgencyBonus = cand.hoursToDeadline !== undefined ? Math.max(0, 200 - cand.hoursToDeadline * 5) : 0

      processed.push({
        topicKey: cand.topicKey,
        category: cand.category,
        title: cand.title,
        priorityScore: severityWeight + urgencyBonus,
        whyNowFa: cand.whyNowFa || 'اثر مستقیم بر تعهد نزدیک',
        // 5 Mandatory Parts (`contracts/manager-work.md` line 55):
        whatChanged: cand.whatChanged,
        supportingEvidence: validSupporting,
        counterEvidence: validCounter,
        expectedImpact: cand.expectedImpact || 'کاهش ریسک تأخیر',
        smallestReversibleAction: cand.smallestReversibleAction,
        reviewAtIso: cand.reviewAtIso,
        evidenceDigest: evDigest,
        resurfacedDueToNewEvidence: Boolean(
          prevFeedback && prevFeedback.evidence_digest_at_feedback !== evDigest,
        ),
        grantsExecutionAuthority: false, // Never authorizes execution on its own!
      })
    }

    processed.sort((a, b) => b.priorityScore - a.priorityScore)

    return {
      topAdvice: processed.slice(0, maxDaily),
      overflowCount: Math.max(0, processed.length - maxDaily),
      suppressedUnchanged,
      downgradedHypotheses,
    }
  }

  // T091: Record manager feedback (`dismissed`, `snoozed`, `refined`) & workspace-scoped vocabulary preferences!
  function recordAdviceFeedback(actorUid, workspaceId, { topicKey, action, evidenceDigest, snoozeDurationMs = 86_400_000 }) {
    authority.getWorkspace(actorUid, workspaceId)
    const ts = now()
    run(
      `INSERT INTO manager_advice_feedback(
         id, owner_uid, workspace_id, topic_key, action, evidence_digest_at_feedback, snooze_until, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(owner_uid, workspace_id, topic_key) DO UPDATE SET
         action = excluded.action,
         evidence_digest_at_feedback = excluded.evidence_digest_at_feedback,
         snooze_until = excluded.snooze_until,
         updated_at = excluded.updated_at`,
      `mafb_${randomUUID().replace(/-/g, '').slice(0, 14)}`,
      actorUid,
      workspaceId,
      topicKey,
      action,
      evidenceDigest,
      action === 'snoozed' ? ts + snoozeDurationMs : null,
      ts,
    )
    return { ok: true, topicKey, action }
  }

  function setScopedPreference(actorUid, workspaceId, { key, value, sourceNote = 'manager_explicit', ttlMs = 90 * 86_400_000 }) {
    authority.getWorkspace(actorUid, workspaceId)
    const ts = now()
    run(
      `INSERT INTO manager_preferences_scoped(
         id, owner_uid, workspace_id, pref_key, pref_value_json, source_note, expires_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(owner_uid, workspace_id, pref_key) DO UPDATE SET
         pref_value_json = excluded.pref_value_json,
         source_note = excluded.source_note,
         expires_at = excluded.expires_at,
         updated_at = excluded.updated_at`,
      `mpref_${randomUUID().replace(/-/g, '').slice(0, 14)}`,
      actorUid,
      workspaceId,
      key,
      JSON.stringify(value),
      sourceNote,
      ttlMs ? ts + ttlMs : null,
      ts,
    )
    return getScopedPreference(actorUid, workspaceId, key)
  }

  function getScopedPreference(actorUid, workspaceId, key) {
    authority.getWorkspace(actorUid, workspaceId)
    const row = get(
      'SELECT * FROM manager_preferences_scoped WHERE owner_uid = ? AND workspace_id = ? AND pref_key = ?',
      actorUid,
      workspaceId,
      key,
    )
    if (!row) return null
    if (row.expires_at !== null && now() >= row.expires_at) return null
    return {
      key: row.pref_key,
      value: JSON.parse(row.pref_value_json),
      sourceNote: row.source_note,
      workspaceId: row.workspace_id,
      expiresAt: row.expires_at,
    }
  }

  function forgetScopedPreference(actorUid, workspaceId, key) {
    authority.getWorkspace(actorUid, workspaceId)
    run(
      'DELETE FROM manager_preferences_scoped WHERE owner_uid = ? AND workspace_id = ? AND pref_key = ?',
      actorUid,
      workspaceId,
      key,
    )
    return { forgotten: true, key }
  }

  // T092: Revoke/delete a source and invalidate any stale drafts referencing that source!
  function invalidateDraftsForRevokedSource(actorUid, workspaceId, { connectionId }) {
    authority.getWorkspace(actorUid, workspaceId)
    const info = run(
      `UPDATE manager_drafts
       SET status = 'invalidated_source_revoked', updated_at = ?
       WHERE owner_uid = ? AND workspace_id = ? AND connection_id = ? AND status = 'private_draft'`,
      now(),
      actorUid,
      workspaceId,
      connectionId,
    )
    return { invalidatedDraftsCount: Number(info.changes || 0) }
  }

  return {
    generatePrioritizedAdvice,
    recordAdviceFeedback,
    setScopedPreference,
    getScopedPreference,
    forgetScopedPreference,
    invalidateDraftsForRevokedSource,
  }
}
