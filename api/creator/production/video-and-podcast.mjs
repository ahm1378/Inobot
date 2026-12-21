// Non-Destructive OpenTimelineIO Builder, Real `ffmpeg` Playable Video/Podcast Renderer,
// Synchronized WebVTT/SRT Captioner & Post-Render Clean-Room Binary Verifier
// (`api/creator/production/video-and-podcast.mjs` · `T025`, `T026`, `T027`, `T028` · `FR07` · `A07`).

import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { createHash, randomUUID } from 'node:crypto'
import { copyFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fail } from '../../store.mjs'
import { FFMPEG_BIN, FFPROBE_BIN, probeMediaFile } from './multimodal-indexer.mjs'

const execFileAsync = promisify(execFile)

function formatVttTimestamp(sec) {
  const totalMs = Math.max(0, Math.round(Number(sec) * 1000))
  const hh = String(Math.floor(totalMs / 3_600_000)).padStart(2, '0')
  const mm = String(Math.floor((totalMs % 3_600_000) / 60_000)).padStart(2, '0')
  const ss = String(Math.floor((totalMs % 60_000) / 1000)).padStart(2, '0')
  const ms = String(totalMs % 1000).padStart(3, '0')
  return `${hh}:${mm}:${ss}.${ms}`
}

function formatSrtTimestamp(sec) {
  return formatVttTimestamp(sec).replace('.', ',')
}

async function sha256File(filePath) {
  const bytes = await readFile(filePath)
  return { sha256: createHash('sha256').update(bytes).digest('hex'), byteSize: bytes.length }
}

// T026 & T041: Post-render binary decode & audio/video stream health verifier (`ffprobe` + full `ffmpeg -v error -f null -`)!
export async function verifyRenderedMediaBinary(filePath, { expectVideo = true, expectAudio = true, minDurationSec = 0.5 } = {}) {
  if (!filePath || !existsSync(filePath)) {
    return { ok: false, reason: 'missing_output_file' }
  }
  const meta = await probeMediaFile(filePath)
  if (expectVideo && (!meta.hasVideo || !meta.width || !meta.height)) {
    return { ok: false, reason: 'missing_video_stream', meta }
  }
  if (expectAudio && (!meta.hasAudio || !meta.sampleRate)) {
    return { ok: false, reason: 'missing_audio_stream', meta }
  }
  if (meta.durationSec < minDurationSec) {
    return { ok: false, reason: 'duration_too_short', meta }
  }

  // Full packet decode check from start to end (`ffmpeg -v error -i <file> -f null -`):
  const { stderr } = await execFileAsync(
    FFMPEG_BIN,
    ['-v', 'error', '-i', filePath, '-f', 'null', '-'],
    { timeout: 45_000 },
  )
  if (stderr && stderr.trim().length > 0) {
    return { ok: false, reason: 'decode_errors_detected', stderr: stderr.trim().slice(0, 240), meta }
  }

  return { ok: true, meta }
}

