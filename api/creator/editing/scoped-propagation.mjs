// Scoped Global Propagation Engine, Semantic Role Dependency Resolver, Atomic Approval Suspension,
// Stale-Worker Revision Fence & Published-Placement Reconciliation
// (`api/creator/editing/scoped-propagation.mjs` · `T033`, `T034`, `T035`, `T036` · `FR09` · `A09` · `D18`).

import { fail } from '../../store.mjs'

export function createScopedPropagationEngine(
  store,
  { brands, assets, production, reviews, now = Date.now } = {},
) {
  const { db, all, run } = store

  db.exec(`
    CREATE TABLE IF NOT EXISTS creator_reconciliations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      owner_uid TEXT NOT NULL,
      campaign_id TEXT NOT NULL,
      from_revision INTEGER NOT NULL,
      to_revision INTEGER NOT NULL,
      semantic_role TEXT NOT NULL,
      before_value TEXT NOT NULL,
      after_value TEXT NOT NULL,
      channel TEXT NOT NULL,
      external_ref TEXT,
      placement_state TEXT NOT NULL,
      action_required TEXT NOT NULL,
      resolved_at INTEGER,
      created_at INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS cr_recon_camp ON creator_reconciliations(owner_uid, campaign_id);
  `)

  // T034 & A09: Fence background render workers by `workerBaseRevision`!
  // If a stale worker trained/dispatched on `rev 1` returns AFTER the user changed `event.time` to `rev 2`,
  // its late output is strictly rejected and NEVER overwrites `rev 2` or enters delivery!
  function submitWorkerRenderResult(
    actorUid,
    { campaignId, workerBaseRevision, outputPayload, workerId = 'bg_worker' },
  ) {
    const cur = brands.getCampaign(actorUid, campaignId)
    if (Number(workerBaseRevision) !== cur.revision) {
      brands.appendCampaignEvent(actorUid, campaignId, cur.revision, 'worker.stale_result_fenced', {
        workerId,
        workerBaseRevision,
        activeRevision: cur.revision,
        discardedOutputKind: outputPayload?.kind || 'unknown',
      })
      fail(
        409,
        `خروجی دیررس کارگر قدیمی (نسخهٔ ${workerBaseRevision}) رد شد چون کمپین روی نسخهٔ ${cur.revision} قرار دارد.`,
      )
    }
    return { accepted: true, activeRevision: cur.revision }
  }

  // Register an independent deliverable (e.g. evergreen educational tip post or roast guide) on the campaign
  // that has ZERO dependency on `event.time` or `offer.price` so `A09` can verify it remains 100% untouched!
  function attachIndependentDeliverable(actorUid, campaignId, { titleFa, assetId, kind = 'educational_post' }) {
    const cur = brands.getCampaign(actorUid, campaignId)
    const card = cur.latestCard || { kind: 'creator_campaign_card', outputs: [] }
    const nextOutputs = [
      ...(card.outputs || []),
      {
        logicalGroup: 'independent_educational',
        kind,
        assetId,
        titleFa,
        independentOfEventSchedule: true,
        previewUrl: `/api/creator/assets/${assetId}/preview`,
        downloadUrl: `/api/creator/assets/${assetId}/download`,
      },
    ]
    return brands.updateCampaignRevision(actorUid, campaignId, {
      bumpRevision: false,
      latestCard: { ...card, outputs: nextOutputs },
      eventKind: 'campaign.independent_output_attached',
      eventPayload: { assetId, kind },
    })
  }

  // T033–T036 & A09 & D18: Apply a scoped semantic fact change across ONLY dependent deliverables,
  // preserving locked roles (`publish.time`), invalidating prior approvals & queued internal sends,
  // stripping stale spoken audio segments (never hiding stale speech under fake subtitles!), and flagging external placements!
  async function applySemanticFactPropagation({
    actorUid,
    campaign,
    factUpdates = [],
    lockedRoles = [],
    prohibitions = [],
    extractorUsed = 'compositional_local_v1',
  }) {
    const brand = brands.getBrand(actorUid, campaign.brandId)
    const mergedLocks = [...new Set([...(campaign.lockedRoles || []), ...lockedRoles])]
    const mergedProhibitions = [...new Set([...(campaign.prohibitions || []), ...prohibitions])]

    // 1. Check if a requested fact update collides with an explicitly locked role!
    for (const fu of factUpdates) {
      if (mergedLocks.includes(fu.semanticRole)) {
        fail(409, `نقش «${fu.semanticRole}» قفل شده است و بدون بازکردن صریح تغییر نمی‌کند.`)
      }
    }

    // 2. If user announced a change without giving the new value yet (e.g. exact sentence «ساعت کلاس عوض شد ولی ساعت پست رو تغییر نده»!):
    //    Immediately suspend dependent approvals & placements (`T034`), lock `publish.time`, store `pendingFactRole`, and ask 1 crisp question!
    const missingTimeUpdate = factUpdates.find(f => f.newValue === 'NEEDS_NEW_EVENT_TIME')
    if (missingTimeUpdate) {
      if (reviews?.invalidateApprovalsForCampaign) {
        reviews.invalidateApprovalsForCampaign(actorUid, campaign.id, 'event_time_change_announced')
      }
      const suspended = brands.updateCampaignRevision(actorUid, campaign.id, {
        bumpRevision: true,
        nextStatus: 'awaiting_fact_value',
        prohibitions: mergedProhibitions,
        lockedRoles: mergedLocks,
        factsPatch: {
          pendingFactRole: 'event.time',
          approvalsInvalidatedAtRev: campaign.revision + 1,
        },
        extractorUsed,
        eventKind: 'campaign.dependent_approvals_suspended',
        eventPayload: { pendingFactRole: 'event.time', lockedRoles: mergedLocks },
      })
      return {
        campaign: suspended,
        needsClarification: true,
        outputFa:
          'تأییدهای قبلی خروجی‌های وابسته متوقف شد و ساعت انتشار پست بدون تغییر قفل ماند. ساعت جدید برگزاری چند است تا کلیپ، اسلایدها و ایمیل را با آن بازسازی کنم؟',
      }
    }

    // 3. Inspect semantic dependency graph (`creator_dependencies`) at current revision (`T033`):
    const currentDeps = production.listDependencies(actorUid, campaign.id, campaign.revision)
    const changedRoles = new Set(factUpdates.map(f => f.semanticRole))

    const affectedOutputKinds = new Set()
    const affectedAssetIds = new Set()
    for (const dep of currentDeps) {
      if (changedRoles.has(dep.semanticRole)) {
        affectedOutputKinds.add(dep.outputKind)
        affectedAssetIds.add(dep.assetId)
      }
    }

    const oldFacts = { ...(campaign.facts || {}) }
    const nextFacts = { ...oldFacts, pendingFactRole: null }
    const roleDiffs = []

    for (const fu of factUpdates) {
      const prevVal =
        fu.semanticRole === 'event.time'
          ? String(oldFacts['event.time'] || oldFacts.eventTime || '19:00')
          : fu.semanticRole === 'offer.price'
            ? String(oldFacts['offer.price'] || oldFacts.priceToman || '')
            : fu.semanticRole === 'event.date'
              ? String(oldFacts['event.date'] || oldFacts.eventDateFa || '')
              : String(oldFacts[fu.semanticRole] || '')

      nextFacts[fu.semanticRole] = fu.newValue
      if (fu.semanticRole === 'event.time') nextFacts.eventTime = fu.newValue
      if (fu.semanticRole === 'offer.price') nextFacts.priceToman = Number(fu.newValue)
      if (fu.semanticRole === 'event.date') nextFacts.eventDateFa = fu.newValue

      roleDiffs.push({
        semanticRole: fu.semanticRole,
        beforeValue: prevVal,
        afterValue: String(fu.newValue),
      })
    }

    // Strictly guarantee `publish.time` NEVER mutates when only `event.time` or `offer.price` changed (`A09`)!
    if (!changedRoles.has('publish.time')) {
      const preservedPubTime = oldFacts['publish.time'] || oldFacts.publishTime || '19:00'
      nextFacts['publish.time'] = preservedPubTime
      nextFacts.publishTime = preservedPubTime
    }

    // T035: If `event.time` changed and source media had a spoken segment stating the old hour (`spokenTimeSpan`),
    // mark `staleSpokenTimeSpan` so `produceCampaignOutputs` excises the stale spoken audio instead of hiding it under a falsified subtitle!
    if (changedRoles.has('event.time') && oldFacts.spokenEventTimeSpan) {
      nextFacts.staleSpokenTimeSpan = oldFacts.spokenEventTimeSpan
      nextFacts.staleSpokenAudioExcised = true
    }

    // 4. T034: Atomically bump revision & invalidate all dependent approvals + active guest share links BEFORE re-rendering!
    if (reviews?.invalidateApprovalsForCampaign) {
      reviews.invalidateApprovalsForCampaign(
        actorUid,
        campaign.id,
        `fact_changed:${[...changedRoles].join(',')}`,
      )
    }

    const fromRev = campaign.revision
    let bumped = brands.updateCampaignRevision(actorUid, campaign.id, {
      expectedRevision: fromRev,
      bumpRevision: true,
      nextStatus: 'rebuilding_dependents',
      prohibitions: mergedProhibitions,
      lockedRoles: mergedLocks,
      factsPatch: nextFacts,
      eventKind: 'campaign.scoped_propagation_started',
      eventPayload: {
        roleDiffs,
        affectedOutputKinds: [...affectedOutputKinds],
        preservedLockedRoles: mergedLocks,
      },
    })

    // 5. T036: Suspend internal queued placements & create manual reconciliation items for already-published/externally-scheduled items!
    const reconciliations = []
    const hasPlacementsTable = store.get(
      "SELECT name FROM sqlite_master WHERE type='table' AND name='creator_placements'",
    )
    if (hasPlacementsTable) {
      const placements = all(
        'SELECT * FROM creator_placements WHERE owner_uid = ? AND campaign_id = ?',
        actorUid,
        campaign.id,
      )
      for (const pl of placements) {
        // Leave placements for independent deliverables untouched!
        if (pl.logical_group === 'independent_educational') continue
        if (pl.state === 'queued_local' || pl.state === 'approved_pending_dispatch') {
          // Hold internal queue item & require fresh approval on new revision (`D18`)!
          run(
            "UPDATE creator_placements SET state = 'held_stale_revision', updated_at = ? WHERE id = ? AND owner_uid = ?",
            now(),
            pl.id,
            actorUid,
          )
        } else if (pl.state === 'published_live' || pl.state === 'scheduled_native') {
          for (const rd of roleDiffs) {
            run(
              `INSERT INTO creator_reconciliations(
                 owner_uid, campaign_id, from_revision, to_revision, semantic_role,
                 before_value, after_value, channel, external_ref, placement_state, action_required, created_at
               ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
              actorUid,
              campaign.id,
              fromRev,
              bumped.revision,
              rd.semanticRole,
              rd.beforeValue,
              rd.afterValue,
              pl.channel,
              pl.external_id || pl.public_url || null,
              pl.state,
              pl.state === 'scheduled_native'
                ? 'لغو یا بروزرسانی دستی زمان‌بندی بومی پلتفرم با نسخهٔ تازه'
                : 'بررسی دستی پست منتشرشده و درج اصلاحیه یا جایگزینی',
              now(),
            )
            reconciliations.push({
              placementId: pl.id,
              channel: pl.channel,
              placementState: pl.state,
              beforeValue: rd.beforeValue,
              afterValue: rd.afterValue,
            })
          }
        }
      }
    }

    // 6. T035: Selectively re-render ONLY the affected dependent output kinds (`onlyOutputKinds`)!
    //    Independent educational assets & unaffected sibling deliverables keep their exact existing `assetId` and SHA-256!
    const sourceAssets = (bumped.authorizedDataIds || [])
      .map(id => {
        try {
          return assets.getAsset(actorUid, id)
        } catch {
          return null
        }
      })
      .filter(Boolean)

    const targetOutputKinds =
      affectedOutputKinds.size > 0
        ? [...affectedOutputKinds]
        : ['video_clip', 'carousel_slides', 'email_newsletter'].filter(k =>
            (bumped.deliverablesSpec || []).some(d => d.kind === k),
          )

    const rebuilt = await production.produceCampaignOutputs({
      actorUid,
      brand,
      campaign: bumped,
      sourceAssets,
      intent: { deliverables: bumped.deliverablesSpec || [] },
      rawInput: '',
      overrideEventFacts: {
        eventTime: nextFacts.eventTime,
        eventDateFa: nextFacts.eventDateFa,
        priceToman: nextFacts.priceToman,
        publishTime: nextFacts.publishTime,
      },
      overrideCaptionLanguage: nextFacts['caption.language'] || undefined,
      onlyOutputKinds: targetOutputKinds,
    })

    // Record dependencies for ANY untouched output groups carried forward to `bumped.revision` so subsequent edits still track them:
    for (const dep of currentDeps) {
      if (!targetOutputKinds.includes(dep.outputKind)) {
        production.recordDependency(actorUid, {
          campaignId: bumped.id,
          revision: bumped.revision,
          outputKind: dep.outputKind,
          assetId: dep.assetId,
          semanticRole: dep.semanticRole,
          boundValue: dep.boundValue,
          targetLayer: dep.targetLayer,
          sourceSpan: dep.sourceSpan,
        })
      }
    }

    const diffSummaryFa = roleDiffs
      .map(d => `${d.semanticRole}: «${d.beforeValue}» ← «${d.afterValue}»`)
      .join('، ')
    const pubNoticeFa = mergedLocks.includes('publish.time')
      ? ` ساعت انتشار پست (${nextFacts.publishTime}) بدون تغییر حفظ شد.`
      : ''
    const reconNoticeFa =
      reconciliations.length > 0
        ? ` ${reconciliations.length.toLocaleString('fa-IR')} مورد منتشرشده/زمان‌بندی بیرونی برای بازبینی دستی علامت خورد.`
        : ''

    const finalCamp = brands.updateCampaignRevision(actorUid, rebuilt.campaign.id, {
      bumpRevision: false,
      latestCard: {
        ...rebuilt.campaign.latestCard,
        propagationDiff: {
          fromRevision: fromRev,
          toRevision: bumped.revision,
          roleDiffs,
          rebuiltOutputKinds: targetOutputKinds,
          preservedPublishTime: nextFacts.publishTime,
          reconciliations,
        },
      },
      eventKind: 'campaign.scoped_propagation_completed',
      eventPayload: {
        fromRevision: fromRev,
        toRevision: bumped.revision,
        rebuiltOutputKinds: targetOutputKinds,
        reconciliationsCount: reconciliations.length,
      },
    })

    return {
      campaign: finalCamp,
      rebuiltOutputKinds: targetOutputKinds,
      reconciliations,
      outputFa: `نسخهٔ ${finalCamp.revision.toLocaleString('fa-IR')} آماده شد (${diffSummaryFa})؛ فقط خروجی‌های وابسته (${targetOutputKinds.join('، ')}) بازسازی شدند و تأییدهای قبلی برای بازبینی مجدد باطل شدند.${pubNoticeFa}${reconNoticeFa}`,
    }
  }

  function listReconciliations(actorUid, campaignId) {
    brands.getCampaign(actorUid, campaignId)
    return all(
      'SELECT * FROM creator_reconciliations WHERE owner_uid = ? AND campaign_id = ? ORDER BY id ASC',
      actorUid,
      campaignId,
    ).map(r => ({
      id: r.id,
      fromRevision: r.from_revision,
      toRevision: r.to_revision,
      semanticRole: r.semantic_role,
      beforeValue: r.before_value,
      afterValue: r.after_value,
      channel: r.channel,
      externalRef: r.external_ref,
      placementState: r.placement_state,
      actionRequired: r.action_required,
    }))
  }

  return {
    applySemanticFactPropagation,
    submitWorkerRenderResult,
    attachIndependentDeliverable,
    listReconciliations,
  }
}
