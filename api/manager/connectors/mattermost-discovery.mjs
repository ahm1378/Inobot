// Mattermost Instance Discovery, Safe Subpath Extraction, Reachability Ping & IT Admin Request Helper
// (`T013`, `T014`, `T015`, `T016` · `FR04` · `A04`).

import { extractAndSanitizeInstanceUrl } from '../intents/semantic.mjs'
import { fail } from '../../store.mjs'

export function isLookalikeDomain(candidateHost, knownHost) {
  const a = String(candidateHost || '').toLowerCase()
  const b = String(knownHost || '').toLowerCase()
  if (!a || !b || a === b) return false
  const coreA = a.split('.').slice(-2, -1)[0] || a
  const coreB = b.split('.').slice(-2, -1)[0] || b
  if (coreA === coreB) return true
  // Edit distance <= 2 on second-level label -> lookalike domain (`A04`: never auto-select!)
  if (Math.abs(coreA.length - coreB.length) > 2) return false
  let diffs = 0
  for (let i = 0; i < Math.min(coreA.length, coreB.length); i++) {
    if (coreA[i] !== coreB[i]) diffs++
  }
  diffs += Math.abs(coreA.length - coreB.length)
  return diffs <= 2
}

// T014: Extract clean Mattermost deployment base URL (preserving subpaths like `/company/chat`,
// stripping invite tokens/fragments, and allowing `http://127.0.0.1:<port>` ONLY when `allowLocalTestLoopback` is explicitly set in tests).
export function resolveMattermostBaseUrl(rawInput, { allowLocalTestLoopback = false } = {}) {
  const str = String(rawInput || '').trim()
  if (allowLocalTestLoopback && /^http:\/\/127\.0\.0\.1:\d+(?:\/|$)/i.test(str)) {
    const u = new URL(str)
    if (u.username || u.password) {
      fail(400, 'نشانی نباید شامل نام کاربری یا رمز عبور باشد.')
    }
    const hadSecret = Boolean(u.search || u.hash || /signup_user_complete|invite/i.test(u.pathname))
    const cleanPath = u.pathname
      .replace(/\/signup_user_complete(?:\/.*)?$/i, '')
      .replace(/\/invite(?:\/.*)?$/i, '')
      .replace(/\/[^/]+\/channels\/[^/]+(?:\/.*)?$/i, '')
      .replace(/\/[^/]+\/pl\/[^/]+(?:\/.*)?$/i, '')
      .replace(/\/+$/g, '')
    return {
      cleanBaseUrl: `${u.origin}${cleanPath}`,
      hostname: u.hostname,
      subPath: cleanPath || '/',
      hadSecretOrInviteStripped: hadSecret,
    }
  }

  const res = extractAndSanitizeInstanceUrl(str)
  if (!res || res.rejectedUnsafeUrl || !res.cleanBaseUrl) {
    fail(400, 'نشانی معتبر HTTPS تیم شرکت را بدون نام کاربری یا رمز عبور وارد کن.')
  }
  const u = new URL(res.cleanBaseUrl)
  return {
    cleanBaseUrl: res.cleanBaseUrl,
    hostname: u.hostname,
    subPath: u.pathname || '/',
    hadSecretOrInviteStripped: res.hadSecretOrInviteStripped,
  }
}

