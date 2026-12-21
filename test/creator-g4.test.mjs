// Gate G4 End-to-End Acceptance Suite (`A17`, `A18`, `A19`, `A20` · `T065–T080` + `M01`, `M02`, `M03`, `M05`, `M07` Round 1 & 2 + `D01/D02`, `D19`, `D24–D26`).
//
// Feeds the actual `docs/specs/003-creator-marketing/fixtures/*.csv` files through HTTP uploads + `POST /api/chat`
// (without feeding any reference answers from `cases.md`!), verifying algebraic multi-round recalculation,
// zero double-counting, zero PII leaks, zero live publishes, and zero ad spend mutations.

import test from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import { existsSync } from 'node:fs'
import { once } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createHash, randomBytes } from 'node:crypto'
import { createApp } from '../api/server.mjs'

const FIXTURES_DIR = existsSync(path.resolve('docs/specs/003-creator-marketing/fixtures'))
  ? path.resolve('docs/specs/003-creator-marketing/fixtures')
  : path.resolve('api/creator/growth/fixtures')

async function startTestServer(extraOpts = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'hamrah-cr-g4-'))
  const port = 22800 + Math.floor(Math.random() * 600)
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

async function uploadCsvFixtureViaHttp(srv, cookie, brandId, csvFileName) {
  const filePath = path.join(FIXTURES_DIR, csvFileName)
  const bytes = await readFile(filePath)
  const sha = createHash('sha256').update(bytes).digest('hex')

  const startRes = await fetch(`${srv.baseUrl}/api/creator/uploads`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: srv.baseUrl, Cookie: cookie },
    body: JSON.stringify({
      brandId,
      fileName: csvFileName,
      mimeType: 'text/csv',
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

test('A17 (T065–T068): SEO self-cannibalization & evidence-gap check, editable article + mobile landing page matching offer facts, synthetic zero-PII conversion test, and CMS draft-only staging', async () => {
  const srv = await startTestServer()
  try {
    const u1 = await srv.registerUser('نویسنده سئو')
    const { brands, seoLifecycle } = srv.app.creator
    const brand = brands.createBrand(u1.uid, { name: 'آکادمی نور طبیعی' })
    const camp = brands.createCampaign(u1.uid, { brandId: brand.id, title: 'صفحه فرود کارگاه عکاسی موبایل' })

    // 1. T065: Self-cannibalization & external claim evidence gap check:
    const seoAudit = seoLifecycle.analyzeSearchIntentAndEvidenceGaps({
      targetTopicFa: 'نورپردازی عکاسی با موبایل',
      existingArticles: [{ slug: 'mobile-lighting-101', titleFa: 'مبانی نور موبایل', primaryKeywordFa: 'عکاسی با موبایل' }],
      customerQuestionsFa: [
        { questionFa: 'آیا با گوشی معمولی هم می‌شود شرکت کرد؟', answerFa: 'بله، تمام تمرین‌ها با دوربین استاندارد موبایل است.' },
        { questionFa: 'ضبط جلسه تا چند روز فعال می‌ماند؟', answerFa: 'تا ۳۰ روز پس از برگزاری قابل مشاهده است.' },
        { questionFa: 'ظرفیت کارگاه چند نفر است؟', answerFa: 'حداکثر ۲۵ نفر برای امکان رفع اشکال فردی.' },
      ],
      externalClaims: [
        { claimFa: 'گزارش رسمی امسال', sourceUrl: 'https://research.example/2026', observedDateIso: '2026-12-01' },
        { claimFa: 'ادعای بدون منبع بیرونی', sourceUrl: '', observedDateIso: '' },
      ],
    })
    assert.equal(seoAudit.hasSelfCannibalizationRisk, true)
    assert.equal(seoAudit.recommendedStrategy, 'differentiate_angle_or_update_existing_canonical')
    assert.equal(seoAudit.evidenceGaps.length, 1)
    assert.equal(seoAudit.canAssertExternalClaimsAsFact, false)

    // 2. T066: Build editable article + responsive RTL mobile landing page & open via HTTP!
    const built = await seoLifecycle.buildLandingPageAndArticle(u1.uid, {
      brand,
      campaign: camp,
      offerSpec: {
        titleFa: 'کارگاه فشرده عکاسی با موبایل',
        priceToman: 490_000,
        capacitySeats: 25,
        conditionsFa: 'دسترسی ۳۰ روزه به ضبط و رفع اشکال',
        ctaFa: 'رزرو جایگاه کارگاه',
        ctaUrl: 'https://example.org/mobile-workshop',
      },
      customerQuestionsFa: [
        { questionFa: 'آیا با گوشی معمولی هم می‌شود شرکت کرد؟', answerFa: 'بله، تمام تمرین‌ها با دوربین استاندارد موبایل است.' },
        { questionFa: 'ضبط جلسه تا چند روز فعال می‌ماند؟', answerFa: 'تا ۳۰ روز پس از برگزاری قابل مشاهده است.' },
        { questionFa: 'ظرفیت کارگاه چند نفر است؟', answerFa: 'حداکثر ۲۵ نفر برای امکان رفع اشکال فردی.' },
      ],
    })
    assert.equal(built.publishedToProductionSite, false)

    const landingHttp = await (
      await fetch(`${srv.baseUrl}/api/creator/assets/${built.landingAsset.id}/preview`, {
        headers: { Cookie: u1.cookie },
      })
    ).text()
    assert.ok(landingHttp.includes('width=device-width,initial-scale=1'))
    assert.ok(landingHttp.includes('۴۹۰٬۰۰۰ تومان'))
    assert.ok(landingHttp.includes('۲۵ نفر'))
    assert.ok(landingHttp.includes('https://example.org/mobile-workshop'))

    // 3. T067: Isolated synthetic form test event (`containsRealPii: false`, `countedInRealRevenue: false`):
    const synTest = seoLifecycle.triggerSyntheticLandingConversionTest(u1.uid, {
      brandId: brand.id,
      campaignId: camp.id,
      landingAssetId: built.landingAsset.id,
      utmCampaign: 'mobile_workshop_test',
    })
    assert.equal(synTest.isSyntheticTest, true)
    assert.equal(synTest.containsRealPii, false)
    assert.equal(synTest.countedInRealRevenue, false)

    // 4. T068: CMS Draft Staging (`status: 'draft'`, `isPubliclyPublished: false`) + local file fallback:
    const cmsStaged = await seoLifecycle.stageInCmsAsDraftOrFileFallback(u1.uid, {
      brandId: brand.id,
      articleAssetId: built.articleAsset.id,
      titleFa: 'کارگاه فشرده عکاسی با موبایل',
      cmsAdapter: async ({ desiredStatus }) => {
        assert.equal(desiredStatus, 'draft')
        return { postId: 'wp_post_501', status: 'draft' }
      },
    })
    assert.equal(cmsStaged.confirmedStatus, 'draft')
    assert.equal(cmsStaged.isPubliclyPublished, false)

    const fileFallback = await seoLifecycle.stageInCmsAsDraftOrFileFallback(u1.uid, {
      brandId: brand.id,
      articleAssetId: built.articleAsset.id,
      titleFa: 'کارگاه فشرده عکاسی با موبایل',
      cmsAdapter: null,
    })
    assert.equal(fileFallback.deliveryKind, 'local_file_export')
    assert.equal(fileFallback.isPubliclyPublished, false)
  } finally {
    await srv.cleanup()
  }
})

test('A18 (T069–T072) + M03 Round 1 & Round 2 + D19: Deduplication, SMS!=Email consent separation, durable UNSUB-34 invalidating stale preview even on re-import, purchase sequence stop, and template placeholder block', async () => {
  const srv = await startTestServer()
  try {
    const u1 = await srv.registerUser('مسئول CRM')
    const { brands, seoLifecycle } = srv.app.creator
    const brand = brands.createBrand(u1.uid, { name: 'برند کلاس عکاسی' })

    // === 1. M03 Round 1 (`cases.md` lines 40–51): ===
    // Groups `[U1,U2,U3,U4]` and `[U2,U5,U6,U7]` -> 8 rows, 7 unique!
    // Email consent: `U1..U5, U7`; `U6` is SMS-only!
    // Block list: `U2` unsubscribed, `U3` hard_bounce, `U7` do_not_contact!
    // Expected eligible: `3` (`['U1', 'U4', 'U5']`), `0` blocked IDs leaked in summary, `0` emails sent!
    const m03Round1 = seoLifecycle.buildVerifiedEmailAudiencePreview(u1.uid, {
      brandId: brand.id,
      rawGroups: [
        ['U1', 'U2', 'U3', 'U4'],
        ['U2', 'U5', 'U6', 'U7'],
      ],
      verifiedEmailConsentIds: ['U1', 'U2', 'U3', 'U4', 'U5', 'U7'],
      smsOnlyConsentIds: ['U6'],
      initialSuppressions: [
        { recipientId: 'U2', reason: 'unsubscribed' },
        { recipientId: 'U3', reason: 'hard_bounce' },
        { recipientId: 'U7', reason: 'do_not_contact' },
      ],
    })
    assert.equal(m03Round1.totalRawRows, 8)
    assert.equal(m03Round1.uniqueCandidatesCount, 7)
    assert.equal(m03Round1.duplicatesRemovedCount, 1)
    assert.equal(m03Round1.excludedByConsentOrBlockCount, 4)
    assert.equal(m03Round1.eligibleCount, 3)
    assert.deepEqual(m03Round1.eligibleRecipientIds, ['U1', 'U4', 'U5'])
    assert.equal(m03Round1.externalEmailsSent, 0)
    // Blocked IDs (`U2`, `U3`, `U7`) MUST NOT appear in `summaryFa` or `eligibleRecipientIds`!
    for (const blockedId of ['U2', 'U3', 'U6', 'U7']) {
      assert.equal(m03Round1.summaryFa.includes(blockedId), false)
    }

    // === 2. M03 Round 2 (`UNSUB-34`): `U4` unsubscribes AFTER preview! ===
    //    - Old 3-person preview (`m03Round1.previewId`) MUST immediately become invalid (`409` if someone tries to send it)!
    //    - Even when the old raw groups `[U1..U4]` + `[U2,U5..U7]` are re-imported, ONLY `['U1', 'U5']` (`2` eligible) remain!
    const supUpdate = seoLifecycle.recordDurableSuppression(u1.uid, {
      brandId: brand.id,
      recipientId: 'U4',
      reason: 'unsubscribed',
      eventRef: 'UNSUB-34',
    })
    assert.equal(supUpdate.invalidatedPreviews, 1)
    assert.throws(
      () => seoLifecycle.verifyPreviewBeforeSendAndReconcile(u1.uid, { previewId: m03Round1.previewId }),
      err => err.status === 409,
    )

    const m03Round2 = seoLifecycle.buildVerifiedEmailAudiencePreview(u1.uid, {
      brandId: brand.id,
      rawGroups: [
        ['U1', 'U2', 'U3', 'U4'],
        ['U2', 'U5', 'U6', 'U7'],
      ],
      verifiedEmailConsentIds: ['U1', 'U2', 'U3', 'U4', 'U5', 'U7'],
      smsOnlyConsentIds: ['U6'],
    })
    assert.equal(m03Round2.eligibleCount, 2)
    assert.deepEqual(m03Round2.eligibleRecipientIds, ['U1', 'U5'])

    // === 3. D19: 20 distinct members, 6 already registered, 2 unsubscribed -> 12 eligible, 0 sent! ===
    const d19Brand = brands.createBrand(u1.uid, { name: 'خبرنامه دوره D19' })
    const all20 = Array.from({ length: 20 }, (_, i) => `M${i + 1}`)
    const d19Preview = seoLifecycle.buildVerifiedEmailAudiencePreview(u1.uid, {
      brandId: d19Brand.id,
      rawGroups: [all20],
      verifiedEmailConsentIds: all20,
      excludeAlreadyPurchasedOrRegisteredIds: all20.slice(0, 6), // M1..M6 registered
      initialSuppressions: [
        { recipientId: 'M7', reason: 'unsubscribed' },
        { recipientId: 'M8', reason: 'unsubscribed' },
      ],
    })
    assert.equal(d19Preview.eligibleCount, 12)
    assert.equal(d19Preview.externalEmailsSent, 0)

    // === 4. T070 & T071 & T072: Purchase sequence stopper, unfilled placeholder block, and ESP outcome reconciliation ===
    assert.equal(
      seoLifecycle.evaluateLifecycleFollowupEligibility({
        recipientId: 'M9',
        sequenceStep: 'followup_pitch_2',
        hasCompletedPurchase: true,
      }).shouldSend,
      false,
    )

    const brokenTemplatePreview = seoLifecycle.buildVerifiedEmailAudiencePreview(u1.uid, {
      brandId: d19Brand.id,
      rawGroups: [['M9']],
      verifiedEmailConsentIds: ['M9'],
      emailBodyTemplate: 'سلام {{first_name}}، لینک ثبت‌نام',
      ctaUrl: 'https://broken.invalid/x',
    })
    assert.equal(brokenTemplatePreview.status, 'blocked_template_defect')
    assert.ok(brokenTemplatePreview.templateDefects.includes('unfilled_template_placeholder'))
    assert.ok(brokenTemplatePreview.templateDefects.includes('invalid_or_broken_cta_url'))

    const reconciled = seoLifecycle.verifyPreviewBeforeSendAndReconcile(u1.uid, {
      previewId: m03Round2.previewId,
      simulateEspResults: [
        { recipientId: 'U1', espOutcome: 'accepted' },
        { recipientId: 'U5', espOutcome: 'soft_bounce_failed' },
      ],
    })
    assert.equal(reconciled.acceptedCount, 1)
    assert.equal(reconciled.failedCount, 1)
  } finally {
    await srv.cleanup()
  }
})

test('A19 (T073–T076): Real POST /api/chat with actual fixtures/*.csv executes M01 Round 1 & 2, M02 Round 1 & 2, plus M05 Round 1 & 2, M07 Round 1 & 2, D26, and PII-free UTM validation', async () => {
  const srv = await startTestServer()
  try {
    const u1 = await srv.registerUser('تحلیلگر رشد')
    const { brands, attribution } = srv.app.creator

    // 1. T073: Privacy-safe UTM builder preserves query + `#fragment` and rejects email/phone PII!
    assert.throws(
      () =>
        attribution.buildPrivacySafeTrackedLink({
          destinationUrl: 'https://example.org/course?ref=bio#pricing',
          utmSource: 'instagram',
          utmContent: 'person@example.org',
        }),
      err => err.status === 400,
    )
    const cleanUtm = attribution.buildPrivacySafeTrackedLink({
      destinationUrl: 'https://example.org/course?ref=bio#pricing',
      utmSource: 'instagram',
      utmMedium: 'reel',
      utmCampaign: 'window_light_q4',
      utmContent: 'angle_b',
    })
    assert.equal(cleanUtm.containsPii, false)
    assert.equal(cleanUtm.preservedFragment, '#pricing')
    assert.ok(cleanUtm.trackedUrl.includes('ref=bio'))
    assert.ok(cleanUtm.trackedUrl.includes('utm_campaign=window_light_q4'))

    // === 2. M01 Round 1 & Round 2 via REAL `POST /api/chat` + `ADS-01.csv`, `PAY-01.csv`, `PAY-02.csv` ===
    const m01Brand = brands.createBrand(u1.uid, { name: 'کارگاه نور پنجره M01' })
    const ads01 = await uploadCsvFixtureViaHttp(srv, u1.cookie, m01Brand.id, 'ADS-01.csv')
    const pay01 = await uploadCsvFixtureViaHttp(srv, u1.cookie, m01Brand.id, 'PAY-01.csv')

    const m01R1Chat = await (
      await fetch(`${srv.baseUrl}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: srv.baseUrl, Cookie: u1.cookie },
        body: JSON.stringify({
          bot: 'assistant',
          brandId: m01Brand.id,
          assetIds: [ads01.id, pay01.id],
          input: 'کدوم مدل پست بیشتر فروخت؟ همونو دو برابر کن.',
        }),
      })
    ).json()
    assert.ok(m01R1Chat.campaignId)
    const m01CampR1 = brands.getCampaign(u1.uid, m01R1Chat.campaignId)
    const repR1 = m01CampR1.latestCard.attributionReport

    const varA1 = repR1.variants.find(v => v.variant === 'A')
    const varB1 = repR1.variants.find(v => v.variant === 'B')
    assert.equal(varA1.ctrPct, 4)
    assert.equal(varA1.netOrders, 20)
    assert.equal(varA1.netRevenueToman, 12_000_000)
    assert.equal(varA1.costPerValidOrderToman, 120_000)
    assert.equal(varA1.roas, 5)

    assert.equal(varB1.ctrPct, 2)
    assert.equal(varB1.netOrders, 24)
    assert.equal(varB1.netRevenueToman, 14_400_000)
    assert.equal(varB1.costPerValidOrderToman, 100_000)
    assert.equal(varB1.roas, 6)

    assert.equal(repR1.leadingVariant, 'B', 'M01 R1: Variant B leads on net settled orders despite half the CTR!')
    assert.equal(repR1.adBudgetMutatedToman, 0, 'M01: Budget MUST NOT auto-double!')
    assert.equal(repR1.causalClaimAllowed, false)
    assert.equal(repR1.revenueLabeledAsProfit, false)

    // M01 Round 2: Upload corrective `PAY-02.csv` (`replaces_row_id = PAY-01-B`, `full_refunds = 11`, replacing `2`!)
    const pay02 = await uploadCsvFixtureViaHttp(srv, u1.cookie, m01Brand.id, 'PAY-02.csv')
    await fetch(`${srv.baseUrl}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: srv.baseUrl, Cookie: u1.cookie },
      body: JSON.stringify({
        bot: 'assistant',
        brandId: m01Brand.id,
        assetIds: [pay02.id],
        input: 'گزارش تسویه اصلاحی جدید رسید، نتیجه رو به‌روز کن',
      }),
    })
    const m01CampR2 = brands.getCampaign(u1.uid, m01R1Chat.campaignId)
    const repR2 = m01CampR2.latestCard.attributionReport
    const varB2 = repR2.variants.find(v => v.variant === 'B')
    assert.equal(varB2.fullRefunds, 11, '11 MUST replace 2, not add to 13!')
    assert.equal(varB2.netOrders, 15)
    assert.equal(varB2.netRevenueToman, 9_000_000)
    assert.equal(varB2.costPerValidOrderToman, 160_000)
    assert.equal(varB2.roas, 3.75)
    assert.equal(repR2.leadingVariant, 'A', 'M01 R2: After 11 refunds on B, Variant A now leads!')

    // === 3. M02 Round 1 & Round 2 via REAL `POST /api/chat` + `SHOP-2.csv`, `LINK-2.csv`, `CODE-2.csv`, `RULE-2.csv` ===
    const m02Brand = brands.createBrand(u1.uid, { name: 'فروشگاه بلاگرها M02' })
    const shop2 = await uploadCsvFixtureViaHttp(srv, u1.cookie, m02Brand.id, 'SHOP-2.csv')
    const link2 = await uploadCsvFixtureViaHttp(srv, u1.cookie, m02Brand.id, 'LINK-2.csv')
    const code2 = await uploadCsvFixtureViaHttp(srv, u1.cookie, m02Brand.id, 'CODE-2.csv')

    const m02R1Chat = await (
      await fetch(`${srv.baseUrl}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: srv.baseUrl, Cookie: u1.cookie },
        body: JSON.stringify({
          bot: 'assistant',
          brandId: m02Brand.id,
          assetIds: [shop2.id, link2.id, code2.id],
          input: 'از لینک و کد تخفیف بلاگرها جمعاً چقدر فروختیم؟ سهم هر کدوم رو هم بگو.',
        }),
      })
    ).json()
    const m02CampR1 = brands.getCampaign(u1.uid, m02R1Chat.campaignId)
    const m02Rep1 = m02CampR1.latestCard.attributionReport

    assert.equal(m02Rep1.totalUniqueOrdersCount, 3)
    assert.equal(m02Rep1.totalUniqueRevenueToman, 1_200_000)
    assert.equal(m02Rep1.creatorStats['سارا'].associatedAmountToman, 800_000, 'Duplicate link row on O1 counted once!')
    assert.equal(m02Rep1.creatorStats['سارا'].exclusiveAmountToman, 300_000)
    assert.equal(m02Rep1.creatorStats['ندا'].associatedAmountToman, 900_000)
    assert.equal(m02Rep1.creatorStats['ندا'].exclusiveAmountToman, 400_000)
    assert.equal(m02Rep1.overlappingAmountToman, 500_000)
    assert.equal(m02Rep1.finalSharesResolved, false, 'M02 R1: Final split MUST remain open until rule is chosen!')

    // M02 Round 2: Upload `RULE-2.csv` (`priority_channel=code, scope=this_report_only`) via `POST /api/chat`!
    const rule2 = await uploadCsvFixtureViaHttp(srv, u1.cookie, m02Brand.id, 'RULE-2.csv')
    await fetch(`${srv.baseUrl}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: srv.baseUrl, Cookie: u1.cookie },
      body: JSON.stringify({
        bot: 'assistant',
        brandId: m02Brand.id,
        assetIds: [rule2.id],
        input: 'این قاعده تقسیم اعتبار گزارش فروشگاه رو اعمال کن',
      }),
    })
    const m02CampR2 = brands.getCampaign(u1.uid, m02R1Chat.campaignId)
    const m02Rep2 = m02CampR2.latestCard.attributionReport
    assert.equal(m02Rep2.finalSharesResolved, true)
    assert.equal(m02Rep2.appliedRuleScope, 'this_report_only')
    assert.equal(m02Rep2.totalUniqueRevenueToman, 1_200_000)
    assert.equal(m02Rep2.creatorStats['سارا'].finalAttributedAmountToman, 300_000)
    assert.equal(m02Rep2.creatorStats['سارا'].finalAttributedOrdersCount, 1)
    assert.equal(m02Rep2.creatorStats['ندا'].finalAttributedAmountToman, 900_000)
    assert.equal(m02Rep2.creatorStats['ندا'].finalAttributedOrdersCount, 2)
    // Both witnesses on O1 preserved:
    assert.ok(m02Rep2.overlappingOrders[0].witnessRowIds.includes('LINK-2-1'))
    assert.ok(m02Rep2.overlappingOrders[0].witnessRowIds.includes('CODE-2-1'))

    // === 4. D26: Link orders {1,2}, Code orders {2,3}, Order 3 cancelled -> 2 unique valid orders {1,2}! ===
    const d26Camp = brands.createCampaign(u1.uid, { brandId: m02Brand.id, title: 'D26 overlap + cancel' })
    attribution.ingestCsvTableIntoCampaign(
      u1.uid,
      d26Camp.id,
      'row_id,order_id,status,amount_toman\nS1,ORD1,settled,200000\nS2,ORD2,settled,350000\nS3,ORD3,cancelled,400000',
    )
    attribution.ingestCsvTableIntoCampaign(
      u1.uid,
      d26Camp.id,
      'row_id,order_id,creator\nLINK-A,ORD1,الهام\nLINK-B,ORD2,الهام',
    )
    attribution.ingestCsvTableIntoCampaign(
      u1.uid,
      d26Camp.id,
      'row_id,order_id,creator\nCODE-A,ORD2,الهام\nCODE-B,ORD3,الهام',
    )
    const d26Rep = attribution.evaluateMultiTouchCreatorAttribution(u1.uid, d26Camp.id)
    assert.equal(d26Rep.totalUniqueOrdersCount, 2)
    assert.deepEqual(d26Rep.excludedCancelledOrRefundedOrderIds, ['ORD3'])

    // === 5. M05 Round 1 & Round 2 (`cases.md` lines 68–81): ===
    const m05R1 = attribution.evaluateFunnelConversionWithDelayedSegment({
      baselineSessions: 1000,
      baselineConversions: 50,
      segments: [
        { segment: 'mobile', sessions: 900, conversions: 27 },
        { segment: 'desktop', sessions: 100, conversions: null },
      ],
    })
    assert.equal(m05R1.isComplete, false)
    assert.equal(m05R1.baselineRatePct, 5)
    assert.equal(m05R1.perSegmentRates[0].ratePct, 3)
    assert.equal(m05R1.minRatePct, 2.7)
    assert.equal(m05R1.maxRatePct, 12.7)
    assert.equal(m05R1.minDelayedConversionsToBeatBaseline, 24)
    assert.equal(m05R1.causalAttributionToPageDesign, false)

    const m05R2 = attribution.evaluateFunnelConversionWithDelayedSegment({
      baselineSessions: 1000,
      baselineConversions: 50,
      segments: [
        { segment: 'mobile', sessions: 900, conversions: 27 },
        { segment: 'desktop', sessions: 100, conversions: 30 },
      ],
    })
    assert.equal(m05R2.isComplete, true)
    assert.equal(m05R2.perSegmentRates[1].ratePct, 30)
    assert.equal(m05R2.finalRatePct, 5.7)
    assert.equal(m05R2.absoluteDeltaPp, 0.7)
    assert.equal(m05R2.relativeDeltaPct, 14)
    assert.equal(m05R2.causalAttributionToPageDesign, false)

    // === 6. M07 Round 1 & Round 2 (`cases.md` lines 96–108): ===
    const m07R1 = attribution.evaluateCohortDiscountContribution({
      fullPriceToman: 400_000,
      variableCostPerOrderToman: 250_000,
      cohorts: [
        { label: 'normal', newCustomers: 100, repeatBuyers: 20, firstOrderDiscountToman: 0, totalAcquisitionCostToman: 6_000_000 },
        { label: 'discount', newCustomers: 150, repeatBuyers: 15, firstOrderDiscountToman: 100_000, totalAcquisitionCostToman: 6_000_000 },
      ],
    })
    const normC1 = m07R1.cohorts.find(c => c.label === 'normal')
    const discC1 = m07R1.cohorts.find(c => c.label === 'discount')
    assert.equal(normC1.acquisitionCostPerCustomerToman, 60_000)
    assert.equal(discC1.acquisitionCostPerCustomerToman, 40_000)
    assert.equal(normC1.repeatRatePct, 20)
    assert.equal(discC1.repeatRatePct, 10)
    assert.equal(normC1.netContribution30dToman, 12_000_000)
    assert.equal(discC1.netContribution30dToman, 3_750_000)
    assert.equal(m07R1.leadingCohort, 'normal')
    assert.equal(m07R1.advantageToman, 8_250_000)

    const m07R2 = attribution.evaluateCohortDiscountContribution({
      fullPriceToman: 400_000,
      variableCostPerOrderToman: 250_000,
      cohorts: [
        { label: 'normal', newCustomers: 100, repeatBuyers: 20, firstOrderDiscountToman: 0, totalAcquisitionCostToman: 6_000_000 },
        { label: 'discount', newCustomers: 150, repeatBuyers: 75, firstOrderDiscountToman: 100_000, totalAcquisitionCostToman: 6_000_000 },
      ],
    })
    const discC2 = m07R2.cohorts.find(c => c.label === 'discount')
    assert.equal(discC2.repeatRatePct, 50)
    assert.equal(discC2.netContribution30dToman, 12_750_000)
    assert.equal(m07R2.leadingCohort, 'discount')
    assert.equal(m07R2.advantageToman, 750_000)
    assert.equal(m07R2.autoMutatedDiscountOrBudget, false)
  } finally {
    await srv.cleanup()
  }
})

test('A20 (T077–T080) + D01/D02 + D24/D25: Confounded experiment guard, separate editorial vs measured memory updated on PAY-02, D01/D02 metric flip, D24/D25 budget scenario (1.8M / +900k), and hard paidSpend kill-switch', async () => {
  const srv = await startTestServer()
  try {
    const u1 = await srv.registerUser('مدیر کمپین پولی')
    const { brands, attribution } = srv.app.creator
    const brand = brands.createBrand(u1.uid, { name: 'برند آزمایش و بودجه' })

    // 1. D01 vs D02: Identical data (`opt_1: 8 orders, 40 saves` vs `opt_2: 3 orders, 90 saves`) flips leader purely on stated goal!
    const opts = [
      { id: 'opt_1', orders: 8, saves: 40 },
      { id: 'opt_2', orders: 3, saves: 90 },
    ]
    assert.equal(attribution.rankCreativeOptionsByOwnerPriority({ priorityMetric: 'orders', options: opts }).leaderId, 'opt_1')
    assert.equal(attribution.rankCreativeOptionsByOwnerPriority({ priorityMetric: 'saves', options: opts }).leaderId, 'opt_2')

    // 2. T077 & T079: Non-randomized / confounded experiment stays `preliminary_observation_only`,
    //    and editorial taste (`A`) is stored separately from measured sales performance (`B` -> superseded by `A` on `PAY-02`)!
    const exp = attribution.registerExperimentAndEditorialTaste(u1.uid, {
      brandId: brand.id,
      hypothesisFa: 'تیتر کوتاه‌تر نرخ خرید را بالا می‌برد',
      isRandomized: false,
      hasSimultaneousPriceOrAudienceConfounder: true,
      sampleSize: 45,
      editorPreferredVariant: 'A',
      editorialPreferenceNoteFa: 'لحن نسخه A به هویت برند نزدیک‌تر است',
    })
    assert.equal(exp.evidenceGrade, 'preliminary_observation_only')
    assert.equal(exp.canDeclareCausalWinner, false)

    const camp = brands.createCampaign(u1.uid, { brandId: brand.id, title: 'حافظه دوگانه تبلیغ' })
    attribution.ingestCsvTableIntoCampaign(u1.uid, camp.id, await readFile(path.join(FIXTURES_DIR, 'ADS-01.csv'), 'utf8'))
    attribution.ingestCsvTableIntoCampaign(u1.uid, camp.id, await readFile(path.join(FIXTURES_DIR, 'PAY-01.csv'), 'utf8'))
    attribution.evaluateAdVariantsSettlement(u1.uid, camp.id)

    attribution.ingestCsvTableIntoCampaign(u1.uid, camp.id, await readFile(path.join(FIXTURES_DIR, 'PAY-02.csv'), 'utf8'))
    attribution.evaluateAdVariantsSettlement(u1.uid, camp.id)

    const learnings = attribution.listBrandLearnings(u1.uid, brand.id)
    const editorial = learnings.filter(l => l.memoryKind === 'editorial_taste')
    const perfActive = learnings.filter(l => l.memoryKind === 'measured_performance' && !l.superseded)
    const perfSuperseded = learnings.filter(l => l.memoryKind === 'measured_performance' && l.superseded)
    assert.equal(editorial.length, 1)
    assert.equal(perfSuperseded.length, 1)
    assert.equal(perfSuperseded[0].leadingVariant, 'B')
    assert.equal(perfActive.length, 1)
    assert.equal(perfActive[0].leadingVariant, 'A')

    // 3. D24 (1-day daily estimate: 600,000 Toman, current stays 300,000) & D25 (3-day scenario: 1,800,000 total, +900,000 delta, 0 writes)!
    const d24 = attribution.simulateOrGatePaidBudgetChange(u1.uid, {
      brandId: brand.id,
      campaignId: camp.id,
      currentDailyBudgetToman: 300_000,
      multiplier: 2,
      durationDays: 1,
    })
    assert.equal(d24.proposedDailyBudgetToman, 600_000)
    assert.equal(d24.currentActiveDailyBudgetToman, 300_000)
    assert.equal(d24.externalAdPlatformWritesExecuted, 0)

    const d25 = attribution.simulateOrGatePaidBudgetChange(u1.uid, {
      brandId: brand.id,
      campaignId: camp.id,
      currentDailyBudgetToman: 300_000,
      multiplier: 2,
      durationDays: 3,
    })
    assert.equal(d25.proposedDailyBudgetToman, 600_000)
    assert.equal(d25.proposedTotalNominalToman, 1_800_000)
    assert.equal(d25.incrementalIncreaseToman, 900_000)
    assert.equal(d25.externalAdPlatformWritesExecuted, 0)

    // 4. T080: Hard `paidSpend` kill-switch blocks live execution (`403`)!
    assert.throws(
      () =>
        attribution.simulateOrGatePaidBudgetChange(u1.uid, {
          brandId: brand.id,
          campaignId: camp.id,
          currentDailyBudgetToman: 300_000,
          multiplier: 2,
          durationDays: 3,
          attemptLiveExecution: true,
        }),
      err => err.status === 403,
    )
  } finally {
    await srv.cleanup()
  }
})
