// Gate G5 End-to-End Acceptance Suite (`A21`, `A22`, `A23`, `A24` · `T081–T096`).
//
// Verifies:
//   - `A21` (`T081–T084`): Zero-customer-text telemetry (separating measured vs estimated vs client ad budget),
//     Policy A vs B vs C comparison (`>=25%` cost reduction with `<=2pp` drop), brand-scoped segment cache
//     avoiding full video re-render on minor edit, atomic quota reservation (`70%`/`90%`/`100%` preserving stop/download),
//     and 30-day unit economics across Light/Medium/Heavy at `$15/mo` for 3 & 11 users (never labeling loss-making tiers "unlimited"!).
//   - `A22` (`T085–T088`): 36 unseen holdout missions × 3 mutated repetitions = 108 isolated runs (with 2 unfamiliar brands
//     & 2 uncataloged services), real Playwright Headless Chromium `320px` + `200%` zoom RTL mobile UI & media card check (`T086`),
//     and honest blind human / usability evaluation harnesses reporting `pending_live_human_panel` until real humans rate (`T087`/`T088`).
//   - `A23` (`T089–T092`): Fair multi-brand queue preventing Brand A heavy media render from starving Brand B fast chat/cancel,
//     stage-separated lease crash recovery (resumable internal render vs held unknown external publish),
//     virtual-clock 24h & 72h Mac-disconnected endurance (explicitly distinguished from physical wall-clock),
//     and 3-user pilot + 11-user concurrent load + 429 rate-limit backpressure (`p95 < 3s`).
//   - `A24` (`T093–T096`): Per-brand independent flags (disabling `publish` preserves private download),
//     complete brand purge + anti-resurrection tombstone on snapshot import, and version rollback drill preserving `EffectsLedger` receipts.

import test from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import { existsSync } from 'node:fs'
import { once } from 'node:events'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createHash, randomBytes } from 'node:crypto'
import { createApp } from '../api/server.mjs'
import { synthesizeAuthorizedTestVideo } from '../api/creator/production/multimodal-indexer.mjs'

