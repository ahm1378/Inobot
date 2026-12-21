// Manager Workspace Subsystem Coordinator (`api/manager/index.mjs` — G0 + G1, extendable through G2–G5).
//
// Connects:
//   - `authority` (`T009–T012`): Tenant/workspace isolation, 4-tier central authority, public-search firewall, canary leak scan
//   - `semantic` (`T005–T006`): Pluggable semantic & constraint extractor (zero sample-sentence hardcoding!)
//   - `goals` (`T006–T008`): Durable versioned `ManagerGoal`, server-issued option cards, steering/refinement & side-question safety
//   - `discovery` & `sessions` & `mattermost` (`T013–T032`): Subpath/invite-safe Mattermost discovery, bound private login with
//     vision blackout, encrypted persistent vs ephemeral RAM-only sessions, zero-side-effect read probes, boundary pagination & threads
//   - `attention` (`T033–T036`): Thread classification (`needs_my_reply`, `my_commitment`, `resolved`, `info_or_untrusted`),
//     ACL-checked evidence brief, and private local drafts (`0` remote writes!)

import { createManagerAuthority, makeCorrelationId } from './policy/authority.mjs'
import { createSemanticExtractor, analyzeCompositionalIntent } from './intents/semantic.mjs'
import { createManagerGoalStore } from './goals/store.mjs'
import { createManagerSessionVault } from './auth/sessions.mjs'
import {
  probeMattermostInstance,
  resolveMattermostBaseUrl,
  buildMattermostDiscoveryOptions,
} from './connectors/mattermost-discovery.mjs'
import { createMattermostConnector, computeLocalSinceYesterdayUtcMs } from './connectors/mattermost.mjs'
import { createAttentionBriefEngine } from './work/attention-brief.mjs'
import { createCommitmentsEngine } from './work/commitments.mjs'
import { createManagerDeliveryEngine } from './delivery/approvals-and-effects.mjs'
import { createManagerRulesEngine } from './routines/rules-engine.mjs'
import { createCatalogAndDiscoveryEngine } from './discovery/catalog-and-official.mjs'
import { createOfficialTransportsEngine } from './connectors/official-transports.mjs'
import { createSkilledBrowserEngine } from './browser/skilled-teaching.mjs'
import { createEnterpriseAndPilotEngine } from './enterprise/network-and-pilot.mjs'
import { createDecisionsAndProductEngine } from './intelligence/decisions-and-product.mjs'
import { createMetricsAndExperimentsEngine } from './intelligence/metrics-and-experiments.mjs'
import { createFinanceAndSlaEngine } from './intelligence/finance-and-sla.mjs'
import { createAdviceAndMemoryEngine } from './intelligence/advice-and-memory.mjs'
import { createCostAndRoutingEngine } from './ops/cost-and-routing.mjs'
import { createReleaseAndLifecycleEngine } from './ops/release-and-lifecycle.mjs'
import { createOnboardingFunnelRecorder } from './ops/holdout-benchmark.mjs'
import { createEffectsLedger } from '../effects.mjs'
import { analyzePersianUtterance } from '../intelligence/normalize.mjs'
import { fail } from '../store.mjs'

