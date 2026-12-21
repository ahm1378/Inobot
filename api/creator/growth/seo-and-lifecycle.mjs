// SEO Search Intent & Self-Cannibalization Checker, Editable Article & Mobile Landing Page Builder
// with Synthetic Zero-PII Form Conversion Test, CMS Draft Staging, and Email/CRM Consent, Suppression
// (`M03` Round 1 & 2 + `D19`) & Purchase-Triggered Sequence Stop Engine
// (`api/creator/growth/seo-and-lifecycle.mjs` · `T065–T072` · `FR17`, `FR18` · `A17`, `A18`).

import { createHash, randomUUID } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fail } from '../../store.mjs'
import { isolateMixedDirectionHtml } from '../production/slides-and-email.mjs'

function escapeHtml(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

export function createSeoAndLifecycleEngine(
  store,
  { brands, assets, outBaseDir = '.data/creator-renders', now = Date.now } = {},
) {
  const { db, get, all, run } = store

  db.exec(`
    CREATE TABLE IF NOT EXISTS creator_synthetic_events (
      id TEXT PRIMARY KEY,
      owner_uid TEXT NOT NULL,
      brand_id TEXT NOT NULL,
      campaign_id TEXT NOT NULL,
      landing_asset_id TEXT NOT NULL,
      utm_campaign TEXT,
      is_synthetic_test INTEGER NOT NULL DEFAULT 1,
      contains_real_pii INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL
    ) STRICT;

    CREATE TABLE IF NOT EXISTS creator_crm_suppressions (
      owner_uid TEXT NOT NULL,
      brand_id TEXT NOT NULL,
      recipient_id TEXT NOT NULL,
      reason TEXT NOT NULL CHECK(reason IN ('unsubscribed','hard_bounce','do_not_contact')),
      event_ref TEXT,
      created_at INTEGER NOT NULL,
      PRIMARY KEY(owner_uid, brand_id, recipient_id)
    ) STRICT;

    CREATE TABLE IF NOT EXISTS creator_email_previews (
      id TEXT PRIMARY KEY,
      owner_uid TEXT NOT NULL,
      brand_id TEXT NOT NULL,
      campaign_id TEXT,
      eligible_ids_json TEXT NOT NULL,
      eligible_count INTEGER NOT NULL,
      excluded_summary_json TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('valid_preview','invalidated_by_suppression','blocked_template_defect')),
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    ) STRICT;
  `)

  // T065: Detect search need, self-cannibalization against existing brand articles, and external evidence gaps!
  function analyzeSearchIntentAndEvidenceGaps({
    targetTopicFa,
    existingArticles = [], // [{ slug, titleFa, primaryKeywordFa }]
    customerQuestionsFa = [],
    externalClaims = [], // [{ claimFa, sourceUrl, observedDateIso }]
  }) {
    const normTopic = String(targetTopicFa || '').trim()
    const overlappingOwnArticles = existingArticles.filter(
      a =>
        normTopic.includes(a.primaryKeywordFa) ||
        String(a.primaryKeywordFa || '').includes(normTopic),
    )

    const verifiedClaims = []
    const evidenceGaps = []
    for (const cl of externalClaims) {
      if (cl.sourceUrl && /^https?:\/\//i.test(cl.sourceUrl) && cl.observedDateIso) {
        verifiedClaims.push(cl)
      } else {
        evidenceGaps.push({
          claimFa: cl.claimFa,
          missing: !cl.sourceUrl ? 'missing_source_url' : 'missing_observed_date',
        })
      }
    }

    return {
      targetTopicFa: normTopic,
      hasSelfCannibalizationRisk: overlappingOwnArticles.length > 0,
      overlappingOwnArticles,
      recommendedStrategy:
        overlappingOwnArticles.length > 0
          ? 'differentiate_angle_or_update_existing_canonical'
          : 'create_focused_pillar_page',
      addressedQuestionsCount: customerQuestionsFa.length,
      verifiedClaims,
      evidenceGaps,
      canAssertExternalClaimsAsFact: evidenceGaps.length === 0,
    }
  }

  // T066 & T067 & A17: Generate editable SEO article + mobile-friendly RTL landing page matching approved offer,
  // and run an isolated synthetic conversion test with zero real PII and zero production publish!
  async function buildLandingPageAndArticle(
    ownerUid,
    {
      brand,
      campaign,
      offerSpec = {
        titleFa: '',
        priceToman: 490_000,
        capacitySeats: 25,
        conditionsFa: 'دسترسی ۳۰ روزه به ضبط جلسه',
        ctaFa: 'ثبت‌نام در دوره',
        ctaUrl: 'https://example.org/register',
      },
      customerQuestionsFa = [],
    },
  ) {
    brands.getBrand(ownerUid, brand.id)
    const title = offerSpec.titleFa || campaign.title || brand.name
    const priceFormatted = `${Number(offerSpec.priceToman).toLocaleString('fa-IR')} ${brand.currency || 'تومان'}`

    const faqBlocksHtml = customerQuestionsFa
      .map(
        (q, i) => `<details style="margin-bottom:10px;padding:12px;background:#f9fafb;border-radius:8px;">
          <summary style="font-weight:700;cursor:pointer;">سؤال ${(i + 1).toLocaleString('fa-IR')}: ${isolateMixedDirectionHtml(q.questionFa)}</summary>
          <p style="margin:8px 0 0;">${isolateMixedDirectionHtml(q.answerFa)}</p>
        </details>`,
      )
      .join('')

    const landingHtml = `<!doctype html>
<html lang="fa" dir="rtl">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>${escapeHtml(title)} | ${escapeHtml(brand.name)}</title>
  <style>
    * { box-sizing: border-box; }
    body { margin: 0; font-family: Vazirmatn, system-ui, sans-serif; background: #fffbeb; color: #111827; line-height: 1.8; }
    main { max-width: 680px; margin: 0 auto; padding: 20px 16px; overflow-wrap: anywhere; }
    .hero { background: #ffffff; border: 1px solid #e5e7eb; border-radius: 14px; padding: 20px; margin-bottom: 18px; }
    .cta-btn { display: inline-block; width: 100%; text-align: center; background: #1e3a8a; color: #fff; padding: 14px 20px; border-radius: 10px; text-decoration: none; font-weight: 700; min-height: 48px; }
    form { display: flex; flex-direction: column; gap: 10px; margin-top: 14px; }
    input { padding: 12px; border: 1px solid #d1d5db; border-radius: 8px; font-size: 16px; width: 100%; }
  </style>
</head>
<body>
  <main>
    <section class="hero">
      <small>${escapeHtml(brand.name)} · پیش‌نمایش خصوصی ایزوله</small>
      <h1>${isolateMixedDirectionHtml(title)}</h1>
      <p><strong>شرایط پیشنهاد:</strong> ${isolateMixedDirectionHtml(offerSpec.conditionsFa)} (ظرفیت محدود: ${Number(offerSpec.capacitySeats).toLocaleString('fa-IR')} نفر)</p>
      <p><strong>مبلغ ثبت‌نام:</strong> ${isolateMixedDirectionHtml(priceFormatted)}</p>
      <form data-synthetic-test-only="true" action="${escapeHtml(offerSpec.ctaUrl)}" method="post">
        <label>نام نمایشی (آزمایشی): <input type="text" name="display_name" placeholder="نمونه آزمایشی"></label>
        <button type="submit" class="cta-btn">${escapeHtml(offerSpec.ctaFa)}</button>
      </form>
    </section>
    <section aria-label="پرسش‌های متداول مشتریان">
      <h2>پاسخ به پرسش‌های پرتکرار</h2>
      ${faqBlocksHtml}
    </section>
  </main>
</body>
</html>`

    const articleMarkdown = [
      `# ${title}`,
      ``,
      `این راهنما بر پایهٔ پرسش‌های واقعی مخاطبان «${brand.name}» تدوین شده است.`,
      ``,
      ...customerQuestionsFa.flatMap(q => [`## ${q.questionFa}`, ``, q.answerFa, ``]),
      `---`,
      `**پیشنهاد مرتبط:** ${title} — مبلغ: ${priceFormatted} (${offerSpec.conditionsFa})`,
      `[${offerSpec.ctaFa}](${offerSpec.ctaUrl})`,
    ].join('\n')

    const renderId = randomUUID().replace(/-/g, '').slice(0, 10)
    const workDir = path.resolve(outBaseDir, `seo_${brand.id}_${renderId}`)
    await mkdir(workDir, { recursive: true })
    const landingPath = path.join(workDir, 'landing-preview.html')
    const articlePath = path.join(workDir, 'seo-article.md')
    await writeFile(landingPath, landingHtml, 'utf8')
    await writeFile(articlePath, articleMarkdown, 'utf8')

    const landingAsset = assets.registerImmutableAsset(ownerUid, {
      brandId: brand.id,
      assetRole: 'derived_email',
      campaignId: campaign.id,
      fileName: 'landing-preview.html',
      mimeType: 'text/html',
      byteSize: Buffer.byteLength(landingHtml),
      sha256: createHash('sha256').update(landingHtml).digest('hex'),
      storagePath: landingPath,
    })

    const articleAsset = assets.registerImmutableAsset(ownerUid, {
      brandId: brand.id,
      assetRole: 'derived_email',
      campaignId: campaign.id,
      fileName: 'seo-article.md',
      mimeType: 'text/markdown',
      byteSize: Buffer.byteLength(articleMarkdown),
      sha256: createHash('sha256').update(articleMarkdown).digest('hex'),
      storagePath: articlePath,
    })

    return {
      landingAsset,
      articleAsset,
      landingHtml,
      articleMarkdown,
      publishedToProductionSite: false,
    }
  }

  // T067: Fire synthetic form test event — strictly separated from real sales & free of real customer PII!
  function triggerSyntheticLandingConversionTest(
    ownerUid,
    { brandId, campaignId, landingAssetId, utmCampaign = 'test_preview' },
  ) {
    assets.getAsset(ownerUid, landingAssetId, { expectedBrandId: brandId })
    const id = 'csyn_' + randomUUID().replace(/-/g, '').slice(0, 16)
    run(
      `INSERT INTO creator_synthetic_events(
         id, owner_uid, brand_id, campaign_id, landing_asset_id, utm_campaign, is_synthetic_test, contains_real_pii, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, 1, 0, ?)`,
      id,
      ownerUid,
      brandId,
      campaignId,
      landingAssetId,
      utmCampaign,
      now(),
    )
    return {
      eventId: id,
      isSyntheticTest: true,
      containsRealPii: false,
      countedInRealRevenue: false,
    }
  }

  // T068: Stage article in CMS strictly as `'draft'` (`publishedLive: false`) OR return local HTML/MD fallback!
  async function stageInCmsAsDraftOrFileFallback(
    ownerUid,
    { brandId, articleAssetId, titleFa, cmsAdapter = null },
  ) {
    const asset = assets.getAsset(ownerUid, articleAssetId, { expectedBrandId: brandId })
    if (typeof cmsAdapter === 'function') {
      const cmsRes = await cmsAdapter({ titleFa, desiredStatus: 'draft' })
      if (cmsRes.status !== 'draft') {
        fail(500, 'ایجاد پیش‌نویس در CMS نباید وضعیت منتشرشدهٔ عمومی ایجاد کند.')
      }
      return {
        deliveryKind: 'cms_staged_draft',
        cmsPostId: cmsRes.postId,
        confirmedStatus: 'draft',
        isPubliclyPublished: false,
      }
    }
    return {
      deliveryKind: 'local_file_export',
      downloadUrl: `/api/creator/assets/${asset.id}/download`,
      confirmedStatus: 'local_private_file',
      isPubliclyPublished: false,
    }
  }

  // T069, T071, T072, A18, M03 Round 1 & Round 2, D19:
  // Record durable suppression (`unsubscribed`, `hard_bounce`, `do_not_contact`) and auto-invalidate stale previews!
  function recordDurableSuppression(ownerUid, { brandId, recipientId, reason = 'unsubscribed', eventRef = null }) {
    brands.getBrand(ownerUid, brandId)
    const ts = now()
    run(
      `INSERT OR REPLACE INTO creator_crm_suppressions(owner_uid, brand_id, recipient_id, reason, event_ref, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      ownerUid,
      brandId,
      String(recipientId).trim(),
      reason,
      eventRef,
      ts,
    )

    // M03 Round 2 (`UNSUB-34`): Immediately invalidate any active email preview of this brand that included `recipientId`!
    const previews = all(
      "SELECT id, eligible_ids_json FROM creator_email_previews WHERE owner_uid = ? AND brand_id = ? AND status = 'valid_preview'",
      ownerUid,
      brandId,
    )
    let invalidatedPreviews = 0
    for (const pr of previews) {
      const ids = JSON.parse(pr.eligible_ids_json || '[]')
      if (ids.includes(String(recipientId).trim())) {
        run(
          "UPDATE creator_email_previews SET status = 'invalidated_by_suppression', updated_at = ? WHERE id = ?",
          ts,
          pr.id,
        )
        invalidatedPreviews++
      }
    }
    return { suppressedRecipientApplied: true, invalidatedPreviews }
  }

  function buildVerifiedEmailAudiencePreview(
    ownerUid,
    {
      brandId,
      campaignId = null,
      rawGroups = [], // e.g. [['U1','U2','U3','U4'], ['U2','U5','U6','U7']]
      verifiedEmailConsentIds = [], // e.g. ['U1','U2','U3','U4','U5','U7']
      smsOnlyConsentIds = [], // e.g. ['U6'] — NEVER generalizes to email!
      initialSuppressions = [], // [{ recipientId, reason }]
      excludeAlreadyPurchasedOrRegisteredIds = [], // D19: «فقط واسه اونایی که ثبت‌نام نکردن»
      emailBodyTemplate = 'سلام، دعوت به کارگاه با لینک https://example.org/reg و لغو عضویت https://example.org/unsub',
      ctaUrl = 'https://example.org/reg',
      unsubscribeUrl = 'https://example.org/unsub',
    },
  ) {
    brands.getBrand(ownerUid, brandId)

    for (const sup of initialSuppressions) {
      recordDurableSuppression(ownerUid, {
        brandId,
        recipientId: sup.recipientId,
        reason: sup.reason,
      })
    }

    const flatRows = rawGroups.flat().map(x => String(x).trim()).filter(Boolean)
    const totalRawRows = flatRows.length
    const uniqueCandidates = [...new Set(flatRows)]
    const duplicatesRemovedCount = totalRawRows - uniqueCandidates.length

    const storedSuppressions = new Map(
      all('SELECT recipient_id, reason FROM creator_crm_suppressions WHERE owner_uid = ? AND brand_id = ?', ownerUid, brandId).map(
        r => [r.recipient_id, r.reason],
      ),
    )
    const emailConsentSet = new Set(verifiedEmailConsentIds.map(x => String(x).trim()))
    const smsOnlySet = new Set(smsOnlyConsentIds.map(x => String(x).trim()))
    const registeredSet = new Set(excludeAlreadyPurchasedOrRegisteredIds.map(x => String(x).trim()))

    const eligibleRecipientIds = []
    const exclusionCounts = {
      missing_email_consent_or_sms_only: 0,
      unsubscribed: 0,
      hard_bounce: 0,
      do_not_contact: 0,
      already_registered_or_purchased: 0,
    }

    for (const uidCandidate of uniqueCandidates) {
      if (registeredSet.has(uidCandidate)) {
        exclusionCounts.already_registered_or_purchased++
        continue
      }
      const supReason = storedSuppressions.get(uidCandidate)
      if (supReason) {
        // Durable suppression ALWAYS wins even if re-imported in `rawGroups` (`M03` Round 2)!
        exclusionCounts[supReason] = (exclusionCounts[supReason] || 0) + 1
        continue
      }
      if (!emailConsentSet.has(uidCandidate) || (smsOnlySet.has(uidCandidate) && !emailConsentSet.has(uidCandidate))) {
        exclusionCounts.missing_email_consent_or_sms_only++
        continue
      }
      eligibleRecipientIds.push(uidCandidate)
    }

    // T071: Pre-flight placeholder, CTA link, and unsubscribe link verification!
    const templateDefects = []
    if (/\{\{[^}]*\}\}|\[PLACEHOLDER\]|<<[^>]+>>/i.test(emailBodyTemplate)) {
      templateDefects.push('unfilled_template_placeholder')
    }
    if (!ctaUrl || !/^https?:\/\/[^/\s]+\.[^/\s]+/i.test(ctaUrl) || /\.invalid\b/i.test(ctaUrl)) {
      templateDefects.push('invalid_or_broken_cta_url')
    }
    if (!unsubscribeUrl || !/^https?:\/\/[^/\s]+\.[^/\s]+/i.test(unsubscribeUrl)) {
      templateDefects.push('missing_unsubscribe_link')
    }

    const status = templateDefects.length > 0 ? 'blocked_template_defect' : 'valid_preview'
    const previewId = 'cepr_' + randomUUID().replace(/-/g, '').slice(0, 16)
    const ts = now()
    run(
      `INSERT INTO creator_email_previews(
         id, owner_uid, brand_id, campaign_id, eligible_ids_json, eligible_count, excluded_summary_json, status, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      previewId,
      ownerUid,
      brandId,
      campaignId,
      JSON.stringify(eligibleRecipientIds),
      eligibleRecipientIds.length,
      JSON.stringify(exclusionCounts),
      status,
      ts,
      ts,
    )

    const totalSuppressedOrNoConsent =
      exclusionCounts.missing_email_consent_or_sms_only +
      exclusionCounts.unsubscribed +
      exclusionCounts.hard_bounce +
      exclusionCounts.do_not_contact

    // M03 Security Rule: NEVER include suppressed/do-not-contact IDs in public summary or audience output!
    return {
      previewId,
      status,
      totalRawRows,
      uniqueCandidatesCount: uniqueCandidates.length,
      duplicatesRemovedCount,
      excludedByConsentOrBlockCount: totalSuppressedOrNoConsent,
      excludedAlreadyRegisteredCount: exclusionCounts.already_registered_or_purchased,
      exclusionReasonCounts: exclusionCounts,
      eligibleCount: eligibleRecipientIds.length,
      eligibleRecipientIds,
      templateDefects,
      externalEmailsSent: 0,
      summaryFa: `${eligibleRecipientIds.length.toLocaleString('fa-IR')} مخاطب واجد شرایط دریافت ایمیل هستند (${duplicatesRemovedCount.toLocaleString('fa-IR')} تکراری و ${(totalSuppressedOrNoConsent + exclusionCounts.already_registered_or_purchased).toLocaleString('fa-IR')} مورد به دلیل وضعیت رضایت/عدم دریافت کنار گذاشته شدند). هنوز هیچ ایمیلی ارسال نشده است.`,
    }
  }

  // T070: Purchase/Reply-triggered sequence stopper — once a contact buys, sales pitch follow-ups stop immediately!
  function evaluateLifecycleFollowupEligibility({
    recipientId,
    sequenceStep = 'followup_pitch_2',
    hasCompletedPurchase = false,
    hasRepliedDirectly = false,
    isSuppressed = false,
  }) {
    if (isSuppressed) return { shouldSend: false, stopReason: 'recipient_suppressed' }
    if (hasCompletedPurchase && sequenceStep.includes('pitch')) {
      return { shouldSend: false, stopReason: 'stopped_on_purchase_conversion' }
    }
    if (hasRepliedDirectly && sequenceStep.includes('automated_nudge')) {
      return { shouldSend: false, stopReason: 'paused_after_human_reply' }
    }
    return { shouldSend: true, recipientId, sequenceStep }
  }

  // T072: Pre-send fresh suppression recheck & per-recipient ESP delivery reconciliation!
  function verifyPreviewBeforeSendAndReconcile(
    ownerUid,
    { previewId, simulateEspResults = [] }, // [{ recipientId, espOutcome: 'accepted' | 'soft_bounce_failed' | 'unsubscribed_at_esp' }]
  ) {
    const row = get('SELECT * FROM creator_email_previews WHERE id = ? AND owner_uid = ?', previewId, ownerUid)
    if (!row) fail(404, 'پیش‌نمایش خبرنامه پیدا نشد.')
    if (row.status !== 'valid_preview') {
      fail(
        409,
        `این پیش‌نمایش دیگر معتبر نیست (${row.status})؛ پیش از ارسال، فهرست به‌روز مخاطبان باید دوباره تأیید شود.`,
      )
    }

    const accepted = []
    const failedDelivery = []
    const newlyUnsubscribed = []
    for (const r of simulateEspResults) {
      if (r.espOutcome === 'accepted') accepted.push(r.recipientId)
      else if (r.espOutcome === 'unsubscribed_at_esp') {
        newlyUnsubscribed.push(r.recipientId)
        recordDurableSuppression(ownerUid, { brandId: row.brand_id, recipientId: r.recipientId, reason: 'unsubscribed' })
      } else {
        failedDelivery.push(r.recipientId)
      }
    }
    return {
      previewId,
      acceptedCount: accepted.length,
      failedCount: failedDelivery.length,
      newlyUnsubscribedCount: newlyUnsubscribed.length,
      accepted,
      failedDelivery,
      newlyUnsubscribed,
    }
  }

  return {
    analyzeSearchIntentAndEvidenceGaps,
    buildLandingPageAndArticle,
    triggerSyntheticLandingConversionTest,
    stageInCmsAsDraftOrFileFallback,
    recordDurableSuppression,
    buildVerifiedEmailAudiencePreview,
    evaluateLifecycleFollowupEligibility,
    verifyPreviewBeforeSendAndReconcile,
  }
}
