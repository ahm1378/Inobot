// Durable Versioned `ManagerGoal`, Capability Resolver, Option Cards & Steering Store
// (`T006`, `T007`, `T008` · `FR02` · `A02`).
//
// Invariants:
//   - Shortcut and general chat loop resolve through ONE `resolveGoalCapabilities` planner:
//     presence or absence of the word "وصل" produces the exact same capability chain.
//   - Every goal mutation bumps `version`; old card/OAuth callbacks bound to `version < current`
//     are rejected (`409 stale_goal_version`), and duplicate callbacks for the exact same step
//     are idempotent (`replayed: true`).
//   - `/goals/:id/select` ONLY accepts server-issued `optionId`s — arbitrary raw URLs are rejected!
//   - Side questions never overwrite, cancel, or drop `prohibitions` (`no_send`) on an active goal.

import { randomUUID } from 'node:crypto'
import { fail } from '../../store.mjs'
import { makeCorrelationId, notFoundOpaque, redactSensitiveText } from '../policy/authority.mjs'

export const CAPABILITY_CHAIN_BY_OBJECTIVE = Object.freeze({
  connect_and_verify: ['resolve_instance', 'authenticate_session', 'verify_identity'],
  attention_triage: [
    'resolve_instance',
    'authenticate_session',
    'verify_identity',
    'verify_channel_read',
    'sync_window_messages',
    'classify_attention',
    'prepare_private_draft',
  ],
  team_followup: [
    'resolve_instance',
    'authenticate_session',
    'verify_channel_read',
    'sync_window_messages',
    'reconcile_commitments',
    'prepare_private_draft',
  ],
  schedule_rule: ['resolve_instance', 'verify_channel_read', 'preview_schedule_rule'],
  decision_analysis: ['gather_authorized_evidence', 'evaluate_decisions', 'prepare_private_brief'],
  metric_eval: ['gather_authorized_evidence', 'compute_deterministic_metrics', 'prepare_private_brief'],
  financial_sla: ['gather_authorized_evidence', 'compute_financial_or_sla', 'prepare_private_brief'],
  draft_only: ['prepare_private_draft'],
  status_query: ['inspect_goal_status'],
})

export function resolveGoalCapabilities(intent) {
  const base = [...(CAPABILITY_CHAIN_BY_OBJECTIVE[intent.objective] || CAPABILITY_CHAIN_BY_OBJECTIVE.attention_triage)]
  // External send capability is NEVER included automatically; when `no_send` is active it is explicitly forbidden!
  const forbiddenCapabilities = intent.prohibitions.includes('no_send') ? ['dispatch_external_message'] : []
  return {
    requiredCapabilities: base,
    forbiddenCapabilities,
    preservesNoSend: intent.prohibitions.includes('no_send'),
  }
}

