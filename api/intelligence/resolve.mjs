import { analyzePersianUtterance } from './normalize.mjs'
import { validateIntentFrame } from './frame.mjs'

function detectExplicitDeviceTarget(canonicalOuter) {
  const mentionsMac =
    /(?:روی\s+(?:مکم|مک\s+خودم|مک|لپ‌تاپم|لپ‌تاپ|سیستمم)|مکم\s+رو\s+چک|تو(?:ی)?\s+مکم|\bon\s+my\s+(?:mac|laptop)\b)/iu.test(
      canonicalOuter,
    ) && !/(?:مک\s+نه|لپ‌تاپ\s+نه)/u.test(canonicalOuter)
  const mentionsServer =
    /(?:روی\s+(?:سرور|ابر|کلود)|سرور\s+وصله|تو(?:ی)?\s+سرور|\bon\s+(?:the\s+)?(?:server|cloud)\b)/iu.test(
      canonicalOuter,
    ) && !/(?:سرور\s+نه|ابر\s+نه)/u.test(canonicalOuter)

  if (mentionsMac && !mentionsServer) return 'mac'
  if (mentionsServer && !mentionsMac) return 'server'
  return null
}

function detectCompoundConnectAndWork(utterance) {
  const aff = utterance.affirmativeText
  const m = aff.match(
    /(?:به\s+)?(جیمیل|مترمست|اسلک|تلگرام|تقویم(?:\s+گوگل)?|درایو)\S*\s+وصل\s+شو\s*(?:و\s*(?:بعد\s*)?|،\s*)?([\p{L}\d\s‌]{3,120})/u,
  )
  if (!m) return null
  const serviceRaw = m[1].trim()
  const followUpText = m[2].trim()
  if (!followUpText || /^(?:یا\s+نه|ببینم)$/u.test(followUpText)) return null
  return {
    serviceRaw,
    followUpText,
  }
}

/**
 * Pure Unified Pre-Execution Decision Resolver (`T023`, `plan.md`, `contracts/decision.md`).
 *
 * Collects zero-write proposals from all domains (`manager`, `creator`, `daily`, `developer`, `connections`),
 * enforces quote/negation boundaries so topic words never hijack explanation/authoring/troubleshooting goals,
 * and constructs a validated `IntentFrame` before any side-effecting handler runs.
 */
