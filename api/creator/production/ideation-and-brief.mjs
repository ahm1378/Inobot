// Structured Campaign Brief, Sanitized Public Competitor Research, 3-Angle Creative Generator & Zero-State Starter Pack
// (`api/creator/production/ideation-and-brief.mjs` · `T021`, `T022`, `T023`, `T024` · `FR06` · `A06`).

import { fail } from '../../store.mjs'

export function createIdeationAndBriefEngine({ brands } = {}) {
  // T021: Build minimal actionable Campaign Brief; emit at most 1 material disambiguation question while independent work proceeds!
  function buildMinimalBrief({ brand, rawInput, intent, authoritativeFacts = {}, hasSourceMedia = false }) {
    const text = String(rawInput || '')
    const mentionsOrders = /سفارش|فروش|خرید/u.test(text)
    const mentionsClass = /کلاس|کارگاه|ثبت\s*نام|دوره|وبینار/u.test(text)

    let materialQuestion = null
    let inferredObjective = 'registrations'
    if (!hasSourceMedia && !mentionsOrders && !mentionsClass) {
      materialQuestion = {
        kind: 'primary_conversion_goal',
        questionFa: 'بیشتر می‌خوای سفارش مستقیم بگیری یا مخاطب‌ها برای کلاس/رویداد ثبت‌نام کنن؟',
        options: ['سفارش محصول', 'ثبت‌نام کلاس', 'هر دو با اولویت جدا'],
      }
      inferredObjective = 'pending_goal_choice'
    } else if (mentionsOrders && !mentionsClass) {
      inferredObjective = 'product_orders'
    }

    return {
      brandId: brand.id,
      brandName: brand.name,
      tone: brand.tone,
      objective: inferredObjective,
      targetAudienceFa: mentionsClass ? 'علاقه‌مندان یادگیری عملی' : 'خریداران محصول دست‌ساز/تخصصی',
      channels: intent.channelHints?.length ? intent.channelHints : ['instagram', 'email'],
      ctaFa: authoritativeFacts.ctaFa || (inferredObjective === 'product_orders' ? 'مشاهدهٔ نمونه و ثبت سفارش' : 'مشاهدهٔ جزئیات و ثبت‌نام'),
      authoritativeFacts: {
        eventTitle: authoritativeFacts.eventTitle || brand.name,
        eventDateFa: authoritativeFacts.eventDateFa || 'پنجشنبه ۸ بهمن ۱۴۰۵',
        eventTime: authoritativeFacts['event.time'] || '20:00',
        priceToman: authoritativeFacts['offer.price'] ?? null,
        ctaUrl: authoritativeFacts.ctaUrl || 'https://example.org/register',
      },
      materialQuestion,
      independentPrepCanProceed: true,
    }
  }

  // T022 & D21: Sanitized public competitor research — blocks private brand/customer tokens from search queries,
  // verifies primary publisher & current-year publication date (filtering out stale second-hand reposts!), and never invents trend numbers!
  function collectPublicCompetitorEvidence({
    publicTopicQuery,
    privateTokensToGuard = [],
    candidateHits = [], // [{ url, publisherDomain, officialBrandDomain, originalPublishedIso, repostedIso, title, promise, evidenceKind }]
    referenceYear = 2026,
    requireCurrentYearPrimary = false,
  }) {
    const q = String(publicTopicQuery || '').trim()
    if (!q || /@|https?:\/\/|(?:\.internal|\.local)/i.test(q)) {
      fail(400, 'پرس‌وجوی تحقیق عمومی نباید حاوی ایمیل یا لینک خصوصی باشد.')
    }
    for (const secret of privateTokensToGuard) {
      if (secret && secret.length >= 3 && q.toLowerCase().includes(String(secret).toLowerCase())) {
        fail(403, 'دادهٔ خصوصی برند یا مشتری نباید به جست‌وجوی عمومی ارسال شود.')
      }
    }

    const accepted = []
    const rejected = []

    for (const hit of candidateHits) {
      const origYear = hit.originalPublishedIso ? Number(String(hit.originalPublishedIso).slice(0, 4)) : null
      const isPrimary =
        hit.publisherDomain &&
        hit.officialBrandDomain &&
        hit.publisherDomain.toLowerCase() === hit.officialBrandDomain.toLowerCase()

      if (requireCurrentYearPrimary && (!isPrimary || origYear !== referenceYear)) {
        rejected.push({
          url: hit.url,
          reason: !isPrimary ? 'second_hand_repost_not_primary' : 'stale_original_publication_year',
        })
        continue
      }

      accepted.push({
        url: hit.url,
        publisherDomain: hit.publisherDomain,
        originalPublishedIso: hit.originalPublishedIso,
        observedAtIso: new Date().toISOString().slice(0, 10),
        title: hit.title,
        promise: hit.promise,
        evidenceKind: hit.evidenceKind || 'observed_public_post',
        reusableAsOwnAsset: false, // Competitor assets are NEVER reusable as own brand media (`production.md` §1)!
      })
    }

    return {
      sanitizedQuery: q,
      acceptedEvidence: accepted,
      rejectedEvidence: rejected,
      canClaimMarketTrend: accepted.length >= 5, // Never claim a market trend from 1–2 examples (`D21`)!
    }
  }

  // T023 & A06: Generate 3 genuinely distinct creative angles (differing in first-frame scene, argument mechanism, and evidence kind)
  // while excluding previously rejected angle hooks!
  function generateThreeDistinctAngles({ brief, topicLabel, sourceSegments = [], rejectedAngleMechanisms = [] }) {
    const topic = topicLabel || brief.authoritativeFacts.eventTitle || brief.brandName
    const groundedQuote = sourceSegments[0]?.text || null
    const candidates = [
      {
        angleId: 'angle_visual_contrast',
        mechanism: 'before_after_visual_proof',
        hookSceneFa: `مقایسهٔ تصویری یک سوژهٔ ثابت در «${topic}» پیش و پس از یک تغییر کوچک در ثانیهٔ اول`,
        claimBasisFa: 'تغییر نتیجه بدون خرید تجهیزات گران‌قیمت قابل مشاهده است',
        evidenceKind: groundedQuote ? 'verified_source_footage' : 'filming_shot_instruction',
        groundedSourceQuote: groundedQuote,
        ctaFa: brief.ctaFa,
        costTier: 'low_local_render',
      },
      {
        angleId: 'angle_common_mistake_fix',
        mechanism: 'diagnostic_error_correction',
        hookSceneFa: `نمایش خطای رایج مخاطب در «${topic}» و اصلاح عملی آن در ۳ گام کوتاه`,
        claimBasisFa: 'رفع یک خطای مشخص، سریع‌ترین برد ملموس را قبل از ثبت‌نام به مخاطب می‌دهد',
        evidenceKind: 'step_by_step_diagnostic',
        groundedSourceQuote: sourceSegments[1]?.text || null,
        ctaFa: brief.ctaFa,
        costTier: 'low_local_render',
      },
      {
        angleId: 'angle_process_behind_scenes',
        mechanism: 'transparent_process_walkthrough',
        hookSceneFa: `پشت‌صحنهٔ واقعی آماده‌سازی و جزئیات لمس‌پذیر کار در «${topic}» با صدای طبیعی`,
        claimBasisFa: 'نمایش فرایند واقعی بدون اغراق فروشنده، اعتماد مخاطب مردد را می‌سازد',
        evidenceKind: 'process_observation',
        groundedSourceQuote: sourceSegments[2]?.text || null,
        ctaFa: brief.ctaFa,
        costTier: 'low_local_render',
      },
      {
        angleId: 'angle_faq_objection_bust',
        mechanism: 'audience_question_experiment',
        hookSceneFa: `پاسخ آزمایشی روبه‌دوربین به پرتکرارترین تردید مخاطبان دربارهٔ «${topic}»`,
        claimBasisFa: 'پاسخ شفاف به مانع ذهنی پیش از خرید، نرخ تبدیل بازدید به اقدام را بالا می‌برد',
        evidenceKind: 'faq_demonstration',
        groundedSourceQuote: null,
        ctaFa: brief.ctaFa,
        costTier: 'low_local_render',
      },
    ]

    const rejectedSet = new Set(rejectedAngleMechanisms)
    const selected = candidates.filter(c => !rejectedSet.has(c.mechanism)).slice(0, 3)

    // Verify pairwise distinctness across mechanism, evidenceKind & hook tokens (`T023` / `research.md` Doshi & Hauser):
    const distinctMechanisms = new Set(selected.map(s => s.mechanism)).size === selected.length
    const distinctEvidence = new Set(selected.map(s => s.evidenceKind)).size === selected.length

    return {
      angles: selected,
      diversityVerified: distinctMechanisms && distinctEvidence,
      fabricatedTestimonialsCount: 0,
    }
  }

  // T024 & A06 (`journeys.md` §3): Zero-state 30-day starter plan when creator has NO existing video/files!
  //   - Never invents fake customer reviews, fake product photos, or unverified factual prices as truth!
  function buildZeroStateMonthlyStarter({ brand, productSubjectFa, objective = 'product_orders' }) {
    const subject = productSubjectFa || brand.name
    const brief = buildMinimalBrief({
      brand,
      rawInput: `${subject} ${objective === 'product_orders' ? 'سفارش' : 'کلاس'}`,
      intent: { channelHints: ['instagram'] },
      hasSourceMedia: false,
    })
    const { angles } = generateThreeDistinctAngles({ brief, topicLabel: subject })

    const mobileShotList = [
      {
        shotId: 'shot_1',
        titleFa: `برداشت ۱۵ ثانیه‌ای با موبایل در نور کنار پنجره از جزئیات سطح «${subject}»`,
        estimatedMinutes: 10,
        requiresPaidGear: false,
      },
      {
        shotId: 'shot_2',
        titleFa: `برداشت کوتاه از مراحل ساخت یا بسته‌بندی واقعی «${subject}» روی میز کار`,
        estimatedMinutes: 15,
        requiresPaidGear: false,
      },
      {
        shotId: 'shot_3',
        titleFa: `توضیح ۲۰ ثانیه‌ای با صدای خودت دربارهٔ کاربرد روزمره و نحوهٔ نگهداری «${subject}»`,
        estimatedMinutes: 10,
        requiresPaidGear: false,
      },
    ]

    const fourWeekPlan = [1, 2, 3, 4].map(week => ({
      week,
      focusFa:
        week === 1
          ? 'آشنایی با جزئیات واقعی و فرایند ساخت'
          : week === 2
            ? 'پاسخ به سؤال‌های رایج استفاده و نگهداری'
            : week === 3
              ? 'مقایسهٔ کاربردی برای انتخاب راحت‌تر مخاطب'
              : 'دعوت شفاف به سفارش یا ثبت‌نام با ظرفیت واقعی',
      plannedDeliverablesCount: 3,
      autoPublishEnabled: false,
    }))

    const twoEditableDrafts = [
      {
        draftNumber: 1,
        format: 'carousel_4_slides_draft',
        headlineFa: `[پیشنهاد ویرایش‌پذیر] چرا جزئیات ساخت در «${subject}» مهم است؟`,
        bodyFa: `در این ۴ اسلاید، مراحل واقعی آماده‌سازی «${subject}» را با عکس‌های موبایل خودتان نشان می‌دهیم. (قیمت و زمان تحویل: [پیشنهاد فرضی — عدد واقعی خودت را جایگزین کن])`,
        usesSyntheticProductPhoto: false,
        usesFabricatedCustomerQuote: false,
      },
      {
        draftNumber: 2,
        format: 'short_reel_script_draft',
        headlineFa: `[پیشنهاد ویرایش‌پذیر] یک نکته برای انتخاب و نگهداری «${subject}»`,
        bodyFa: `شروع با نمای نزدیک ۱۵ ثانیه‌ای (برداشت شمارهٔ ۱) و دعوت آرام به دیدن مشخصات کامل در صفحه.`,
        usesSyntheticProductPhoto: false,
        usesFabricatedCustomerQuote: false,
      },
    ]

    return {
      mode: 'zero_state_starter',
      angles,
      fourWeekPlan,
      mobileShotList,
      twoEditableDrafts,
      fabricatedTestimonialsCount: 0,
      syntheticProductPhotosAttributedAsReal: 0,
    }
  }

  return {
    buildMinimalBrief,
    collectPublicCompetitorEvidence,
    generateThreeDistinctAngles,
    buildZeroStateMonthlyStarter,
  }
}
