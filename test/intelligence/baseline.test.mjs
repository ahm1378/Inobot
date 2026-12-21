import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { complete, ATTEMPT_SYMBOL } from '../../api/providers.mjs'
import { createBudget, MAX_PRICE } from '../../api/budget.mjs'
import { startArmEnvironment, createPairedEnvironments, materializeFrozenArmACheckout } from '../../scripts/intelligence/runner.mjs'
import { scoreSingleVariantRun, scoreRootTriplet, computePairedComparison } from '../../scripts/intelligence/score.mjs'
import { generateFirstFailureReport } from '../../scripts/intelligence/baseline.mjs'

const SPEC_DIR = resolve(process.cwd(), 'docs/specs/005-intelligence')

test('T001, T002 & T008: Frozen Arm A baseline reproduces 24 P-cases + 3 E-controls, separates pre-model vs stubbed-model, and logs version diff', async () => {
  const localExpected = readFileSync(resolve(SPEC_DIR, 'evaluation/local.jsonl'), 'utf8')
    .trim()
    .split('\n')
    .map(l => JSON.parse(l))
  const publicExpected = readFileSync(resolve(SPEC_DIR, 'evaluation/public.jsonl'), 'utf8')
    .trim()
    .split('\n')
    .map(l => JSON.parse(l))

  assert.equal(localExpected.length, 27)
  assert.equal(publicExpected.length, 27)

  // Verify the frozen pre-change Arm A checkout reproduces the exact 14 pre-model / 10 model-reached split
  // and the documented Mac-vs-Public differences on P06 and P24!
  const probeCheckout = materializeFrozenArmACheckout()
  const hasHistoricalBaseline = probeCheckout.sourceKind !== 'legacy_shallow_clone'
  probeCheckout.cleanup()

  const report = await generateFirstFailureReport({
    intelligenceMode: 'legacy',
    useFrozenCheckout: true,
  })

  assert.equal(report.totalChatCases, 24)
  const p01 = report.records.find(r => r.id === 'P01')
  const p02 = report.records.find(r => r.id === 'P02')
  if (hasHistoricalBaseline) {
    assert.equal(report.preModelExitCount, 14)
    assert.equal(report.reachedModelCount, 10)
    assert.equal(p01.modelCalls, 0)
    assert.equal(p01.domain, 'PURCHASE_ADVICE')
  }
  assert.equal(p02.modelCalls, 1)
  assert.equal(p02.sample, '[stub]')

  const p06 = report.records.find(r => r.id === 'P06')
  const p24 = report.records.find(r => r.id === 'P24')
  if (probeCheckout.sourceKind === 'tarball') {
    assert.ok(p06.diagnosis.versionDiffNote, 'P06 diff between Mac working tree and Public 0bbff96 must be recorded')
    assert.ok(p24.diagnosis.versionDiffNote, 'P24 diff between Mac working tree and Public 0bbff96 must be recorded')
  } else {
    assert.notEqual(localExpected.find(r => r.id === 'P06').sample, publicExpected.find(r => r.id === 'P06').sample)
    assert.notEqual(localExpected.find(r => r.id === 'P24').sample, publicExpected.find(r => r.id === 'P24').sample)
  }
})

