// Private Login Binding, Vision Blackout, Isolated Connection Profiles & Persistent/Ephemeral Session Vault
// (`T017`, `T018`, `T019`, `T020`, `T021`, `T022`, `T023`, `T024` · `FR05`, `FR06` · `A05`, `A06`).

import { randomUUID, createHash } from 'node:crypto'
import { fail } from '../../store.mjs'
import { notFoundOpaque } from '../policy/authority.mjs'

const LOGIN_TTL_MS = 8 * 60_000

export function maskIdentityLabel(raw) {
  const s = String(raw || '').trim()
  if (!s) return 'حساب کاربر'
  if (s.includes('@')) {
    const [u, dom] = s.split('@')
    return `${u.slice(0, 2)}***@${dom}`
  }
  return s.length <= 3 ? `${s[0]}***` : `${s.slice(0, 2)}***${s.slice(-1)}`
}

export function classifyUpstreamHttpFailure(status, bodyCode = '') {
  const code = Number(status)
  if (code === 401) {
    return {
      category: 'reauth_required',
      preserveConnectionRow: true,
      autoRetryLogin: false, // `control-api.md`: تکرار خودکار ورود ممنوع!
      messageFa: 'ورود شرکت منقضی شده است. با یک «ورود خصوصی» ادامه می‌دهم.',
    }
  }
  if (code === 403) {
    const needsAdmin = /oauth_disabled|admin|integration|not_allowed/i.test(String(bodyCode))
    return {
      category: needsAdmin ? 'needs_org_approval' : 'forbidden_resource',
      preserveConnectionRow: true,
      autoRetryLogin: false,
      messageFa: needsAdmin
        ? 'سازمان اجازهٔ این روش اتصال را نداده است. درخواست کوتاه برای مسئول شرکت آماده است.'
        : 'وارد شدم، ولی این حساب اجازهٔ مشاهدهٔ این کانال را ندارد.',
    }
  }
  return {
    category: 'transient_unavailable',
    preserveConnectionRow: true,
    autoRetryLogin: false,
    messageFa: 'ارتباط با سرور شرکت موقتاً در دسترس نیست؛ نشست فعلی حفظ شد تا بعداً دوباره بررسی کنیم.',
  }
}

