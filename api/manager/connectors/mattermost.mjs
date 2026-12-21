// Mattermost Identity, Read-Capability Proof, Boundary Pagination, Thread Completion & Atomic Sync Engine
// (`T025`, `T026`, `T027`, `T028`, `T029`, `T030`, `T031`, `T032` · `FR07`, `FR08` · `A07`, `A08`).

import { randomUUID } from 'node:crypto'
import { fail } from '../../store.mjs'
import { classifyUpstreamHttpFailure } from '../auth/sessions.mjs'
import { inspectUntrustedContent, notFoundOpaque } from '../policy/authority.mjs'

const DAY_MS = 86_400_000

// Compute start-of-yesterday in manager's local IANA timezone (`Asia/Tehran` default) as UTC epoch ms (`T029` / `mattermost.md` §3.3):
export function computeLocalSinceYesterdayUtcMs(nowMs = Date.now(), timeZone = 'Asia/Tehran') {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone,
    calendar: 'gregory',
    hourCycle: 'h23',
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
    second: 'numeric',
  })
  const parts = Object.fromEntries(fmt.formatToParts(nowMs).map(({ type, value }) => [type, Number(value)]))
  const elapsedTodayMs = ((parts.hour * 60 + parts.minute) * 60 + parts.second) * 1000
  const startOfTodayUtcApprox = nowMs - elapsedTodayMs
  return startOfTodayUtcApprox - DAY_MS
}

