// Credential Vault, One-Time PKCE Login Session Broker & Agent Observation Blackout (T036 · FR06, FR28 · A05, A09).
//
// Invariants (contracts/accounts-git.md §جریان ورود):
//   1. Each login session is short-lived, single-use, bound to `(ownerId, tenantId, provider, executorScope)`
//      with cryptographic `state` + PKCE `codeVerifier` / `codeChallenge` (S256).
//   2. Callback replay (`status !== 'awaiting_callback'`), cross-tenant / cross-user completion,
//      state mismatch, or interrupted MFA (`mfaPending === true`) fails closed without writing
//      any credential or mixing accounts!
//   3. While an interactive login session is active (`isObservationPaused(ownerId)`), agent screen
//      capture and keystroke forwarding are strictly blocked so the model NEVER sees passwords,
//      recovery emails, or MFA codes.
//   4. Secrets are stored encrypted via `store.seal('dev-vault/' + ownerId + '/' + credId, ...)`
//      in `dev_credential_vault` — never returned in API responses, events, or logs.

import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { fail } from '../../store.mjs'
import { migrateUp } from '../runs/schema.mjs'
import { notFoundOrDenied, policyDenied } from '../policy/acl.mjs'

function base64Url(buf) {
  return buf.toString('base64url')
}

function pkceChallenge(verifier) {
  return base64Url(createHash('sha256').update(verifier).digest())
}

