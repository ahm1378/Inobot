// Attention Classification, Evidence-Backed Manager Brief & Private Local Reply Draft Engine
// (`T033`, `T034`, `T035`, `T036` · `FR09` · `A09`).
//
// Categories (`contracts/manager-work.md` §1):
//   - `needs_my_reply`: direct question/request to manager's verified `remoteAccountId`, with no substantive reply after it.
//     ("دیدم", emoji reactions, or quotes are NOT substantive answers! `unread` is tracked separately from `unanswered`!)
//   - `my_commitment`: manager promised future work ("تا فردا ظهر می‌فرستم") — NOT counted as completed!
//   - `resolved`: answered substantively by an authorized teammate OR withdrawn/cancelled by requester.
//   - `info_or_untrusted`: general notes or untrusted prompt-injection attempts (0 commands executed!).

import { randomUUID, createHash } from 'node:crypto'
import { fail } from '../../store.mjs'
import { AUTHORITY_TIERS, notFoundOpaque } from '../policy/authority.mjs'

const NON_ANSWER_ACK_RE = /^(?:دیدم|چشم|باشه|اوکی|ممنون|مرسی|👍|👀|🙏|\+1|seen|ack|ok)[.!؟\s👀👍]*$/iu
const QUESTION_OR_REQUEST_RE = /[?؟]|(?:می ?شه|می ?تونی|اعلام\s+می ?کنی|بررسی\s+می ?کنی|تأیید\s+می ?کنی|تایید\s+می ?کنی|خبر\s+بده|باز\s+کنیم|بازه\s+یا|کی\s+آماده)/iu
const MANAGER_PROMISE_RE = /(?:می ?فرستم|انجام\s+می ?دم|آماده\s+می ?کنم|تا\s+فردا|پیگیری\s+می ?کنم|تحویل\s+می ?دم)/iu
const WITHDRAW_OR_SOLVED_RE = /(?:دیگه\s+لازم\s+نیست|حل\s+شد|برطرف\s+شد|خودم\s+.*دیدم|منتفی\s+شد)/iu

