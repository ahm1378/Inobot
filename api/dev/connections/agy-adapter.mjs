// Per-User Multi-Profile Server Antigravity Adapter (T037 · FR06, FR07 · A03, A09).
//
// Implements the full adapter lifecycle from contracts/accounts-git.md §آداپتورها:
//   discover, beginLogin, checkIdentity, probeCapability, reserve, invoke, observe, cancel, usage, revoke
//
// Invariants:
//   1. Each `(ownerId, profileId)` receives its own isolated OS/CLI `HOME` directory
//      (`<profilesRoot>/<ownerHash>/<profileId>`) with mode `0700` — ZERO shared HOME across users
//      and ZERO mixing between two profiles (`personal` vs `work`) of the same user!
//   2. Respects per-profile concurrency ceiling (`maxConcurrent = 1` per operations.md §1):
//      when a profile slot is already executing an active request, `reserve()` returns
//      `{ status: 'busy', queued: true, queuePosition }` rather than failing or silently falling
//      back to another profile or another user's account!

import { mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { notFoundOrDenied, policyDenied } from '../policy/acl.mjs'

function sha256Hex(str) {
  return createHash('sha256').update(String(str)).digest('hex')
}

export function createServerAntigravityAdapter(
  store,
  {
    profiles,
    broker,
    profilesRootDir = join(process.env.DATA_DIR || '.data', 'agy-isolated-homes'),
    rpcTransport = null, // async ({ ownerId, profileId, isolatedHome, opaqueSubject, op, payload, signal }) => result
    maxConcurrentPerProfile = 1,
    now = Date.now,
  } = {},
) {
  const { get } = store
  const rootDir = resolve(profilesRootDir)
  mkdirSync(rootDir, { recursive: true, mode: 0o700 })

  // Per-profile active leases & FIFO wait queue:
  const activeLeases = new Map() // profileId -> Map<reservationId, { ownerId, runId, startedAt, abortController }>
  const waitQueues = new Map() // profileId -> Array<{ reservationId, ownerId, runId, enqueuedAt }>
  const usageCounters = new Map() // profileId -> { calls: number, tokensIn: number, tokensOut: number }

  function isolatedHomeFor(ownerId, profileId) {
    const ownerHash = sha256Hex(`agy-home:${ownerId}`).slice(0, 24)
    const dir = join(rootDir, ownerHash, profileId)
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    return dir
  }

  function getOwnedProfileRow(actorUid, profileId) {
    const row = get('SELECT * FROM dev_connection_profiles WHERE id = ?', profileId)
    if (!row || row.provider !== 'antigravity') notFoundOrDenied()
    if (row.owner_id !== actorUid) {
      policyDenied('پروفایل Antigravity متعلق به کاربر دیگری است.')
    }
    if (row.health === 'revoked') {
      throw Object.assign(new Error('این پروفایل Antigravity لغو شده است.'), {
        status: 409,
        public: true,
        code: 'account_revoked',
      })
    }
    return row
  }

  async function discover(actorUid) {
    const list = profiles
      .listProfiles(actorUid)
      .filter(p => p.provider === 'antigravity')
      .map(p => ({
        ...p,
        isolatedHome: isolatedHomeFor(actorUid, p.id),
        activeCount: activeLeases.get(p.id)?.size || 0,
        queuedCount: waitQueues.get(p.id)?.length || 0,
      }))
    return { provider: 'antigravity', profiles: list }
  }

  function beginLogin({ ownerId, profileLabel = 'Antigravity سرور', scopes = ['code_edit', 'plan', 'review'] }) {
    return broker.beginLogin({
      ownerId,
      provider: 'antigravity',
      executorScope: 'server',
      profileLabel,
      scopes,
      authorizeBaseUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
    })
  }

  async function checkIdentity(actorUid, profileId) {
    const row = getOwnedProfileRow(actorUid, profileId)
    const home = isolatedHomeFor(actorUid, profileId)
    if (rpcTransport) {
      const res = await rpcTransport({
        ownerId: actorUid,
        profileId,
        isolatedHome: home,
        opaqueSubject: row.opaque_subject,
        op: 'identity',
      })
      return {
        authenticated: Boolean(res?.authenticated && res?.opaqueSubject),
        opaqueSubject: res?.opaqueSubject || row.opaque_subject,
        scopes: res?.scopes || JSON.parse(row.scopes_json || '[]'),
        isolatedHome: home,
      }
    }
    return {
      authenticated: Boolean(row.authenticated && row.opaque_subject),
      opaqueSubject: row.opaque_subject,
      scopes: JSON.parse(row.scopes_json || '[]'),
      isolatedHome: home,
    }
  }

  async function probeCapability(actorUid, profileId) {
    const row = getOwnedProfileRow(actorUid, profileId)
    const home = isolatedHomeFor(actorUid, profileId)
    const active = activeLeases.get(profileId)?.size || 0
    const busy = active >= maxConcurrentPerProfile
    if (rpcTransport) {
      const res = await rpcTransport({
        ownerId: actorUid,
        profileId,
        isolatedHome: home,
        opaqueSubject: row.opaque_subject,
        op: 'capabilities',
      })
      return {
        socketUp: res?.socketUp !== false,
        busy: busy || Boolean(res?.busy),
        textOnly: Boolean(res?.textOnly),
        agentToolsSupported: res?.agentToolsSupported !== false,
        capabilities: res?.capabilities || ['code_edit', 'plan', 'review'],
      }
    }
    return {
      socketUp: Boolean(row.socket_up),
      busy,
      textOnly: false,
      agentToolsSupported: true,
      capabilities: JSON.parse(row.capabilities_json || '["code_edit","plan","review"]'),
    }
  }

  function reserve(actorUid, profileId, { runId }) {
    const row = getOwnedProfileRow(actorUid, profileId)
    const idCheck = Boolean(row.authenticated && row.opaque_subject && row.health !== 'revoked')
    if (!idCheck) {
      throw Object.assign(new Error('ورود این پروفایل Antigravity تأیید نشده است.'), {
        status: 409,
        public: true,
        code: 'auth_required',
      })
    }

    let slotMap = activeLeases.get(profileId)
    if (!slotMap) {
      slotMap = new Map()
      activeLeases.set(profileId, slotMap)
    }

    const reservationId = `agyr_${randomUUID().replace(/-/g, '')}`
    if (slotMap.size >= maxConcurrentPerProfile) {
      let q = waitQueues.get(profileId)
      if (!q) {
        q = []
        waitQueues.set(profileId, q)
      }
      q.push({ reservationId, ownerId: actorUid, runId, enqueuedAt: now() })
      return {
        status: 'busy',
        queued: true,
        reservationId,
        profileId,
        queuePosition: q.length,
        messageFa: `حسابت مشغوله. کار در صف همین پروفایل قرار گرفت (نوبت ${q.length}).`,
      }
    }

    slotMap.set(reservationId, {
      ownerId: actorUid,
      runId,
      startedAt: now(),
      abortController: new AbortController(),
    })
    return {
      status: 'reserved',
      queued: false,
      reservationId,
      profileId,
      isolatedHome: isolatedHomeFor(actorUid, profileId),
      opaqueSubject: row.opaque_subject,
    }
  }

  function releaseReservation(profileId, reservationId) {
    const slotMap = activeLeases.get(profileId)
    slotMap?.delete(reservationId)
    const q = waitQueues.get(profileId)
    if (q) {
      const idx = q.findIndex(item => item.reservationId === reservationId)
      if (idx !== -1) q.splice(idx, 1)
    }
  }

  async function invoke(actorUid, profileId, { reservationId, prompt, phase = 'work' }) {
    const row = getOwnedProfileRow(actorUid, profileId)
    const slotMap = activeLeases.get(profileId)
    const lease = slotMap?.get(reservationId)
    if (!lease || lease.ownerId !== actorUid) {
      throw Object.assign(new Error('رزرو فعال برای این پروفایل وجود ندارد.'), {
        status: 409,
        public: true,
        code: 'missing_profile_reservation',
      })
    }

    const home = isolatedHomeFor(actorUid, profileId)
    if (!rpcTransport) {
      throw Object.assign(new Error('سرویس سروری Antigravity در دسترس نیست.'), {
        status: 503,
        public: true,
        code: 'provider_unavailable',
        retryable: true,
      })
    }

    try {
      const out = await rpcTransport({
        ownerId: actorUid,
        profileId,
        isolatedHome: home,
        opaqueSubject: row.opaque_subject,
        op: 'invoke',
        payload: { prompt, phase, runId: lease.runId },
        signal: lease.abortController.signal,
      })
      const cur = usageCounters.get(profileId) || { calls: 0, tokensIn: 0, tokensOut: 0 }
      cur.calls += 1
      cur.tokensIn += Number(out?.tokensIn || 0)
      cur.tokensOut += Number(out?.tokensOut || 0)
      usageCounters.set(profileId, cur)
      return {
        ...out,
        profileId,
        opaqueSubject: row.opaque_subject,
        isolatedHome: home,
      }
    } finally {
      releaseReservation(profileId, reservationId)
    }
  }

  function observe(actorUid, profileId) {
    const row = getOwnedProfileRow(actorUid, profileId)
    return {
      profileId: row.id,
      activeCount: activeLeases.get(profileId)?.size || 0,
      queuedCount: waitQueues.get(profileId)?.length || 0,
      health: row.health,
    }
  }

  function cancel(actorUid, profileId, reservationId) {
    getOwnedProfileRow(actorUid, profileId)
    const lease = activeLeases.get(profileId)?.get(reservationId)
    if (lease && lease.ownerId === actorUid) {
      lease.abortController.abort()
    }
    releaseReservation(profileId, reservationId)
    return { cancelled: true, reservationId }
  }

  function usage(actorUid, profileId) {
    const row = getOwnedProfileRow(actorUid, profileId)
    const u = usageCounters.get(profileId) || { calls: 0, tokensIn: 0, tokensOut: 0 }
    return {
      profileId: row.id,
      opaqueSubject: row.opaque_subject,
      calls: u.calls,
      tokensIn: u.tokensIn,
      tokensOut: u.tokensOut,
      equivalentUsdStatus: 'unknown_subscription_quota',
    }
  }

  function revoke(actorUid, profileId, reason = 'قطع اتصال پروفایل Antigravity') {
    const row = getOwnedProfileRow(actorUid, profileId)
    const slotMap = activeLeases.get(profileId)
    if (slotMap) {
      for (const [, l] of slotMap) l.abortController.abort()
      slotMap.clear()
    }
    waitQueues.delete(profileId)
    if (row.credential_ref) {
      try {
        broker?.revokeVaultCredential(actorUid, row.credential_ref)
      } catch {}
    }
    return profiles.revokeProfile(actorUid, profileId, reason)
  }

  return {
    discover,
    beginLogin,
    checkIdentity,
    probeCapability,
    reserve,
    releaseReservation,
    invoke,
    observe,
    cancel,
    usage,
    revoke,
    isolatedHomeFor,
  }
}