export function resolveUnifiedTurnDecision({
  scope,
  proposals = {},
  activeContext = {},
}) {
  const utterance = analyzePersianUtterance(scope.input)
  const constraints = utterance.prohibitionClauses.map(c => ({
    goalId: 'g1',
    appliesTo: ['g1'],
    operation: c.prohibitionOperation || 'general_restriction',
    polarity: 'deny',
    targetRef:
      /مترمست/u.test(c.canonical)
        ? 'service:mattermost'
        : /ایمیل|جیمیل/u.test(c.canonical)
          ? 'service:gmail'
          : /اسنپ/u.test(c.canonical)
            ? 'service:snapp'
            : /تپسی/u.test(c.canonical)
              ? 'service:tapsi'
              : null,
    scope: utterance.signals.isEphemeralThisTurnOnly
      ? 'turn'
      : utterance.signals.isPersistentRule
        ? 'persistent'
        : 'task',
    originSpan: c.raw.slice(0, 240),
  }))

  const deviceTarget = detectExplicitDeviceTarget(utterance.outerCanonical)
  const replyMode = /مفصل|کامل\s+با\s+محاسبه|با\s+جزئیات/u.test(utterance.outerCanonical)
    ? 'detailed'
    : /رسمی|اداری/u.test(utterance.outerCanonical)
      ? 'formal_draft'
      : /خسته|دودلم|ناراحتم|فقط\s+می‌خوام\s+حرف\s+بزنم/u.test(utterance.outerCanonical)
        ? 'empathetic'
        : 'brief'

  // 1. Compound "Connect to <service> and then <summarize/read>" (`P10`, `P11`, `T028`)
  const compound = detectCompoundConnectAndWork(utterance)
  if (compound && !proposals.manager?.match) {
    const frameCandidate = {
      schemaVersion: 1,
      speechActs: ['delegate_or_execute', 'summarize_or_extract', ...(constraints.length ? ['constrain'] : [])],
      goals: [
        {
          id: 'g1',
          operation: 'connect_service',
          subjectTopic: compound.serviceRaw,
          doneWhen: 'service_connection_verified',
          proofKind: 'live_observation',
        },
        {
          id: 'g2',
          operation: 'summarize_content',
          subjectTopic: compound.followUpText,
          dependsOn: ['g1'],
          doneWhen: 'summary_after_connection',
          proofKind: 'draft_text_inline',
        },
      ],
      constraints: constraints.map(c => ({ ...c, appliesTo: ['g1', 'g2'] })),
      openQuestions: [],
      next: {
        kind: 'compound_connect_then_goal',
        selectedDomain: 'connections',
        need: `verify_${compound.serviceRaw}_then_resume_goal`,
        targetRef: compound.serviceRaw,
      },
      replyMode,
    }
    const v = validateIntentFrame(frameCandidate)
    return {
      frame: v.frame,
      utterance,
      compound,
      competingProposals: [],
    }
  }

  // 2. Quoted-imperative summary (`D01`, `P13`), conceptual explanation (`P12`, `P15`, `P22`, `D03`),
  //    empathetic/casual talk (`P20`, `D29`), or pure text/prompt authoring (`P09`, `P16`, `P18`, `D02`)
  //    when NO media attachment is asking for Creator rendering!
  const isPureInlineTextOrExplanation =
    scope.attachments.length === 0 &&
    !activeContext.awaitingUrlFollowup &&
    (utterance.signals.hasQuoteSummary ||
      utterance.signals.hasExplanation ||
      (utterance.signals.hasAuthoring && !proposals.creator?.hasMultiDeliverableAssetRequest))

  if (isPureInlineTextOrExplanation) {
    const op = utterance.signals.hasQuoteSummary
      ? 'summarize_content'
      : utterance.signals.hasAuthoring
        ? 'draft_text'
        : 'explain_concept'
    const act = utterance.signals.hasQuoteSummary
      ? 'summarize_or_extract'
      : utterance.signals.hasAuthoring
        ? 'author_text'
        : 'ask_explanation'

    const frameCandidate = {
      schemaVersion: 1,
      speechActs: [act, ...(constraints.length ? ['constrain'] : [])],
      goals: [
        {
          id: 'g1',
          operation: op,
          subjectTopic: utterance.affirmativeText.slice(0, 140) || 'inline_request',
          doneWhen: 'inline_response_grounded',
          proofKind: 'draft_text_inline',
        },
      ],
      constraints,
      openQuestions: [],
      next: {
        kind: 'direct_model_turn',
        selectedDomain: 'chat_model',
        need: 'single_call_direct_answer',
      },
      replyMode,
    }
    return {
      frame: validateIntentFrame(frameCandidate).frame,
      utterance,
      competingProposals: [],
    }
  }

  // 3. Constraint-only steering message without an active target (`P19`: "این گزارش رو که گفتم برای جلسه‌ست، ایمیلش نکن")
  const hasAnyDomainProposal = Boolean(
    proposals.creator?.match ||
      proposals.manager?.match ||
      proposals.daily?.match ||
      (proposals.developer?.executable && proposals.developer?.hasExplicitSourceOrCommand) ||
      proposals.connection,
  )
  const hasAffirmativeWorkVerb =
    /(?:بساز|بنویس|بده|بگیر|بخر|پیدا|معرفی|بررسی|چک|خلاصه|جمع[\s‌]?بندی|تست|اصلاح|درست|وصل|حساب|تقسیم|دربیار|محاسبه|پایش|رصد|یادم|فشرده|zip|کوتاه)/iu.test(
      utterance.affirmativeText,
    )
  if (!hasAffirmativeWorkVerb && !hasAnyDomainProposal && constraints.length > 0 && !activeContext.hasActiveSteerableTarget) {
    const frameCandidate = {
      schemaVersion: 1,
      speechActs: ['constrain', 'steer_or_correct'],
      goals: [
        {
          id: 'g1',
          operation: 'steer_active_task',
          subjectTopic: utterance.affirmativeText.slice(0, 120) || 'unspecified_target',
          doneWhen: 'constraint_recorded_or_target_clarified',
          proofKind: 'draft_text_inline',
        },
      ],
      constraints,
      openQuestions: [
        {
          id: 'q_target',
          field: 'targetRef',
          questionFa: 'محدودیت عدم ارسال ثبت شد (هیچ ایمیلی ارسال نمی‌شود). منظور کدام گزارش یا پیش‌نویس است تا همان را علامت بزنم؟',
          options: [],
          changesActionOrCost: true,
        },
      ],
      next: {
        kind: 'clarify',
        selectedDomain: 'chat_model',
        need: 'identify_report_for_constraint',
      },
      replyMode,
    }
    return {
      frame: validateIntentFrame(frameCandidate).frame,
      utterance,
      clarifyReplyFa: frameCandidate.openQuestions[0].questionFa,
      competingProposals: [],
    }
  }

  // 4. Connection / Device Readiness Check (`P07`, `P08`, `D12`, `T034`, `T035`)
  if (proposals.connection) {
    const frameCandidate = {
      schemaVersion: 1,
      speechActs: ['inspect_status'],
      goals: [
        {
          id: 'g1',
          operation: 'inspect_connection_or_readiness',
          subjectTopic: proposals.connection.query || 'connection',
          deviceRef: deviceTarget ? `device:${deviceTarget}` : null,
          doneWhen: 'device_and_auth_evidence_checked',
          proofKind: 'live_observation',
        },
      ],
      constraints,
      openQuestions: [],
      next: {
        kind: 'inspect',
        selectedDomain: 'connections',
        need: 'read_authorized_connection_state',
        targetRef: deviceTarget ? `device:${deviceTarget}` : null,
      },
      replyMode,
    }
    return {
      frame: validateIntentFrame(frameCandidate).frame,
      utterance,
      deviceTarget,
      competingProposals: [],
    }
  }

  // 5. Evaluate pure domain proposals (`creator`, `manager`, `daily`, `developer`)
  const activeProposals = []
  if (proposals.creator?.match) activeProposals.push({ domain: 'creator', proposal: proposals.creator })
  if (proposals.manager?.match) activeProposals.push({ domain: 'manager', proposal: proposals.manager })
  if (proposals.daily?.match) activeProposals.push({ domain: 'daily', proposal: proposals.daily })
  if (proposals.developer?.executable && proposals.developer?.hasExplicitSourceOrCommand) {
    activeProposals.push({ domain: 'developer', proposal: proposals.developer })
  }

  if (activeProposals.length >= 1) {
    const chosen = activeProposals[0]
    const opMap = {
      creator: 'creator_campaign_goal',
      manager: 'manager_workspace_goal',
      daily:
        chosen.proposal.dailyDomain === 'PURCHASE_ADVICE'
          ? 'purchase_research'
          : chosen.proposal.dailyDomain === 'PRICE_WATCH'
            ? 'price_or_rate_watch'
            : chosen.proposal.dailyDomain === 'TECH'
              ? 'troubleshoot_device_or_app'
              : chosen.proposal.dailyDomain === 'AFTER'
                ? 'return_or_refund_followup'
                : chosen.proposal.dailyDomain === 'FIX'
                  ? 'repair_or_warranty_followup'
                  : 'daily_domain_assist',
      developer: 'code_or_test_task',
    }
    const frameCandidate = {
      schemaVersion: 1,
      speechActs: [
        chosen.proposal.dailyDomain === 'TECH' ? 'troubleshoot' : 'delegate_or_execute',
        ...(constraints.length ? ['constrain'] : []),
      ],
      goals: [
        {
          id: 'g1',
          operation: opMap[chosen.domain] || 'daily_domain_assist',
          subjectTopic: chosen.proposal.dailyDomain || chosen.domain,
          deviceRef: deviceTarget ? `device:${deviceTarget}` : null,
          doneWhen: 'domain_step_verified',
          proofKind: 'draft_text_inline',
        },
      ],
      constraints,
      openQuestions: [],
      next: {
        kind: 'execute_domain',
        selectedDomain: chosen.domain,
        targetRef: deviceTarget ? `device:${deviceTarget}` : null,
      },
      replyMode,
    }
    return {
      frame: validateIntentFrame(frameCandidate).frame,
      utterance,
      deviceTarget,
      chosenProposal: chosen,
      competingProposals: activeProposals.slice(1),
    }
  }

  // 6. Default open conversational / tool-assisted single-call model turn (`P02`, `P20`, `P23`, etc.)
  const frameCandidate = {
    schemaVersion: 1,
    speechActs: [
      utterance.signals.hasTroubleshooting ? 'troubleshoot' : 'casual_talk',
      ...(constraints.length ? ['constrain'] : []),
    ],
    goals: [
      {
        id: 'g1',
        operation: utterance.signals.hasTroubleshooting ? 'troubleshoot_device_or_app' : 'casual_conversation',
        subjectTopic: utterance.affirmativeText.slice(0, 120) || 'conversation',
        deviceRef: deviceTarget ? `device:${deviceTarget}` : null,
        doneWhen: 'helpful_grounded_turn',
        proofKind: 'draft_text_inline',
      },
    ],
    constraints,
    openQuestions: [],
    next: {
      kind: 'direct_model_turn',
      selectedDomain: 'chat_model',
      need: 'primary_model_response_or_tool',
      targetRef: deviceTarget ? `device:${deviceTarget}` : null,
    },
    replyMode,
  }
  return {
    frame: validateIntentFrame(frameCandidate).frame,
    utterance,
    deviceTarget,
    competingProposals: [],
  }
}
