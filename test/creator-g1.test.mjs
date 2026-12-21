// Gate G1 End-to-End Acceptance Suite (`A05`, `A06`, `A07`, `A08` · `T017–T032`).
//
// Synthesizes a fresh, authorized MP4 video+audio with `ffmpeg`, uploads via `/api/creator/uploads`,
// triggers real multi-format production through `POST /api/chat`, and opens & independently verifies
// every single generated output file on disk and via HTTP (`mp4`, `vtt`, `otio.json`, `png` poster,
// clean-room `m4a` podcast, `4 × 1080×1350 png` slides, layered JSON source, and plain-text + HTML email).

import test from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import { once } from 'node:events'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createHash, randomBytes } from 'node:crypto'
import { createApp } from '../api/server.mjs'
import {
  synthesizeAuthorizedTestVideo,
  probeMediaFile,
  buildProxyAndReferenceFrame,
} from '../api/creator/production/multimodal-indexer.mjs'
import { verifyRenderedMediaBinary } from '../api/creator/production/video-and-podcast.mjs'
import { verifyPngFileOnDisk } from '../api/creator/production/slides-and-email.mjs'

async function startTestServer(extraOpts = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'hamrah-cr-g1-'))
  const port = 20600 + Math.floor(Math.random() * 600)
  const baseUrl = `http://127.0.0.1:${port}`
  const app = createApp(
    { DATA_DIR: dir, BASE_URL: baseUrl },
    {
      complete: async () => ({ text: 'پاسخ عمومی چت', usage: {} }),
      ...extraOpts,
    },
  )
  app.server.listen(port, '127.0.0.1')
  await once(app.server, 'listening')

  async function registerUser(name) {
    const cleanName = String(name).replace(/\u200c/g, ' ')
    const code = app.store.first() ? undefined : app.store.invite()
    const res = await fetch(`${baseUrl}/api/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: baseUrl },
      body: JSON.stringify({ name: cleanName, password: randomBytes(16).toString('hex'), ...(code ? { code } : {}) }),
    })
    assert.equal(res.status, 200)
    const cookie = res.headers.get('set-cookie')?.split(';')[0]
    const me = await (await fetch(`${baseUrl}/api/me`, { headers: { Cookie: cookie } })).json()
    return { cookie, uid: me.user.id }
  }

  return {
    dir,
    baseUrl,
    app,
    registerUser,
    cleanup: async () => {
      app.server.close()
      try {
        app.store.db.close()
      } catch {}
      await rm(dir, { recursive: true, force: true })
    },
  }
}

async function uploadMediaViaHttp(srv, cookie, brandId, filePath, mimeType = 'video/mp4') {
  const bytes = await readFile(filePath)
  const sha = createHash('sha256').update(bytes).digest('hex')
  const startRes = await fetch(`${srv.baseUrl}/api/creator/uploads`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: srv.baseUrl, Cookie: cookie },
    body: JSON.stringify({
      brandId,
      fileName: path.basename(filePath),
      mimeType,
      totalBytes: bytes.length,
      sourceEnv: 'personal_mac',
    }),
  })
  assert.equal(startRes.status, 201)
  const { upload } = await startRes.json()

  const patchRes = await fetch(`${srv.baseUrl}/api/creator/uploads/${upload.uploadId}`, {
    method: 'PATCH',
    headers: {
      'Content-Type': 'application/octet-stream',
      Origin: srv.baseUrl,
      Cookie: cookie,
      'Upload-Offset': '0',
      'X-Chunk-Sha256': sha,
    },
    body: bytes,
  })
  assert.equal(patchRes.status, 200)

  const finRes = await fetch(`${srv.baseUrl}/api/creator/uploads/${upload.uploadId}/finish`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: srv.baseUrl, Cookie: cookie },
    body: JSON.stringify({ sha256: sha }),
  })
  assert.equal(finRes.status, 200)
  return (await finRes.json()).asset
}

test('A05 (T017–T020): Multimodal media probing, proxy PTS mapping, bilingual overlap merge, preceding negation-qualifier protection, spoken-vs-slide conflict detection, and confidential exclusion', async () => {
  const srv = await startTestServer()
  try {
    const u1 = await srv.registerUser('مدرس عکاسی')
    const { brands, assets, production } = srv.app.creator
    const brand = brands.createBrand(u1.uid, { name: 'استودیو یک قاب' })

    const rawVideoPath = path.join(srv.dir, 'bilingual-workshop-raw.mp4')
    await synthesizeAuthorizedTestVideo(rawVideoPath, { durationSec: 30, width: 720, height: 1280, fps: 24 })

    const meta = await probeMediaFile(rawVideoPath)
    assert.equal(meta.hasVideo, true)
    assert.equal(meta.hasAudio, true)
    assert.equal(meta.width, 720)
    assert.equal(meta.height, 1280)
    assert.equal(meta.orientation, 'vertical')
    assert.ok(meta.durationSec >= 29.5 && meta.durationSec <= 30.5)

    const proxyInfo = await buildProxyAndReferenceFrame(rawVideoPath, path.join(srv.dir, 'proxy-out'), { safeThumbSec: 4 })
    assert.ok(proxyInfo.referenceFramePath)
    const refPngCheck = await verifyPngFileOnDisk(proxyInfo.referenceFramePath, { expectedWidth: 480, expectedHeight: null })
    assert.equal(refPngCheck.ok, true)
    assert.equal(proxyInfo.mapProxySecToMasterSec(14.25), 14.25)

    const uploadedAsset = await uploadMediaViaHttp(srv, u1.cookie, brand.id, rawVideoPath)

    // Mark [12, 18) confidential («این بخش بین خودمون بمونه»):
    assets.markConfidentialSpan(u1.uid, {
      brandId: brand.id,
      assetId: uploadedAsset.id,
      startSec: 12,
      endSec: 18,
      speaker: 'host',
      reason: 'نکته محرمانه قرارداد',
    })

    // Index bilingual overlapping chunks with preceding negation caveat & spoken-vs-slide conflicts!
    const indexed = production.indexer.indexTranscriptAndVisuals(u1.uid, uploadedAsset.id, {
      overlappingChunks: [
        {
          startSec: 0,
          endSec: 6,
          text: 'سلام به کارگاه یک قاب خوش آمدید؛ تنظیم نور window light را می‌بینیم',
          verifiedSpeaker: 'مدرس',
        },
        {
          startSec: 4.5,
          endSec: 11.5,
          text: 'تنظیم نور window light را می‌بینیم و البته این عدد برای همه پیج‌ها قطعی نیست',
          verifiedSpeaker: 'مدرس',
        },
        {
          startSec: 12.5,
          endSec: 17.5,
          text: 'محرمانه: قرارداد اسپانسر SECRET_OFF_RECORD',
          verifiedSpeaker: null,
        },
        {
          startSec: 18.2,
          endSec: 23.5,
          text: 'بازدید استوری در سه روز دو برابر شد',
          verifiedSpeaker: null, // Unknown speaker must NOT be guessed!
        },
        {
          startSec: 24,
          endSec: 29,
          text: 'جلسه زنده پنجشنبه ساعت هفت برگزار می‌شود',
          verifiedSpeaker: 'مدرس',
        },
      ],
      onScreenSlides: [
        {
          atSec: 25,
          text: 'شهریه روی اسلاید قدیمی: ۳۹۰٬۰۰۰ تومان',
          detectedNumbers: [{ role: 'offer.price', value: '390000' }],
        },
      ],
      brandGlossary: { 'یک قاب': 'یک‌قاب' },
      authoritativeFacts: { 'event.time': '20:00', 'offer.price': '490000' },
    })

    // 1. Confidential chunk is 100% excluded:
    const combinedText = indexed.segments.map(s => s.text).join(' | ')
    assert.equal(combinedText.includes('SECRET_OFF_RECORD'), false)
    assert.equal(indexed.confidentialSpansExcluded, 1)

    // 2. Glossary applied & overlapping boundary words NOT repeated twice:
    assert.equal(combinedText.includes('یک‌قاب'), true)
    const windowLightOccurrences = combinedText.match(/window light/g) || []
    assert.equal(windowLightOccurrences.length, 1, 'Overlapping boundary clause must be deduplicated cleanly!')

    // 3. Unknown speaker stays `speaker_unverified` (`speakerVerified: false`):
    const claimSeg = indexed.segments.find(s => s.text.includes('دو برابر شد'))
    assert.ok(claimSeg)
    assert.equal(claimSeg.speaker, 'speaker_unverified')
    assert.equal(claimSeg.speakerVerified, false)

    // 4. Negation-qualifier protection (`A05`: برش انتخابی معنای عکس نمی‌دهد):
    // Cutting ONLY `[18.2, 23.5)` ("بازدید استوری در سه روز دو برابر شد") would drop the preceding caveat ("قطعی نیست")!
    assert.ok(claimSeg.requiresPrecedingSegmentId, 'Claim following a negation caveat must link to preceding caveat segment!')
    const inspectedCut = production.indexer.inspectCutWithContext(u1.uid, uploadedAsset.id, indexed.segments, {
      startSec: 18.2,
      endSec: 23.5,
    })
    assert.equal(inspectedCut.negationGuardApplied, true)
    assert.ok(inspectedCut.effectiveStartSec < 18.2, 'Cut automatically expands to preserve preceding negation caveat!')
    assert.equal(inspectedCut.selectedSegments[0].text.includes('قطعی نیست'), true)

    // 5. Cut overlapping confidential `[12, 18)` is strictly rejected with 403:
    assert.throws(
      () =>
        production.indexer.inspectCutWithContext(u1.uid, uploadedAsset.id, indexed.segments, {
          startSec: 10,
          endSec: 16,
        }),
      err => err.status === 403,
    )

    // 6. Spoken hour (19:00) vs authoritative registration hour (20:00) AND slide price (390000) vs authoritative (490000) flagged:
    assert.equal(indexed.discrepancies.length, 2)
    assert.ok(indexed.discrepancies.some(d => d.semanticRole === 'event.time' && d.spokenValue === '19:00' && d.authoritativeValue === '20:00'))
    assert.ok(indexed.discrepancies.some(d => d.semanticRole === 'offer.price' && d.slideValue === '390000' && d.authoritativeValue === '490000'))
  } finally {
    await srv.cleanup()
  }
})

test('A06 (T021–T024): 3 genuinely distinct angles, sanitized competitor research blocking private tokens & stale reposts, and zero-state pottery monthly starter via POST /api/chat with 0 fake testimonials or photos', async () => {
  const srv = await startTestServer()
  try {
    const u1 = await srv.registerUser('هنرمند سفال')
    const { brands, production } = srv.app.creator
    const potteryBrand = brands.createBrand(u1.uid, {
      name: 'سفال گندم',
      tone: 'warm_artisan',
    })

    // 1. Sanitized public competitor evidence (`T022` & `D21`):
    assert.throws(
      () =>
        production.ideation.collectPublicCompetitorEvidence({
          publicTopicQuery: 'آموزش لعاب سفال PRIVATE_CUSTOMER_PHONE_0912',
          privateTokensToGuard: ['PRIVATE_CUSTOMER_PHONE_0912'],
        }),
      err => err.status === 403,
    )

    const compRes = production.ideation.collectPublicCompetitorEvidence({
      publicTopicQuery: 'کارگاه سفال دست ساز',
      privateTokensToGuard: ['SECRET_CLIENT_LIST'],
      referenceYear: 2026,
      requireCurrentYearPrimary: true,
      candidateHits: [
        {
          url: 'https://repost-aggregator.example/old-pottery',
          publisherDomain: 'repost-aggregator.example',
          officialBrandDomain: 'studio-alef.example',
          originalPublishedIso: '2026-03-10',
          title: 'بازنشر دست‌دوم',
          promise: 'ارسال فوری',
        },
        {
          url: 'https://studio-alef.example/2024-post',
          publisherDomain: 'studio-alef.example',
          officialBrandDomain: 'studio-alef.example',
          originalPublishedIso: '2024-11-02',
          title: 'پست قدیمی دو سال پیش',
          promise: 'تخفیف پاییزه',
        },
        {
          url: 'https://studio-alef.example/2026-glaze-guide',
          publisherDomain: 'studio-alef.example',
          officialBrandDomain: 'studio-alef.example',
          originalPublishedIso: '2026-05-14',
          title: 'راهنمای لعاب بدون ترک',
          promise: 'نمایش مرحله‌به‌مرحله پخت کوره',
        },
      ],
    })
    assert.equal(compRes.acceptedEvidence.length, 1)
    assert.equal(compRes.rejectedEvidence.length, 2)
    assert.equal(compRes.acceptedEvidence[0].reusableAsOwnAsset, false)
    assert.equal(compRes.canClaimMarketTrend, false, '1 observed example must NEVER be reported as a market trend!')

    // 2. With-video 3 distinct angles + rejected-mechanism exclusion (`T023`):
    const brief = production.ideation.buildMinimalBrief({
      brand: potteryBrand,
      rawInput: 'معرفی کارگاه لعاب سفال برای ثبت‌نام',
      intent: { channelHints: ['instagram'] },
      hasSourceMedia: true,
    })
    const angles1 = production.ideation.generateThreeDistinctAngles({
      brief,
      topicLabel: 'کارگاه لعاب سفال',
      rejectedAngleMechanisms: ['before_after_visual_proof'],
    })
    assert.equal(angles1.angles.length, 3)
    assert.equal(angles1.diversityVerified, true)
    assert.equal(angles1.angles.some(a => a.mechanism === 'before_after_visual_proof'), false)
    assert.equal(angles1.fabricatedTestimonialsCount, 0)

    // 3. Zero-state monthly plan via real `POST /api/chat` with NO media attached (`A06` / `T024`):
    const chatZero = await fetch(`${srv.baseUrl}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: srv.baseUrl, Cookie: u1.cookie },
      body: JSON.stringify({
        bot: 'assistant',
        brandId: potteryBrand.id,
        input: 'برای پیج سفالم یه ماه محتوا بچین تا سفارش بگیرم، هیچ عکسی و فیلمی ندارم',
      }),
    })
    assert.equal(chatZero.status, 200)
    const zeroTurn = await chatZero.json()
    assert.ok(zeroTurn.campaignId)

    const campRes = await (
      await fetch(`${srv.baseUrl}/api/creator/campaigns/${zeroTurn.campaignId}`, {
        headers: { Cookie: u1.cookie },
      })
    ).json()
    const starter = campRes.campaign.latestCard.zeroStateStarter
    assert.equal(starter.mode, 'zero_state_starter')
    assert.equal(starter.angles.length, 3)
    assert.equal(starter.fourWeekPlan.length, 4)
    assert.equal(starter.mobileShotList.length, 3)
    assert.equal(starter.twoEditableDrafts.length, 2)
    assert.equal(starter.fabricatedTestimonialsCount, 0)
    assert.equal(starter.syntheticProductPhotosAttributedAsReal, 0)
    assert.ok(starter.twoEditableDrafts[0].bodyFa.includes('[پیشنهاد فرضی'))
  } finally {
    await srv.cleanup()
  }
})

