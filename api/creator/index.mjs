// Creator & Marketing Workspace Coordinator (`api/creator/index.mjs` · `003-creator-marketing` G0–G5).
//
// Preserves full isolation and compatibility with `001-developer-workspace` and `002-manager-workspace`.
// Records `extractorUsed`, `authorizedDataIds`, and `toolsInvoked` on every campaign turn (`HANDOFF` #19).

import { createCreatorSemanticExtractor, analyzeCreatorCompositionalIntent } from './intents/semantic.mjs'
import { createBrandAndCampaignStore } from './brands/profiles.mjs'
import { createAssetsAndRightsEngine } from './rights/assets-and-provenance.mjs'
import { createResumableUploadEngine } from './media/resumable-uploads.mjs'
import { createCreatorProductionPipeline } from './production/pipeline.mjs'
import { createReviewsAndAgencyEngine } from './editing/reviews-and-agency.mjs'
import { createScopedPropagationEngine } from './editing/scoped-propagation.mjs'
import { createLocalEditsAndQaEngine } from './editing/local-edits-and-qa.mjs'
import { createChannelsAndCalendarEngine } from './delivery/channels-and-calendar.mjs'
import { createPublishingAndCommunityEngine } from './delivery/publishing-and-community.mjs'
import { createSeoAndLifecycleEngine } from './growth/seo-and-lifecycle.mjs'
import { createAttributionAndExperimentsEngine } from './growth/attribution-and-experiments.mjs'
import { createCostAndEconomicsEngine } from './ops/cost-and-economics.mjs'
import { createReliabilityAndReleaseEngine } from './ops/reliability-and-release.mjs'
import { runUnseenCreatorHoldoutSuite } from './ops/holdout-benchmark.mjs'
import { createEffectsLedger } from '../effects.mjs'
import { fail } from '../store.mjs'

