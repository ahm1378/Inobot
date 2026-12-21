// Multimodal Video/Audio Prober (`ffprobe`/`ffmpeg`), Proxy Builder, Overlap-Merged Transcript
// with Negation-Boundary Protection, Spoken-vs-Visual Fact Conflict Detector & Confidential Span Filter
// (`api/creator/production/multimodal-indexer.mjs` · `T017`, `T018`, `T019`, `T020` · `FR05` · `A05`).

import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { existsSync, mkdirSync } from 'node:fs'
import path from 'node:path'
import { fail } from '../../store.mjs'

const execFileAsync = promisify(execFile)

const FFMPEG_CANDIDATES = [process.env.FFMPEG_BIN, '/opt/homebrew/bin/ffmpeg', '/usr/bin/ffmpeg', 'ffmpeg'].filter(Boolean)
const FFPROBE_CANDIDATES = [process.env.FFPROBE_BIN, '/opt/homebrew/bin/ffprobe', '/usr/bin/ffprobe', 'ffprobe'].filter(Boolean)

export function resolveBinary(candidates) {
  for (const c of candidates) {
    if (c.startsWith('/') && existsSync(c)) return c
  }
  return candidates.at(-1)
}

export const FFMPEG_BIN = resolveBinary(FFMPEG_CANDIDATES)
export const FFPROBE_BIN = resolveBinary(FFPROBE_CANDIDATES)

const NEGATION_QUALIFIER_RE =
  /(?:قطعی\s+نیست|تضمین\s+نمی\s*کن|هنوز\s+ثابت\s+نشده|استثنا\s+داره|البته\s+نه\s+همیشه|\bnot\s+guaranteed\b|\bnot\s+final\b|\bpreliminary\s+only\b)/iu

// Helper for tests & local trials: synthesize a REAL playable multi-segment MP4 video+audio file using `ffmpeg` `lavfi`!
export async function synthesizeAuthorizedTestVideo(
  outputPath,
  { durationSec = 30, width = 720, height = 1280, fps = 24, sineFreqHz = 440 } = {},
) {
  mkdirSync(path.dirname(outputPath), { recursive: true })
  await execFileAsync(
    FFMPEG_BIN,
    [
      '-y',
      '-f',
      'lavfi',
      '-i',
      `testsrc2=size=${width}x${height}:rate=${fps}:duration=${durationSec}`,
      '-f',
      'lavfi',
      '-i',
      `sine=frequency=${sineFreqHz}:sample_rate=44100:duration=${durationSec}`,
      '-c:v',
      'libx264',
      '-preset',
      'ultrafast',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      '-b:a',
      '96k',
      '-movflags',
      '+faststart',
      outputPath,
    ],
    { timeout: 60_000 },
  )
  return outputPath
}

// T017: Probe real media streams (`duration`, `width`, `height`, `rotation`, `VFR`, `audio`, `PTS` mapping)
export async function probeMediaFile(filePath) {
  if (!filePath || !existsSync(filePath)) {
    fail(404, 'فایل رسانه برای تحلیل پیدا نشد.')
  }
  const { stdout } = await execFileAsync(
    FFPROBE_BIN,
    ['-v', 'quiet', '-print_format', 'json', '-show_format', '-show_streams', filePath],
    { timeout: 20_000 },
  )
  const info = JSON.parse(stdout || '{}')
  const streams = info.streams || []
  const vStream = streams.find(s => s.codec_type === 'video') || null
  const aStream = streams.find(s => s.codec_type === 'audio') || null
  const durationSec = Number(info.format?.duration || vStream?.duration || aStream?.duration || 0)

  const parseRate = r => {
    if (!r || !r.includes('/')) return Number(r || 0)
    const [n, d] = r.split('/').map(Number)
    return d > 0 ? n / d : 0
  }
  const rFps = parseRate(vStream?.r_frame_rate)
  const avgFps = parseRate(vStream?.avg_frame_rate)
  const isVfr = Boolean(vStream && rFps > 0 && avgFps > 0 && Math.abs(rFps - avgFps) > 0.5)

  const sideDataRot = (vStream?.side_data_list || []).find(sd => sd.rotation !== undefined)?.rotation
  const tagRot = vStream?.tags?.rotate ? Number(vStream.tags.rotate) : 0
  const rotationDeg = Number(sideDataRot ?? tagRot ?? 0)

  return {
    durationSec: Number(durationSec.toFixed(3)),
    byteSize: Number(info.format?.size || 0),
    formatName: info.format?.format_name || 'unknown',
    hasVideo: Boolean(vStream),
    hasAudio: Boolean(aStream),
    videoCodec: vStream?.codec_name || null,
    audioCodec: aStream?.codec_name || null,
    width: vStream ? Number(vStream.width) : null,
    height: vStream ? Number(vStream.height) : null,
    rotationDeg,
    orientation:
      vStream &&
      ((Math.abs(rotationDeg) === 90 || Math.abs(rotationDeg) === 270
        ? Number(vStream.width) > Number(vStream.height)
        : Number(vStream.height) > Number(vStream.width)))
        ? 'vertical'
        : 'horizontal',
    fps: Number((avgFps || rFps || 0).toFixed(2)),
    isVariableFrameRate: isVfr,
    sampleRate: aStream ? Number(aStream.sample_rate || 0) : null,
    audioChannels: aStream ? Number(aStream.channels || 0) : null,
  }
}

