import { normalizeWithSpanMap } from './normalize.mjs'

/**
 * Unknown Software Discovery, Lookalike Domain Disambiguator & Private-Login Capability Verifier
 * (`T038`, `contracts/evidence.md`).
 */
export function evaluateUnknownServiceDiscovery({
  uid,
  rawAppName,
  candidateDomains = [],
  privateLoginReceipt = null,
  requiredCapability = 'read',
  hasPrivateTaint = false,
}) {
  const cleanApp = normalizeWithSpanMap(String(rawAppName || ''))
    .canonical.replace(/https?:\/\/\S+/giu, '')
    .trim()
    .slice(0, 64)

  if (!cleanApp) {
    return {
      status: 'missing_app_name',
      questionFa: 'نام برنامه یا نشانی ورودش رو بگو تا وضعیت اتصالش رو بررسی کنم.',
    }
  }

  // 1. If a private login receipt was returned, verify owner binding, authentication, and required capability!
  if (privateLoginReceipt && typeof privateLoginReceipt === 'object') {
    if (privateLoginReceipt.uid !== uid) {
      return {
        status: 'owner_mismatch_blocked',
        verified: false,
        messageFa: 'نشست ورود متعلق به این حساب نیست و رد شد.',
      }
    }
    if (privateLoginReceipt.authenticated !== true) {
      return {
        status: 'login_incomplete',
        verified: false,
        messageFa: `ورود خصوصی به «${privateLoginReceipt.domain || cleanApp}» هنوز کامل نشده است.`,
      }
    }
    const caps = Array.isArray(privateLoginReceipt.capabilities) ? privateLoginReceipt.capabilities : []
    if (requiredCapability && !caps.includes(requiredCapability)) {
      return {
        status: 'insufficient_account_capability',
        verified: false,
        domain: privateLoginReceipt.domain,
        messageFa: `ورود به «${privateLoginReceipt.domain || cleanApp}» انجام شد، ولی این حساب مجوز «${requiredCapability}» را ندارد (به معنی خالی بودن داده‌ها نیست).`,
      }
    }
    return {
      status: 'verified_ready',
      verified: true,
      domain: privateLoginReceipt.domain,
      capabilities: caps,
      messageFa: `اتصال خصوصی به «${privateLoginReceipt.domain || cleanApp}» با مجوز «${requiredCapability}» تأیید شد.`,
    }
  }

  // 2. Exfiltration guard: never send unfamiliar internal names to public search after reading private user data!
  if (hasPrivateTaint) {
    return {
      status: 'blocked_private_taint',
      verified: false,
      questionFa: `چون دادهٔ خصوصی در این نوبت خوانده شده، نام «${cleanApp}» به جست‌وجوی عمومی ارسال نشد. اگر نشانی مستقیم برنامه را داری همین‌جا بفرست.`,
    }
  }

  // 3. Two or more similar/lookalike domains -> never guess a login URL; ask user to confirm exact domain!
  const validCandidates = (candidateDomains || []).filter(c => c?.domain && /^[\w.-]+\.[a-z]{2,}$/i.test(c.domain))
  if (validCandidates.length >= 2) {
    return {
      status: 'disambiguate_domain',
      verified: false,
      candidates: validCandidates.slice(0, 4),
      questionFa: `برای «${cleanApp}» چند دامنهٔ مشابه دیده شد (${validCandidates.slice(0, 2).map(c => c.domain).join(' و ')}). کدام دامنهٔ اصلی است تا ورود خصوصی فقط روی همان باز شود؟`,
    }
  }

  if (validCandidates.length === 1) {
    return {
      status: 'awaiting_private_login',
      verified: false,
      domain: validCandidates[0].domain,
      questionFa: `دامنهٔ «${validCandidates[0].domain}» شناسایی شد. ورود خصوصی توسط خودت در مرورگر امن باز شود؟`,
    }
  }

  return {
    status: 'no_verified_connector',
    verified: false,
    questionFa: `اتصال آماده برای «${cleanApp}» پیدا نشد. نشانی HTTPS ورود را داری یا در مرورگر همراه بازش کنیم؟`,
  }
}
