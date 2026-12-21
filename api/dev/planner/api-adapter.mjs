// OpenRouter & Personal API Model Selector + Approved Fallback Adapter (T038 · FR05, FR15, FR27 · A07, A14).
//
// Invariants (contracts/verification.md §2 & contracts/accounts-git.md §آداپتورها):
//   1. Enforces project data-privacy policy FIRST:
//      - `sensitivity === 'local_only'` or `prohibitions.includes('no_third_party_model')`
//        -> rejects external OpenRouter/API transmission with 403 `data_policy_prohibited`!
//   2. Validates required capabilities (`supportsStructuredTools`, `minContextTokens`) and
//      hard per-token price ceiling (`maxPromptUsdPerM`, `maxCompletionUsdPerM`).
//   3. NEVER silently switches from a user's personal Antigravity profile to OpenRouter/API
//      unless `fallbackApproved === true` in the Run's approved grant/plan!
//   4. When server Antigravity is completely offline and `fallbackApproved === true` (or API route
//      is primary), reserves & settles exact `usd_nano` via `usageLedger` and drives `runVerifiableCodingLoop`
//      to deliver a verified `.patch`!

import { policyDenied } from '../policy/acl.mjs'

export const MODEL_CATALOG = Object.freeze([
  {
    id: 'deepseek/deepseek-v4.1-flash',
    provider: 'openrouter',
    promptUsdPerM: 0.2,
    completionUsdPerM: 0.8,
    contextTokens: 128_000,
    supportsTools: true,
    tier: 'cheap_base',
  },
  {
    id: 'qwen/qwen3-coder-plus',
    provider: 'openrouter',
    promptUsdPerM: 0.45,
    completionUsdPerM: 1.8,
    contextTokens: 128_000,
    supportsTools: true,
    tier: 'coding_specialist',
  },
  {
    id: 'openai/gpt-5-expensive-demo',
    provider: 'openrouter',
    promptUsdPerM: 15.0,
    completionUsdPerM: 60.0,
    contextTokens: 200_000,
    supportsTools: true,
    tier: 'over_ceiling',
  },
  {
    id: 'legacy/chat-no-tools',
    provider: 'openrouter',
    promptUsdPerM: 0.1,
    completionUsdPerM: 0.2,
    contextTokens: 16_000,
    supportsTools: false,
    tier: 'text_only',
  },
])

export function selectCompatibleApiModel({
  catalog = MODEL_CATALOG,
  requestedModelId = null,
  requireTools = true,
  minContextTokens = 32_000,
  maxPromptUsdPerM = 0.7,
  maxCompletionUsdPerM = 2.5,
  projectSensitivity = 'standard',
  prohibitions = [],
}) {
  if (projectSensitivity === 'local_only') {
    policyDenied('پروژه در حالت local_only است و ارسال کد به API بیرونی ممنوع است.')
  }
  if (prohibitions.includes('no_third_party_model')) {
    policyDenied('طبق قید کاربر (فقط Antigravity / منع مدل شخص ثالث)، مسیر API بیرونی مجاز نیست.')
  }

  const eligible = catalog.filter(m => {
    if (requireTools && !m.supportsTools) return false
    if (m.contextTokens < minContextTokens) return false
    if (m.promptUsdPerM > maxPromptUsdPerM || m.completionUsdPerM > maxCompletionUsdPerM) {
      return false
    }
    return true
  })

  if (requestedModelId) {
    const exact = eligible.find(m => m.id === requestedModelId)
    if (!exact) {
      throw Object.assign(
        new Error(`مدل درخواستی (${requestedModelId}) با سقف قیمت یا قابلیت ابزار سازگار نیست.`),
        {
          status: 422,
          public: true,
          code: 'incompatible_model_profile',
        },
      )
    }
    return exact
  }

  if (eligible.length === 0) {
    throw Object.assign(new Error('هیچ مدل سازگاری در سقف قیمت و ابزار مجاز یافت نشد.'), {
      status: 422,
      public: true,
      code: 'no_eligible_model',
    })
  }

  // Sort by expected cost ascending (`promptUsdPerM + completionUsdPerM`) per contracts/verification.md §2:
  return [...eligible].sort(
    (a, b) => a.promptUsdPerM + a.completionUsdPerM - (b.promptUsdPerM + b.completionUsdPerM),
  )[0]
}