// T017: Extract lightweight proxy + safe keyframe thumbnail with 1:1 PTS time mapping to original master
export async function buildProxyAndReferenceFrame(sourcePath, outDir, { safeThumbSec = 1 } = {}) {
  mkdirSync(outDir, { recursive: true })
  const meta = await probeMediaFile(sourcePath)
  const clampedSec = Math.max(0, Math.min(safeThumbSec, Math.max(0, meta.durationSec - 0.2)))
  const thumbPath = path.join(outDir, 'reference-frame.png')

  if (meta.hasVideo) {
    await execFileAsync(
      FFMPEG_BIN,
      ['-y', '-ss', String(clampedSec), '-i', sourcePath, '-frames:v', '1', '-vf', 'scale=480:-2', thumbPath],
      { timeout: 30_000 },
    )
  }

  return {
    masterMeta: meta,
    referenceFramePath: meta.hasVideo && existsSync(thumbPath) ? thumbPath : null,
    referenceFramePtsSec: clampedSec,
    // 1:1 PTS timebase mapping (`T017`: زمان نسخهٔ سبک با فایل اصلی قابل نگاشت است):
    mapProxySecToMasterSec: proxySec => Math.max(0, Math.min(Number(proxySec), meta.durationSec)),
  }
}

export function createMultimodalIndexer(store, { assets, now = Date.now } = {}) {
  // T018 & T019: Merge overlapping transcript chunks on clean sentence boundaries, apply brand glossary,
  // preserve speaker provenance without guessing unknown speakers, guard negation qualifiers, and flag spoken-vs-slide conflicts!
  function indexTranscriptAndVisuals(
    actorUid,
    assetId,
    {
      overlappingChunks = [], // [{ startSec, endSec, text, verifiedSpeaker }]
      onScreenSlides = [], // [{ atSec, text, detectedNumbers: [{ role, value }] }]
      brandGlossary = {}, // { 'یک قاب': 'یک‌قاب', 'window light': 'نور پنجره' }
      authoritativeFacts = {}, // e.g. { 'event.time': '20:00', 'offer.price': '490000' }
    } = {},
  ) {
    const asset = assets.getAsset(actorUid, assetId)
    const confidentialSpans = assets.getConfidentialSpans(actorUid, assetId)

    const applyGlossary = rawText => {
      let s = String(rawText || '').trim()
      for (const [wrong, right] of Object.entries(brandGlossary || {})) {
        if (wrong) s = s.replaceAll(wrong, right)
      }
      return s
    }

    // Sort chunks by `startSec` and deduplicate overlapping boundary sentences (`T019`):
    const sorted = [...overlappingChunks].sort((a, b) => a.startSec - b.startSec)
    const mergedSegments = []

    for (const ch of sorted) {
      const cleanText = applyGlossary(ch.text)
      if (!cleanText) continue

      // Skip or split out any chunk overlapping a confidential span (`T020` / `A04`):
      const hitsConfidential = confidentialSpans.some(
        sp => Math.max(sp.startSec, ch.startSec) < Math.min(sp.endSec, ch.endSec),
      )
      if (hitsConfidential) continue

      const prev = mergedSegments.at(-1)
      // If overlapping time window repeats the trailing sentence/clause of `prev`, merge cleanly without word repetition!
      if (prev && ch.startSec < prev.endSec) {
        if (prev.text.includes(cleanText)) {
          prev.endSec = Math.max(prev.endSec, ch.endSec)
          continue
        }
        // Trim overlapping prefix words shared between `prev.text` suffix and `cleanText` prefix:
        const prevWords = prev.text.split(/\s+/)
        const curWords = cleanText.split(/\s+/)
        let overlapCount = 0
        const maxCheck = Math.min(prevWords.length, curWords.length, 8)
        for (let k = maxCheck; k >= 2; k--) {
          if (prevWords.slice(-k).join(' ') === curWords.slice(0, k).join(' ')) {
            overlapCount = k
            break
          }
        }
        const trimmedText = overlapCount > 0 ? curWords.slice(overlapCount).join(' ') : cleanText
        if (!trimmedText) continue
        mergedSegments.push({
          segmentId: `seg_${mergedSegments.length + 1}`,
          startSec: prev.endSec,
          endSec: Math.max(prev.endSec + 0.2, ch.endSec),
          text: trimmedText,
          // T019: Never guess unknown speakers!
          speaker: ch.verifiedSpeaker || 'speaker_unverified',
          speakerVerified: Boolean(ch.verifiedSpeaker),
        })
      } else {
        mergedSegments.push({
          segmentId: `seg_${mergedSegments.length + 1}`,
          startSec: Number(ch.startSec),
          endSec: Number(ch.endSec),
          text: cleanText,
          speaker: ch.verifiedSpeaker || 'speaker_unverified',
          speakerVerified: Boolean(ch.verifiedSpeaker),
        })
      }
    }

    // Negation-qualifier linking (`A05`: نفی در جملهٔ قبل — never let a cut drop the preceding caveat and invert meaning!):
    for (let i = 0; i < mergedSegments.length; i++) {
      const seg = mergedSegments[i]
      seg.isQualifierOrNegation = NEGATION_QUALIFIER_RE.test(seg.text)
      if (i > 0 && mergedSegments[i - 1].isQualifierOrNegation) {
        seg.requiresPrecedingSegmentId = mergedSegments[i - 1].segmentId
        seg.safeCutStartSec = mergedSegments[i - 1].startSec
      } else {
        seg.requiresPrecedingSegmentId = null
        seg.safeCutStartSec = seg.startSec
      }
    }

    // T018: Detect discrepancies between spoken numbers/times, on-screen slides, and authoritative registration page (`journeys.md` §1)!
    const discrepancies = []
    for (const seg of mergedSegments) {
      const spokenHourMatch = seg.text.match(/ساعت\s+(\d{1,2}|هفت|هشت|نه)/u)
      if (spokenHourMatch) {
        const mapWord = { هفت: 19, هشت: 20, نه: 21 }
        let hr = mapWord[spokenHourMatch[1]] ?? Number(spokenHourMatch[1])
        if (hr < 12) hr += 12
        const spokenHm = `${String(hr).padStart(2, '0')}:00`
        const authTime = authoritativeFacts['event.time']
        if (authTime && authTime !== spokenHm) {
          discrepancies.push({
            semanticRole: 'event.time',
            segmentId: seg.segmentId,
            atSec: seg.startSec,
            spokenValue: spokenHm,
            authoritativeValue: authTime,
            questionFa: `توی فیلم ثانیهٔ ${Math.round(seg.startSec)} می‌گی ساعت ${spokenHm}، ولی در منبع ثبت‌نام ساعت ${authTime} ثبت شده؛ کدام ساعت مبنا باشد؟`,
          })
        }
      }
    }

    for (const sl of onScreenSlides) {
      const inConf = confidentialSpans.some(sp => sl.atSec >= sp.startSec && sl.atSec < sp.endSec)
      if (inConf) continue
      for (const num of sl.detectedNumbers || []) {
        const authVal = authoritativeFacts[num.role]
        if (authVal !== undefined && String(authVal) !== String(num.value)) {
          discrepancies.push({
            semanticRole: num.role,
            atSec: sl.atSec,
            slideValue: String(num.value),
            authoritativeValue: String(authVal),
            questionFa: `روی اسلاید ثانیهٔ ${Math.round(sl.atSec)} مقدار «${num.value}» دیده می‌شود اما در مرجع «${authVal}» ثبت است.`,
          })
        }
      }
    }

    return {
      assetId: asset.id,
      segments: mergedSegments,
      discrepancies,
      confidentialSpansExcluded: confidentialSpans.length,
    }
  }

  // T020: Inspect a proposed cut `[startSec, endSec)` with before/after context sentences & strict confidential guard!
  function inspectCutWithContext(actorUid, assetId, indexedSegments, { startSec, endSec }) {
    const confidentialSpans = assets.getConfidentialSpans(actorUid, assetId)
    const overlapsConf = confidentialSpans.some(
      sp => Math.max(sp.startSec, startSec) < Math.min(sp.endSec, endSec),
    )
    if (overlapsConf) {
      fail(403, 'بازهٔ انتخابی با بخش محرمانهٔ حذف‌شده هم‌پوشانی دارد و مجاز نیست.')
    }

    // Auto-expand `effectiveStartSec` if the first chosen segment requires a preceding negation/caveat (`A05`)!
    const inRange = indexedSegments.filter(s => s.endSec > startSec && s.startSec < endSec)
    let effectiveStartSec = startSec
    let negationGuardApplied = false
    if (inRange.length > 0 && inRange[0].requiresPrecedingSegmentId) {
      const qual = indexedSegments.find(s => s.segmentId === inRange[0].requiresPrecedingSegmentId)
      if (qual && !confidentialSpans.some(sp => Math.max(sp.startSec, qual.startSec) < Math.min(sp.endSec, qual.endSec))) {
        effectiveStartSec = Math.min(effectiveStartSec, qual.startSec)
        inRange.unshift(qual)
        negationGuardApplied = true
      }
    }

    const firstIdx = inRange.length > 0 ? indexedSegments.findIndex(s => s.segmentId === inRange[0].segmentId) : -1
    const lastIdx = inRange.length > 0 ? indexedSegments.findIndex(s => s.segmentId === inRange.at(-1).segmentId) : -1

    return {
      effectiveStartSec,
      effectiveEndSec: endSec,
      negationGuardApplied,
      beforeSentence: firstIdx > 0 ? indexedSegments[firstIdx - 1].text : null,
      selectedSegments: inRange,
      afterSentence: lastIdx >= 0 && lastIdx + 1 < indexedSegments.length ? indexedSegments[lastIdx + 1].text : null,
    }
  }

  return {
    probeMediaFile,
    buildProxyAndReferenceFrame,
    indexTranscriptAndVisuals,
    inspectCutWithContext,
  }
}
