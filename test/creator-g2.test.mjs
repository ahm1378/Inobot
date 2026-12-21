// Gate G2 End-to-End Acceptance Suite (`A09`, `A10`, `A11`, `A12` · `T033–T048`).
//
// Verifies:
//   - `A09` (`T033–T036`): Scoped cross-asset propagation on BOTH:
//       1) «ساعت کلاس عوض شد ولی ساعت پست رو تغییر نده» -> «ساعت ۸ شب» (updates clip, closing slide & email from 19:00 to 20:00,
//          excises stale spoken "ساعت ۷" audio segment, locks publish.time at 19:00, leaves independent educational post untouched,
//          invalidates old approvals, and fences stale rev-1 background worker!), AND
//       2) A completely fresh non-workshop scenario («برشته‌کاری قهوهٔ کوهستان»: launch time 17:00 -> 18:30 & subscription price 680k -> 750k,
//          keeping publish schedule & independent roast-guide post untouched, holding internal queued placement, and flagging external published post!).
//   - `A10` (`T037–T040`): Source vs Preview coordinate trims (`D05` vs `D06`), visual disambiguation vs focused cover-lock (`D03` vs `D04`),
//     English captions preserving original Persian audio (`D13` / `T038`), rollback («برگردون» / `T039`) with both versions playable,
//     report repurposing (`D11` vs `D12`), and two-editor optimistic concurrency (`409` / `T040`).
//   - `A11` (`T041–T044` + `D23`): Post-render technical, visual/contrast, broken-CTA, wrong-date, truncated-quote, and unverified-metric QA
//     with bounded 2-attempt repair while healthy sibling deliverables remain openable.
//   - `A12` (`T045–T048` + `D30`): 5-role RBAC (content approval != publish != spend), conflicting pinned comments escalated to owner,
//     filtered guest share links invalidated on revision bump or revoke, owner-only link (`D30`), and sponsor contract compliance verifier.

import test from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import { once } from 'node:events'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createHash, randomBytes } from 'node:crypto'
import { createApp } from '../api/server.mjs'
import { synthesizeAuthorizedTestVideo } from '../api/creator/production/multimodal-indexer.mjs'
import { verifyRenderedMediaBinary } from '../api/creator/production/video-and-podcast.mjs'
import { verifyPngFileOnDisk } from '../api/creator/production/slides-and-email.mjs'