export function createManagerWorkspace(ctx) {
  const { store, env = process.env } = ctx
  const now = ctx.managerNow || Date.now
  const fetchFn = ctx.managerFetch || globalThis.fetch
  const allowLocalTestLoopback = env.MANAGER_ALLOW_LOCAL_TEST_URLS === '1' || Boolean(ctx.managerAllowLocalUrls)

  const authority = createManagerAuthority(store, { now })
  const semantic = createSemanticExtractor({ llmExtractor: ctx.managerLlmExtractor || null })
  const goals = createManagerGoalStore(store, { authority, now })
  const sessions = createManagerSessionVault(store, { authority, now })
  const mattermost = createMattermostConnector(store, { authority, sessions, fetchFn, now })
  const attention = createAttentionBriefEngine(store, { authority, sessions, mattermost, now })
  const effects = ctx.effects || createEffectsLedger(store, { now })
  const commitments = createCommitmentsEngine(store, { authority, now })
  const delivery = createManagerDeliveryEngine(store, {
    authority,
    sessions,
    attention,
    effects,
    fetchFn,
    now,
  })
  const rules = createManagerRulesEngine(store, {
    authority,
    sessions,
    effects,
    now,
  })
  const catalog = createCatalogAndDiscoveryEngine({ authority, now })
  const transports = createOfficialTransportsEngine(store, { authority, effects, now })
  const browserTeaching = createSkilledBrowserEngine(store, { authority, now })
  const enterprisePilot = createEnterpriseAndPilotEngine(store, { authority, catalog, now })
  const decisions = createDecisionsAndProductEngine(store, { authority, now })
  const metrics = createMetricsAndExperimentsEngine(store, { authority, now })
  const financeSla = createFinanceAndSlaEngine({ authority })
  const adviceMemory = createAdviceAndMemoryEngine(store, { authority, now })
  const costRouting = createCostAndRoutingEngine(store, { authority, now })
  const lifecycle = createReleaseAndLifecycleEngine(store, { authority, sessions, mattermost, now })
  const onboardingFunnel = createOnboardingFunnelRecorder(store, { now })

  store.db.exec(`
    CREATE TABLE IF NOT EXISTS manager_turn_links (
      turn_id TEXT PRIMARY KEY,
      owner_uid TEXT NOT NULL,
      goal_id TEXT NOT NULL,
      goal_revision INTEGER NOT NULL,
      created_at INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS mgr_turn_goal ON manager_turn_links(owner_uid, goal_id);
  `)

  function linkTurnToGoal(ownerUid, turnId, goalId, goalRevision) {
    if (!turnId) return
    store.run(
      `INSERT OR REPLACE INTO manager_turn_links(turn_id, owner_uid, goal_id, goal_revision, created_at)
       VALUES (?, ?, ?, ?, ?)`,
      turnId,
      ownerUid,
      goalId,
      goalRevision,
      now(),
    )
  }

  // Pure zero-write proposal generator (`T021` · `005-intelligence`):
  // Never inserts workspace/goal rows and never matches a service mentioned ONLY inside a prohibition clause or quote (`P18`).
  function proposeChatRoute(uid, rawInput) {
    if (typeof rawInput !== 'string' || !rawInput.trim() || rawInput.trimStart().startsWith('/')) {
      return { match: false }
    }
    const ws = authority.peekWorkspace(uid)
    const activeGoal = ws ? goals.getLatestActiveGoal(uid, ws.id) : null
    const knownConnections = ws ? sessions.listConnections(uid, ws.id) : []
    const utterance = analyzePersianUtterance(rawInput)

    // 1. Active ManagerGoal awaiting an instance URL
    const fullIntent = analyzeCompositionalIntent(rawInput, { activeGoal, knownConnections })
    if (
      activeGoal &&
      ['needs_instance', 'needs_org_approval', 'needs_visibility_or_url'].includes(activeGoal.status) &&
      (fullIntent.extractedInstance || /^https?:\/\//i.test(rawInput.trim()))
    ) {
      return { match: true, reason: 'url_followup', activeGoal, intent: fullIntent, isUrlFollowup: true }
    }

    // 2. Active ManagerGoal refinement / cancel / side_question
    if (activeGoal && ['refinement', 'cancel', 'side_question'].includes(fullIntent.controlKind)) {
      return { match: true, reason: 'active_goal_control', activeGoal, intent: fullIntent }
    }

    // 3. Guard against pure authoring, conceptual explanation, or quoted-only/prohibition-only service mentions (`P18`)
    if (
      !activeGoal &&
      (utterance.signals.hasQuoteSummary ||
        utterance.signals.hasExplanation ||
        (utterance.signals.hasAuthoring && !/(?:وصل\s+شو|منتظر\s+جواب|پیام‌های|خلاصه\s+کن|جمع‌بندی\s+کن|چک\s+کن|ببین\s+کی)/u.test(utterance.affirmativeText)))
    ) {
      return { match: false, reason: 'authoring_or_explanation_only' }
    }

    // Evaluate service candidates strictly on non-quoted, non-prohibition `affirmativeText`!
    const affirmativeIntent = analyzeCompositionalIntent(utterance.affirmativeText || '', {
      activeGoal,
      knownConnections,
    })

    if (affirmativeIntent.serviceCandidate?.canonicalId === 'mattermost') {
      return { match: true, reason: 'affirmative_mattermost_goal', activeGoal, intent: fullIntent }
    }
    if (affirmativeIntent.serviceCandidate && !affirmativeIntent.serviceCandidate.knownInCatalog) {
      return { match: true, reason: 'affirmative_custom_software', activeGoal, intent: fullIntent }
    }
    if (affirmativeIntent.ambiguities.length > 0 || fullIntent.contradictionQuestionFa) {
      return { match: true, reason: 'manager_ambiguity_or_contradiction', activeGoal, intent: fullIntent }
    }

    return { match: false }
  }

  // Decide whether a `POST /api/chat` message should be handled by the durable Manager Goal workflow
  // without breaking pre-existing standalone coding/MCP/CSV shortcuts!
  function shouldHandleInChat(uid, rawInput) {
    const proposal = proposeChatRoute(uid, rawInput)
    if (!proposal.match) return false
    const ws = authority.ensureWorkspace(uid)
    const activeGoal = goals.getLatestActiveGoal(uid, ws.id)
    const knownConnections = sessions.listConnections(uid, ws.id)
    return {
      match: true,
      ws,
      activeGoal,
      knownConnections,
      intent: proposal.intent,
      isUrlFollowup: Boolean(proposal.isUrlFollowup),
    }
  }

  // Automatically continue an active goal as far as proven capabilities allow (`T020`, `T033–T036`):
  //   - If connection is authenticated, verifies `/users/me` & accessible channels.
  //   - If channel scope is unambiguous (or hinted by `scope.channelHint` e.g. `محصول` / `فروش`), probes channel read,
  //     syncs window + threads, classifies attention items, creates private drafts, and reaches `brief_ready`!
  //   - If channel is forbidden (`403`, e.g. `مالی`), reports honest lack-of-access (NEVER claims `0 messages`!).
  //   - If multiple channels exist and none was chosen yet, issues a simple 1-click channel choice card!
  async function continueGoalAutomatically(actorUid, goalId, { userDirectory = {} } = {}) {
    let goal = goals.getGoal(actorUid, goalId)
    if (!goal.connectionId || goal.status === 'cancelled') return goal

    const ws = authority.getWorkspace(actorUid, goal.workspaceId)
    const ident = await mattermost.verifyIdentityAndListChannels(actorUid, goal.connectionId)
    if (!ident.ok) {
      return goals.advanceGoalState({
        actorUid,
        goalId,
        expectedRevision: goal.version,
        nextStatus: ident.category || 'reauth_required',
        nextStep: 'reauthenticate_or_change_account',
        cardSpec: {
          kind: ident.category === 'write_only_webhook' ? 'capability_error' : 'reauth_card',
          promptFa: ident.messageFa,
        },
        optionsToIssue: [
          { kind: 'start_reauth', labelFa: 'ورود خصوصی مجدد', payload: { connectionId: goal.connectionId } },
          { kind: 'cancel_goal', labelFa: 'انصراف', payload: { cancel: true } },
        ],
        eventKind: 'connection.status_changed',
        eventPayload: { category: ident.category },
      })
    }

    // Resolve target channel from `selectedChannelId` or `scope.channelHint`:
    let targetChannel = null
    if (goal.selectedChannelId) {
      targetChannel = ident.channels.find(c => c.channelId === goal.selectedChannelId) || {
        channelId: goal.selectedChannelId,
        displayName: goal.scope?.channelHint || goal.selectedChannelId,
      }
    } else if (goal.scope?.channelHint) {
      const hint = goal.scope.channelHint
      const matched = ident.channels.find(c => c.displayName === hint || c.name === hint)
      if (matched) {
        targetChannel = matched
      } else {
        // Manager explicitly asked for a channel (e.g. `مالی` or `فروش`) that this account cannot access (`D03` / `journeys.md` §6)!
        const forbiddenId = `ch_unlisted_${hint}`
        return goals.advanceGoalState({
          actorUid,
          goalId,
          expectedRevision: goal.version,
          nextStatus: 'forbidden',
          nextStep: 'choose_accessible_channel_or_account',
          cardSpec: {
            kind: 'channel_forbidden',
            forbiddenChannelHint: hint,
            promptFa: `وارد حساب شدم، ولی کانال «${hint}» برای این حساب باز نیست (این به معنی صفر بودن پیام‌ها نیست). می‌توانی حساب را عوض کنی یا یکی از کانال‌های در دسترس را انتخاب کنی.`,
          },
          optionsToIssue: ident.channels.slice(0, 4).map(ch => ({
            kind: 'select_channel',
            labelFa: `فقط ${ch.displayName}`,
            payload: { channelId: ch.channelId, channelLabel: ch.displayName },
          })),
          eventKind: 'read.forbidden',
          eventPayload: { requestedChannel: hint },
        })
      }
    } else if (ident.channels.length === 1) {
      targetChannel = ident.channels[0]
    } else if (ident.channels.length > 1) {
      // Ask the manager which channel to inspect (`journeys.md` §1: «کانال محصول رو می‌بینم. پیام‌های مستقیم رو هم بررسی کنم؟ [فقط محصول] [انتخاب گفت‌وگوها]»)
      const options = ident.channels.slice(0, 5).map(ch => ({
        kind: 'select_channel',
        labelFa: `فقط ${ch.displayName}`,
        payload: { channelId: ch.channelId, channelLabel: ch.displayName },
      }))
      return goals.advanceGoalState({
        actorUid,
        goalId,
        expectedRevision: goal.version,
        nextStatus: 'needs_channel_choice',
        nextStep: 'select_channel_scope',
        cardSpec: {
          kind: 'channel_choice',
          promptFa: `وارد حساب شدم (${ident.channels.map(c => c.displayName).join('، ')} قابل مشاهده است). کدام کانال را برای «${goal.title.slice(0, 60)}» بررسی کنم؟`,
        },
        optionsToIssue: options,
        eventKind: 'scope.choice_required',
        eventPayload: { accessibleChannels: ident.channels.map(c => c.channelId) },
      })
    } else {
      return goals.advanceGoalState({
        actorUid,
        goalId,
        expectedRevision: goal.version,
        nextStatus: 'forbidden',
        nextStep: 'no_accessible_channels',
        cardSpec: {
          kind: 'channel_forbidden',
          promptFa: 'وارد شدم، ولی این حساب عضو هیچ کانالی برای خواندن نیست.',
        },
        eventKind: 'read.forbidden',
        eventPayload: { reason: 'empty_channel_memberships' },
      })
    }

    // If objective was purely `connect_and_verify` (`D02`: «وصلم به متر موست؟ همون آوا رو می‌گم»), verify read without summarizing all threads:
    const probe = await mattermost.probeChannelReadCapability(actorUid, goal.connectionId, targetChannel.channelId)
    if (!probe.ok) {
      return goals.advanceGoalState({
        actorUid,
        goalId,
        expectedRevision: goal.version,
        nextStatus: 'forbidden',
        nextStep: 'channel_read_denied',
        cardSpec: {
          kind: 'channel_forbidden',
          promptFa: probe.messageFa,
        },
        eventKind: 'read.forbidden',
        eventPayload: { channelId: targetChannel.channelId, outcome: probe.outcome },
      })
    }

    if (goal.objective === 'connect_and_verify') {
      const conn = sessions.getConnection(actorUid, goal.connectionId)
      return goals.advanceGoalState({
        actorUid,
        goalId,
        expectedRevision: goal.version,
        selectedChannelId: targetChannel.channelId,
        nextStatus: 'verified_connection',
        nextStep: 'await_work_instruction',
        cardSpec: null,
        brief: {
          summaryFa: `حساب ${conn.maskedAccount} در فضای «${conn.orgName}» وصله و دسترسی خواندن کانال «${probe.channelDisplayName}» بدون ارسال هیچ پیامی تأیید شد.`,
          externalMessagesSent: 0,
        },
        eventKind: 'read.proved',
        eventPayload: { channelId: targetChannel.channelId, proofId: probe.proofId },
      })
    }

    // Full G1 work continuation: sync window + threads -> classify -> build brief + private drafts!
    const sinceUtcMs =
      goal.timeWindow?.kind === 'since_yesterday'
        ? computeLocalSinceYesterdayUtcMs(now(), ws.timezone)
        : now() - Number(goal.timeWindow?.hoursBack || 36) * 3_600_000

    const syncRes = await mattermost.syncChannelWindow({
      actorUid,
      connectionId: goal.connectionId,
      channelId: targetChannel.channelId,
      sinceUtcMs,
      userDirectory,
    })

    goals.appendEvent({
      goalId,
      ownerUid: actorUid,
      goalVersion: goal.version,
      eventKind: 'read.proved',
      payload: { channelId: targetChannel.channelId, proofId: probe.proofId },
    })
    goals.appendEvent({
      goalId,
      ownerUid: actorUid,
      goalVersion: goal.version,
      eventKind: 'coverage.updated',
      payload: { coverage: syncRes.coverage, pagesFetched: syncRes.pagesFetched, gapNoteFa: syncRes.gapNoteFa },
    })

    const freshGoal = goals.getGoal(actorUid, goalId)
    const brief = attention.classifyChannelThreads({
      actorUid,
      goal: freshGoal,
      connectionId: goal.connectionId,
      channelId: targetChannel.channelId,
      channelLabel: probe.channelDisplayName || targetChannel.displayName,
      sinceUtcMs,
    })

    return goals.advanceGoalState({
      actorUid,
      goalId,
      expectedRevision: freshGoal.version,
      selectedChannelId: targetChannel.channelId,
      nextStatus: syncRes.coverage === 'partial' ? 'partial_coverage' : 'brief_ready',
      nextStep: 'review_brief_or_drafts',
      cardSpec: {
        kind: 'manager_brief_card',
        channelLabel: brief.channelLabel,
        orgName: brief.orgName,
        coverage: brief.coverage,
        externalMessagesSent: 0,
        promptFa: brief.summaryFa,
      },
      brief,
      eventKind: 'brief.ready',
      eventPayload: {
        channelId: targetChannel.channelId,
        coverage: brief.coverage,
        counts: brief.counts,
        externalMessagesSent: 0,
      },
    })
  }

  // Provide/confirm an instance URL for an awaiting goal (`T014`, `T015`):
  async function provideGoalInstanceUrl({
    actorUid,
    goalId,
    expectedRevision = null,
    rawUrl,
    environment = 'cloud_computer',
  }) {
    const goal = goals.getGoal(actorUid, goalId)
    if (expectedRevision !== null && Number(expectedRevision) !== goal.version) {
      fail(409, 'نسخهٔ هدف تغییر کرده است.')
    }
    const existingConns = sessions.listConnections(actorUid, goal.workspaceId)
    const resolved = resolveMattermostBaseUrl(rawUrl, { allowLocalTestLoopback })
    const lookalike = buildMattermostDiscoveryOptions({
      existingConnections: existingConns,
      candidateUrl: resolved.cleanBaseUrl,
    })
    const ping = await probeMattermostInstance(resolved.cleanBaseUrl, {
      fetchFn,
      environment,
      allowLocalTestLoopback,
    })

    const options =
      ping.classification === 'network_unreachable'
        ? [
            {
              kind: 'confirm_instance_mac',
              labelFa: 'ادامه روی مک شخصی من',
              payload: { instanceBase: resolved.cleanBaseUrl, environment: 'personal_mac' },
            },
            { kind: 'dont_know_url', labelFa: 'راهنمای کوتاه برای مسئول شبکهٔ شرکت', payload: { mode: 'it_helper' } },
          ]
        : [
            {
              kind: 'confirm_instance',
              labelFa: 'بله، وارد می‌شم (کامپیوتر همراه)',
              payload: {
                instanceBase: resolved.cleanBaseUrl,
                environment: 'cloud_computer',
                authMode: ping.recommendedAuthMode || 'private_browser',
                siteName: ping.siteName || 'Mattermost',
              },
            },
            {
              kind: 'confirm_instance_mac',
              labelFa: 'فقط روی مک من',
              payload: {
                instanceBase: resolved.cleanBaseUrl,
                environment: 'personal_mac',
                authMode: 'private_browser',
                siteName: ping.siteName || 'Mattermost',
              },
            },
            { kind: 'change_instance', labelFa: 'تغییر نشانی', payload: { changeUrl: true } },
          ]

    return goals.advanceGoalState({
      actorUid,
      goalId,
      expectedRevision: goal.version,
      nextStatus: ping.classification === 'network_unreachable' ? 'needs_device_or_runner' : 'needs_instance_confirm',
      nextStep: 'confirm_instance_and_env',
      cardSpec: {
        kind: 'instance_confirm',
        instanceBase: resolved.cleanBaseUrl,
        pingClassification: ping.classification,
        pingOk: ping.ok,
        strippedInviteWarning: resolved.hadSecretOrInviteStripped,
        lookalikeWarningFa: lookalike.lookalikeWarningFa,
        promptFa: lookalike.lookalikeWarningFa
          ? `${lookalike.lookalikeWarningFa} ${ping.messageFa}`
          : ping.messageFa,
      },
      optionsToIssue: options,
      eventKind: 'instance.probed',
      eventPayload: {
        instanceBase: resolved.cleanBaseUrl,
        classification: ping.classification,
        oauthSupported: ping.oauthSupported,
        strippedInvite: resolved.hadSecretOrInviteStripped,
      },
    })
  }

  // Handle a `POST /api/chat` message routed to the Manager Workspace:
  async function handleChatTurn({ uid, turnId, input, userDirectory = {} }) {
    const matched = shouldHandleInChat(uid, input)
    if (!matched) return null
    const { ws, activeGoal, knownConnections, intent, isUrlFollowup } = matched
    const corrId = makeCorrelationId()

    if (isUrlFollowup && activeGoal) {
      const updated = await provideGoalInstanceUrl({
        actorUid: uid,
        goalId: activeGoal.id,
        rawUrl: input.trim(),
      })
      linkTurnToGoal(uid, turnId, updated.id, updated.version)
      return {
        goal: updated,
        outputFa: updated.latestCard?.promptFa || 'نشانی تیم بررسی شد.',
      }
    }

    if (activeGoal && intent.controlKind === 'side_question') {
      // T008 & T036: Side status question NEVER mutates or cancels the active goal!
      const statusLabels = {
        needs_instance: 'منتظر انتخاب نشانی تیم',
        needs_instance_confirm: 'منتظر تأیید نشانی تیم',
        private_login: 'منتظر تکمیل ورود خصوصی در صفحهٔ شرکت',
        needs_channel_choice: 'منتظر انتخاب کانال',
        brief_ready: 'گزارش آماده و تحویل شده است',
        partial_coverage: 'گزارش با پوشش جزئی آماده است',
      }
      return {
        goal: activeGoal,
        isSideAnswer: true,
        outputFa: `کار اصلی («${activeGoal.title.slice(0, 60)}» · نسخهٔ ${activeGoal.version.toLocaleString('fa-IR')}) سر جاش برقراره و متوقف نشده؛ وضعیت فعلی: ${statusLabels[activeGoal.status] || activeGoal.status}. هیچ پیامی هم برای کسی ارسال نشده است.`,
      }
    }

    if (activeGoal && intent.controlKind === 'cancel') {
      const cancelled = goals.cancelGoal({ actorUid: uid, goalId: activeGoal.id, reason: 'chat_cancel', corrId })
      linkTurnToGoal(uid, turnId, cancelled.id, cancelled.version)
      return {
        goal: cancelled,
        outputFa: 'درخواست متوقف و لغو شد. از این لحظه هیچ اقدام یا ارسال بعدی انجام نمی‌شود.',
      }
    }

    if (activeGoal && intent.controlKind === 'refinement') {
      let refined = goals.refineGoal({
        actorUid: uid,
        goalId: activeGoal.id,
        intent,
        availableConnections: knownConnections,
        corrId,
      })
      if (refined.connectionId && !intent.prohibitions.includes('private_to_manager_only')) {
        refined = await continueGoalAutomatically(uid, refined.id, { userDirectory })
      }
      linkTurnToGoal(uid, turnId, refined.id, refined.version)
      const msg =
        refined.brief?.summaryFa ||
        refined.latestCard?.promptFa ||
        'تغییر شما اعمال شد و نسخهٔ قبلی از اجرا خارج شد. چیزی برای کسی ارسال نشده است.'
      return {
        goal: refined,
        outputFa: msg,
      }
    }

    // New ManagerGoal!
    const extracted = await semantic.extract(input, { activeGoal, knownConnections })
    let created = goals.createGoalFromIntent({
      actorUid: uid,
      workspaceId: ws.id,
      sourceTurnId: turnId,
      rawInput: input,
      intent: extracted.intent,
      availableConnections: knownConnections,
      corrId,
    })

    if (created.connectionId && created.status === 'ready_to_verify_scope') {
      created = await continueGoalAutomatically(uid, created.id, { userDirectory })
    }

    linkTurnToGoal(uid, turnId, created.id, created.version)
    return {
      goal: created,
      outputFa:
        created.brief?.summaryFa ||
        created.latestCard?.promptFa ||
        'درخواست شما ثبت شد و آمادهٔ ادامه است.',
    }
  }

  function attachTurnCard(uid, turnId) {
    const link = store.get(
      'SELECT goal_id FROM manager_turn_links WHERE turn_id = ? AND owner_uid = ?',
      turnId,
      uid,
    )
    if (!link) return null
    try {
      const g = goals.getGoal(uid, link.goal_id)
      return {
        managerGoal: {
          id: g.id,
          version: g.version,
          status: g.status,
          nextStep: g.nextStep,
          prohibitions: g.prohibitions,
          serviceDisplay: g.serviceDisplay,
          card: g.latestCard,
          brief: g.brief,
        },
      }
    } catch {
      return null
    }
  }

  return {
    authority,
    semantic,
    goals,
    sessions,
    mattermost,
    attention,
    commitments,
    delivery,
    rules,
    catalog,
    transports,
    browserTeaching,
    enterprisePilot,
    decisions,
    metrics,
    financeSla,
    adviceMemory,
    costRouting,
    lifecycle,
    onboardingFunnel,
    effects,
    proposeChatRoute,
    shouldHandleInChat,
    handleChatTurn,
    provideGoalInstanceUrl,
    continueGoalAutomatically,
    attachTurnCard,
  }
}
