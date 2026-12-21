// Authorized Codex Adapter for Personal Device & Server Profiles (T067 · FR05, FR06, FR08 · A09, A23).
//
// Invariants (tasks.md T067 & contracts/accounts-git.md):
//   1. Supports ONLY officially sanctioned authentication modes:
//        - `'official_api_key'` (on `'server'` or `'paired_device'`)
//        - `'official_local_cli'` (strictly on `'paired_device'` where the user authenticated locally)
//      Any unofficial method (`'cookie_scrape'`, `'reverse_proxy'`, `'shared_web_token'`) is rejected
//      immediately with `403 unauthorized_codex_auth_method`!
//   2. Records structured patch/output, token counts, and `usdNano` cost in the usage ledger.
//   3. Mid-run disconnect or quota exhaustion pauses cleanly with zero silent cross-account fallback
//      and zero cross-user profile sharing!

import { randomUUID } from 'node:crypto'
import { notFoundOrDenied, policyDenied } from '../policy/acl.mjs'

const ALLOWED_CODEX_AUTH_MODES = new Set(['official_api_key', 'official_local_cli'])

export function createCodexAdapter(
  store,
  {
    profiles,
    runnerRegistry = null,
    usageLedger = null,
    transportFn = null, // async ({ profile, authMode, runnerId, prompt, signal }) => { patch, text, tokensIn, tokensOut, usdNano }
    now = Date.now,
  } = {},
) {
  const { get } = store
  const authModeByProfile = new Map() // profileId -> { authMode, runnerToken }

  function registerCodexProfile({
    ownerId,
    profileLabel = 'Codex رسمی',
    authMode = 'official_api_key',
    executorScope = 'server', // 'server' | 'paired_device'
    deviceId = null,
    runnerToken = null,
    rawSubject,
    credentialRef = '',
    expiresAt = null,
  }) {
    if (!ALLOWED_CODEX_AUTH_MODES.has(authMode)) {
      throw Object.assign(
        new Error(`روش اتصال غیررسمی برای Codex مجاز نیست (${authMode}). فقط کلید API رسمی یا CLI رسمی مجاز است.`),
        {
          status: 403,
          public: true,
          code: 'unauthorized_codex_auth_method',
        },
      )
    }
    if (authMode === 'official_local_cli' && executorScope !== 'paired_device') {
      throw Object.assign(
        new Error('نشست CLI محلی Codex فقط روی دستگاه جفت‌شدهٔ همان کاربر قابل اجراست و به سرور منتقل نمی‌شود.'),
        {
          status: 403,
          public: true,
          code: 'local_cli_cannot_run_on_server',
        },
      )
    }

    const prof = profiles.registerProfile({
      ownerId,
      provider: 'codex',
      profileLabel,
      rawSubject,
      executorScope,
      deviceId,
      capabilities: ['code_edit', 'plan', 'review'],
      credentialRef,
      expiresAt,
    })
    authModeByProfile.set(prof.id, { authMode, runnerToken })
    return { ...prof, authMode }
  }

  async function invoke(
    actorUid,
    profileId,
    { runId, stepKey = 'codex_step', prompt, runnerToken = null },
  ) {
    const row = get('SELECT * FROM dev_connection_profiles WHERE id = ?', profileId)
    if (!row || row.provider !== 'codex') notFoundOrDenied()
    if (row.owner_id !== actorUid) {
      policyDenied('پروفایل Codex متعلق به کاربر دیگری است.')
    }
    if (row.health === 'revoked') {
      throw Object.assign(new Error('این پروفایل Codex لغو شده است.'), {
        status: 409,
        public: true,
        code: 'account_revoked',
      })
    }
    if (row.expires_at && row.expires_at <= now()) {
      throw Object.assign(new Error('اعتبار حساب Codex منقضی شده است.'), {
        status: 409,
        public: true,
        code: 'credential_expired',
      })
    }

    const meta = authModeByProfile.get(profileId) || { authMode: 'official_api_key', runnerToken: null }
    if (!ALLOWED_CODEX_AUTH_MODES.has(meta.authMode)) {
      throw Object.assign(new Error('روش احراز هویت Codex مجاز نیست.'), {
        status: 403,
        public: true,
        code: 'unauthorized_codex_auth_method',
      })
    }

    // If bound to a personal device runner, verify live runner heartbeat & ownership before invoking:
    if (row.executor_scope === 'paired_device') {
      if (!runnerRegistry) {
        throw Object.assign(new Error('ثبت‌کنندهٔ عامل دستگاه فعال نیست.'), {
          status: 503,
          public: true,
          code: 'runner_registry_unavailable',
        })
      }
      const tok = runnerToken || meta.runnerToken
      const verifiedRunner = runnerRegistry.authorizeTaskClaim({
        runnerToken: tok,
        requiredCapabilities: ['git'],
      })
      if (row.device_id && verifiedRunner.id !== row.device_id) {
        policyDenied('پروفایل Codex به دستگاه دیگری مقید است.')
      }
    }

    if (typeof transportFn !== 'function') {
      throw Object.assign(new Error('مسیر ارتباطی Codex پیکربندی نشده است.'), {
        status: 503,
        public: true,
        code: 'codex_transport_unavailable',
      })
    }

    const callId = `cdx_${randomUUID().replace(/-/g, '')}`
    let hold = null
    if (usageLedger && runId) {
      hold = usageLedger.reserve({
        ownerId: actorUid,
        runId,
        stepKey,
        callId,
        provider: 'codex',
        accountId: profileId,
        amounts: { usd_nano: 5_000_000, model_calls: 1, cpu_seconds: 5 },
      })
    }

    try {
      const res = await transportFn({
        profileId,
        ownerId: actorUid,
        authMode: meta.authMode,
        executorScope: row.executor_scope,
        deviceId: row.device_id,
        prompt,
      })

      const usdNano = Number(res?.usdNano ?? 1_200_000)
      if (hold && usageLedger) {
        usageLedger.settle({
          ownerId: actorUid,
          holdId: hold.id,
          actual: {
            usd_nano: usdNano,
            model_calls: 1,
            cpu_seconds: Number(res?.cpuSeconds ?? 2),
          },
          providerReceipt: res?.receiptId || callId,
        })
      }

      return {
        provider: 'codex',
        profileId,
        authMode: meta.authMode,
        executorScope: row.executor_scope,
        patch: res?.patch || '',
        text: res?.text || '',
        tokensIn: Number(res?.tokensIn || 0),
        tokensOut: Number(res?.tokensOut || 0),
        usdNano,
      }
    } catch (err) {
      if (hold && usageLedger) {
        if (err?.definiteRejection) {
          usageLedger.release({ ownerId: actorUid, holdId: hold.id, note: 'codex_definite_rejection' })
        } else {
          usageLedger.markUnknown({ ownerId: actorUid, holdId: hold.id, note: String(err?.message || err) })
        }
      }
      throw Object.assign(
        new Error(`ارتباط با Codex قطع یا متوقف شد (${err?.message || err})؛ بدون تغییر خاموش حساب، کار متوقف ماند.`),
        {
          status: err?.status || 503,
          public: true,
          code: err?.code || 'codex_disconnected',
          retryable: Boolean(err?.retryable),
        },
      )
    }
  }

  return {
    registerCodexProfile,
    invoke,
  }
}
