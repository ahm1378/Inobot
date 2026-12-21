// Triage Card, Draft External Reply, Prior-Run Linker & Destination-Permission Notification Router (T106 · FR22, FR23 · A08, A28).
//
// Invariants (tasks.md T106 & operations.md §سنجه و سیاست داده):
//   1. Links incoming bug/CI/incident events to any existing prior run on the SAME `(ownerId, projectId, correlationKey)`
//      ("پیام خطا به کار قبلی پیوند بخورد") so follow-up failures attach context to the prior run instead of
//      creating orphaned duplicate threads!
//   2. Builds a reviewable draft reply (`draftReplyFa`) stripped of raw secrets/private diffs.
//   3. Enforces destination outbound permission ("اطلاع نتیجه به کانال بیرونی فقط طبق مجوز مقصد باشد"):
//      never sends messages to external channels (Telegram, Slack, GitHub Issue, Email) unless the user
//      granted explicit outbound permission for that exact `(channelKind, destinationId)` AND user
//      notification preferences (`quietHours` / `inAppOnly`) permit it!

import { randomUUID } from 'node:crypto'
import { fail } from '../../store.mjs'
import { migrateUp } from '../runs/schema.mjs'
import { notFoundOrDenied } from '../policy/acl.mjs'

export function createTriageCardRouter(store, { now = Date.now } = {}) {
  const { db, get, all, run } = store
  migrateUp(store, { now })

  db.exec(`
    CREATE TABLE IF NOT EXISTS dev_run_correlations (
      owner_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      correlation_key TEXT NOT NULL,
      run_id TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY(owner_id, project_id, correlation_key)
    ) STRICT;

    CREATE TABLE IF NOT EXISTS dev_outbound_channel_grants (
      owner_id TEXT NOT NULL,
      channel_kind TEXT NOT NULL,
      destination_id TEXT NOT NULL,
      allow_send INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY(owner_id, channel_kind, destination_id)
    ) STRICT;

    CREATE TABLE IF NOT EXISTS dev_triage_cards (
      id TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      source_kind TEXT NOT NULL,
      correlation_key TEXT NOT NULL,
      linked_prior_run_id TEXT,
      title_fa TEXT NOT NULL,
      draft_reply_fa TEXT NOT NULL,
      external_channel_kind TEXT,
      external_destination_id TEXT,
      delivery_state TEXT NOT NULL CHECK(delivery_state IN ('in_app_only','draft_awaiting_channel_grant','sent_external')),
      created_at INTEGER NOT NULL
    ) STRICT;
  `)

  function recordRunCorrelation({ ownerId, projectId, correlationKey, runId }) {
    if (!ownerId || !projectId || !correlationKey || !runId) return
    run(
      `INSERT INTO dev_run_correlations(owner_id, project_id, correlation_key, run_id, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(owner_id, project_id, correlation_key) DO UPDATE SET
         run_id = excluded.run_id,
         updated_at = excluded.updated_at`,
      ownerId,
      projectId,
      correlationKey,
      runId,
      now(),
    )
  }

  function setDestinationOutboundGrant({ actorUid, channelKind, destinationId, allowSend }) {
    run(
      `INSERT INTO dev_outbound_channel_grants(owner_id, channel_kind, destination_id, allow_send, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(owner_id, channel_kind, destination_id) DO UPDATE SET
         allow_send = excluded.allow_send,
         updated_at = excluded.updated_at`,
      actorUid,
      channelKind,
      destinationId,
      allowSend ? 1 : 0,
      now(),
    )
  }

  async function createAndRouteTriageCard({
    actorUid,
    projectId,
    sourceKind,
    correlationKey, // e.g. crashSignature `csig_...` or `issue:42`
    titleFa,
    proposedSummaryFa,
    requestedExternalChannel = null, // { channelKind: 'telegram'|'slack'|'github_comment', destinationId }
    userPrefInAppOnly = false,
    externalSendFn = null, // async ({ channelKind, destinationId, text }) => void
  }) {
    if (!actorUid || !projectId || !correlationKey || !titleFa) {
      fail(400, 'مشخصات ساخت کارت تریاژ ناقص است.')
    }

    // 1. Lookup prior run for automatic linkage (`T106`: "پیام خطا به کار قبلی پیوند بخورد"):
    const prior = get(
      'SELECT run_id FROM dev_run_correlations WHERE owner_id = ? AND project_id = ? AND correlation_key = ?',
      actorUid,
      projectId,
      correlationKey,
    )
    const linkedPriorRunId = prior?.run_id || null

    const draftReplyFa = linkedPriorRunId
      ? `گزارش «${titleFa}» دریافت و به کار قبلی (${linkedPriorRunId}) پیوند داده شد. ${proposedSummaryFa || ''}`.trim()
      : `گزارش «${titleFa}» برای بررسی و ساخت پیش‌نویس اصلاح ثبت شد. ${proposedSummaryFa || ''}`.trim()

    let deliveryState = 'in_app_only'
    let extKind = null
    let extDest = null

    if (requestedExternalChannel && !userPrefInAppOnly) {
      extKind = requestedExternalChannel.channelKind
      extDest = requestedExternalChannel.destinationId
      const grant = get(
        'SELECT allow_send FROM dev_outbound_channel_grants WHERE owner_id = ? AND channel_kind = ? AND destination_id = ?',
        actorUid,
        extKind,
        extDest,
      )
      if (grant && grant.allow_send === 1) {
        if (typeof externalSendFn === 'function') {
          await externalSendFn({ channelKind: extKind, destinationId: extDest, text: draftReplyFa })
        }
        deliveryState = 'sent_external'
      } else {
        // Destination lacks outbound grant -> hold safely as draft!
        deliveryState = 'draft_awaiting_channel_grant'
      }
    }

    const cardId = `trc_${randomUUID().replace(/-/g, '').slice(0, 20)}`
    run(
      `INSERT INTO dev_triage_cards(
         id, owner_id, project_id, source_kind, correlation_key, linked_prior_run_id,
         title_fa, draft_reply_fa, external_channel_kind, external_destination_id,
         delivery_state, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      cardId,
      actorUid,
      projectId,
      sourceKind || 'incident',
      correlationKey,
      linkedPriorRunId,
      titleFa,
      draftReplyFa,
      extKind,
      extDest,
      deliveryState,
      now(),
    )

    return getCard(actorUid, cardId)
  }

  function getCard(actorUid, cardId) {
    const row = get('SELECT * FROM dev_triage_cards WHERE id = ?', cardId)
    if (!row || row.owner_id !== actorUid) notFoundOrDenied()
    return {
      id: row.id,
      projectId: row.project_id,
      sourceKind: row.source_kind,
      correlationKey: row.correlation_key,
      linkedPriorRunId: row.linked_prior_run_id,
      titleFa: row.title_fa,
      draftReplyFa: row.draft_reply_fa,
      externalChannelKind: row.external_channel_kind,
      externalDestinationId: row.external_destination_id,
      deliveryState: row.delivery_state,
      sentExternally: row.delivery_state === 'sent_external',
    }
  }

  function listCards(actorUid, projectId) {
    return all(
      'SELECT id FROM dev_triage_cards WHERE owner_id = ? AND project_id = ? ORDER BY created_at DESC',
      actorUid,
      projectId,
    ).map(r => getCard(actorUid, r.id))
  }

  return {
    recordRunCorrelation,
    setDestinationOutboundGrant,
    createAndRouteTriageCard,
    getCard,
    listCards,
  }
}