export function createCredentialBroker(store, { profiles, now = Date.now } = {}) {
  const { db, get, all, run, seal, open } = store
  migrateUp(store, { now })

  db.exec(`
    CREATE TABLE IF NOT EXISTS dev_login_sessions (
      id TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL,
      tenant_id TEXT NOT NULL,
      provider TEXT NOT NULL,
      executor_scope TEXT NOT NULL CHECK(executor_scope IN ('server','paired_device')),
      profile_label TEXT NOT NULL,
      requested_scopes_json TEXT NOT NULL,
      expected_subject TEXT,
      state_digest TEXT NOT NULL UNIQUE,
      pkce_verifier_sealed BLOB NOT NULL,
      interactive_browser INTEGER NOT NULL DEFAULT 0,
      observation_paused INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL CHECK(status IN ('awaiting_callback','mfa_required','completed','cancelled','expired','failed')),
      account_id TEXT,
      expires_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      completed_at INTEGER
    ) STRICT;
    CREATE INDEX IF NOT EXISTS dev_login_owner_active ON dev_login_sessions(owner_id, status, expires_at);

    CREATE TABLE IF NOT EXISTS dev_credential_vault (
      id TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL,
      provider TEXT NOT NULL,
      opaque_subject TEXT NOT NULL,
      generation INTEGER NOT NULL DEFAULT 1,
      sealed_secret BLOB NOT NULL,
      expires_at INTEGER,
      revoked_at INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS dev_vault_owner ON dev_credential_vault(owner_id, provider, revoked_at);
  `)

  function hashToken(raw) {
    return createHash('sha256').update(String(raw)).digest('hex')
  }

  function sweepExpired() {
    const ts = now()
    run(
      `UPDATE dev_login_sessions
          SET status = 'expired', observation_paused = 0
        WHERE status IN ('awaiting_callback','mfa_required') AND expires_at <= ?`,
      ts,
    )
  }

  function beginLogin({
    ownerId,
    provider,
    executorScope = 'server',
    profileLabel = 'پروفایل جدید',
    scopes = [],
    expectedSubject = null,
    interactiveBrowser = false,
    ttlMs = 10 * 60_000,
    authorizeBaseUrl = 'https://auth.provider.invalid/oauth/authorize',
  }) {
    if (!ownerId || !provider) fail(400, 'کاربر و سرویس برای شروع ورود الزامی است.')
    sweepExpired()

    const ts = now()
    const loginId = `lgn_${randomUUID().replace(/-/g, '')}`
    const tenantId = `personal:${ownerId}`
    const stateRaw = base64Url(randomBytes(24))
    const codeVerifier = base64Url(randomBytes(32))
    const codeChallenge = pkceChallenge(codeVerifier)

    const sealedVerifier = seal(`dev-login/${ownerId}/${loginId}`, {
      codeVerifier,
      stateRaw,
    })

    run(
      `INSERT INTO dev_login_sessions(
         id, owner_id, tenant_id, provider, executor_scope, profile_label,
         requested_scopes_json, expected_subject, state_digest, pkce_verifier_sealed,
         interactive_browser, observation_paused, status, expires_at, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'awaiting_callback', ?, ?)`,
      loginId,
      ownerId,
      tenantId,
      provider,
      executorScope,
      profileLabel,
      JSON.stringify(scopes),
      expectedSubject ? profiles.maskSubject(expectedSubject) : null,
      hashToken(stateRaw),
      sealedVerifier,
      interactiveBrowser ? 1 : 0,
      interactiveBrowser ? 1 : 0,
      ts + Math.max(30_000, Number(ttlMs) || 600_000),
      ts,
    )

    const url = new URL(authorizeBaseUrl)
    url.searchParams.set('state', stateRaw)
    url.searchParams.set('code_challenge', codeChallenge)
    url.searchParams.set('code_challenge_method', 'S256')
    if (scopes.length) url.searchParams.set('scope', scopes.join(' '))

    return {
      loginId,
      provider,
      executorScope,
      profileLabel,
      authorizeUrl: url.toString(),
      state: stateRaw,
      codeChallenge,
      codeChallengeMethod: 'S256',
      observationPaused: Boolean(interactiveBrowser),
      expiresAt: ts + Math.max(30_000, Number(ttlMs) || 600_000),
    }
  }

  function isObservationPaused(ownerId) {
    sweepExpired()
    const row = get(
      `SELECT 1 FROM dev_login_sessions
        WHERE owner_id = ? AND observation_paused = 1 AND status IN ('awaiting_callback','mfa_required') AND expires_at > ?
        LIMIT 1`,
      ownerId,
      now(),
    )
    return Boolean(row)
  }

  function assertAgentObservationAllowed(ownerId) {
    if (isObservationPaused(ownerId)) {
      throw Object.assign(
        new Error('کاربر در حال ورود خصوصی یا MFA است؛ مشاهدهٔ صفحه و کلیدها توسط مدل متوقف است.'),
        {
          status: 403,
          public: true,
          code: 'login_observation_blackout',
          retryable: true,
        },
      )
    }
  }

  async function finishLogin({
    actorUid,
    loginId,
    state,
    code,
    mfaInterrupted = false,
    exchangeCodeFn, // async ({ code, codeVerifier, provider, requestedScopes }) => { rawSubject, scopes, secretMaterial, expiresAt }
  }) {
    sweepExpired()
    const row = get('SELECT * FROM dev_login_sessions WHERE id = ?', loginId)
    if (!row) notFoundOrDenied()

    // Strict tenant & owner check: concurrent logins in two tenants can NEVER cross-complete!
    if (row.owner_id !== actorUid || row.tenant_id !== `personal:${actorUid}`) {
      notFoundOrDenied()
    }

    const ts = now()
    if (row.status === 'expired' || ts >= row.expires_at) {
      run("UPDATE dev_login_sessions SET status = 'expired', observation_paused = 0 WHERE id = ?", loginId)
      throw Object.assign(new Error('مهلت نشست ورود تمام شده است. دوباره شروع کن.'), {
        status: 409,
        public: true,
        code: 'login_session_expired',
      })
    }

    // One-time callback invariant: replay on completed/failed/cancelled session is immediately rejected!
    if (!['awaiting_callback', 'mfa_required'].includes(row.status)) {
      throw Object.assign(new Error('این نشست ورود قبلاً مصرف یا بسته شده است (Callback Replay مسدود شد).'), {
        status: 409,
        public: true,
        code: 'login_callback_replay',
      })
    }

    if (!state || hashToken(state) !== row.state_digest) {
      run("UPDATE dev_login_sessions SET status = 'failed', observation_paused = 0 WHERE id = ?", loginId)
      policyDenied('پارامتر state ورود معتبر نیست.')
    }

    // Interrupted MFA: keep observation paused or transition cleanly without minting any credential/profile!
    if (mfaInterrupted) {
      run(
        "UPDATE dev_login_sessions SET status = 'mfa_required' WHERE id = ?",
        loginId,
      )
      return {
        completed: false,
        status: 'mfa_required',
        observationPaused: Boolean(row.observation_paused),
        messageFa: 'تأیید دومرحله‌ای (MFA) هنوز کامل نشده است؛ تا تکمیل ورود توسط کاربر هیچ اتصالی ثبت نشد.',
      }
    }

    if (!code || typeof code !== 'string' || code.trim().length < 4) {
      fail(400, 'کد بازگشتی احراز هویت معتبر نیست.')
    }

    const { codeVerifier } = open(`dev-login/${actorUid}/${loginId}`, row.pkce_verifier_sealed)
    const requestedScopes = JSON.parse(row.requested_scopes_json || '[]')

    if (typeof exchangeCodeFn !== 'function') {
      fail(503, 'تبادل کد احراز هویت برای این ارائه‌دهنده پیکربندی نشده است.')
    }

    const exchanged = await exchangeCodeFn({
      code: code.trim(),
      codeVerifier,
      provider: row.provider,
      requestedScopes,
    })

    if (!exchanged?.rawSubject || !exchanged?.secretMaterial) {
      run("UPDATE dev_login_sessions SET status = 'failed', observation_paused = 0 WHERE id = ?", loginId)
      fail(401, 'احراز هویت از سمت سرویس تأیید نشد.')
    }

    const opaqueSubject = profiles.maskSubject(exchanged.rawSubject)
    if (row.expected_subject && row.expected_subject !== opaqueSubject) {
      run("UPDATE dev_login_sessions SET status = 'failed', observation_paused = 0 WHERE id = ?", loginId)
      throw Object.assign(
        new Error('این حساب با حساب قبلی پروژه تفاوت دارد. حساب درست را وارد کن یا تغییر هویت را صریحاً تأیید کن.'),
        {
          status: 409,
          public: true,
          code: 'subject_mismatch',
        },
      )
    }

    // Store secret encrypted in `dev_credential_vault`, NEVER in profile JSON or logs!
    const credId = `crd_${randomUUID().replace(/-/g, '')}`
    const sealedSecret = seal(`dev-vault/${actorUid}/${credId}`, exchanged.secretMaterial)

    let registeredProfile
    db.exec('BEGIN IMMEDIATE')
    try {
      // Atomically consume the one-time login session FIRST so concurrent duplicate callbacks lose CAS!
      const consumed = run(
        `UPDATE dev_login_sessions
            SET status = 'completed', observation_paused = 0, completed_at = ?
          WHERE id = ? AND status IN ('awaiting_callback','mfa_required')`,
        ts,
        loginId,
      )
      if (!consumed.changes) {
        throw Object.assign(new Error('نشست ورود هم‌زمان مصرف شد.'), {
          status: 409,
          public: true,
          code: 'login_callback_replay',
        })
      }

      run(
        `INSERT INTO dev_credential_vault(
           id, owner_id, provider, opaque_subject, generation, sealed_secret, expires_at, created_at, updated_at
         ) VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?)`,
        credId,
        actorUid,
        row.provider,
        opaqueSubject,
        sealedSecret,
        exchanged.expiresAt ?? null,
        ts,
        ts,
      )

      registeredProfile = profiles.registerProfile({
        ownerId: actorUid,
        provider: row.provider,
        profileLabel: row.profile_label,
        opaqueSubject,
        executorScope: row.executor_scope,
        scopes: exchanged.scopes || requestedScopes,
        credentialRef: credId,
        expiresAt: exchanged.expiresAt ?? null,
      })

      run('UPDATE dev_login_sessions SET account_id = ? WHERE id = ?', registeredProfile.id, loginId)
      db.exec('COMMIT')
    } catch (err) {
      try {
        db.exec('ROLLBACK')
      } catch {}
      throw err
    }

    // Return sanitized summary ONLY (zero tokens/codes/secrets!)
    return {
      completed: true,
      status: 'completed',
      accountId: registeredProfile.id,
      provider: registeredProfile.provider,
      profileLabel: registeredProfile.profileLabel,
      maskedSubject: registeredProfile.opaqueSubject,
      scopes: registeredProfile.scopes,
      expiresAt: registeredProfile.expiresAt,
      observationPaused: false,
    }
  }

  function cancelLogin(actorUid, loginId) {
    const row = get('SELECT * FROM dev_login_sessions WHERE id = ?', loginId)
    if (!row || row.owner_id !== actorUid) notFoundOrDenied()
    run(
      "UPDATE dev_login_sessions SET status = 'cancelled', observation_paused = 0 WHERE id = ?",
      loginId,
    )
    return { loginId, status: 'cancelled', observationPaused: false }
  }

  function openVaultCredential(ownerId, credentialRef) {
    if (!ownerId || !credentialRef) notFoundOrDenied()
    const row = get('SELECT * FROM dev_credential_vault WHERE id = ?', credentialRef)
    if (!row || row.owner_id !== ownerId || row.revoked_at !== null) {
      notFoundOrDenied()
    }
    if (row.expires_at && row.expires_at <= now()) {
      throw Object.assign(new Error('اعتبار توکن منقضی شده است.'), {
        status: 401,
        public: true,
        code: 'credential_expired',
      })
    }
    return open(`dev-vault/${ownerId}/${row.id}`, row.sealed_secret)
  }

  function revokeVaultCredential(ownerId, credentialRef) {
    const row = get('SELECT * FROM dev_credential_vault WHERE id = ?', credentialRef)
    if (!row || row.owner_id !== ownerId) notFoundOrDenied()
    run('UPDATE dev_credential_vault SET revoked_at = ?, updated_at = ? WHERE id = ?', now(), now(), credentialRef)
    return { credentialRef, revoked: true }
  }

  return {
    beginLogin,
    finishLogin,
    cancelLogin,
    isObservationPaused,
    assertAgentObservationAllowed,
    openVaultCredential,
    revokeVaultCredential,
  }
}