export function createManagerGoalStore(store, { authority, now = Date.now } = {}) {
  const { db, get, all, run } = store

  db.exec(`
    CREATE TABLE IF NOT EXISTS manager_goals (
      id TEXT PRIMARY KEY,
      owner_uid TEXT NOT NULL,
      workspace_id TEXT NOT NULL,
      source_turn_id TEXT,
      title TEXT NOT NULL,
      objective TEXT NOT NULL,
      service_id TEXT,
      service_display TEXT,
      visibility_class TEXT NOT NULL DEFAULT 'public_known',
      requested_env TEXT NOT NULL DEFAULT 'unspecified',
      prohibitions_json TEXT NOT NULL DEFAULT '[]',
      scope_json TEXT NOT NULL DEFAULT '{}',
      time_window_json TEXT NOT NULL DEFAULT '{}',
      capabilities_json TEXT NOT NULL DEFAULT '[]',
      connection_id TEXT,
      selected_channel_id TEXT,
      version INTEGER NOT NULL DEFAULT 1,
      status TEXT NOT NULL,
      next_step TEXT NOT NULL,
      latest_card_json TEXT,
      brief_json TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS mgr_goals_owner ON manager_goals(owner_uid, workspace_id, updated_at DESC);

    CREATE TABLE IF NOT EXISTS manager_goal_options (
      option_id TEXT PRIMARY KEY,
      goal_id TEXT NOT NULL,
      owner_uid TEXT NOT NULL,
      goal_version INTEGER NOT NULL,
      kind TEXT NOT NULL,
      label_fa TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      consumed_at INTEGER,
      consumed_key TEXT,
      created_at INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS mgr_goal_opts ON manager_goal_options(goal_id, goal_version);

    CREATE TABLE IF NOT EXISTS manager_goal_events (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      goal_id TEXT NOT NULL,
      owner_uid TEXT NOT NULL,
      goal_version INTEGER NOT NULL,
      corr_id TEXT NOT NULL,
      event_kind TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      created_at INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS mgr_goal_ev_idx ON manager_goal_events(goal_id, seq ASC);
  `)

  function parseGoal(row) {
    if (!row) return null
    return {
      id: row.id,
      ownerUid: row.owner_uid,
      workspaceId: row.workspace_id,
      sourceTurnId: row.source_turn_id,
      title: row.title,
      objective: row.objective,
      serviceId: row.service_id,
      serviceDisplay: row.service_display,
      visibilityClass: row.visibility_class,
      requestedEnv: row.requested_env,
      prohibitions: JSON.parse(row.prohibitions_json || '[]'),
      scope: JSON.parse(row.scope_json || '{}'),
      timeWindow: JSON.parse(row.time_window_json || '{}'),
      capabilities: JSON.parse(row.capabilities_json || '[]'),
      connectionId: row.connection_id,
      selectedChannelId: row.selected_channel_id,
      version: row.version,
      status: row.status,
      nextStep: row.next_step,
      latestCard: row.latest_card_json ? JSON.parse(row.latest_card_json) : null,
      brief: row.brief_json ? JSON.parse(row.brief_json) : null,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }
  }

  function appendEvent({ goalId, ownerUid, goalVersion, corrId = makeCorrelationId(), eventKind, payload = {} }) {
    const safePayload = redactSensitiveText(JSON.stringify(payload || {}))
    const info = run(
      `INSERT INTO manager_goal_events(goal_id, owner_uid, goal_version, corr_id, event_kind, payload_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      goalId,
      ownerUid,
      goalVersion,
      corrId,
      eventKind,
      safePayload,
      now(),
    )
    return Number(info.lastInsertRowid)
  }

  function issueOptions(actorUid, goalId, goalVersion, options = []) {
    const ts = now()
    const created = []
    for (const opt of options) {
      const optionId = 'opt_' + randomUUID().replace(/-/g, '').slice(0, 14)
      run(
        `INSERT INTO manager_goal_options(option_id, goal_id, owner_uid, goal_version, kind, label_fa, payload_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        optionId,
        goalId,
        actorUid,
        goalVersion,
        opt.kind,
        opt.labelFa,
        JSON.stringify(opt.payload || {}),
        ts,
      )
      created.push({
        optionId,
        kind: opt.kind,
        labelFa: opt.labelFa,
      })
    }
    return created
  }

  function createGoalFromIntent({
    actorUid,
    workspaceId,
    sourceTurnId = null,
    rawInput,
    intent,
    availableConnections = [],
    corrId = makeCorrelationId(),
  }) {
    authority.getWorkspace(actorUid, workspaceId)

    if (intent.extractedInstance?.rejectedUnsafeUrl) {
      fail(400, 'نشانی واردشده امن نیست؛ فقط نشانی معتبر HTTPS بدون نام کاربری، رمز یا IP داخلی مجاز است.')
    }

    const capPlan = resolveGoalCapabilities(intent)
    const goalId = 'goal_' + randomUUID().replace(/-/g, '').slice(0, 16)
    const ts = now()
    const safeTitle = redactSensitiveText(String(rawInput || '').slice(0, 180))

    let status = 'evaluating'
    let nextStep = capPlan.requiredCapabilities[0] || 'classify_attention'
    let connectionId = null
    let cardSpec = null
    let optionsToIssue = []

    // Check contradictions & ambiguities first (`T005`):
    if (intent.contradictionQuestionFa) {
      status = 'needs_clarification'
      nextStep = 'resolve_contradiction'
      optionsToIssue = [
        { kind: 'clarify_prohibition', labelFa: 'فقط پیش‌نویس خصوصی بساز (چیزی نفرست)', payload: { addProhibition: 'no_send' } },
        { kind: 'cancel_goal', labelFa: 'انصراف', payload: { cancel: true } },
      ]
      cardSpec = {
        kind: 'clarification',
        promptFa: intent.contradictionQuestionFa,
      }
    } else if (intent.ambiguities.length > 0) {
      const amb = intent.ambiguities[0]
      status = 'needs_clarification'
      nextStep = `disambiguate:${amb.kind}`
      optionsToIssue = amb.options.map((label, idx) => ({
        kind: 'disambiguate',
        labelFa: label,
        payload: { ambiguityKind: amb.kind, choiceIndex: idx, label },
      }))
      cardSpec = {
        kind: 'clarification',
        promptFa: amb.questionFa,
      }
    } else if (intent.serviceCandidate && intent.serviceCandidate.visibilityClass !== 'public_known') {
      // Unfamiliar / internal corporate app (`journeys.md` §2 `ونوشه` / `D04` `دفترک`): NEVER public-search!
      status =
        intent.serviceCandidate.visibilityClass === 'internal_only'
          ? 'needs_enterprise_or_window'
          : 'needs_visibility_or_url'
      nextStep = 'confirm_app_visibility'
      optionsToIssue =
        intent.serviceCandidate.visibilityClass === 'internal_only'
          ? [
              { kind: 'use_local_window', labelFa: 'از همین دستگاه بازش می‌کنم', payload: { mode: 'local_window' } },
              { kind: 'org_it_letter', labelFa: 'راهنمای کوتاه برای مسئول شرکت', payload: { mode: 'it_handoff' } },
              { kind: 'file_import_fallback', labelFa: 'فعلاً از روی فایل گزارش بگیر', payload: { mode: 'file_fallback' } },
            ]
          : [
              { kind: 'declare_internal', labelFa: 'برنامهٔ داخلی شرکت است', payload: { visibility: 'internal_only' } },
              { kind: 'declare_public', labelFa: 'سایت عمومی دارد (بررسی مستندات رسمی)', payload: { visibility: 'public_known' } },
              { kind: 'show_window', labelFa: 'صفحهٔ برنامه رو نشونم بده', payload: { mode: 'window_picker' } },
            ]
      cardSpec = {
        kind: 'unfamiliar_app',
        appName: intent.serviceCandidate.displayName,
        promptFa:
          intent.serviceCandidate.visibilityClass === 'internal_only'
            ? `از کامپیوتر ابری همراه به شبکهٔ داخلی شرکت برای «${intent.serviceCandidate.displayName}» راه ندارم. الان می‌تونم از پنجرهٔ همین دستگاه یا فایل خروجی گزارش بگیرم؛ برای اجرای هر صبح، یک اجراگر همیشه‌روشن داخل شرکت لازم است.`
            : `«${intent.serviceCandidate.displayName}» در فهرست از پیش تأییدشده نیست؛ برنامهٔ داخلی شرکته یا سایت عمومی داره؟ اگر بازه، لینک یا صفحه‌اش رو نشونم بده (نامش رو بدون اجازه‌ات به جست‌وجوی عمومی نفرستادم).`,
      }
    } else if (intent.serviceCandidate) {
      const matchingConns = availableConnections.filter(
        c => c.vendor === intent.serviceCandidate.canonicalId && c.state === 'active',
      )
      // Filter by explicit orgHint if provided (`D02`: «همون آوا رو می‌گم»)
      const orgFiltered = intent.scopeFilter.orgHint
        ? matchingConns.filter(c => c.orgName === intent.scopeFilter.orgHint)
        : matchingConns

      if (orgFiltered.length === 1) {
        connectionId = orgFiltered[0].id
        status = 'ready_to_verify_scope'
        nextStep = 'verify_channel_read'
      } else if (matchingConns.length > 1) {
        // Multiple active orgs (`mattermost.md` §1: «فروش یا محصول؟ / آوا یا نارون؟»)
        status = 'needs_instance'
        nextStep = 'select_existing_connection'
        optionsToIssue = matchingConns.map(c => ({
          kind: 'select_connection',
          labelFa: `${c.orgName || c.instanceBase} (${c.maskedAccount || 'حساب متصل'})`,
          payload: { connectionId: c.id, instanceBase: c.instanceBase, orgName: c.orgName },
        }))
        cardSpec = {
          kind: 'connection_choice',
          promptFa: `کدام فضای ${intent.serviceCandidate.displayName} مدنظرته؟`,
        }
      } else if (intent.extractedInstance?.cleanBaseUrl) {
        // User supplied a valid HTTPS link (e.g. channel/subpath/invite link sanitized to cleanBaseUrl!)
        status = 'needs_instance_confirm'
        nextStep = 'confirm_instance_and_env'
        optionsToIssue = [
          {
            kind: 'confirm_instance',
            labelFa: 'بله، روی کامپیوتر همراه وارد می‌شم',
            payload: { instanceBase: intent.extractedInstance.cleanBaseUrl, environment: 'cloud_computer' },
          },
          {
            kind: 'confirm_instance_mac',
            labelFa: 'فقط روی مک من',
            payload: { instanceBase: intent.extractedInstance.cleanBaseUrl, environment: 'personal_mac' },
          },
          {
            kind: 'change_instance',
            labelFa: 'تغییر نشانی',
            payload: { changeUrl: true },
          },
        ]
        cardSpec = {
          kind: 'instance_confirm',
          serviceDisplay: intent.serviceCandidate.displayName,
          instanceBase: intent.extractedInstance.cleanBaseUrl,
          strippedInviteWarning: intent.extractedInstance.hadSecretOrInviteStripped,
          promptFa: `این همون صفحهٔ تیم شماست؟ (${intent.extractedInstance.cleanBaseUrl})`,
        }
      } else {
        // Manager only knows the app name ("به مترمستم وصل شو...") -> `T013` / `journeys.md` §1!
        status = 'needs_instance'
        nextStep = 'provide_instance'
        optionsToIssue = [
          { kind: 'pick_window', labelFa: 'انتخاب پنجره (نشونم بده)', payload: { method: 'window' } },
          { kind: 'enter_org_url', labelFa: 'نشانی شرکت رو دارم', payload: { method: 'url_input' } },
          { kind: 'dont_know_url', labelFa: 'نمی‌دونم', payload: { method: 'it_helper' } },
        ]
        cardSpec = {
          kind: 'instance_discovery',
          serviceDisplay: intent.serviceCandidate.displayName,
          promptFa: `${intent.serviceCandidate.displayName === 'Mattermost' ? 'مترمست' : intent.serviceCandidate.displayName} شرکتت رو از کجا باز می‌کنی؟ می‌تونی لینک یکی از کانال‌ها رو بذاری یا همون پنجره رو نشونم بدی.`,
        }
      }
    } else {
      status = 'ready'
      nextStep = capPlan.requiredCapabilities[0] || 'prepare_private_brief'
    }

    db.exec('BEGIN IMMEDIATE')
    try {
      run(
        `INSERT INTO manager_goals(
           id, owner_uid, workspace_id, source_turn_id, title, objective,
           service_id, service_display, visibility_class, requested_env,
           prohibitions_json, scope_json, time_window_json, capabilities_json,
           connection_id, version, status, next_step, latest_card_json, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, NULL, ?, ?)`,
        goalId,
        actorUid,
        workspaceId,
        sourceTurnId,
        safeTitle,
        intent.objective,
        intent.serviceCandidate?.canonicalId || null,
        intent.serviceCandidate?.displayName || null,
        intent.serviceCandidate?.visibilityClass || 'public_known',
        intent.environmentPref,
        JSON.stringify(intent.prohibitions),
        JSON.stringify(intent.scopeFilter),
        JSON.stringify(intent.timeWindow),
        JSON.stringify(capPlan.requiredCapabilities),
        connectionId,
        status,
        nextStep,
        ts,
        ts,
      )

      const issuedOptions = optionsToIssue.length ? issueOptions(actorUid, goalId, 1, optionsToIssue) : []
      const fullCard = cardSpec ? { ...cardSpec, goalId, revision: 1, options: issuedOptions } : null
      if (fullCard) {
        run('UPDATE manager_goals SET latest_card_json = ? WHERE id = ?', JSON.stringify(fullCard), goalId)
      }

      appendEvent({
        goalId,
        ownerUid: actorUid,
        goalVersion: 1,
        corrId,
        eventKind: 'goal.accepted',
        payload: {
          objective: intent.objective,
          serviceId: intent.serviceCandidate?.canonicalId || null,
          prohibitions: intent.prohibitions,
          capabilities: capPlan.requiredCapabilities,
        },
      })
      if (fullCard) {
        appendEvent({
          goalId,
          ownerUid: actorUid,
          goalVersion: 1,
          corrId,
          eventKind: status.startsWith('needs_instance') ? 'connection.choice' : 'goal.awaiting_input',
          payload: { cardKind: fullCard.kind, optionIds: issuedOptions.map(o => o.optionId) },
        })
      }
      db.exec('COMMIT')
    } catch (err) {
      db.exec('ROLLBACK')
      throw err
    }

    return getGoal(actorUid, goalId)
  }

  function getGoal(actorUid, goalId, { afterEvent = 0 } = {}) {
    const row = get('SELECT * FROM manager_goals WHERE id = ?', goalId)
    if (!row || row.owner_uid !== actorUid) notFoundOpaque()
    const goal = parseGoal(row)
    const events = all(
      'SELECT * FROM manager_goal_events WHERE goal_id = ? AND owner_uid = ? AND seq > ? ORDER BY seq ASC',
      goalId,
      actorUid,
      Number(afterEvent) || 0,
    ).map(e => ({
      seq: e.seq,
      goalVersion: e.goal_version,
      corrId: e.corr_id,
      eventKind: e.event_kind,
      payload: JSON.parse(e.payload_json || '{}'),
      createdAt: e.created_at,
    }))
    return { ...goal, events }
  }

  function getLatestActiveGoal(actorUid, workspaceId = null) {
    const row = workspaceId
      ? get(
          `SELECT * FROM manager_goals
           WHERE owner_uid = ? AND workspace_id = ? AND status NOT IN ('cancelled', 'completed_archived')
           ORDER BY updated_at DESC, rowid DESC LIMIT 1`,
          actorUid,
          workspaceId,
        )
      : get(
          `SELECT * FROM manager_goals
           WHERE owner_uid = ? AND status NOT IN ('cancelled', 'completed_archived')
           ORDER BY updated_at DESC, rowid DESC LIMIT 1`,
          actorUid,
        )
    return row ? parseGoal(row) : null
  }

  // T007 & control-api.md: `/goals/:id/select` ONLY accepts server-issued `optionId`s on the matching `revision`!
  // Duplicate delivery with the same `idempotencyKey` or already-consumed `optionId` is idempotent (`replayed: true`).
  function selectGoalOption({
    actorUid,
    goalId,
    revision,
    optionId,
    idempotencyKey = '',
    rawUrl = undefined,
    corrId = makeCorrelationId(),
  }) {
    if (rawUrl !== undefined) {
      fail(400, 'ارسال URL آزاد به مسیر انتخاب گزینه مجاز نیست؛ فقط شناسهٔ گزینهٔ صادرشده پذیرفته می‌شود.')
    }
    const goalRow = get('SELECT * FROM manager_goals WHERE id = ?', goalId)
    if (!goalRow || goalRow.owner_uid !== actorUid) notFoundOpaque()

    const optRow = get(
      'SELECT * FROM manager_goal_options WHERE option_id = ? AND goal_id = ? AND owner_uid = ?',
      optionId,
      goalId,
      actorUid,
    )
    if (!optRow) {
      fail(400, 'گزینهٔ انتخابی معتبر نیست.')
    }

    // Idempotent duplicate callback handling (`T007`):
    if (optRow.consumed_at !== null) {
      if (!idempotencyKey || optRow.consumed_key === idempotencyKey || optRow.goal_version < goalRow.version) {
        return { replayed: true, goal: getGoal(actorUid, goalId) }
      }
    }

    if (Number(revision) !== goalRow.version || optRow.goal_version !== goalRow.version) {
      fail(409, 'نسخهٔ درخواست تغییر کرده است؛ گزینهٔ قدیمی دیگر اجرا نمی‌شود.')
    }

    const payload = JSON.parse(optRow.payload_json || '{}')
    const nextVersion = goalRow.version + 1
    const ts = now()

    let nextStatus = goalRow.status
    let nextStep = goalRow.next_step
    let nextConnId = goalRow.connection_id
    let nextChannelId = goalRow.selected_channel_id
    let nextEnv = goalRow.requested_env
    let nextCard = null
    let newOptions = []

    if (optRow.kind === 'cancel_goal' || payload.cancel) {
      nextStatus = 'cancelled'
      nextStep = 'none'
    } else if (optRow.kind === 'dont_know_url' || payload.mode === 'it_helper') {
      // T016: Ready-to-share non-secret message for company IT admin; zero automatic outbound send!
      nextStatus = 'needs_org_approval'
      nextStep = 'await_org_url_from_user'
      newOptions = [
        { kind: 'enter_org_url', labelFa: 'نشانی رو گرفتم، وارد می‌کنم', payload: { method: 'url_input' } },
        { kind: 'file_import_fallback', labelFa: 'فعلاً گزارش از فایل', payload: { mode: 'file_fallback' } },
      ]
      nextCard = {
        kind: 'it_admin_draft',
        autoSent: false,
        draftForItFa:
          'برای جمع‌بندی پیام‌های کانال مجاز در «همراه» می‌خواهیم فقط پیام‌های همان محدوده را بخوانیم. آدرس ورود تیم و روش اتصال مورد تأیید شرکت را معرفی می‌کنید؟ لطفاً رمز یا کد ورود نفرستید.',
        promptFa: 'هیچ پیامی خودکار ارسال نشد. می‌توانی متن بالا را برای مسئول شرکت بفرستی و بعد نشانی تیم را اینجا بدهی.',
      }
    } else if (optRow.kind === 'confirm_instance' || optRow.kind === 'confirm_instance_mac') {
      nextEnv = payload.environment || 'cloud_computer'
      nextStatus = 'private_login'
      nextStep = 'authenticate_session'
      nextCard = {
        kind: 'private_login',
        instanceBase: payload.instanceBase,
        environment: nextEnv,
        promptFa: 'ورود را در صفحهٔ رسمی شرکت انجام بده. رمز و کد یک‌بارمصرف را در چت ننویس.',
      }
    } else if (optRow.kind === 'select_connection') {
      nextConnId = payload.connectionId
      nextStatus = 'ready_to_verify_scope'
      nextStep = 'verify_channel_read'
    } else if (optRow.kind === 'select_channel') {
      nextChannelId = payload.channelId
      nextStatus = 'ready_to_read'
      nextStep = 'sync_window_messages'
    } else if (optRow.kind === 'declare_internal') {
      nextStatus = 'needs_enterprise_or_window'
      nextStep = 'choose_internal_access'
      newOptions = [
        { kind: 'use_local_window', labelFa: 'از همین دستگاه', payload: { mode: 'local_window' } },
        { kind: 'dont_know_url', labelFa: 'راهنمای کوتاه برای مسئول شرکت', payload: { mode: 'it_helper' } },
        { kind: 'file_import_fallback', labelFa: 'فعلاً از روی فایل', payload: { mode: 'file_fallback' } },
      ]
      nextCard = {
        kind: 'enterprise_boundary',
        promptFa: 'از کامپیوتر همراه به شبکهٔ داخلی شرکت راه ندارم. الان می‌توانم از پنجرهٔ انتخابی یا فایل گزارش بگیرم.',
      }
    } else {
      nextStatus = 'awaiting_step_execution'
      nextStep = optRow.kind
    }

    db.exec('BEGIN IMMEDIATE')
    try {
      run(
        'UPDATE manager_goal_options SET consumed_at = ?, consumed_key = ? WHERE option_id = ?',
        ts,
        idempotencyKey || 'consumed',
        optionId,
      )
      const issued = newOptions.length ? issueOptions(actorUid, goalId, nextVersion, newOptions) : []
      const fullCard = nextCard ? { ...nextCard, goalId, revision: nextVersion, options: issued } : null
      run(
        `UPDATE manager_goals
         SET version = ?, status = ?, next_step = ?, connection_id = ?, selected_channel_id = ?,
             requested_env = ?, latest_card_json = ?, updated_at = ?
         WHERE id = ? AND owner_uid = ?`,
        nextVersion,
        nextStatus,
        nextStep,
        nextConnId,
        nextChannelId,
        nextEnv,
        fullCard ? JSON.stringify(fullCard) : null,
        ts,
        goalId,
        actorUid,
      )
      appendEvent({
        goalId,
        ownerUid: actorUid,
        goalVersion: nextVersion,
        corrId,
        eventKind: 'option.selected',
        payload: { optionId, kind: optRow.kind, nextStatus, nextStep },
      })
      db.exec('COMMIT')
    } catch (err) {
      db.exec('ROLLBACK')
      throw err
    }

    return { replayed: false, goal: getGoal(actorUid, goalId) }
  }

  // T008: Mid-flight user refinement («فقط فروش», «نه، شرکت دوم», «فقط برای خودم نگهش دار»)
  // Bumps `version` (fencing any in-flight callback from old version!) while preserving active prohibitions (`no_send`)!
  function refineGoal({
    actorUid,
    goalId,
    intent,
    availableConnections = [],
    corrId = makeCorrelationId(),
  }) {
    const current = getGoal(actorUid, goalId)
    if (current.status === 'cancelled') fail(409, 'این درخواست قبلاً لغو شده است.')

    const nextVersion = current.version + 1
    const mergedProhibitions = [...new Set([...current.prohibitions, ...intent.prohibitions])]
    const nextScope = {
      ...current.scope,
      ...(intent.scopeFilter.orgHint ? { orgHint: intent.scopeFilter.orgHint } : {}),
      ...(intent.scopeFilter.channelHint ? { channelHint: intent.scopeFilter.channelHint } : {}),
      ...(intent.scopeFilter.includeDms !== null ? { includeDms: intent.scopeFilter.includeDms } : {}),
    }

    let nextConnId = current.connectionId
    let nextChannelId = current.selectedChannelId
    if (intent.scopeFilter.orgHint) {
      const vendorConns = availableConnections.filter(c => c.vendor === current.serviceId && c.state === 'active')
      if (intent.scopeFilter.orgHint === '__second_org__' && vendorConns[1]) {
        nextConnId = vendorConns[1].id
        nextChannelId = null
      } else if (intent.scopeFilter.orgHint === '__first_org__' && vendorConns[0]) {
        nextConnId = vendorConns[0].id
        nextChannelId = null
      } else {
        const named = vendorConns.find(c => c.orgName === intent.scopeFilter.orgHint)
        if (named) {
          nextConnId = named.id
          nextChannelId = null
        }
      }
    }
    if (intent.scopeFilter.channelHint && intent.scopeFilter.channelHint !== current.scope?.channelHint) {
      nextChannelId = null
    }

    const nextStatus = intent.prohibitions.includes('private_to_manager_only') && current.brief
      ? 'brief_ready'
      : nextConnId
        ? 'ready_to_verify_scope'
        : current.status

    db.exec('BEGIN IMMEDIATE')
    try {
      run(
        `UPDATE manager_goals
         SET version = ?, prohibitions_json = ?, scope_json = ?, connection_id = ?,
             selected_channel_id = ?, status = ?, brief_json = CASE WHEN ? THEN NULL ELSE brief_json END, updated_at = ?
         WHERE id = ? AND owner_uid = ?`,
        nextVersion,
        JSON.stringify(mergedProhibitions),
        JSON.stringify(nextScope),
        nextConnId,
        nextChannelId,
        nextStatus,
        nextChannelId === null ? 1 : 0,
        now(),
        goalId,
        actorUid,
      )
      appendEvent({
        goalId,
        ownerUid: actorUid,
        goalVersion: nextVersion,
        corrId,
        eventKind: 'goal.refined',
        payload: {
          scope: nextScope,
          prohibitions: mergedProhibitions,
          connectionId: nextConnId,
        },
      })
      db.exec('COMMIT')
    } catch (err) {
      db.exec('ROLLBACK')
      throw err
    }

    return getGoal(actorUid, goalId)
  }

  function cancelGoal({ actorUid, goalId, expectedRevision = null, reason = 'user_cancelled', corrId = makeCorrelationId() }) {
    const current = getGoal(actorUid, goalId)
    if (expectedRevision !== null && Number(expectedRevision) !== current.version) {
      fail(409, 'نسخهٔ هدف تغییر کرده است.')
    }
    if (current.status === 'cancelled') return current
    const nextVersion = current.version + 1
    run(
      `UPDATE manager_goals SET version = ?, status = 'cancelled', next_step = 'none', latest_card_json = NULL, updated_at = ?
       WHERE id = ? AND owner_uid = ?`,
      nextVersion,
      now(),
      goalId,
      actorUid,
    )
    appendEvent({
      goalId,
      ownerUid: actorUid,
      goalVersion: nextVersion,
      corrId,
      eventKind: 'goal.cancelled',
      payload: { reason },
    })
    return getGoal(actorUid, goalId)
  }

  function advanceGoalState({
    actorUid,
    goalId,
    expectedRevision,
    nextStatus,
    nextStep,
    connectionId = undefined,
    selectedChannelId = undefined,
    cardSpec = undefined,
    optionsToIssue = [],
    brief = undefined,
    eventKind,
    eventPayload = {},
    corrId = makeCorrelationId(),
  }) {
    const current = getGoal(actorUid, goalId)
    if (expectedRevision !== undefined && expectedRevision !== null && Number(expectedRevision) !== current.version) {
      fail(409, 'نسخهٔ درخواست تغییر کرده است؛ خروجی مرحلهٔ قدیمی اعمال نشد.')
    }
    if (current.status === 'cancelled') {
      fail(409, 'درخواست لغو شده است.')
    }
    const nextVersion = current.version + 1
    const ts = now()

    db.exec('BEGIN IMMEDIATE')
    try {
      const issued = optionsToIssue.length ? issueOptions(actorUid, goalId, nextVersion, optionsToIssue) : []
      const fullCard =
        cardSpec === undefined
          ? current.latestCard
          : cardSpec === null
            ? null
            : { ...cardSpec, goalId, revision: nextVersion, options: issued }

      run(
        `UPDATE manager_goals
         SET version = ?, status = ?, next_step = ?,
             connection_id = ?, selected_channel_id = ?,
             latest_card_json = ?, brief_json = ?, updated_at = ?
         WHERE id = ? AND owner_uid = ?`,
        nextVersion,
        nextStatus,
        nextStep,
        connectionId === undefined ? current.connectionId : connectionId,
        selectedChannelId === undefined ? current.selectedChannelId : selectedChannelId,
        fullCard ? JSON.stringify(fullCard) : null,
        brief === undefined ? (current.brief ? JSON.stringify(current.brief) : null) : brief ? JSON.stringify(brief) : null,
        ts,
        goalId,
        actorUid,
      )
      if (eventKind) {
        appendEvent({
          goalId,
          ownerUid: actorUid,
          goalVersion: nextVersion,
          corrId,
          eventKind,
          payload: eventPayload,
        })
      }
      db.exec('COMMIT')
    } catch (err) {
      db.exec('ROLLBACK')
      throw err
    }

    return getGoal(actorUid, goalId)
  }

  return {
    createGoalFromIntent,
    getGoal,
    getLatestActiveGoal,
    selectGoalOption,
    refineGoal,
    cancelGoal,
    advanceGoalState,
    appendEvent,
    issueOptions,
  }
}
