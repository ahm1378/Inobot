// `/api/dev/v1` Control API & Cursor-Replayable SSE Router (T017 · FR20, FR21 · A06, A08).
//
// Implements contracts/control-api.md:
//   - Mutating POST endpoints require `Idempotency-Key` (or `request_id` body fallback).
//   - State-changing commands on an existing Run validate `If-Match` (or `expected_version`).
//   - Uniform error envelope: `{ code, request_id, message, retryable, next_action, retry_at? }`.
//   - `GET /api/dev/v1/runs/:runId/events`: supports both real `text/event-stream` SSE with
//     `Last-Event-ID` cursor replay + gap `cursor.reset` handling AND `?format=json` batch reads.

import { randomUUID } from 'node:crypto'
import { fail } from '../../store.mjs'
import { formatDeliverySummary } from '../verification/verdict.mjs'

function getIdempotencyKey(req, body) {
  const header = req.headers['idempotency-key']
  const key = (Array.isArray(header) ? header[0] : header) || body?.request_id || body?.requestId
  if (!key || typeof key !== 'string' || key.trim().length < 2 || key.length > 160) {
    throw Object.assign(
      new Error('ارسال هدر Idempotency-Key برای فرمان‌های تغییردهنده الزامی است.'),
      {
        status: 400,
        public: true,
        code: 'missing_idempotency_key',
        retryable: false,
        next_action: 'supply_idempotency_key',
      },
    )
  }
  return key.trim()
}