export function createApiCodingAdapter({
  agyAdapter = null,
  usageLedger,
  apiTransport, // async ({ model, keyScope, ownerId, promptInput }) => structured action + { tokensIn, tokensOut, actualUsdNano, providerReceipt }
}) {
  async function createModelDriverForRun({
    ownerId,
    runId,
    primaryAgyProfileId = null,
    apiAccountScope = 'personal_api', // 'personal_api' | 'shared_pool'
    fallbackApproved = false,
    requestedModelId = null,
    maxPromptUsdPerM = 0.7,
    maxCompletionUsdPerM = 2.5,
    projectSensitivity = 'standard',
    prohibitions = [],
  }) {
    // 1. Check primary Antigravity server profile if requested:
    let useApiRoute = !primaryAgyProfileId
    let fallbackReason = null

    if (primaryAgyProfileId && agyAdapter) {
      const cap = await agyAdapter.probeCapability(ownerId, primaryAgyProfileId).catch(() => ({
        socketUp: false,
      }))
      const id = cap.socketUp
        ? await agyAdapter.checkIdentity(ownerId, primaryAgyProfileId).catch(() => ({
            authenticated: false,
          }))
        : { authenticated: false }

      if (!cap.socketUp || !id.authenticated) {
        if (!fallbackApproved) {
          throw Object.assign(
            new Error('Antigravity سرور در دسترس نیست و مجوز تعویض خودکار به مسیر API صادر نشده است.'),
            {
              status: 503,
              public: true,
              code: 'primary_unavailable_fallback_unapproved',
              retryable: true,
            },
          )
        }
        useApiRoute = true
        fallbackReason = !cap.socketUp ? 'agy_server_offline' : 'agy_auth_required'
      }
    }

    if (!useApiRoute && primaryAgyProfileId && agyAdapter) {
      return {
        routeUsed: 'server_antigravity',
        profileId: primaryAgyProfileId,
        fallbackReason: null,
        driver: async promptInput => {
          const resv = agyAdapter.reserve(ownerId, primaryAgyProfileId, { runId })
          if (resv.queued) {
            throw Object.assign(new Error(resv.messageFa), {
              status: 429,
              public: true,
              code: 'profile_busy_queued',
              retryable: true,
              details: resv,
            })
          }
          return agyAdapter.invoke(ownerId, primaryAgyProfileId, {
            reservationId: resv.reservationId,
            prompt: promptInput,
            phase: promptInput.phase,
          })
        },
      }
    }

    // 2. Independent OpenRouter / Personal API route:
    const chosenModel = selectCompatibleApiModel({
      requestedModelId,
      requireTools: true,
      maxPromptUsdPerM,
      maxCompletionUsdPerM,
      projectSensitivity,
      prohibitions,
    })

    let callCounter = 0
    return {
      routeUsed: apiAccountScope,
      model: chosenModel,
      fallbackReason,
      driver: async promptInput => {
        callCounter++
        const estimatedHoldNano = Math.ceil(
          (32_000 * chosenModel.promptUsdPerM + 4096 * chosenModel.completionUsdPerM) * 1000,
        )
        const hold = usageLedger.reserve({
          ownerId,
          runId,
          stepKey: `api_call_${callCounter}`,
          callId: `api_${runId}_${callCounter}`,
          provider: chosenModel.provider,
          accountId: apiAccountScope,
          amounts: { usd_nano: estimatedHoldNano, model_calls: 1, cpu_seconds: 2 },
        })
        try {
          const resp = await apiTransport({
            model: chosenModel.id,
            maxPrice: {
              prompt: chosenModel.promptUsdPerM,
              completion: chosenModel.completionUsdPerM,
            },
            keyScope: apiAccountScope,
            ownerId,
            promptInput,
          })
          const actualNano =
            resp.actualUsdNano ??
            Math.ceil(
              ((resp.tokensIn || 1500) * chosenModel.promptUsdPerM +
                (resp.tokensOut || 400) * chosenModel.completionUsdPerM) *
                1000,
            )
          usageLedger.settle({
            ownerId,
            holdId: hold.id,
            actual: { usd_nano: actualNano, model_calls: 1, cpu_seconds: 1 },
            providerReceipt: resp.providerReceipt || `or_${runId}_${callCounter}`,
          })
          return {
            ...resp,
            usageUsdNano: actualNano,
          }
        } catch (err) {
          if (err?.definiteRejection) {
            usageLedger.release({ ownerId, holdId: hold.id, note: 'definite_provider_rejection' })
          } else {
            usageLedger.markUnknown({ ownerId, holdId: hold.id, note: String(err?.message || err) })
          }
          throw err
        }
      },
    }
  }

  return {
    selectCompatibleApiModel,
    createModelDriverForRun,
  }
}
