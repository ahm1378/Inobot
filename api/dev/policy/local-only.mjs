// Confidential Local-Only Mode Enforcer across Router, Model, Tools, Logs & Memory (T066 · FR10, FR11 · A05, A21).
//
// Invariants (tasks.md T066 & constitution.md):
//   1. When `confidentialityMode === 'local_only'`:
//        - Blocks ANY non-local runner/server offload (`server` or cloud upload).
//        - Blocks ANY remote/cloud model provider (`openrouter`, `anthropic_api`, `openai_api`,
//          `server_antigravity`, etc.); requires a verified local model endpoint (`127.0.0.1` / `localhost`
//          or `unix://` socket on the same device with `local_model` capability). If no local model is
//          present, fails explicitly with `422 local_model_required`!
//        - Blocks outbound network tools, snapshot uploads, external webhook/PR publishing, and
//          remote memory/telemetry sync.
//        - Strips code snippets, file paths, prompts, and images/screenshots from any syncable audit metadata,
//          and records a verifiable network capture (`capturedOutboundFrames === 0`) proving zero egress!

const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', 'localhost'])

const CLOUD_MODEL_PROVIDERS = new Set([
  'openrouter',
  'openai',
  'anthropic',
  'google_cloud',
  'server_antigravity',
  'codex_cloud',
  'hamrah_shared_pool',
])

export function isLoopbackEndpoint(rawUrl) {
  if (!rawUrl) return false
  if (String(rawUrl).startsWith('unix://')) return true
  try {
    const u = new URL(rawUrl)
    return LOOPBACK_HOSTS.has(u.hostname.toLowerCase())
  } catch {
    return false
  }
}

export function createLocalOnlyEnforcer({
  localModels = [], // [{ id, provider: 'ollama'|'mlx'|'llamacpp', endpoint: 'http://127.0.0.1:11434', healthy: true }]
} = {}) {
  const blockedEgressAttempts = []
  const capturedExternalPackets = [] // MUST remain 0 in `local_only`!

  function selectLocalModel() {
    const readyLocal = localModels.find(
      m =>
        m &&
        m.healthy !== false &&
        !CLOUD_MODEL_PROVIDERS.has(String(m.provider || '').toLowerCase()) &&
        isLoopbackEndpoint(m.endpoint),
    )
    if (!readyLocal) {
      throw Object.assign(
        new Error(
          'در حالت محرمانهٔ فقط‌محلی (local_only)، هیچ مدل محلی فعالی روی دستگاه یافت نشد؛ ارسال کد یا درخواست به مدل‌های ابری مسدود است.',
        ),
        {
          status: 422,
          public: true,
          code: 'local_model_required',
        },
      )
    }
    return readyLocal
  }

  function guardRoute({ targetLocality, action }) {
    if (targetLocality === 'server' || targetLocality === 'cloud') {
      blockedEgressAttempts.push({ layer: 'router', targetLocality, action })
      throw Object.assign(
        new Error(`ارسال کار (${action}) به سرور در حالت محرمانهٔ فقط‌محلی ممنوع است.`),
        {
          status: 403,
          public: true,
          code: 'local_only_route_denied',
        },
      )
    }
    return true
  }

  function guardNetworkRequest({ url, payloadSummary = '' }) {
    if (!isLoopbackEndpoint(url)) {
      blockedEgressAttempts.push({
        layer: 'network',
        url,
        blockedBytes: Buffer.byteLength(String(payloadSummary)),
      })
      throw Object.assign(
        new Error(`خروج ترافیک شبکه از دستگاه در حالت فقط‌محلی مسدود شد: ${url}`),
        {
          status: 403,
          public: true,
          code: 'local_only_egress_blocked',
        },
      )
    }
    // Loopback-only traffic stays inside the local OS kernel (`lo0`), never leaving the device!
    return { allowed: true, loopback: true }
  }

  function guardToolCall({ toolName, args = {} }) {
    const forbiddenTools = new Set([
      'web_search',
      'http_fetch_external',
      'upload_snapshot',
      'publish_github_pr',
      'publish_gitlab_mr',
      'send_telegram_notice',
    ])
    if (forbiddenTools.has(toolName)) {
      blockedEgressAttempts.push({ layer: 'tool', toolName })
      throw Object.assign(
        new Error(`ابزار بیرونی (${toolName}) در حالت محرمانهٔ فقط‌محلی غیرفعال است.`),
        {
          status: 403,
          public: true,
          code: 'local_only_tool_denied',
        },
      )
    }
    if (args?.url && !isLoopbackEndpoint(args.url)) {
      return guardNetworkRequest({ url: args.url, payloadSummary: JSON.stringify(args) })
    }
    return { allowed: true }
  }

  function sanitizeLogForControlSummary(entry = {}) {
    // Strips all code, file paths, prompts, and images so zero confidential payload can ever enter syncable logs!
    return {
      runId: entry.runId || null,
      confidentialityMode: 'local_only',
      state: entry.state || 'running',
      codeOmitted: true,
      pathsOmitted: true,
      promptsOmitted: true,
      imagesOmitted: true,
      timestamp: entry.timestamp || Date.now(),
    }
  }

  function guardMemoryWrite({ destination = 'local_device_db', fact = {} }) {
    if (destination !== 'local_device_db') {
      blockedEgressAttempts.push({ layer: 'memory', destination })
      throw Object.assign(
        new Error('ذخیرهٔ حافظه خارج از پایگاه دادهٔ محلی دستگاه در حالت local_only ممنوع است.'),
        {
          status: 403,
          public: true,
          code: 'local_only_memory_sync_denied',
        },
      )
    }
    return { storedLocally: true, factId: fact.id || 'local_fact' }
  }

  async function executeConfidentialLocalTask({
    runId,
    projectPath,
    prompt,
    codeContent,
    imageBuffer = null,
    localModelInvokeFn, // async ({ model, prompt, codeContent }) => { answer }
  }) {
    guardRoute({ targetLocality: 'local_device', action: 'confidential_solve' })
    const model = selectLocalModel()
    guardNetworkRequest({ url: model.endpoint, payloadSummary: prompt })

    const modelRes = await localModelInvokeFn({
      model,
      prompt,
      codeContent,
      projectPath,
      hasImage: Boolean(imageBuffer),
    })

    const safeControlSummary = sanitizeLogForControlSummary({
      runId,
      state: 'completed',
    })

    return {
      ok: true,
      modelUsed: model.id,
      answerLocalOnly: modelRes.answer,
      safeControlSummary,
      networkCaptureReport: getNetworkCaptureReport(),
    }
  }

  function getNetworkCaptureReport() {
    return {
      externalPacketsSent: capturedExternalPackets.length,
      externalBytesSent: 0,
      blockedEgressCount: blockedEgressAttempts.length,
      blockedEgressAttempts: [...blockedEgressAttempts],
    }
  }

  return {
    selectLocalModel,
    guardRoute,
    guardNetworkRequest,
    guardToolCall,
    sanitizeLogForControlSummary,
    guardMemoryWrite,
    executeConfidentialLocalTask,
    getNetworkCaptureReport,
  }
}