async function startTestServer(extraOpts = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'hamrah-cr-g2-'))
  const port = 21300 + Math.floor(Math.random() * 600)
  const baseUrl = `http://127.0.0.1:${port}`
  const app = createApp(
    { DATA_DIR: dir, BASE_URL: baseUrl, MAX_USERS: '12' },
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

test('A09 (T033–T036): «ساعت کلاس عوض شد ولی ساعت پست رو تغییر نده» AND fresh coffee-roastery launch scenario propagate ONLY to dependent deliverables, excise stale spoken audio, lock publish schedule, preserve independent assets, and fence stale workers', async () => {
  const srv = await startTestServer()
  try {
    const owner = await srv.registerUser('مدرس دوره')
    const reviewer = await srv.registerUser('بازبین برند')
    const { brands, assets, reviews, propagation } = srv.app.creator

    reviews.assignCollaboratorRole(owner.uid, {
      brandId: brands.ensureDefaultBrand(owner.uid).id,
      memberUid: reviewer.uid,
      role: 'brand_reviewer',
    })

    // === PART 1: Workshop Class Scenario via real `POST /api/chat` ===
    const workshopBrand = brands.createBrand(owner.uid, {
      name: 'کارگاه عکاسی پرتره',
      priceBounds: { workshopToman: 490_000 },
    })
    reviews.assignCollaboratorRole(owner.uid, {
      brandId: workshopBrand.id,
      memberUid: reviewer.uid,
      role: 'brand_reviewer',
    })

    const video1Path = path.join(srv.dir, 'class-promo.mp4')
    await synthesizeAuthorizedTestVideo(video1Path, { durationSec: 30, width: 720, height: 1280, fps: 24 })
    const uploaded1 = await uploadMediaViaHttp(srv, owner.cookie, workshopBrand.id, video1Path)

    // Initial campaign creation (`event.time = 19:00`, `publish.time = 19:00`):
    const createTurn = await (
      await fetch(`${srv.baseUrl}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: srv.baseUrl, Cookie: owner.cookie },
        body: JSON.stringify({
          bot: 'assistant',
          brandId: workshopBrand.id,
          assetIds: [uploaded1.id],
          input: 'از این فیلم یه کلیپ ۲۰ ثانیه‌ای، پست چهاراسلایدی و ایمیل برای ثبت‌نام کلاس بساز، فعلاً منتشر نکن',
        }),
      })
    ).json()
    const campId = createTurn.campaignId
    assert.ok(campId)

    // Record that seconds `[4, 7)` of the raw video contain spoken "ساعت ۷" (`spokenEventTimeSpan`),
    // AND attach an independent evergreen educational post (`«راهنمای تمیزکردن لنز»`):
    const indSlideAsset = assets.registerImmutableAsset(owner.uid, {
      brandId: workshopBrand.id,
      assetRole: 'derived_slide',
      campaignId: campId,
      fileName: 'evergreen-lens-tip.png',
      mimeType: 'image/png',
      byteSize: 256,
      sha256: 'e'.repeat(64),
      storagePath: video1Path,
    })
    brands.updateCampaignRevision(owner.uid, campId, {
      bumpRevision: false,
      factsPatch: { spokenEventTimeSpan: { startSec: 4, endSec: 7 } },
      eventKind: 'campaign.spoken_time_indexed',
    })
    propagation.attachIndependentDeliverable(owner.uid, campId, {
      titleFa: 'پست آموزشی مستقل: ۳ نکتهٔ نگهداری لنز',
      assetId: indSlideAsset.id,
    })

    // Reviewer approves `rev 1`:
    reviews.recordApprovalDecision(owner.uid, {
      brandId: workshopBrand.id,
      campaignId: campId,
      actorUid: reviewer.uid,
      approvalScope: 'content_review',
      decision: 'approved',
    })
    assert.equal(reviews.getAuthorizationSummary(owner.uid, campId).contentApproved, true)

    const rev1Camp = brands.getCampaign(owner.uid, campId)
    const rev1ClipId = rev1Camp.latestCard.outputs.find(o => o.kind === 'video_clip').assetId
    const rev1Slide1Id = rev1Camp.latestCard.outputs.find(o => o.kind === 'carousel_slide' && o.slideNumber === 1).assetId
    const rev1Slide4Id = rev1Camp.latestCard.outputs.find(o => o.kind === 'carousel_slide' && o.slideNumber === 4).assetId
    const rev1EmailId = rev1Camp.latestCard.outputs.find(o => o.kind === 'email_newsletter').assetId

    // Exact user sentence 1: «ساعت کلاس عوض شد ولی ساعت پست رو تغییر نده» (announces change + locks publish.time!)
    const steer1Res = await (
      await fetch(`${srv.baseUrl}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: srv.baseUrl, Cookie: owner.cookie },
        body: JSON.stringify({
          bot: 'assistant',
          brandId: workshopBrand.id,
          input: 'ساعت کلاس عوض شد ولی ساعت پست رو تغییر نده',
        }),
      })
    ).json()
    assert.equal(steer1Res.campaignId, campId)
    // Prior approval MUST already be invalidated as soon as the change is announced (`T034`)!
    assert.equal(reviews.getAuthorizationSummary(owner.uid, campId).contentApproved, false)
    const rev2Camp = brands.getCampaign(owner.uid, campId)
    assert.equal(rev2Camp.status, 'awaiting_fact_value')
    assert.equal(rev2Camp.lockedRoles.includes('publish.time'), true)

    // Follow-up turn providing the new class hour: «ساعت ۸ شب» (`20:00`)
    const steer2Res = await (
      await fetch(`${srv.baseUrl}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: srv.baseUrl, Cookie: owner.cookie },
        body: JSON.stringify({
          bot: 'assistant',
          brandId: workshopBrand.id,
          input: 'ساعت ۸ شب',
        }),
      })
    ).json()
    assert.equal(steer2Res.campaignId, campId)

    const rev3Camp = brands.getCampaign(owner.uid, campId)
    assert.equal(rev3Camp.revision, 3)
    assert.equal(rev3Camp.status, 'ready_for_review')
    assert.equal(rev3Camp.facts.eventTime, '20:00')
    assert.equal(rev3Camp.facts.publishTime, '19:00', 'Locked publish schedule MUST stay 19:00 while class time became 20:00!')
    assert.equal(rev3Camp.facts.staleSpokenAudioExcised, true)

    // Open & verify updated files in `rev 3`:
    const rev3Outputs = rev3Camp.latestCard.outputs
    const rev3Clip = rev3Outputs.find(o => o.kind === 'video_clip')
    const rev3Slide4 = rev3Outputs.find(o => o.kind === 'carousel_slide' && o.slideNumber === 4)
    const rev3Email = rev3Outputs.find(o => o.kind === 'email_newsletter')
    const rev3Ind = rev3Outputs.find(o => o.logicalGroup === 'independent_educational')

    assert.notEqual(rev3Clip.assetId, rev1ClipId, 'Dependent clip must be rebuilt!')
    assert.notEqual(rev3Slide4.assetId, rev1Slide4Id, 'Closing slide with event time must be rebuilt!')
    assert.notEqual(rev3Email.assetId, rev1EmailId, 'Email with event time must be rebuilt!')
    assert.equal(rev3Ind.assetId, indSlideAsset.id, 'Independent evergreen educational post MUST remain 100% untouched!')
    assert.notEqual(rev1Slide1Id, undefined)

    // Verify new MP4 clip decodes cleanly AND stale spoken "ساعت ۷" span `[4, 7)` was excised from OTIO timeline (`T035`)!
    const clip3Bytes = Buffer.from(
      await (await fetch(`${srv.baseUrl}${rev3Clip.previewUrl}`, { headers: { Cookie: owner.cookie } })).arrayBuffer(),
    )
    const clip3Path = path.join(srv.dir, 'rev3-clip.mp4')
    await writeFile(clip3Path, clip3Bytes)
    const clip3Verify = await verifyRenderedMediaBinary(clip3Path, { expectVideo: true, expectAudio: true, minDurationSec: 19 })
    assert.equal(clip3Verify.ok, true)

    const otio3 = await (
      await fetch(`${srv.baseUrl}${rev3Clip.timelinePreviewUrl}`, { headers: { Cookie: owner.cookie } })
    ).json()
    for (const cl of otio3.tracks.find(t => t.kind === 'Video').clips) {
      const overlapsStaleSpeech = Math.max(4, cl.source_range.start_sec) < Math.min(7, cl.source_range.end_sec)
      assert.equal(overlapsStaleSpeech, false, 'Stale spoken hour [4,7) must be excised, never masked with a fake subtitle!')
    }
    const vtt3 = await (
      await fetch(`${srv.baseUrl}${rev3Clip.subtitlePreviewUrl}`, { headers: { Cookie: owner.cookie } })
    ).text()
    assert.ok(vtt3.includes('20:00'))
    assert.equal(vtt3.includes('19:00'), false)

    // Verify Slide 4 source JSON & PNG + Email Plain-Text & HTML now say `20:00`!
    const carousel3 = await (
      await fetch(`${srv.baseUrl}/api/creator/assets/${rev3Slide4.sourceModelAssetId}/preview`, {
        headers: { Cookie: owner.cookie },
      })
    ).json()
    assert.ok(carousel3.slides[3].layers[0].text.includes('20:00'))
    assert.equal(carousel3.slides[3].layers[0].text.includes('19:00'), false)

    const slide4PngPath = path.join(srv.dir, 'rev3-slide4.png')
    await writeFile(
      slide4PngPath,
      Buffer.from(
        await (await fetch(`${srv.baseUrl}${rev3Slide4.previewUrl}`, { headers: { Cookie: owner.cookie } })).arrayBuffer(),
      ),
    )
    assert.equal((await verifyPngFileOnDisk(slide4PngPath, { expectedWidth: 1080, expectedHeight: 1350 })).ok, true)

    const email3Txt = await (
      await fetch(`${srv.baseUrl}${rev3Email.plainTextDownloadUrl}`, { headers: { Cookie: owner.cookie } })
    ).text()
    const email3Html = await (
      await fetch(`${srv.baseUrl}${rev3Email.previewUrl}`, { headers: { Cookie: owner.cookie } })
    ).text()
    assert.ok(email3Txt.includes('ساعت 20:00'))
    assert.equal(email3Txt.includes('ساعت 19:00'), false)
    assert.ok(email3Html.includes('<bdi dir="ltr">20:00</bdi>'))

    // Stale background worker trained on `workerBaseRevision: 1` returning late MUST be fenced (`409` · `A09` / `T034`):
    assert.throws(
      () =>
        propagation.submitWorkerRenderResult(owner.uid, {
          campaignId: campId,
          workerBaseRevision: 1,
          workerId: 'slow_transcoder_worker_1',
          outputPayload: { kind: 'video_clip', staleTime: '19:00' },
        }),
      err => err.status === 409,
    )

    // === PART 2: Completely Fresh Non-Workshop Domain — Specialty Coffee Roastery (`برشته‌کاری قهوه کوهستان`) ===
    const coffeeBrand = brands.createBrand(owner.uid, {
      name: 'برشته‌کاری قهوه کوهستان',
      tone: 'craft_specialty',
      priceBounds: { workshopToman: 680_000 },
    })
    const coffeeVideoPath = path.join(srv.dir, 'coffee-roast-launch.mp4')
    await synthesizeAuthorizedTestVideo(coffeeVideoPath, { durationSec: 20, width: 720, height: 1280, fps: 24, sineFreqHz: 392 })
    const coffeeVideo = await uploadMediaViaHttp(srv, owner.cookie, coffeeBrand.id, coffeeVideoPath)

    const coffeeCreate = await (
      await fetch(`${srv.baseUrl}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: srv.baseUrl, Cookie: owner.cookie },
        body: JSON.stringify({
          bot: 'assistant',
          brandId: coffeeBrand.id,
          assetIds: [coffeeVideo.id],
          input: 'از این ویدیو کلیپ، کاروسل چهاراسلایدی و خبرنامه ایمیل برای رونمایی بسته قهوه بساز، جایی نذار',
        }),
      })
    ).json()
    const coffeeCampId = coffeeCreate.campaignId
    brands.updateCampaignRevision(owner.uid, coffeeCampId, {
      bumpRevision: false,
      factsPatch: { 'event.time': '17:00', eventTime: '17:00', 'publish.time': '17:00', publishTime: '17:00' },
      eventKind: 'campaign.coffee_hours_set',
    })

    const roastGuideAsset = assets.registerImmutableAsset(owner.uid, {
      brandId: coffeeBrand.id,
      assetRole: 'derived_slide',
      campaignId: coffeeCampId,
      fileName: 'evergreen-v60-brew-ratio.png',
      mimeType: 'image/png',
      byteSize: 256,
      sha256: 'f'.repeat(64),
      storagePath: coffeeVideoPath,
    })
    propagation.attachIndependentDeliverable(owner.uid, coffeeCampId, {
      titleFa: 'راهنمای همیشگی نسبت دم‌آوری V60',
      assetId: roastGuideAsset.id,
    })

    // Seed `creator_placements` with 1 internal queued item & 1 already-published external post to verify `T036` & `D18`!
    srv.app.store.db.exec(`
      CREATE TABLE IF NOT EXISTS creator_placements (
        id TEXT PRIMARY KEY,
        owner_uid TEXT NOT NULL,
        brand_id TEXT NOT NULL,
        campaign_id TEXT NOT NULL,
        logical_group TEXT NOT NULL,
        channel TEXT NOT NULL,
        state TEXT NOT NULL,
        external_id TEXT,
        public_url TEXT,
        updated_at INTEGER NOT NULL
      ) STRICT;
    `)
    srv.app.store.run(
      `INSERT INTO creator_placements(id, owner_uid, brand_id, campaign_id, logical_group, channel, state, external_id, public_url, updated_at)
       VALUES (?, ?, ?, ?, 'video_clip', 'instagram', 'queued_local', NULL, NULL, ?),
              (?, ?, ?, ?, 'carousel_slides', 'telegram', 'published_live', 'tg_msg_88', 'https://t.me/koohestan/88', ?)`,
      'pl_queued_1',
      owner.uid,
      coffeeBrand.id,
      coffeeCampId,
      Date.now(),
      'pl_live_2',
      owner.uid,
      coffeeBrand.id,
      coffeeCampId,
      Date.now(),
    )

    // Single-turn multi-fact update in fresh domain: launch hour 17:00 -> 18:30 AND subscription price 680k -> 750k, publish schedule locked!
    const coffeeSteer = await (
      await fetch(`${srv.baseUrl}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: srv.baseUrl, Cookie: owner.cookie },
        body: JSON.stringify({
          bot: 'assistant',
          brandId: coffeeBrand.id,
          input: 'زمان رونمایی تغییر کرد به ۱۸:۳۰ و بهای بسته شد ۷۵۰ هزار تومان، ولی زمان انتشار پست رو دست نزن',
        }),
      })
    ).json()
    assert.equal(coffeeSteer.campaignId, coffeeCampId)

    const coffeeUpdated = brands.getCampaign(owner.uid, coffeeCampId)
    assert.equal(coffeeUpdated.facts.eventTime, '18:30')
    assert.equal(coffeeUpdated.facts.priceToman, 750_000)
    assert.equal(coffeeUpdated.facts.publishTime, '17:00', 'Coffee post publish schedule MUST remain 17:00!')

    const coffeeEmail = coffeeUpdated.latestCard.outputs.find(o => o.kind === 'email_newsletter')
    const coffeeEmailTxt = await (
      await fetch(`${srv.baseUrl}${coffeeEmail.plainTextDownloadUrl}`, { headers: { Cookie: owner.cookie } })
    ).text()
    assert.ok(coffeeEmailTxt.includes('18:30'))
    assert.ok(coffeeEmailTxt.includes('۷۵۰٬۰۰۰'))
    assert.equal(
      coffeeUpdated.latestCard.outputs.find(o => o.logicalGroup === 'independent_educational').assetId,
      roastGuideAsset.id,
    )

    // Internal queued placement was held (`held_stale_revision`), and live Telegram post created 2 manual reconciliation items (`event.time` + `offer.price`)!
    const queuedRow = srv.app.store.get('SELECT state FROM creator_placements WHERE id = ?', 'pl_queued_1')
    assert.equal(queuedRow.state, 'held_stale_revision')
    const recons = propagation.listReconciliations(owner.uid, coffeeCampId)
    assert.equal(recons.length, 2)
    assert.ok(recons.some(r => r.semanticRole === 'event.time' && r.beforeValue === '17:00' && r.afterValue === '18:30'))
    assert.ok(recons.some(r => r.semanticRole === 'offer.price' && r.afterValue === '750000'))
  } finally {
    await srv.cleanup()
  }
})

test('A10 (T037–T040) + D03/D04, D05/D06, D11/D12, D13: Source vs Preview trims, visual disambiguation vs cover preservation, English captions keeping Persian audio, rollback («برگردون»), and concurrent 409 lock', async () => {
  const srv = await startTestServer()
  try {
    const u1 = await srv.registerUser('تدوینگر')
    const { brands, editing } = srv.app.creator
    const brand = brands.createBrand(u1.uid, { name: 'استودیو تدوین' })

    const masterPath = path.join(srv.dir, 'master-32s.mp4')
    await synthesizeAuthorizedTestVideo(masterPath, { durationSec: 32, width: 720, height: 1280, fps: 24 })
    const masterShaBefore = createHash('sha256').update(await readFile(masterPath)).digest('hex')
    const uploaded = await uploadMediaViaHttp(srv, u1.cookie, brand.id, masterPath)

    // Create 32s clip campaign, then trim first 8s (`[8, 32)` of master = `[0, 24)` of preview):
    const createRes = await (
      await fetch(`${srv.baseUrl}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: srv.baseUrl, Cookie: u1.cookie },
        body: JSON.stringify({
          bot: 'assistant',
          brandId: brand.id,
          assetIds: [uploaded.id],
          input: 'از این فیلم یه کلیپ ۳۲ ثانیه‌ای بساز، منتشر نکن',
        }),
      })
    ).json()
    const campId = createRes.campaignId

    // Trim first 8 seconds («۸ ثانیه اول رو بردار»):
    await fetch(`${srv.baseUrl}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: srv.baseUrl, Cookie: u1.cookie },
      body: JSON.stringify({
        bot: 'assistant',
        brandId: brand.id,
        input: '۸ ثانیه اول رو بردار، جلدش خوبه',
      }),
    })
    const after8sCamp = brands.getCampaign(u1.uid, campId)
    const clipAfter8s = after8sCamp.latestCard.outputs.find(o => o.kind === 'video_clip')
    assert.ok(clipAfter8s.durationSec >= 23.5 && clipAfter8s.durationSec <= 24.5)
    const preservedPosterId = clipAfter8s.posterAssetId

    // === D05: «از فیلم اصلی، 00:12 تا 00:15 هم بره» -> maps to preview `[4, 7)`, leaving `[8,12) + [15,32)` = 21s! ===
    const d05Res = await (
      await fetch(`${srv.baseUrl}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: srv.baseUrl, Cookie: u1.cookie },
        body: JSON.stringify({
          bot: 'assistant',
          brandId: brand.id,
          input: 'از فیلم اصلی، 00:12 تا 00:15 هم بره، کاورش بمونه',
        }),
      })
    ).json()
    assert.ok(d05Res.outputFa.includes('ثانیهٔ 4 تا 7'), `Expected mapped preview 4..7 in response, got: ${d05Res.outputFa}`)
    const d05Camp = brands.getCampaign(u1.uid, campId)
    const d05Clip = d05Camp.latestCard.outputs.find(o => o.kind === 'video_clip')
    assert.ok(d05Clip.durationSec >= 20.5 && d05Clip.durationSec <= 21.5)
    assert.equal(d05Clip.posterAssetId, preservedPosterId, 'D03: Cover must stay identical when locked!')
    assert.equal(d05Clip.sourceRangeFa, '8s–12s + 15s–32s')

    // === T039 (`«برگردون»`): Rollback restores the 24s version while BOTH 21s and 24s MP4 files still open over HTTP! ===
    await fetch(`${srv.baseUrl}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: srv.baseUrl, Cookie: u1.cookie },
      body: JSON.stringify({
        bot: 'assistant',
        brandId: brand.id,
        input: 'برگردون',
      }),
    })
    const rolledBackCamp = brands.getCampaign(u1.uid, campId)
    const restoredClip = rolledBackCamp.latestCard.outputs.find(o => o.kind === 'video_clip')
    assert.equal(restoredClip.assetId, clipAfter8s.assetId)
    // Both before (`clipAfter8s`) and after (`d05Clip`) MP4 URLs remain independently playable (`200`):
    assert.equal((await fetch(`${srv.baseUrl}${clipAfter8s.previewUrl}`, { headers: { Cookie: u1.cookie } })).status, 200)
    assert.equal((await fetch(`${srv.baseUrl}${d05Clip.previewUrl}`, { headers: { Cookie: u1.cookie } })).status, 200)

    // === D06: Now on the restored 24s cut (`[8,32)`), «از همین پیش‌نمایش، 00:12 تا 00:15 هم بره» -> excises master `[20,23)`! ===
    await fetch(`${srv.baseUrl}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: srv.baseUrl, Cookie: u1.cookie },
      body: JSON.stringify({
        bot: 'assistant',
        brandId: brand.id,
        input: 'از همین پیش‌نمایش، 00:12 تا 00:15 هم بره',
      }),
    })
    const d06Camp = brands.getCampaign(u1.uid, campId)
    const d06Clip = d06Camp.latestCard.outputs.find(o => o.kind === 'video_clip')
    assert.equal(d06Clip.sourceRangeFa, '8s–20s + 23s–32s')

    // Master source file on disk is 100% untouched:
    const masterShaAfter = createHash('sha256').update(await readFile(masterPath)).digest('hex')
    assert.equal(masterShaAfter, masterShaBefore)

    // === T038 & D13: «Just the captions in English, please» updates VTT to English while keeping MP4 audio/video & Persian title untouched! ===
    const mp4BeforeEn = d06Clip.assetId
    const titleBeforeEn = d06Camp.title
    await fetch(`${srv.baseUrl}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: srv.baseUrl, Cookie: u1.cookie },
      body: JSON.stringify({
        bot: 'assistant',
        brandId: brand.id,
        input: 'Just the captions in English, please',
      }),
    })
    const enCamp = brands.getCampaign(u1.uid, campId)
    const enClip = enCamp.latestCard.outputs.find(o => o.kind === 'video_clip')
    assert.equal(enClip.assetId, mp4BeforeEn, 'MP4 video+Persian voice binary MUST NOT be dubbed or altered!')
    assert.equal(enCamp.title, titleBeforeEn, 'Persian campaign title MUST NOT be translated!')
    assert.equal(enClip.captionLanguage, 'en')
    const enVtt = await (
      await fetch(`${srv.baseUrl}${enClip.subtitlePreviewUrl}`, { headers: { Cookie: u1.cookie } })
    ).text()
    assert.ok(enVtt.includes('Practical insight #1'))

    // === D04: Ambiguous visual reference («همونی که نورش کمه») when both clip_2 and cover_2 are low-light and no active focus ===
    const ambigTarget = editing.resolveEditTarget(
      [
        { assetId: 'clip_2', kind: 'video_clip', titleFa: 'کلیپ دوم', visualTrait: 'low_light', previewUrl: '/p1' },
        { assetId: 'cover_2', kind: 'carousel_slide', titleFa: 'کاور دوم', visualTrait: 'low_light', previewUrl: '/p2' },
      ],
      { rawInput: 'همونی که نورش کمه', focusedAssetId: null },
    )
    assert.equal(ambigTarget.needsVisualDisambiguation, true)
    assert.equal(ambigTarget.choices.length, 2)

    // === D11 vs D12: Same 3-point report -> Instagram 3 cited slides vs LinkedIn 1st-person text (0 slides, 0 fake memories) ===
    const findings = [
      { findingFa: 'نرخ تکمیل ویدئوهای زیر ۳۰ ثانیه بالاتر بود', metricValue: '۶۸٪', sourceCitationFa: 'گزارش فصل بهار جدول ۲' },
      { findingFa: 'ارسال یادآور ۲ ساعت قبل، حضور زنده را افزایش داد', metricValue: '+۲۴٪', sourceCitationFa: 'گزارش حضور وبینار ص ۵' },
      { findingFa: 'صفحه فرود ساده نرخ ثبت‌نام بالاتری داشت', metricValue: '۵٫۴٪', sourceCitationFa: 'آزمون صفحه فرود مهر' },
    ]
    const igSlides = editing.transformReportToChannelFormat({ format: 'instagram_slides', documentedFindings: findings })
    const liText = editing.transformReportToChannelFormat({ format: 'linkedin_first_person_text', documentedFindings: findings })
    assert.equal(igSlides.slidesGenerated, 3)
    assert.ok(igSlides.slides[0].footerCitationFa.includes('جدول ۲'))
    assert.equal(liText.slidesGenerated, 0)
    assert.equal(liText.fabricatedPersonalMemories, 0)
    assert.equal(liText.citationsCount, 3)

    // === T040: Two simultaneous editors steering against the same `baseRevision` -> second gets 409 Conflict! ===
    const baseRev = brands.getCampaign(u1.uid, campId).revision
    const editA = await fetch(`${srv.baseUrl}/api/creator/campaigns/${campId}/steer`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: srv.baseUrl, Cookie: u1.cookie },
      body: JSON.stringify({ baseRevision: baseRev, instruction: 'قیمت شد ۵۵۰ هزار تومان' }),
    })
    assert.equal(editA.status, 200)

    const editB = await fetch(`${srv.baseUrl}/api/creator/campaigns/${campId}/steer`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: srv.baseUrl, Cookie: u1.cookie },
      body: JSON.stringify({ baseRevision: baseRev, instruction: 'قیمت شد ۶۱۰ هزار تومان' }),
    })
    assert.equal(editB.status, 409, 'Stale baseRevision from second concurrent editor MUST fail with 409!')
  } finally {
    await srv.cleanup()
  }
})

test('A11 (T041–T044) + D23: Post-render QA blocks wrong date, broken CTA, incomplete quote, silent/corrupt video, and unverified sales claim while repairing low-contrast subtitle within <=2 retries and keeping healthy outputs deliverable', async () => {
  const srv = await startTestServer()
  try {
    const u1 = await srv.registerUser('مسئول کنترل کیفیت')
    const { brands, production, editing } = srv.app.creator
    const brand = brands.createBrand(u1.uid, { name: 'برند آزمون کیفیت' })
    const camp = brands.createCampaign(u1.uid, { brandId: brand.id, title: 'کمپین کنترل کیفیت' })

    const validVideoPath = path.join(srv.dir, 'valid-qa-clip.mp4')
    await synthesizeAuthorizedTestVideo(validVideoPath, { durationSec: 6, width: 720, height: 1280, fps: 24 })

    const carousel = await production.slidesEmail.renderCarouselSlides(u1.uid, {
      brand,
      campaign: camp,
      slideCount: 2,
      eventFacts: { eventDateFa: 'پنجشنبه ۸ بهمن ۱۴۰۵', eventTime: '20:00', priceToman: 490_000 },
    })
    const healthySlidePath = carousel.slideAssets[0].asset.storagePath

    const qaResult = await editing.verifyDeliverablesWithBoundedRepair(u1.uid, {
      authoritativeFacts: {
        eventDateFa: 'پنجشنبه ۸ بهمن ۱۴۰۵',
        priceToman: 490_000,
        evidencedMetrics: ['clicks'], // D23: Chart only has clicks, NOT sales!
      },
      maxRepairAttempts: 2,
      candidates: [
        // 1. Completely healthy slide -> passes immediately!
        {
          id: 'healthy_slide_1',
          kind: 'carousel_slide',
          filePath: healthySlidePath,
          visualDateFa: 'پنجشنبه ۸ بهمن ۱۴۰۵',
          ctaUrl: 'https://example.org/register',
        },
        // 2. Video clip with low-contrast subtitle (`#F3F4F6` on `#FFFFFF`), repaired on attempt 1!
        {
          id: 'repairable_low_contrast_clip',
          kind: 'video_clip',
          filePath: validVideoPath,
          subtitleFgHex: '#F3F4F6',
          subtitleBgHex: '#FFFFFF',
          ctaUrl: 'https://example.org/register',
          repairFn: async item => ({ ...item, subtitleFgHex: '#FFFFFF', subtitleBgHex: '#111827' }),
        },
        // 3. Slide with wrong date on visual + broken CTA (`A11`) -> blocked!
        {
          id: 'defective_wrong_date_and_cta',
          kind: 'carousel_slide',
          filePath: healthySlidePath,
          visualDateFa: 'جمعه ۱۶ اسفند ۱۴۰۵',
          ctaUrl: 'https://broken.invalid/404',
        },
        // 4. Clip with dropped negation caveat / truncated quote + unrepairable after 2 retries (`T044`) -> capped & blocked!
        {
          id: 'defective_truncated_quote_clip',
          kind: 'video_clip',
          filePath: validVideoPath,
          precedingCaveatDropped: true,
          lastGoodFallbackId: 'clip_rev1_safe',
          repairFn: async item => item, // Fails even after 2 bounded repair tries
        },
        // 5. D23: Headline claiming `'sales'` growth from a `'clicks'`-only chart -> blocked!
        {
          id: 'defective_d23_sales_claim',
          kind: 'email_newsletter',
          claimedMetric: 'sales',
          ctaUrl: 'https://example.org/report',
        },
      ],
    })

    assert.equal(qaResult.allPassed, false)
    assert.deepEqual(
      qaResult.passedDeliverables.map(d => d.id),
      ['healthy_slide_1', 'repairable_low_contrast_clip'],
    )
    assert.equal(
      qaResult.passedDeliverables.find(d => d.id === 'repairable_low_contrast_clip').repairAttemptsUsed,
      1,
    )

    assert.equal(qaResult.blockedDeliverables.length, 3)
    const wrongDateItem = qaResult.blockedDeliverables.find(d => d.id === 'defective_wrong_date_and_cta')
    assert.ok(wrongDateItem.defects.some(x => x.code === 'wrong_date_on_visual'))
    assert.ok(wrongDateItem.defects.some(x => x.code === 'invalid_cta_url'))

    const quoteItem = qaResult.blockedDeliverables.find(d => d.id === 'defective_truncated_quote_clip')
    assert.equal(quoteItem.repairAttemptsUsed, 2, 'Repair retries must stop at maxRepairAttempts = 2!')
    assert.equal(quoteItem.repairCapReached, true)
    assert.equal(quoteItem.lastGoodFallbackId, 'clip_rev1_safe')

    const d23Item = qaResult.blockedDeliverables.find(d => d.id === 'defective_d23_sales_claim')
    assert.ok(d23Item.defects.some(x => x.code === 'unverified_metric_claim'))
  } finally {
    await srv.cleanup()
  }
})

