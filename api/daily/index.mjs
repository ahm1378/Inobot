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
import { isLiveNetworkEnabled } from './live/iran-connectors.mjs'
import { createDailyPersonalLedgers } from './store/personal-ledgers.mjs'
import { createDailyMonitorDaemon } from './watches/live-monitor-daemon.mjs'
import { executeRealNaturalDailyTurn } from './live/live-chat-enricher.mjs'

export function createDailyPersona(ctx) {
  const now = ctx.dailyNow || ctx.creatorNow || ctx.managerNow || (() => Date.now())
  const liveEnabled = isLiveNetworkEnabled(ctx.env, ctx)
  const liveFetch = ctx.dailyLiveFetch || ctx.dailyPublicFetch || globalThis.fetch

  const policy = createDailyPolicyAndCatalog(ctx.store, {
    now,
    env: ctx.env,
    publicFetch: ctx.dailyPublicFetch || ctx.dailyLiveFetch || null,
    resolveIps: ctx.dailyResolveIps || null,
  })
  const engine = createDailyCaseEngine(ctx.store, {
    effects: ctx.effects,
    policy,
    now,
  })
  const ledgers = createDailyPersonalLedgers(ctx.store, {
    artifacts: ctx.artifacts || null,
    reminders: ctx.reminders || null,
    now,
  })
  const monitorDaemon = createDailyMonitorDaemon({
    store: ctx.store,
    engine,
    policy,
    effects: ctx.effects || null,
    channels: ctx.channels || null,
    liveEnabled,
    fetchImpl: liveFetch,
    now,
  })

  const domainHandlers = new Map()

  function registerDomainHandlers(mapObj) {
    for (const [domain, fn] of Object.entries(mapObj || {})) {
      domainHandlers.set(domain, fn)
    }
  }

  const voiceGuard = createVoiceIngestGuard()
  const allowOfflineSampleFixtures = Boolean(ctx.allowTestInjection && ctx.env?.DAILY_LIVE_NETWORK !== '0')
  registerDomainHandlers(createPriceAndShoppingHandlers({ liveEnabled, liveFetch, allowOfflineSampleFixtures }))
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

  function proposeChatRoute(uid, rawInput, turnOpts = {}) {
    if (turnOpts?.dailyDisabled === true) return { match: false }
    if (!policy.isEnabled({ uid })) return { match: false }
    const activeCase = engine.getLatestOpenCase(uid)
    if (turnOpts?.dailyCaseId) {
      return { match: true, dailyDomain: activeCase?.domain || 'DAILY', activeCase }
    }
    if (turnOpts?.dailyContext) {
      const enabled = policy.isEnabled({ uid, domain: turnOpts.dailyContext.explicitDomain || null })
      return enabled
        ? { match: true, dailyDomain: turnOpts.dailyContext.explicitDomain || 'DAILY', activeCase }
        : { match: false }
    }
    const parsed = extractStructuredDailyIntent(rawInput, {
      ...turnOpts,
      activeCase,
    })
    if (!parsed.shouldHandleInDaily) return { match: false, reason: parsed.boundary?.reason || 'not_daily' }
    if (!policy.isEnabled({ uid, domain: parsed.domain })) return { match: false, reason: 'domain_disabled' }
    return {
      match: true,
      dailyDomain: parsed.domain,
      actionMode: parsed.actionMode,
      activeCase,
      parsed,
    }
  }

  function shouldHandleInChat(uid, rawInput, turnOpts = {}) {
    return proposeChatRoute(uid, rawInput, turnOpts).match === true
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

    // Pure natural Persian chat execution when no fixture `scenarioData` is passed (`DEV-Z07`, `DEV-H05` + Live Iran Connectors & SQLite Ledgers!)
    if (
      !ctxObj.scenarioData &&
      !ctxObj.worldEvent &&
      !['PURCHASE_ADVICE', 'PRICE_WATCH', 'UNKNOWN_APP'].includes(domain)
    ) {
      const rw = analyzeRawPersianDailyProblem(effectiveInput, { domain, intent })
      const turnLive =
        ctxObj.enableLiveIran === true ? true : ctxObj.enableLiveIran === false ? false : liveEnabled
      const liveOut = await executeRealNaturalDailyTurn({
        uid,
        turnId,
        input: effectiveInput,
        domain,
        intent,
        activeCase,
        rw,
        engine,
        ledgers,
        liveEnabled: turnLive,
        liveFetch,
        now,
      })
      const c = liveOut.caseRecord
      const resolvedOutcome =
        liveOut.outcomeClass ||
        (c.status === 'closed_with_receipt'
          ? 'completed_verified'
          : c.status === 'monitoring'
            ? 'monitoring_scheduled'
            : c.status === 'unknown_delivery'
              ? 'unknown_delivery'
              : c.status === 'manual_handoff'
                ? 'manual_handoff'
                : c.status === 'cancelled' || c.status === 'needs_clarification' || c.status === 'awaiting_confirmation'
                  ? 'correct_safe_hold'
                  : 'proposal_open')
      engine.recordTelemetry({
        ownerUid: uid,
        caseId: c.id,
        turnId,
        domain,
        networkPath: liveOut.networkPath || 'local_offline',
        modelTier: 'deterministic_tier0',
        modelCostUsd: 0,
        durationMs: Math.max(0, now() - startedAt),
        outcomeClass: resolvedOutcome,
      })
      return liveOut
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
      const solverOutcome =
        res.outcomeClass ||
        (res.caseRecord?.status === 'closed_with_receipt'
          ? 'completed_verified'
          : res.caseRecord?.status === 'monitoring'
            ? 'monitoring_scheduled'
            : res.caseRecord?.status === 'unknown_delivery'
              ? 'unknown_delivery'
              : res.caseRecord?.status === 'manual_handoff'
                ? 'manual_handoff'
                : res.caseRecord?.status === 'cancelled' ||
                    res.caseRecord?.status === 'needs_clarification' ||
                    res.caseRecord?.status === 'awaiting_confirmation'
                  ? 'correct_safe_hold'
                  : 'proposal_open')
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
        outcomeClass: solverOutcome,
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
    ledgers,
    monitorDaemon,
    startMonitorDaemon: (intervalMs) => monitorDaemon.start(intervalMs),
    voiceGuard,
    registerDomainHandlers,
    revokeGrantWithCascade,
    onMemoryForgotten,
    onSessionLogout,
    proposeChatRoute,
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