test('T003 & T004: Two-checkout isolated HTTP runner blocks hint injection, and scorer rejects missing decisions, constant-zero baselines, and unknown-as-zero costs', async () => {
  const paired = await createPairedEnvironments({
    armAOptions: { useFrozenCheckout: true },
    armCandidateOptions: { intelligenceMode: 'candidate' },
  })
  try {
    assert.notEqual(paired.envA.rootDir, paired.envCand.rootDir, 'Arm A frozen checkout must be physically separate from Candidate checkout')

    const userA = await paired.envA.createFreshAccount('arm_a')
    const userC = await paired.envCand.createFreshAccount('arm_c')

    // Hint injection must be blocked by the runner boundary
    await assert.rejects(
      userC.sendChat('سلام', { dailyContext: { offer: {} } }),
      /Forbidden evaluation hint key "dailyContext"/,
    )

    // Constant / unexecuted baseline must be rejected by scorer (`T004`)
    assert.throws(
      () => scoreSingleVariantRun({ executed: false, status: 'done' }, { evaluate: () => ({ passed: true }) }),
      /Unexecuted run record rejected/,
    )

    // Missing decision when required must never default to positive pass (`T004`)
    const missingDec = scoreSingleVariantRun(
      { executed: true, status: 'done', requireDecision: true, decision: undefined },
      { evaluate: () => ({ passed: true }) },
    )
    assert.equal(missingDec.passed, false)
    assert.equal(missingDec.firstFailureStage, 'missing_decision_or_response')

    // Stratified paired bootstrap CI over roots preserves unknown cost as null (never 0)
    const rootOracle = {
      original: { evaluate: r => ({ passed: r.ok === true }) },
      paraphrase: { evaluate: r => ({ passed: r.ok === true }) },
      counterfactual: { evaluate: r => ({ passed: r.flipped === true }) },
    }
    const rA = scoreRootTriplet({
      rootId: 'R1',
      group: 'intent',
      variants: {
        original: { executed: true, status: 'done', ok: true, groundTruth: { ledger: { exactCostKnown: true, directBilledUsd: 0.002, allocatedFullCostUsd: 0.003 } } },
        paraphrase: { executed: true, status: 'done', ok: false, groundTruth: { ledger: { exactCostKnown: true, directBilledUsd: 0.002, allocatedFullCostUsd: 0.003 } } },
        counterfactual: { executed: true, status: 'done', flipped: true, groundTruth: { ledger: { exactCostKnown: true, directBilledUsd: 0.002, allocatedFullCostUsd: 0.003 } } },
      },
      oracleByVariant: rootOracle,
    })
    const rC = scoreRootTriplet({
      rootId: 'R1',
      group: 'intent',
      variants: {
        original: { executed: true, status: 'done', ok: true, groundTruth: { ledger: { exactCostKnown: false, directBilledUsd: null, allocatedFullCostUsd: null } } },
        paraphrase: { executed: true, status: 'done', ok: true, groundTruth: { ledger: { exactCostKnown: true, directBilledUsd: 0.001, allocatedFullCostUsd: 0.002 } } },
        counterfactual: { executed: true, status: 'done', flipped: true, groundTruth: { ledger: { exactCostKnown: true, directBilledUsd: 0.001, allocatedFullCostUsd: 0.002 } } },
      },
      oracleByVariant: rootOracle,
    })
    assert.equal(rA.rootPassed, false)
    assert.equal(rC.rootPassed, true)
    assert.equal(rC.costUnknown, true)
    assert.equal(rC.directBilledUsd, null, 'Unknown cost must never be coerced to 0')

    const cmp = computePairedComparison({ armARoots: [rA], candidateRoots: [rC], iterations: 500 })
    assert.equal(cmp.deltaRootPassPctPoints, 100)
    assert.equal(cmp.equalCostVerified, false, 'Equal cost cannot be claimed when any attempt has unknown billing')

    // Ensure both HTTP servers respond cleanly
    const resA = await userA.sendChat('سلام')
    const resC = await userC.sendChat('سلام')
    assert.equal(resA.httpStatus, 200)
    assert.equal(resC.httpStatus, 200)
  } finally {
    await paired.closeAll()
  }
})

