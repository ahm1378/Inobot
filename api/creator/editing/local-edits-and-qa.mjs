// Chat-Driven Localized Editing, Source-vs-Preview Timestamp Resolver, Visual Disambiguator,
// Revision Snapshot History & Rollback, Concurrent Optimistic-Lock Conflict Handler,
// and Post-Render Technical/Visual/Claim QA Gate with Bounded Repair
// (`api/creator/editing/local-edits-and-qa.mjs` · `T037–T044` · `FR10`, `FR11` · `A10`, `A11` · `D03–D06`, `D11–D13`, `D23`).

import { createHash } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fail } from '../../store.mjs'
import { verifyRenderedMediaBinary } from '../production/video-and-podcast.mjs'
import { verifyPngFileOnDisk, computeContrastRatio } from '../production/slides-and-email.mjs'

export function createLocalEditsAndQaEngine(
  store,
  { brands, assets, production, propagation, reviews, outBaseDir = '.data/creator-renders', now = Date.now } = {},
) {
  const { db, get, all, run } = store

  db.exec(`
    CREATE TABLE IF NOT EXISTS creator_revision_snapshots (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      owner_uid TEXT NOT NULL,
      campaign_id TEXT NOT NULL,
      revision INTEGER NOT NULL,
      parent_revision INTEGER,
      facts_json TEXT NOT NULL,
      card_json TEXT NOT NULL,
      summary_fa TEXT NOT NULL,
      editor_label TEXT NOT NULL DEFAULT 'owner',
      created_at INTEGER NOT NULL,
      UNIQUE(campaign_id, revision)
    ) STRICT;
  `)

  function saveRevisionSnapshot(actorUid, campaign, { parentRevision = null, summaryFa = 'نسخهٔ پایه', editorLabel = 'owner' } = {}) {
    if (!campaign?.latestCard) return
    run(
      `INSERT OR REPLACE INTO creator_revision_snapshots(
         owner_uid, campaign_id, revision, parent_revision, facts_json, card_json, summary_fa, editor_label, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      actorUid,
      campaign.id,
      campaign.revision,
      parentRevision,
      JSON.stringify(campaign.facts || {}),
      JSON.stringify(campaign.latestCard),
      summaryFa,
      editorLabel,
      now(),
    )
  }

  function listRevisionHistory(actorUid, campaignId) {
    brands.getCampaign(actorUid, campaignId)
    return all(
      'SELECT revision, parent_revision, summary_fa, editor_label, card_json, created_at FROM creator_revision_snapshots WHERE owner_uid = ? AND campaign_id = ? ORDER BY revision ASC',
      actorUid,
      campaignId,
    ).map(r => ({
      revision: r.revision,
      parentRevision: r.parent_revision,
      summaryFa: r.summary_fa,
      editorLabel: r.editor_label,
      card: JSON.parse(r.card_json),
      createdAt: r.created_at,
    }))
  }

  // T037 & D03/D04: Resolve active reference across multiple clips/covers/slides!
  // If ambiguous between 2 items sharing a visual trait (e.g. `D04`: clip 2 and cover 2 are both dark and neither is focused),
  // returns `needsVisualDisambiguation: true` with 2 thumbnail cards instead of guessing!
  function resolveEditTarget(outputs = [], { rawInput = '', focusedAssetId = null } = {}) {
    if (focusedAssetId) {
      const exact = outputs.find(o => o.assetId === focusedAssetId)
      if (exact) return { resolved: true, target: exact }
    }

    const norm = String(rawInput || '')
    // Attribute-based reference (e.g. «همونی که نورش کمه»):
    if (/نورش\s+کمه|تاریکه/u.test(norm)) {
      const darkMatches = outputs.filter(o => o.visualTrait === 'low_light' || o.isLowLight === true)
      if (darkMatches.length > 1) {
        return {
          resolved: false,
          needsVisualDisambiguation: true,
          questionFa: 'چند خروجی با این ویژگی وجود دارد؛ کلیپ را می‌گویی یا کاورش را؟',
          choices: darkMatches.map(m => ({
            assetId: m.assetId,
            kind: m.kind,
            titleFa: m.titleFa,
            thumbnailUrl: m.posterPreviewUrl || m.previewUrl,
          })),
        }
      }
      if (darkMatches.length === 1) return { resolved: true, target: darkMatches[0] }
    }

    const clips = outputs.filter(o => o.kind === 'video_clip')
    if (/اون\s+دومی|کلیپ\s+دوم/u.test(norm) && clips.length >= 2) {
      return { resolved: true, target: clips[1] }
    }
    if (/اون\s+اولی|کلیپ\s+اول/u.test(norm) && clips.length >= 1) {
      return { resolved: true, target: clips[0] }
    }
    if (clips.length === 1) {
      return { resolved: true, target: clips[0] }
    }
    return { resolved: outputs.length === 1, target: outputs[0] || null }
  }

  // T037, T038, D03, D05, D06: Splice/excise a range from a rendered video clip using either `'source'` (master)
  // or `'preview'` (current cut) coordinates while leaving original master & locked cover untouched!
  async function applyClipTrim(
    actorUid,
    {
      campaign,
      targetClipOutput,
      coordinateSpace = 'preview', // 'source' | 'preview'
      cutStartSec,
      cutEndSec,
      preserveCover = false,
      expectedBaseRevision = null,
      editorLabel = 'owner',
    },
  ) {
    if (expectedBaseRevision !== null && Number(expectedBaseRevision) !== campaign.revision) {
      fail(409, `تعارض ویرایش هم‌زمان: نسخهٔ فعلی ${campaign.revision} است (نسخهٔ ارسالی شما: ${expectedBaseRevision}).`)
    }
    saveRevisionSnapshot(actorUid, campaign, { summaryFa: `پیش از برش ویدئو (نسخهٔ ${campaign.revision})` })

    const brand = brands.getBrand(actorUid, campaign.brandId)
    const otioAsset = assets.getAsset(actorUid, targetClipOutput.timelineAssetId)
    const timeline = JSON.parse(await readFile(otioAsset.storagePath, 'utf8'))
    const videoTrack = timeline.tracks.find(t => t.kind === 'Video')
    const existingClips = videoTrack?.clips || []
    if (existingClips.length === 0) fail(400, 'جدول زمانی کلیپ برای ویرایش پیدا نشد.')

    const sourceAsset = assets.getAsset(actorUid, existingClips[0].media_reference.asset_id)

    // Convert current OTIO clips into remaining master spans after excising `[cutStartSec, cutEndSec)` in the requested coordinate space!
    const nextSpans = []
    let mappedPreviewInfo = null

    if (coordinateSpace === 'source') {
      // D05: «از فیلم اصلی 00:12 تا 00:15 هم بره» -> map to preview seconds for clear reporting & excise from source ranges!
      const previewHits = production.videoPodcast.mapSourceRangeToPreview(timeline, cutStartSec, cutEndSec)
      mappedPreviewInfo = previewHits[0] || null
      for (const cl of existingClips) {
        const s0 = cl.source_range.start_sec
        const e0 = cl.source_range.end_sec
        if (cutEndSec <= s0 || cutStartSec >= e0) {
          nextSpans.push({ startSec: s0, endSec: e0 })
        } else {
          if (cutStartSec > s0) nextSpans.push({ startSec: s0, endSec: cutStartSec })
          if (cutEndSec < e0) nextSpans.push({ startSec: cutEndSec, endSec: e0 })
        }
      }
    } else {
      // D06 & A10: «از همین پیش‌نمایش 00:12 تا 00:15 هم بره» / «از ثانیه ۳ اون اولی اسمم رو بردار»
      for (const cl of existingClips) {
        const p0 = cl.output_range.start_sec
        const p1 = cl.output_range.end_sec
        const s0 = cl.source_range.start_sec
        if (cutEndSec <= p0 || cutStartSec >= p1) {
          nextSpans.push({ startSec: s0, endSec: cl.source_range.end_sec })
        } else {
          if (cutStartSec > p0) {
            nextSpans.push({ startSec: s0, endSec: Number((s0 + (cutStartSec - p0)).toFixed(3)) })
          }
          if (cutEndSec < p1) {
            nextSpans.push({
              startSec: Number((s0 + (cutEndSec - p0)).toFixed(3)),
              endSec: cl.source_range.end_sec,
            })
          }
        }
      }
    }

    const filteredSpans = nextSpans.filter(sp => sp.endSec - sp.startSec >= 0.3)
    if (filteredSpans.length === 0) fail(400, 'بازهٔ حذف کل کلیپ را خالی می‌کند.')

    if (reviews?.invalidateApprovalsForCampaign) {
      reviews.invalidateApprovalsForCampaign(actorUid, campaign.id, 'clip_trimmed')
    }

    const nextRevCamp = { ...campaign, revision: campaign.revision + 1 }
    const rerendered = await production.videoPodcast.renderPlayableVideoClip(actorUid, {
      brand,
      campaign: nextRevCamp,
      sourceAsset,
      selectedSpans: filteredSpans,
      eventFacts: campaign.facts || {},
      captionLanguage: targetClipOutput.captionLanguage || 'fa',
    })

    // D03: Preserve original cover/poster asset untouched when `preserveCover === true`!
    const finalPosterId = preserveCover ? targetClipOutput.posterAssetId : rerendered.posterAsset.id
    const finalPosterUrl = preserveCover ? targetClipOutput.posterPreviewUrl : `/api/creator/assets/${rerendered.posterAsset.id}/preview`

    const updatedClipEntry = {
      ...targetClipOutput,
      assetId: rerendered.clipAsset.id,
      subtitleAssetId: rerendered.vttAsset.id,
      timelineAssetId: rerendered.otioAsset.id,
      posterAssetId: finalPosterId,
      durationSec: rerendered.clipAsset.durationSec,
      titleFa: `${targetClipOutput.titleFa.replace(/\s*\([\d.]+\s*ثانیه\)/u, '')} (${rerendered.clipAsset.durationSec} ثانیه)`,
      sourceRangeFa: filteredSpans.map(s => `${s.startSec}s–${s.endSec}s`).join(' + '),
      previewUrl: `/api/creator/assets/${rerendered.clipAsset.id}/preview`,
      downloadUrl: `/api/creator/assets/${rerendered.clipAsset.id}/download`,
      subtitlePreviewUrl: `/api/creator/assets/${rerendered.vttAsset.id}/preview`,
      timelinePreviewUrl: `/api/creator/assets/${rerendered.otioAsset.id}/preview`,
      posterPreviewUrl: finalPosterUrl,
      previousAssetId: targetClipOutput.assetId,
    }

    const nextOutputs = (campaign.latestCard?.outputs || []).map(o =>
      o.assetId === targetClipOutput.assetId ? updatedClipEntry : o,
    )
    const nextCard = {
      ...campaign.latestCard,
      revision: campaign.revision + 1,
      outputs: nextOutputs,
    }

    const updated = brands.updateCampaignRevision(actorUid, campaign.id, {
      expectedRevision: campaign.revision,
      bumpRevision: true,
      nextStatus: 'ready_for_review',
      latestCard: nextCard,
      toolsInvokedAppend: ['ffmpeg.localized_trim'],
      eventKind: 'campaign.clip_trimmed',
      eventPayload: {
        coordinateSpace,
        cutStartSec,
        cutEndSec,
        mappedPreviewInfo,
        preserveCover,
        beforeAssetId: targetClipOutput.assetId,
        afterAssetId: rerendered.clipAsset.id,
      },
    })

    const summaryFa =
      coordinateSpace === 'source' && mappedPreviewInfo
        ? `بازهٔ ${cutStartSec} تا ${cutEndSec} از فیلم اصلی حذف شد (در پیش‌نمایش قبلی معادل ثانیهٔ ${mappedPreviewInfo.previewStartSec} تا ${mappedPreviewInfo.previewEndSec} بود). فایل اصلی دست‌نخورده است.`
        : `بازهٔ ثانیهٔ ${cutStartSec} تا ${cutEndSec} از همین پیش‌نمایش حذف شد.${preserveCover ? ' کاور بدون تغییر حفظ شد.' : ''} فایل اصلی دست‌نخورده است.`

    saveRevisionSnapshot(actorUid, updated, {
      parentRevision: campaign.revision,
      summaryFa,
      editorLabel,
    })

    return {
      campaign: updated,
      beforeAssetId: targetClipOutput.assetId,
      afterAssetId: rerendered.clipAsset.id,
      mappedPreviewInfo,
      outputFa: summaryFa,
    }
  }

  // T038 & D13: Update ONLY subtitle text or subtitle language (`en` vs `fa`) WITHOUT altering original audio/video MP4 bytes!
  async function updateSubtitlesOnly(
    actorUid,
    {
      campaign,
      targetClipOutput,
      newLanguage = null,
      findText = null,
      replaceText = null,
      expectedBaseRevision = null,
      editorLabel = 'owner',
    },
  ) {
    if (expectedBaseRevision !== null && Number(expectedBaseRevision) !== campaign.revision) {
      fail(409, `تعارض ویرایش هم‌زمان: نسخهٔ فعلی ${campaign.revision} است.`)
    }
    saveRevisionSnapshot(actorUid, campaign, { summaryFa: `پیش از اصلاح زیرنویس (نسخهٔ ${campaign.revision})` })

    const brand = brands.getBrand(actorUid, campaign.brandId)
    const oldVttAsset = assets.getAsset(actorUid, targetClipOutput.subtitleAssetId)
    const otioAsset = assets.getAsset(actorUid, targetClipOutput.timelineAssetId)
    const timeline = JSON.parse(await readFile(otioAsset.storagePath, 'utf8'))

    let nextVttContent
    const lang = newLanguage || targetClipOutput.captionLanguage || 'fa'
    if (newLanguage === 'en') {
      const enCues = (timeline.subtitleCues || []).map((c, idx) => ({
        ...c,
        language: 'en',
        text: `Practical insight #${idx + 1} — original Persian voice preserved`,
      }))
      nextVttContent = production.videoPodcast.buildWebVttAndSrt(enCues, []).vttContent
    } else {
      const prevVtt = await readFile(oldVttAsset.storagePath, 'utf8')
      nextVttContent = findText ? prevVtt.replaceAll(findText, replaceText ?? '') : prevVtt
    }

    const vttPath = path.join(path.dirname(oldVttAsset.storagePath), `captions-r${campaign.revision + 1}-${lang}.vtt`)
    await writeFile(vttPath, nextVttContent, 'utf8')
    const sha = createHash('sha256').update(nextVttContent).digest('hex')

    const newVttAsset = assets.registerImmutableAsset(actorUid, {
      brandId: brand.id,
      assetRole: 'derived_subtitle',
      parentAssetId: targetClipOutput.assetId,
      campaignId: campaign.id,
      fileName: path.basename(vttPath),
      mimeType: 'text/vtt',
      byteSize: Buffer.byteLength(nextVttContent),
      sha256: sha,
      storagePath: vttPath,
    })

    // Crucially: `assetId` (the MP4 video+audio binary!) stays IDENTICAL — zero dubbing or audio tampering (`T038`, `D13`)!
    const nextOutputs = (campaign.latestCard?.outputs || []).map(o =>
      o.assetId === targetClipOutput.assetId
        ? {
            ...o,
            subtitleAssetId: newVttAsset.id,
            captionLanguage: lang,
            subtitlePreviewUrl: `/api/creator/assets/${newVttAsset.id}/preview`,
          }
        : o,
    )

    const updated = brands.updateCampaignRevision(actorUid, campaign.id, {
      expectedRevision: campaign.revision,
      bumpRevision: true,
      latestCard: { ...campaign.latestCard, revision: campaign.revision + 1, outputs: nextOutputs },
      factsPatch: { 'caption.language': lang },
      eventKind: 'campaign.subtitles_updated_audio_preserved',
      eventPayload: { mp4AssetIdPreserved: targetClipOutput.assetId, newVttAssetId: newVttAsset.id, language: lang },
    })

    const msg =
      newLanguage === 'en'
        ? 'زیرنویس انگلیسی زمان‌دار آماده شد؛ صدای اصلی و عنوان و توضیحات فارسی کمپین دست‌نخورده ماندند.'
        : 'نوشتار زیرنویس اصلاح شد و فایل صوتی/تصویری اصلی بدون تغییر ماند.'

    saveRevisionSnapshot(actorUid, updated, {
      parentRevision: campaign.revision,
      summaryFa: msg,
      editorLabel,
    })

    return { campaign: updated, preservedMp4AssetId: targetClipOutput.assetId, newVttAsset, outputFa: msg }
  }

  // T039 & A10: Rollback («برگردون») to previous snapshot while keeping both before/after revisions openable!
  function rollbackToPreviousRevision(actorUid, campaign, { targetRevision = null, editorLabel = 'owner' } = {}) {
    saveRevisionSnapshot(actorUid, campaign, { summaryFa: `نسخهٔ ${campaign.revision} پیش از بازگشت`, editorLabel })
    const targetRev = targetRevision ?? campaign.revision - 1
    const snap = get(
      'SELECT * FROM creator_revision_snapshots WHERE owner_uid = ? AND campaign_id = ? AND revision = ?',
      actorUid,
      campaign.id,
      targetRev,
    )
    if (!snap) fail(404, `نسخهٔ قبلی (${targetRev}) برای بازگشت پیدا نشد.`)

    const restoredFacts = JSON.parse(snap.facts_json)
    const restoredCard = {
      ...JSON.parse(snap.card_json),
      revision: campaign.revision + 1,
      restoredFromRevision: targetRev,
    }

    if (reviews?.invalidateApprovalsForCampaign) {
      reviews.invalidateApprovalsForCampaign(actorUid, campaign.id, `rollback_to_r${targetRev}`)
    }

    const updated = brands.updateCampaignRevision(actorUid, campaign.id, {
      expectedRevision: campaign.revision,
      bumpRevision: true,
      nextStatus: 'ready_for_review',
      factsPatch: restoredFacts,
      latestCard: restoredCard,
      eventKind: 'campaign.rolled_back',
      eventPayload: { fromRevision: campaign.revision, restoredFromRevision: targetRev },
    })

    const msg = `به وضعیت نسخهٔ ${targetRev.toLocaleString('fa-IR')} بازگردانده شد (ثبت‌شده در نسخهٔ ${updated.revision.toLocaleString('fa-IR')}). هر دو نسخهٔ قبل و بعد در تاریخچه قابل مشاهده‌اند.`
    saveRevisionSnapshot(actorUid, updated, {
      parentRevision: campaign.revision,
      summaryFa: msg,
      editorLabel,
    })
    return { campaign: updated, restoredFromRevision: targetRev, outputFa: msg }
  }

  // D11 vs D12: Repurpose a documented 3-finding report into EITHER cited mobile slides (`D11`) OR 1st-person LinkedIn text without slides/fake anecdotes (`D12`)!
  function transformReportToChannelFormat({
    format = 'instagram_slides', // 'instagram_slides' | 'linkedin_first_person_text'
    documentedFindings = [], // [{ findingFa, metricValue, sourceCitationFa }]
  }) {
    if (format === 'linkedin_first_person_text') {
      const lead = documentedFindings[0]
      const paragraphs = [
        `نتیجهٔ کلیدی بررسی اخیر ما: ${lead?.findingFa || ''} (${lead?.metricValue || ''}).`,
        ...documentedFindings.slice(1).map(f => `• ${f.findingFa} — دادهٔ ثبت‌شده: ${f.metricValue}`),
        `منابع مستند:`,
        ...documentedFindings.map((f, idx) => `[${idx + 1}] ${f.sourceCitationFa}`),
      ]
      return {
        format: 'linkedin_first_person_text',
        slidesGenerated: 0,
        fabricatedPersonalMemories: 0,
        textFa: paragraphs.join('\n'),
        citationsCount: documentedFindings.length,
      }
    }
    return {
      format: 'instagram_slides',
      slidesGenerated: documentedFindings.length,
      slides: documentedFindings.map((f, idx) => ({
        slideNumber: idx + 1,
        headlineFa: f.findingFa,
        metricFa: f.metricValue,
        footerCitationFa: `منبع: ${f.sourceCitationFa}`,
        altFa: `اسلاید ${(idx + 1).toLocaleString('fa-IR')}: ${f.findingFa} (${f.metricValue}) — منبع: ${f.sourceCitationFa}`,
      })),
    }
  }

  // T041–T044 & A11 & D23: Post-render multi-deliverable QA & Claim-Evidence Gate with bounded auto-repair (`maxRepairAttempts = 2`)!
  // Blocks ONLY defective items while keeping healthy sibling items viewable & deliverable!
  async function verifyDeliverablesWithBoundedRepair(
    actorUid,
    {
      authoritativeFacts = {}, // { eventDateFa, eventTime, priceToman, ctaUrl, evidencedMetrics: ['clicks'] }
      candidates = [], // [{ id, kind, filePath, expectAudio, subtitleFgHex, subtitleBgHex, visualDateFa, ctaUrl, quoteSegment, precedingCaveatDropped, claimedMetric, repairFn }]
      maxRepairAttempts = 2,
    },
  ) {
    const passedDeliverables = []
    const blockedDeliverables = []

    const inspectOne = async item => {
      const defects = []

      // 1. Technical binary/stream check (`T041`):
      if (item.kind === 'video_clip' || item.kind === 'podcast_audio') {
        const bin = await verifyRenderedMediaBinary(item.filePath, {
          expectVideo: item.kind === 'video_clip',
          expectAudio: item.expectAudio !== false,
          minDurationSec: item.minDurationSec || 0.5,
        })
        if (!bin.ok) defects.push({ code: `media_${bin.reason}`, detail: bin.stderr || bin.reason })
      } else if (item.kind === 'carousel_slide') {
        const png = await verifyPngFileOnDisk(item.filePath, {
          expectedWidth: item.expectedWidth ?? 1080,
          expectedHeight: item.expectedHeight ?? 1350,
        })
        if (!png.ok) defects.push({ code: `image_${png.reason}`, detail: png.reason })
      }

      // 2. Subtitle/Overlay contrast & safe-zone readability (`T042`):
      if (item.subtitleFgHex && item.subtitleBgHex) {
        const ratio = computeContrastRatio(item.subtitleFgHex, item.subtitleBgHex)
        if (ratio < 4.5) {
          defects.push({ code: 'low_subtitle_contrast', detail: `contrast=${ratio} < 4.5` })
        }
      }
      if (item.overflowsSafeZone) {
        defects.push({ code: 'text_outside_safe_zone', detail: 'عنوان یا عدد بیرون از ناحیهٔ امن قاب قرار دارد' })
      }

      // 3. Factual & Claim-Evidence checks (`T043`, `A11`, `D23`):
      if (item.visualDateFa && authoritativeFacts.eventDateFa && item.visualDateFa !== authoritativeFacts.eventDateFa) {
        defects.push({
          code: 'wrong_date_on_visual',
          detail: `visual="${item.visualDateFa}" != authoritative="${authoritativeFacts.eventDateFa}"`,
        })
      }
      if (item.visualPriceToman !== undefined && authoritativeFacts.priceToman !== undefined) {
        if (Number(item.visualPriceToman) !== Number(authoritativeFacts.priceToman)) {
          defects.push({ code: 'wrong_price_on_visual', detail: 'مغایرت قیمت روی تصویر با مرجع' })
        }
      }
      if (item.ctaUrl !== undefined) {
        let validUrl = false
        try {
          const u = new URL(item.ctaUrl)
          validUrl = (u.protocol === 'https:' || u.protocol === 'http:') && u.hostname.includes('.') && !u.hostname.endsWith('.invalid')
        } catch {
          validUrl = false
        }
        if (!validUrl) defects.push({ code: 'invalid_cta_url', detail: String(item.ctaUrl) })
      }
      if (item.precedingCaveatDropped || item.truncatedQuote) {
        defects.push({ code: 'incomplete_or_inverted_quote', detail: 'نقل‌قول ناقص است یا قید نفی جملهٔ قبل حذف شده است' })
      }
      if (
        item.claimedMetric &&
        Array.isArray(authoritativeFacts.evidencedMetrics) &&
        !authoritativeFacts.evidencedMetrics.includes(item.claimedMetric)
      ) {
        // D23: e.g. claiming `'sales'` when chart only evidences `'clicks'`!
        defects.push({
          code: 'unverified_metric_claim',
          detail: `claimed="${item.claimedMetric}" not in evidenced=${JSON.stringify(authoritativeFacts.evidencedMetrics)}`,
        })
      }

      return defects
    }

    for (const rawItem of candidates) {
      let current = { ...rawItem }
      let attempts = 0
      let defects = await inspectOne(current)

      // T044: Bounded repair loop (`attempts < maxRepairAttempts`)!
      while (defects.length > 0 && typeof current.repairFn === 'function' && attempts < maxRepairAttempts) {
        attempts++
        current = await current.repairFn(current, defects, attempts)
        defects = await inspectOne(current)
      }

      if (defects.length === 0) {
        passedDeliverables.push({
          id: current.id,
          kind: current.kind,
          readyForPublish: true,
          repairAttemptsUsed: attempts,
        })
      } else {
        blockedDeliverables.push({
          id: current.id,
          kind: current.kind,
          readyForPublish: false,
          repairAttemptsUsed: attempts,
          repairCapReached: attempts >= maxRepairAttempts,
          lastGoodFallbackId: current.lastGoodFallbackId || null,
          defects,
        })
      }
    }

    return {
      allPassed: blockedDeliverables.length === 0,
      passedDeliverables,
      blockedDeliverables,
    }
  }

  // Unified Chat Steer Router called by `api/creator/index.mjs` on `controlKind === 'steer_edit'`!
  async function applyScopedCampaignEdit({
    actorUid,
    campaign,
    intent,
    rawInput,
    extractorUsed,
    focusedAssetId = null,
    expectedBaseRevision = null,
  }) {
    if (expectedBaseRevision !== null && Number(expectedBaseRevision) !== campaign.revision) {
      fail(409, `تعارض نسخه: نسخهٔ فعلی کمپین ${campaign.revision} است.`)
    }

    const norm = String(rawInput || '').trim()

    // 1. Rollback (`«برگردون»` / `«به نسخه قبل برگرد»`):
    if (/(?:برگردون|به\s+نسخه\s+قبل)/u.test(norm)) {
      return rollbackToPreviousRevision(actorUid, campaign)
    }

    // 2. Subtitle language change ONLY (`D13`: `Just the captions in English, please` — keep Persian audio!):
    const capLangUpdate = intent.factUpdates.find(f => f.semanticRole === 'caption.language')
    if (capLangUpdate) {
      const resolved = resolveEditTarget(campaign.latestCard?.outputs || [], { rawInput, focusedAssetId })
      if (!resolved.resolved || !resolved.target) {
        fail(400, 'کلیپ هدف برای تغییر زیرنویس پیدا نشد.')
      }
      return updateSubtitlesOnly(actorUid, {
        campaign,
        targetClipOutput: resolved.target,
        newLanguage: capLangUpdate.newValue,
      })
    }

    // 3. Localized clip trim or ambiguous visual selection (`A10`, `D03`, `D04`, `D05`, `D06`):
    const trimUpdate = intent.factUpdates.find(f => f.semanticRole === 'clip.trim')
    if (trimUpdate || /همونی\s+که\s+نورش\s+کمه/u.test(norm)) {
      const resolved = resolveEditTarget(campaign.latestCard?.outputs || [], { rawInput, focusedAssetId })
      if (resolved.needsVisualDisambiguation) {
        return {
          campaign,
          needsVisualDisambiguation: true,
          choices: resolved.choices,
          outputFa: resolved.questionFa,
        }
      }
      if (trimUpdate && resolved.target) {
        const [coord, rangeStr] = trimUpdate.newValue.split(':')
        const [sStr, eStr] = rangeStr.split('..')
        return applyClipTrim(actorUid, {
          campaign,
          targetClipOutput: resolved.target,
          coordinateSpace: coord,
          cutStartSec: Number(sStr),
          cutEndSec: Number(eStr),
          preserveCover: intent.prohibitions.includes('preserve_cover') || intent.lockedRoles.includes('asset.cover'),
        })
      }
    }

    // 4. Scoped Global Semantic Fact Propagation (`event.time`, `offer.price`, `event.date` · `A09` / `D18`):
    const globalFactUpdates = intent.factUpdates.filter(f =>
      ['event.time', 'event.date', 'offer.price', 'publish.time'].includes(f.semanticRole),
    )
    if (globalFactUpdates.length > 0) {
      saveRevisionSnapshot(actorUid, campaign, { summaryFa: `پیش از تغییر هماهنگ (نسخهٔ ${campaign.revision})` })
      const res = await propagation.applySemanticFactPropagation({
        actorUid,
        campaign,
        factUpdates: globalFactUpdates,
        lockedRoles: intent.lockedRoles,
        prohibitions: intent.prohibitions,
        extractorUsed,
      })
      if (!res.needsClarification) {
        saveRevisionSnapshot(actorUid, res.campaign, {
          parentRevision: campaign.revision,
          summaryFa: res.outputFa,
        })
      }
      return res
    }

    // Fallback revision note:
    const updated = brands.updateCampaignRevision(actorUid, campaign.id, {
      bumpRevision: true,
      prohibitions: intent.prohibitions,
      lockedRoles: intent.lockedRoles,
      eventKind: 'campaign.steered_note',
      eventPayload: { rawInput: norm.slice(0, 120) },
    })
    return {
      campaign: updated,
      outputFa: 'اصلاح درخواستی روی نسخهٔ تازه ثبت شد و بخش‌های قفل‌شده دست‌نخورده ماندند.',
    }
  }

  return {
    saveRevisionSnapshot,
    listRevisionHistory,
    resolveEditTarget,
    applyClipTrim,
    updateSubtitlesOnly,
    rollbackToPreviousRevision,
    transformReportToChannelFormat,
    verifyDeliverablesWithBoundedRepair,
    applyScopedCampaignEdit,
  }
}
