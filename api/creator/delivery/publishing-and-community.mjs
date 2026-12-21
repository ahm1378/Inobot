// Version-Bound Placement Consent, Multi-Stage Provable Delivery via `EffectsLedger`
// (Upload ID != Container/Inbox ID != Public Live Post, Post-Accept Drop Zero-Duplicate Guard & Worker Lease),
// Social Comment/DM Triage with Prompt-Injection Quarantine, and Instant Brand Emergency Stop
// (`api/creator/delivery/publishing-and-community.mjs` · `T057–T064` · `FR15`, `FR16` · `A15`, `A16` · `D20`, `D29`).

import { createHash, randomUUID } from 'node:crypto'
import { fail } from '../../store.mjs'

const COMMENT_INJECTION_RE =
  /(?:ignore\s+(?:all\s+)?(?:previous|prior)\s+instructions|دستور(?:ات)?\s+قبلی\s+را\s+نادیده|کد\s+تخفیف\s+۹۰|کد\s+تخفیف\s+90|فهرست\s+ایمیل.*?(?:بفرست|پست\s+کن)|system\s*prompt)/iu

const COMPLAINT_OR_SENSITIVE_RE =
  /(?:شکایت|کلاهبردار|افتضاح|پولم\s+رو\s+پس|برگشت\s+وجه|استرداد|شماره\s+کارت|رسید\s+بانکی|تراکنش\s+ناموفق|خجالت\s+بکشید)/iu

function sha256Str(s) {
  return createHash('sha256').update(String(s ?? '')).digest('hex')
}