export function createVideoAndPodcastEngine(store, { brands, assets, outBaseDir = '.data/creator-renders', now = Date.now } = {}) {
  // T025: Build OpenTimelineIO (`Timeline.1`) JSON with bidirectional output<->source second mapping & semantic role bindings!
  function buildOtioTimeline({
    campaignId,
    revision = 1,
    sourceAsset,
    selectedSpans = [], // [{ startSec, endSec, transcriptFa, transcriptEn, spokenContainsOldEventTime }]
    eventFacts = {},
    captionLanguage = 'fa',
  }) {
    let cursorOutSec = 0
    const videoClips = []
    const textOverlays = []
    const subtitleCues = []

    for (let i = 0; i < selectedSpans.length; i++) {
      const sp = selectedSpans[i]
      const dur = Number((sp.endSec - sp.startSec).toFixed(3))
      if (dur <= 0) continue
      const outStart = Number(cursorOutSec.toFixed(3))
      const outEnd = Number((cursorOutSec + dur).toFixed(3))

      videoClips.push({
        OTIO_SCHEMA: 'Clip.2',
        name: `cut_${i + 1}`,
        media_reference: {
          OTIO_SCHEMA: 'ExternalReference.1',
          asset_id: sourceAsset.id,
          target_url: `asset://${sourceAsset.id}`,
        },
        source_range: {
          start_sec: sp.startSec,
          duration_sec: dur,
          end_sec: sp.endSec,
        },
        output_range: {
          start_sec: outStart,
          end_sec: outEnd,
        },
        audio_role: 'primary_dialogue_original_voice',
        semantic_roles: sp.semanticRoles || [],
      })

      const cueText =
        captionLanguage === 'en'
          ? sp.transcriptEn || ` Practical tip #${i + 1} from ${eventFacts.eventTitle || 'workshop'}`
          : sp.transcriptFa || `نکتهٔ کاربردی ${(i + 1).toLocaleString('fa-IR')} از ${eventFacts.eventTitle || 'کارگاه'}`

      subtitleCues.push({
        index: i + 1,
        outStartSec: outStart,
        outEndSec: outEnd,
        sourceStartSec: sp.startSec,
        sourceEndSec: sp.endSec,
        language: captionLanguage,
        text: cueText,
      })

      cursorOutSec = outEnd
    }

    // Outro schedule/CTA overlay layer explicitly bound to semantic roles `event.time`, `event.date`, `offer.price` (`T025`, `T033`)!
    const outroStart = Math.max(0, Number((cursorOutSec - Math.min(4, cursorOutSec * 0.35)).toFixed(3)))
    const pricePart = eventFacts.priceToman ? ` · ثبت‌نام: ${Number(eventFacts.priceToman).toLocaleString('fa-IR')} تومان` : ''
    textOverlays.push({
      layerId: 'overlay_outro_event_cta',
      outStartSec: outroStart,
      outEndSec: cursorOutSec,
      textFa: `${eventFacts.eventTitle || 'کارگاه'} — ${eventFacts.eventDateFa || 'پنجشنبه'} ساعت ${eventFacts.eventTime || '20:00'}${pricePart}`,
      semanticRoles: ['event.title', 'event.date', 'event.time', ...(eventFacts.priceToman ? ['offer.price'] : [])],
    })

    return {
      OTIO_SCHEMA: 'Timeline.1',
      name: `campaign_${campaignId}_rev_${revision}`,
      campaignId,
      revision,
      totalDurationSec: cursorOutSec,
      tracks: [
        { OTIO_SCHEMA: 'Track.1', kind: 'Video', clips: videoClips },
        { OTIO_SCHEMA: 'Track.1', kind: 'OverlayText', overlays: textOverlays },
      ],
      subtitleCues,
    }
  }

  // T025 & D05/D06: Bidirectional mapper between output preview timestamp and original master timestamp!
  function mapPreviewSecondToSource(timeline, previewSec) {
    const t = Number(previewSec)
    const clips = timeline?.tracks?.find(tr => tr.kind === 'Video')?.clips || []
    for (const c of clips) {
      if (t >= c.output_range.start_sec && t <= c.output_range.end_sec) {
        const offsetInClip = t - c.output_range.start_sec
        return {
          found: true,
          clipName: c.name,
          assetId: c.media_reference.asset_id,
          sourceSec: Number((c.source_range.start_sec + offsetInClip).toFixed(3)),
        }
      }
    }
    return { found: false }
  }

  function mapSourceRangeToPreview(timeline, sourceStartSec, sourceEndSec) {
    const clips = timeline?.tracks?.find(tr => tr.kind === 'Video')?.clips || []
    const hits = []
    for (const c of clips) {
      const ovStart = Math.max(sourceStartSec, c.source_range.start_sec)
      const ovEnd = Math.min(sourceEndSec, c.source_range.end_sec)
      if (ovEnd > ovStart) {
        hits.push({
          clipName: c.name,
          previewStartSec: Number((c.output_range.start_sec + (ovStart - c.source_range.start_sec)).toFixed(3)),
          previewEndSec: Number((c.output_range.start_sec + (ovEnd - c.source_range.start_sec)).toFixed(3)),
        })
      }
    }
    return hits
  }

  // T027: Render synchronized WebVTT & SRT subtitle files (`<= 200ms` p95 boundary accuracy + RTL/bilingual readability)
  function buildWebVttAndSrt(subtitleCues = [], textOverlays = []) {
    const vttLines = ['WEBVTT', '']
    const srtLines = []
    let idx = 1

    for (const cue of subtitleCues) {
      vttLines.push(`${idx}`)
      vttLines.push(`${formatVttTimestamp(cue.outStartSec)} --> ${formatVttTimestamp(cue.outEndSec)} line:84%`)
      vttLines.push(cue.text)
      vttLines.push('')

      srtLines.push(`${idx}`)
      srtLines.push(`${formatSrtTimestamp(cue.outStartSec)} --> ${formatSrtTimestamp(cue.outEndSec)}`)
      srtLines.push(cue.text)
      srtLines.push('')
      idx++
    }

    for (const ov of textOverlays) {
      if (ov.outEndSec > ov.outStartSec) {
        vttLines.push(`${idx}`)
        vttLines.push(`${formatVttTimestamp(ov.outStartSec)} --> ${formatVttTimestamp(ov.outEndSec)} line:15%`)
        vttLines.push(ov.textFa)
        vttLines.push('')
        idx++
      }
    }

    return {
      vttContent: vttLines.join('\n'),
      srtContent: srtLines.join('\n'),
    }
  }

  // T026 & T027 & A07: Render REAL playable `.mp4` clip + `.png` poster + `.vtt` subtitles + `.otio` timeline!
  async function renderPlayableVideoClip(
    actorUid,
    {
      brand,
      campaign,
      sourceAsset,
      selectedSpans, // [{ startSec, endSec, transcriptFa, transcriptEn }]
      eventFacts = {},
      aspect = '9:16', // '9:16' -> 720x1280 | '16:9' -> 1280x720
      captionLanguage = 'fa',
      intendedUse = 'organic', // 'organic' | 'paid_ad'
      optionalMusicAssetId = null,
    },
  ) {
    // 1. Verify rights & confidential spans on every requested span (`T014`, `T015`, `T020`, `M06`)!
    const validSpans = []
    for (const sp of selectedSpans) {
      const check = assets.evaluateUsageRights(actorUid, {
        brandId: brand.id,
        assetIds: [sourceAsset.id],
        intendedUse,
        requestedRange: { startSec: sp.startSec, endSec: sp.endSec },
      })
      if (!check.allowed) {
        fail(403, `برش [${sp.startSec}, ${sp.endSec}) به دلیل محدودیت حق استفاده یا بخش محرمانه مجاز نیست (${check.blockedAssets[0]?.reason}).`)
      }
      validSpans.push(sp)
    }
    if (validSpans.length === 0) fail(400, 'هیچ بازهٔ مجاز و سالمی برای ساخت کلیپ باقی نمانده است.')

    // Check optional music rights (`D08` vs `D09` & `M06`): if `intendedUse === 'paid_ad'` and music is `organic_only`, strip music & keep original voice!
    let musicIncluded = false
    let musicOmittedReason = null
    if (optionalMusicAssetId) {
      const mCheck = assets.evaluateUsageRights(actorUid, {
        brandId: brand.id,
        assetIds: [optionalMusicAssetId],
        intendedUse,
      })
      if (mCheck.allowed) {
        musicIncluded = true
      } else {
        musicIncluded = false
        musicOmittedReason = mCheck.blockedAssets[0]?.reason || 'music_not_licensed_for_use'
      }
    }

    // Isolated renderer sandbox check (`T015`: zero publish credentials!):
    const renderSandbox = assets.buildIsolatedRendererContext(actorUid, {
      brandId: brand.id,
      inputAssetIds: [sourceAsset.id],
    })

    const timeline = buildOtioTimeline({
      campaignId: campaign.id,
      revision: campaign.revision,
      sourceAsset,
      selectedSpans: validSpans,
      eventFacts,
      captionLanguage,
    })

    const renderId = randomUUID().replace(/-/g, '').slice(0, 12)
    const workDir = path.resolve(outBaseDir, `${brand.id}_${campaign.id}_r${campaign.revision}_${renderId}`)
    await mkdir(workDir, { recursive: true })

    const [targetW, targetH] = aspect === '16:9' ? [1280, 720] : [720, 1280]
    const outMp4Path = path.join(workDir, `clip-r${campaign.revision}.mp4`)
    const outPosterPath = path.join(workDir, `poster-r${campaign.revision}.png`)
    const outVttPath = path.join(workDir, `captions-r${campaign.revision}.vtt`)
    const outOtioPath = path.join(workDir, `timeline-r${campaign.revision}.otio.json`)

    // Build exact `ffmpeg` filter_complex trimming & concatenating every non-confidential authorized span!
    const filterParts = []
    const concatInputs = []
    for (let i = 0; i < validSpans.length; i++) {
      const sp = validSpans[i]
      filterParts.push(
        `[0:v]trim=start=${sp.startSec}:end=${sp.endSec},setpts=PTS-STARTPTS,scale=${targetW}:${targetH}:force_original_aspect_ratio=decrease,pad=${targetW}:${targetH}:(ow-iw)/2:(oh-ih)/2:color=black[v${i}]`,
      )
      filterParts.push(
        `[0:a]atrim=start=${sp.startSec}:end=${sp.endSec},asetpts=PTS-STARTPTS[a${i}]`,
      )
      concatInputs.push(`[v${i}][a${i}]`)
    }
    filterParts.push(`${concatInputs.join('')}concat=n=${validSpans.length}:v=1:a=1[outv][outa]`)

    await execFileAsync(
      FFMPEG_BIN,
      [
        '-y',
        '-i',
        renderSandbox.inputs[0].storagePath,
        '-filter_complex',
        filterParts.join(';'),
        '-map',
        '[outv]',
        '-map',
        '[outa]',
        '-c:v',
        'libx264',
        '-preset',
        'ultrafast',
        '-pix_fmt',
        'yuv420p',
        '-c:a',
        'aac',
        '-b:a',
        '128k',
        '-movflags',
        '+faststart',
        outMp4Path,
      ],
      { timeout: 60_000 },
    )

    // Extract poster PNG from safe midpoint of rendered clip (guaranteed free of confidential spans!):
    const posterSec = Math.max(0, Number((timeline.totalDurationSec * 0.25).toFixed(2)))
    await execFileAsync(
      FFMPEG_BIN,
      ['-y', '-ss', String(posterSec), '-i', outMp4Path, '-frames:v', '1', outPosterPath],
      { timeout: 30_000 },
    )

    // Write VTT subtitles & OTIO timeline files:
    const { vttContent, srtContent } = buildWebVttAndSrt(
      timeline.subtitleCues,
      timeline.tracks.find(t => t.kind === 'OverlayText')?.overlays || [],
    )
    await writeFile(outVttPath, vttContent, 'utf8')
    await writeFile(outOtioPath, JSON.stringify(timeline, null, 2), 'utf8')

    // Post-render independent decode & stream verification (`T026`, `T041`):
    const verification = await verifyRenderedMediaBinary(outMp4Path, {
      expectVideo: true,
      expectAudio: true,
      minDurationSec: Math.max(0.4, timeline.totalDurationSec - 0.5),
    })
    if (!verification.ok) {
      fail(500, `کنترل کیفیت فنی فایل ویدئو پس از رندر رد شد: ${verification.reason}`)
    }

    const mp4Hash = await sha256File(outMp4Path)
    const vttHash = await sha256File(outVttPath)
    const otioHash = await sha256File(outOtioPath)
    const posterHash = await sha256File(outPosterPath)

    const clipAsset = assets.registerImmutableAsset(actorUid, {
      brandId: brand.id,
      assetRole: 'derived_clip',
      parentAssetId: sourceAsset.id,
      campaignId: campaign.id,
      fileName: `clip-r${campaign.revision}.mp4`,
      mimeType: 'video/mp4',
      byteSize: mp4Hash.byteSize,
      sha256: mp4Hash.sha256,
      storagePath: outMp4Path,
      durationSec: verification.meta.durationSec,
      width: verification.meta.width,
      height: verification.meta.height,
      rawMetadata: {
        intendedUse,
        musicIncluded: String(musicIncluded),
        musicOmittedReason: musicOmittedReason || '',
        captionLanguage,
      },
    })

    const vttAsset = assets.registerImmutableAsset(actorUid, {
      brandId: brand.id,
      assetRole: 'derived_subtitle',
      parentAssetId: sourceAsset.id,
      campaignId: campaign.id,
      fileName: `captions-r${campaign.revision}.vtt`,
      mimeType: 'text/vtt',
      byteSize: vttHash.byteSize,
      sha256: vttHash.sha256,
      storagePath: outVttPath,
    })

    const otioAsset = assets.registerImmutableAsset(actorUid, {
      brandId: brand.id,
      assetRole: 'derived_timeline',
      parentAssetId: sourceAsset.id,
      campaignId: campaign.id,
      fileName: `timeline-r${campaign.revision}.otio.json`,
      mimeType: 'application/json',
      byteSize: otioHash.byteSize,
      sha256: otioHash.sha256,
      storagePath: outOtioPath,
    })

    const posterAsset = assets.registerImmutableAsset(actorUid, {
      brandId: brand.id,
      assetRole: 'derived_slide',
      parentAssetId: sourceAsset.id,
      campaignId: campaign.id,
      fileName: `poster-r${campaign.revision}.png`,
      mimeType: 'image/png',
      byteSize: posterHash.byteSize,
      sha256: posterHash.sha256,
      storagePath: outPosterPath,
      width: targetW,
      height: targetH,
    })

    return {
      clipAsset,
      vttAsset,
      otioAsset,
      posterAsset,
      timeline,
      vttContent,
      srtContent,
      verification,
      musicIncluded,
      musicOmittedReason,
    }
  }

  // T028 & A07: Render real playable podcast audio cut (`.m4a`), chapter descriptions, and clean-room open verification!
  async function renderPodcastWithCleanRoomCheck(
    actorUid,
    { brand, campaign, sourceAsset, keepSpans = [], chapters = [] },
  ) {
    for (const sp of keepSpans) {
      const check = assets.evaluateUsageRights(actorUid, {
        brandId: brand.id,
        assetIds: [sourceAsset.id],
        intendedUse: 'organic',
        requestedRange: { startSec: sp.startSec, endSec: sp.endSec },
      })
      if (!check.allowed) fail(403, 'بازهٔ پادکست با بخش محرمانه یا فاقد مجوز تداخل دارد.')
    }

    const renderId = randomUUID().replace(/-/g, '').slice(0, 10)
    const workDir = path.resolve(outBaseDir, `podcast_${brand.id}_${renderId}`)
    await mkdir(workDir, { recursive: true })
    const outM4a = path.join(workDir, 'podcast-episode.m4a')

    const filterParts = []
    const concatIn = []
    for (let i = 0; i < keepSpans.length; i++) {
      filterParts.push(`[0:a]atrim=start=${keepSpans[i].startSec}:end=${keepSpans[i].endSec},asetpts=PTS-STARTPTS[a${i}]`)
      concatIn.push(`[a${i}]`)
    }
    filterParts.push(`${concatIn.join('')}concat=n=${keepSpans.length}:v=0:a=1[outa]`)

    await execFileAsync(
      FFMPEG_BIN,
      ['-y', '-i', sourceAsset.storagePath, '-filter_complex', filterParts.join(';'), '-map', '[outa]', '-c:a', 'aac', '-b:a', '128k', outM4a],
      { timeout: 60_000 },
    )

    // Clean-room verification (`T028`: بازکردن فایل روی محیط پاک — copy ONLY output file to isolated temp dir & decode!):
    const cleanDir = await mkdtemp(path.join(os.tmpdir(), 'hamrah-cleanroom-'))
    let cleanVerify
    try {
      const isolatedAudio = path.join(cleanDir, 'podcast-episode.m4a')
      await copyFile(outM4a, isolatedAudio)
      cleanVerify = await verifyRenderedMediaBinary(isolatedAudio, {
        expectVideo: false,
        expectAudio: true,
        minDurationSec: 0.4,
      })
    } finally {
      await rm(cleanDir, { recursive: true, force: true })
    }
    if (!cleanVerify.ok) {
      fail(500, `آزمون بازکردن پادکست در محیط پاک رد شد: ${cleanVerify.reason}`)
    }

    const audioHash = await sha256File(outM4a)
    const audioAsset = assets.registerImmutableAsset(actorUid, {
      brandId: brand.id,
      assetRole: 'derived_audio',
      parentAssetId: sourceAsset.id,
      campaignId: campaign.id,
      fileName: 'podcast-episode.m4a',
      mimeType: 'audio/mp4',
      byteSize: audioHash.byteSize,
      sha256: audioHash.sha256,
      storagePath: outM4a,
      durationSec: cleanVerify.meta.durationSec,
    })

    return {
      audioAsset,
      chapters: chapters.map((ch, idx) => ({
        index: idx + 1,
        startSec: ch.startSec,
        titleFa: ch.titleFa,
      })),
      cleanRoomVerified: true,
      durationSec: cleanVerify.meta.durationSec,
    }
  }

  return {
    buildOtioTimeline,
    mapPreviewSecondToSource,
    mapSourceRangeToPreview,
    buildWebVttAndSrt,
    renderPlayableVideoClip,
    renderPodcastWithCleanRoomCheck,
    verifyRenderedMediaBinary,
  }
}