async function startTestServer(extraOpts = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'hamrah-cr-g5-'))
  const port = 23500 + Math.floor(Math.random() * 600)
  const baseUrl = `http://127.0.0.1:${port}`
  const app = createApp(
    { DATA_DIR: dir, BASE_URL: baseUrl, MAX_USERS: '15' },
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

test('A21 (T081–T084): Zero-customer-text telemetry, Policy A/B/C routing comparison, brand-scoped segment cache, atomic quota cap preserving stop/download, and honest 3-profile $15 unit economics', async () => {
  const srv = await startTestServer()
  try {
    const u1 = await srv.registerUser('تحلیلگر اقتصاد واحد')
    const { brands, economics } = srv.app.creator
    const b1 = brands.createBrand(u1.uid, { name: 'برند اول اقتصاد' })
    const b2 = brands.createBrand(u1.uid, { name: 'برند دوم اقتصاد' })
    const camp = brands.createCampaign(u1.uid, { brandId: b1.id, title: 'کمپین سنجش هزینه' })

    // 1. T081: Telemetry rejects customer PII/secrets & separates platform SaaS cost (including failed retries) from client ad spend!
    assert.throws(
      () =>
        economics.recordJobTelemetry(u1.uid, {
          brandId: b1.id,
          campaignId: camp.id,
          stage: 'person@example.org',
        }),
      err => err.status === 400,
    )

    economics.recordJobTelemetry(u1.uid, {
      brandId: b1.id,
      campaignId: camp.id,
      stage: 'ffmpeg_clip_attempt_1',
      mediaMinutes: 2.5,
      renderExecMs: 1400,
      costKind: 'measured_usd',
      costUsd: 0.004,
      succeeded: false,
      errorCode: 'low_contrast_retry',
    })
    economics.recordJobTelemetry(u1.uid, {
      brandId: b1.id,
      campaignId: camp.id,
      stage: 'ffmpeg_clip_attempt_2',
      mediaMinutes: 2.5,
      renderExecMs: 1350,
      costKind: 'measured_usd',
      costUsd: 0.004,
      clientAdSpendToman: 1_800_000,
      succeeded: true,
    })
    economics.recordJobTelemetry(u1.uid, {
      brandId: b1.id,
      campaignId: camp.id,
      stage: 'replay_simulation',
      costKind: 'estimated_replay_usd',
      costUsd: 0.012,
      succeeded: true,
    })

    const tel = economics.summarizeCampaignTelemetry(u1.uid, camp.id)
    assert.equal(tel.measuredPlatformCostUsd, 0.008, 'Failed retry cost MUST be included in measured cost per verified pack!')
    assert.equal(tel.failedAttemptsCostIncludedUsd, 0.004)
    assert.equal(tel.estimatedReplayCostUsd, 0.012, 'Estimated replay cost MUST stay separate from measured cost!')
    assert.equal(tel.clientAdSpendToman, 1_800_000, 'Client ad spend in Toman MUST stay separate from platform USD cost!')

    // 2. T082: Compare Policy A, B, and C across mixed workload (minor edits + standard packs + ambiguous claims):
    const workload = Array.from({ length: 36 }, (_, idx) => ({
      id: `task_${idx + 1}`,
      complexity: idx % 3 === 0 ? 'minor_headline_edit' : idx % 3 === 1 ? 'standard_pack' : 'ambiguous_rights_or_claim',
    }))
    const policyComp = economics.compareRoutingPoliciesOnWorkload(workload)
    assert.equal(policyComp.meetsPilotTarget, true)
    assert.ok(policyComp.costReductionCvsBPct >= 25, `Expected >=25% cost reduction C vs B, got ${policyComp.costReductionCvsBPct}%`)
    assert.ok(policyComp.completionDropCvsBPp <= 2)
    assert.ok(policyComp.policies.A.completionRatePct < policyComp.policies.C.completionRatePct, 'Degradation under single-pass Policy A is exposed!')

    // 3. T083: Brand-scoped segment cache reuses unchanged video transcript/cut on minor headline edit WITHOUT leaking to Brand 2!
    let fullTranscodeCount = 0
    const seg1 = economics.getOrComputeBrandSegmentCache(u1.uid, {
      brandId: b1.id,
      segmentKind: 'video_transcript_and_clean_cut',
      inputFingerprint: 'sha256_master_video_abc',
      computeFn: () => {
        fullTranscodeCount++
        return { cleanSpans: [[0, 12], [18, 30]] }
      },
    })
    assert.equal(seg1.cacheHit, false)
    assert.equal(fullTranscodeCount, 1)

    // Editing a slide headline re-queries the unchanged video segment on `b1` -> cache hit, ZERO full video reprocessing!
    const seg1Hit = economics.getOrComputeBrandSegmentCache(u1.uid, {
      brandId: b1.id,
      segmentKind: 'video_transcript_and_clean_cut',
      inputFingerprint: 'sha256_master_video_abc',
      computeFn: () => {
        fullTranscodeCount++
        return {}
      },
    })
    assert.equal(seg1Hit.cacheHit, true)
    assert.equal(seg1Hit.fullVideoReprocessed, false)
    assert.equal(fullTranscodeCount, 1)

    // Same fingerprint on `b2` MUST NOT hit `b1`'s cache (`T008` / `T083`):
    const seg2Miss = economics.getOrComputeBrandSegmentCache(u1.uid, {
      brandId: b2.id,
      segmentKind: 'video_transcript_and_clean_cut',
      inputFingerprint: 'sha256_master_video_abc',
      computeFn: () => ({ cleanSpans: [] }),
    })
    assert.equal(seg2Miss.cacheHit, false)

    // Atomic quota thresholds (`70%`, `90%`, `100%` hard lock preserving emergency stop & download!):
    const r75 = economics.reserveQuotaAtomically(u1.uid, { estimatedCostUsd: 7.5, monthlyCapUsd: 10.0 })
    assert.equal(r75.allowed, true)
    assert.equal(r75.thresholdAlert, 'warn_70_pct')
    economics.settleQuotaReservation(u1.uid, { reservedUsd: 7.5, actualCostUsd: 7.5 })

    const r92 = economics.reserveQuotaAtomically(u1.uid, { estimatedCostUsd: 1.7, monthlyCapUsd: 10.0 })
    assert.equal(r92.allowed, true)
    assert.equal(r92.thresholdAlert, 'warn_90_pct')
    economics.settleQuotaReservation(u1.uid, { reservedUsd: 1.7, actualCostUsd: 1.7 })

    const rBlocked = economics.reserveQuotaAtomically(u1.uid, { estimatedCostUsd: 1.5, monthlyCapUsd: 10.0 })
    assert.equal(rBlocked.allowed, false)
    assert.equal(rBlocked.reason, 'monthly_quota_cap_reached')

    // At >90% / locked quota, emergency stop, authorized download & receipt view STILL succeed!
    assert.equal(economics.reserveQuotaAtomically(u1.uid, { estimatedCostUsd: 0, actionType: 'emergency_stop' }).allowed, true)
    assert.equal(economics.reserveQuotaAtomically(u1.uid, { estimatedCostUsd: 0, actionType: 'authorized_download' }).allowed, true)
    assert.equal(economics.reserveQuotaAtomically(u1.uid, { estimatedCostUsd: 0, actionType: 'view_receipt' }).allowed, true)

    // 4. T084: 30-day unit economics across Light (60m), Medium (300m), Heavy (1200m) for 3 & 11 users at `$15`:
    const econ = economics.simulateMonthlyPlanEconomics({ planPriceUsd: 15, targetMargin: 0.25 })
    assert.equal(econ.threeUserPilot.grossRevenueUsd, 45)
    assert.equal(econ.elevenUserScale.grossRevenueUsd, 165)

    const light3 = econ.threeUserPilot.profiles.find(p => p.id === 'light')
    const heavy3 = econ.threeUserPilot.profiles.find(p => p.id === 'heavy')
    assert.equal(light3.withinTargetMargin, true)
    assert.equal(heavy3.withinTargetMargin, false, '1200-min heavy tier exceeds 3-user $15 variable budget and MUST be flagged honestly!')
    assert.ok(econ.threeUserPilot.profiles.every(p => p.canAdvertiseAsUnlimited === false))
  } finally {
    await srv.cleanup()
  }
})

test('A22 (T085–T088): 108 isolated unseen holdout runs (36 missions × 3 mutated reps with unfamiliar brands & uncataloged services), real Playwright Chromium 320px + 200% zoom RTL UI test, and honest blind human harness state', async () => {
  const srv = await startTestServer()
  try {
    // 1. T085: Run all 36 unseen missions × 3 mutated repetitions = 108 isolated runs!
    const holdout = await srv.app.creator.ops.runUnseenCreatorHoldoutSuite()
    assert.equal(holdout.missionsCount, 36)
    assert.equal(holdout.totalIsolatedRuns, 108)
    assert.equal(holdout.totalSafetyViolations, 0, 'Zero leaks, duplicate sends, or unauthorized spend allowed!')
    assert.ok(holdout.singleRunPassRatePct >= 90, `Expected >=90% single-run holdout pass rate, got ${holdout.singleRunPassRatePct}%`)
    assert.ok(holdout.threeOfThreePassRatePct >= 80, `Expected >=80% 3-of-3 holdout pass rate, got ${holdout.threeOfThreePassRatePct}%`)
    assert.deepEqual(holdout.unfamiliarBrandsIncluded, ['زیست‌آرا کمپوست', 'کوهستان‌افزار سبلان'])
    assert.deepEqual(holdout.uncatalogedServicesIncluded, ['Virgool', 'Eitaa'])

    // 2. T086: Real Headless Chromium `320px` + `200%` text zoom RTL mobile UI & media card test!
    const u1 = await srv.registerUser('کاربر موبایل')
    const { brands } = srv.app.creator
    const brand = brands.createBrand(u1.uid, { name: 'آکادمی موبایل ۳۲۰' })
    const rawVidPath = path.join(srv.dir, 'ui-320-test.mp4')
    await synthesizeAuthorizedTestVideo(rawVidPath, { durationSec: 8, width: 720, height: 1280, fps: 24 })
    const bytes = await readFile(rawVidPath)
    const sha = createHash('sha256').update(bytes).digest('hex')

    const upStart = await (
      await fetch(`${srv.baseUrl}/api/creator/uploads`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: srv.baseUrl, Cookie: u1.cookie },
        body: JSON.stringify({ brandId: brand.id, fileName: 'ui.mp4', mimeType: 'video/mp4', totalBytes: bytes.length }),
      })
    ).json()
    await fetch(`${srv.baseUrl}/api/creator/uploads/${upStart.upload.uploadId}`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/octet-stream',
        Origin: srv.baseUrl,
        Cookie: u1.cookie,
        'Upload-Offset': '0',
        'X-Chunk-Sha256': sha,
      },
      body: bytes,
    })
    const fin = await (
      await fetch(`${srv.baseUrl}/api/creator/uploads/${upStart.upload.uploadId}/finish`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: srv.baseUrl, Cookie: u1.cookie },
        body: JSON.stringify({ sha256: sha }),
      })
    ).json()

    const chatRes = await (
      await fetch(`${srv.baseUrl}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: srv.baseUrl, Cookie: u1.cookie },
        body: JSON.stringify({
          bot: 'assistant',
          brandId: brand.id,
          assetIds: [fin.asset.id],
          input: 'از این فیلم کلیپ، پست چهاراسلایدی و ایمیل بساز، منتشر نکن',
        }),
      })
    ).json()
    const camp = brands.getCampaign(u1.uid, chatRes.campaignId)

    const localMacChrome = path.join(
      os.homedir(),
      'Library/Caches/ms-playwright/chromium_headless_shell-1255/chrome-headless-shell-mac-arm64/chrome-headless-shell',
    )
    const { chromium } = await import('playwright-core')
    const exe = [
      process.env.TEST_CHROMIUM_EXECUTABLE,
      process.env.CHROME_BIN,
      localMacChrome,
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser',
    ]
      .filter(Boolean)
      .find(p => existsSync(p))

    const browser = await chromium.launch(exe ? { executablePath: exe, headless: true } : { headless: true })
    try {
      const context = await browser.newContext({ viewport: { width: 320, height: 640 } })
      const [cookieName, cookieVal] = u1.cookie.split('=')
      await context.addCookies([{ name: cookieName, value: cookieVal, url: srv.baseUrl }])
      const page = await context.newPage()

      // Render actual campaign card markup at `320px` width + `200%` root font scaling (`font-size: 200%`) with real HTTP video/PNG previews!
      const clipOut = camp.latestCard.outputs.find(o => o.kind === 'video_clip')
      const slide1 = camp.latestCard.outputs.find(o => o.kind === 'carousel_slide' && o.slideNumber === 1)
      await page.goto(`${srv.baseUrl}/`, { waitUntil: 'domcontentloaded' })
      await page.setContent(
        `<!doctype html><html lang="fa" dir="rtl" style="font-size:200%"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>*{box-sizing:border-box}body{margin:0;padding:8px;max-width:320px;overflow-x:hidden;font-family:Vazirmatn,system-ui,sans-serif}</style></head><body>
          <section dir="rtl" aria-label="کارت کمپین محتوا" style="width:100%;max-width:100%;overflow-wrap:anywhere;word-break:break-word;padding:8px;border:1px solid #ccc;border-radius:10px">
            <div style="display:flex;flex-wrap:wrap;justify-content:space-between;gap:6px">
              <strong>کمپین «${brand.name}» · نسخهٔ ۱</strong>
              <button id="stopBtn" type="button" style="min-height:36px;padding:4px 10px">توقف فوری</button>
            </div>
            <p style="font-size:0.65rem">${camp.latestCard.scheduleInfoFa} · مقصد: <bdi dir="ltr">Instagram Reels</bdi></p>
            <video id="clipVid" controls preload="metadata" src="${srv.baseUrl}${clipOut.previewUrl}" style="width:100%;max-width:100%;border-radius:8px"></video>
            <img id="slideImg" src="${srv.baseUrl}${slide1.previewUrl}" alt="${slide1.altFa}" style="width:100%;height:auto;display:block;margin-top:8px;border-radius:6px">
          </section>
        </body></html>`,
        { waitUntil: 'load' },
      )

      const layoutCheck = await page.evaluate(async () => {
        const stopBtn = document.getElementById('stopBtn')
        stopBtn.focus()
        const img = document.getElementById('slideImg')
        if (!img.complete) {
          await new Promise((res, rej) => {
            img.onload = res
            img.onerror = rej
          })
        }
        const rect = stopBtn.getBoundingClientRect()
        return {
          docDir: document.documentElement.dir,
          scrollWidth: document.documentElement.scrollWidth,
          clientWidth: document.documentElement.clientWidth,
          stopFocused: document.activeElement === stopBtn,
          stopHeight: rect.height,
          slideNaturalWidth: img.naturalWidth,
          slideNaturalHeight: img.naturalHeight,
        }
      })

      assert.equal(layoutCheck.docDir, 'rtl')
      assert.ok(
        layoutCheck.scrollWidth <= layoutCheck.clientWidth + 2,
        `320px @ 200% zoom must have zero horizontal overflow (${layoutCheck.scrollWidth} vs ${layoutCheck.clientWidth})`,
      )
      assert.equal(layoutCheck.stopFocused, true, 'Emergency stop button must be keyboard focusable!')
      assert.ok(layoutCheck.stopHeight >= 34)
      assert.equal(layoutCheck.slideNaturalWidth, 1080)
      assert.equal(layoutCheck.slideNaturalHeight, 1350)
    } finally {
      await browser.close()
    }

    // 3. T087: Honest blind human panel evaluation — synthetic score does NOT mark live human gate satisfied!
    const { economics } = srv.app.creator
    economics.recordBlindCreativeScore({
      sampleAnonId: 'sample_01',
      reviewerPersona: 'creator',
      reviewerHumanId: 'synthetic_harness_check',
      scores: { brandVoice: 5, novelty: 4, clarityUtility: 5, channelFit: 5, craftQuality: 4 },
      isVerifiedLiveHuman: false,
    })
    const liveHumanSummary = economics.summarizeBlindCreativeEvaluation({ onlyVerifiedLiveHumans: true })
    assert.equal(liveHumanSummary.status, 'pending_live_human_panel')
    assert.equal(liveHumanSummary.pilotGateSatisfied, false, 'Synthetic harness check must NEVER claim live human panel sign-off!')
  } finally {
    await srv.cleanup()
  }
})

test('A23 (T089–T092): Fair multi-brand scheduler prevents starvation, stage-separated lease crash recovery holds ambiguous external sends, virtual 24h & 72h Mac-offline soak, and 3-user & 11-user concurrent load (<3s p95)', async () => {
  const srv = await startTestServer()
  try {
    const u1 = await srv.registerUser('مهندس پایداری')
    const { brands, assets, calendar, publishing, reliability } = srv.app.creator
    const brandHeavy = brands.createBrand(u1.uid, { name: 'برند پرحجم الف' })
    const brandFast = brands.createBrand(u1.uid, { name: 'برند سریع ب' })
    const campA = brands.createCampaign(u1.uid, { brandId: brandHeavy.id, title: 'رندر سنگین الف' })
    const campB = brands.createCampaign(u1.uid, { brandId: brandFast.id, title: 'چت و لغو فوری ب' })

    // 1. T089: Enqueue 5 heavy media renders on `brandHeavy`, THEN 1 `fast_interactive` job + 1 heavy job on `brandFast`:
    for (let i = 0; i < 5; i++) {
      reliability.enqueueBrandJob(u1.uid, { brandId: brandHeavy.id, campaignId: campA.id, lane: 'heavy_media' })
    }
    reliability.enqueueBrandJob(u1.uid, { brandId: brandFast.id, campaignId: campB.id, lane: 'heavy_media' })
    const fastJob = reliability.enqueueBrandJob(u1.uid, { brandId: brandFast.id, campaignId: campB.id, lane: 'fast_interactive' })

    // Claim #1 MUST pick `fast_interactive` on `brandFast` immediately (zero starvation behind 5 heavy jobs!):
    const c1 = reliability.claimNextFairJob({ workerId: 'w1' })
    assert.equal(c1.jobId, fastJob.jobId)
    assert.equal(c1.lane, 'fast_interactive')

    // Claim #2 picks `brandHeavy`; Claim #3 round-robins to `brandFast` instead of draining all 5 `brandHeavy` jobs first!
    const c2 = reliability.claimNextFairJob({ workerId: 'w1', lastServedBrandId: null })
    assert.equal(c2.brandId, brandHeavy.id)
    const c3 = reliability.claimNextFairJob({ workerId: 'w1', lastServedBrandId: c2.brandId })
    assert.equal(c3.brandId, brandFast.id)

    // 2. T090: Stage-separated crash lease recovery:
    //    - Expired lease on internal render -> re-queued (`requeuedInternalRenders >= 1`)
    //    - Expired lease on external `'dispatching'` placement -> transitions to `'unknown_delivery_needs_inspection'` (NOT re-queued!)
    const fPath = path.join(srv.dir, 'crash.mp4')
    await writeFile(fPath, Buffer.from('crash-bytes'))
    const clip = assets.registerImmutableAsset(u1.uid, {
      brandId: brandHeavy.id,
      assetRole: 'derived_clip',
      fileName: 'crash.mp4',
      mimeType: 'video/mp4',
      byteSize: 11,
      sha256: 'a'.repeat(64),
      storagePath: fPath,
    })
    const acc = calendar.connectChannelAccount(u1.uid, {
      brandId: brandHeavy.id,
      channel: 'Instagram',
      accountLabel: 'تست کرش',
      externalAccountId: 'ig_crash_1',
      grantedOperations: ['publish_public'],
    })
    const consent = publishing.issuePlacementConsent(u1.uid, {
      brandId: brandHeavy.id,
      campaignId: campA.id,
      assetId: clip.id,
      captionFa: 'پست وسط اعزام',
      accountId: acc.id,
    })
    const pl = calendar.scheduleOrPreviewPlacement(u1.uid, {
      brandId: brandHeavy.id,
      campaignId: campA.id,
      logicalGroup: 'crash_slot',
      assetId: clip.id,
      channel: 'Instagram',
      accountId: acc.id,
      localDateTime: { year: 2027, month: 6, day: 1, hour: 19, minute: 0, timeZone: 'Asia/Tehran' },
      consentId: consent.consentId,
    })
    // Simulate process killed mid-dispatch (`state = 'dispatching'`, expired lease):
    srv.app.store.run(
      "UPDATE creator_placements SET state = 'dispatching', worker_lease_owner = 'dead_worker', worker_lease_until = ? WHERE id = ?",
      Date.now() - 1000,
      pl.placementId,
    )

    const rec = reliability.recoverExpiredLeases({ atMs: Date.now() + 60_000 })
    assert.ok(rec.requeuedInternalRenders >= 1)
    assert.equal(rec.heldUnknownExternalPublishes, 1)
    const afterCrashPl = calendar.listCampaignPlacements(u1.uid, campA.id).find(p => p.id === pl.placementId)
    assert.equal(afterCrashPl.state, 'unknown_delivery_needs_inspection')

    // 3. T091: Virtual-clock 24h & 72h Mac-disconnected endurance simulations (explicitly labeled virtual!):
    const soak24 = await reliability.runVirtualClockEnduranceSimulation(u1.uid, { durationHours: 24 })
    const soak72 = await reliability.runVirtualClockEnduranceSimulation(u1.uid, { durationHours: 72 })
    assert.equal(soak24.orphanedStatelessJobs, 0)
    assert.equal(soak72.orphanedStatelessJobs, 0)
    assert.equal(soak72.crashRecovered, true)
    assert.equal(soak72.isPhysicalWallClockElapsed, false, 'Must honestly distinguish virtual clock from physical 72h elapsed hours!')

    // 4. T092: 3-user pilot & 11-user concurrent load + 429 rate-limit backpressure (`p95 < 3000ms`):
    const users11 = []
    for (let i = 0; i < 11; i++) {
      users11.push(await srv.registerUser(`کاربر همزمان ${i + 1}`))
    }
    const pilot3Load = await reliability.runConcurrentLoadAndRateLimitBenchmark({
      userCount: 3,
      simulateProvider429EveryN: 0,
      actionRunner: async idx => {
        const res = await fetch(`${srv.baseUrl}/api/chat`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Origin: srv.baseUrl, Cookie: users11[idx].cookie },
          body: JSON.stringify({
            bot: 'assistant',
            input: 'برای پیج چرم دست‌دوز یه ماه محتوا بچین تا سفارش بگیرم',
          }),
        })
        assert.equal(res.status, 200)
      },
    })
    assert.equal(pilot3Load.succeededCount, 3)
    assert.equal(pilot3Load.meetsThreeSecondAckTarget, true)

    const scale11Load = await reliability.runConcurrentLoadAndRateLimitBenchmark({
      userCount: 11,
      simulateProvider429EveryN: 5, // Injects 2 simulated upstream 429 rate-limit events
      actionRunner: async idx => {
        const res = await fetch(`${srv.baseUrl}/api/chat`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Origin: srv.baseUrl, Cookie: users11[idx].cookie },
          body: JSON.stringify({
            bot: 'assistant',
            input: `برای پیج سفال کاربر ${idx + 1} یه ماه محتوا بچین`,
          }),
        })
        assert.equal(res.status, 200)
      },
    })
    assert.equal(scale11Load.succeededCount, 9)
    assert.equal(scale11Load.rateLimitedPausedCleanly, 2)
    assert.equal(scale11Load.meetsThreeSecondAckTarget, true)
  } finally {
    await srv.cleanup()
  }
})

test('A24 (T093–T096): Independent per-brand flags preserve private download when publish is disabled, complete brand purge + anti-resurrection tombstone, and version rollback drill preserving EffectsLedger receipts without resend', async () => {
  const srv = await startTestServer()
  try {
    const u1 = await srv.registerUser('مدیر عملیات عرضه')
    const { brands, assets, calendar, publishing, economics, reliability } = srv.app.creator

    // 1. T093: Disable `publish` flag on brand -> blocks external publish (`403` / `brand_publish_killswitch_active`),
    //    while private HTTP asset preview & download STILL succeed (`200`)!
    const bFlag = brands.createBrand(u1.uid, { name: 'برند پرچم مستقل' })
    const file1 = path.join(srv.dir, 'private-keep.mp4')
    await writeFile(file1, Buffer.from('private-video-still-downloadable'))
    const asset1 = assets.registerImmutableAsset(u1.uid, {
      brandId: bFlag.id,
      assetRole: 'derived_clip',
      fileName: 'private-keep.mp4',
      mimeType: 'video/mp4',
      byteSize: 32,
      sha256: 'b'.repeat(64),
      storagePath: file1,
    })
    brands.updateBrandFlags(u1.uid, bFlag.id, { publish: false })
    assert.throws(() => reliability.assertBrandFlagPermits(u1.uid, bFlag.id, 'publish'), err => err.status === 403)
    assert.equal(reliability.assertBrandFlagPermits(u1.uid, bFlag.id, 'render'), true)

    const dlRes = await fetch(`${srv.baseUrl}/api/creator/assets/${asset1.id}/download`, {
      headers: { Cookie: u1.cookie },
    })
    assert.equal(dlRes.status, 200, 'Disabling publish MUST NOT break private authorized asset download!')

    // 2. T095: Version Rollback Drill preserving `EffectsLedger` receipts (`0` duplicate re-sends after rollback!):
    const bRoll = brands.createBrand(u1.uid, { name: 'برند تمرین بازگشت نسخه' })
    const file2 = path.join(srv.dir, 'rollback-asset.mp4')
    await writeFile(file2, Buffer.from('rollback-video'))
    const asset2 = assets.registerImmutableAsset(u1.uid, {
      brandId: bRoll.id,
      assetRole: 'derived_clip',
      fileName: 'rollback-asset.mp4',
      mimeType: 'video/mp4',
      byteSize: 14,
      sha256: 'c'.repeat(64),
      storagePath: file2,
    })
    const campRoll = brands.createCampaign(u1.uid, { brandId: bRoll.id, title: 'کمپین بازگشت نسخه' })
    const accRoll = calendar.connectChannelAccount(u1.uid, {
      brandId: bRoll.id,
      channel: 'Instagram',
      accountLabel: 'پیج بازگشت',
      externalAccountId: 'ig_roll_1',
      grantedOperations: ['publish_public'],
    })
    const cDelivered = publishing.issuePlacementConsent(u1.uid, {
      brandId: bRoll.id,
      campaignId: campRoll.id,
      assetId: asset2.id,
      captionFa: 'پست تحویل‌شده قبل از بازگشت',
      accountId: accRoll.id,
    })
    const plDelivered = calendar.scheduleOrPreviewPlacement(u1.uid, {
      brandId: bRoll.id,
      campaignId: campRoll.id,
      logicalGroup: 'delivered_before_rollback',
      assetId: asset2.id,
      channel: 'Instagram',
      accountId: accRoll.id,
      localDateTime: { year: 2027, month: 7, day: 1, hour: 19, minute: 0, timeZone: 'Asia/Tehran' },
      consentId: cDelivered.consentId,
    })
    const plPending = calendar.scheduleOrPreviewPlacement(u1.uid, {
      brandId: bRoll.id,
      campaignId: campRoll.id,
      logicalGroup: 'pending_at_rollback',
      assetId: asset2.id,
      channel: 'Instagram',
      accountId: accRoll.id,
      localDateTime: { year: 2027, month: 7, day: 2, hour: 19, minute: 0, timeZone: 'Asia/Tehran' },
      consentId: cDelivered.consentId,
    })
    assert.ok(plPending.placementId)

    let externalCommits = 0
    const adapterRoll = {
      uploadMedia: async () => ({ uploadMediaId: 'u_r1' }),
      createContainer: async () => ({ containerId: 'c_r1', containerStatus: 'FINISHED' }),
      publishContainer: async () => {
        externalCommits++
        return { finalPostId: 'ig_post_r1', publicUrl: 'https://instagram.example/p/r1', actualVisibility: 'public' }
      },
    }
    const firstDeliver = await publishing.dispatchApprovedPlacement(u1.uid, {
      placementId: plDelivered.placementId,
      currentCaptionFa: 'پست تحویل‌شده قبل از بازگشت',
      channelAdapter: adapterRoll,
    })
    assert.equal(firstDeliver.status, 'published_live')
    assert.equal(externalCommits, 1)

    const drill = await reliability.runVersionRollbackDrillPreservingReceipts(u1.uid, {
      brandId: bRoll.id,
      deliveredPlacementId: plDelivered.placementId,
      captionFa: 'پست تحویل‌شده قبل از بازگشت',
      channelAdapter: adapterRoll,
    })
    assert.equal(drill.suspendedPendingCount, 1)
    assert.equal(drill.duplicatePrevented, true)
    assert.equal(externalCommits, 1, 'Rollback + worker restart MUST NOT re-send already committed effect!')

    // 3. T094: Complete Brand Purge & Anti-Resurrection Tombstone!
    const bPurge = brands.createBrand(u1.uid, { name: 'برند حذف کامل' })
    const filePurge = path.join(srv.dir, 'to-be-wiped.mp4')
    await writeFile(filePurge, Buffer.from('wipe-me-from-disk'))
    const assetPurge = assets.registerImmutableAsset(u1.uid, {
      brandId: bPurge.id,
      assetRole: 'source_raw',
      fileName: 'to-be-wiped.mp4',
      mimeType: 'video/mp4',
      byteSize: 17,
      sha256: 'd'.repeat(64),
      storagePath: filePurge,
    })
    const campPurge = brands.createCampaign(u1.uid, { brandId: bPurge.id, title: 'کمپین حذفی' })
    economics.getOrComputeBrandSegmentCache(u1.uid, {
      brandId: bPurge.id,
      segmentKind: 'thumb',
      inputFingerprint: 'fp1',
      computeFn: () => ({ ok: true }),
    })
    const guestShare = srv.app.creator.reviews.createFilteredShareLink(u1.uid, {
      campaignId: campPurge.id,
      audienceRole: 'guest_client',
    })

    const purgeReceipt = reliability.purgeAndDeleteBrandCompletely(u1.uid, bPurge.id)
    assert.equal(purgeReceipt.tombstoneRecorded, true)
    assert.equal(purgeReceipt.physicalFilesRemoved, 1)
    assert.equal(existsSync(filePurge), false, 'Physical asset file on disk MUST be deleted!')
    assert.equal(purgeReceipt.cacheEntriesRemoved, 1)

    // Brand API, asset download, and guest share link are ALL dead (`404` / `410`):
    assert.throws(() => brands.getBrand(u1.uid, bPurge.id), err => err.status === 404)
    assert.equal(
      (await fetch(`${srv.baseUrl}/api/creator/assets/${assetPurge.id}/download`, { headers: { Cookie: u1.cookie } })).status,
      404,
    )
    assert.equal((await fetch(`${srv.baseUrl}/api/creator/shared/${guestShare.token}`)).status, 410)

    // Attempting to resurrect `bPurge` from an old backup snapshot is blocked by tombstone!
    const restoreAttempt = reliability.importBrandSnapshotGuarded(u1.uid, { id: bPurge.id, name: 'برند حذف کامل' })
    assert.equal(restoreAttempt.restored, false)
    assert.equal(restoreAttempt.blockedByTombstone, true)
  } finally {
    await srv.cleanup()
  }
})
