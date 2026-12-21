// Authorized Claude Adapter with License/Credential Classification & Transparent Alternative Routing (T068 · FR05, FR06, FR08 · A09, A23).
//
// Invariants (tasks.md T068 & contracts/accounts-git.md):
//   1. Explicitly distinguishes credential license types:
//        - `'anthropic_api_key'` (authorized on `'server'` or `'paired_device'`)
//        - `'enterprise_cloud_api'` (Bedrock/Vertex authorized on `'server'` or `'paired_device'`)
//        - `'claude_code_local_cli'` (authorized ONLY on the user's `'paired_device'`, NEVER shared or proxied on multi-user server!)
//        - `'unlicensed_web_cookie'` / `'shared_team_cli'` -> REJECTED with transparent explanation & authorized alternatives!
//   2. Expired credentials or missing commercial server license return actionable Persian guidance
//      (`reloginRequired` + `authorizedAlternatives` owned by the SAME user), NEVER cross-user sharing!

import { randomUUID } from 'node:crypto'
import { notFoundOrDenied, policyDenied } from '../policy/acl.mjs'

const VALID_CLAUDE_CREDENTIAL_KINDS = new Set([
  'anthropic_api_key',
  'enterprise_cloud_api',
  'claude_code_local_cli',
])

export function createClaudeAdapter(
  store,
  {
    profiles,
    usageLedger = null,
    transportFn = null,
    now = Date.now,
  } = {},
) {
  const { get } = store
  const credentialKindByProfile = new Map() // profileId -> credentialKind

  function listAuthorizedAlternativesForUser(actorUid, excludeProfileId = null) {
    return profiles
      .listProfiles(actorUid)
      .filter(
        p =>
          p.id !== excludeProfileId &&
          p.health === 'ready' &&
          (!p.expiresAt || p.expiresAt > now()),
      )
      .map(p => ({
        profileId: p.id,
        provider: p.provider,
        profileLabel: p.profileLabel,
        executorScope: p.executorScope,
      }))
  }

  function registerClaudeProfile({
    ownerId,
    profileLabel = 'Claude رسمی',
    credentialKind = 'anthropic_api_key',
    executorScope = 'server', // 'server' | 'paired_device'
    deviceId = null,
    rawSubject,
    credentialRef = '',
    expiresAt = null,
  }) {
    if (!VALID_CLAUDE_CREDENTIAL_KINDS.has(credentialKind)) {
      throw Object.assign(
        new Error(
          `نوع اعتبار Claude (${credentialKind}) مجوز استفادهٔ خودکار یا تجاری ندارد. از کلید API رسمی Anthropic یا اجرای محلی مجاز استفاده کن.`,
        ),
        {
          status: 403,
          public: true,
          code: 'claude_unlicensed_credential',
          authorizedAlternatives: listAuthorizedAlternativesForUser(ownerId),
        },
      )
    }

    if (credentialKind === 'claude_code_local_cli' && executorScope !== 'paired_device') {
      throw Object.assign(
        new Error(
          'ابزار محلی Claude Code مجوز میزبانی اشتراکی روی سرور ندارد؛ یا اجرا را روی دستگاه شخصی خودت انتخاب کن یا کلید API سروری وصل کن.',
        ),
        {
          status: 403,
          public: true,
          code: 'claude_local_cli_not_licensed_for_server',
          reloginOrSwitchRequired: true,
          authorizedAlternatives: listAuthorizedAlternativesForUser(ownerId),
        },
      )
    }

    const prof = profiles.registerProfile({
      ownerId,
      provider: 'claude',
      profileLabel,
      rawSubject,
      executorScope,
      deviceId,
      capabilities: ['code_edit', 'plan', 'review'],
      credentialRef,
      expiresAt,
    })
    credentialKindByProfile.set(prof.id, credentialKind)
    return { ...prof, credentialKind }
  }

  async function invoke(
    actorUid,
    profileId,
    { runId, stepKey = 'claude_step', prompt },
  ) {
    const row = get('SELECT * FROM dev_connection_profiles WHERE id = ?', profileId)
    if (!row || row.provider !== 'claude') notFoundOrDenied()
    // Strict non-sharing across individuals (`T068`: "اشتراک میان افراد رخ ندهد"):
    if (row.owner_id !== actorUid) {
      policyDenied('اشتراک‌گذاری حساب Claude میان کاربران مجاز نیست.')
    }

    const ts = now()
    if (row.health === 'revoked' || (row.expires_at && row.expires_at <= ts)) {
      const expired = Boolean(row.expires_at && row.expires_at <= ts)
      throw Object.assign(
        new Error(
          expired
            ? 'اعتبار حساب Claude منقضی شده است؛ دوباره وارد شو یا یکی از مسیرهای جایگزین مجاز خودت را انتخاب کن.'
            : 'دسترسی این حساب Claude لغو شده است.',
        ),
        {
          status: 409,
          public: true,
          code: expired ? 'claude_credential_expired' : 'claude_account_revoked',
          reloginRequired: true,
          authorizedAlternatives: listAuthorizedAlternativesForUser(actorUid, profileId),
        },
      )
    }

    const credKind = credentialKindByProfile.get(profileId) || 'anthropic_api_key'
    if (credKind === 'claude_code_local_cli' && row.executor_scope !== 'paired_device') {
      throw Object.assign(new Error('اجرای CLI محلی روی سرور مجاز نیست.'), {
        status: 403,
        public: true,
        code: 'claude_local_cli_not_licensed_for_server',
        authorizedAlternatives: listAuthorizedAlternativesForUser(actorUid, profileId),
      })
    }

    if (typeof transportFn !== 'function') {
      throw Object.assign(new Error('ارتباط با سرویس Claude برقرار نیست.'), {
        status: 503,
        public: true,
        code: 'claude_transport_unavailable',
      })
    }

    const callId = `cld_${randomUUID().replace(/-/g, '')}`
    let hold = null
    if (usageLedger && runId) {
      hold = usageLedger.reserve({
        ownerId: actorUid,
        runId,
        stepKey,
        callId,
        provider: 'claude',
        accountId: profileId,
        amounts: { usd_nano: 6_000_000, model_calls: 1, cpu_seconds: 5 },
      })
    }

    try {
      const out = await transportFn({
        profileId,
        ownerId: actorUid,
        credentialKind: credKind,
        executorScope: row.executor_scope,
        prompt,
      })
      const usdNano = Number(out?.usdNano ?? 1_800_000)
      if (hold && usageLedger) {
        usageLedger.settle({
          ownerId: actorUid,
          holdId: hold.id,
          actual: { usd_nano: usdNano, model_calls: 1, cpu_seconds: 2 },
          providerReceipt: out?.receiptId || callId,
        })
      }
      return {
        provider: 'claude',
        profileId,
        credentialKind: credKind,
        executorScope: row.executor_scope,
        text: out?.text || '',
        patch: out?.patch || '',
        usdNano,
      }
    } catch (err) {
      if (hold && usageLedger) {
        if (err?.definiteRejection) {
          usageLedger.release({ ownerId: actorUid, holdId: hold.id, note: 'claude_rejected' })
        } else {
          usageLedger.markUnknown({ ownerId: actorUid, holdId: hold.id, note: String(err?.message || err) })
        }
      }
      throw err
    }
  }

  return {
    registerClaudeProfile,
    listAuthorizedAlternativesForUser,
    invoke,
  }
}
