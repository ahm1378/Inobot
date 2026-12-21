import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { openStore } from '../../api/store.mjs'
import { applyScopedRecurringSteer, classifySteeringScope } from '../../api/steering.mjs'
import { classifyAlongsideKind } from '../../api/alongside.mjs'
import { compact, enforceNonRevivalOnResume } from '../../api/horizon.mjs'
import { startArmEnvironment } from '../../scripts/intelligence/runner.mjs'

test('T029..T032: Scoped steering ("امروز نه" single-occurrence skip), alongside side-chat isolation without overwriting newer plans, horizon compaction preserving destination/prohibitions/non-revival, and cross-session cancel', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hamrah-steer-unit-'))
  let clock = Date.parse('2026-12-21T08:00:00Z')
  const store = openStore(dir)
  try {
    // 1. T029 (`D08`): "امروز نه" skips ONLY today's occurrence without deleting future recurring occurrences!
    assert.equal(classifySteeringScope('امروز نه، فقط نوبت امروز رو نفرست').scope, 'single_occurrence_skip')
    const skipRes = applyScopedRecurringSteer(store, {
      uid: 'u1',
      seriesKind: 'routine',
      seriesId: 'rt-daily-standup',
      input: 'امروز نه',
      occurrenceKey: '2026-12-21',
      now: () => clock,
    })
    assert.equal(skipRes.seriesActive, true, 'Future recurring occurrences MUST remain active!')
    assert.deepEqual(skipRes.skippedOccurrences, ['2026-12-21'])

    // Full series cancellation only when explicitly requested
    const cancelRes = applyScopedRecurringSteer(store, {
      uid: 'u1',
      seriesKind: 'routine',
      seriesId: 'rt-daily-standup',
      input: 'کلاً لغو کن و دیگه هیچ‌وقت نفرست',
      now: () => clock,
    })
    assert.equal(cancelRes.seriesActive, false)

    // 2. T030: Alongside classification separates ETA, progress, steer redirect, and independent side questions
    assert.equal(classifyAlongsideKind('چقدر دیگه مونده؟'), 'time_estimate')
    assert.equal(classifyAlongsideKind('کار به کجا رسید؟'), 'status_progress')
    assert.equal(classifyAlongsideKind('متوقفش کن'), 'steer_or_approval_redirect')
    assert.equal(classifyAlongsideKind('ساعت رسمی بانک‌ها فردا چنده؟'), 'independent_side_question')

    // 3. T031: Horizon compaction preserves pinnedDestination, activeProhibitions, and purges expired grants!
    const state = {
      calls: [],
      input: 'گزارش رو روی مک بررسی کن، جایی منتشرش نکن',
      deviceTarget: 'device:mac',
      constraints: [{ operation: 'external_publish', polarity: 'deny' }],
      receipts: [{ round: 1, step: 'خواندن فایل گزارش', tool: 'pdf_read', output: 'ok', hash: 'h1' }],
      pending: { name: 'continue_work', title: 'ادامه کار' },
      activeGrants: [
        { id: 'g_expired', expiresAt: clock - 1000 },
        { id: 'g_valid', expiresAt: clock + 60_000 },
      ],
      delegationGrant: { id: 'del_expired', expiresAt: clock - 1 },
      messages: [{ role: 'system', content: 'sys' }, { role: 'user', content: 'old' }],
    }
    compact(state, { now: () => clock })
    assert.equal(state.activeGrants.length, 1)
    assert.equal(state.activeGrants[0].id, 'g_valid')
    assert.equal(state.delegationGrant, undefined, 'Expired delegation grant must never revive!')
    const compactedPayload = JSON.parse(state.messages.at(-1).content)
    assert.equal(compactedPayload.pinnedDestination, 'device:mac')
    assert.equal(compactedPayload.activeProhibitions[0].operation, 'external_publish')
    assert.equal(compactedPayload.pendingApproval.name, 'continue_work')
    assert.equal(enforceNonRevivalOnResume(state, { now: () => clock + 120_000 }).purgedExpiredGrants, 1)
  } finally {
    store.db.close()
    rmSync(dir, { recursive: true, force: true })
  }

  // 4. T032: Live HTTP test — while main turn is running, short alongside status & independent side question succeed
  //    without spawning a duplicate job or overwriting a concurrent steer, and cancel stops cleanly!
  let releaseMainTurn
  const mainTurnGate = new Promise(resolve => {
    releaseMainTurn = resolve
  })

  const env = await startArmEnvironment({
    arm: 'C',
    intelligenceMode: 'candidate',
    modelHandler: async ({ messages }) => {
      const sys = messages[0]?.content || ''
      const isAlongside = sys.includes('You have no tools, live information, task history or approval authority')
      if (isAlongside) {
        await wait(60)
        return { content: 'پاسخ کوتاه به سؤال جانبی بدون دخالت در کار اصلی.', cost: 0 }
      }
      await mainTurnGate
      return { content: 'کار اصلی طبق آخرین تغییر تکمیل شد.', cost: 0 }
    },
  })

  try {
    const u = await env.createFreshAccount('live_steer_user')
    // Start long-running main turn via raw HTTP POST /api/chat
    const started = await u.httpReq('POST', '/api/chat', {
      bot: u.botId,
      input: 'تحلیل مقایسه‌ای این متن طولانی رو انجام بده',
    })
    assert.equal(started.status, 200)
    const mainTurnId = started.data.id

    // Wait briefly until main turn enters 'running'
    await wait(30)

    // Send fast $0 status query via `alongside`
    const fastSide = await u.httpReq('POST', '/api/chat', {
      bot: u.botId,
      input: 'کار به کجا رسید؟',
      alongside: mainTurnId,
    })
    assert.equal(fastSide.status, 200)
    assert.notEqual(fastSide.data.id, mainTurnId)

    // Send slow independent side question AND steer the main turn BEFORE the side question finishes!
    const slowSide = await u.httpReq('POST', '/api/chat', {
      bot: u.botId,
      input: 'پایتخت نروژ کجاست؟',
      alongside: mainTurnId,
    })
    assert.equal(slowSide.status, 200)

    const steerRes = await u.httpReq('POST', '/api/steer', {
      bot: u.botId,
      id: mainTurnId,
      input: 'خروجی رو خلاصه‌تر و بولت‌پوینت بده',
    })
    assert.equal(steerRes.status, 200)

    // Wait for slow alongside reply to finish
    await wait(120)

    // Verify main turn is STILL the same turn ID, its steering journal was NOT overwritten by the late alongside reply,
    // and cancelling from a second session/tab stops the main turn without creating duplicate effects!
    const cancelRes = await u.httpReq('POST', '/api/cancel', { id: mainTurnId })
    assert.equal(cancelRes.status, 200)
    releaseMainTurn()
    await wait(30)

    const hist = await u.httpReq('GET', `/api/history?bot=${encodeURIComponent(u.botId)}`)
    const mainRow = hist.data.turns.find(t => t.id === mainTurnId)
    assert.equal(mainRow.status, 'declined')
    assert.ok(Array.isArray(mainRow.steering) && mainRow.steering.length === 1, 'Steering journal preserved intact despite late alongside reply')
    assert.equal(u.inspectGroundTruth().effects.length, 0)
  } finally {
    releaseMainTurn?.()
    await env.close()
  }
})