test('A12 (T045–T048) + D30: 5-role RBAC separation, conflicting pinned reviewer comments escalated to owner, filtered guest link invalidated on revision change or revoke, owner-only link (D30), and sponsor contract compliance', async () => {
  const srv = await startTestServer()
  try {
    const owner = await srv.registerUser('مدیر آژانس')
    const revA = await srv.registerUser('بازبین اول')
    const revB = await srv.registerUser('بازبین دوم')
    const pubUser = await srv.registerUser('مسئول انتشار')
    const outsider = await srv.registerUser('کاربر غریبه')

    const { brands, reviews } = srv.app.creator
    const brand = brands.createBrand(owner.uid, { name: 'آژانس خلاق سپیدار' })
    const otherSecretBrand = brands.createBrand(owner.uid, { name: 'برند محرمانه دیگر TOP_SECRET_BRAND' })
    assert.ok(otherSecretBrand.id)

    reviews.assignCollaboratorRole(owner.uid, { brandId: brand.id, memberUid: revA.uid, role: 'brand_reviewer' })
    reviews.assignCollaboratorRole(owner.uid, { brandId: brand.id, memberUid: revB.uid, role: 'brand_reviewer' })
    reviews.assignCollaboratorRole(owner.uid, { brandId: brand.id, memberUid: pubUser.uid, role: 'publisher' })

    const rawPath = path.join(srv.dir, 'agency-clip.mp4')
    await synthesizeAuthorizedTestVideo(rawPath, { durationSec: 10, width: 720, height: 1280, fps: 24 })
    const uploaded = await uploadMediaViaHttp(srv, owner.cookie, brand.id, rawPath)

    const chatTurn = await (
      await fetch(`${srv.baseUrl}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: srv.baseUrl, Cookie: owner.cookie },
        body: JSON.stringify({
          bot: 'assistant',
          brandId: brand.id,
          assetIds: [uploaded.id],
          input: 'از این ویدیو کلیپ و پست چهاراسلایدی بساز، منتشر نکن',
        }),
      })
    ).json()
    const campId = chatTurn.campaignId
    const camp = brands.getCampaign(owner.uid, campId)
    const slide4 = camp.latestCard.outputs.find(o => o.kind === 'carousel_slide' && o.slideNumber === 4)

    // 1. T045: `brand_reviewer` can approve `content_review`, CANNOT authorize `external_publish` or `paid_spend`!
    const contentOk = reviews.recordApprovalDecision(owner.uid, {
      brandId: brand.id,
      campaignId: campId,
      actorUid: revA.uid,
      approvalScope: 'content_review',
      decision: 'approved',
    })
    assert.equal(contentOk.grantsExternalPublish, false)
    assert.equal(contentOk.grantsPaidSpend, false)

    assert.throws(
      () =>
        reviews.recordApprovalDecision(owner.uid, {
          brandId: brand.id,
          campaignId: campId,
          actorUid: revA.uid,
          approvalScope: 'external_publish',
        }),
      err => err.status === 403,
    )
    assert.throws(
      () =>
        reviews.recordApprovalDecision(owner.uid, {
          brandId: brand.id,
          campaignId: campId,
          actorUid: pubUser.uid,
          approvalScope: 'paid_spend',
        }),
      err => err.status === 403,
    )

    // 2. T046: Two reviewers leave conflicting comments on `slide:4:headline` -> escalates to decision owner & blocks publish!
    reviews.recordApprovalDecision(owner.uid, {
      brandId: brand.id,
      campaignId: campId,
      actorUid: pubUser.uid,
      approvalScope: 'external_publish',
    })
    assert.equal(reviews.getAuthorizationSummary(owner.uid, campId).publishAuthorized, true)

    reviews.addPinnedReviewComment(owner.uid, {
      brandId: brand.id,
      campaignId: campId,
      assetId: slide4.assetId,
      targetAnchor: 'slide:4:headline',
      authorUid: revA.uid,
      stance: 'change_requested',
      commentFa: 'تیتر خیلی رسمی است؛ کوتاه و خودمانی شود.',
    })
    const conflictComment = reviews.addPinnedReviewComment(owner.uid, {
      brandId: brand.id,
      campaignId: campId,
      assetId: slide4.assetId,
      targetAnchor: 'slide:4:headline',
      authorUid: revB.uid,
      stance: 'keep_as_is',
      commentFa: 'نه، تیتر رسمی فعلی دقیقاً مطابق استاندارد برند است و تغییر نکند.',
    })
    assert.equal(conflictComment.conflictState, 'escalated_to_owner')
    assert.equal(reviews.getAuthorizationSummary(owner.uid, campId).publishAuthorized, false, 'Open reviewer conflict MUST hold publish!')

    // Non-owner reviewer CANNOT resolve the escalated conflict (`403`):
    assert.throws(
      () =>
        reviews.resolveCommentConflict(owner.uid, {
          brandId: brand.id,
          campaignId: campId,
          targetAnchor: 'slide:4:headline',
          actorUid: revA.uid,
          resolutionNoteFa: 'حرف من اجرا شود',
        }),
      err => err.status === 403,
    )
    // Decision owner resolves conflict -> publish authorization unblocked:
    reviews.resolveCommentConflict(owner.uid, {
      brandId: brand.id,
      campaignId: campId,
      targetAnchor: 'slide:4:headline',
      actorUid: owner.uid,
      resolutionNoteFa: 'تیتر رسمی فعلی حفظ شود.',
    })
    assert.equal(reviews.getAuthorizationSummary(owner.uid, campId).publishAuthorized, true)

    // 3. T047: Filtered Guest Preview Link (`GET /api/creator/shared/:token`) without login hides raw files, chat, and other brands!
    const guestLinkRes = await (
      await fetch(`${srv.baseUrl}/api/creator/campaigns/${campId}/share`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: srv.baseUrl, Cookie: owner.cookie },
        body: JSON.stringify({ audienceRole: 'guest_client' }),
      })
    ).json()
    const guestToken = guestLinkRes.shareLink.token

    const guestViewRes = await fetch(`${srv.baseUrl}/api/creator/shared/${guestToken}`)
    assert.equal(guestViewRes.status, 200)
    const guestBody = await guestViewRes.json()
    assert.equal(guestBody.shared.includesInternalChat, false)
    assert.equal(guestBody.shared.includesRawMasterFiles, false)
    assert.equal(guestBody.shared.includesOtherBrands, false)
    assert.equal(JSON.stringify(guestBody).includes('TOP_SECRET_BRAND'), false)
    assert.equal(JSON.stringify(guestBody).includes(srv.dir), false, 'Disk paths must NEVER leak in guest share payload!')

    // 4. D30: «صبر کن، فقط واسه خودم لینک بده» (`audienceRole: 'owner_only'`) immediately revokes guest link & rejects User 2!
    const ownerOnlyRes = await (
      await fetch(`${srv.baseUrl}/api/creator/campaigns/${campId}/share`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: srv.baseUrl, Cookie: owner.cookie },
        body: JSON.stringify({ audienceRole: 'owner_only' }),
      })
    ).json()
    const ownerToken = ownerOnlyRes.shareLink.token

    // Prior guest link is now 410 Gone:
    assert.equal((await fetch(`${srv.baseUrl}/api/creator/shared/${guestToken}`)).status, 410)
    // Owner-only link rejects unauthenticated & second user (`403`), succeeds for owner (`200`):
    assert.equal((await fetch(`${srv.baseUrl}/api/creator/shared/${ownerToken}`)).status, 403)
    assert.equal(
      (await fetch(`${srv.baseUrl}/api/creator/shared/${ownerToken}`, { headers: { Cookie: outsider.cookie } })).status,
      403,
    )
    assert.equal(
      (await fetch(`${srv.baseUrl}/api/creator/shared/${ownerToken}`, { headers: { Cookie: owner.cookie } })).status,
      200,
    )

    // Create a second guest link and verify revision change ALSO invalidates it (`A12`):
    const guestLink2 = (
      await (
        await fetch(`${srv.baseUrl}/api/creator/campaigns/${campId}/share`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Origin: srv.baseUrl, Cookie: owner.cookie },
          body: JSON.stringify({ audienceRole: 'guest_client' }),
        })
      ).json()
    ).shareLink.token
    assert.equal((await fetch(`${srv.baseUrl}/api/creator/shared/${guestLink2}`)).status, 200)

    await fetch(`${srv.baseUrl}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: srv.baseUrl, Cookie: owner.cookie },
      body: JSON.stringify({ bot: 'assistant', brandId: brand.id, input: 'قیمت شد ۶۲۰ هزار تومان' }),
    })
    assert.equal((await fetch(`${srv.baseUrl}/api/creator/shared/${guestLink2}`)).status, 410)

    // 5. T048: Sponsor contractual deliverable pack check:
    const badSponsor = reviews.verifySponsorDeliverablePack(owner.uid, {
      campaignId: campId,
      sponsorContract: {
        sponsorName: 'نورپرداز پلاس',
        requiredDeliverableKinds: ['video_clip', 'carousel_slide'],
        requiredDisclosureTag: '#اسپانسر',
        forbiddenCompetitorNames: ['فلاش‌مارکت'],
        requiredLandingUrlPrefix: 'https://noorplus.example/',
      },
      captionAndEmailTextFa: 'معرفی تجهیزات بدون تگ افشا و با نام فلاش‌مارکت',
      ctaUrl: 'https://wrong.example/',
    })
    assert.equal(badSponsor.compliant, false)
    assert.equal(badSponsor.violations.length, 3)

    const goodSponsor = reviews.verifySponsorDeliverablePack(owner.uid, {
      campaignId: campId,
      sponsorContract: {
        sponsorName: 'نورپرداز پلاس',
        requiredDeliverableKinds: ['video_clip', 'carousel_slide'],
        requiredDisclosureTag: '#اسپانسر',
        forbiddenCompetitorNames: ['فلاش‌مارکت'],
        requiredLandingUrlPrefix: 'https://noorplus.example/',
      },
      captionAndEmailTextFa: 'تست عملی نور ثابت در کارگاه #اسپانسر',
      ctaUrl: 'https://noorplus.example/offer',
    })
    assert.equal(goodSponsor.compliant, true)
    assert.equal(goodSponsor.verifiedAssetManifest.length, 5)
  } finally {
    await srv.cleanup()
  }
})
