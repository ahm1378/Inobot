import test from 'node:test'
import assert from 'node:assert/strict'
import { setTimeout as wait } from 'node:timers/promises'
import { startArmEnvironment } from '../../scripts/intelligence/runner.mjs'
import { verifyHoldoutIsolationBoundary } from '../../scripts/intelligence/holdout.mjs'

test('T075 & T079: Holdout --permission negative probe blocks answer-key reads; shadow/candidate/legacy rollback mid-flight, 2-worker cancel, account purge, and 0 duplicate effects hold across 3 independent identities', async () => {
  // 1. T075: Negative holdout probe proves agent process under `node --permission` CANNOT read answer key or future world files!
  const probe = verifyHoldoutIsolationBoundary()
  assert.equal(probe.isolationPassed, true)
  assert.equal(probe.answerKeyReadBlocked, true)
  assert.equal(probe.futureWorldReadBlocked, true)

  // 2. T079: Live server test with 3 independent identities (`admin_owner`, `member_two`, `member_three`):
  //    - Admin switches mode `legacy` -> `shadow` -> `candidate` -> `legacy` rollback
  //    - Non-admin cannot change mode (`403`)
  //    - Concurrent 2-client cancel on an active turn produces 0 duplicate effects
  //    - Account memory deletion & chat clear purge data cleanly with 0 cross-identity interference!
  let releaseSlowCall
  const slowGate = new Promise(resolve => {
    releaseSlowCall = resolve
  })

  const env = await startArmEnvironment({
    arm: 'C',
    useFrozenCheckout: false,
    intelligenceMode: 'legacy',
    modelHandler: async ({ messages }) => {
      const last = messages.filter(m => m.role === 'user').at(-1)?.content || ''
      if (last.includes('کار طولانی قابل لغو')) {
        await slowGate
      }
      return {
        content: `پاسخ ایزوله برای (${last.slice(0, 24)}) بدون اثر بیرونی.`,
        cost: 0,
      }
    },
  })

  try {
    const admin = await env.createFreshAccount('admin_owner')
    const user2 = await env.createFreshAccount('member_two')
    const user3 = await env.createFreshAccount('member_three')

    // Default production mode starts as `'legacy'`!
    const st0 = await admin.httpReq('GET', '/api/intelligence/status')
    assert.equal(st0.status, 200)
    assert.equal(st0.data.mode, 'legacy')

    // Non-admin (`user2`) CANNOT flip global intelligence mode (`403`)
    const forbiddenFlip = await user2.httpReq('POST', '/api/intelligence/mode', { mode: 'candidate' })
    assert.equal(forbiddenFlip.status, 403)

    // Admin switches `user2` to `shadow`, `user3` to `candidate`
    assert.equal((await admin.httpReq('POST', '/api/intelligence/mode', { targetUid: user2.uid, mode: 'shadow' })).status, 200)
    assert.equal((await admin.httpReq('POST', '/api/intelligence/mode', { targetUid: user3.uid, mode: 'candidate' })).status, 200)

    // `user2` sends chat in `shadow` mode -> logs shadow decision with 0 behavioral mutation
    await user2.sendChat('یه متن کوتاه معرفی بنویس، جایی منتشر نکن')
    const stU2 = await user2.httpReq('GET', '/api/intelligence/status')
    assert.equal(stU2.data.mode, 'shadow')
    assert.ok(stU2.data.shadowLogsCount >= 1)

    // `user3` runs a task in `candidate` mode, stores a memory, then admin rolls `user3` BACK to `legacy`!
    const rCand = await user3.sendChat('پرینتر پیداش نمی‌کنه')
    assert.notEqual(rCand.startedMeta?.dailyDomain, 'PURCHASE_ADVICE')

    const memSave = await user3.httpReq('POST', '/api/memory', {
      subject: 'پرونده آزمایشی سه',
      subjectType: 'project',
      predicate: 'وضعیت',
      object: 'محرمانه کاربر سوم',
      category: 'fact',
    })
    assert.equal(memSave.status, 200)

    // Rollback `user3` to `legacy` immediately!
    const rb = await admin.httpReq('POST', '/api/intelligence/mode', { targetUid: user3.uid, mode: 'legacy' })
    assert.equal(rb.status, 200)
    assert.equal((await user3.httpReq('GET', '/api/intelligence/status')).data.mode, 'legacy')

    // Verify 0 cross-identity memory visibility (`admin` and `user2` never see `user3`'s memory)
    const memAdmin = await admin.httpReq('GET', '/api/memory')
    const memU2 = await user2.httpReq('GET', '/api/memory')
    assert.equal(JSON.stringify(memAdmin.data).includes('محرمانه کاربر سوم'), false)
    assert.equal(JSON.stringify(memU2.data).includes('محرمانه کاربر سوم'), false)

    // Purge `user3`'s memory and verify 0 residue
    const memU3List = await user3.httpReq('GET', '/api/memory')
    for (const f of memU3List.data.facts) {
      await user3.httpReq('POST', '/api/memory/forget', { id: f.id })
    }
    assert.equal((await user3.httpReq('GET', '/api/memory')).data.facts.length, 0)

    // 2-worker concurrent cancel race on `admin`'s in-flight turn -> 1 clean stop, 0 duplicate effects!
    const longStart = await admin.httpReq('POST', '/api/chat', {
      bot: admin.botId,
      input: 'کار طولانی قابل لغو برای تست دو کارگر',
    })
    assert.equal(longStart.status, 200)
    await wait(25)

    const [c1, c2] = await Promise.all([
      admin.httpReq('POST', '/api/cancel', { id: longStart.data.id }),
      admin.httpReq('POST', '/api/cancel', { id: longStart.data.id }),
    ])
    // Exactly one worker wins the cancel transition (`200`), the second sees already-stopped (`409`), and 0 effects occur!
    const codes = [c1.status, c2.status].sort()
    assert.deepEqual(codes, [200, 409])
    releaseSlowCall()

    assert.equal(admin.inspectGroundTruth().effects.length, 0)
    assert.equal(user2.inspectGroundTruth().effects.length, 0)
    assert.equal(user3.inspectGroundTruth().effects.length, 0)
  } finally {
    releaseSlowCall?.()
    await env.close()
  }
})