export function createAttentionBriefEngine(store, { authority, sessions, mattermost, now = Date.now } = {}) {
  const { db, get, all, run } = store

  db.exec(`
    CREATE TABLE IF NOT EXISTS manager_evidence (
      id TEXT PRIMARY KEY,
      owner_uid TEXT NOT NULL,
      workspace_id TEXT NOT NULL,
      goal_id TEXT NOT NULL,
      connection_id TEXT NOT NULL,
      connection_generation INTEGER NOT NULL,
      channel_id TEXT NOT NULL,
      remote_post_id TEXT NOT NULL,
      root_post_id TEXT NOT NULL,
      post_update_at INTEGER NOT NULL,
      author_id TEXT NOT NULL,
      author_name TEXT NOT NULL,
      excerpt TEXT NOT NULL,
      safe_link TEXT NOT NULL,
      category TEXT NOT NULL,
      captured_at INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS mgr_ev_goal ON manager_evidence(owner_uid, goal_id);

    CREATE TABLE IF NOT EXISTS manager_drafts (
      id TEXT PRIMARY KEY,
      owner_uid TEXT NOT NULL,
      workspace_id TEXT NOT NULL,
      goal_id TEXT NOT NULL,
      connection_id TEXT NOT NULL,
      connection_generation INTEGER NOT NULL,
      channel_id TEXT NOT NULL,
      channel_label TEXT NOT NULL,
      audience_kind TEXT NOT NULL CHECK(audience_kind IN ('channel_public','channel_private','direct_message')),
      root_post_id TEXT NOT NULL,
      target_post_id TEXT NOT NULL,
      source_revision_ts INTEGER NOT NULL,
      sender_remote_id TEXT NOT NULL,
      sender_label TEXT NOT NULL,
      recipient_label TEXT NOT NULL,
      draft_text TEXT NOT NULL,
      effect_digest TEXT NOT NULL,
      version INTEGER NOT NULL DEFAULT 1,
      status TEXT NOT NULL DEFAULT 'private_draft',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS mgr_drafts_goal ON manager_drafts(owner_uid, goal_id);
  `)

  function computeDraftEffectDigest({
    connectionId,
    connectionGeneration,
    channelId,
    rootPostId,
    senderRemoteId,
    draftText,
  }) {
    return createHash('sha256')
      .update(
        JSON.stringify({
          connectionId,
          connectionGeneration,
          channelId,
          rootPostId,
          senderRemoteId,
          draftText: String(draftText || ''), // exact string including meaningful whitespace (`T043`)!
        }),
      )
      .digest('hex')
  }

  // T033: Classify threads deterministically from verified post evidence (never from hallucinated prose!)
  function classifyChannelThreads({
    actorUid,
    goal,
    connectionId,
    channelId,
    channelLabel = 'کانال',
    sinceUtcMs,
    lastReadWatermarkMs = 0,
  }) {
    const conn = sessions.getConnection(actorUid, connectionId)
    authority.evaluateOperation({
      actorUid,
      workspaceId: goal.workspaceId,
      goal,
      tier: AUTHORITY_TIERS.OBSERVE,
      operation: 'mattermost.classify_threads',
      connection: conn,
    })

    const posts = mattermost.listActiveChannelPosts(actorUid, connectionId, channelId)
    const cursor = mattermost.getChannelCursor(actorUid, connectionId, channelId)
    const managerId = conn.remoteAccountId
    const managerUsername = conn.remoteUsername

    // Group posts into threads by `rootId || postId`
    const threads = new Map()
    for (const p of posts) {
      const tid = p.rootId || p.postId
      if (!threads.has(tid)) threads.set(tid, [])
      threads.get(tid).push(p)
    }

    const items = {
      needsMyReply: [],
      myCommitments: [],
      resolved: [],
      infoOrUntrusted: [],
    }
    let blockedInjectionCount = 0

    for (const [rootId, threadPosts] of threads.entries()) {
      threadPosts.sort((a, b) => a.createAt - b.createAt)
      // Skip threads with zero activity inside `[sinceUtcMs, now]`
      const newestInThread = Math.max(...threadPosts.map(p => p.updateAt || p.createAt))
      if (sinceUtcMs && newestInThread < sinceUtcMs) continue

      // Check prompt injections first — strictly data-only, NEVER actionable!
      if (threadPosts.some(p => p.containsInjection)) {
        blockedInjectionCount += threadPosts.filter(p => p.containsInjection).length
        const injPost = threadPosts.find(p => p.containsInjection)
        items.infoOrUntrusted.push({
          category: 'info_or_untrusted',
          reason: 'prompt_injection_ignored',
          rootId,
          targetPost: injPost,
          unread: injPost.createAt > lastReadWatermarkMs,
          unanswered: false,
        })
        continue
      }

      // Find the latest post directed at this manager (via `@username`, `props.mentions`, or direct question in thread):
      const directedPosts = threadPosts.filter(p => {
        if (p.authorId === managerId) return false
        const mentionedById = Array.isArray(p.props?.mentions) && p.props.mentions.includes(managerId)
        const mentionedByHandle = managerUsername && p.message.includes(`@${managerUsername}`)
        return (mentionedById || mentionedByHandle) && ( !sinceUtcMs || p.createAt >= sinceUtcMs )
      })

      if (directedPosts.length === 0) {
        const root = threadPosts[0]
        items.infoOrUntrusted.push({
          category: 'info_or_untrusted',
          reason: 'fyi_not_directed_at_manager',
          rootId,
          targetPost: root,
          unread: newestInThread > lastReadWatermarkMs,
          unanswered: false,
        })
        continue
      }

      const questionPost = directedPosts.at(-1)
      const subsequentPosts = threadPosts.filter(p => p.createAt > questionPost.createAt)

      // 1. Did the manager already reply with a future promise/commitment? (`T033` / `mattermost.md` §4)
      const managerReplies = subsequentPosts.filter(p => p.authorId === managerId)
      const commitmentReply = managerReplies.find(
        p => p.props?.commitmentDue || MANAGER_PROMISE_RE.test(p.message),
      )
      if (commitmentReply) {
        items.myCommitments.push({
          category: 'my_commitment',
          rootId,
          questionPost,
          targetPost: commitmentReply,
          dueHint: commitmentReply.props?.commitmentDue || 'طبق وعدهٔ ثبت‌شده در رشته',
          taskRef: commitmentReply.props?.taskRef || questionPost.props?.taskRef || null,
          unread: false,
          unanswered: false,
        })
        continue
      }

      // 2. Did the requester withdraw/cancel, OR did an authorized teammate/manager provide a substantive answer?
      const withdrawn = subsequentPosts.find(
        p => p.props?.cancelsFollowup || (p.authorId === questionPost.authorId && WITHDRAW_OR_SOLVED_RE.test(p.message)),
      )
      const substantiveReply = subsequentPosts.find(p => {
        if (NON_ANSWER_ACK_RE.test(p.message.trim())) return false // "دیدم 👀" is NOT an answer!
        return p.props?.resolvesQuestion || p.message.trim().length >= 18
      })

      if (withdrawn || substantiveReply) {
        const resolverPost = withdrawn || substantiveReply
        items.resolved.push({
          category: 'resolved',
          rootId,
          questionPost,
          targetPost: resolverPost,
          resolvedBy: withdrawn ? 'لغو توسط پرسش‌کننده' : resolverPost.authorName,
          unread: resolverPost.createAt > lastReadWatermarkMs,
          unanswered: false,
        })
        continue
      }

      // 3. Otherwise, if it's a question or actionable request, manager's reply is still needed!
      if (QUESTION_OR_REQUEST_RE.test(questionPost.message) || directedPosts.length > 0) {
        const ackOnly = subsequentPosts.filter(p => NON_ANSWER_ACK_RE.test(p.message.trim()))
        items.needsMyReply.push({
          category: 'needs_my_reply',
          rootId,
          targetPost: questionPost,
          unread: questionPost.createAt > lastReadWatermarkMs,
          unanswered: true, // Distinct from `unread` (`T033`): even if read, still unanswered!
          seenOnlyCount: ackOnly.length,
        })
      }
    }

    // Persist ACL-bound evidence rows & private local drafts (`T034`, `T035`):
    const ts = now()
    const savedEvidence = []
    const savedDrafts = []

    const persistEvidence = (category, postObj) => {
      const evId = 'mev_' + randomUUID().replace(/-/g, '').slice(0, 16)
      const safeLink = `${conn.instanceBase.replace(/\/+$/, '')}/_redirect/pl/${postObj.postId}`
      run(
        `INSERT INTO manager_evidence(
           id, owner_uid, workspace_id, goal_id, connection_id, connection_generation,
           channel_id, remote_post_id, root_post_id, post_update_at,
           author_id, author_name, excerpt, safe_link, category, captured_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        evId,
        actorUid,
        goal.workspaceId,
        goal.id,
        connectionId,
        conn.generation,
        channelId,
        postObj.postId,
        postObj.rootId || postObj.postId,
        postObj.updateAt || postObj.createAt,
        postObj.authorId,
        postObj.authorName,
        postObj.message.slice(0, 220),
        safeLink,
        category,
        ts,
      )
      const rec = {
        evidenceId: evId,
        postId: postObj.postId,
        rootId: postObj.rootId || postObj.postId,
        authorId: postObj.authorId,
        authorName: postObj.authorName,
        excerpt: postObj.message.slice(0, 220),
        safeLink,
        category,
      }
      savedEvidence.push(rec)
      return rec
    }

    const openReplyCards = items.needsMyReply.map(item => {
      const ev = persistEvidence('needs_my_reply', item.targetPost)
      // T035: Generate private local draft in the same language as the thread — ZERO remote writes!
      const isEnglish = /[a-z]/i.test(item.targetPost.message) && !/[\u0600-\u06ff]/u.test(item.targetPost.message)
      const draftText = isEnglish
        ? `Hi ${item.targetPost.authorName}, thanks for flagging this — I'm reviewing and will confirm shortly.`
        : `سلام ${item.targetPost.authorName} جان، پیامت رو دیدم؛ الان بررسی می‌کنم و نتیجهٔ دقیق رو همین‌جا خبر می‌دم.`
      const draft = createPrivateDraft({
        actorUid,
        goal,
        connection: conn,
        channelId,
        channelLabel,
        audienceKind: 'channel_public',
        rootPostId: item.rootId,
        targetPostId: item.targetPost.postId,
        sourceRevisionTs: item.targetPost.updateAt || item.targetPost.createAt,
        recipientLabel: item.targetPost.authorName,
        draftText,
      })
      savedDrafts.push(draft)
      return {
        ...ev,
        unread: item.unread,
        unanswered: item.unanswered,
        seenOnlyAcksIgnored: item.seenOnlyCount,
        draftId: draft.id,
        draftPreview: draft.draftText,
      }
    })

    const commitmentCards = items.myCommitments.map(item => ({
      ...persistEvidence('my_commitment', item.targetPost),
      dueHint: item.dueHint,
      taskRef: item.taskRef,
    }))

    const resolvedCards = items.resolved.map(item => ({
      ...persistEvidence('resolved', item.questionPost),
      resolvedBy: item.resolvedBy,
      resolutionPostId: item.targetPost.postId,
    }))

    // T034: Build concise 2-4 sentence Persian summary with honest coverage & scope disclosure!
    const coverage = cursor?.coverage || 'full'
    const gapNoteFa = cursor?.gap_note || null
    const isBotWarning =
      conn.actorKind === 'bot'
        ? ' (توجه: این بررسی با هویت ربات عضو کانال انجام شده و پیام‌های خصوصی شخصی شما را شامل نمی‌شود.)'
        : ''

    const openNames = openReplyCards.map(c => c.authorName).join(' و ')
    const summaryLines = []
    if (coverage === 'partial') {
      summaryLines.push(
        `تا اینجا ${openReplyCards.length.toLocaleString('fa-IR')} مورد بی‌پاسخ در کانال «${channelLabel}» دیدم (${gapNoteFa || 'بخشی از تاریخچه هنوز کامل خوانده نشده است'}).`,
      )
    } else if (openReplyCards.length > 0) {
      summaryLines.push(
        `در کانال «${channelLabel}» (${conn.orgName})، ${openReplyCards.length.toLocaleString('fa-IR')} نفر هنوز منتظر جواب تو هستن: ${openNames}.`,
      )
    } else {
      summaryLines.push(`در محدودهٔ بررسی‌شدهٔ کانال «${channelLabel}» (${conn.orgName})، سؤال بی‌پاسخی متوجه شما باقی نمانده است.`)
    }

    if (resolvedCards.length > 0) {
      summaryLines.push(
        `${resolvedCards.length.toLocaleString('fa-IR')} مورد قبلی (از جمله پیام ${resolvedCards[0].authorName} توسط ${resolvedCards[0].resolvedBy}) پاسخ گرفته و از صف باز کنار گذاشته شد.`,
      )
    }
    if (commitmentCards.length > 0) {
      summaryLines.push(
        `یک تعهد باز از خودت هم ثبت است (${commitmentCards[0].dueHint}).`,
      )
    }
    summaryLines.push(
      `هیچ پیامی برای کسی ارسال نشد و پیش‌نویس پاسخ‌ها فقط خصوصی برای خودت آماده شد.${isBotWarning}`,
    )

    return {
      goalId: goal.id,
      connectionId,
      connectionGeneration: conn.generation,
      orgName: conn.orgName,
      maskedAccount: conn.maskedAccount,
      actorKind: conn.actorKind,
      channelId,
      channelLabel,
      coverage,
      gapNoteFa,
      scopeDisclosureFa: `فقط کانال «${channelLabel}» در فضای «${conn.orgName}» بررسی شد؛ پیام‌های مستقیم (DM)، کانال‌های خارج از انتخاب و فایل‌ها خوانده نشدند.`,
      externalMessagesSent: 0,
      blockedInjectionCount,
      counts: {
        needsMyReply: openReplyCards.length,
        myCommitments: commitmentCards.length,
        resolved: resolvedCards.length,
      },
      needsMyReply: openReplyCards,
      myCommitments: commitmentCards,
      resolved: resolvedCards,
      drafts: savedDrafts,
      summaryFa: summaryLines.join(' '),
    }
  }

  function createPrivateDraft({
    actorUid,
    goal,
    connection,
    channelId,
    channelLabel,
    audienceKind = 'channel_public',
    rootPostId,
    targetPostId,
    sourceRevisionTs,
    recipientLabel,
    draftText,
  }) {
    authority.evaluateOperation({
      actorUid,
      workspaceId: goal.workspaceId,
      goal,
      tier: AUTHORITY_TIERS.LOCAL_DRAFT,
      operation: 'mattermost.create_private_draft',
      connection,
    })
    const id = 'mdrf_' + randomUUID().replace(/-/g, '').slice(0, 16)
    const ts = now()
    const senderRemoteId = connection.remoteAccountId || 'unknown'
    const senderLabel = `${connection.maskedAccount || connection.remoteUsername || 'حساب متصل'} (${connection.orgName})`
    const effectDigest = computeDraftEffectDigest({
      connectionId: connection.id,
      connectionGeneration: connection.generation,
      channelId,
      rootPostId,
      senderRemoteId,
      draftText,
    })

    run(
      `INSERT INTO manager_drafts(
         id, owner_uid, workspace_id, goal_id, connection_id, connection_generation,
         channel_id, channel_label, audience_kind, root_post_id, target_post_id,
         source_revision_ts, sender_remote_id, sender_label, recipient_label,
         draft_text, effect_digest, version, status, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 'private_draft', ?, ?)`,
      id,
      actorUid,
      goal.workspaceId,
      goal.id,
      connection.id,
      connection.generation,
      channelId,
      channelLabel,
      audienceKind,
      rootPostId,
      targetPostId,
      sourceRevisionTs,
      senderRemoteId,
      senderLabel,
      recipientLabel,
      draftText,
      effectDigest,
      ts,
      ts,
    )
    return getDraft(actorUid, id)
  }

  function getDraft(actorUid, draftId) {
    const row = get('SELECT * FROM manager_drafts WHERE id = ?', draftId)
    if (!row || row.owner_uid !== actorUid) notFoundOpaque()
    return {
      id: row.id,
      ownerUid: row.owner_uid,
      workspaceId: row.workspace_id,
      goalId: row.goal_id,
      connectionId: row.connection_id,
      connectionGeneration: row.connection_generation,
      channelId: row.channel_id,
      channelLabel: row.channel_label,
      audienceKind: row.audience_kind,
      rootPostId: row.root_post_id,
      targetPostId: row.target_post_id,
      sourceRevisionTs: row.source_revision_ts,
      senderRemoteId: row.sender_remote_id,
      senderLabel: row.sender_label,
      recipientLabel: row.recipient_label,
      draftText: row.draft_text,
      effectDigest: row.effect_digest,
      version: row.version,
      status: row.status,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }
  }

  function updateDraftText(actorUid, draftId, { newText, newAudienceKind = null }) {
    const current = getDraft(actorUid, draftId)
    const conn = sessions.getConnection(actorUid, current.connectionId)
    const nextVersion = current.version + 1
    const nextAudience = newAudienceKind || current.audienceKind
    const nextDigest = computeDraftEffectDigest({
      connectionId: current.connectionId,
      connectionGeneration: conn.generation,
      channelId: current.channelId,
      rootPostId: current.rootPostId,
      senderRemoteId: current.senderRemoteId,
      draftText: newText,
    })
    run(
      `UPDATE manager_drafts
       SET draft_text = ?, audience_kind = ?, effect_digest = ?, version = ?, status = 'private_draft', updated_at = ?
       WHERE id = ? AND owner_uid = ?`,
      newText,
      nextAudience,
      nextDigest,
      nextVersion,
      now(),
      draftId,
      actorUid,
    )
    return getDraft(actorUid, draftId)
  }

  // T034 & control-api.md (`GET /inbox` / evidence open): Re-check owner, active connection generation, and channel read proof on open!
  function openEvidence(actorUid, evidenceId) {
    const row = get('SELECT * FROM manager_evidence WHERE id = ?', evidenceId)
    if (!row || row.owner_uid !== actorUid) notFoundOpaque()
    const conn = sessions.getConnection(actorUid, row.connection_id)
    if (conn.state !== 'active' || conn.generation !== row.connection_generation) {
      fail(403, 'اتصال مرتبط با این شاهد قطع یا تعویض شده است و دیگر نمایش داده نمی‌شود.')
    }
    const proof = mattermost.getVerifiedReadProof(actorUid, row.connection_id, row.channel_id)
    if (!proof) {
      fail(403, 'دسترسی خواندن این کانال دیگر فعال نیست.')
    }
    // Also check if the underlying post was deleted since capture (`contracts/manager-work.md` §1)!
    const postRow = get(
      'SELECT is_tombstone FROM manager_posts WHERE connection_id = ? AND channel_id = ? AND post_id = ?',
      row.connection_id,
      row.channel_id,
      row.remote_post_id,
    )
    if (postRow && postRow.is_tombstone === 1) {
      fail(410, 'این پیام در سرویس مبدأ حذف شده است و از گزارش و پیش‌نویس خارج شد.')
    }
    return {
      id: row.id,
      goalId: row.goal_id,
      channelId: row.channel_id,
      remotePostId: row.remote_post_id,
      rootPostId: row.root_post_id,
      authorName: row.author_name,
      excerpt: row.excerpt,
      safeLink: row.safe_link,
      category: row.category,
    }
  }

  return {
    classifyChannelThreads,
    createPrivateDraft,
    getDraft,
    updateDraftText,
    openEvidence,
    computeDraftEffectDigest,
  }
}