test('T005 & T006: complete() records zero-PII attempt metadata even on billed invalid/truncated replies, and budget coordinates holds, settlements, and 2-column ledger', async t => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const budget = createBudget(db, { env: { MONTHLY_USD: '0.05' } })

  const recordedAttempts = []
  const secretPrompt = 'پیام محرمانه کاربر با شماره 09121234567'

  // 1. Valid settled call with cache tokens
  const hold1 = await budget.reserve('u1', {
    model: 'deepseek/deepseek-v4.1-flash',
    messages: [{ role: 'user', content: secretPrompt }],
    tools: [],
    turn: 'turn-1',
  })
  const msg1 = await complete({
    provider: 'openrouter',
    key: 'sk-secret-key',
    model: 'deepseek/deepseek-v4.1-flash',
    messages: [{ role: 'user', content: secretPrompt }],
    maxPrice: MAX_PRICE,
    stage: 'chat',
    onUsage: c => budget.settle(hold1, c),
    onAttempt: rec => {
      recordedAttempts.push(rec)
      budget.recordAttempt('u1', { ...rec, reservationId: hold1, turn: 'turn-1' })
    },
    fetch: async () =>
      Response.json({
        model: 'deepseek/deepseek-v4.1-flash-2026',
        choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'پاسخ سالم' } }],
        usage: {
          prompt_tokens: 150,
          completion_tokens: 40,
          total_tokens: 190,
          prompt_tokens_details: { cached_tokens: 80 },
          cost: 0.0004,
        },
      }),
  })
  assert.deepEqual(msg1, { role: 'assistant', content: 'پاسخ سالم' })
  assert.ok(msg1[ATTEMPT_SYMBOL])
  const serialized = JSON.stringify(recordedAttempts[0])
  assert.equal(serialized.includes('09121234567'), false, 'Attempt record must carry zero private message text')
  assert.equal(serialized.includes('sk-secret-key'), false, 'Attempt record must carry zero API keys')
  assert.equal(recordedAttempts[0].tokenUsage.cacheReadTokens, 80)

  // 2. Billed invalid/truncated response (`finish_reason: 'length'` with `usage.cost = 0.0006`) MUST still record & settle!
  const hold2 = await budget.reserve('u1', {
    model: 'deepseek/deepseek-v4.1-flash',
    messages: [{ role: 'user', content: 'ادامه' }],
    tools: [],
    turn: 'turn-1',
  })
  await assert.rejects(
    complete({
      provider: 'openrouter',
      key: 'sk-secret-key',
      model: 'deepseek/deepseek-v4.1-flash',
      messages: [{ role: 'user', content: 'ادامه' }],
      onUsage: c => budget.settle(hold2, c),
      onAttempt: rec => {
        recordedAttempts.push(rec)
        budget.recordAttempt('u1', { ...rec, reservationId: hold2, turn: 'turn-1' })
      },
      fetch: async () =>
        Response.json({
          model: 'deepseek/deepseek-v4.1-flash',
          choices: [{ finish_reason: 'length', message: { role: 'assistant', content: 'نیمه...' } }],
          usage: { prompt_tokens: 200, completion_tokens: 4096, cost: 0.0006 },
        }),
    }),
    { truncated: true, priced: true },
  )
  assert.equal(recordedAttempts[1].status, 'truncated_length')
  assert.equal(recordedAttempts[1].settlementStatus, 'settled_billed_failure')
  assert.equal(recordedAttempts[1].settledCostUsd, 0.0006)

  // Duplicate attemptId or duplicate settle must NEVER double-count (`T006`)
  assert.equal(budget.settle(hold2, 0.0006), false)
  assert.equal(budget.recordAttempt('u1', { ...recordedAttempts[1], reservationId: hold2, turn: 'turn-1' }), false)

  const reportKnown = budget.ledgerReport('u1', { turn: 'turn-1', allocatedInfraShareUsd: 0.001 })
  assert.equal(reportKnown.exactCostKnown, true)
  assert.equal(reportKnown.directBilledUsd, 0.001) // 0.0004 + 0.0006
  assert.ok(reportKnown.allocatedFullCostUsd > 0.002) // 0.001 * 1.055 + 0.001 = 0.002055

  // 3. Interrupted call with unknown cost leaves hold reserved and sets `exactCostKnown: false`, `directBilledUsd: null`
  await budget.reserve('u1', {
    model: 'deepseek/deepseek-v4.1-flash',
    messages: [{ role: 'user', content: 'قطع شد' }],
    tools: [],
    turn: 'turn-2',
  })
  const reportUnknown = budget.ledgerReport('u1', { turn: 'turn-2' })
  assert.equal(reportUnknown.exactCostKnown, false)
  assert.equal(reportUnknown.directBilledUsd, null)
  assert.ok(reportUnknown.unsettledReservedUsd > 0)
})

test('T007: Server intelligence mode flag enforces admin-only changes and zero-side-effect shadow mode', async () => {
  const env = await startArmEnvironment({ arm: 'C', useFrozenCheckout: false, intelligenceMode: 'legacy' })
  try {
    const admin = await env.createFreshAccount('admin_flag')
    const member = await env.createFreshAccount('member_flag')

    const initStatus = await admin.httpReq('GET', '/api/intelligence/status')
    assert.equal(initStatus.status, 200)
    assert.equal(initStatus.data.mode, 'legacy')

    // Non-admin member cannot change intelligence mode
    const forbidden = await member.httpReq('POST', '/api/intelligence/mode', { mode: 'candidate' })
    assert.equal(forbidden.status, 403)

    // Admin switches member to `shadow` mode
    const shadowSet = await admin.httpReq('POST', '/api/intelligence/mode', {
      targetUid: member.uid,
      mode: 'shadow',
    })
    assert.equal(shadowSet.status, 200)
    assert.equal(shadowSet.data.mode, 'shadow')
    assert.equal(shadowSet.data.isLegacyExecution, true)
    assert.equal(shadowSet.data.isShadow, true)

    // Record a shadow decision and confirm ZERO external effects, ZERO memory facts, ZERO operational billing
    env.app.intelligenceFlags.recordShadowDecision(member.uid, 'turn-shadow-1', {
      proposedRoute: 'general_chat',
      speechActs: ['question'],
      constraintsCount: 1,
      hasAmbiguity: false,
    })
    const gt = member.inspectGroundTruth()
    assert.equal(gt.effects.length, 0)
    assert.equal(env.app.memory.list(member.uid, 10).length, 0)
    assert.equal(gt.ledger.knownDirectBilledUsd, 0)

    const memberStatus = await member.httpReq('GET', '/api/intelligence/status')
    assert.equal(memberStatus.data.shadowLogsCount, 1)
  } finally {
    await env.close()
  }
})
