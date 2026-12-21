// Agency & Team Review RBAC, Frame/Slide-Pinned Feedback with Conflict Escalation,
// Revocable Filtered Guest Share Links (+ Owner-Only Private Links), and Sponsor Contract Verifier
// (`api/creator/editing/reviews-and-agency.mjs` · `T045`, `T046`, `T047`, `T048` · `FR12` · `A12` · `D30`).

import { randomBytes, randomUUID } from 'node:crypto'
import { fail } from '../../store.mjs'

const VALID_ROLES = new Set(['owner', 'creator', 'brand_reviewer', 'publisher', 'budget_owner', 'guest_client'])

export function createReviewsAndAgencyEngine(store, { brands, assets, now = Date.now } = {}) {
  const { db, get, all, run } = store

  db.exec(`
    CREATE TABLE IF NOT EXISTS creator_collaborators (
      id TEXT PRIMARY KEY,
      owner_uid TEXT NOT NULL,
      brand_id TEXT NOT NULL,
      member_uid TEXT NOT NULL,
      role TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      UNIQUE(brand_id, member_uid)
    ) STRICT;

    CREATE TABLE IF NOT EXISTS creator_approvals (
      id TEXT PRIMARY KEY,
      owner_uid TEXT NOT NULL,
      brand_id TEXT NOT NULL,
      campaign_id TEXT NOT NULL,
      campaign_revision INTEGER NOT NULL,
      asset_id TEXT,
      actor_uid TEXT NOT NULL,
      actor_role TEXT NOT NULL,
      approval_scope TEXT NOT NULL CHECK(approval_scope IN ('content_review','external_publish','paid_spend')),
      decision TEXT NOT NULL CHECK(decision IN ('approved','changes_requested','invalidated')),
      invalidation_reason TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS cr_approvals_camp ON creator_approvals(campaign_id, campaign_revision, decision);

    CREATE TABLE IF NOT EXISTS creator_review_comments (
      id TEXT PRIMARY KEY,
      owner_uid TEXT NOT NULL,
      brand_id TEXT NOT NULL,
      campaign_id TEXT NOT NULL,
      campaign_revision INTEGER NOT NULL,
      asset_id TEXT NOT NULL,
      target_anchor TEXT NOT NULL,
      author_uid TEXT NOT NULL,
      author_role TEXT NOT NULL,
      stance TEXT NOT NULL CHECK(stance IN ('change_requested','keep_as_is','note')),
      comment_fa TEXT NOT NULL,
      conflict_state TEXT NOT NULL DEFAULT 'clear' CHECK(conflict_state IN ('clear','escalated_to_owner','resolved_by_owner')),
      resolution_note TEXT,
      created_at INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS cr_comments_anchor ON creator_review_comments(campaign_id, campaign_revision, asset_id, target_anchor);
  `)

  // T045: Assign or check role on a brand (`owner` > `publisher` / `budget_owner` / `brand_reviewer` / `creator` / `guest_client`)
  function assignCollaboratorRole(ownerUid, { brandId, memberUid, role }) {
    brands.getBrand(ownerUid, brandId)
    if (!VALID_ROLES.has(role)) fail(400, `نقش «${role}» معتبر نیست.`)
    const id = 'ccol_' + randomUUID().replace(/-/g, '').slice(0, 16)
    run(
      `INSERT OR REPLACE INTO creator_collaborators(id, owner_uid, brand_id, member_uid, role, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      id,
      ownerUid,
      brandId,
      memberUid,
      role,
      now(),
    )
    return { id, brandId, memberUid, role }
  }

  function resolveActorRole(ownerUid, brandId, actorUid) {
    if (actorUid === ownerUid) return 'owner'
    const row = get(
      'SELECT role FROM creator_collaborators WHERE owner_uid = ? AND brand_id = ? AND member_uid = ?',
      ownerUid,
      brandId,
      actorUid,
    )
    return row?.role || null
  }

  // T045 & A12: Enforce strict separation between content review approval, external publishing, and paid ad budget!
  function recordApprovalDecision(
    ownerUid,
    {
      brandId,
      campaignId,
      actorUid,
      approvalScope = 'content_review', // 'content_review' | 'external_publish' | 'paid_spend'
      decision = 'approved', // 'approved' | 'changes_requested'
      assetId = null,
    },
  ) {
    const camp = brands.getCampaign(ownerUid, campaignId)
    const role = resolveActorRole(ownerUid, brandId, actorUid)
    if (!role) fail(403, 'شما در این برند نقشی ندارید.')

    if (approvalScope === 'content_review' && !['owner', 'brand_reviewer', 'publisher'].includes(role)) {
      fail(403, `نقش «${role}» صلاحیت تأیید محتوا ندارد.`)
    }
    if (approvalScope === 'external_publish' && !['owner', 'publisher'].includes(role)) {
      fail(403, `نقش «${role}» فقط اجازهٔ بازبینی محتوا دارد و مجاز به صدور دستور انتشار بیرونی نیست.`)
    }
    if (approvalScope === 'paid_spend' && !['owner', 'budget_owner'].includes(role)) {
      fail(403, `نقش «${role}» صلاحیت تأیید بودجه و خرج تبلیغاتی ندارد.`)
    }

    const id = 'capr_' + randomUUID().replace(/-/g, '').slice(0, 16)
    const ts = now()
    run(
      `INSERT INTO creator_approvals(
         id, owner_uid, brand_id, campaign_id, campaign_revision, asset_id,
         actor_uid, actor_role, approval_scope, decision, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      ownerUid,
      brandId,
      camp.id,
      camp.revision,
      assetId,
      actorUid,
      role,
      approvalScope,
      decision,
      ts,
      ts,
    )
    return {
      id,
      campaignId: camp.id,
      revision: camp.revision,
      actorRole: role,
      approvalScope,
      decision,
      grantsExternalPublish: approvalScope === 'external_publish' && decision === 'approved',
      grantsPaidSpend: approvalScope === 'paid_spend' && decision === 'approved',
    }
  }

  function invalidateApprovalsForCampaign(ownerUid, campaignId, reason = 'revision_changed') {
    const ts = now()
    const info = run(
      `UPDATE creator_approvals
       SET decision = 'invalidated', invalidation_reason = ?, updated_at = ?
       WHERE owner_uid = ? AND campaign_id = ? AND decision = 'approved'`,
      reason,
      ts,
      ownerUid,
      campaignId,
    )
    // Also expire/revoke guest share links pinned to older revisions (`A12`)!
    run(
      "UPDATE creator_share_links SET revoked_at = ? WHERE owner_uid = ? AND campaign_id = ? AND audience_role = 'guest_client' AND revoked_at IS NULL",
      ts,
      ownerUid,
      campaignId,
    )
    return { invalidatedCount: info.changes }
  }

  function getAuthorizationSummary(ownerUid, campaignId) {
    const camp = brands.getCampaign(ownerUid, campaignId)
    const active = all(
      "SELECT approval_scope, actor_role FROM creator_approvals WHERE owner_uid = ? AND campaign_id = ? AND campaign_revision = ? AND decision = 'approved'",
      ownerUid,
      camp.id,
      camp.revision,
    )
    const openConflicts = all(
      "SELECT id FROM creator_review_comments WHERE owner_uid = ? AND campaign_id = ? AND campaign_revision = ? AND conflict_state = 'escalated_to_owner'",
      ownerUid,
      camp.id,
      camp.revision,
    )
    return {
      campaignId: camp.id,
      revision: camp.revision,
      contentApproved: active.some(a => a.approval_scope === 'content_review'),
      publishAuthorized: active.some(a => a.approval_scope === 'external_publish') && openConflicts.length === 0,
      paidSpendAuthorized: active.some(a => a.approval_scope === 'paid_spend') && openConflicts.length === 0,
      unresolvedConflictsCount: openConflicts.length,
    }
  }

  // T046 & A12: Frame/Slide/Section-pinned review comments with automatic conflict detection & escalation to decision owner!
  function addPinnedReviewComment(
    ownerUid,
    {
      brandId,
      campaignId,
      assetId,
      targetAnchor, // e.g. 'frame:00:08', 'slide:4:headline', 'email:cta'
      authorUid,
      stance = 'change_requested', // 'change_requested' | 'keep_as_is' | 'note'
      commentFa,
    },
  ) {
    const camp = brands.getCampaign(ownerUid, campaignId)
    const role = resolveActorRole(ownerUid, brandId, authorUid)
    if (!role) fail(403, 'دسترسی ثبت بازخورد برای این کاربر وجود ندارد.')

    const existingOnAnchor = all(
      'SELECT * FROM creator_review_comments WHERE owner_uid = ? AND campaign_id = ? AND campaign_revision = ? AND asset_id = ? AND target_anchor = ?',
      ownerUid,
      camp.id,
      camp.revision,
      assetId,
      targetAnchor,
    )

    // Detect conflicting feedback: opposing stance (`change_requested` vs `keep_as_is`) OR two distinct `change_requested` directives from different reviewers!
    const hasConflict = existingOnAnchor.some(
      prev =>
        prev.author_uid !== authorUid &&
        prev.conflict_state !== 'resolved_by_owner' &&
        ((prev.stance === 'change_requested' && stance === 'keep_as_is') ||
          (prev.stance === 'keep_as_is' && stance === 'change_requested') ||
          (prev.stance === 'change_requested' && stance === 'change_requested' && prev.comment_fa !== commentFa)),
    )

    const conflictState = hasConflict ? 'escalated_to_owner' : 'clear'
    const id = 'ccmt_' + randomUUID().replace(/-/g, '').slice(0, 16)
    run(
      `INSERT INTO creator_review_comments(
         id, owner_uid, brand_id, campaign_id, campaign_revision, asset_id,
         target_anchor, author_uid, author_role, stance, comment_fa, conflict_state, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      ownerUid,
      brandId,
      camp.id,
      camp.revision,
      assetId,
      targetAnchor,
      authorUid,
      role,
      stance,
      String(commentFa || '').trim(),
      conflictState,
      now(),
    )

    if (hasConflict) {
      run(
        `UPDATE creator_review_comments
         SET conflict_state = 'escalated_to_owner'
         WHERE owner_uid = ? AND campaign_id = ? AND campaign_revision = ? AND asset_id = ? AND target_anchor = ?`,
        ownerUid,
        camp.id,
        camp.revision,
        assetId,
        targetAnchor,
      )
    }

    return {
      id,
      campaignId: camp.id,
      revision: camp.revision,
      assetId,
      targetAnchor,
      stance,
      conflictState,
      requiresDecisionOwnerResolution: hasConflict,
    }
  }

  function resolveCommentConflict(ownerUid, { brandId, campaignId, targetAnchor, actorUid, resolutionNoteFa }) {
    const role = resolveActorRole(ownerUid, brandId, actorUid)
    if (role !== 'owner') {
      fail(403, 'فقط مالک/تصمیم‌گیرندهٔ نهایی برند اجازهٔ حل تعارض بازبین‌ها را دارد.')
    }
    const camp = brands.getCampaign(ownerUid, campaignId)
    const info = run(
      `UPDATE creator_review_comments
       SET conflict_state = 'resolved_by_owner', resolution_note = ?
       WHERE owner_uid = ? AND campaign_id = ? AND campaign_revision = ? AND target_anchor = ?`,
      resolutionNoteFa,
      ownerUid,
      camp.id,
      camp.revision,
      targetAnchor,
    )
    return { resolvedCommentsCount: info.changes, targetAnchor, resolutionNoteFa }
  }

  // T047, A12 & D30: Create revocable, filtered guest share link OR owner-only private link!
  //   - `audienceRole: 'guest_client'` -> scrubbed read-only preview of ONLY finalized outputs on exact `campaign.revision`
  //     (ZERO internal chat, ZERO raw master files, ZERO reviewer disputes, ZERO other brands!).
  //   - `audienceRole: 'owner_only'` (`D30`: «صبر کن، فقط واسه خودم لینک بده») -> revokes any pending guest links on that asset/campaign
  //     and restricts inspection strictly to `actorUid === ownerUid`!
  function createFilteredShareLink(
    ownerUid,
    {
      campaignId,
      assetId = null,
      audienceRole = 'guest_client', // 'guest_client' | 'owner_only'
      ttlMs = 7 * 86_400_000,
    },
  ) {
    const camp = brands.getCampaign(ownerUid, campaignId)
    const ts = now()

    if (audienceRole === 'owner_only') {
      // D30: Immediately revoke any guest share links on this campaign/asset!
      run(
        "UPDATE creator_share_links SET revoked_at = ? WHERE owner_uid = ? AND campaign_id = ? AND audience_role = 'guest_client' AND revoked_at IS NULL",
        ts,
        ownerUid,
        camp.id,
      )
    }

    const token = 'csh_' + randomBytes(24).toString('hex')
    run(
      `INSERT INTO creator_share_links(
         token, owner_uid, brand_id, campaign_id, asset_id, variant_revision, audience_role, expires_at, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      token,
      ownerUid,
      camp.brandId,
      camp.id,
      assetId,
      camp.revision,
      audienceRole,
      ts + Number(ttlMs),
      ts,
    )

    return {
      token,
      sharePath: `/api/creator/shared/${token}`,
      audienceRole,
      pinnedRevision: camp.revision,
      expiresAt: ts + Number(ttlMs),
      sentExternallyToClient: false,
    }
  }

  function revokeShareLink(ownerUid, token) {
    const info = run(
      'UPDATE creator_share_links SET revoked_at = ? WHERE token = ? AND owner_uid = ?',
      now(),
      token,
      ownerUid,
    )
    if (!info.changes) fail(404, 'لینک اشتراک پیدا نشد.')
    return { revoked: true, token }
  }

  function inspectSharedLink(token, { viewerUid = null } = {}) {
    const row = get('SELECT * FROM creator_share_links WHERE token = ?', token)
    if (!row) fail(404, 'لینک اشتراک معتبر نیست.')
    if (row.revoked_at !== null) fail(410, 'دسترسی این لینک لغو شده یا نسخهٔ جدیدی جایگزین آن شده است.')
    if (now() >= row.expires_at) fail(410, 'مهلت زمانی این لینک به پایان رسیده است.')

    if (row.audience_role === 'owner_only') {
      if (!viewerUid || viewerUid !== row.owner_uid) {
        fail(403, 'این لینک خصوصی و فقط مخصوص حساب مالک است.')
      }
    }

    const camp = brands.getCampaign(row.owner_uid, row.campaign_id)
    const brand = brands.getBrand(row.owner_uid, row.brand_id)
    if (row.audience_role === 'guest_client' && camp.revision !== row.variant_revision) {
      fail(410, 'نسخهٔ کمپین تغییر کرده و لینک مهمان قبلی دیگر معتبر نیست.')
    }

    // Filter outputs strictly: exclude `source_raw`, exclude storage paths, exclude internal chat/events/other brands!
    const allOutputs = camp.latestCard?.outputs || []
    const visibleOutputs = row.asset_id ? allOutputs.filter(o => o.assetId === row.asset_id) : allOutputs

    return {
      audienceRole: row.audience_role,
      brandName: brand.name,
      campaignTitle: camp.title,
      pinnedRevision: row.variant_revision,
      outputs: visibleOutputs.map(o => ({
        kind: o.kind,
        titleFa: o.titleFa || o.subjectFa,
        durationSec: o.durationSec || null,
        slideNumber: o.slideNumber || null,
      })),
      // Explicitly omitted: raw master assets, internal chat history, team comments, other brands!
      includesInternalChat: false,
      includesRawMasterFiles: false,
      includesOtherBrands: false,
    }
  }

  // T048: Sponsor Deliverable Pack Builder & Contractual Clause Verifier
  function verifySponsorDeliverablePack(
    ownerUid,
    {
      campaignId,
      sponsorContract = {
        sponsorName: '',
        requiredDeliverableKinds: ['video_clip', 'carousel_slide'],
        requiredDisclosureTag: '#اسپانسر',
        forbiddenCompetitorNames: [],
        requiredLandingUrlPrefix: 'https://',
      },
      captionAndEmailTextFa = '',
      ctaUrl = '',
    },
  ) {
    const camp = brands.getCampaign(ownerUid, campaignId)
    const outputs = camp.latestCard?.outputs || []
    const presentKinds = new Set(outputs.map(o => o.kind))

    const violations = []
    for (const reqKind of sponsorContract.requiredDeliverableKinds || []) {
      if (!presentKinds.has(reqKind)) {
        violations.push({ clause: 'missing_required_deliverable', detail: reqKind })
      }
    }

    if (
      sponsorContract.requiredDisclosureTag &&
      !String(captionAndEmailTextFa).includes(sponsorContract.requiredDisclosureTag)
    ) {
      violations.push({
        clause: 'missing_sponsor_disclosure_tag',
        detail: `برچسب شفافیت «${sponsorContract.requiredDisclosureTag}» در متن درج نشده است.`,
      })
    }

    for (const comp of sponsorContract.forbiddenCompetitorNames || []) {
      if (comp && String(captionAndEmailTextFa).toLowerCase().includes(String(comp).toLowerCase())) {
        violations.push({
          clause: 'forbidden_competitor_mention',
          detail: `ذکر نام رقیب غیرمجاز «${comp}» خلاف قرارداد اسپانسر است.`,
        })
      }
    }

    if (
      sponsorContract.requiredLandingUrlPrefix &&
      !String(ctaUrl).startsWith(sponsorContract.requiredLandingUrlPrefix)
    ) {
      violations.push({
        clause: 'sponsor_url_mismatch',
        detail: `لینک مقصد باید با «${sponsorContract.requiredLandingUrlPrefix}» آغاز شود.`,
      })
    }

    return {
      campaignId: camp.id,
      revision: camp.revision,
      sponsorName: sponsorContract.sponsorName,
      compliant: violations.length === 0,
      violations,
      verifiedAssetManifest: outputs.map(o => ({
        kind: o.kind,
        assetId: o.assetId,
        sha256: assets.getAsset(ownerUid, o.assetId).sha256,
      })),
    }
  }

  return {
    assignCollaboratorRole,
    resolveActorRole,
    recordApprovalDecision,
    invalidateApprovalsForCampaign,
    getAuthorizationSummary,
    addPinnedReviewComment,
    resolveCommentConflict,
    createFilteredShareLink,
    revokeShareLink,
    inspectSharedLink,
    verifySponsorDeliverablePack,
  }
}