function getExpectedVersion(req, body) {
  const rawHeader = req.headers['if-match']
  const h = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader
  if (h !== undefined && h !== null && String(h).trim() !== '') {
    const cleaned = String(h).trim().replace(/^W\//i, '').replace(/^"|"$/g, '')
    const parsed = Number(cleaned)
    if (!Number.isInteger(parsed) || parsed < 1) {
      fail(400, 'مقدار هدر If-Match معتبر نیست.')
    }
    return parsed
  }
  if (body?.expected_version !== undefined && body?.expected_version !== null) {
    return Number(body.expected_version)
  }
  if (body?.expectedVersion !== undefined && body?.expectedVersion !== null) {
    return Number(body.expectedVersion)
  }
  return undefined
}

function computeAllowedActions(runObj, hasPendingApproval) {
  const st = runObj.state
  const actions = ['status']
  if (hasPendingApproval || st === 'awaiting_approval') actions.push('approve', 'reject')
  if (st === 'draft' || st === 'preflight') actions.push('preflight', 'cancel')
  if (st === 'queued' || st === 'running') actions.push('pause', 'steer', 'cancel')
  if (st === 'paused' || st === 'blocked') actions.push('resume', 'steer', 'cancel')
  if (st === 'ready' || st === 'completed') actions.push('download_patch', 'fork')
  return [...new Set(actions)]
}

function buildStartCardPayload({ runObj, project, preflightReceipt, approval, limits }) {
  const usdMax = limits?.usd_nano ? (limits.usd_nano / 1e9).toFixed(2) : '0.25'
  const independenceState = preflightReceipt?.readiness || 'checking'
  const canClose = Boolean(preflightReceipt?.canCloseLaptop)
  const stopReasonFa =
    preflightReceipt?.blockedBy?.length > 0
      ? `مانع فعلی: ${preflightReceipt.blockedBy.join('، ')}`
      : !canClose
        ? 'پس از تأیید شروع و ثبت در صف سرور مستقل می‌شود'
        : ''
  const stopReasonEn =
    preflightReceipt?.blockedBy?.length > 0
      ? `Blocked by: ${preflightReceipt.blockedBy.join(', ')}`
      : !canClose
        ? 'Becomes laptop-independent once approved & queued on server'
        : ''

  return {
    runId: runObj.id,
    projectId: project.id,
    projectName: project.name,
    revision: runObj.currentRevision,
    version: runObj.version,
    approvalId: approval?.id || null,
    grantDigest: approval?.grantDigest || null,
    destination: runObj.binding?.executorKind === 'paired_device' ? 'personal_device' : 'hamrah_server',
    independence: {
      readiness: independenceState,
      canCloseLaptop: canClose,
    },
    limits: {
      maxUsd: `$${usdMax}`,
      maxCalls: limits?.model_calls || 60,
    },
    deliverables: runObj.deliverables,
    copy: {
      fa: {
        title: `شروع کار روی ${project.name}`,
        goal: runObj.goal,
        destinationLabel:
          runObj.binding?.executorKind === 'paired_device' ? 'اجرا روی مک شخصی' : 'سرور ابری همراه',
        independenceBadge: canClose
          ? 'مستقل از لپ‌تاپ (می‌تونی لپ‌تاپت رو ببندی)'
          : independenceState === 'blocked'
            ? 'نیازمند رفع پیش‌نیاز'
            : 'در انتظار تأیید برای انتقال مستقل به سرور',
        stopReason: stopReasonFa,
        budgetLabel: `سقف بودجه: حداکثر $${usdMax} · ${limits?.model_calls || 60} فراخوانی`,
        deliverableLabel: `خروجی: ${runObj.deliverables.join(' + ')}`,
        primaryAction: approval ? 'تأیید و شروع روی سرور' : 'بررسی آمادگی سرور',
        secondaryAction: 'لغو',
      },
      en: {
        title: `Start run on ${project.name}`,
        goal: runObj.goal,
        destinationLabel:
          runObj.binding?.executorKind === 'paired_device' ? 'Personal Mac Runner' : 'Hamrah Cloud Server',
        independenceBadge: canClose
          ? 'Server-independent (safe to close laptop)'
          : independenceState === 'blocked'
            ? 'Action required before start'
            : 'Awaiting approval for durable server queue',
        stopReason: stopReasonEn,
        budgetLabel: `Budget cap: up to $${usdMax} · ${limits?.model_calls || 60} calls`,
        deliverableLabel: `Deliverable: ${runObj.deliverables.join(' + ')}`,
        primaryAction: approval ? 'Approve & Queue on Server' : 'Run Server Preflight',
        secondaryAction: 'Cancel',
      },
    },
  }
}

function buildZeroCostStatusSummary(runObj, latestReceipt, artifacts) {
  const stateLabels = {
    draft: 'پیش‌نویس آمادهٔ بررسی است',
    preflight: 'در حال بررسی پیش‌نیازهای اجرای مستقل است',
    awaiting_approval: 'منتظر تأیید کارت شروع توسط شماست',
    queued: 'در صف پایدار سرور قرار دارد و به‌زودی اجرا می‌شود',
    running: `در حال اجرا روی سرور (مرحله: ${runObj.phase})`,
    verifying: 'در حال اجرای آزمون‌ها و بازبینی مستقل است',
    ready: 'نسخهٔ آزمایش‌شده و فایل Patch آمادهٔ دریافت است',
    completed: 'کار با موفقیت تکمیل شد',
    paused: 'فعلاً متوقف (Paused) است و منتظر دستور ادامه است',
    blocked: 'به مانع خورده و نیاز به تصمیم یا اتصال مجدد دارد',
    cancelled: 'توسط کاربر لغو شد',
    failed: 'اجرا بدون تأیید نهایی متوقف شد؛ آخرین نسخه محفوظ است',
  }
  const hasPatch = artifacts.some(a => a.kind === 'git_patch')
  return {
    zeroCost: true,
    modelCallsUsedForQuery: 0,
    usdCostForQuery: 0,
    runId: runObj.id,
    state: runObj.state,
    phase: runObj.phase,
    outcome: runObj.outcome,
    revision: runObj.currentRevision,
    version: runObj.version,
    canCloseLaptop: Boolean(latestReceipt?.canCloseLaptop),
    patchReady: hasPatch,
    messageFa: `وضعیت اجرا (${runObj.id.slice(0, 12)} · نسخهٔ ${runObj.currentRevision}): ${stateLabels[runObj.state] || runObj.state}.${hasPatch ? ' فایل Patch استاندارد آمادهٔ دانلود است.' : ''}`,
  }
}

export function createDevHttpRouter(ctx) {
  const { store, dev } = ctx
  const { get, all } = store

  function enrichRunDetail(uid, runObj) {
    const project = get('SELECT * FROM dev_projects WHERE id = ?', runObj.projectId)
    const preflightReceipt = dev.preflight.getLatestReceipt(uid, runObj.id)
    const pendingApprovalRow = get(
      "SELECT id FROM dev_approvals WHERE run_id = ? AND revision = ? AND status = 'pending' ORDER BY created_at DESC LIMIT 1",
      runObj.id,
      runObj.currentRevision,
    )
    const pendingApproval = pendingApprovalRow
      ? dev.grants.getApproval(uid, pendingApprovalRow.id)
      : null
    const latestChk = dev.checkpoints.getLatestHealthyCheckpoint(uid, runObj.id)
    const artifacts = dev.exporter.listRunArtifacts(uid, runObj.id)
    const holds = dev.usageLedger.listRunHolds(uid, runObj.id)
    const runBudgetRow = get(
      "SELECT id FROM dev_budgets WHERE owner_id = ? AND scope_kind = 'run' AND scope_id = ? LIMIT 1",
      runObj.ownerId,
      runObj.id,
    )
    const budget = runBudgetRow ? dev.usageLedger.getBudget(runObj.ownerId, runBudgetRow.id) : null
    const latestSeq = Number(
      get('SELECT COALESCE(MAX(seq), 0) AS s FROM dev_run_events WHERE run_id = ?', runObj.id).s,
    )
    const allowedActions = computeAllowedActions(runObj, Boolean(pendingApproval))
    const limits = runObj.revision?.plan?.limits || {
      usd_nano: budget?.units?.usd_nano?.limit ?? 250_000_000,
      model_calls: budget?.units?.model_calls?.limit ?? 60,
    }

    return {
      id: runObj.id,
      version: runObj.version,
      state: runObj.state,
      phase: runObj.phase,
      outcome: runObj.outcome,
      delivery_state: runObj.deliveryState,
      revision: runObj.currentRevision,
      latest_cursor: latestSeq,
      next_actions: allowedActions,
      run: runObj,
      project: project
        ? {
            id: project.id,
            name: project.name,
            slug: project.slug,
            canonicalRemote: project.canonical_remote,
            defaultRef: project.default_ref,
            sourceKind: project.source_kind,
            sensitivity: project.sensitivity,
          }
        : null,
      preflight: preflightReceipt,
      pending_approval: pendingApproval,
      checkpoint: latestChk,
      verdict: latestChk?.testSpec?.verdict || null,
      budget,
      usage_holds: holds,
      artifacts,
      start_card: buildStartCardPayload({
        runObj,
        project: project || { id: runObj.projectId, name: 'پروژه' },
        preflightReceipt,
        approval: pendingApproval,
        limits,
      }),
    }
  }

  async function handle(req, res, { uid, path, q, body }) {
    const reqTraceId =
      (Array.isArray(req.headers['x-request-id'])
        ? req.headers['x-request-id'][0]
        : req.headers['x-request-id']) || `req_${randomUUID().slice(0, 12)}`
    const subPath = path.slice('/api/dev/v1'.length) || '/'
    const method = req.method

    try {
      // 1. POST /api/dev/v1/intents (stateless parse + deterministic reference resolve + conflict check + $0 status query)
      if (method === 'POST' && subPath === '/intents') {
        const intent = dev.parseDeveloperIntent({
          messageId: body.message_id || body.messageId || reqTraceId,
          text: body.text || '',
          replyTo: body.reply_to || body.replyTo || null,
          activeProject: body.active_project || body.activeProject || null,
          selectedRun: body.selected_run || body.selectedRun || null,
          attachmentRefs: body.attachment_refs || body.attachmentRefs || [],
          cardResponse: body.card_response || body.cardResponse || null,
        })
        const resolved = dev.resolver.resolve(uid, intent, {
          conversationId: body.conversation_id || body.conversationId || 'default',
        })

        if (intent.kind === 'status_query' && resolved.run) {
          const latestReceipt = dev.preflight.getLatestReceipt(uid, resolved.run.id)
          const arts = dev.exporter.listRunArtifacts(uid, resolved.run.id)
          return {
            request_id: reqTraceId,
            intent,
            resolution: resolved,
            status_summary: buildZeroCostStatusSummary(resolved.run, latestReceipt, arts),
          }
        }

        const plan = dev.extractStructuredPlan(intent, resolved, {
          userTimezone: body.timezone || 'Asia/Tehran',
          explicitTimezoneKnown: body.timezone !== null,
        })
        return {
          request_id: reqTraceId,
          intent,
          resolution: resolved,
          plan,
        }
      }

      // 2. GET & POST /api/dev/v1/projects
      if (method === 'GET' && subPath === '/projects') {
        const items = dev.resolver.accessibleProjects(uid).map(p => ({
          id: p.id,
          ownerId: p.owner_id,
          name: p.name,
          slug: p.slug,
          aliases: JSON.parse(p.aliases_json || '[]'),
          sensitivity: p.sensitivity,
          canonicalRemote: p.canonical_remote,
          defaultRef: p.default_ref,
          sourceKind: p.source_kind,
          updatedAt: p.updated_at,
        }))
        return { request_id: reqTraceId, items }
      }

      if (method === 'POST' && subPath === '/projects') {
        getIdempotencyKey(req, body)
        const p = dev.runStore.ensureProject({
          ownerId: uid,
          name: body.name,
          aliases: body.aliases || [],
          sensitivity: body.sensitivity || 'standard',
          canonicalRemote: body.canonical_remote || body.canonicalRemote || '',
          defaultRef: body.default_ref || body.defaultRef || 'HEAD',
          sourceKind: body.source_kind || body.sourceKind || 'git',
        })
        res.statusCode = 201
        return {
          request_id: reqTraceId,
          id: p.id,
          project: {
            id: p.id,
            name: p.name,
            slug: p.slug,
            sensitivity: p.sensitivity,
            canonicalRemote: p.canonical_remote,
            defaultRef: p.default_ref,
          },
        }
      }

      // 3. POST /api/dev/v1/projects/:projectId/sources (pin Git ref -> snapshot)
      const projSourceMatch = subPath.match(/^\/projects\/([^/]+)\/sources$/)
      if (method === 'POST' && projSourceMatch) {
        getIdempotencyKey(req, body)
        const project = dev.runStore.ensureProject({ ownerId: uid, projectId: projSourceMatch[1] })
        const remoteUrl = body.remote_url || body.remoteUrl || project.canonical_remote
        const ref = body.ref || project.default_ref || 'HEAD'

        if (body.files && typeof body.files === 'object') {
          const snap = dev.snapshotStore.createSnapshot({
            ownerId: uid,
            projectId: project.id,
            baseSha: body.base_sha || '',
            files: body.files,
          })
          return { request_id: reqTraceId, project_id: project.id, snapshot: snap }
        }

        const co = await dev.checkoutPinnedGitRepository({
          remoteUrl,
          ref,
          pinnedSha: body.pinned_sha || null,
        })
        const snap = dev.snapshotStore.createSnapshot({
          ownerId: uid,
          projectId: project.id,
          baseSha: co.baseSha,
          files: co.files,
          entries: co.entries,
          omissions: co.omissions,
        })
        return {
          request_id: reqTraceId,
          project_id: project.id,
          base_sha: co.baseSha,
          omitted_count: co.omittedCount,
          snapshot: snap,
        }
      }

      // 4. GET & POST /api/dev/v1/connections (+ probe & revoke)
      if (method === 'GET' && subPath === '/connections') {
        return { request_id: reqTraceId, items: dev.profiles.listProfiles(uid) }
      }
      if (method === 'POST' && subPath === '/connections') {
        getIdempotencyKey(req, body)
        const prof = dev.profiles.registerProfile({
          ownerId: uid,
          provider: body.provider || 'antigravity',
          profileLabel: body.profile_label || body.profileLabel || 'پروفایل سرور',
          rawSubject: body.subject || `${uid}@hamrah.server`,
          executorScope: body.executor_scope || body.executorScope || 'server',
          deviceId: body.device_id || null,
          scopes: body.scopes || ['code_edit', 'plan', 'review'],
          expiresAt: body.expires_at || null,
        })
        const probed = await dev.profiles.probeProfile(uid, prof.id)
        res.statusCode = 201
        return { request_id: reqTraceId, profile: probed }
      }
      const connActionMatch = subPath.match(/^\/connections\/([^/]+)\/(probe|revoke)$/)
      if (method === 'POST' && connActionMatch) {
        getIdempotencyKey(req, body)
        const [, profileId, act] = connActionMatch
        if (act === 'probe') {
          const probed = await dev.profiles.probeProfile(uid, profileId)
          return { request_id: reqTraceId, profile: probed }
        }
        const revoked = dev.profiles.revokeProfile(uid, profileId, body.reason)
        return { request_id: reqTraceId, ...revoked }
      }

      // 5. POST /api/dev/v1/runs (creates 201 `draft` run + budget + pending StartCard approval)
      if (method === 'POST' && subPath === '/runs') {
        const idemKey = getIdempotencyKey(req, body)
        const project = body.project
          ? dev.runStore.ensureProject({ ownerId: uid, projectId: body.project })
          : dev.runStore.ensureProject({
              ownerId: uid,
              name: body.project_name || 'پروژهٔ جدید',
              canonicalRemote: body.source?.remote_url || '',
            })

        const snapshotId = body.source?.snapshot || body.snapshot_id || null
        let snapshotMeta = null
        if (snapshotId) {
          snapshotMeta = dev.snapshotStore.getSnapshotMeta(uid, snapshotId)
        }

        const profileId = body.account_refs?.coding || body.profile_id || null
        const limits = {
          usd_nano: Number(body.limits?.usd_nano ?? 250_000_000),
          model_calls: Number(body.limits?.model_calls ?? 60),
          cpu_seconds: Number(body.limits?.cpu_seconds ?? 7200),
          wall_seconds: Number(body.limits?.wall_seconds ?? 86_400),
          storage_bytes: Number(body.limits?.storage_bytes ?? 512 * 1024 * 1024),
        }
        const deadlineMs = body.deadline
          ? typeof body.deadline === 'number'
            ? body.deadline
            : Date.parse(body.deadline)
          : Date.now() + limits.wall_seconds * 1000

        const deliverables = body.delivery ? [body.delivery] : body.deliverables || ['patch']
        const prohibitions = body.constraints || ['no_production', 'no_merge', 'independent_of_laptop']

        const createdRun = dev.runStore.createRun({
          ownerId: uid,
          projectId: project.id,
          requestId: idemKey,
          source: body.channel || 'api',
          goal: body.goal,
          deliverables,
          exclusions: prohibitions,
          state: 'draft',
          phase: 'prepare',
          deadline: deadlineMs,
          plan: {
            criteria: body.criteria || [],
            limits,
            snapshotId,
            profileId,
            directives: body.directives || {},
          },
          constraints: { prohibitions },
          binding: {
            executorKind: body.target === 'paired_device' ? 'paired_device' : 'server',
            accountBindings: profileId ? [{ accountId: profileId, generation: 1 }] : [],
            snapshotHash: snapshotMeta?.manifestDigest || '',
            deliveryTarget: { kind: deliverables[0] || 'patch' },
          },
          link: body.turn_id
            ? { linkKind: 'chat_turn', turnId: body.turn_id, conversationId: body.conversation_id || '' }
            : null,
        })

        dev.resolver.recordFocus(uid, body.conversation_id || 'default', {
          projectId: project.id,
          runId: createdRun.id,
        })

        dev.usageLedger.upsertBudget({
          ownerId: uid,
          scopeKind: 'run',
          scopeId: createdRun.id,
          limits,
        })

        // Ensure a pending digest-bound approval exists for revision 1 if still in `draft`:
        let existingApproval = get(
          "SELECT id FROM dev_approvals WHERE run_id = ? AND revision = ? AND status = 'pending' LIMIT 1",
          createdRun.id,
          createdRun.currentRevision,
        )
        if (!existingApproval && createdRun.state === 'draft') {
          existingApproval = dev.grants.requestApproval({
            ownerId: uid,
            projectId: project.id,
            runId: createdRun.id,
            revision: createdRun.currentRevision,
            scopeAction: 'run:execute',
            boundSpec: {
              snapshotDigest: snapshotMeta?.manifestDigest || '',
              filesDigest: snapshotMeta?.manifestDigest || '',
              accountBindings: profileId ? [{ accountId: profileId }] : [],
              executorTarget: body.target === 'paired_device' ? 'paired_device' : 'server',
              budgetLimits: limits,
              deliveryTarget: { kind: deliverables[0] || 'patch' },
              prohibitions,
            },
          })
        }

        res.statusCode = 201
        return {
          request_id: reqTraceId,
          ...enrichRunDetail(uid, createdRun),
        }
      }

      // 6. GET /api/dev/v1/runs (Inbox pagination & filters)
      if (method === 'GET' && subPath === '/runs') {
        const includeArchived = q.get('include_archived') === '1' || q.get('include_archived') === 'true'
        const stateFilter = q.get('state') || null
        const projectFilter = q.get('project') || null
        const limit = Math.min(Math.max(1, Number(q.get('limit') || 30)), 100)
        const offset = Math.max(0, Number(q.get('cursor') || 0))

        // Sync any newly changed legacy jobs so unified inbox stays up-to-date:
        dev.legacyAdapter.backfillAll()

        const allMatching = dev.runStore.listRuns(uid, {
          includeArchived,
          state: stateFilter,
          projectId: projectFilter,
          limit: 200,
        })
        const slice = allMatching.slice(offset, offset + limit)
        const nextCursor = offset + slice.length < allMatching.length ? String(offset + slice.length) : null

        return {
          request_id: reqTraceId,
          total: allMatching.length,
          next_cursor: nextCursor,
          items: slice.map(r => enrichRunDetail(uid, r)),
        }
      }

      // 7. GET /api/dev/v1/runs/:runId
      const singleRunMatch = subPath.match(/^\/runs\/([^/]+)$/)
      if (method === 'GET' && singleRunMatch) {
        const runObj = dev.runStore.getRun(uid, singleRunMatch[1])
        return {
          request_id: reqTraceId,
          ...enrichRunDetail(uid, runObj),
        }
      }

      // 8. POST /api/dev/v1/runs/:runId/preflight
      const preflightMatch = subPath.match(/^\/runs\/([^/]+)\/preflight$/)
      if (method === 'POST' && preflightMatch) {
        const idemKey = getIdempotencyKey(req, body)
        const runObj = dev.runStore.getRun(uid, preflightMatch[1])
        if (runObj.state === 'draft') {
          dev.eventEngine.applyCommand({
            actorUid: uid,
            runId: runObj.id,
            requestId: `${idemKey}:enter_preflight`,
            expectedVersion: runObj.version,
            command: 'enter_preflight',
            nextState: 'preflight',
            eventKind: 'preflight.updated',
          })
        }
        const plan = runObj.revision?.plan || {}
        const receipt = await dev.preflight.runPreflight({
          actorUid: uid,
          runId: runObj.id,
          requestId: idemKey,
          snapshotId: body.snapshot_id || plan.snapshotId || null,
          profileId: body.profile_id || plan.profileId || null,
          allowSharedPoolFallback: Boolean(body.allow_shared_pool),
          commitHandover: false,
        })
        const refreshed = dev.runStore.getRun(uid, runObj.id)
        if (refreshed.state === 'preflight' && receipt.blockedBy.length === 0) {
          dev.eventEngine.applyCommand({
            actorUid: uid,
            runId: runObj.id,
            requestId: `${idemKey}:await_approval`,
            expectedVersion: refreshed.version,
            command: 'await_approval',
            nextState: 'awaiting_approval',
            eventKind: 'approval.requested',
          })
        }
        res.statusCode = 202
        return {
          request_id: reqTraceId,
          preflight: receipt,
          ...enrichRunDetail(uid, dev.runStore.getRun(uid, runObj.id)),
        }
      }

      // 9. POST /api/dev/v1/approvals/:approvalId/decide
      const approvalMatch = subPath.match(/^\/approvals\/([^/]+)\/decide$/)
      if (method === 'POST' && approvalMatch) {
        const idemKey = getIdempotencyKey(req, body)
        const approvalId = approvalMatch[1]
        const existingApr = dev.grants.getApproval(uid, approvalId)
        const runObj = dev.runStore.getRun(uid, existingApr.runId)

        // Idempotent replay if this exact `idemKey` already committed handover:
        const replayedReceipt = get(
          'SELECT id FROM dev_preflight_receipts WHERE owner_id = ? AND request_id = ?',
          uid,
          `${idemKey}:handover`,
        )
        if (replayedReceipt) {
          return {
            request_id: reqTraceId,
            replayed: true,
            ...enrichRunDetail(uid, dev.runStore.getRun(uid, runObj.id)),
          }
        }

        const decision = body.decision === 'reject' || body.approve === false ? 'reject' : 'approve'
        const decided = dev.grants.decideApproval({
          actorUid: uid,
          approvalId,
          decision,
          expectedGrantDigest: body.grant_hash || body.grantDigest || existingApr.grantDigest,
          expectedRevision: body.revision ?? existingApr.revision,
        })

        if (decision === 'reject') {
          dev.controls.cancel({
            actorUid: uid,
            runId: runObj.id,
            requestId: `${idemKey}:reject_cancel`,
            expectedVersion: runObj.version,
            reason: 'رد کارت شروع توسط کاربر',
          })
          return {
            request_id: reqTraceId,
            approval: decided,
            ...enrichRunDetail(uid, dev.runStore.getRun(uid, runObj.id)),
          }
        }

        // Approved! Execute durable handover preflight & queue atomically:
        const plan = runObj.revision?.plan || {}
        const snapMeta = plan.snapshotId
          ? dev.snapshotStore.getSnapshotMeta(uid, plan.snapshotId)
          : null
        const liveBoundSpec = {
          snapshotDigest: snapMeta?.manifestDigest || '',
          filesDigest: snapMeta?.manifestDigest || '',
          accountBindings: plan.profileId ? [{ accountId: plan.profileId }] : [],
          executorTarget: runObj.binding?.executorKind || 'server',
          budgetLimits: plan.limits || {},
          deliveryTarget: runObj.binding?.deliveryTarget || { kind: 'patch' },
          prohibitions: runObj.exclusions || [],
        }

        const receipt = await dev.preflight.runPreflight({
          actorUid: uid,
          runId: runObj.id,
          requestId: `${idemKey}:handover`,
          snapshotId: plan.snapshotId,
          profileId: plan.profileId,
          allowSharedPoolFallback: Boolean(body.allow_shared_pool),
          approvalId,
          boundGrantSpec: liveBoundSpec,
          commitHandover: true,
        })

        // Trigger async background server step if `ctx.devAutoRun !== false` and a model driver is available:
        const hasDriver =
          typeof ctx.devModelDriver === 'function' ||
          Boolean(ctx.env?.OPENROUTER_API_KEY || ctx.env?.HAMRAH_DEV_USE_LOCAL_MODEL === '1')
        if (ctx.devAutoRun !== false && hasDriver && receipt.readiness === 'independent') {
          queueMicrotask(() => {
            dev.executeNextServerStep({ ownerIdFilter: uid }).catch(() => {})
          })
        }

        return {
          request_id: reqTraceId,
          approval: dev.grants.getApproval(uid, approvalId),
          preflight: receipt,
          ...enrichRunDetail(uid, dev.runStore.getRun(uid, runObj.id)),
        }
      }

      // 10. POST /api/dev/v1/runs/:runId/commands
      const cmdMatch = subPath.match(/^\/runs\/([^/]+)\/commands$/)
      if (method === 'POST' && cmdMatch) {
        const runId = cmdMatch[1]
        const kind = String(body.kind || 'status')
        const runObj = dev.runStore.getRun(uid, runId)

        if (kind === 'status') {
          const latestReceipt = dev.preflight.getLatestReceipt(uid, runId)
          const arts = dev.exporter.listRunArtifacts(uid, runId)
          return {
            request_id: reqTraceId,
            status_summary: buildZeroCostStatusSummary(runObj, latestReceipt, arts),
            ...enrichRunDetail(uid, runObj),
          }
        }

        const idemKey = getIdempotencyKey(req, body)
        const expectedVersion = getExpectedVersion(req, body)
        if (expectedVersion === undefined) {
          throw Object.assign(
            new Error('ارسال نسخهٔ مورد انتظار (If-Match یا expected_version) برای تغییر وضعیت اجرا الزامی است.'),
            {
              status: 400,
              public: true,
              code: 'missing_expected_version',
              retryable: false,
              next_action: 'read_latest_version_and_retry',
            },
          )
        }

        let cmdResult
        if (kind === 'pause') {
          cmdResult = dev.controls.pause({
            actorUid: uid,
            runId,
            requestId: idemKey,
            expectedVersion,
            reason: body.reason,
          })
        } else if (kind === 'resume') {
          cmdResult = dev.controls.resume({
            actorUid: uid,
            runId,
            requestId: idemKey,
            expectedVersion,
            snapshotId: runObj.revision?.plan?.snapshotId || null,
            profileId: runObj.revision?.plan?.profileId || null,
          })
        } else if (kind === 'cancel') {
          cmdResult = dev.controls.cancel({
            actorUid: uid,
            runId,
            requestId: idemKey,
            expectedVersion,
            reason: body.reason,
          })
        } else if (kind === 'steer') {
          cmdResult = dev.controls.steer({
            actorUid: uid,
            runId,
            requestId: idemKey,
            expectedVersion,
            newGoal: body.goal || body.instruction,
            plan: { ...(runObj.revision?.plan || {}), ...(body.plan || {}) },
            constraints: body.constraints || runObj.revision?.constraints || {},
            requiresReapproval: Boolean(body.requires_reapproval),
            snapshotId: runObj.revision?.plan?.snapshotId || null,
          })
        } else if (kind === 'extend') {
          const runBudgetRow = get(
            "SELECT id FROM dev_budgets WHERE owner_id = ? AND scope_kind = 'run' AND scope_id = ? LIMIT 1",
            uid,
            runId,
          )
          if (!runBudgetRow) fail(404, 'بودجهٔ این اجرا پیدا نشد.')
          const extended = dev.usageLedger.extendBudget({
            ownerId: uid,
            budgetId: runBudgetRow.id,
            deltaLimits: body.delta_limits || { model_calls: 10, usd_nano: 50_000_000 },
          })
          cmdResult = { ok: true, budget: extended }
        } else {
          fail(400, `فرمان ناشناخته: ${kind}`)
        }

        return {
          request_id: reqTraceId,
          command_result: cmdResult,
          ...enrichRunDetail(uid, dev.runStore.getRun(uid, runId)),
        }
      }

      // 11. GET /api/dev/v1/runs/:runId/events (SSE with Last-Event-ID cursor recovery + JSON mode)
      const eventsMatch = subPath.match(/^\/runs\/([^/]+)\/events$/)
      if (method === 'GET' && eventsMatch) {
        const runId = eventsMatch[1]
        const runObj = dev.runStore.getRun(uid, runId)
        const lastEventHeader = req.headers['last-event-id']
        const rawCursor =
          (Array.isArray(lastEventHeader) ? lastEventHeader[0] : lastEventHeader) ??
          q.get('after_seq') ??
          '0'
        const parsedCursor = Number(rawCursor)
        const latestSeq = Number(
          get('SELECT COALESCE(MAX(seq), 0) AS s FROM dev_run_events WHERE run_id = ?', runId).s,
        )
        const cursorInvalidOrAhead =
          !Number.isInteger(parsedCursor) || parsedCursor < 0 || parsedCursor > latestSeq

        const effectiveCursor = cursorInvalidOrAhead ? 0 : parsedCursor
        const batch = dev.eventEngine.listEvents(uid, runId, {
          afterSeq: effectiveCursor,
          limit: 200,
        })

        const wantsSse =
          q.get('stream') === '1' ||
          (req.headers.accept || '').includes('text/event-stream')

        if (!wantsSse) {
          return {
            request_id: reqTraceId,
            cursor_reset: cursorInvalidOrAhead,
            snapshot_version: runObj.version,
            snapshot_state: runObj.state,
            ...batch,
          }
        }

        // Write SSE stream:
        res.statusCode = 200
        res.setHeader('Content-Type', 'text/event-stream; charset=utf-8')
        res.setHeader('Cache-Control', 'no-cache, no-transform')
        res.setHeader('Connection', 'keep-alive')
        res.write(': connected\n\n')

        if (cursorInvalidOrAhead) {
          res.write(
            `event: cursor.reset\ndata: ${JSON.stringify({
              runId,
              version: runObj.version,
              state: runObj.state,
              latestSeq,
            })}\n\n`,
          )
        }

        let sentSeq = effectiveCursor
        for (const ev of batch.events) {
          res.write(`id: ${ev.seq}\nevent: ${ev.kind}\ndata: ${JSON.stringify(ev)}\n\n`)
          sentSeq = ev.seq
        }

        // If client requested one-shot SSE replay (`?once=1`), close cleanly after flushing backlog:
        if (q.get('once') === '1') {
          res.end()
          return
        }

        const pollTimer = setInterval(() => {
          if (res.writableEnded) {
            clearInterval(pollTimer)
            return
          }
          try {
            const nextBatch = dev.eventEngine.listEvents(uid, runId, { afterSeq: sentSeq, limit: 50 })
            if (nextBatch.events.length === 0) {
              res.write(': heartbeat\n\n')
            } else {
              for (const ev of nextBatch.events) {
                res.write(`id: ${ev.seq}\nevent: ${ev.kind}\ndata: ${JSON.stringify(ev)}\n\n`)
                sentSeq = ev.seq
              }
            }
          } catch {
            clearInterval(pollTimer)
            res.end()
          }
        }, 2000)
        pollTimer.unref?.()
        req.on('close', () => clearInterval(pollTimer))
        return
      }

      // 12. GET /api/dev/v1/runs/:runId/diff | /checks | /usage | /artifacts
      const subResourceMatch = subPath.match(/^\/runs\/([^/]+)\/(diff|checks|usage|artifacts)$/)
      if (method === 'GET' && subResourceMatch) {
        const [, runId, kind] = subResourceMatch
        const runObj = dev.runStore.getRun(uid, runId)
        const revFilter = q.get('revision') ? Number(q.get('revision')) : null

        if (kind === 'artifacts') {
          return {
            request_id: reqTraceId,
            run_id: runId,
            revision: revFilter || runObj.currentRevision,
            items: dev.exporter.listRunArtifacts(uid, runId, { revision: revFilter }),
          }
        }
        if (kind === 'diff') {
          const arts = dev.exporter.listRunArtifacts(uid, runId, {
            revision: revFilter || runObj.currentRevision,
          })
          const patchArt = arts.find(a => a.kind === 'git_patch')
          const patchText = patchArt
            ? dev.exporter.readArtifactBytes(uid, patchArt.id).buffer.toString('utf8')
            : ''
          return {
            request_id: reqTraceId,
            run_id: runId,
            revision: revFilter || runObj.currentRevision,
            verified: ['ready', 'completed'].includes(runObj.state),
            changed_files: patchArt?.metadata?.changedFiles || [],
            patch_artifact_id: patchArt?.id || null,
            patch_sha256: patchArt?.sha256 || null,
            patch: patchText,
          }
        }
        if (kind === 'checks') {
          const latestChk = dev.checkpoints.getLatestHealthyCheckpoint(uid, runId)
          const verdict = latestChk?.testSpec?.verdict || null
          return {
            request_id: reqTraceId,
            run_id: runId,
            revision: runObj.currentRevision,
            verdict,
            summary_fa: verdict ? formatDeliverySummary(verdict) : 'هنوز آزمون نهایی ثبت نشده است.',
          }
        }
        if (kind === 'usage') {
          const runBudgetRow = get(
            "SELECT id FROM dev_budgets WHERE owner_id = ? AND scope_kind = 'run' AND scope_id = ? LIMIT 1",
            uid,
            runId,
          )
          return {
            request_id: reqTraceId,
            run_id: runId,
            budget: runBudgetRow ? dev.usageLedger.getBudget(uid, runBudgetRow.id) : null,
            holds: dev.usageLedger.listRunHolds(uid, runId),
          }
        }
      }

      // 13. GET /api/dev/v1/artifacts/:artifactId/download (ACL-protected binary/patch download)
      const downloadMatch = subPath.match(/^\/artifacts\/([^/]+)\/download$/)
      if (method === 'GET' && downloadMatch) {
        const { meta, buffer } = dev.exporter.readArtifactBytes(uid, downloadMatch[1])
        res.statusCode = 200
        res.setHeader('Content-Type', meta.contentType)
        res.setHeader('Content-Length', buffer.byteLength)
        res.setHeader('Content-Disposition', `attachment; filename="${meta.filename}"`)
        res.setHeader('X-Artifact-SHA256', meta.sha256)
        res.end(buffer)
        return
      }

      throw Object.assign(new Error('مسیر درخواستی در API برنامه‌نویس پیدا نشد.'), {
        status: 404,
        public: true,
        code: 'not_found',
        retryable: false,
      })
    } catch (err) {
      if (res.headersSent) {
        res.end()
        return
      }
      const status = err?.public ? err.status || 400 : 500
      const code =
        err?.code ||
        (status === 401
          ? 'auth_required'
          : status === 403
            ? 'policy_denied'
            : status === 404
              ? 'not_found'
              : status === 409
                ? 'conflict'
                : status === 429
                  ? 'budget_exhausted'
                  : 'internal_error')
      res.statusCode = status
      res.setHeader('Content-Type', 'application/json; charset=utf-8')
      res.end(
        JSON.stringify({
          code,
          request_id: reqTraceId,
          error: err?.public ? err.message : 'مشکلی پیش آمد. دوباره تلاش کن.',
          message: err?.public ? err.message : 'مشکلی پیش آمد. دوباره تلاش کن.',
          retryable: Boolean(err?.retryable),
          next_action: err?.next_action || (status === 409 ? 'refresh_run_snapshot' : null),
          ...(err?.retry_at ? { retry_at: err.retry_at } : {}),
        }),
      )
    }
  }

  return { handle }
}
