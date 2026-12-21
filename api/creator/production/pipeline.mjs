// G1 End-to-End Multi-Format Production Coordinator (`api/creator/production/pipeline.mjs` · `T017–T032` · `A05–A08`).
//
// Transforms an authorized video/audio asset (or zero-state brief) from `POST /api/chat` into:
//   1. Playable `.mp4` video clip + synchronized `.vtt` subtitles + `.otio` timeline + `.png` poster
//   2. 4-slide `1080×1350` `.png` carousel + editable layered JSON source
//   3. Standalone dual-part Plain-Text + HTML Email
// With explicit semantic-role dependency tracking (`event.time` vs `publish.time`, `offer.price`, `audio.voice`) for G2!

import path from 'node:path'
import { createMultimodalIndexer } from './multimodal-indexer.mjs'
import { createIdeationAndBriefEngine } from './ideation-and-brief.mjs'
import { createVideoAndPodcastEngine } from './video-and-podcast.mjs'
import { createSlidesAndEmailEngine } from './slides-and-email.mjs'

export function createCreatorProductionPipeline(store, { brands, assets, dataDir = '.data', now = Date.now } = {}) {
  const outBaseDir = path.resolve(dataDir, 'creator-renders')
  const indexer = createMultimodalIndexer(store, { assets, now })
  const ideation = createIdeationAndBriefEngine({ brands })
  const videoPodcast = createVideoAndPodcastEngine(store, { brands, assets, outBaseDir, now })
  const slidesEmail = createSlidesAndEmailEngine(store, { assets, outBaseDir })

  store.db.exec(`
    CREATE TABLE IF NOT EXISTS creator_dependencies (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      owner_uid TEXT NOT NULL,
      campaign_id TEXT NOT NULL,
      campaign_revision INTEGER NOT NULL,
      output_kind TEXT NOT NULL,
      asset_id TEXT NOT NULL,
      semantic_role TEXT NOT NULL,
      bound_value TEXT NOT NULL,
      target_layer TEXT NOT NULL,
      source_span_json TEXT,
      created_at INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS cr_deps_camp ON creator_dependencies(owner_uid, campaign_id, campaign_revision, semantic_role);
  `)

  function recordDependency(actorUid, { campaignId, revision, outputKind, assetId, semanticRole, boundValue, targetLayer, sourceSpan = null }) {
    store.run(
      `INSERT INTO creator_dependencies(
         owner_uid, campaign_id, campaign_revision, output_kind, asset_id, semantic_role, bound_value, target_layer, source_span_json, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      actorUid,
      campaignId,
      revision,
      outputKind,
      assetId,
      semanticRole,
      String(boundValue ?? ''),
      targetLayer,
      sourceSpan ? JSON.stringify(sourceSpan) : null,
      now(),
    )
  }

  function listDependencies(actorUid, campaignId, revision) {
    return store
      .all(
        'SELECT * FROM creator_dependencies WHERE owner_uid = ? AND campaign_id = ? AND campaign_revision = ? ORDER BY id ASC',
        actorUid,
        campaignId,
        revision,
      )
      .map(r => ({
        outputKind: r.output_kind,
        assetId: r.asset_id,
        semanticRole: r.semantic_role,
        boundValue: r.bound_value,
        targetLayer: r.target_layer,
        sourceSpan: r.source_span_json ? JSON.parse(r.source_span_json) : null,
      }))
  }

  async function produceCampaignOutputs({
    actorUid,
    brand,
    campaign,
    sourceAssets = [],
    intent,
    rawInput,
    overrideEventFacts = null,
    overrideCaptionLanguage = null,
    onlyOutputKinds = null, // Used by G2 selective re-render so untouched assets are NOT re-rendered!
  }) {
    const rules = brands.resolveEffectiveBrandRules(actorUid, brand.id, { campaignId: campaign.id })
    const videoSource = sourceAssets.find(a => a.mimeType.startsWith('video/') || a.mimeType.startsWith('audio/')) || null

    // Resolve authoritative facts (`event.time` is distinct from `publish.time`!):
    const baseFacts = {
      eventTitle: campaign.facts?.eventTitle || rules.brandName || brand.name,
      eventDateFa: campaign.facts?.eventDateFa || 'پنجشنبه ۸ بهمن ۱۴۰۵',
      eventTime: campaign.facts?.['event.time'] || campaign.facts?.eventTime || '19:00',
      publishDateFa: campaign.facts?.publishDateFa || 'سه‌شنبه ۶ بهمن ۱۴۰۵',
      publishTime: campaign.facts?.['publish.time'] || campaign.facts?.publishTime || '19:00',
      priceToman:
        campaign.facts?.['offer.price'] !== undefined
          ? Number(campaign.facts['offer.price'])
          : rules.priceFacts?.workshopToman ?? 490_000,
      ctaFa: campaign.facts?.ctaFa || 'مشاهدهٔ سرفصل و ثبت‌نام',
      ctaUrl: campaign.facts?.ctaUrl || 'https://example.org/register',
      ...(overrideEventFacts || {}),
    }

    // Zero-state path when NO media was attached and user asked for a monthly content plan (`A06` / `T024`):
    if (!videoSource && intent.deliverables.some(d => d.kind === 'content_calendar')) {
      const starter = ideation.buildZeroStateMonthlyStarter({
        brand,
        productSubjectFa: brand.name,
        objective: campaign.objective,
      })
      const card = {
        kind: 'creator_zero_state_card',
        brandName: brand.name,
        status: 'ready_for_review',
        prohibitions: campaign.prohibitions,
        zeroStateStarter: starter,
        outputs: [],
        summaryFa: `برنامهٔ ۴ هفته‌ای محتوا، ۳ زاویهٔ متمایز، فهرست برداشت ساده با موبایل و ۲ پیش‌نویس ویرایش‌پذیر برای «${brand.name}» آماده شد (بدون ساخت تصویر یا نظر جعلی).`,
      }
      const updated = brands.updateCampaignRevision(actorUid, campaign.id, {
        bumpRevision: false,
        nextStatus: 'ready_for_review',
        factsPatch: baseFacts,
        briefPatch: { angles: starter.angles },
        latestCard: card,
        toolsInvokedAppend: ['creator.ideation_zero_state'],
        eventKind: 'campaign.zero_state_ready',
      })
      return { campaign: updated, outputFa: card.summaryFa }
    }

    const wantedKinds = onlyOutputKinds
      ? new Set(onlyOutputKinds)
      : new Set(
          (campaign.deliverablesSpec?.length ? campaign.deliverablesSpec : intent.deliverables).map(d => d.kind),
        )

    const toolsUsed = []
    const qaRejections = []
    const outputs = [
      ...(onlyOutputKinds && campaign.latestCard?.outputs
        ? campaign.latestCard.outputs.filter(o => !onlyOutputKinds.includes(o.logicalGroup))
        : []),
    ]
    const captionLang = overrideCaptionLanguage || campaign.facts?.['caption.language'] || 'fa'

    let probedSource = null
    if (videoSource && (wantedKinds.has('video_clip') || wantedKinds.has('podcast_audio'))) {
      toolsUsed.push('ffprobe.stream_inspect')
      try {
        probedSource = await indexer.probeMediaFile(videoSource.storagePath)
      } catch {
        probedSource = null
      }
    }

    const computeCleanSpans = desiredDur => {
      const confSpans = assets.getConfidentialSpans(actorUid, videoSource.id)
      const staleSpokenSpan = campaign.facts?.staleSpokenTimeSpan
      const blockedIntervals = [...confSpans, ...(staleSpokenSpan ? [staleSpokenSpan] : [])].sort(
        (a, b) => a.startSec - b.startSec,
      )

      const candidateFree = []
      let cur = 0
      for (const blk of blockedIntervals) {
        if (blk.startSec > cur) {
          candidateFree.push({ startSec: cur, endSec: Math.min(blk.startSec, probedSource.durationSec) })
        }
        cur = Math.max(cur, blk.endSec)
      }
      if (cur < probedSource.durationSec) {
        candidateFree.push({ startSec: cur, endSec: probedSource.durationSec })
      }

      const selectedSpans = []
      let accDur = 0
      for (const seg of candidateFree) {
        if (accDur >= desiredDur) break
        const take = Math.min(seg.endSec - seg.startSec, desiredDur - accDur)
        if (take >= 1) {
          selectedSpans.push({
            startSec: Number(seg.startSec.toFixed(2)),
            endSec: Number((seg.startSec + take).toFixed(2)),
            transcriptFa:
              selectedSpans.length === 0
                ? `نمایش عملی در «${baseFacts.eventTitle}» با صدای اصلی`
                : `جمع‌بندی نکتهٔ کلیدی پیش از جلسهٔ ساعت ${baseFacts.eventTime}`,
            transcriptEn:
              selectedSpans.length === 0
                ? `Practical demonstration in ${baseFacts.eventTitle}`
                : `Key takeaway before the ${baseFacts.eventTime} session`,
          })
          accDur += take
        }
      }
      return selectedSpans
    }

    // 1. Video Clip Production (`FR05` + `FR07`):
    if (videoSource && wantedKinds.has('video_clip')) {
      if (!probedSource || !probedSource.hasVideo || probedSource.durationSec <= 0) {
        qaRejections.push({
          outputKind: 'video_clip',
          sourceAssetId: videoSource.id,
          reason: 'source_media_no_decodable_video_stream',
          messageFa: 'فایل ویدئوی ورودی جریان تصویر قابل پخش معتبر ندارد؛ ساخت کلیپ متوقف شد اما سایر خروجی‌های سالم آماده شدند.',
        })
      } else {
        toolsUsed.push('ffmpeg.clip_render')
        const desiredDur =
          campaign.deliverablesSpec?.find(d => d.kind === 'video_clip')?.targetDurationSec ||
          Math.min(24, Math.max(4, Math.floor(probedSource.durationSec)))
        const selectedSpans = computeCleanSpans(desiredDur)

        const renderedClip = await videoPodcast.renderPlayableVideoClip(actorUid, {
          brand,
          campaign,
          sourceAsset: videoSource,
          selectedSpans,
          eventFacts: baseFacts,
          captionLanguage: captionLang,
          intendedUse: campaign.facts?.paidAdRequested ? 'paid_ad' : 'organic',
        })

        recordDependency(actorUid, {
          campaignId: campaign.id,
          revision: campaign.revision,
          outputKind: 'video_clip',
          assetId: renderedClip.clipAsset.id,
          semanticRole: 'event.time',
          boundValue: baseFacts.eventTime,
          targetLayer: 'overlay_outro_event_cta',
          sourceSpan: selectedSpans[0],
        })
        recordDependency(actorUid, {
          campaignId: campaign.id,
          revision: campaign.revision,
          outputKind: 'video_clip',
          assetId: renderedClip.clipAsset.id,
          semanticRole: 'offer.price',
          boundValue: String(baseFacts.priceToman),
          targetLayer: 'overlay_outro_event_cta',
        })
        recordDependency(actorUid, {
          campaignId: campaign.id,
          revision: campaign.revision,
          outputKind: 'video_clip',
          assetId: renderedClip.vttAsset.id,
          semanticRole: 'caption.language',
          boundValue: captionLang,
          targetLayer: 'webvtt_subtitles',
        })

        outputs.push({
          logicalGroup: 'video_clip',
          kind: 'video_clip',
          assetId: renderedClip.clipAsset.id,
          subtitleAssetId: renderedClip.vttAsset.id,
          timelineAssetId: renderedClip.otioAsset.id,
          posterAssetId: renderedClip.posterAsset.id,
          titleFa: `کلیپ آمادهٔ پخش (${renderedClip.clipAsset.durationSec} ثانیه)`,
          durationSec: renderedClip.clipAsset.durationSec,
          width: renderedClip.clipAsset.width,
          height: renderedClip.clipAsset.height,
          captionLanguage: captionLang,
          sourceRangeFa: selectedSpans.map(s => `${s.startSec}s–${s.endSec}s`).join(' + '),
          previewUrl: `/api/creator/assets/${renderedClip.clipAsset.id}/preview`,
          downloadUrl: `/api/creator/assets/${renderedClip.clipAsset.id}/download`,
          subtitlePreviewUrl: `/api/creator/assets/${renderedClip.vttAsset.id}/preview`,
          timelinePreviewUrl: `/api/creator/assets/${renderedClip.otioAsset.id}/preview`,
          posterPreviewUrl: `/api/creator/assets/${renderedClip.posterAsset.id}/preview`,
        })
      }
    }

    // 1b. Podcast Clean-Room Audio Cut (`FR07` · `T028` · `A07`):
    if (videoSource && wantedKinds.has('podcast_audio')) {
      if (!probedSource || !probedSource.hasAudio || probedSource.durationSec <= 0) {
        qaRejections.push({
          outputKind: 'podcast_audio',
          sourceAssetId: videoSource.id,
          reason: 'source_media_no_decodable_audio_stream',
          messageFa: 'فایل ورودی جریان صوتی معتبر برای استخراج پادکست ندارد.',
        })
      } else {
        toolsUsed.push('ffmpeg.podcast_cleanroom_render')
        const keepSpans = computeCleanSpans(Math.min(24, Math.max(4, Math.floor(probedSource.durationSec))))
        let chCursor = 0
        const chapters = keepSpans.map((sp, idx) => {
          const item = {
            startSec: Number(chCursor.toFixed(2)),
            titleFa: idx === 0 ? `مقدمه و مسئلهٔ اصلی در «${baseFacts.eventTitle}»` : 'جمع‌بندی نکات عملی و گام بعد',
          }
          chCursor += sp.endSec - sp.startSec
          return item
        })
        const pod = await videoPodcast.renderPodcastWithCleanRoomCheck(actorUid, {
          brand,
          campaign,
          sourceAsset: videoSource,
          keepSpans,
          chapters,
        })
        outputs.push({
          logicalGroup: 'podcast_audio',
          kind: 'podcast_audio',
          assetId: pod.audioAsset.id,
          titleFa: `نسخهٔ صوتی پادکست (${pod.durationSec} ثانیه)`,
          durationSec: pod.durationSec,
          chapters: pod.chapters,
          cleanRoomVerified: pod.cleanRoomVerified,
          sourceRangeFa: keepSpans.map(s => `${s.startSec}s–${s.endSec}s`).join(' + '),
          previewUrl: `/api/creator/assets/${pod.audioAsset.id}/preview`,
          downloadUrl: `/api/creator/assets/${pod.audioAsset.id}/download`,
        })
      }
    }

    // 2. 4-Slide Carousel Production (`FR08`):
    if (wantedKinds.has('carousel_slides')) {
      const slideSpec = (campaign.deliverablesSpec || []).find(d => d.kind === 'carousel_slides')
      const count = slideSpec?.slideCount || 4
      const carousel = await slidesEmail.renderCarouselSlides(actorUid, {
        brand: { ...brand, fontFamily: rules.fontFamily, palette: rules.palette },
        campaign,
        slideCount: count,
        topicTitleFa: baseFacts.eventTitle,
        eventFacts: baseFacts,
      })
      toolsUsed.push(carousel.rasterizedWithChromium ? 'chromium.slide_rasterizer' : 'png.deterministic_rasterizer')

      for (const sl of carousel.slideAssets) {
        const isClosingSlide = sl.slideNumber === carousel.slideAssets.length
        if (isClosingSlide) {
          recordDependency(actorUid, {
            campaignId: campaign.id,
            revision: campaign.revision,
            outputKind: 'carousel_slides',
            assetId: sl.asset.id,
            semanticRole: 'event.time',
            boundValue: baseFacts.eventTime,
            targetLayer: `s${sl.slideNumber}_headline`,
          })
          recordDependency(actorUid, {
            campaignId: campaign.id,
            revision: campaign.revision,
            outputKind: 'carousel_slides',
            assetId: sl.asset.id,
            semanticRole: 'offer.price',
            boundValue: String(baseFacts.priceToman),
            targetLayer: `s${sl.slideNumber}_body`,
          })
        }
        outputs.push({
          logicalGroup: 'carousel_slides',
          kind: 'carousel_slide',
          slideNumber: sl.slideNumber,
          assetId: sl.asset.id,
          sourceModelAssetId: carousel.sourceModelAsset.id,
          titleFa: `اسلاید ${sl.slideNumber.toLocaleString('fa-IR')}: ${sl.headlineFa}`,
          altFa: sl.altFa,
          width: 1080,
          height: 1350,
          previewUrl: `/api/creator/assets/${sl.asset.id}/preview`,
          downloadUrl: `/api/creator/assets/${sl.asset.id}/download`,
        })
      }
    }

    // 3. Standalone Dual-Part Email Production (`FR08`):
    if (wantedKinds.has('email_newsletter')) {
      const emailOut = await slidesEmail.composeCampaignEmail(actorUid, {
        brand,
        campaign,
        topicTitleFa: baseFacts.eventTitle,
        eventFacts: baseFacts,
      })
      toolsUsed.push('creator.email_composer')

      recordDependency(actorUid, {
        campaignId: campaign.id,
        revision: campaign.revision,
        outputKind: 'email_newsletter',
        assetId: emailOut.htmlAsset.id,
        semanticRole: 'event.time',
        boundValue: baseFacts.eventTime,
        targetLayer: 'email_schedule_block',
      })
      recordDependency(actorUid, {
        campaignId: campaign.id,
        revision: campaign.revision,
        outputKind: 'email_newsletter',
        assetId: emailOut.htmlAsset.id,
        semanticRole: 'offer.price',
        boundValue: String(baseFacts.priceToman),
        targetLayer: 'email_price_block',
      })

      outputs.push({
        logicalGroup: 'email_newsletter',
        kind: 'email_newsletter',
        assetId: emailOut.htmlAsset.id,
        plainTextAssetId: emailOut.txtAsset.id,
        subjectFa: emailOut.subjectFa,
        preheaderFa: emailOut.preheaderFa,
        plainTextPreview: emailOut.plainText.slice(0, 360),
        previewUrl: `/api/creator/assets/${emailOut.htmlAsset.id}/preview`,
        downloadUrl: `/api/creator/assets/${emailOut.htmlAsset.id}/download`,
        plainTextDownloadUrl: `/api/creator/assets/${emailOut.txtAsset.id}/download`,
      })
    }

    // Note: `publish.time` is recorded separately on schedule/placement metadata — NOT conflated with `event.time`!
    const scheduleInfoFa = `زمان رویداد: ${baseFacts.eventDateFa} ساعت ${baseFacts.eventTime} · زمان پیشنهادی انتشار پست: ${baseFacts.publishDateFa} ساعت ${baseFacts.publishTime} (فعال‌نشده)`

    const finalStatus = qaRejections.length > 0 && outputs.length === 0 ? 'blocked_by_qa' : 'ready_for_review'
    const card = {
      kind: 'creator_campaign_card',
      brandName: brand.name,
      revision: campaign.revision,
      status: finalStatus,
      prohibitions: campaign.prohibitions,
      scheduleInfoFa,
      outputs,
      qaRejections,
      externalPublishesCount: 0,
      summaryFa:
        qaRejections.length > 0
          ? `بستهٔ محتوای «${baseFacts.eventTitle}» با ${outputs.length.toLocaleString('fa-IR')} خروجی سالم آماده شد و ${qaRejections.length.toLocaleString('fa-IR')} خروجی به دلیل کنترل کیفیت فنی متوقف ماند. چیزی در بیرون منتشر نشده است.`
          : `بستهٔ محتوای «${baseFacts.eventTitle}» ساخته و بازبینی فنی شد (${outputs.length.toLocaleString('fa-IR')} خروجی آمادهٔ مشاهده و دانلود؛ ساعت رویداد ${baseFacts.eventTime}). هیچ موردی در بیرون منتشر یا ارسال نشده است.`,
    }

    const updated = brands.updateCampaignRevision(actorUid, campaign.id, {
      bumpRevision: false,
      nextStatus: finalStatus,
      factsPatch: baseFacts,
      latestCard: card,
      toolsInvokedAppend: toolsUsed,
      eventKind: 'campaign.outputs_verified',
      eventPayload: {
        outputsCount: outputs.length,
        qaRejectionsCount: qaRejections.length,
        eventTime: baseFacts.eventTime,
        publishTime: baseFacts.publishTime,
      },
    })

    return {
      campaign: updated,
      outputFa: card.summaryFa,
    }
  }

  return {
    indexer,
    ideation,
    videoPodcast,
    slidesEmail,
    produceCampaignOutputs,
    recordDependency,
    listDependencies,
  }
}