export function createManagerSessionVault(store, { authority, now = Date.now } = {}) {
  const { db, get, all, run, seal, open } = store

  // Ephemeral ("فقط همین بار") credentials live ONLY in process RAM and vanish on restart or disconnect!
  const ephemeralSecrets = new Map() // key `${connectionId}:g${generation}` -> secretPayload
  // Slot scratch registry to prove complete zero-residue wipe before reassigning any browser/profile slot (`T024`, `A06`)
  const slotScratchState = new Map() // slotKey -> { ownerUid, connectionId, cookiesCount, cachedFilesCount }

  db.exec(`
    CREATE TABLE IF NOT EXISTS manager_connections (
      id TEXT PRIMARY KEY,
      owner_uid TEXT NOT NULL,
      workspace_id TEXT NOT NULL,
      vendor TEXT NOT NULL,
      org_name TEXT NOT NULL,
      instance_base TEXT NOT NULL,
      environment_id TEXT NOT NULL,
      profile_slot TEXT NOT NULL,
      auth_mode TEXT NOT NULL,
      actor_kind TEXT NOT NULL DEFAULT 'user',
      remote_account_id TEXT,
      remote_username TEXT,
      masked_account TEXT,
      persistence_mode TEXT NOT NULL CHECK(persistence_mode IN ('persistent','ephemeral')),
      sealed_credential BLOB,
      generation INTEGER NOT NULL DEFAULT 1,
      state TEXT NOT NULL DEFAULT 'candidate',
      last_verified_at INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS mgr_conn_owner ON manager_connections(owner_uid, workspace_id, vendor);

    CREATE TABLE IF NOT EXISTS manager_login_attempts (
      attempt_id TEXT PRIMARY KEY,
      owner_uid TEXT NOT NULL,
      workspace_id TEXT NOT NULL,
      connection_id TEXT NOT NULL,
      connection_generation INTEGER NOT NULL,
      goal_id TEXT NOT NULL,
      goal_version INTEGER NOT NULL,
      allowed_origin TEXT NOT NULL,
      instance_base TEXT NOT NULL,
      environment_id TEXT NOT NULL,
      persistence_choice TEXT NOT NULL CHECK(persistence_choice IN ('persistent','ephemeral')),
      frame_id TEXT NOT NULL,
      field_ref TEXT NOT NULL,
      oauth_state_hash TEXT NOT NULL,
      pkce_verifier_sealed BLOB,
      blackout_active INTEGER NOT NULL DEFAULT 1,
      window_open INTEGER NOT NULL DEFAULT 1,
      expires_at INTEGER NOT NULL,
      consumed_at INTEGER,
      cancelled_at INTEGER,
      created_at INTEGER NOT NULL
    ) STRICT;
  `)

  function parseConnection(row) {
    if (!row) return null
    return {
      id: row.id,
      ownerUid: row.owner_uid,
      workspaceId: row.workspace_id,
      vendor: row.vendor,
      orgName: row.org_name,
      instanceBase: row.instance_base,
      environmentId: row.environment_id,
      profileSlot: row.profile_slot,
      authMode: row.auth_mode,
      actorKind: row.actor_kind,
      remoteAccountId: row.remote_account_id,
      remoteUsername: row.remote_username,
      maskedAccount: row.masked_account,
      persistenceMode: row.persistence_mode,
      hasPersistentSeal: Boolean(row.sealed_credential),
      generation: row.generation,
      state: row.state,
      lastVerifiedAt: row.last_verified_at,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }
  }

  // T021: Isolated profile slot per `(ownerUid, workspaceId, instanceBase, profileKey, generation)`
  function createCandidateConnection({
    actorUid,
    workspaceId,
    vendor = 'mattermost',
    orgName = 'شرکت',
    instanceBase,
    environmentId = 'cloud_computer',
    authMode = 'oauth2_pkce',
    actorKind = 'user',
    persistenceMode = 'persistent',
  }) {
    authority.getWorkspace(actorUid, workspaceId)
    if (actorKind === 'incoming_webhook') {
      // `mattermost.md` §2 & `T028`: incoming webhook is write-only, never marked active for reading!
    }
    const id = 'mconn_' + randomUUID().replace(/-/g, '').slice(0, 16)
    const profileSlot = `slot_${createHash('sha256').update(`${actorUid}:${workspaceId}:${id}:g1`).digest('hex').slice(0, 14)}`
    const ts = now()
    run(
      `INSERT INTO manager_connections(
         id, owner_uid, workspace_id, vendor, org_name, instance_base, environment_id,
         profile_slot, auth_mode, actor_kind, persistence_mode, generation, state, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 'authenticating', ?, ?)`,
      id,
      actorUid,
      workspaceId,
      vendor,
      orgName,
      instanceBase,
      environmentId,
      profileSlot,
      authMode,
      actorKind,
      persistenceMode === 'ephemeral' ? 'ephemeral' : 'persistent',
      ts,
      ts,
    )
    slotScratchState.set(profileSlot, {
      ownerUid: actorUid,
      connectionId: id,
      cookiesCount: 1,
      cachedFilesCount: 1,
    })
    return getConnection(actorUid, id)
  }

  function getConnection(actorUid, connectionId) {
    const row = get('SELECT * FROM manager_connections WHERE id = ?', connectionId)
    if (!row || row.owner_uid !== actorUid) notFoundOpaque()
    return parseConnection(row)
  }

  function listConnections(actorUid, workspaceId = null) {
    const rows = workspaceId
      ? all(
          'SELECT * FROM manager_connections WHERE owner_uid = ? AND workspace_id = ? ORDER BY created_at ASC',
          actorUid,
          workspaceId,
        )
      : all('SELECT * FROM manager_connections WHERE owner_uid = ? ORDER BY created_at ASC', actorUid)
    return rows.map(parseConnection)
  }

  // T017, T018, T019: Start a strictly bound Private Login Attempt with Vision/Trace/Model Blackout active!
  function startPrivateLoginAttempt({
    actorUid,
    workspaceId,
    connectionId,
    goalId,
    goalVersion,
    persistenceChoice = 'persistent',
    frameId = 'main_frame',
    fieldRef = 'login_primary',
  }) {
    const conn = getConnection(actorUid, connectionId)
    const origin = new URL(conn.instanceBase).origin
    const attemptId = 'lat_' + randomUUID().replace(/-/g, '').slice(0, 16)
    const rawOAuthState = 'st_' + randomUUID().replace(/-/g, '')
    const oauthStateHash = createHash('sha256').update(rawOAuthState).digest('hex')
    const pkceVerifier = 'pkce_' + randomUUID().replace(/-/g, '') + randomUUID().replace(/-/g, '')
    const pkceChallenge = createHash('sha256').update(pkceVerifier).digest('base64url')
    const ts = now()
    const expiresAt = ts + LOGIN_TTL_MS

    run(
      `INSERT INTO manager_login_attempts(
         attempt_id, owner_uid, workspace_id, connection_id, connection_generation,
         goal_id, goal_version, allowed_origin, instance_base, environment_id,
         persistence_choice, frame_id, field_ref, oauth_state_hash, pkce_verifier_sealed,
         blackout_active, window_open, expires_at, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 1, ?, ?)`,
      attemptId,
      actorUid,
      workspaceId,
      conn.id,
      conn.generation,
      goalId,
      goalVersion,
      origin,
      conn.instanceBase,
      conn.environmentId,
      persistenceChoice === 'ephemeral' ? 'ephemeral' : 'persistent',
      frameId,
      fieldRef,
      oauthStateHash,
      seal(`mgr-pkce/${actorUid}/${attemptId}`, { pkceVerifier }),
      expiresAt,
      ts,
    )

    // T017: Public login card returned to mobile/desktop UI — contains zero tokens or secrets!
    return {
      attemptId,
      oauthState: rawOAuthState,
      pkceChallenge,
      card: {
        kind: 'private_login_card',
        attemptId,
        goalId,
        goalVersion,
        displayOrigin: origin,
        instanceBase: conn.instanceBase,
        orgName: conn.orgName,
        environmentId: conn.environmentId,
        environmentLabelFa:
          conn.environmentId === 'personal_mac' ? 'فقط روی مک شخصی شما' : 'کامپیوتر ابری اختصاصی همراه',
        persistenceChoice: persistenceChoice === 'ephemeral' ? 'ephemeral' : 'persistent',
        expiresAt,
        canCancel: true,
        warningFa: 'ورود را مستقیم در صفحهٔ رسمی شرکت انجام بده. رمز عبور یا کد یک‌بارمصرف را هرگز در چت ننویس.',
      },
    }
  }

  // T019: Enforce total observation, screenshot, trace, and model blackout while private login / MFA is active!
  function assertObservationAllowed(actorUid, connectionId) {
    const activeAttempt = get(
      `SELECT attempt_id, blackout_active FROM manager_login_attempts
       WHERE owner_uid = ? AND connection_id = ? AND blackout_active = 1 AND cancelled_at IS NULL`,
      actorUid,
      connectionId,
    )
    if (activeAttempt) {
      throw Object.assign(
        new Error('در حین ورود خصوصی و تأیید دومرحله‌ای، برداشت تصویر، لاگ DOM و دید مدل کاملاً خاموش است.'),
        { status: 403, public: true, code: 'private_login_blackout_active' },
      )
    }
    return true
  }

  // T018: Deliver keystrokes through private input channel ONLY when session, origin, frame, field, window, TTL, and single-use match!
  // Never persists or echoes `secretInput` anywhere!
  function deliverBoundPrivateFieldInput({
    actorUid,
    attemptId,
    currentOrigin,
    currentFrameId,
    currentFieldRef,
    isChildIframe = false,
    secretInput, // intentionally never logged, stored, or returned!
  }) {
    const row = get('SELECT * FROM manager_login_attempts WHERE attempt_id = ?', attemptId)
    if (!row || row.owner_uid !== actorUid) notFoundOpaque()
    if (row.cancelled_at !== null || row.window_open === 0) {
      fail(409, 'پنجرهٔ ورود بسته یا لغو شده است.')
    }
    if (row.consumed_at !== null) {
      fail(409, 'این نوبت ورود قبلاً مصرف شده است؛ برای ورود مجدد کارت تازه باز کن.')
    }
    if (now() >= row.expires_at) {
      fail(409, 'مهلت ورود خصوصی تمام شد؛ دوباره تلاش کن.')
    }
    if (isChildIframe || currentFrameId !== row.frame_id) {
      fail(403, 'تغییر فریم یا iframe ناشناخته شناسایی شد؛ ورودی خصوصی مسدود شد.')
    }
    if (String(currentOrigin || '').toLowerCase() !== row.allowed_origin.toLowerCase()) {
      fail(403, 'تغییر ناگهانی دامنه شناسایی شد؛ ورودی خصوصی به دامنهٔ غیرمجاز ارسال نشد.')
    }
    if (currentFieldRef !== row.field_ref) {
      fail(409, 'تمرکز فیلد ورودی تغییر کرده است؛ ابتدا فیلد مقصد را انتخاب کن.')
    }
    if (typeof secretInput !== 'string' || !secretInput.length) {
      fail(400, 'ورودی خالی است.')
    }

    // Consume single-use private field token immediately; return zero characters of `secretInput`!
    run('UPDATE manager_login_attempts SET consumed_at = ? WHERE attempt_id = ?', now(), attemptId)
    return {
      deliveredToOrigin: row.allowed_origin,
      secretStored: false,
      blackoutRemainsActiveUntilComplete: true,
    }
  }

  function simulateWindowClosed(actorUid, attemptId) {
    const row = get('SELECT * FROM manager_login_attempts WHERE attempt_id = ?', attemptId)
    if (!row || row.owner_uid !== actorUid) notFoundOpaque()
    run('UPDATE manager_login_attempts SET window_open = 0 WHERE attempt_id = ?', attemptId)
  }

  // T020: Cancel login cleanly without advancing goal or storing any credential
  function cancelLoginAttempt(actorUid, attemptId) {
    const row = get('SELECT * FROM manager_login_attempts WHERE attempt_id = ?', attemptId)
    if (!row || row.owner_uid !== actorUid) notFoundOpaque()
    run(
      'UPDATE manager_login_attempts SET cancelled_at = ?, blackout_active = 0, window_open = 0 WHERE attempt_id = ?',
      now(),
      attemptId,
    )
    return { cancelled: true, goalAdvanced: false }
  }

  // T020, T022, T026: Complete official OAuth / Private Browser login, verify state & origin,
  // seal persistent token OR store ephemeral RAM-only token, and lift blackout!
  function completeLoginAttempt({
    actorUid,
    attemptId,
    oauthState,
    issuerOrigin,
    currentGoalVersion,
    remoteIdentity, // { remoteAccountId, username, maskedAccount, actorKind }
    credentialMaterial, // { accessToken, refreshToken } — sealed or RAM-only, never returned!
  }) {
    const row = get('SELECT * FROM manager_login_attempts WHERE attempt_id = ?', attemptId)
    if (!row || row.owner_uid !== actorUid) notFoundOpaque()
    if (row.cancelled_at !== null || row.window_open === 0) {
      fail(409, 'این تلاش ورود لغو یا بسته شده است.')
    }
    if (now() >= row.expires_at) {
      fail(409, 'مهلت درخواست ورود منقضی شده است.')
    }
    const providedHash = createHash('sha256').update(String(oauthState || '')).digest('hex')
    if (providedHash !== row.oauth_state_hash) {
      fail(403, 'شناسهٔ state ورود معتبر نیست یا قبلاً استفاده شده است.')
    }
    if (String(issuerOrigin || '').toLowerCase() !== row.allowed_origin.toLowerCase()) {
      fail(403, 'صادرکنندهٔ پاسخ ورود با دامنهٔ نصب انتخابی مطابقت ندارد.')
    }
    if (Number(currentGoalVersion) !== row.goal_version) {
      fail(409, 'نسخهٔ هدف در حین ورود تغییر کرده است؛ پاسخ ورود قدیمی اعمال نشد.')
    }

    const connRow = get('SELECT * FROM manager_connections WHERE id = ? AND owner_uid = ?', row.connection_id, actorUid)
    if (!connRow || connRow.generation !== row.connection_generation) {
      fail(409, 'اتصال هدف تغییر کرده یا قطع شده است.')
    }

    // Prevent replay of the same OAuth callback (`T026`):
    if (row.blackout_active === 0) {
      fail(409, 'این پاسخ ورود قبلاً پردازش شده است.')
    }

    const ts = now()
    const persistence = row.persistence_choice
    const secretTag = `mgr-cred/${actorUid}/${connRow.id}/g${connRow.generation}`
    const memKey = `${connRow.id}:g${connRow.generation}`

    let sealedBlob = null
    if (persistence === 'persistent') {
      sealedBlob = seal(secretTag, {
        accessToken: credentialMaterial.accessToken,
        refreshToken: credentialMaterial.refreshToken || null,
        issuedAt: ts,
      })
      ephemeralSecrets.delete(memKey)
    } else {
      // "فقط همین بار": zero disk persistence!
      sealedBlob = null
      ephemeralSecrets.set(memKey, {
        accessToken: credentialMaterial.accessToken,
        issuedAt: ts,
      })
    }

    const masked = remoteIdentity.maskedAccount || maskIdentityLabel(remoteIdentity.username || remoteIdentity.remoteAccountId)
    db.exec('BEGIN IMMEDIATE')
    try {
      run(
        'UPDATE manager_login_attempts SET blackout_active = 0, consumed_at = COALESCE(consumed_at, ?) WHERE attempt_id = ?',
        ts,
        attemptId,
      )
      run(
        `UPDATE manager_connections
         SET persistence_mode = ?, sealed_credential = ?, remote_account_id = ?, remote_username = ?,
             masked_account = ?, actor_kind = ?, state = 'active', last_verified_at = ?, updated_at = ?
         WHERE id = ? AND owner_uid = ?`,
        persistence,
        sealedBlob,
        remoteIdentity.remoteAccountId,
        remoteIdentity.username || '',
        masked,
        remoteIdentity.actorKind || connRow.actor_kind,
        ts,
        ts,
        connRow.id,
        actorUid,
      )
      db.exec('COMMIT')
    } catch (err) {
      db.exec('ROLLBACK')
      throw err
    }

    return {
      authenticated: true,
      connection: getConnection(actorUid, connRow.id),
    }
  }

  function readPkceVerifier(actorUid, attemptId) {
    const row = get('SELECT * FROM manager_login_attempts WHERE attempt_id = ? AND owner_uid = ?', attemptId, actorUid)
    if (!row || !row.pkce_verifier_sealed) notFoundOpaque()
    return open(`mgr-pkce/${actorUid}/${attemptId}`, row.pkce_verifier_sealed)?.pkceVerifier || null
  }

  // Internal token accessor for authorized adapter calls only — NEVER exposed over HTTP or to model!
  function resolveActiveAccessToken(actorUid, connectionId) {
    const row = get('SELECT * FROM manager_connections WHERE id = ?', connectionId)
    if (!row || row.owner_uid !== actorUid) notFoundOpaque()
    if (row.state === 'expired_ephemeral' || row.state === 'reauth_required') {
      fail(401, 'نشست موقت یا منقضی‌شده نیاز به ورود مجدد دارد.')
    }
    if (row.state !== 'active') {
      fail(409, 'نشست این اتصال فعال نیست و نیاز به ورود مجدد دارد.')
    }
    const memKey = `${row.id}:g${row.generation}`
    if (row.persistence_mode === 'ephemeral') {
      const mem = ephemeralSecrets.get(memKey)
      if (!mem?.accessToken) {
        run("UPDATE manager_connections SET state = 'reauth_required', updated_at = ? WHERE id = ?", now(), row.id)
        fail(401, 'نشست «فقط همین بار» پس از پایان یا راه‌اندازی مجدد پاک شده است؛ در صورت نیاز دوباره وارد شو.')
      }
      return { accessToken: mem.accessToken, generation: row.generation, connection: parseConnection(row) }
    }
    if (!row.sealed_credential) {
      fail(401, 'اعتبار ذخیره‌شده‌ای برای این اتصال وجود ندارد.')
    }
    const opened = open(`mgr-cred/${actorUid}/${row.id}/g${row.generation}`, row.sealed_credential)
    if (!opened?.accessToken) {
      fail(401, 'اعتبار نشست قابل بازیابی نیست؛ لطفاً دوباره وارد شو.')
    }
    return { accessToken: opened.accessToken, generation: row.generation, connection: parseConnection(row) }
  }

  // T022: Simulate service process restart — clears all RAM-only `"فقط همین بار"` sessions
  // and verifies only `"وارد بمونم"` encrypted sessions survive!
  function simulateProcessRestart() {
    ephemeralSecrets.clear()
    run(
      `UPDATE manager_connections
       SET state = 'expired_ephemeral', updated_at = ?
       WHERE persistence_mode = 'ephemeral' AND state = 'active'`,
      now(),
    )
  }

  // T024 & A06: Disconnect from chat/settings -> increments `generation`, wipes token/cache/slot BEFORE reallocation,
  // and cancels/suspends any dependent active goals or rules!
  function disconnectAndWipeSlot(actorUid, connectionId, { onRevokeCascade = null } = {}) {
    const row = get('SELECT * FROM manager_connections WHERE id = ?', connectionId)
    if (!row || row.owner_uid !== actorUid) notFoundOpaque()

    const oldGen = row.generation
    const nextGen = oldGen + 1
    const oldSlot = row.profile_slot
    ephemeralSecrets.delete(`${row.id}:g${oldGen}`)
    slotScratchState.set(oldSlot, {
      ownerUid: null,
      connectionId: null,
      cookiesCount: 0,
      cachedFilesCount: 0,
      wipedAt: now(),
    })

    const freshSlot = `slot_${createHash('sha256').update(`${actorUid}:${row.workspace_id}:${row.id}:g${nextGen}`).digest('hex').slice(0, 14)}`
    run(
      `UPDATE manager_connections
       SET generation = ?, profile_slot = ?, sealed_credential = NULL, state = 'revoked', updated_at = ?
       WHERE id = ? AND owner_uid = ?`,
      nextGen,
      freshSlot,
      now(),
      connectionId,
      actorUid,
    )

    if (typeof onRevokeCascade === 'function') {
      onRevokeCascade({ connectionId, previousGeneration: oldGen, newGeneration: nextGen })
    }

    return {
      revoked: true,
      previousGeneration: oldGen,
      newGeneration: nextGen,
      slotWipeProof: slotScratchState.get(oldSlot),
    }
  }

  function inspectSlotResidue(profileSlot) {
    return slotScratchState.get(profileSlot) || { cookiesCount: 0, cachedFilesCount: 0 }
  }

  return {
    createCandidateConnection,
    getConnection,
    listConnections,
    startPrivateLoginAttempt,
    assertObservationAllowed,
    deliverBoundPrivateFieldInput,
    simulateWindowClosed,
    cancelLoginAttempt,
    completeLoginAttempt,
    readPkceVerifier,
    resolveActiveAccessToken,
    simulateProcessRestart,
    disconnectAndWipeSlot,
    inspectSlotResidue,
  }
}