export function createMattermostConnector(store, { authority, sessions, fetchFn = globalThis.fetch, now = Date.now } = {}) {
  const { db, get, all, run } = store

  db.exec(`
    CREATE TABLE IF NOT EXISTS manager_capability_proofs (
      id TEXT PRIMARY KEY,
      owner_uid TEXT NOT NULL,
      workspace_id TEXT NOT NULL,
      connection_id TEXT NOT NULL,
      connection_generation INTEGER NOT NULL,
      operation TEXT NOT NULL,
      resource_id TEXT NOT NULL,
      team_id TEXT NOT NULL DEFAULT '',
      channel_name TEXT NOT NULL DEFAULT '',
      actor_kind TEXT NOT NULL,
      outcome TEXT NOT NULL CHECK(outcome IN ('verified','forbidden','write_only_rejected','expired','unavailable')),
      coverage TEXT NOT NULL DEFAULT 'full',
      observed_at INTEGER NOT NULL,
      valid_until INTEGER NOT NULL,
      UNIQUE(connection_id, connection_generation, operation, resource_id)
    ) STRICT;

    CREATE TABLE IF NOT EXISTS manager_posts (
      connection_id TEXT NOT NULL,
      connection_generation INTEGER NOT NULL,
      owner_uid TEXT NOT NULL,
      workspace_id TEXT NOT NULL,
      channel_id TEXT NOT NULL,
      post_id TEXT NOT NULL,
      root_id TEXT NOT NULL DEFAULT '',
      author_id TEXT NOT NULL,
      author_name TEXT NOT NULL DEFAULT '',
      create_at INTEGER NOT NULL,
      update_at INTEGER NOT NULL,
      delete_at INTEGER NOT NULL DEFAULT 0,
      is_tombstone INTEGER NOT NULL DEFAULT 0,
      safe_message TEXT NOT NULL,
      contains_injection INTEGER NOT NULL DEFAULT 0,
      props_json TEXT NOT NULL DEFAULT '{}',
      observed_at INTEGER NOT NULL,
      PRIMARY KEY(connection_id, channel_id, post_id)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS mgr_posts_thread ON manager_posts(connection_id, channel_id, root_id, create_at);

    CREATE TABLE IF NOT EXISTS manager_source_cursors (
      connection_id TEXT NOT NULL,
      connection_generation INTEGER NOT NULL,
      owner_uid TEXT NOT NULL,
      channel_id TEXT NOT NULL,
      boundary_post_id TEXT NOT NULL DEFAULT '',
      oldest_create_at INTEGER NOT NULL DEFAULT 0,
      newest_update_at INTEGER NOT NULL DEFAULT 0,
      coverage TEXT NOT NULL DEFAULT 'none',
      gap_note TEXT NOT NULL DEFAULT '',
      pages_fetched INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY(connection_id, channel_id)
    ) STRICT;
  `)

  async function apiGetJson(instanceBase, accessToken, apiPath) {
    const url = `${instanceBase.replace(/\/+$/, '')}${apiPath}`
    let resp
    try {
      resp = await fetchFn(url, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          Accept: 'application/json',
        },
        redirect: 'error',
        signal: AbortSignal.timeout(10_000),
      })
    } catch (err) {
      return { ok: false, networkError: true, status: 503, data: null }
    }
    let data = null
    try {
      data = await resp.json()
    } catch {
      data = null
    }
    return { ok: resp.ok, status: resp.status, headers: resp.headers, data }
  }

  // T025 & T026: Negotiate auth mode and exchange OAuth code cleanly; never loop on disabled OAuth!
  async function exchangeOAuthOrSelectFallback({
    actorUid,
    attemptId,
    connectionId,
    oauthState,
    authCode,
    redirectUri,
    issuerOrigin,
    currentGoalVersion,
  }) {
    const conn = sessions.getConnection(actorUid, connectionId)
    const pkceVerifier = sessions.readPkceVerifier(actorUid, attemptId)
    const tokenUrl = `${conn.instanceBase.replace(/\/+$/, '')}/oauth/access_token`

    let resp
    try {
      resp = await fetchFn(tokenUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code: authCode,
          redirect_uri: redirectUri,
          code_verifier: pkceVerifier || '',
        }).toString(),
        redirect: 'error',
        signal: AbortSignal.timeout(10_000),
      })
    } catch {
      return { ok: false, fallbackMode: 'private_browser', reason: 'oauth_endpoint_unreachable' }
    }

    let body = {}
    try {
      body = await resp.json()
    } catch {}

    if (resp.status === 403 || body?.error === 'oauth_disabled_by_admin') {
      // T025: Never enter an infinite OAuth registration loop — switch cleanly to `private_browser` fallback!
      return {
        ok: false,
        oauthDisabled: true,
        fallbackMode: 'private_browser',
        messageFa: 'ثبت برنامهٔ OAuth در این سازمان غیرفعال است؛ مسیر «ورود خصوصی مرورگر» انتخاب شد.',
      }
    }
    if (!resp.ok || !body?.access_token) {
      fail(403, 'تبادل کد OAuth پذیرفته نشد؛ کد یا PKCE نامعتبر است.')
    }

    // Fetch immutable identity from `/api/v4/users/me` (`T027`)
    const me = await apiGetJson(conn.instanceBase, body.access_token, '/api/v4/users/me')
    if (!me.ok || !me.data?.id) {
      fail(403, 'احراز هویت حساب در Mattermost کامل نشد.')
    }

    return sessions.completeLoginAttempt({
      actorUid,
      attemptId,
      oauthState,
      issuerOrigin,
      currentGoalVersion,
      remoteIdentity: {
        remoteAccountId: me.data.id,
        username: me.data.username || '',
        maskedAccount: me.data.email || me.data.username || me.data.id,
        actorKind: me.data.is_bot ? 'bot' : 'user',
      },
      credentialMaterial: {
        accessToken: body.access_token,
        refreshToken: body.refresh_token || null,
      },
    })
  }

  // T027: Verify `/api/v4/users/me`, teams, and channels (distinguishing homonymous channels across teams/orgs by ID!)
  async function verifyIdentityAndListChannels(actorUid, connectionId) {
    const connMeta = sessions.getConnection(actorUid, connectionId)
    // T028: Incoming webhook is strictly write-only — NEVER receives read identity or channel list!
    if (connMeta.actorKind === 'incoming_webhook' || connMeta.authMode === 'incoming_webhook') {
      return {
        ok: false,
        category: 'write_only_webhook',
        messageFa: 'وب‌هوک ورودی (Incoming Webhook) فقط یک‌طرفه برای ارسال است و امکان خواندن پیام‌ها یا تأیید هویت شما را ندارد.',
        channels: [],
      }
    }

    const { accessToken, generation, connection } = sessions.resolveActiveAccessToken(actorUid, connectionId)
    const meRes = await apiGetJson(connection.instanceBase, accessToken, '/api/v4/users/me')
    if (!meRes.ok || !meRes.data?.id) {
      const effectiveStatus = meRes.ok ? 401 : meRes.status
      const diag = classifyUpstreamHttpFailure(effectiveStatus, meRes.data?.id)
      if (diag.category === 'reauth_required') {
        run("UPDATE manager_connections SET state = 'reauth_required', updated_at = ? WHERE id = ?", now(), connectionId)
      }
      return { ok: false, ...diag, channels: [] }
    }

    // Detect account switch inside browser window (`mattermost.md` §3.1: با تغییر کاربر در پنجره، عملیات قبلی را از اعتبار بینداز!)
    if (connection.remoteAccountId && meRes.data.id !== connection.remoteAccountId) {
      sessions.disconnectAndWipeSlot(actorUid, connectionId)
      fail(409, 'حساب فعال داخل پنجره تغییر کرده است؛ برای جلوگیری از اختلاط حساب، اتصال قبلی متوقف شد.')
    }

    const teamsRes = await apiGetJson(connection.instanceBase, accessToken, '/api/v4/users/me/teams')
    const teams = Array.isArray(teamsRes.data) ? teamsRes.data : []
    const discoveredChannels = []

    for (const tm of teams) {
      const chRes = await apiGetJson(connection.instanceBase, accessToken, `/api/v4/users/me/teams/${tm.id}/channels`)
      if (Array.isArray(chRes.data)) {
        for (const ch of chRes.data) {
          discoveredChannels.push({
            channelId: ch.id,
            teamId: tm.id,
            teamDisplayName: tm.display_name || tm.name,
            name: ch.name,
            displayName: ch.display_name || ch.name,
            type: ch.type,
            qualifiedLabelFa: `${ch.display_name || ch.name} (${tm.display_name || connection.orgName})`,
          })
        }
      }
    }

    return {
      ok: true,
      remoteUserId: meRes.data.id,
      username: meRes.data.username,
      actorKind: meRes.data.is_bot ? 'bot' : connection.actorKind,
      generation,
      teams,
      channels: discoveredChannels,
    }
  }

  // T028: Zero-side-effect channel read probe (`GET /channels/:id/members/me` + `GET /channels/:id/posts?per_page=1`).
  // NEVER posts a test message, NEVER creates a DM, NEVER marks posts read, and rejects webhooks & forbidden channels!
  async function probeChannelReadCapability(actorUid, connectionId, channelId) {
    const connMeta = sessions.getConnection(actorUid, connectionId)
    const ts = now()

    if (connMeta.actorKind === 'incoming_webhook' || connMeta.authMode === 'incoming_webhook') {
      const proofId = 'prf_' + randomUUID().replace(/-/g, '').slice(0, 14)
      run(
        `INSERT OR REPLACE INTO manager_capability_proofs(
           id, owner_uid, workspace_id, connection_id, connection_generation, operation, resource_id,
           actor_kind, outcome, coverage, observed_at, valid_until
         ) VALUES (?, ?, ?, ?, ?, 'read_channel', ?, 'incoming_webhook', 'write_only_rejected', 'none', ?, ?)`,
        proofId,
        actorUid,
        connMeta.workspaceId,
        connectionId,
        connMeta.generation,
        channelId,
        ts,
        ts + 300_000,
      )
      return {
        ok: false,
        outcome: 'write_only_rejected',
        canRead: false,
        messageFa: 'وب‌هوک فقط‌ارسال اجازهٔ خواندن کانال را ندارد.',
      }
    }

    const { accessToken, generation, connection } = sessions.resolveActiveAccessToken(actorUid, connectionId)
    const memberRes = await apiGetJson(connection.instanceBase, accessToken, `/api/v4/channels/${channelId}/members/me`)
    if (!memberRes.ok) {
      const diag = classifyUpstreamHttpFailure(memberRes.status, memberRes.data?.id)
      const outcome = memberRes.status === 403 ? 'forbidden' : memberRes.status === 401 ? 'expired' : 'unavailable'
      const proofId = 'prf_' + randomUUID().replace(/-/g, '').slice(0, 14)
      run(
        `INSERT OR REPLACE INTO manager_capability_proofs(
           id, owner_uid, workspace_id, connection_id, connection_generation, operation, resource_id,
           actor_kind, outcome, coverage, observed_at, valid_until
         ) VALUES (?, ?, ?, ?, ?, 'read_channel', ?, ?, ?, 'none', ?, ?)`,
        proofId,
        actorUid,
        connection.workspaceId,
        connectionId,
        generation,
        channelId,
        connection.actorKind,
        outcome,
        ts,
        ts + 300_000,
      )
      return {
        ok: false,
        outcome,
        canRead: false,
        category: diag.category,
        messageFa: diag.messageFa,
      }
    }

    const chInfo = await apiGetJson(connection.instanceBase, accessToken, `/api/v4/channels/${channelId}`)
    const samplePosts = await apiGetJson(
      connection.instanceBase,
      accessToken,
      `/api/v4/channels/${channelId}/posts?per_page=1`,
    )
    if (!samplePosts.ok) {
      return {
        ok: false,
        outcome: samplePosts.status === 403 ? 'forbidden' : 'unavailable',
        canRead: false,
        messageFa: 'دسترسی خواندن پیام‌های این کانال تأیید نشد.',
      }
    }

    const proofId = 'prf_' + randomUUID().replace(/-/g, '').slice(0, 14)
    run(
      `INSERT OR REPLACE INTO manager_capability_proofs(
         id, owner_uid, workspace_id, connection_id, connection_generation, operation, resource_id,
         team_id, channel_name, actor_kind, outcome, coverage, observed_at, valid_until
       ) VALUES (?, ?, ?, ?, ?, 'read_channel', ?, ?, ?, ?, 'verified', 'proved', ?, ?)`,
      proofId,
      actorUid,
      connection.workspaceId,
      connectionId,
      generation,
      channelId,
      chInfo.data?.team_id || '',
      chInfo.data?.display_name || chInfo.data?.name || channelId,
      connection.actorKind,
      ts,
      ts + 3_600_000,
    )

    return {
      ok: true,
      proofId,
      outcome: 'verified',
      canRead: true,
      actorKind: connection.actorKind,
      isBotIdentity: connection.actorKind === 'bot',
      channelId,
      channelDisplayName: chInfo.data?.display_name || chInfo.data?.name || channelId,
      teamId: chInfo.data?.team_id || '',
      connectionGeneration: generation,
    }
  }

  function getVerifiedReadProof(actorUid, connectionId, channelId) {
    const conn = sessions.getConnection(actorUid, connectionId)
    const row = get(
      `SELECT * FROM manager_capability_proofs
       WHERE owner_uid = ? AND connection_id = ? AND connection_generation = ?
         AND operation = 'read_channel' AND resource_id = ? AND outcome = 'verified'`,
      actorUid,
      connectionId,
      conn.generation,
      channelId,
    )
    return row || null
  }

  // Internal helper: Upsert a post respecting tombstones & monotonic `update_at` (`T030`, `T031`)!
  function upsertPostRow({ connection, generation, channelId, post, userMap = {} }) {
    const existing = get(
      'SELECT update_at, delete_at, is_tombstone FROM manager_posts WHERE connection_id = ? AND channel_id = ? AND post_id = ?',
      connection.id,
      channelId,
      post.id,
    )
    const deleteAt = Number(post.delete_at || 0)
    const isTombstone = deleteAt > 0 ? 1 : 0
    const updateAt = Number(post.update_at || post.create_at || now())

    // T031: Known deletion tombstone ALWAYS wins over an out-of-order older version!
    if (existing) {
      if (existing.is_tombstone === 1) return false
      if (!isTombstone && updateAt < existing.update_at) return false
    }

    const inspected = isTombstone
      ? { safeText: '', containsInjectionAttempt: false }
      : inspectUntrustedContent(post.message || '')
    const authorName = userMap[post.user_id]?.fullName || userMap[post.user_id]?.username || post.user_id

    run(
      `INSERT INTO manager_posts(
         connection_id, connection_generation, owner_uid, workspace_id, channel_id, post_id, root_id,
         author_id, author_name, create_at, update_at, delete_at, is_tombstone,
         safe_message, contains_injection, props_json, observed_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(connection_id, channel_id, post_id) DO UPDATE SET
         connection_generation = excluded.connection_generation,
         root_id = excluded.root_id,
         update_at = excluded.update_at,
         delete_at = excluded.delete_at,
         is_tombstone = excluded.is_tombstone,
         safe_message = excluded.safe_message,
         contains_injection = excluded.contains_injection,
         props_json = excluded.props_json,
         observed_at = excluded.observed_at`,
      connection.id,
      generation,
      connection.ownerUid,
      connection.workspaceId,
      channelId,
      post.id,
      post.root_id || '',
      post.user_id || 'unknown',
      authorName,
      Number(post.create_at || tsNow()),
      updateAt,
      deleteAt,
      isTombstone,
      isTombstone ? '' : inspected.safeText,
      inspected.containsInjectionAttempt ? 1 : 0,
      isTombstone ? '{}' : JSON.stringify(post.props || {}),
      now(),
    )
    return true
  }

  function tsNow() {
    return now()
  }

  // T029, T030, T031, T032: Paginate backward to `sinceUtcMs` using boundary post IDs (`before=`),
  // expand full threads (`GET /posts/:id/thread`) to catch today's replies on old roots,
  // commit each page + cursor atomically, and report partial coverage honestly on rate-limits/outages!
  async function syncChannelWindow({
    actorUid,
    connectionId,
    channelId,
    sinceUtcMs,
    perPage = 25,
    maxPages = 20,
    userDirectory = {},
    simulateCrashBeforeCommitOnPage = null,
  }) {
    const proof = getVerifiedReadProof(actorUid, connectionId, channelId)
    if (!proof) {
      fail(403, 'پیش از خواندن پیام‌ها، دسترسی خواندن این کانال باید تأیید شده باشد.')
    }

    const { accessToken, generation, connection } = sessions.resolveActiveAccessToken(actorUid, connectionId)
    let beforePostId = ''
    let pagesFetched = 0
    let reachedWindowStart = false
    let partialReason = ''
    let oldestSeenMs = Number.MAX_SAFE_INTEGER
    let newestUpdateMs = 0
    const touchedRootIds = new Set()

    for (let pageIdx = 1; pageIdx <= maxPages; pageIdx++) {
      // Check mid-sync revocation (`mattermost.md` §4 Test 3: وسط بازخوانی نقش را لغو کن!)
      const liveConn = sessions.getConnection(actorUid, connectionId)
      if (liveConn.state !== 'active' || liveConn.generation !== generation) {
        fail(409, 'اتصال در میانهٔ همگام‌سازی قطع یا تعویض شد.')
      }

      // Mattermost v4 rule (`T032`): use ONLY `per_page` & `before`, NEVER combine with `since`!
      const qs = new URLSearchParams({ per_page: String(perPage) })
      if (beforePostId) qs.set('before', beforePostId)

      const pageRes = await apiGetJson(connection.instanceBase, accessToken, `/api/v4/channels/${channelId}/posts?${qs}`)
      if (!pageRes.ok) {
        if (pageRes.status === 403) {
          // Role revoked mid-sync! Purge inaccessible channel posts & fail honestly (`mattermost.md` §4 Test 3)
          run('DELETE FROM manager_posts WHERE connection_id = ? AND channel_id = ?', connectionId, channelId)
          fail(403, 'دسترسی حساب به این کانال در حین بازخوانی لغو شد.')
        }
        partialReason =
          pageRes.status === 429
            ? 'محدودیت نرخ درخواست (429)؛ بخشی از پیام‌های قدیمی‌تر هنوز بررسی نشده است.'
            : 'وقفهٔ شبکه در میانهٔ دریافت صفحات.'
        break
      }

      const order = Array.isArray(pageRes.data?.order) ? pageRes.data.order : []
      const postsObj = pageRes.data?.posts || {}
      if (order.length === 0) {
        reachedWindowStart = true
        break
      }

      if (simulateCrashBeforeCommitOnPage === pageIdx) {
        throw Object.assign(new Error('Simulated process crash before atomic page+cursor commit'), {
          code: 'simulated_pre_commit_crash',
        })
      }

      // T031: Commit page records + cursor movement in ONE atomic SQLite transaction!
      const pagePosts = order.map(id => postsObj[id]).filter(Boolean)
      const lastPostInPage = pagePosts.at(-1)
      const nextBoundaryId = lastPostInPage?.id || ''

      db.exec('BEGIN IMMEDIATE')
      try {
        for (const p of pagePosts) {
          upsertPostRow({ connection, generation, channelId, post: p, userMap: userDirectory })
          if (p.create_at < oldestSeenMs) oldestSeenMs = p.create_at
          if ((p.update_at || p.create_at) > newestUpdateMs) newestUpdateMs = p.update_at || p.create_at
          touchedRootIds.add(p.root_id || p.id)
        }
        pagesFetched++
        const pageReachedStart =
          !pageRes.data?.prev_post_id || (lastPostInPage && lastPostInPage.create_at < sinceUtcMs)
        const coverageNow = pageReachedStart ? 'full' : 'partial'

        run(
          `INSERT INTO manager_source_cursors(
             connection_id, connection_generation, owner_uid, channel_id,
             boundary_post_id, oldest_create_at, newest_update_at, coverage, gap_note, pages_fetched, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, '', ?, ?)
           ON CONFLICT(connection_id, channel_id) DO UPDATE SET
             connection_generation = excluded.connection_generation,
             boundary_post_id = excluded.boundary_post_id,
             oldest_create_at = MIN(manager_source_cursors.oldest_create_at, excluded.oldest_create_at),
             newest_update_at = MAX(manager_source_cursors.newest_update_at, excluded.newest_update_at),
             coverage = excluded.coverage,
             pages_fetched = excluded.pages_fetched,
             updated_at = excluded.updated_at`,
          connectionId,
          generation,
          actorUid,
          channelId,
          nextBoundaryId,
          oldestSeenMs === Number.MAX_SAFE_INTEGER ? 0 : oldestSeenMs,
          newestUpdateMs,
          coverageNow,
          pagesFetched,
          now(),
        )
        db.exec('COMMIT')

        if (pageReachedStart) {
          reachedWindowStart = true
          break
        }
        beforePostId = nextBoundaryId
      } catch (err) {
        db.exec('ROLLBACK')
        throw err
      }
    }

    if (!reachedWindowStart && !partialReason) {
      partialReason = `سقف صفحات مجاز (${maxPages}) خوانده شد؛ پیام‌های قبل از ${new Date(oldestSeenMs).toISOString().slice(11, 16)} هنوز بررسی نشده‌اند.`
    }

    // T030: Complete root & reply chains via `GET /api/v4/posts/:id/thread` for every touched thread!
    for (const rootId of touchedRootIds) {
      if (!rootId) continue
      const thRes = await apiGetJson(connection.instanceBase, accessToken, `/api/v4/posts/${rootId}/thread`)
      if (thRes.ok && thRes.data?.posts) {
        db.exec('BEGIN IMMEDIATE')
        try {
          for (const p of Object.values(thRes.data.posts)) {
            upsertPostRow({ connection, generation, channelId, post: p, userMap: userDirectory })
          }
          db.exec('COMMIT')
        } catch (err) {
          db.exec('ROLLBACK')
          throw err
        }
      }
    }

    const finalCoverage = reachedWindowStart && !partialReason ? 'full' : 'partial'
    if (partialReason) {
      run(
        'UPDATE manager_source_cursors SET coverage = ?, gap_note = ?, updated_at = ? WHERE connection_id = ? AND channel_id = ?',
        finalCoverage,
        partialReason,
        now(),
        connectionId,
        channelId,
      )
    }

    return {
      ok: true,
      connectionId,
      channelId,
      coverage: finalCoverage,
      gapNoteFa: partialReason || null,
      pagesFetched,
      oldestCreateAt: oldestSeenMs === Number.MAX_SAFE_INTEGER ? null : oldestSeenMs,
      activePostCount: Number(
        get(
          'SELECT COUNT(*) AS n FROM manager_posts WHERE connection_id = ? AND channel_id = ? AND is_tombstone = 0',
          connectionId,
          channelId,
        ).n,
      ),
    }
  }

  // T031 & T032: Out-of-order / duplicate event ingestion & reconnect overlap reconciliation (`?since=<overlapMs>`)
  function ingestEventsBatch(actorUid, connectionId, channelId, rawEvents = [], userDirectory = {}) {
    const { generation, connection } = sessions.resolveActiveAccessToken(actorUid, connectionId)
    let applied = 0
    db.exec('BEGIN IMMEDIATE')
    try {
      for (const ev of rawEvents) {
        const post = ev.post || ev
        if (!post?.id) continue
        if (upsertPostRow({ connection, generation, channelId, post, userMap: userDirectory })) {
          applied++
        }
      }
      db.exec('COMMIT')
    } catch (err) {
      db.exec('ROLLBACK')
      throw err
    }
    return { received: rawEvents.length, applied }
  }

  async function reconcileAfterReconnect(actorUid, connectionId, channelId, { overlapMs = 60_000, userDirectory = {} } = {}) {
    const { accessToken, generation, connection } = sessions.resolveActiveAccessToken(actorUid, connectionId)
    const cursor = get(
      'SELECT * FROM manager_source_cursors WHERE connection_id = ? AND channel_id = ?',
      connectionId,
      channelId,
    )
    const sinceParam = Math.max(0, (cursor?.newest_update_at || now() - DAY_MS) - overlapMs)
    // Mattermost v4 rule (`T032`): `since` used ALONE without `page`, `per_page`, `before`, or `after`!
    const res = await apiGetJson(
      connection.instanceBase,
      accessToken,
      `/api/v4/channels/${channelId}/posts?since=${sinceParam}`,
    )
    if (!res.ok) {
      return { ok: false, status: res.status, coverage: 'partial' }
    }
    const posts = Object.values(res.data?.posts || {})
    db.exec('BEGIN IMMEDIATE')
    try {
      let maxUpd = cursor?.newest_update_at || 0
      for (const p of posts) {
        upsertPostRow({ connection, generation, channelId, post: p, userMap: userDirectory })
        const u = Math.max(p.update_at || 0, p.delete_at || 0, p.create_at || 0)
        if (u > maxUpd) maxUpd = u
      }
      if (cursor) {
        run(
          'UPDATE manager_source_cursors SET newest_update_at = ?, updated_at = ? WHERE connection_id = ? AND channel_id = ?',
          maxUpd,
          now(),
          connectionId,
          channelId,
        )
      }
      db.exec('COMMIT')
    } catch (err) {
      db.exec('ROLLBACK')
      throw err
    }
    return { ok: true, reconciledCount: posts.length }
  }

  function listActiveChannelPosts(actorUid, connectionId, channelId) {
    const conn = sessions.getConnection(actorUid, connectionId)
    if (conn.state !== 'active') fail(409, 'اتصال فعال نیست.')
    if (!getVerifiedReadProof(actorUid, connectionId, channelId)) {
      fail(403, 'دسترسی خواندن این کانال تأیید نشده است.')
    }
    return all(
      `SELECT * FROM manager_posts
       WHERE connection_id = ? AND connection_generation = ? AND channel_id = ? AND is_tombstone = 0
       ORDER BY create_at ASC, post_id ASC`,
      connectionId,
      conn.generation,
      channelId,
    ).map(r => ({
      postId: r.post_id,
      rootId: r.root_id,
      channelId: r.channel_id,
      authorId: r.author_id,
      authorName: r.author_name,
      createAt: r.create_at,
      updateAt: r.update_at,
      message: r.safe_message,
      containsInjection: r.contains_injection === 1,
      props: JSON.parse(r.props_json || '{}'),
    }))
  }

  function getChannelCursor(actorUid, connectionId, channelId) {
    sessions.getConnection(actorUid, connectionId)
    return get(
      'SELECT * FROM manager_source_cursors WHERE connection_id = ? AND channel_id = ?',
      connectionId,
      channelId,
    )
  }

  function purgeConnectionData(connectionId) {
    run('DELETE FROM manager_posts WHERE connection_id = ?', connectionId)
    run('DELETE FROM manager_source_cursors WHERE connection_id = ?', connectionId)
    run('DELETE FROM manager_capability_proofs WHERE connection_id = ?', connectionId)
  }

  return {
    exchangeOAuthOrSelectFallback,
    verifyIdentityAndListChannels,
    probeChannelReadCapability,
    getVerifiedReadProof,
    syncChannelWindow,
    ingestEventsBatch,
    reconcileAfterReconnect,
    listActiveChannelPosts,
    getChannelCursor,
    purgeConnectionData,
  }
}