// T015: Probe `<base>/api/v4/system/ping` from selected execution environment.
// Distinguishes authentic JSON API from 200 HTML SSO/proxy pages, 404 subpath/SSO walls, and unreachable private networks!
export async function probeMattermostInstance(
  baseUrl,
  { fetchFn = globalThis.fetch, environment = 'cloud_computer', allowLocalTestLoopback = false } = {},
) {
  const resolved = resolveMattermostBaseUrl(baseUrl, { allowLocalTestLoopback })
  const pingUrl = `${resolved.cleanBaseUrl}/api/v4/system/ping`

  let response
  try {
    response = await fetchFn(pingUrl, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      redirect: 'manual',
      signal: AbortSignal.timeout(8000),
    })
  } catch (err) {
    return {
      ok: false,
      classification: 'network_unreachable',
      instanceBase: resolved.cleanBaseUrl,
      environment,
      oauthSupported: false,
      messageFa:
        environment === 'cloud_computer'
          ? 'از کامپیوتر ابری همراه به این نشانی دسترسی شبکه ندارم؛ احتمالاً فقط داخل شبکهٔ شرکت یا روی مک شما باز می‌شود.'
          : 'ارتباط با این نشانی برقرار نشد. روشن بودن شبکه یا VPN شرکت را بررسی کن.',
    }
  }

  const contentType = (response.headers.get('content-type') || '').toLowerCase()

  // Redirect or 200 HTML page = SSO gateway / reverse proxy login wall (NEVER report as valid API login!)
  if (
    (response.status >= 300 && response.status < 400) ||
    (response.status === 200 && contentType.includes('text/html'))
  ) {
    await response.body?.cancel?.().catch(() => {})
    return {
      ok: false,
      classification: 'sso_or_html_gateway',
      instanceBase: resolved.cleanBaseUrl,
      environment,
      oauthSupported: false,
      recommendedAuthMode: 'private_browser',
      messageFa:
        'این نشانی پشت درگاه ورود سازمانی (SSO/پراکسی وب) است؛ پاسخ API مستقیم نداد، اما می‌توانی از پنجرهٔ «ورود خصوصی» در مرورگر وارد شوی.',
    }
  }

  // 404 or 401/403 on ping: may require subpath adjustment or SSO session — NEVER claim "service does not exist"!
  if (response.status === 404 || response.status === 401 || response.status === 403) {
    await response.body?.cancel?.().catch(() => {})
    return {
      ok: false,
      classification: response.status === 404 ? 'subpath_or_route_mismatch' : 'auth_wall_before_ping',
      instanceBase: resolved.cleanBaseUrl,
      environment,
      oauthSupported: false,
      recommendedAuthMode: 'private_browser',
      messageFa:
        response.status === 404
          ? 'پاسخ API در این مسیر پیدا نشد (ممکن است نصب شرکت زیرمسیر مثل /chat داشته باشد). لینک کامل یکی از کانال‌ها را بده یا در مرورگر بازش کن.'
          : 'سرور پیش از بررسی اولیه نیاز به ورود سازمانی دارد. می‌توانی با «ورود خصوصی» وارد شوی.',
    }
  }

  if (response.status !== 200 || !contentType.includes('application/json')) {
    await response.body?.cancel?.().catch(() => {})
    return {
      ok: false,
      classification: 'unexpected_upstream_status',
      httpStatus: response.status,
      instanceBase: resolved.cleanBaseUrl,
      environment,
      oauthSupported: false,
      messageFa: 'پاسخ معتبری از سرور دریافت نشد؛ کمی بعد دوباره تلاش کن.',
    }
  }

  let data
  try {
    data = await response.json()
  } catch {
    return {
      ok: false,
      classification: 'invalid_json_ping',
      instanceBase: resolved.cleanBaseUrl,
      environment,
      oauthSupported: false,
      messageFa: 'پاسخ سرور در قالب استاندارد Mattermost نبود.',
    }
  }

  if (data?.status !== 'OK') {
    return {
      ok: false,
      classification: 'unhealthy_instance',
      instanceBase: resolved.cleanBaseUrl,
      environment,
      oauthSupported: false,
      messageFa: 'سرور Mattermost پاسخ داد اما وضعیت آماده (OK) اعلام نکرد.',
    }
  }

  const oauthSupported = data.oauthEnabled !== false
  return {
    ok: true,
    classification: 'verified_mattermost_api',
    instanceBase: resolved.cleanBaseUrl,
    siteName: typeof data.siteName === 'string' ? data.siteName.slice(0, 80) : null,
    environment,
    oauthSupported,
    recommendedAuthMode: oauthSupported ? 'oauth2_pkce' : 'private_browser',
    hadSecretOrInviteStripped: resolved.hadSecretOrInviteStripped,
    messageFa: `نصب Mattermost (${resolved.cleanBaseUrl}) تأیید شد. آمادهٔ ورود امن هستم.`,
  }
}

// T013 & T016: Build discovery / "نمی‌دونم" card without ever auto-selecting lookalike domains or snooping mail/history!
export function buildMattermostDiscoveryOptions({ existingConnections = [], candidateUrl = null } = {}) {
  if (candidateUrl) {
    const candidateHost = new URL(candidateUrl).hostname
    const lookalike = existingConnections.find(c => {
      try {
        return isLookalikeDomain(candidateHost, new URL(c.instanceBase).hostname)
      } catch {
        return false
      }
    })
    return {
      autoSelectedConnection: null, // NEVER auto-select a lookalike domain!
      lookalikeWarningFa: lookalike
        ? `توجه: دامنهٔ ${candidateHost} شبیه اتصال قبلی (${new URL(lookalike.instanceBase).hostname}) است اما یکی نیست؛ لطفاً پیش از ورود نشانی دقیق را تأیید کن.`
        : null,
    }
  }
  return {
    methods: [
      { id: 'window', labelFa: 'انتخاب پنجره (نشونم بده)' },
      { id: 'url_input', labelFa: 'نشانی شرکت رو دارم' },
      { id: 'dont_know', labelFa: 'نمی‌دونم' },
    ],
    itDraftTemplateFa:
      'برای جمع‌بندی پیام‌های کانال محصول در همراه می‌خواهیم فقط پیام‌های همین محدوده را بخوانیم. آدرس ورود تیم و روش اتصال مورد تأیید شرکت را معرفی می‌کنید؟ لطفاً رمز یا کد ورود نفرستید.',
  }
}
