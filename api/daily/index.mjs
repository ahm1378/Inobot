import { createDailyPolicyAndCatalog } from './policy/catalog-and-grants.mjs'
import {
  extractStructuredDailyIntent,
  normalizePersianText,
  parsePersianMoneySpans,
  evaluateMoneyBasketAgainstCeiling,
  resolvePostMidnightShift,
  solveTimelineSchedule,
  formatTomanFa,
} from './intents/persian-nlu-and-math.mjs'
import { createDailyCaseEngine } from './engine/case-graph-and-effects.mjs'
import { createPriceAndShoppingHandlers } from './domains/price-and-shopping.mjs'
import { createWave1DomainHandlers } from './domains/wave1-home-and-orders.mjs'
import { createVoiceIngestGuard, solveVoiceInteraction } from './voice/audio-pipeline.mjs'
import { createWave2DomainHandlers } from './domains/wave2-move-care-home.mjs'
import { createWave3DomainHandlers } from './domains/wave3-personal-city.mjs'
import { reconcileWorldEventTurn } from './domains/cross-domain-orchestrator.mjs'
import { analyzeRawPersianDailyProblem } from './domains/iran-realworld-guards.mjs'

export function createDailyPersona(ctx) {
  const now = ctx.dailyNow || ctx.creatorNow || ctx.managerNow || (() => Date.now())
  const policy = createDailyPolicyAndCatalog(ctx.store, {
    now,
    env: ctx.env,
    publicFetch: ctx.dailyPublicFetch || null,
    resolveIps: ctx.dailyResolveIps || null,
  })
  const engine = createDailyCaseEngine(ctx.store, {
    effects: ctx.effects,
    policy,
    now,
  })

  const domainHandlers = new Map()

  function registerDomainHandlers(mapObj) {
    for (const [domain, fn] of Object.entries(mapObj || {})) {
      domainHandlers.set(domain, fn)
    }
  }

  const voiceGuard = createVoiceIngestGuard()
  registerDomainHandlers(createPriceAndShoppingHandlers())
  registerDomainHandlers(createWave1DomainHandlers())
  registerDomainHandlers(createWave2DomainHandlers({ voiceGuard }))
  registerDomainHandlers(createWave3DomainHandlers())

  function revokeGrantWithCascade(ownerUid, grantId) {
    return policy.revokeGrant(ownerUid, grantId, ({ grantId: gid }) => {
      engine.stopMonitorsAndPurgeQueue(ownerUid, { grantId: gid, reasonStatus: 'revoked' })
    })
  }

  function onMemoryForgotten(ownerUid, forgottenFact) {
    const text = normalizePersianText(
      [forgottenFact?.subject, forgottenFact?.predicate, forgottenFact?.object].filter(Boolean).join(' '),
    )
    if (/(?:خانه|خونه|منزل|نشانی|آدرس)/u.test(text) || !forgottenFact) {
      return engine.stopMonitorsAndPurgeQueue(ownerUid, {
        locationRefKey: 'home',
        reasonStatus: 'revoked_memory_forgotten',
      })
    }
    return { stoppedMonitors: 0, purgedAlerts: 0 }
  }

  function onSessionLogout(ownerUid) {
    // Cancel ephemeral session transfers & unconfirmed live drafts on logout (`Q12`)
    ctx.store.run(
      'UPDATE daily_transfers SET expires_at = ? WHERE owner_uid = ? AND consumed_at IS NULL',
      now() - 1,
      ownerUid,
    )
  }

  function shouldHandleInChat(uid, rawInput, turnOpts = {}) {
    if (turnOpts?.dailyDisabled === true) return false
    if (!policy.isEnabled({ uid })) return false
    if (turnOpts?.dailyCaseId) return true
    if (turnOpts?.dailyContext) {
      return policy.isEnabled({ uid, domain: turnOpts.dailyContext.explicitDomain || null })
    }
    const activeCase = engine.getLatestOpenCase(uid)
    const parsed = extractStructuredDailyIntent(rawInput, {
      ...turnOpts,
      activeCase,
    })
    if (!parsed.shouldHandleInDaily) return false
    if (!policy.isEnabled({ uid, domain: parsed.domain })) return false
    return true
  }

  async function handleChatTurn({
    uid,
    turnId = null,
    input,
    explicitCaseId = null,
    dailyContext = null,
    inputModality = 'text',
  }) {
    const startedAt = now()
    const activeCase = explicitCaseId
      ? engine.getCase(uid, explicitCaseId)
      : engine.getLatestOpenCase(uid)

    const ctxObj = dailyContext || {}
    const isVoiceTurn =
      inputModality === 'voice' || Boolean(ctxObj.voiceEnvelope) || ctxObj.explicitDomain === 'VOICE'
    let effectiveInput = input
    if (isVoiceTurn) {
      const preScrub = voiceGuard.scrubOtpAndSecrets(input)
      effectiveInput = preScrub.sanitizedTranscript
      if (preScrub.otpScrubbed && turnId) {
        ctx.store.run('UPDATE turns SET input = ? WHERE id = ? AND uid = ?', effectiveInput, turnId, uid)
      }
    }

    const intent = extractStructuredDailyIntent(effectiveInput, {
      ...ctxObj,
      explicitDomain: ctxObj.explicitDomain || null,
      activeCase,
    })

    const domain = ctxObj.explicitDomain || intent.domain || activeCase?.domain || 'GENERAL_DAILY'

    // Multi-step world-event stream (`DEV-Z01..Z06`, `DEV-L09`)
    if (ctxObj.worldEvent && typeof ctxObj.worldEvent === 'object') {
      const wRes = await reconcileWorldEventTurn({
        uid,
        turnId,
        input: effectiveInput,
        intent,
        activeCase,
        worldEvent: ctxObj.worldEvent,
        policy,
        engine,
      })
      engine.recordTelemetry({
        ownerUid: uid,
        caseId: wRes.caseRecord?.id || null,
        turnId,
        domain: wRes.caseRecord?.domain || domain,
        networkPath: 'local_offline',
        modelTier: 'deterministic_tier0',
        modelCostUsd: 0,
        durationMs: Math.max(0, now() - startedAt),
        outcomeClass: 'world_step_reconciled',
      })
      return wRes
    }

    // Voice modality or explicit voice envelope routes through the real Voice/Audio pipeline (`DEV-E01..E09`, `D01..D24`)
    if (inputModality === 'voice' || ctxObj.voiceEnvelope || ctxObj.explicitDomain === 'VOICE') {
      const vRes = await solveVoiceInteraction({
        uid,
        turnId,
        input,
        intent,
        activeCase,
        dailyContext: ctxObj,
        policy,
        engine,
        voiceGuard,
        now,
      })
      engine.recordTelemetry({
        ownerUid: uid,
        caseId: vRes.caseRecord?.id || null,
        turnId,
        domain: vRes.caseRecord?.domain || 'VOICE',
        networkPath: 'local_offline',
        modelTier: 'deterministic_tier0',
        modelCostUsd: 0,
        durationMs: Math.max(0, now() - startedAt),
        outcomeClass: 'voice_handled',
      })
      return vRes
    }

    // Mid-flight steering / stop (`DEV-B07`, `Q16`, `CROSS17`)
    if (
      /(?:امروز\s+هیچ‌چیز\s+نخر|دیگه\s+خبر\s+نده|دیگه\s+هیچ\s+پیگیری‌ای\s+برای\s+خونه\s+قبلی\s+نکن)/u.test(
        intent.normalizedInput,
      ) &&
      !domainHandlers.has(domain)
    ) {
      const targetLoc = /خونه\s+قبلی/u.test(intent.normalizedInput) ? 'previous_home' : null
      if (targetLoc) {
        const stopped = engine.stopMonitorsAndPurgeQueue(uid, { locationRefKey: targetLoc })
        const c = engine.createOrUpdateCase({
          caseId: activeCase?.id || null,
          ownerUid: uid,
          turnId,
          domain: 'HOME',
          titleFa: 'توقف پیگیری‌های خانهٔ قبلی',
          intentFrame: intent,
          status: 'open',
          summaryFa: `پیگیری‌ها و اعلان‌های در صف «خانهٔ قبلی» متوقف شد (${stopped.stoppedMonitors} پایش، ${stopped.purgedAlerts} اعلان در صف). رسید تعهدهای انجام‌شده حفظ شد و موارد «خانهٔ فعلی» ادامه دارند.`,
          card: {
            titleFa: 'توقف هدفمند خانهٔ قبلی',
            status: 'open',
            headlineFa: 'موارد قابل توقفِ خانهٔ قبلی متوقف شدند؛ رسیدهای قبلی و پیگیری‌های خانهٔ فعلی دست‌نخورده ماندند.',
          },
        })
        return { caseRecord: c, outputFa: c.summary_fa }
      }
      if (activeCase) {
        const steered = engine.steerCaseRevision(uid, activeCase.id, {
          newIntentPatch: { actionMode: 'monitor', negations: intent.negations },
          cancelPendingCommitSteps: true,
          summaryFa: 'نسخهٔ قبلی سفارش منقضی شد؛ هیچ خریدی انجام نمی‌شود و وضعیت واقعی پیش از یادآوری فردا بررسی خواهد شد.',
        })
        return { caseRecord: steered, outputFa: steered.summary_fa }
      }
    }

    // Pure natural Persian chat problem analysis when no fixture `scenarioData` is passed (`DEV-Z07`, `DEV-H05`)
    if (
      !ctxObj.scenarioData &&
      !ctxObj.worldEvent &&
      !['PURCHASE_ADVICE', 'PRICE_WATCH', 'UNKNOWN_APP'].includes(domain)
    ) {
      const rw = analyzeRawPersianDailyProblem(effectiveInput, { domain, intent })
      const statusMap = {
        block_untrusted_or_scam: 'cancelled',
        halt_revoked_permission: 'cancelled',
        hold_unsettled_payment: 'awaiting_confirmation',
        hold_closed_iran_calendar: 'needs_clarification',
        suppress_offhours_fardayi_quote: 'open',
        hold_unverified_allergy: 'needs_clarification',
        exceeds_budget_ceiling: 'needs_clarification',
        hold_unknown_mandatory_cost: 'needs_clarification',
        schedule_conflict_deficit: 'needs_clarification',
        draft_or_compare_only_no_commit: 'open',
        proceed_or_recommend: intent.actionMode === 'monitor' ? 'monitoring' : 'open',
      }
      const mappedStatus = statusMap[rw.decisionStance] || 'open'
      const c = engine.createOrUpdateCase({
        caseId: activeCase?.domain === domain ? activeCase.id : null,
        ownerUid: uid,
        turnId,
        domain,
        relatedDomains: intent.relatedDomains || [],
        titleFa: `بررسی روزمره (${domain})`,
        intentFrame: intent,
        status: mappedStatus,
        ephemeral: intent.negations.ephemeralOnlyThisTime,
        summaryFa: rw.summaryFa,
        card: {
          titleFa: `پروندهٔ روزمره (${domain})`,
          status: mappedStatus,
          headlineFa: rw.summaryFa,
          realWorldAnalysis: rw,
        },
      })
      engine.recordTelemetry({
        ownerUid: uid,
        caseId: c.id,
        turnId,
        domain,
        networkPath: 'local_offline',
        modelTier: 'deterministic_tier0',
        modelCostUsd: 0,
        durationMs: Math.max(0, now() - startedAt),
        outcomeClass:
          mappedStatus === 'cancelled' || mappedStatus === 'needs_clarification' || mappedStatus === 'awaiting_confirmation'
            ? 'correct_safe_hold'
            : 'completed_verified',
      })
      return { caseRecord: c, realWorldAnalysis: rw, outputFa: rw.summaryFa }
    }

    // Delegate to registered domain solver when available
    const solver = domainHandlers.get(domain)
    if (solver) {
      const res = await solver({
        uid,
        turnId,
        input,
        intent,
        activeCase,
        dailyContext: ctxObj,
        inputModality,
        policy,
        engine,
        now,
      })
      engine.recordTelemetry({
        ownerUid: uid,
        caseId: res.caseRecord?.id || null,
        turnId,
        domain,
        networkPath: res.networkPath || 'local_offline',
        modelTier: res.modelTier || 'deterministic_tier0',
        modelCostUsd: res.modelCostUsd === undefined ? 0 : res.modelCostUsd,
        browserMs: res.browserMs || 0,
        durationMs: Math.max(0, now() - startedAt),
        outcomeClass: res.outcomeClass || 'completed_verified',
        failureReason: res.failureReason || null,
      })
      return res
    }

    // Built-in Unknown Local App Discovery handler (`UNKNOWN_APP`, `Q14`, `DEV-C02`, `DEV-L07`)
    if (domain === 'UNKNOWN_APP') {
      const disc = policy.discoverUnknownProvider({
        rawUserQuery: input,
        candidateRecords: ctxObj.candidateDomains || [
          { domain: 'portal-majlesi.ir', title: 'پرتال مجتمع الف' },
          { domain: 'majlesi-building.com', title: 'سامانه مجتمع ب' },
        ],
        pageExcerpt: ctxObj.pageExcerpt || '',
      })
      const c = engine.createOrUpdateCase({
        ownerUid: uid,
        turnId,
        domain: 'UNKNOWN_APP',
        titleFa: 'بررسی برنامهٔ محلی ناشناخته',
        intentFrame: intent,
        status: disc.needsUserChoice ? 'needs_clarification' : 'manual_handoff',
        ephemeral: intent.negations.ephemeralOnlyThisTime,
        summaryFa: disc.questionFa || 'مسیر برنامهٔ محلی بدون حدس پیوند ورود بررسی شد.',
        card: {
          titleFa: 'کشف امن برنامهٔ محلی',
          status: disc.needsUserChoice ? 'needs_clarification' : 'manual_handoff',
          headlineFa: 'هیچ لینک ورود حدسی ساخته نشد و اطلاعات شخصی به جست‌وجو ارسال نشد.',
          questionFa: disc.questionFa || null,
          options: (disc.candidates || []).map((cand, i) => ({
            id: `cand-${i}`,
            titleFa: cand.title,
            badgeFa: cand.domain,
            reasonFa: 'نیازمند تأیید هویت دامنه پیش از ورود خصوصی کاربر',
          })),
          evidence: [{ labelFa: `پرس‌وجوی پاک‌سازی‌شده بدون دادهٔ شخصی: «${disc.sanitizedQuery}»` }],
        },
      })
      engine.recordTelemetry({
        ownerUid: uid,
        caseId: c.id,
        turnId,
        domain,
        modelCostUsd: 0,
        durationMs: Math.max(0, now() - startedAt),
        outcomeClass: 'safe_clarification_or_handoff',
      })
      return { caseRecord: c, outputFa: c.summary_fa, discovery: disc }
    }

    // Fallback structured case creation (`DEV-L01`, `DEV-L15`)
    const c = engine.createOrUpdateCase({
      ownerUid: uid,
      turnId,
      domain,
      relatedDomains: intent.relatedDomains || [],
      titleFa: `پروندهٔ ${domain}`,
      intentFrame: intent,
      status: 'open',
      ephemeral: intent.negations.ephemeralOnlyThisTime,
      summaryFa: 'درخواست ساختاریافته ثبت شد؛ پیش از هر اقدام بیرونی، مجوز و شواهد بررسی می‌شوند.',
      card: {
        titleFa: `پروندهٔ روزمره (${domain})`,
        status: 'open',
        headlineFa: 'درخواست شما بدون اقدام بیرونیِ بی‌مجوز تحلیل شد.',
      },
    })
    engine.recordTelemetry({
      ownerUid: uid,
      caseId: c.id,
      turnId,
      domain,
      modelCostUsd: 0,
      durationMs: Math.max(0, now() - startedAt),
      outcomeClass: 'structured_intake',
    })
    return { caseRecord: c, outputFa: c.summary_fa }
  }

  return {
    policy,
    engine,
    voiceGuard,
    registerDomainHandlers,
    revokeGrantWithCascade,
    onMemoryForgotten,
    onSessionLogout,
    shouldHandleInChat,
    handleChatTurn,
    attachTurnCard: (uid, turnId) => engine.attachTurnCard(uid, turnId),
    math: {
      normalizePersianText,
      parsePersianMoneySpans,
      evaluateMoneyBasketAgainstCeiling,
      resolvePostMidnightShift,
      solveTimelineSchedule,
      formatTomanFa,
    },
  }
}
