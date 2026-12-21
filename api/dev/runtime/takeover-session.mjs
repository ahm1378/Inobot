// Private Browser / Desktop Login & Temporary Manual Takeover Controller with Model Blackout (T072 · FR06, FR13 · A09, A24).
//
// Invariants (tasks.md T072 & contracts/accounts-git.md):
//   1. When a user enters private login or manual browser/desktop takeover inside chat (`beginTakeover`),
//      the session enters `'user_private_control'` with `modelBlackout = true`.
//   2. During `'user_private_control'`:
//        - `captureScreenForModel()` and `readDomOrKeystrokesForModel()` FAIL CLOSED (`403 model_vision_blackout_active`)
//        - `submitUserPrivateInput()` routes credentials directly to the isolated browser/desktop viewport
//          and NEVER stores or echoes keystrokes/passwords in any event, log, or agent history!
//        - `attemptAgentStep()` is blocked (`409 awaiting_manual_takeover_completion`) — the model CANNOT
//          proceed until the user explicitly clicks «پایان کنترل دستی» (`endTakeover`)!

import { randomUUID } from 'node:crypto'
import { fail } from '../../store.mjs'
import { notFoundOrDenied } from '../policy/acl.mjs'

export function createPrivateTakeoverManager({ eventEngine = null, ptyManager = null, now = Date.now } = {}) {
  const takeovers = new Map() // takeoverId -> state

  function beginTakeover({
    actorUid,
    runId,
    surface = 'browser', // 'browser' | 'desktop' | 'pty'
    targetOrigin = '',
    reasonFa = 'ورود خصوصی و تأیید دوگانه توسط کاربر',
    ptySessionId = null,
  }) {
    if (!actorUid || !runId) fail(400, 'شناسهٔ کاربر و اجرا برای کنترل دستی الزامی است.')
    if (!['browser', 'desktop', 'pty'].includes(surface)) {
      fail(422, `نوع محیط کنترل دستی معتبر نیست: ${surface}`)
    }

    const id = `tkv_${randomUUID().replace(/-/g, '').slice(0, 20)}`
    const ts = now()

    if (ptyManager && ptySessionId) {
      ptyManager.acquireWriterLock(actorUid, ptySessionId, {
        writerId: `user:${actorUid}`,
        forceUserTakeover: true,
      })
    }

    const rec = {
      id,
      ownerId: actorUid,
      runId,
      surface,
      targetOrigin,
      reasonFa,
      ptySessionId,
      state: 'user_private_control', // 'user_private_control' | 'handed_back_to_agent' | 'cancelled'
      modelBlackout: true,
      modelBlockedAttempts: 0,
      privateInputsHandled: 0,
      startedAt: ts,
      endedAt: null,
      postTakeoverSafeUrl: null,
    }
    takeovers.set(id, rec)

    eventEngine?.appendSystemEvent({
      ownerId: actorUid,
      runId,
      actor: actorUid,
      kind: 'takeover.started',
      body: {
        takeoverId: id,
        surface,
        targetOrigin,
        modelBlackout: true,
        badgeFa: 'ورود خصوصی — دید مدل خاموش است',
      },
    })

    return formatTakeover(rec)
  }

  function loadOwned(actorUid, takeoverId) {
    const rec = takeovers.get(takeoverId)
    if (!rec || rec.ownerId !== actorUid) notFoundOrDenied()
    return rec
  }

  function captureScreenForModel(actorUid, takeoverId, { liveScreenProvider = null } = {}) {
    const rec = loadOwned(actorUid, takeoverId)
    if (rec.state === 'user_private_control' || rec.modelBlackout) {
      rec.modelBlockedAttempts += 1
      throw Object.assign(
        new Error('در بازهٔ ورود خصوصی و کنترل دستی کاربر، ارسال تصویر صفحه به مدل کاملاً مسدود است.'),
        {
          status: 403,
          public: true,
          code: 'model_vision_blackout_active',
        },
      )
    }
    return typeof liveScreenProvider === 'function'
      ? liveScreenProvider()
      : { screenshotAllowed: true, safeUrl: rec.postTakeoverSafeUrl }
  }

  function readDomOrKeystrokesForModel(actorUid, takeoverId) {
    const rec = loadOwned(actorUid, takeoverId)
    if (rec.state === 'user_private_control' || rec.modelBlackout) {
      rec.modelBlockedAttempts += 1
      throw Object.assign(
        new Error('در بازهٔ ورود خصوصی، مدل به محتوای صفحه، فرم‌ها یا کلیدهای فشرده‌شده دسترسی ندارد.'),
        {
          status: 403,
          public: true,
          code: 'model_keystroke_blackout_active',
        },
      )
    }
    return { allowed: true, keystrokeHistory: [] /* historical private keystrokes remain permanently empty! */ }
  }

  function submitUserPrivateInput(
    actorUid,
    takeoverId,
    { secretText, sinkFn = null },
  ) {
    const rec = loadOwned(actorUid, takeoverId)
    if (rec.state !== 'user_private_control') {
      fail(409, 'نشست کنترل خصوصی فعال نیست.')
    }
    // Deliver directly to isolated browser/desktop sink, NEVER store `secretText` anywhere in `rec` or SQLite!
    if (typeof sinkFn === 'function') {
      sinkFn(secretText)
    }
    rec.privateInputsHandled += 1
    return {
      deliveredToViewport: true,
      storedInLogs: false,
      visibleToModel: false,
    }
  }

  function assertAgentMayProceed(actorUid, takeoverId) {
    const rec = loadOwned(actorUid, takeoverId)
    if (rec.state === 'user_private_control') {
      throw Object.assign(
        new Error('کاربر هنوز در حال ورود یا کنترل دستی است؛ ادامهٔ خودکار عامل تا پایان کنترل دستی مجاز نیست.'),
        {
          status: 409,
          public: true,
          code: 'awaiting_manual_takeover_completion',
        },
      )
    }
    return true
  }

  function endTakeover(
    actorUid,
    takeoverId,
    { postLoginSafeUrl = 'https://dashboard.example.com/home', authenticated = true } = {},
  ) {
    const rec = loadOwned(actorUid, takeoverId)
    if (rec.state !== 'user_private_control') {
      return formatTakeover(rec)
    }
    rec.state = 'handed_back_to_agent'
    rec.modelBlackout = false
    rec.endedAt = now()
    // Strip any query token/hash fragment from post-login URL before lifting blackout!
    let cleanUrl = postLoginSafeUrl
    try {
      const u = new URL(postLoginSafeUrl)
      u.search = ''
      u.hash = ''
      cleanUrl = u.toString()
    } catch {}
    rec.postTakeoverSafeUrl = cleanUrl

    if (ptyManager && rec.ptySessionId) {
      ptyManager.releaseWriterLock(actorUid, rec.ptySessionId, {
        writerId: `user:${actorUid}`,
        handBackTo: 'agent',
      })
    }

    eventEngine?.appendSystemEvent({
      ownerId: actorUid,
      runId: rec.runId,
      actor: actorUid,
      kind: 'takeover.ended',
      body: {
        takeoverId: rec.id,
        authenticated,
        postTakeoverSafeUrl: cleanUrl,
      },
    })

    return formatTakeover(rec)
  }

  function formatTakeover(rec) {
    return {
      id: rec.id,
      runId: rec.runId,
      surface: rec.surface,
      targetOrigin: rec.targetOrigin,
      reasonFa: rec.reasonFa,
      state: rec.state,
      modelBlackout: rec.modelBlackout,
      modelBlockedAttempts: rec.modelBlockedAttempts,
      privateInputsHandled: rec.privateInputsHandled,
      postTakeoverSafeUrl: rec.postTakeoverSafeUrl,
      badgeFa:
        rec.state === 'user_private_control'
          ? 'کنترل خصوصی دست شماست (دید مدل خاموش)'
          : 'کنترل به همراه بازگردانده شد',
    }
  }

  return {
    beginTakeover,
    captureScreenForModel,
    readDomOrKeystrokesForModel,
    submitUserPrivateInput,
    assertAgentMayProceed,
    endTakeover,
    getTakeover: (actorUid, id) => formatTakeover(loadOwned(actorUid, id)),
  }
}
