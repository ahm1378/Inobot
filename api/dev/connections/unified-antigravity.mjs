// Unified Local-Device & Server Antigravity Multi-Profile Router (T069 · FR05, FR06, FR08 · A09, A23).
//
// Invariants (tasks.md T069 & platform-matrix.md):
//   1. A user can hold multiple Antigravity profiles simultaneously:
//        - `personal` on Mac (`executorScope: 'paired_device'`, `deviceId: macId`, `opaqueSubject: sub_personal`)
//        - `work` on the SAME Mac (`executorScope: 'paired_device'`, `deviceId: macId`, `opaqueSubject: sub_work`)
//        - `server` profile on Hamrah Server (`executorScope: 'server'`, `opaqueSubject: sub_server`)
//   2. Each profile keeps an independent `profileLabel`, `opaqueSubject`, `health`, and transport target!
//      Mac profile readiness is NEVER extrapolated to Server readiness, and `personal` vs `work` on the
//      same Mac dispatch strictly with their explicit profile moniker (`AGY_ACCOUNT` / `isolatedHome`)!

import { notFoundOrDenied, policyDenied } from '../policy/acl.mjs'
import { fail } from '../../store.mjs'

export function createUnifiedAntigravityRouter(
  store,
  {
    profiles,
    serverAgyAdapter, // from T037 (`createServerAntigravityAdapter`)
    runnerRegistry = null,
    localDeviceTransport = null, // async ({ deviceId, agyAccountName, opaqueSubject, prompt }) => { text, handledBy }
  } = {},
) {
  const { get } = store
  const localAccountMonikerByProfile = new Map() // profileId -> { agyAccountName, runnerToken }

  function registerAntigravityEndpoint({
    ownerId,
    profileLabel, // e.g. 'personal', 'work', 'server-main'
    agyAccountName = null, // CLI account selector on device (`AGY_ACCOUNT=<name>`)
    rawSubject,
    locality = 'server', // 'server' | 'paired_device'
    deviceId = null,
    runnerToken = null,
    expiresAt = null,
  }) {
    if (!ownerId || !profileLabel || !rawSubject) {
      fail(400, 'نام پروفایل، مالک و شناسهٔ حساب Antigravity الزامی است.')
    }
    if (locality === 'paired_device' && !deviceId) {
      fail(400, 'پروفایل محلی Antigravity باید به شناسهٔ دستگاه جفت‌شده مقید باشد.')
    }

    const registered = profiles.registerProfile({
      ownerId,
      provider: 'antigravity',
      profileLabel,
      rawSubject,
      executorScope: locality,
      deviceId: locality === 'paired_device' ? deviceId : null,
      capabilities: ['code_edit', 'plan', 'review'],
      expiresAt,
    })

    if (locality === 'paired_device') {
      localAccountMonikerByProfile.set(registered.id, {
        agyAccountName: agyAccountName || profileLabel,
        runnerToken,
      })
    }

    return {
      ...registered,
      agyAccountName: locality === 'paired_device' ? agyAccountName || profileLabel : null,
    }
  }

  function listUnifiedEndpoints(actorUid) {
    return profiles
      .listProfiles(actorUid)
      .filter(p => p.provider === 'antigravity')
      .map(p => ({
        profileId: p.id,
        profileLabel: p.profileLabel,
        opaqueSubject: p.opaqueSubject,
        locality: p.executorScope,
        deviceId: p.deviceId,
        agyAccountName: localAccountMonikerByProfile.get(p.id)?.agyAccountName || null,
        health: p.health,
        canRunWithLaptopOff: p.executorScope === 'server' && p.health === 'ready',
      }))
  }

  async function dispatchPrompt(
    actorUid,
    {
      profileId,
      runId = 'run_agy',
      prompt,
      requireServerIndependence = false,
    },
  ) {
    const row = get('SELECT * FROM dev_connection_profiles WHERE id = ?', profileId)
    if (!row || row.provider !== 'antigravity') notFoundOrDenied()
    if (row.owner_id !== actorUid) {
      policyDenied('پروفایل Antigravity متعلق به کاربر دیگری است.')
    }
    if (row.health !== 'ready' || !row.authenticated) {
      throw Object.assign(new Error(`پروفایل Antigravity (${row.profile_label}) آماده نیست (${row.health}).`), {
        status: 409,
        public: true,
        code: `agy_profile_${row.health}`,
      })
    }

    if (requireServerIndependence && row.executor_scope !== 'server') {
      throw Object.assign(
        new Error(
          `پروفایل «${row.profile_label}» روی دستگاه شخصی (${row.device_id}) قرار دارد و با خاموش بودن لپ‌تاپ قابل استفاده نیست.`,
        ),
        {
          status: 409,
          public: true,
          code: 'local_agy_cannot_run_offline',
        },
      )
    }

    if (row.executor_scope === 'server') {
      if (!serverAgyAdapter) fail(503, 'آداپتور سروری Antigravity فعال نیست.')
      const reservation = serverAgyAdapter.reserve(actorUid, profileId, { runId })
      if (reservation.queued) {
        return {
          routedTo: 'server',
          profileId,
          profileLabel: row.profile_label,
          opaqueSubject: row.opaque_subject,
          queued: true,
          queuePosition: reservation.queuePosition,
        }
      }
      const res = await serverAgyAdapter.invoke(actorUid, profileId, {
        reservationId: reservation.reservationId,
        prompt,
      })
      return {
        routedTo: 'server',
        profileId,
        profileLabel: row.profile_label,
        opaqueSubject: row.opaque_subject,
        isolatedHome: res.isolatedHome,
        queued: false,
        response: res,
      }
    }

    // Paired-device routing (`personal` vs `work` on the user's Mac):
    const localMeta = localAccountMonikerByProfile.get(profileId)
    if (!localMeta) fail(422, 'پیکربندی حساب محلی Antigravity یافت نشد.')
    if (runnerRegistry && localMeta.runnerToken) {
      const verifiedRunner = runnerRegistry.authorizeTaskClaim({
        runnerToken: localMeta.runnerToken,
        requiredCapabilities: ['git'],
      })
      if (verifiedRunner.id !== row.device_id) {
        policyDenied('پروفایل محلی Antigravity به دستگاه دیگری تعلق دارد.')
      }
    }
    if (typeof localDeviceTransport !== 'function') {
      fail(503, 'کانال ارتباطی دستگاه برای Antigravity محلی متصل نیست.')
    }

    const deviceOut = await localDeviceTransport({
      ownerId: actorUid,
      profileId,
      profileLabel: row.profile_label,
      deviceId: row.device_id,
      agyAccountName: localMeta.agyAccountName,
      opaqueSubject: row.opaque_subject,
      prompt,
    })

    return {
      routedTo: 'paired_device',
      deviceId: row.device_id,
      profileId,
      profileLabel: row.profile_label,
      agyAccountName: localMeta.agyAccountName,
      opaqueSubject: row.opaque_subject,
      queued: false,
      response: deviceOut,
    }
  }

  return {
    registerAntigravityEndpoint,
    listUnifiedEndpoints,
    dispatchPrompt,
  }
}