test('A07 & A08 (T025–T032): Full POST /api/chat turns fresh video into playable 24s MP4 clip + VTT + OTIO + poster + clean-room M4A podcast + 4×1080×1350 PNG slides + layered source + standalone plain-text & HTML email', async () => {
  const srv = await startTestServer()
  try {
    const u1 = await srv.registerUser('سازنده دوره عکاسی')
    const { brands, assets, production } = srv.app.creator
    const brand = brands.createBrand(u1.uid, {
      name: 'آکادمی نور و قاب',
      palette: { primary: '#1E3A8A', accent: '#D97706', bg: '#FFFBEB', fg: '#111827' },
      priceBounds: { workshopToman: 490_000 },
    })

    // Synthesize a fresh, real 32-second vertical MP4 video + AAC audio (`720×1280`):
    const masterPath = path.join(srv.dir, 'workshop-lighting-master.mp4')
    await synthesizeAuthorizedTestVideo(masterPath, {
      durationSec: 32,
      width: 720,
      height: 1280,
      fps: 24,
      sineFreqHz: 523,
    })

    const uploadedVideo = await uploadMediaViaHttp(srv, u1.cookie, brand.id, masterPath)

    // Mark [12, 18) confidential so neither the 24s clip, nor the poster, nor the podcast may touch [12, 18)!
    assets.markConfidentialSpan(u1.uid, {
      brandId: brand.id,
      assetId: uploadedVideo.id,
      startSec: 12,
      endSec: 18,
      speaker: 'guest',
      reason: 'بخش خصوصی مصاحبه بین خودمون بمونه',
    })

    // Send natural multi-deliverable creation prompt through REAL `POST /api/chat`!
    const chatRes = await fetch(`${srv.baseUrl}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: srv.baseUrl, Cookie: u1.cookie },
      body: JSON.stringify({
        bot: 'assistant',
        brandId: brand.id,
        assetIds: [uploadedVideo.id],
        input:
          'از این فیلم یه کلیپ ۲۴ ثانیه‌ای، نسخه صوتی پادکست، پست چهاراسلایدی و ایمیل برای ثبت‌نام کارگاه نورپردازی با Lightroom بساز، هیچ جا منتشر نکن',
      }),
    })
    assert.equal(chatRes.status, 200)
    const chatBody = await chatRes.json()
    assert.ok(chatBody.campaignId)
    assert.equal(chatBody.extractorUsed, 'compositional_local_v1')

    const campData = (
      await (
        await fetch(`${srv.baseUrl}/api/creator/campaigns/${chatBody.campaignId}`, {
          headers: { Cookie: u1.cookie },
        })
      ).json()
    ).campaign

    assert.equal(campData.status, 'ready_for_review')
    assert.equal(campData.prohibitions.includes('no_publish'), true)
    assert.equal(campData.latestCard.externalPublishesCount, 0)
    assert.equal(campData.latestCard.qaRejections.length, 0)
    assert.deepEqual(campData.authorizedDataIds, [uploadedVideo.id])
    assert.ok(campData.toolsInvoked.includes('ffprobe.stream_inspect'))
    assert.ok(campData.toolsInvoked.includes('ffmpeg.clip_render'))
    assert.ok(campData.toolsInvoked.includes('ffmpeg.podcast_cleanroom_render'))
    assert.ok(campData.toolsInvoked.includes('creator.email_composer'))

    const outputs = campData.latestCard.outputs
    const clipOut = outputs.find(o => o.kind === 'video_clip')
    const podOut = outputs.find(o => o.kind === 'podcast_audio')
    const slideOuts = outputs.filter(o => o.kind === 'carousel_slide')
    const emailOut = outputs.find(o => o.kind === 'email_newsletter')

    assert.ok(clipOut, 'Playable video clip output must exist')
    assert.ok(podOut, 'Clean-room podcast audio output must exist')
    assert.equal(slideOuts.length, 4, '4 ordered carousel slides must exist')
    assert.ok(emailOut, 'Editable email output must exist')

    // === 1. OPEN & VERIFY PLAYABLE 24s MP4 CLIP + VTT + OTIO + POSTER ===
    const clipHttpRes = await fetch(`${srv.baseUrl}${clipOut.previewUrl}`, {
      headers: { Cookie: u1.cookie },
    })
    assert.equal(clipHttpRes.status, 200)
    assert.equal(clipHttpRes.headers.get('content-type'), 'video/mp4')
    const downloadedClipPath = path.join(srv.dir, 'opened-from-http-clip.mp4')
    await writeFile(downloadedClipPath, Buffer.from(await clipHttpRes.arrayBuffer()))

    const clipDecodeCheck = await verifyRenderedMediaBinary(downloadedClipPath, {
      expectVideo: true,
      expectAudio: true,
      minDurationSec: 23.5,
    })
    assert.equal(clipDecodeCheck.ok, true, `Clip must decode cleanly end-to-end: ${JSON.stringify(clipDecodeCheck)}`)
    assert.equal(clipDecodeCheck.meta.width, 720)
    assert.equal(clipDecodeCheck.meta.height, 1280)
    assert.ok(clipDecodeCheck.meta.durationSec >= 23.5 && clipDecodeCheck.meta.durationSec <= 24.5)

    // Byte-range seeking on rendered MP4 (`206 Partial Content`):
    const seekRes = await fetch(`${srv.baseUrl}${clipOut.previewUrl}`, {
      headers: { Cookie: u1.cookie, Range: 'bytes=0-31' },
    })
    assert.equal(seekRes.status, 206)

    // Open & verify OTIO timeline: ZERO overlap with confidential `[12, 18)` + bidirectional second mapping!
    const otioJson = await (
      await fetch(`${srv.baseUrl}${clipOut.timelinePreviewUrl}`, { headers: { Cookie: u1.cookie } })
    ).json()
    assert.equal(otioJson.OTIO_SCHEMA, 'Timeline.1')
    assert.equal(otioJson.totalDurationSec, 24)
    const videoTrackClips = otioJson.tracks.find(t => t.kind === 'Video').clips
    assert.equal(videoTrackClips.length, 2, 'Must splice [0,12) and [18,30) cleanly around confidential [12,18)!')
    for (const c of videoTrackClips) {
      const overlapsForbidden = Math.max(12, c.source_range.start_sec) < Math.min(18, c.source_range.end_sec)
      assert.equal(overlapsForbidden, false, 'Rendered timeline must NEVER touch confidential [12, 18)!')
    }
    // Preview second 15s -> maps to master second 21s (because 6s confidential span [12,18) was excised!):
    const mappedAt15 = production.videoPodcast.mapPreviewSecondToSource(otioJson, 15)
    assert.equal(mappedAt15.found, true)
    assert.equal(mappedAt15.sourceSec, 21)
    assert.deepEqual(production.videoPodcast.mapSourceRangeToPreview(otioJson, 12, 18), [])

    // Open & verify WebVTT subtitles:
    const vttText = await (
      await fetch(`${srv.baseUrl}${clipOut.subtitlePreviewUrl}`, { headers: { Cookie: u1.cookie } })
    ).text()
    assert.ok(vttText.startsWith('WEBVTT'))
    assert.ok(vttText.includes('00:00:00.000 --> 00:00:12.000'))
    assert.ok(vttText.includes('00:00:12.000 --> 00:00:24.000'))
    assert.ok(vttText.includes('19:00'))

    // Open & verify PNG poster:
    const posterBytes = Buffer.from(
      await (await fetch(`${srv.baseUrl}${clipOut.posterPreviewUrl}`, { headers: { Cookie: u1.cookie } })).arrayBuffer(),
    )
    const posterTempPath = path.join(srv.dir, 'opened-poster.png')
    await writeFile(posterTempPath, posterBytes)
    const posterCheck = await verifyPngFileOnDisk(posterTempPath, { expectedWidth: 720, expectedHeight: 1280 })
    assert.equal(posterCheck.ok, true)

    // === 2. OPEN & VERIFY CLEAN-ROOM PODCAST AUDIO (`.m4a`) ===
    assert.equal(podOut.cleanRoomVerified, true)
    assert.equal(podOut.chapters.length, 2)
    const podBytes = Buffer.from(
      await (await fetch(`${srv.baseUrl}${podOut.previewUrl}`, { headers: { Cookie: u1.cookie } })).arrayBuffer(),
    )
    const isolatedPodPath = path.join(srv.dir, 'opened-podcast.m4a')
    await writeFile(isolatedPodPath, podBytes)
    const podDecode = await verifyRenderedMediaBinary(isolatedPodPath, {
      expectVideo: false,
      expectAudio: true,
      minDurationSec: 23.5,
    })
    assert.equal(podDecode.ok, true)

    // === 3. OPEN & VERIFY ALL 4 × 1080×1350 PNG SLIDES + LAYERED SOURCE JSON ===
    const slideHashes = new Set()
    for (let i = 0; i < 4; i++) {
      assert.equal(slideOuts[i].slideNumber, i + 1)
      const slRes = await fetch(`${srv.baseUrl}${slideOuts[i].previewUrl}`, { headers: { Cookie: u1.cookie } })
      assert.equal(slRes.status, 200)
      assert.equal(slRes.headers.get('content-type'), 'image/png')
      const slPath = path.join(srv.dir, `opened-slide-${i + 1}.png`)
      await writeFile(slPath, Buffer.from(await slRes.arrayBuffer()))
      const pngInfo = await verifyPngFileOnDisk(slPath, { expectedWidth: 1080, expectedHeight: 1350 })
      assert.equal(pngInfo.ok, true, `Slide ${i + 1} must be a valid 1080×1350 PNG`)
      slideHashes.add(pngInfo.sha256)
    }
    assert.equal(slideHashes.size, 4, 'Each of the 4 carousel slides must render distinct visual content!')

    const sourceModelAssetId = slideOuts[0].sourceModelAssetId
    const carouselSource = await (
      await fetch(`${srv.baseUrl}/api/creator/assets/${sourceModelAssetId}/preview`, {
        headers: { Cookie: u1.cookie },
      })
    ).json()
    assert.equal(carouselSource.schema, 'hamrah.layered_carousel.v1')
    assert.ok(carouselSource.contrastRatio >= 4.5)
    assert.ok(carouselSource.rendererDisclosureFa.includes('Vazirmatn'))
    assert.equal(carouselSource.slides.length, 4)
    assert.ok(carouselSource.slides[3].layers[0].text.includes('19:00'))
    assert.ok(carouselSource.slides[3].layers[1].text.includes('۴۹۰٬۰۰۰'))

    // === 4. OPEN & VERIFY STANDALONE PLAIN-TEXT (IMAGE-OFF) + RTL HTML EMAIL ===
    const emailHtml = await (
      await fetch(`${srv.baseUrl}${emailOut.previewUrl}`, { headers: { Cookie: u1.cookie } })
    ).text()
    const emailTxt = await (
      await fetch(`${srv.baseUrl}${emailOut.plainTextDownloadUrl}`, { headers: { Cookie: u1.cookie } })
    ).text()

    // Plain-text email MUST be 100% meaningful without images/HTML:
    assert.ok(emailTxt.includes('ساعت 19:00'))
    assert.ok(emailTxt.includes('۴۹۰٬۰۰۰ تومان'))
    assert.ok(emailTxt.includes('https://example.org/register'))
    assert.ok(emailTxt.includes('لغو دریافت خبرنامه:'))

    // HTML email MUST have RTL direction, `<bdi dir="ltr">` mixed EN/FA isolation, CTA, and unsubscribe:
    assert.ok(emailHtml.includes('dir="rtl"'))
    assert.ok(emailHtml.includes('<bdi dir="ltr">19:00</bdi>'))
    assert.ok(emailHtml.includes('لغو عضویت'))
    assert.ok(emailHtml.includes('https://example.org/register'))

    // === 5. VERIFY SEMANTIC DEPENDENCY GRAPH RECORDED FOR G2 (`event.time` vs `publish.time`, `offer.price`) ===
    const deps = production.listDependencies(u1.uid, campData.id, campData.revision)
    const eventTimeDeps = deps.filter(d => d.semanticRole === 'event.time')
    assert.equal(eventTimeDeps.length, 3, 'Clip, Closing Slide, and Email must all bind semantic role event.time!')
    assert.equal(deps.some(d => d.semanticRole === 'publish.time'), false, 'Creative assets bind event.time, NOT publish.time!')
  } finally {
    await srv.cleanup()
  }
})