export function createCreatorWorkspace(ctx) {
  const { store, env = process.env } = ctx
  const now = ctx.creatorNow || ctx.managerNow || Date.now
  const dataDir = env.DATA_DIR || '.data'

  const semantic = createCreatorSemanticExtractor({ llmExtractor: ctx.creatorLlmExtractor || null })
  const brands = createBrandAndCampaignStore(store, { now })
  const assets = createAssetsAndRightsEngine(store, { brands, now })
  const uploads = createResumableUploadEngine(store, { brands, assets, dataDir, now })
  const effects = ctx.effects || createEffectsLedger(store, { now })
  const production = createCreatorProductionPipeline(store, { brands, assets, dataDir, now })
  const reviews = createReviewsAndAgencyEngine(store, { brands, assets, now })
  const propagation = createScopedPropagationEngine(store, { brands, assets, production, reviews, now })
  const editing = createLocalEditsAndQaEngine(store, {
    brands,
    assets,
    production,
    propagation,
    reviews,
    outBaseDir: `${dataDir}/creator-renders`,
    now,
  })
  const calendar = createChannelsAndCalendarEngine(store, { brands, assets, reviews, now })
  const publishing = createPublishingAndCommunityEngine(store, { brands, assets, effects, calendar, now })
  const delivery = {
    ...calendar,
    ...publishing,
    pauseCampaignPlacements: (actorUid, campId) => calendar.pausePlacements(actorUid, { campaignId: campId }),
  }
  const seoLifecycle = createSeoAndLifecycleEngine(store, {
    brands,
    assets,
    outBaseDir: `${dataDir}/creator-renders`,
    now,
  })
  const attribution = createAttributionAndExperimentsEngine(store, { brands, assets, reviews, now })
  const growth = {
    ...seoLifecycle,
    ...attribution,
  }
  const economics = createCostAndEconomicsEngine(store, { brands, now })
  const reliability = createReliabilityAndReleaseEngine(store, {
    brands,
    assets,
    effects,
    calendar,
    publishing,
    now,
  })
  const ops = {
    economics,
    reliability,
    runUnseenCreatorHoldoutSuite,
  }

  // Pluggable G1–G5 stage runners (populated as G1..G5 modules attach or initialized below):
  const pipelines = {
    production, // G1 (`T017–T032`)
    editing, // G2 (`T033–T048`)
    delivery, // G3 (`T049–T064`)
    growth, // G4 (`T065–T080`)
    ops, // G5 (`T081–T096`)
  }

  function registerPipelines(extra = {}) {
    Object.assign(pipelines, extra)
  }

  // Pure zero-write proposal generator (`T021` · `005-intelligence`)
  function proposeChatRoute(uid, rawInput, { assetIds = [], brandId = null } = {}) {
    const res = shouldHandleInChat(uid, rawInput, { assetIds, brandId })
    if (!res) return { match: false }
    return {
      ...res,
      hasMultiDeliverableAssetRequest:
        res.hasMediaAttachment ||
        res.intent.deliverables.some(d => d.kind !== 'email_newsletter') ||
        res.intent.deliverables.length >= 2,
    }
  }

  // Decide whether a `POST /api/chat` turn belongs to `003-creator-marketing` BEFORE `manager` or `coding`!
  function shouldHandleInChat(uid, rawInput, { assetIds = [], brandId = null } = {}) {
    if (typeof rawInput !== 'string' || !rawInput.trim() || rawInput.trimStart().startsWith('/')) return false
    const hasMediaAttachment = Array.isArray(assetIds) && assetIds.length > 0
    const knownBrands = brands.listBrands(uid)
    const activeCampaign = brands.getLatestActiveCampaign(uid, brandId)

    let hasCsvFixtureAttachment = false
    if (hasMediaAttachment) {
      for (const aid of assetIds) {
        try {
          const a = assets.getAsset(uid, aid)
          if (a.mimeType === 'text/csv' || /\.csv$/i.test(a.fileName)) hasCsvFixtureAttachment = true
        } catch {
          // Ownership verified strictly inside `handleChatTurn`
        }
      }
    }

    const intent = analyzeCreatorCompositionalIntent(rawInput, {
      hasMediaAttachment,
      hasCsvFixtureAttachment,
      activeCampaign,
      knownBrands,
    })

    if (intent.personaRoute !== 'creator') return false
    return {
      match: true,
      intent,
      knownBrands,
      activeCampaign,
      hasMediaAttachment,
      hasCsvFixtureAttachment,
    }
  }

  async function handleChatTurn({
    uid,
    turnId,
    input,
    assetIds = [],
    brandId = null,
    campaignId = null,
    clientRequestId = null,
    inputModality = 'text',
  }) {
    // T004: Idempotent duplicate request / reconnect protection (`contracts/control.md` line 7)!
    if (clientRequestId) {
      const prior = brands.findIdempotentTurn(uid, clientRequestId)
      if (prior) {
        return {
          replayed: true,
          turnId: prior.turnId,
          campaign: prior.campaign,
          outputFa: prior.campaign.latestCard?.summaryFa || 'درخواست قبلاً ثبت شده و وضعیت همان نوبت بازگردانده شد.',
        }
      }
    }

    // Verify ownership of every attached `assetId` up front (`404` opaque on non-owned, `403` on cross-brand!):
    const verifiedAssets = []
    for (const aid of assetIds || []) {
      const a = assets.getAsset(uid, aid, { expectedBrandId: brandId || null })
      verifiedAssets.push(a)
    }

    const knownBrands = brands.listBrands(uid)
    const targetCampaign = campaignId
      ? brands.getCampaign(uid, campaignId)
      : brands.getLatestActiveCampaign(uid, brandId)

    const hasCsvFixtureAttachment = verifiedAssets.some(
      a => a.mimeType === 'text/csv' || /\.csv$/i.test(a.fileName),
    )
    const extracted = await semantic.extract(input, {
      hasMediaAttachment: verifiedAssets.length > 0,
      hasCsvFixtureAttachment,
      activeCampaign: targetCampaign,
      knownBrands,
    })
    const { intent, extractorUsed } = extracted

    // Resolve active brand (`brandId` explicit > `verifiedAssets[0].brandId` > `brandHint` match > default brand):
    let activeBrand = null
    if (brandId) {
      activeBrand = brands.getBrand(uid, brandId)
    } else if (verifiedAssets.length > 0) {
      const distinctBrands = [...new Set(verifiedAssets.map(a => a.brandId))]
      if (distinctBrands.length > 1) {
        fail(403, 'ترکیب فایل‌های دو برند مجزا در یک درخواست مجاز نیست.')
      }
      activeBrand = brands.getBrand(uid, distinctBrands[0])
    } else if (intent.brandHint) {
      const matching = knownBrands.filter(b => b.name === intent.brandHint)
      if (matching.length > 1) {
        // Homonymous brands (`A02`): create no leak, ask 1 disambiguation question!
        return {
          needsBrandChoice: true,
          campaign: null,
          outputFa: `دو برند با نام «${intent.brandHint}» داری؛ کدام برند مدنظرته؟`,
          brandOptions: matching.map(b => ({ brandId: b.id, labelFa: `${b.name} (${b.workspaceSlug})` })),
        }
      }
      if (matching.length === 1) activeBrand = matching[0]
    }
    if (!activeBrand) {
      activeBrand = targetCampaign ? brands.getBrand(uid, targetCampaign.brandId) : brands.ensureDefaultBrand(uid)
    }

    // 1. Side Question (`T004`, `A01`, `D27`): NEVER restarts or mutates the active campaign!
    if (targetCampaign && intent.controlKind === 'side_question') {
      const readyOutputs = targetCampaign.latestCard?.outputs || []
      const summary = `کمپین «${targetCampaign.title}» (نسخهٔ ${targetCampaign.revision.toLocaleString('fa-IR')}) بدون وقفه برقراره؛ تا اینجا ${readyOutputs.length.toLocaleString('fa-IR')} خروجی آماده است و هیچ موردی منتشر یا ارسال نشده است.`
      return {
        isSideAnswer: true,
        campaign: targetCampaign,
        outputFa: summary,
      }
    }

    // 2. Stop or Pause (`D16`, `D17`, `D28`):
    if (targetCampaign && intent.controlKind === 'stop_or_pause') {
      const paused = brands.updateCampaignRevision(uid, targetCampaign.id, {
        nextStatus: 'paused_by_owner',
        prohibitions: ['no_publish'],
        eventKind: 'campaign.paused',
        eventPayload: { reason: 'chat_stop_command', inputModality },
      })
      if (pipelines.delivery?.pauseCampaignPlacements) {
        pipelines.delivery.pauseCampaignPlacements(uid, targetCampaign.id)
      }
      brands.linkTurnToCampaign(uid, turnId, paused.id, paused.revision, clientRequestId)
      return {
        campaign: paused,
        outputFa: 'اجرا و صف انتشار این کمپین متوقف شد. فایل‌های ساخته‌شدهٔ فعلی در محیط خصوصی محفوظ‌اند.',
      }
    }

    // 3. Cross-brand template structure clone (`A02`, `D10`):
    if (targetCampaign && intent.controlKind === 'clone_to_brand') {
      const cloneRes = brands.cloneCampaignStructureToBrand(uid, {
        sourceCampaignId: targetCampaign.id,
        targetBrandNameHint: intent.brandHint,
      })
      if (cloneRes.status === 'needs_brand_disambiguation') {
        return {
          needsBrandChoice: true,
          campaign: targetCampaign,
          brandOptions: cloneRes.options,
          outputFa: cloneRes.questionFa,
        }
      }
      brands.linkTurnToCampaign(uid, turnId, cloneRes.campaign.id, cloneRes.campaign.revision, clientRequestId)
      return {
        campaign: cloneRes.campaign,
        outputFa: `چیدمان عمومی بدون هیچ داده، متن، قیمت یا لوگوی برند قبلی برای «${cloneRes.targetBrand.name}» با لحن «${cloneRes.targetBrand.tone}» آماده شد. چیزی منتشر نشده است.`,
      }
    }

    // 4. Marketing Attribution & CSV Fixture Analysis (`G4` · `M01`, `M02`, `M05`, `M07`):
    if (intent.controlKind === 'analytics_query' && pipelines.growth?.runChatAttributionTurn) {
      const growthOut = await pipelines.growth.runChatAttributionTurn({
        actorUid: uid,
        brand: activeBrand,
        activeCampaign: targetCampaign,
        verifiedAssets,
        rawInput: input,
        intent,
        extractorUsed,
      })
      brands.linkTurnToCampaign(uid, turnId, growthOut.campaign.id, growthOut.campaign.revision, clientRequestId)
      return {
        campaign: growthOut.campaign,
        outputFa: growthOut.outputFa,
      }
    }

    // 5. Mid-campaign Steer / Scoped Global Edit (`G2` · `A09`, `A10`: e.g. «ساعت کلاس عوض شد ولی ساعت پست رو تغییر نده»):
    if (targetCampaign && intent.controlKind === 'steer_edit') {
      if (pipelines.editing?.applyScopedCampaignEdit) {
        const edited = await pipelines.editing.applyScopedCampaignEdit({
          actorUid: uid,
          campaign: targetCampaign,
          intent,
          rawInput: input,
          extractorUsed,
        })
        brands.linkTurnToCampaign(uid, turnId, edited.campaign.id, edited.campaign.revision, clientRequestId)
        return {
          campaign: edited.campaign,
          outputFa: edited.outputFa,
        }
      }
      const nextFacts = { ...targetCampaign.facts }
      for (const fu of intent.factUpdates) {
        nextFacts[fu.semanticRole] = fu.newValue
      }
      const updated = brands.updateCampaignRevision(uid, targetCampaign.id, {
        nextStatus: intent.ambiguities.length > 0 ? 'needs_clarification' : 'ready_for_review',
        prohibitions: intent.prohibitions,
        lockedRoles: intent.lockedRoles,
        factsPatch: nextFacts,
        eventKind: 'campaign.steered',
        eventPayload: { factUpdates: intent.factUpdates, lockedRoles: intent.lockedRoles, inputModality },
      })
      brands.linkTurnToCampaign(uid, turnId, updated.id, updated.revision, clientRequestId)
      return {
        campaign: updated,
        outputFa:
          intent.ambiguities[0]?.questionFa ||
          'اصلاح درخواستی روی نسخهٔ تازه اعمال شد و بخش‌های قفل‌شده دست‌نخورده ماندند.',
      }
    }

    // 6. Create New Durable Versioned Campaign (`G0` + automatic `G1` real multi-format production when pipeline attached!):
    const requestedDeliverables =
      intent.deliverables.length > 0
        ? intent.deliverables
        : [{ kind: 'video_clip', clipCount: 1 }]

    let campaign = brands.createCampaign(uid, {
      brandId: activeBrand.id,
      title: input.slice(0, 90),
      objective: /فروش|سفارش/u.test(input) ? 'sales_orders' : 'registrations',
      status: verifiedAssets.length > 0 || requestedDeliverables.some(d => d.kind === 'content_calendar') ? 'producing' : 'accepted_private',
      prohibitions: intent.prohibitions.length > 0 ? intent.prohibitions : ['no_publish'],
      lockedRoles: intent.lockedRoles,
      deliverablesSpec: requestedDeliverables,
      facts: {
        inputModality,
        paidAdRequested: intent.paidAdRequested,
        channelHints: intent.channelHints,
        externalEffectsExecuted: 0,
      },
      extractorUsed,
      authorizedDataIds: verifiedAssets.map(a => a.id),
      toolsInvoked: ['creator.intent_extractor', 'creator.campaign_store'],
    })

    // If G1 production pipeline is mounted, build real playable clip, 4-slide PNGs, and text+HTML email right now!
    if (pipelines.production?.produceCampaignOutputs) {
      const produced = await pipelines.production.produceCampaignOutputs({
        actorUid: uid,
        brand: activeBrand,
        campaign,
        sourceAssets: verifiedAssets,
        intent,
        rawInput: input,
      })
      campaign = produced.campaign
      brands.linkTurnToCampaign(uid, turnId, campaign.id, campaign.revision, clientRequestId)
      return {
        campaign,
        outputFa: produced.outputFa,
      }
    }

    const card = {
      kind: 'creator_campaign_card',
      brandName: activeBrand.name,
      status: campaign.status,
      prohibitions: campaign.prohibitions,
      extractorUsed,
      authorizedDataCount: verifiedAssets.length,
      outputs: [],
      summaryFa: `کمپین خصوصی برای برند «${activeBrand.name}» ثبت شد (${requestedDeliverables.map(d => d.kind).join('، ')}). هیچ محتوایی در بیرون منتشر نشده است.`,
    }
    campaign = brands.updateCampaignRevision(uid, campaign.id, {
      bumpRevision: false,
      latestCard: card,
      eventKind: 'campaign.card_ready',
      eventPayload: { outputsCount: 0 },
    })
    brands.linkTurnToCampaign(uid, turnId, campaign.id, campaign.revision, clientRequestId)

    return {
      campaign,
      outputFa: card.summaryFa,
    }
  }

  function attachTurnCard(uid, turnId) {
    const link = store.get(
      'SELECT campaign_id FROM creator_turn_links WHERE turn_id = ? AND owner_uid = ?',
      turnId,
      uid,
    )
    if (!link) return null
    try {
      const c = brands.getCampaign(uid, link.campaign_id)
      const b = brands.getBrand(uid, c.brandId)
      return {
        creatorCampaign: {
          id: c.id,
          brandId: c.brandId,
          brandName: b.name,
          revision: c.revision,
          status: c.status,
          prohibitions: c.prohibitions,
          lockedRoles: c.lockedRoles,
          extractorUsed: c.extractorUsed,
          authorizedDataIds: c.authorizedDataIds,
          toolsInvoked: c.toolsInvoked,
          card: c.latestCard,
        },
      }
    } catch {
      return null
    }
  }

  return {
    semantic,
    brands,
    assets,
    uploads,
    effects,
    production,
    reviews,
    propagation,
    editing,
    calendar,
    publishing,
    delivery,
    seoLifecycle,
    attribution,
    growth,
    economics,
    reliability,
    ops,
    pipelines,
    registerPipelines,
    proposeChatRoute,
    shouldHandleInChat,
    handleChatTurn,
    attachTurnCard,
  }
}
