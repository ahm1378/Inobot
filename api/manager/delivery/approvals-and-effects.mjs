// Exact Digest-Bound Draft Approval, Audience Redaction, Pre-Dispatch Re-Read & Cross-Path Single-Effect Dispatcher
// (`T041`, `T042`, `T043`, `T044`, `T045`, `T046`, `T047`, `T048` · `FR11`, `FR12` · `A11`, `A12`).

import { randomUUID, createHash } from 'node:crypto'
import { fail } from '../../store.mjs'
import { AUTHORITY_TIERS, notFoundOpaque } from '../policy/authority.mjs'

const MASS_MENTION_RE = /@(channel|all|here)\b/gi
const DEFAULT_CONFIDENTIAL_MARKERS = [
  /سقف\s+بودجهٔ?\s+محرمانه/iu,
  /حقوق\s+فردی/iu,
  /شماره\s+حساب\s+شخصی/iu,
  /\[CONFIDENTIAL\]/i,
]

export function neutralizeUnauthorizedMentions(text, { allowMassMention = false, allowedHandles = [] } = {}) {
  let out = String(text || '')
  if (!allowMassMention) {
    out = out.replace(MASS_MENTION_RE, '@\u200b$1')
  }
  const allowedSet = new Set(allowedHandles.map(h => h.toLowerCase()))
  out = out.replace(/@([a-z0-9._-]{2,40})/gi, (full, handle) => {
    if (['channel', 'all', 'here'].includes(handle.toLowerCase())) return full
    return allowedSet.has(handle.toLowerCase()) ? full : `@\u200b${handle}`
  })
  return out
}