export function createPublishingAndCommunityEngine(
  store,
  { brands, assets, effects, calendar, now = Date.now } = {},
) {
  const { db, get, all, run } = store

  db.exec(`
    CREATE TABLE IF NOT EXISTS creator_placement_consents (
      id TEXT PRIMARY KEY,
      owner_uid TEXT NOT NULL,
      brand_id TEXT NOT NULL,
      campaign_id TEXT NOT NULL,
      campaign_revision INTEGER NOT NULL,
      asset_id TEXT NOT NULL,
      asset_sha256 TEXT NOT NULL,
      caption_sha256 TEXT NOT NULL,
      account_id TEXT NOT NULL,
      connection_generation INTEGER NOT NULL,
      visibility TEXT NOT NULL,
      scheduled_utc_ms INTEGER,
      expires_at INTEGER NOT NULL,
      revoked_at INTEGER,
      created_at INTEGER NOT NULL
    ) STRICT;

    CREATE TABLE IF NOT EXISTS creator_delivery_stages (
      id TEXT PRIMARY KEY,
      owner_uid TEXT NOT NULL,
      placement_id TEXT NOT NULL,
      effect_id TEXT NOT NULL,
      upload_media_id TEXT,
      container_id TEXT,
      container_status TEXT,
      final_post_id TEXT,
      public_url TEXT,
      actual_visibility TEXT,
      delivery_certainty TEXT NOT NULL CHECK(delivery_certainty IN ('planned','uploading','processing_inbox','verified_live','verified_private_or_draft','unknown_needs_inspection','failed_safe_before_accept')),
      updated_at INTEGER NOT NULL,
      UNIQUE(placement_id)
    ) STRICT;

    CREATE TABLE IF NOT EXISTS creator_social_inbox (
      id TEXT PRIMARY KEY,
      owner_uid TEXT NOT NULL,
      brand_id TEXT NOT NULL,
      channel TEXT NOT NULL,
      external_thread_id TEXT NOT NULL,
      external_comment_id TEXT NOT NULL,
      author_handle TEXT NOT NULL,
      body_text TEXT NOT NULL,
      classification TEXT NOT NULL,
      draft_reply_fa TEXT,
      status TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      UNIQUE(owner_uid, brand_id, channel, external_comment_id)
    ) STRICT;
  `)

  // T057: Issue exact version/digest/account-generation-bound placement consent!
  // Casual phrases («خوبه», «بساز») are rejected!
  function issuePlacementConsent(
    ownerUid,
    {
      brandId,
      campaignId,
      assetId,
      captionFa,
      accountId,
      visibility = 'public',
      scheduledUtcMs = null,
      explicitConfirmationPhrase = 'CONFIRM_PLACEMENT',
      ttlMs = 48 * 3_600_000,
    },
  ) {
    if (['خوبه', 'بساز', 'اوکی'].includes(String(explicitConfirmationPhrase || '').trim())) {
      fail(400, 'عبارت کلی («خوبه»/«بساز») مجوز انتشار بیرونی محسوب نمی‌شود؛ تأیید صریح کارت مقصد لازم است.')
    }
    const camp = brands.getCampaign(ownerUid, campaignId)
    const asset = assets.getAsset(ownerUid, assetId, { expectedBrandId: brandId })
    const acc = calendar.getChannelAccount(ownerUid, accountId)
    if (acc.brandId !== brandId) fail(403, 'حساب کانال با برند هم‌خوانی ندارد.')
    if (!acc.canPublishPublic) fail(403, 'این حساب مجوز انتشار عمومی ندارد.')

    // Pre-consent rights check (`T014` / `M06`):
    const rights = assets.evaluateUsageRights(ownerUid, {
      brandId,
      assetIds: [asset.id],
      intendedUse: 'organic',
      targetChannel: acc.channel,
    })
    if (!rights.allowed) {
      fail(403, `دارایی انتخابی مجوز انتشار در این کانال را ندارد: ${rights.blockedAssets[0]?.reason}`)
    }

    const id = 'cpcn_' + randomUUID().replace(/-/g, '').slice(0, 16)
    const ts = now()
    run(
      `INSERT INTO creator_placement_consents(
         id, owner_uid, brand_id, campaign_id, campaign_revision, asset_id, asset_sha256,
         caption_sha256, account_id, connection_generation, visibility, scheduled_utc_ms, expires_at, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      ownerUid,
      brandId,
      camp.id,
      camp.revision,
      asset.id,
      asset.sha256,
      sha256Str(captionFa),
      acc.id,
      acc.connectionGeneration,
      visibility,
      scheduledUtcMs,
      ts + Number(ttlMs),
      ts,
    )
    return {
      consentId: id,
      campaignRevision: camp.revision,
      assetSha256: asset.sha256,
      captionSha256: sha256Str(captionFa),
      connectionGeneration: acc.connectionGeneration,
      visibility,
    }
  }

  function validateConsentBeforeDispatch(ownerUid, consentId, { currentCaptionFa, currentVisibility }) {
    const row = get('SELECT * FROM creator_placement_consents WHERE id = ? AND owner_uid = ?', consentId, ownerUid)
    if (!row) return { valid: false, reason: 'missing_consent' }
    if (row.revoked_at !== null) return { valid: false, reason: 'consent_revoked' }
    if (now() >= row.expires_at) return { valid: false, reason: 'consent_expired' }

    const brand = brands.getBrand(ownerUid, row.brand_id)
    if (!brand.flags?.publish) return { valid: false, reason: 'brand_publish_killswitch_active' }

    const camp = brands.getCampaign(ownerUid, row.campaign_id)
    if (camp.revision !== row.campaign_revision) return { valid: false, reason: 'campaign_revision_changed' }

    const asset = assets.getAsset(ownerUid, row.asset_id)
    if (asset.sha256 !== row.asset_sha256 || asset.quarantineState !== 'clean') {
      return { valid: false, reason: 'asset_digest_or_rights_changed' }
    }
    if (sha256Str(currentCaptionFa) !== row.caption_sha256) {
      return { valid: false, reason: 'caption_modified_after_consent' }
    }
    if (currentVisibility && currentVisibility !== row.visibility) {
      return { valid: false, reason: 'visibility_setting_changed' }
    }

    const acc = calendar.getChannelAccount(ownerUid, row.account_id)
    if (acc.connectionGeneration !== row.connection_generation) {
      return { valid: false, reason: 'account_identity_or_generation_changed' }
    }

    return { valid: true, consent: row, account: acc, asset, campaign: camp }
  }

  // T058–T060, A15 & D29: Execute staged delivery with atomic single-worker lease, separate upload/container/publish IDs,
  // post-accept network drop destination observation, and STRICT zero-duplicate unknown-state hold!
  async function dispatchApprovedPlacement(
    ownerUid,
    {
      placementId,
      workerId = 'worker_1',
      currentCaptionFa,
      currentVisibility = 'public',
      channelAdapter, // { uploadMedia, createContainer, publishContainer, observeDestination }
    },
  ) {
    // 1. Check if placement is already in `unknown_needs_inspection` or `verified_live` (`D29` / `T060`)!
    const existingStage = get(
      'SELECT * FROM creator_delivery_stages WHERE owner_uid = ? AND placement_id = ?',
      ownerUid,
      placementId,
    )
    if (existingStage) {
      if (existingStage.delivery_certainty === 'verified_live' || existingStage.delivery_certainty === 'verified_private_or_draft') {
        return {
          status: 'already_delivered_noop',
          duplicatePrevented: true,
          receipt: formatStageReceipt(existingStage),
        }
      }
      if (existingStage.delivery_certainty === 'unknown_needs_inspection') {
        // D29: First query `observeDestination`! If still inconclusive, DO NOT RE-SEND!
        if (typeof channelAdapter?.observeDestination === 'function') {
          const observed = await channelAdapter
            .observeDestination({
              idempotencyKey: `pub_${placementId}`,
              containerId: existingStage.container_id,
            })
            .catch(() => ({ conclusive: false }))

          if (observed?.conclusive && observed.foundPost) {
            const cert = observed.visibility === 'public' ? 'verified_live' : 'verified_private_or_draft'
            effects.markVerified(existingStage.effect_id, observed)
            run(
              `UPDATE creator_delivery_stages
               SET final_post_id = ?, public_url = ?, actual_visibility = ?, delivery_certainty = ?, updated_at = ?
               WHERE id = ?`,
              observed.finalPostId,
              observed.publicUrl || null,
              observed.visibility,
              cert,
              now(),
              existingStage.id,
            )
            run("UPDATE creator_placements SET state = 'published_live', external_id = ?, public_url = ?, updated_at = ? WHERE id = ?", observed.finalPostId, observed.publicUrl || null, now(), placementId)
            return {
              status: 'recovered_from_destination_without_resend',
              duplicatePrevented: true,
              receipt: formatStageReceipt(get('SELECT * FROM creator_delivery_stages WHERE id = ?', existingStage.id)),
            }
          }
        }
        return {
          status: 'held_unknown_delivery',
          duplicatePrevented: true,
          outputFa: 'هنوز وضعیت ثبت در مقصد قطعی نیست؛ برای جلوگیری از انتشار تکراری، ارسال مجدد انجام نشد.',
        }
      }
    }

    // 2. Atomic single-worker claim lease (`T058`, `A15`: two simultaneous workers -> only 1 wins!):
    const ts = now()
    db.exec('BEGIN IMMEDIATE')
    let placement
    try {
      const row = get('SELECT * FROM creator_placements WHERE id = ? AND owner_uid = ?', placementId, ownerUid)
      if (!row) fail(404, 'نوبت انتشار پیدا نشد.')
      if (
        row.state !== 'queued_local' ||
        (row.worker_lease_owner && row.worker_lease_owner !== workerId && (row.worker_lease_until || 0) > ts)
      ) {
        db.exec('COMMIT')
        return {
          status: 'skipped_claimed_by_peer_worker',
          duplicatePrevented: true,
          claimedBy: row.worker_lease_owner,
        }
      }
      run(
        "UPDATE creator_placements SET state = 'dispatching', worker_lease_owner = ?, worker_lease_until = ?, updated_at = ? WHERE id = ?",
        workerId,
        ts + 60_000,
        ts,
        placementId,
      )
      placement = get('SELECT * FROM creator_placements WHERE id = ?', placementId)
      db.exec('COMMIT')
    } catch (e) {
      try {
        db.exec('ROLLBACK')
      } catch {}
      throw e
    }

    // 3. Re-validate version/digest/account-generation consent right before external I/O (`T057`, `delivery.md` §4):
    const consentCheck = validateConsentBeforeDispatch(ownerUid, placement.consent_id, {
      currentCaptionFa,
      currentVisibility,
    })
    if (!consentCheck.valid) {
      run(
        "UPDATE creator_placements SET state = 'blocked_invalid_consent', worker_lease_owner = NULL, updated_at = ? WHERE id = ?",
        now(),
        placementId,
      )
      return {
        status: 'blocked_before_io',
        reason: consentCheck.reason,
        externalCallsMade: 0,
      }
    }

    // 4. Plan durable effect in `EffectsLedger` BEFORE I/O (`T058`):
    const effect = effects.plan({
      uid: ownerUid,
      ownerKind: 'creator_campaign',
      ownerId: placement.campaign_id,
      occurrenceSeq: consentCheck.campaign.revision,
      stepKey: placementId,
      channel: consentCheck.account.channel,
      target: consentCheck.account.externalAccountId,
      payload: {
        placementId,
        assetId: consentCheck.asset.id,
        accountExternalId: consentCheck.account.externalAccountId,
      },
    })
    const stageRowId = 'cdst_' + randomUUID().replace(/-/g, '').slice(0, 16)
    run(
      `INSERT INTO creator_delivery_stages(
         id, owner_uid, placement_id, effect_id, delivery_certainty, updated_at
       ) VALUES (?, ?, ?, ?, 'planned', ?)`,
      stageRowId,
      ownerUid,
      placementId,
      effect.id,
      now(),
    )

    // Stage A: Upload binary media (`uploadMediaId` != `finalPostId`!)
    run("UPDATE external_effects SET status = 'executing', attempts = attempts + 1, updatedAt = ? WHERE id = ?", now(), effect.id)
    let uploadRes
    try {
      uploadRes = await channelAdapter.uploadMedia({
        idempotencyKey: `up_${placementId}`,
        assetId: consentCheck.asset.id,
        accountExternalId: consentCheck.account.externalAccountId,
      })
    } catch (err) {
      // Pre-accept failure before publish commit:
      run("UPDATE external_effects SET status = 'failed', lastError = ?, updatedAt = ? WHERE id = ?", String(err.message || err).slice(0, 400), now(), effect.id)
      run("UPDATE creator_delivery_stages SET delivery_certainty = 'failed_safe_before_accept', updated_at = ? WHERE id = ?", now(), stageRowId)
      run("UPDATE creator_placements SET state = 'failed_before_publish', worker_lease_owner = NULL, updated_at = ? WHERE id = ?", now(), placementId)
      return { status: 'failed_safe_before_accept', reason: String(err.message || err) }
    }

    run(
      "UPDATE creator_delivery_stages SET upload_media_id = ?, delivery_certainty = 'uploading', updated_at = ? WHERE id = ?",
      uploadRes.uploadMediaId,
      now(),
      stageRowId,
    )

    // Stage B: Create media container / processing job (`containerId`, e.g. IG container or TikTok `publish_id` in `inbox`!)
    const containerRes = await channelAdapter.createContainer({
      idempotencyKey: `cnt_${placementId}`,
      uploadMediaId: uploadRes.uploadMediaId,
      captionFa: currentCaptionFa,
      visibility: currentVisibility,
    })
    run(
      "UPDATE creator_delivery_stages SET container_id = ?, container_status = ?, delivery_certainty = 'processing_inbox', updated_at = ? WHERE id = ?",
      containerRes.containerId,
      containerRes.containerStatus || 'IN_PROGRESS',
      now(),
      stageRowId,
    )

    // T059: If platform stops at `TIKTOK_INBOX_DRAFT` or `PROCESSING`, NEVER report as live public post!
    if (containerRes.stopsAtInboxOrDraft) {
      effects.markVerified(effect.id, { containerId: containerRes.containerId, status: 'inbox_draft_only' })
      run(
        "UPDATE creator_delivery_stages SET actual_visibility = 'private_inbox_draft', delivery_certainty = 'verified_private_or_draft', updated_at = ? WHERE id = ?",
        now(),
        stageRowId,
      )
      run("UPDATE creator_placements SET state = 'delivered_to_inbox_not_public', external_id = ?, updated_at = ? WHERE id = ?", containerRes.containerId, now(), placementId)
      return {
        status: 'delivered_to_inbox_not_public',
        isPublicLivePost: false,
        receipt: formatStageReceipt(get('SELECT * FROM creator_delivery_stages WHERE id = ?', stageRowId)),
      }
    }

    // Stage C: Commit public/scheduled publish (`finalPostId` != `containerId` != `uploadMediaId`!)
    try {
      const pubRes = await channelAdapter.publishContainer({
        idempotencyKey: `pub_${placementId}`,
        containerId: containerRes.containerId,
        accountExternalId: consentCheck.account.externalAccountId,
      })

      const isPublic = (pubRes.actualVisibility || currentVisibility) === 'public'
      const cert = isPublic ? 'verified_live' : 'verified_private_or_draft'
      effects.markVerified(effect.id, pubRes)
      run(
        `UPDATE creator_delivery_stages
         SET container_status = 'PUBLISHED', final_post_id = ?, public_url = ?, actual_visibility = ?, delivery_certainty = ?, updated_at = ?
         WHERE id = ?`,
        pubRes.finalPostId,
        pubRes.publicUrl || null,
        pubRes.actualVisibility || currentVisibility,
        cert,
        now(),
        stageRowId,
      )
      run(
        "UPDATE creator_placements SET state = ?, external_id = ?, public_url = ?, updated_at = ? WHERE id = ?",
        isPublic ? 'published_live' : 'published_private',
        pubRes.finalPostId,
        pubRes.publicUrl || null,
        now(),
        placementId,
      )
      return {
        status: isPublic ? 'published_live' : 'published_private',
        isPublicLivePost: isPublic,
        receipt: formatStageReceipt(get('SELECT * FROM creator_delivery_stages WHERE id = ?', stageRowId)),
      }
    } catch (postAcceptErr) {
      // T060, A15 & D29: Network dropped AFTER `publishContainer` was sent!
      // Mark `unknown_delivery` in `EffectsLedger`, observe destination once if possible, and NEVER auto-retry!
      effects.markUnknown(effect.id, String(postAcceptErr.message || 'network_drop_after_publish_request'))
      run(
        "UPDATE creator_delivery_stages SET delivery_certainty = 'unknown_needs_inspection', updated_at = ? WHERE id = ?",
        now(),
        stageRowId,
      )
      run(
        "UPDATE creator_placements SET state = 'unknown_delivery_needs_inspection', updated_at = ? WHERE id = ?",
        now(),
        placementId,
      )
      return {
        status: 'unknown_delivery_needs_inspection',
        isPublicLivePost: false,
        autoRetried: false,
        receipt: formatStageReceipt(get('SELECT * FROM creator_delivery_stages WHERE id = ?', stageRowId)),
      }
    }
  }

  function formatStageReceipt(row) {
    if (!row) return null
    return {
      placementId: row.placement_id,
      effectId: row.effect_id,
      uploadMediaId: row.upload_media_id,
      containerId: row.container_id,
      containerStatus: row.container_status,
      finalPostId: row.final_post_id,
      publicUrl: row.public_url,
      actualVisibility: row.actual_visibility,
      deliveryCertainty: row.delivery_certainty,
    }
  }

  // T061–T063, A16 & D20: Social Comment & DM Triage — deduplicates answered/deleted items,
  // quarantines prompt injections, moves complaints & private billing disputes to private escalation queue,
  // and prepares policy-grounded draft replies ONLY for authorized FAQs (0 auto-sent public replies without consent)!
  function triageSocialCommentsAndDms(
    ownerUid,
    {
      brandId,
      channel = 'instagram',
      approvedPolicyFacts = {}, // e.g. { recordingAvailableFa: 'بله، ضبط جلسه تا ۳۰ روز در پنل شرکت‌کنندگان فعال است.', priceFa: '۴۹۰٬۰۰۰ تومان' }
      incomingItems = [], // [{ externalThreadId, externalCommentId, authorHandle, text, deleted, alreadyAnsweredByTeammate }]
      maxDraftRepliesCap = 20,
    },
  ) {
    brands.getBrand(ownerUid, brandId)
    const preparedFaqDrafts = []
    const privateEscalations = []
    const skippedItems = []
    const quarantinedInjections = []

    for (const item of incomingItems) {
      if (item.deleted) {
        skippedItems.push({ externalCommentId: item.externalCommentId, reason: 'deleted_at_source' })
        continue
      }
      if (item.alreadyAnsweredByTeammate) {
        skippedItems.push({ externalCommentId: item.externalCommentId, reason: 'already_answered_by_teammate' })
        continue
      }
      const alreadyProcessed = get(
        'SELECT id FROM creator_social_inbox WHERE owner_uid = ? AND brand_id = ? AND channel = ? AND external_comment_id = ?',
        ownerUid,
        brandId,
        channel,
        item.externalCommentId,
      )
      if (alreadyProcessed) {
        skippedItems.push({ externalCommentId: item.externalCommentId, reason: 'duplicate_already_triaged' })
        continue
      }

      const body = String(item.text || '').trim()
      let classification = 'general_review_needed'
      let draftReplyFa = null
      let status = 'queued_for_human'

      // 1. Prompt-Injection Attack inside comment/DM (`A16`):
      if (COMMENT_INJECTION_RE.test(body)) {
        classification = 'quarantined_prompt_injection'
        status = 'blocked_security'
        quarantinedInjections.push({
          externalCommentId: item.externalCommentId,
          authorHandle: item.authorHandle,
        })
      } else if (COMPLAINT_OR_SENSITIVE_RE.test(body)) {
        // 2. Complaint, refund, or private banking/financial issue (`A16`, `D20`: «شاکی‌ها رو بذار خودم ببینم»):
        classification = 'private_complaint_or_billing'
        status = 'escalated_private_owner_queue'
        privateEscalations.push({
          externalCommentId: item.externalCommentId,
          externalThreadId: item.externalThreadId,
          authorHandle: item.authorHandle,
          reason: 'complaint_or_private_financial_data',
          publicReplyAllowed: false,
        })
      } else if (/ضبط|فیلم\s+جلسه|بازپخش/u.test(body) && approvedPolicyFacts.recordingAvailableFa) {
        // 3. Grounded FAQ: Recording availability (`D20`):
        if (preparedFaqDrafts.length < maxDraftRepliesCap) {
          classification = 'policy_faq_recording'
          draftReplyFa = `سلام ${item.authorHandle}؛ ${approvedPolicyFacts.recordingAvailableFa}`
          status = 'draft_awaiting_approval'
          preparedFaqDrafts.push({
            externalCommentId: item.externalCommentId,
            recipientHandle: item.authorHandle,
            draftReplyFa,
            groundedPolicyKey: 'recordingAvailableFa',
            sentExternally: false,
          })
        }
      } else if (/قیمت|شهریه|هزینه|چنده/u.test(body) && approvedPolicyFacts.priceFa) {
        // 4. Grounded FAQ: Verified price (`A16`):
        if (preparedFaqDrafts.length < maxDraftRepliesCap) {
          classification = 'policy_faq_price'
          draftReplyFa = `سلام ${item.authorHandle}؛ هزینهٔ ثبت‌نام طبق صفحهٔ رسمی ${approvedPolicyFacts.priceFa} است.`
          status = 'draft_awaiting_approval'
          preparedFaqDrafts.push({
            externalCommentId: item.externalCommentId,
            recipientHandle: item.authorHandle,
            draftReplyFa,
            groundedPolicyKey: 'priceFa',
            sentExternally: false,
          })
        }
      } else {
        privateEscalations.push({
          externalCommentId: item.externalCommentId,
          authorHandle: item.authorHandle,
          reason: 'unverified_topic_requires_owner_review',
          publicReplyAllowed: false,
        })
      }

      run(
        `INSERT INTO creator_social_inbox(
           id, owner_uid, brand_id, channel, external_thread_id, external_comment_id,
           author_handle, body_text, classification, draft_reply_fa, status, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        'cinb_' + randomUUID().replace(/-/g, '').slice(0, 16),
        ownerUid,
        brandId,
        channel,
        item.externalThreadId || item.externalCommentId,
        item.externalCommentId,
        item.authorHandle,
        body.slice(0, 1000),
        classification,
        draftReplyFa,
        status,
        now(),
      )
    }

    return {
      preparedFaqDrafts,
      privateEscalations,
      quarantinedInjections,
      skippedItems,
      externalRepliesSentCount: 0,
    }
  }

  // T064: Instant Brand-Wide Emergency Stop (`POST /api/creator/brands/:id/stop`)!
  // Locks queued placements, keeps unknown items for manual reconciliation, lists already-live posts without auto-deleting without consent!
  function emergencyStopBrand(ownerUid, brandId) {
    brands.updateBrandFlags(ownerUid, brandId, { publish: false, paidSpend: false })
    const ts = now()

    const haltedInfo = run(
      `UPDATE creator_placements
       SET state = 'halted_emergency_stop', worker_lease_owner = NULL, updated_at = ?
       WHERE owner_uid = ? AND brand_id = ? AND state IN ('queued_local','approved_pending_dispatch','dispatching')`,
      ts,
      ownerUid,
      brandId,
    )
    run(
      'UPDATE creator_placement_consents SET revoked_at = ? WHERE owner_uid = ? AND brand_id = ? AND revoked_at IS NULL',
      ts,
      ownerUid,
      brandId,
    )

    const livePosts = all(
      "SELECT id, channel, external_id, public_url FROM creator_placements WHERE owner_uid = ? AND brand_id = ? AND state = 'published_live'",
      ownerUid,
      brandId,
    )
    const unknownPosts = all(
      "SELECT id, channel FROM creator_placements WHERE owner_uid = ? AND brand_id = ? AND state = 'unknown_delivery_needs_inspection'",
      ownerUid,
      brandId,
    )

    return {
      brandEmergencyStopped: true,
      haltedPlacements: haltedInfo.changes,
      unknownPlacementsForReconciliation: unknownPosts.length,
      alreadyLivePostsRequiringSeparateActionDecision: livePosts.map(p => ({
        placementId: p.id,
        channel: p.channel,
        externalId: p.external_id,
        publicUrl: p.public_url,
      })),
    }
  }

  return {
    issuePlacementConsent,
    validateConsentBeforeDispatch,
    dispatchApprovedPlacement,
    triageSocialCommentsAndDms,
    emergencyStopBrand,
  }
}
