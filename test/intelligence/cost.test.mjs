import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openStore } from '../../api/store.mjs'
import { createBudget } from '../../api/budget.mjs'
import { resolveUserModelPriority } from '../../api/agent.mjs'
import { evaluateReviewerVerdict } from '../../api/quality.mjs'
import { chooseCalibratedExecutionRoute } from '../../api/intelligence/routing.mjs'
import { computeGoalCostBreakdown } from '../../scripts/intelligence/cost-breakdown.mjs'

test('T060..T067: Financial accounting across 3 and 11 simulated users under cancel, HTTP 429, timeout, unknown usage, and cache miss; user model priority & vague reviewer doubt guard', async () => {
  // 1. T065: Deterministic User Model Selection Priority (zero unauthorized paid substitution!)
  assert.throws(() => {
    resolveUserModelPriority({ onServer: true, serverModel: null, poolKey: 'sk-or-pool' })
  }, /مدل روی سرور فعال نیست/u)

  const personal = { provider: 'gemini', key: 'user-own-key', model: 'gemini-2.5-pro' }
  assert.deepEqual(
    resolveUserModelPriority({
      onServer: false,
      careful: true,
      useChatModel: true,
      personalModel: personal,
      poolKey: 'sk-or-pool',
      chatModelName: 'chat-fast',
    }),
    personal,
    'User personal key must take priority over shared pool and CHAT_MODEL!',
  )

  assert.equal(
    resolveUserModelPriority({
      careful: true,
      poolKey: 'sk-or-pool',
      chatModelName: 'chat-fast',
      env: { EXPERT_MODEL: 'expert-v1', DEFAULT_MODEL: 'default-v1' },
    }).model,
    'expert-v1',
  )

  // 2. T063 & T064: Vague reviewer doubt cannot overturn verified receipt; low-sample calibration uses conservative fallback
  const vagueVerdict = evaluateReviewerVerdict({
    reviewerText: 'FIX: شاید بهتر باشد یک بار دیگر بررسی شود',
    hasVerifiedReceipt: true,
  })
  assert.equal(vagueVerdict.action, 'ignore_vague_doubt_keep_verified')

  const concreteVerdict = evaluateReviewerVerdict({
    reviewerText: 'FIX: ستون cost با واحد ریال به جای تومان جمع زده شده است (مغایرت 4500)',
    hasVerifiedReceipt: true,
  })
  assert.equal(concreteVerdict.action, 'request_revision_with_counterevidence')

  const lowSampleRoute = chooseCalibratedExecutionRoute(
    { priorAttemptFailed: true, budgetRemainingUsd: 0.05 },
    { calibrationTable: { second_opinion_review: { nSamples: 2, pRescue: 0.9, pHarm: 0, extraCostUsd: 0.001 } } },
  )
  assert.equal(lowSampleRoute.conservativeFallback, true)

  // 3. T067: 3-user pilot AND 11-user heavy concurrency accounting (cancel, 429, timeout/unknown usage, cache miss)
  for (const userCount of [3, 11]) {
    const dir = mkdtempSync(join(tmpdir(), `hamrah-cost-${userCount}u-`))
    const store = openStore(dir, {
      MASTER_SECRET: 'financial_test_master_secret_32chars_ok',
      MAX_USERS: String(userCount + 4),
    })
    try {
      const budget = createBudget(store.db, { env: { MONTHLY_USD: '0.03' } })
      const uids = Array.from({ length: userCount }, (_, i) => `sim_user_${i + 1}`)
      const sampleReq = {
        model: 'deepseek/deepseek-v4.1-flash',
        messages: [{ role: 'user', content: 'سلام، وضعیت پروژه رو خلاصه کن' }],
        tools: [],
      }

      for (const [idx, uid] of uids.entries()) {
        // Normal settled primary call (cache miss vs cache hit)
        const hold1Id = await budget.reserve(uid, sampleReq)
        assert.equal(budget.settle(hold1Id, 0.0012), true)
        budget.recordAttempt(uid, {
          reservationId: hold1Id,
          turn: `t_${uid}_1`,
          attemptId: `att_${uid}_1_ok`,
          stage: 'primary',
          provider: 'openrouter',
          modelRequested: 'deepseek/deepseek-v4.1-flash',
          modelUsed: 'deepseek/deepseek-v4.1-flash',
          latencyMs: 310,
          tokenUsage: {
            promptTokens: 800,
            completionTokens: 90,
            totalTokens: 890,
            cacheReadTokens: idx % 2 === 0 ? 0 : 300, // cache miss vs real provider cache hit
          },
          settledCostUsd: 0.0012,
          costUnknown: false,
          settlementStatus: 'settled',
          httpStatus: 200,
          status: 'ok',
        })

        // Transport HTTP 429 before generation -> settle at $0 (`rejected_free`), $0 billed
        const hold429Id = await budget.reserve(uid, sampleReq)
        assert.equal(budget.settle(hold429Id, 0), true)
        budget.recordAttempt(uid, {
          reservationId: hold429Id,
          turn: `t_${uid}_2`,
          attemptId: `att_${uid}_2_429`,
          stage: 'primary',
          provider: 'openrouter',
          modelRequested: 'deepseek/deepseek-v4.1-flash',
          latencyMs: 45,
          settledCostUsd: 0,
          costUnknown: false,
          settlementStatus: 'rejected_free',
          httpStatus: 429,
          status: 'http_429',
        })

        // User cancelled before second step -> settle unspent reservation at $0
        const holdCancelId = await budget.reserve(uid, sampleReq)
        assert.equal(budget.settle(holdCancelId, 0), true)

        // For the last user only, simulate a mid-stream provider timeout where usage is UNKNOWN!
        if (idx === userCount - 1) {
          const timeoutHoldId = await budget.reserve(uid, sampleReq) // deliberately unsettled hold (`cost IS NULL`)!
          budget.recordAttempt(uid, {
            reservationId: timeoutHoldId,
            turn: `t_${uid}_timeout`,
            attemptId: `att_${uid}_timeout`,
            stage: 'primary',
            provider: 'openrouter',
            modelRequested: 'deepseek/deepseek-v4.1-flash',
            latencyMs: 10_000,
            settledCostUsd: null,
            costUnknown: true,
            settlementStatus: 'unknown_reserved',
            httpStatus: 504,
            status: 'timeout_unknown_usage',
          })
        }

        // Verify per-user monthly cap ($0.03) blocks an oversized reservation without affecting other users!
        await assert.rejects(async () => {
          await budget.reserve(uid, {
            model: 'deepseek/deepseek-v4.1-flash',
            messages: [{ role: 'user', content: 'x'.repeat(90_000) }],
            tools: [],
          })
        }, /اعتبار باقی‌مانده/u)
      }

      // Check clean users (0 .. userCount - 2): exactCostKnown === true, directBilledUsd === 0.0012
      for (let i = 0; i < userCount - 1; i++) {
        const rep = budget.ledgerReport(uids[i], { allocatedInfraShareUsd: 0.001, billingFeeRate: 0 })
        assert.equal(rep.exactCostKnown, true)
        assert.equal(rep.directBilledUsd, 0.0012)
        assert.equal(rep.allocatedFullCostUsd, 0.0022)
      }

      // Check timeout/unknown-usage user: exactCostKnown === false, directBilledUsd === null (NEVER 0!)
      const timeoutRep = budget.ledgerReport(uids[userCount - 1], { allocatedInfraShareUsd: 0.001, billingFeeRate: 0 })
      assert.equal(timeoutRep.exactCostKnown, false)
      assert.equal(timeoutRep.directBilledUsd, null, 'Unknown timeout usage must NEVER report $0!')
      assert.equal(timeoutRep.allocatedFullCostUsd, null)
    } finally {
      store.db.close()
      rmSync(dir, { recursive: true, force: true })
    }
  }

  // 4. T060: Goal cost breakdown propagates unknown unsettled attempts to `null`
  const knownBd = computeGoalCostBreakdown([
    { stage: 'primary', settledCostUsd: 0.001, schemaHistoryTokenRatio: 0.25 },
    { stage: 'reviewer', settledCostUsd: 0.0005 },
  ])
  assert.equal(knownBd.exactCostKnown, true)
  assert.equal(knownBd.directBilledUsd, 0.0015)

  const unknownBd = computeGoalCostBreakdown([
    { stage: 'primary', settledCostUsd: 0.001 },
    { stage: 'repair', settledCostUsd: null, costUnknown: true },
  ])
  assert.equal(unknownBd.exactCostKnown, false)
  assert.equal(unknownBd.directBilledUsd, null)
})