export function createManagerDeliveryEngine(
  store,
  { authority, sessions, attention, effects, fetchFn = globalThis.fetch, now = Date.now } = {},
) {
  const { db, get, all, run } = store

  db.exec(`
    CREATE TABLE IF NOT EXISTS manager_draft_approvals (
      approval_id TEXT PRIMARY KEY,
      owner_uid TEXT NOT NULL,
      workspace_id TEXT NOT NULL,
      draft_id TEXT NOT NULL,
      draft_version INTEGER NOT NULL,
      effect_digest TEXT NOT NULL,
      connection_id TEXT NOT NULL,
      connection_generation INTEGER NOT NULL,
      channel_id TEXT NOT NULL,
      root_post_id TEXT NOT NULL,
      sender_remote_id TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      revoked_at INTEGER,
      consumed_effect_id TEXT,
      created_at INTEGER NOT NULL
    ) STRICT;

    -- Data-model invariant (data-model.md single logical reply):
    -- Shared logical-reply reservation across manual click, overlapping rules, and event triggers!
    CREATE TABLE IF NOT EXISTS manager_logical_replies (
      logical_key TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL,
      owner_uid TEXT NOT NULL,
      sender_remote_id TEXT NOT NULL,
      instance_base TEXT NOT NULL,
      channel_id TEXT NOT NULL,
      root_post_id TEXT NOT NULL,
      request_post_id TEXT NOT NULL,
      reply_purpose TEXT NOT NULL,
      effect_id TEXT NOT NULL,
      claimed_by_source TEXT NOT NULL,
      created_at INTEGER NOT NULL
    ) STRICT;
  `)

  // T041 & T042: Build Message Approval Card clearly distinguishing DM vs Group Channel,
  // checking audience confidentiality & neutralizing unauthorized mentions!
  function prepareMessageApprovalCard(
    actorUid,
    draftId,
    { allowMassMention = false, allowedHandles = [], confidentialTerms = [] } = {},
  ) {
    const draft = attention.getDraft(actorUid, draftId)
    const conn = sessions.getConnection(actorUid, draft.connectionId)

    // T042: Check private/confidential leakage to group channels!
    if (draft.audienceKind !== 'direct_message') {
      for (const re of DEFAULT_CONFIDENTIAL_MARKERS) {
        if (re.test(draft.draftText)) {
          fail(403, 'این متن حاوی اطلاعات محرمانه است و اجازهٔ ارسال در کانال گروهی را ندارد.')
        }
      }
      for (const term of confidentialTerms) {
        if (term && draft.draftText.includes(term)) {
          fail(403, 'اطلاعات داخلی انتخاب‌شده نباید در کانال عمومی یا گروهی منتشر شود.')
        }
      }
    }

    const sanitizedText = neutralizeUnauthorizedMentions(draft.draftText, {
      allowMassMention,
      allowedHandles,
    })
    const updatedDraft =
      sanitizedText !== draft.draftText
        ? attention.updateDraftText(actorUid, draftId, { newText: sanitizedText })
        : draft

    return {
      draftId: updatedDraft.id,
      version: updatedDraft.version,
      effectDigest: updatedDraft.effectDigest,
      senderIdentityFa: `${conn.maskedAccount || conn.remoteUsername} (${conn.orgName})`,
      senderRemoteId: updatedDraft.senderRemoteId,
      destinationChannelId: updatedDraft.channelId,
      destinationLabelFa: updatedDraft.channelLabel,
      audienceKind: updatedDraft.audienceKind,
      audienceBadgeFa:
        updatedDraft.audienceKind === 'direct_message'
          ? 'پیام خصوصی مستقیم (۱ به ۱)'
          : updatedDraft.audienceKind === 'channel_private'
            ? 'کانال خصوصی گروهی'
            : 'کانال عمومی تیم (همهٔ اعضا می‌بینند)',
      rootPostId: updatedDraft.rootPostId,
      targetPostId: updatedDraft.targetPostId,
      editableText: updatedDraft.draftText,
      connectionGeneration: conn.generation,
    }
  }

  // T043: Issue a 1-time approval token strictly bound to `(draftId, version, effectDigest, connectionGeneration, TTL)`!
  function approveDraftVersion(
    actorUid,
    { draftId, expectedVersion, expectedEffectDigest, ttlMs = 10 * 60_000 },
  ) {
    const draft = attention.getDraft(actorUid, draftId)
    const conn = sessions.getConnection(actorUid, draft.connectionId)
    if (conn.state !== 'active' || conn.generation !== draft.connectionGeneration) {
      fail(409, 'اتصال حساب تغییر کرده است؛ پیش‌نویس را دوباره بررسی کن.')
    }
    if (Number(expectedVersion) !== draft.version || expectedEffectDigest !== draft.effectDigest) {
      fail(409, 'متن، مخاطب یا نسخهٔ پیش‌نویس تغییر کرده است؛ تأیید قدیمی معتبر نیست.')
    }

    const approvalId = 'mapr_' + randomUUID().replace(/-/g, '').slice(0, 16)
    const ts = now()
    run(
      `INSERT INTO manager_draft_approvals(
         approval_id, owner_uid, workspace_id, draft_id, draft_version, effect_digest,
         connection_id, connection_generation, channel_id, root_post_id, sender_remote_id,
         expires_at, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      approvalId,
      actorUid,
      draft.workspaceId,
      draft.id,
      draft.version,
      draft.effectDigest,
      conn.id,
      conn.generation,
      draft.channelId,
      draft.rootPostId,
      draft.senderRemoteId,
      ts + ttlMs,
      ts,
    )
    return {
      approvalId,
      draftId: draft.id,
      version: draft.version,
      effectDigest: draft.effectDigest,
      expiresAt: ts + ttlMs,
    }
  }

  function computeLogicalReplyKey({
    workspaceId,
    senderRemoteId,
    instanceBase,
    channelId,
    rootPostId,
    requestPostId,
    replyPurpose = 'answer_request',
  }) {
    return createHash('sha256')
      .update(
        JSON.stringify([
          workspaceId,
          senderRemoteId,
          instanceBase,
          channelId,
          rootPostId,
          requestPostId,
          replyPurpose,
        ]),
      )
      .digest('hex')
  }

  // T044, T045, T046, T047: Dispatch an approved reply with:
  //   1. Full authority, digest, version, TTL & connectionGeneration re-validation (`T043`)
  //   2. Pre-dispatch live thread re-read to stop if teammate/requester replied after approval (`T044`)
  //   3. Atomic `manager_logical_replies` + `EffectsLedger` reservation BEFORE network I/O (`T045`)
  //   4. Destination response root_id/channel_id verification (`T046`)
  //   5. Crash recovery & `unknown_delivery` destination inspection (`T047` — incomplete search NEVER resends!)
  async function dispatchApprovedReply({
    actorUid,
    approvalId,
    goal = null,
    dispatchSource = 'manual_decide',
    replyPurpose = 'answer_request',
    customPerformPost = null, // optional fault-injection transport for crash/mismatch tests
    customInspectThread = null, // optional fault-injection probe for recovery tests
  }) {
    const apr = get('SELECT * FROM manager_draft_approvals WHERE approval_id = ?', approvalId)
    if (!apr || apr.owner_uid !== actorUid) notFoundOpaque()
    if (apr.revoked_at !== null) fail(409, 'این تأییدیه لغو شده است.')
    if (now() >= apr.expires_at) fail(409, 'مهلت این تأییدیه تمام شده است؛ نسخهٔ تازه را تأیید کن.')

    const draft = attention.getDraft(actorUid, apr.draft_id)
    // T043: Re-verify exact draft version & effectDigest (even 1 changed whitespace or channel change invalidates!)
    if (
      draft.version !== apr.draft_version ||
      draft.effectDigest !== apr.effect_digest ||
      draft.channelId !== apr.channel_id ||
      draft.rootPostId !== apr.root_post_id
    ) {
      fail(409, 'پیش‌نویس پس از تأیید تغییر کرده است؛ تأیید قبلی باطل شد.')
    }

    const { accessToken, generation, connection } = sessions.resolveActiveAccessToken(actorUid, apr.connection_id)
    if (generation !== apr.connection_generation) {
      fail(409, 'نشست حساب تغییر کرده است؛ تأیید قبلی دیگر معتبر نیست.')
    }

    // Central authority check (`T010`): enforces workspace `write` flag & `no_send` prohibition!
    authority.evaluateOperation({
      actorUid,
      workspaceId: draft.workspaceId,
      goal,
      tier: AUTHORITY_TIERS.EXTERNAL_EFFECT,
      operation: 'mattermost.post_reply',
      connection,
      explicitApproval: { approved: true, connectionGeneration: generation },
    })

    const logicalKey = computeLogicalReplyKey({
      workspaceId: draft.workspaceId,
      senderRemoteId: draft.senderRemoteId,
      instanceBase: connection.instanceBase,
      channelId: draft.channelId,
      rootPostId: draft.rootPostId,
      requestPostId: draft.targetPostId,
      replyPurpose,
    })

    // Check if this logical reply was ALREADY claimed by manual approval, an overlapping rule, or a prior retry (`T045` / `A12`)!
    let existingLock = get('SELECT * FROM manager_logical_replies WHERE logical_key = ?', logicalKey)
    if (!existingLock) {
      // T044: Before reserving & dispatching, re-read the live remote thread to make sure nobody answered/cancelled in the meantime!
      const liveThread = customInspectThread
        ? await customInspectThread({ phase: 'pre_dispatch', draft, connection, accessToken })
        : await fetchLiveThread(connection.instanceBase, accessToken, draft.rootPostId)

      if (!liveThread.ok) {
        fail(503, 'پیش از ارسال نتوانستم آخرین وضعیت رشته را در سرور بررسی کنم؛ برای ایمنی چیزی ارسال نشد.')
      }

      const newerExternalPosts = liveThread.posts.filter(
        p =>
          (p.update_at || p.create_at) > draft.sourceRevisionTs &&
          p.id !== draft.targetPostId &&
          Number(p.delete_at || 0) === 0,
      )
      const targetDeleted = liveThread.posts.some(
        p => p.id === draft.targetPostId && Number(p.delete_at || 0) > 0,
      )
      if (targetDeleted || newerExternalPosts.length > 0) {
        return {
          status: 'halted_destination_changed',
          sent: false,
          reason: targetDeleted ? 'target_post_deleted' : 'newer_reply_arrived',
          messageFa: targetDeleted
            ? 'پیام اصلی در کانال حذف شده است؛ متن قبلی را نفرستادم.'
            : 'در فاصلهٔ تأیید شما پیام تازه‌ای در این رشته ثبت شد؛ متن قبلی را نفرستادم تا ابتدا پاسخ جدید را ببینی.',
        }
      }

      // Atomically reserve the single logical reply row + `EffectsLedger` `planned` row in ONE transaction (`T045`)!
      db.exec('BEGIN IMMEDIATE')
      try {
        existingLock = get('SELECT * FROM manager_logical_replies WHERE logical_key = ?', logicalKey)
        if (!existingLock) {
          const planned = effects.plan({
            uid: actorUid,
            ownerKind: 'manager_logical_reply',
            ownerId: logicalKey,
            occurrenceSeq: 1,
            stepKey: 'mattermost_post',
            channel: 'mattermost',
            target: `${connection.instanceBase}/channels/${draft.channelId}/roots/${draft.rootPostId}`,
            payload: {
              channelId: draft.channelId,
              rootPostId: draft.rootPostId,
              senderRemoteId: draft.senderRemoteId,
              effectDigest: draft.effectDigest,
            },
          })
          run(
            `INSERT INTO manager_logical_replies(
               logical_key, workspace_id, owner_uid, sender_remote_id, instance_base,
               channel_id, root_post_id, request_post_id, reply_purpose, effect_id, claimed_by_source, created_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            logicalKey,
            draft.workspaceId,
            actorUid,
            draft.senderRemoteId,
            connection.instanceBase,
            draft.channelId,
            draft.rootPostId,
            draft.targetPostId,
            replyPurpose,
            planned.id,
            dispatchSource,
            now(),
          )
          run(
            'UPDATE manager_draft_approvals SET consumed_effect_id = ? WHERE approval_id = ?',
            planned.id,
            approvalId,
          )
          existingLock = get('SELECT * FROM manager_logical_replies WHERE logical_key = ?', logicalKey)
        }
        db.exec('COMMIT')
      } catch (err) {
        db.exec('ROLLBACK')
        throw err
      }
    }

    // If another overlapping path (e.g. rule #2 or manual double-click) already claimed & verified/halted this logical reply,
    // return the single shared effect receipt WITHOUT executing a second send!
    const currentEffect = effects.getById(existingLock.effect_id)
    if (currentEffect?.status === 'verified') {
      return {
        status: 'verified',
        effectId: currentEffect.id,
        receipt: currentEffect.receipt,
        replayedReceipt: true,
        claimedBySource: existingLock.claimed_by_source,
      }
    }
    if (currentEffect?.status === 'unknown_delivery') {
      return {
        status: 'unknown_delivery',
        effectId: currentEffect.id,
        sent: null,
        messageFa: 'نتونستم مطمئن بشم پیام قبلی ثبت شده یا نه؛ برای جلوگیری از ارسال تکراری دوباره نفرستادم.',
      }
    }

    // Execute through `EffectsLedger` with destination inspection (`T046`, `T047`):
    const execOut = await effects.execute(
      {
        uid: actorUid,
        ownerKind: 'manager_logical_reply',
        ownerId: logicalKey,
        occurrenceSeq: 1,
        stepKey: 'mattermost_post',
        channel: 'mattermost',
        target: `${connection.instanceBase}/channels/${draft.channelId}/roots/${draft.rootPostId}`,
        payload: { effectDigest: draft.effectDigest },
      },
      {
        perform: async ({ effectId }) => {
          const createdPost = customPerformPost
            ? await customPerformPost({ effectId, draft, connection, accessToken })
            : await postToMattermost(connection.instanceBase, accessToken, {
                channel_id: draft.channelId,
                root_id: draft.rootPostId,
                message: draft.draftText,
                props: { hamrah_effect_id: effectId },
              })

          // T046: Even if HTTP 200/201 succeeded, verify destination post ID, channel_id, root_id & sender user_id!
          if (
            !createdPost?.id ||
            createdPost.channel_id !== draft.channelId ||
            (draft.rootPostId && createdPost.root_id !== draft.rootPostId) ||
            createdPost.user_id !== draft.senderRemoteId
          ) {
            throw Object.assign(
              new Error('پاسخ سرور مقصد با رشته یا کانال مورد انتظار تطبیق نداشت.'),
              { status: 422, rejected: false, ambiguous: true, code: 'destination_thread_mismatch' },
            )
          }

          return {
            ok: true,
            providerPostId: createdPost.id,
            channelId: createdPost.channel_id,
            rootPostId: createdPost.root_id,
            senderRemoteId: createdPost.user_id,
            verifiedAt: now(),
          }
        },
        inspectDestination: async () => {
          // T047: Read-only reconciliation probe — an incomplete/truncated search MUST return `{ delivered: undefined }`
          // (so it becomes `unknown_delivery`), NEVER `{ delivered: false }`!
          const th = customInspectThread
            ? await customInspectThread({ phase: 'reconcile', draft, connection, accessToken })
            : await fetchLiveThread(connection.instanceBase, accessToken, draft.rootPostId)

          if (!th.ok || th.incomplete === true) {
            return { delivered: undefined } // -> `unknown_delivery`, zero resend!
          }

          const hit = th.posts.find(
            p =>
              p.user_id === draft.senderRemoteId &&
              (p.root_id || '') === (draft.rootPostId || '') &&
              p.message === draft.draftText &&
              Number(p.delete_at || 0) === 0,
          )
          if (hit) {
            return {
              delivered: true,
              receipt: {
                ok: true,
                reconciledFromDestination: true,
                providerPostId: hit.id,
                channelId: hit.channel_id,
                rootPostId: hit.root_id,
                verifiedAt: now(),
              },
            }
          }
          return { delivered: false }
        },
      },
    )

    return execOut
  }

  // Read-only manual reconciliation (`POST /api/manager/effects/:id/reconcile` · `control-api.md` & `D14`):
  // NEVER sends anything; only inspects destination to resolve `executing` / `unknown_delivery` if proof now exists!
  async function reconcileEffectReadOnly(actorUid, effectId, { customInspectFn = null } = {}) {
    const eff = effects.getById(effectId)
    if (!eff || eff.uid !== actorUid) notFoundOpaque()
    if (eff.status === 'verified') {
      return { status: 'verified', effectId: eff.id, receipt: eff.receipt, sentNothing: true }
    }
    if (typeof customInspectFn === 'function') {
      const probe = await customInspectFn(eff)
      if (probe?.delivered === true) {
        const updated = effects.markVerified(eff.id, probe.receipt || { ok: true, reconciled: true })
        return { status: 'verified', effectId: updated.id, receipt: updated.receipt, sentNothing: true }
      }
      if (probe?.delivered === false && probe.completeCoverage === true) {
        return { status: 'confirmed_absent', effectId: eff.id, sentNothing: true }
      }
    }
    return {
      status: 'unknown_delivery',
      effectId: eff.id,
      sentNothing: true,
      messageFa: 'ممکنه پیام اول ثبت شده باشه ولی شاهد قطعی در مقصد پیدا نشد؛ خودکار دوباره ارسال نکردم.',
    }
  }

  // T048: Batch execution with independent per-item effect rows & receipts — partial failure never re-sends verified items!
  async function executeBatchEffects(actorUid, { batchId, items = [], performItemFn }) {
    const results = []
    for (let i = 0; i < items.length; i++) {
      const item = items[i]
      const res = await effects.execute(
        {
          uid: actorUid,
          ownerKind: 'manager_batch',
          ownerId: batchId,
          occurrenceSeq: 1,
          stepKey: `item_${item.itemKey || i}`,
          channel: item.channel || 'mattermost',
          target: item.target || '',
          payload: item.payload || {},
        },
        {
          perform: ({ effectId, attempt }) => performItemFn({ item, effectId, attempt }),
        },
      )
      results.push({ itemKey: item.itemKey || String(i), ...res })
    }
    return {
      batchId,
      allVerified: results.every(r => r.status === 'verified'),
      results,
    }
  }

  async function fetchLiveThread(instanceBase, accessToken, rootPostId) {
    try {
      const resp = await fetchFn(`${instanceBase.replace(/\/+$/, '')}/api/v4/posts/${rootPostId}/thread`, {
        method: 'GET',
        headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' },
        redirect: 'error',
        signal: AbortSignal.timeout(8000),
      })
      if (!resp.ok) return { ok: false, status: resp.status, posts: [] }
      const data = await resp.json()
      return { ok: true, incomplete: false, posts: Object.values(data?.posts || {}) }
    } catch {
      return { ok: false, posts: [] }
    }
  }

  async function postToMattermost(instanceBase, accessToken, body) {
    const resp = await fetchFn(`${instanceBase.replace(/\/+$/, '')}/api/v4/posts`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
    })
    if (!resp.ok) {
      throw Object.assign(new Error(`Mattermost POST failed (${resp.status})`), {
        status: resp.status,
        rejected: resp.status >= 400 && resp.status < 500,
      })
    }
    return resp.json()
  }

  return {
    prepareMessageApprovalCard,
    approveDraftVersion,
    dispatchApprovedReply,
    reconcileEffectReadOnly,
    executeBatchEffects,
    computeLogicalReplyKey,
  }
}
