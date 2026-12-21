// GitHub App Scoped Installation Connector & Short-Lived Token Refresh (T039 · FR06, FR09 · A09, A15).
//
// Invariants (contracts/accounts-git.md §Git #1 & #3):
//   1. Installations are scoped ONLY to explicitly selected repositories (`selectedRepos` allowlist).
//      Another private repo in the same org that wasn't granted in `selectedRepos` is rejected (403/404)!
//   2. Short-lived installation access tokens (`expiresAt`) are refreshed ONLY under the exact same
//      `(ownerId, installationId, opaqueSubject)` identity and ONLY when `revoked_at IS NULL`.
//   3. Git fetch/push uses an ephemeral `0700` `GIT_ASKPASS` script deleted in `finally` — tokens are
//      NEVER embedded in `.git/config` remote URLs and NEVER inherited by sandbox test processes!

import {
  mkdtempSync,
  writeFileSync,
  chmodSync,
  rmSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { fail } from '../../store.mjs'
import { migrateUp } from '../runs/schema.mjs'
import { checkoutPinnedGitRepository } from './checkout.mjs'
import { notFoundOrDenied, policyDenied } from '../policy/acl.mjs'

function normalizeRepoFullName(name) {
  return String(name || '')
    .trim()
    .replace(/^https?:\/\/github\.com\//i, '')
    .replace(/\.git$/i, '')
    .replace(/^\/+|\/+$/g, '')
    .toLowerCase()
}

export function createGitHubAppConnector(
  store,
  {
    profiles,
    broker,
    mintInstallationTokenFn, // async ({ installationExternalId, selectedRepos, permissions }) => { token, expiresAt, opaqueSubject }
    now = Date.now,
  } = {},
) {
  const { db, get, all, run } = store
  migrateUp(store, { now })

  db.exec(`
    CREATE TABLE IF NOT EXISTS dev_github_installations (
      id TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL,
      account_profile_id TEXT NOT NULL,
      installation_external_id TEXT NOT NULL,
      account_login TEXT NOT NULL,
      account_type TEXT NOT NULL CHECK(account_type IN ('User','Organization')),
      opaque_subject TEXT NOT NULL,
      permissions_json TEXT NOT NULL DEFAULT '{}',
      selected_repos_json TEXT NOT NULL DEFAULT '[]',
      cached_token_cred_ref TEXT,
      token_expires_at INTEGER,
      revoked_at INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      UNIQUE(owner_id, installation_external_id)
    ) STRICT;
  `)

  function registerInstallation({
    ownerId,
    accountProfileId,
    installationExternalId,
    accountLogin,
    accountType = 'Organization',
    rawSubject,
    permissions = { contents: 'write', pull_requests: 'write', metadata: 'read' },
    selectedRepos = [],
  }) {
    if (!ownerId || !installationExternalId || !accountLogin || !rawSubject) {
      fail(400, 'مشخصات نصب GitHub App ناقص است.')
    }
    const ts = now()
    const opaqueSubject = profiles.maskSubject(rawSubject)
    const cleanRepos = [...new Set(selectedRepos.map(normalizeRepoFullName).filter(Boolean))]
    const id = `ghi_${randomUUID().replace(/-/g, '')}`

    run(
      `INSERT INTO dev_github_installations(
         id, owner_id, account_profile_id, installation_external_id, account_login, account_type,
         opaque_subject, permissions_json, selected_repos_json, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(owner_id, installation_external_id) DO UPDATE SET
         account_profile_id = excluded.account_profile_id,
         permissions_json = excluded.permissions_json,
         selected_repos_json = excluded.selected_repos_json,
         revoked_at = NULL,
         updated_at = excluded.updated_at`,
      id,
      ownerId,
      accountProfileId,
      String(installationExternalId),
      accountLogin,
      accountType,
      opaqueSubject,
      JSON.stringify(permissions),
      JSON.stringify(cleanRepos),
      ts,
      ts,
    )

    const row = get(
      'SELECT * FROM dev_github_installations WHERE owner_id = ? AND installation_external_id = ?',
      ownerId,
      String(installationExternalId),
    )
    return formatInstallation(row)
  }

  function revokeInstallation(actorUid, installationId) {
    const row = get('SELECT * FROM dev_github_installations WHERE id = ?', installationId)
    if (!row || row.owner_id !== actorUid) notFoundOrDenied()
    const ts = now()
    if (row.cached_token_cred_ref) {
      try {
        broker?.revokeVaultCredential(actorUid, row.cached_token_cred_ref)
      } catch {}
    }
    run(
      'UPDATE dev_github_installations SET revoked_at = ?, cached_token_cred_ref = NULL, token_expires_at = NULL, updated_at = ? WHERE id = ?',
      ts,
      ts,
      installationId,
    )
    return { id: installationId, revoked: true, revokedAt: ts }
  }

  function authorizeRepositoryAccess(actorUid, installationId, repoFullName, requiredPermission = 'read') {
    const row = get('SELECT * FROM dev_github_installations WHERE id = ?', installationId)
    if (!row || row.owner_id !== actorUid) notFoundOrDenied()
    if (row.revoked_at !== null) {
      throw Object.assign(new Error('نصب GitHub App لغو شده است و دسترسی به مخزن مسدود می‌باشد.'), {
        status: 403,
        public: true,
        code: 'installation_revoked',
      })
    }
    const cleanTarget = normalizeRepoFullName(repoFullName)
    const allowedRepos = JSON.parse(row.selected_repos_json || '[]')
    if (!allowedRepos.includes(cleanTarget)) {
      policyDenied(`مخزن ${cleanTarget} در فهرست مخازن مجاز این نصب GitHub App نیست.`)
    }
    const perms = JSON.parse(row.permissions_json || '{}')
    if (requiredPermission === 'write' && perms.contents !== 'write') {
      policyDenied('این نصب GitHub App مجوز نوشتن شاخه روی مخزن را ندارد.')
    }
    if (requiredPermission === 'pull_request' && perms.pull_requests !== 'write') {
      policyDenied('این نصب GitHub App مجوز ساخت Pull Request را ندارد.')
    }
    return row
  }

  async function getValidShortLivedToken(actorUid, installationId, repoFullName, requiredPermission = 'read') {
    const row = authorizeRepositoryAccess(actorUid, installationId, repoFullName, requiredPermission)
    const ts = now()

    // Reuse cached short-lived token ONLY if > 60s remaining and still valid in vault:
    if (row.cached_token_cred_ref && row.token_expires_at && row.token_expires_at > ts + 60_000) {
      try {
        const cached = broker.openVaultCredential(actorUid, row.cached_token_cred_ref)
        if (cached?.token) {
          return {
            token: cached.token,
            expiresAt: row.token_expires_at,
            refreshed: false,
            opaqueSubject: row.opaque_subject,
          }
        }
      } catch {}
    }

    if (typeof mintInstallationTokenFn !== 'function') {
      fail(503, 'تولیدکنندهٔ توکن کوتاه‌عمر GitHub App پیکربندی نشده است.')
    }

    const minted = await mintInstallationTokenFn({
      installationId: row.id,
      installationExternalId: row.installation_external_id,
      accountLogin: row.account_login,
      repoFullName: normalizeRepoFullName(repoFullName),
      selectedRepos: JSON.parse(row.selected_repos_json || '[]'),
      permissions: JSON.parse(row.permissions_json || '{}'),
    })

    if (!minted?.token) {
      fail(401, 'تمدید توکن کوتاه‌عمر GitHub App ناموفق بود.')
    }

    // Same-identity check on refresh (T039 acceptance):
    const mintedSubject = minted.rawSubject
      ? profiles.maskSubject(minted.rawSubject)
      : minted.opaqueSubject || row.opaque_subject
    if (mintedSubject !== row.opaque_subject) {
      throw Object.assign(new Error('هویت بازگشتی هنگام تمدید توکن با هویت نصب مطابقت ندارد.'), {
        status: 409,
        public: true,
        code: 'refresh_identity_mismatch',
      })
    }

    const expiresAt = minted.expiresAt || ts + 30 * 60_000
    const credId = `crd_gh_${randomUUID().replace(/-/g, '')}`
    store.run(
      `INSERT INTO dev_credential_vault(
         id, owner_id, provider, opaque_subject, generation, sealed_secret, expires_at, created_at, updated_at
       ) VALUES (?, ?, 'github_app', ?, 1, ?, ?, ?, ?)`,
      credId,
      actorUid,
      row.opaque_subject,
      store.seal(`dev-vault/${actorUid}/${credId}`, { token: minted.token }),
      expiresAt,
      ts,
      ts,
    )
    run(
      'UPDATE dev_github_installations SET cached_token_cred_ref = ?, token_expires_at = ?, updated_at = ? WHERE id = ?',
      credId,
      expiresAt,
      ts,
      row.id,
    )

    return {
      token: minted.token,
      expiresAt,
      refreshed: true,
      opaqueSubject: row.opaque_subject,
    }
  }

  async function withEphemeralGitAuthEnv(actorUid, installationId, repoFullName, requiredPermission, fn) {
    const { token, refreshed, expiresAt } = await getValidShortLivedToken(
      actorUid,
      installationId,
      repoFullName,
      requiredPermission,
    )
    const askpassDir = mkdtempSync(join(tmpdir(), 'hamrah-askpass-'))
    const scriptPath = join(askpassDir, 'askpass.sh')
    const tokenPath = join(askpassDir, 'token.sec')
    writeFileSync(tokenPath, token, { mode: 0o600 })
    writeFileSync(
      scriptPath,
      `#!/bin/sh\ncase "$1" in\n  *Username*) echo "x-access-token" ;;\n  *) cat "${tokenPath}" ;;\nesac\n`,
      { mode: 0o700 },
    )
    chmodSync(scriptPath, 0o700)

    try {
      const gitEnv = {
        GIT_ASKPASS: scriptPath,
        HAMRAH_GIT_TOKEN_PRESENT: '1',
      }
      return await fn({ gitEnv, refreshed, expiresAt })
    } finally {
      rmSync(askpassDir, { recursive: true, force: true })
    }
  }

  async function checkoutAuthorizedPrivateRepo({
    actorUid,
    installationId,
    repoFullName,
    remoteUrl,
    ref = 'HEAD',
    pinnedSha = null,
  }) {
    return withEphemeralGitAuthEnv(actorUid, installationId, repoFullName, 'read', async ({ gitEnv, refreshed }) => {
      const co = await checkoutPinnedGitRepository({
        remoteUrl,
        ref,
        pinnedSha,
        gitEnv,
      })
      return { ...co, tokenRefreshed: refreshed }
    })
  }

  function listAccessibleRepos(actorUid) {
    const rows = all(
      'SELECT * FROM dev_github_installations WHERE owner_id = ? AND revoked_at IS NULL ORDER BY updated_at DESC',
      actorUid,
    )
    return rows.map(formatInstallation)
  }

  function formatInstallation(row) {
    return {
      id: row.id,
      ownerId: row.owner_id,
      accountProfileId: row.account_profile_id,
      installationExternalId: row.installation_external_id,
      accountLogin: row.account_login,
      accountType: row.account_type,
      opaqueSubject: row.opaque_subject,
      permissions: JSON.parse(row.permissions_json || '{}'),
      selectedRepos: JSON.parse(row.selected_repos_json || '[]'),
      tokenExpiresAt: row.token_expires_at,
      revokedAt: row.revoked_at,
    }
  }

  return {
    registerInstallation,
    revokeInstallation,
    authorizeRepositoryAccess,
    getValidShortLivedToken,
    withEphemeralGitAuthEnv,
    checkoutAuthorizedPrivateRepo,
    listAccessibleRepos,
  }
}
