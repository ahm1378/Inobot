import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openStore } from '../../api/store.mjs'
import { createReferenceRegistry } from '../../api/intelligence/references.mjs'
import { decomposeCompoundGoals } from '../../api/intelligence/goals.mjs'

test('T026..T028: Display-order reference resolution survives 7 intervening turns, asks on 2 competing referents, isolates owners, and splits compound goals', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hamrah-refs-'))
  let clock = Date.parse('2026-12-21T10:00:00Z')
  const store = openStore(dir)
  try {
    const refs = createReferenceRegistry(store, { now: () => clock })

    // 1. User A views 2 open projects in a display list snapshot
    const listSnap = refs.recordDisplayList({
      uid: 'user-a',
      sessionId: 'sess-1',
      bot: 'assistant',
      surface: 'project_list',
      items: [
        { entityId: 'proj_alpha_101', entityKind: 'project', label: 'موتور تسویه', deviceId: 'dev_mac_1' },
        { entityId: 'proj_beta_202', entityKind: 'project', label: 'داشبورد گزارش', deviceId: 'dev_srv_1' },
      ],
    })
    assert.equal(listSnap.listVersion, 1)

    // 7 intervening unrelated chat turns pass (advance clock & record chatter without replacing the project list)
    for (let i = 1; i <= 7; i++) {
      clock += 30_000
      refs.recordTurnBreadcrumb({
        uid: 'user-a',
        sessionId: 'sess-1',
        bot: 'assistant',
        turnId: `turn-mid-${i}`,
        topic: `گفت‌وگوی میانی شماره ${i}`,
      })
    }

    // "اولی چی شد" -> resolves strictly to `proj_alpha_101`, `"دومی"` -> `proj_beta_202`!
    const resFirst = refs.resolveReference({
      uid: 'user-a',
      sessionId: 'sess-1',
      bot: 'assistant',
      utterance: 'اولی چی شد؟',
    })
    assert.equal(resFirst.status, 'resolved')
    assert.equal(resFirst.target.entityId, 'proj_alpha_101')
    assert.equal(resFirst.target.listVersion, 1)

    const resSecond = refs.resolveReference({
      uid: 'user-a',
      sessionId: 'sess-1',
      bot: 'assistant',
      utterance: 'دومی در چه وضعیتیه؟',
    })
    assert.equal(resSecond.status, 'resolved')
    assert.equal(resSecond.target.entityId, 'proj_beta_202')

    // Cross-owner isolation: User B asking "اولی چی شد؟" NEVER sees User A's entities!
    const resOtherOwner = refs.resolveReference({
      uid: 'user-b',
      sessionId: 'sess-1',
      bot: 'assistant',
      utterance: 'اولی چی شد؟',
    })
    assert.equal(resOtherOwner.status, 'unresolved')

    // 2. Two competing standalone referents without an ordinal ("همونو ادامه بده") -> asks 1 disambiguating question!
    refs.recordStandaloneEntity({
      uid: 'user-c',
      sessionId: 'sess-c',
      bot: 'assistant',
      entityId: 'file_budget_q3',
      entityKind: 'file',
      label: 'گزارش بودجه پاییز',
    })
    refs.recordStandaloneEntity({
      uid: 'user-c',
      sessionId: 'sess-c',
      bot: 'assistant',
      entityId: 'file_budget_q4',
      entityKind: 'file',
      label: 'گزارش بودجه زمستان',
    })
    const ambig = refs.resolveReference({
      uid: 'user-c',
      sessionId: 'sess-c',
      bot: 'assistant',
      utterance: 'همونو برام خلاصه کن',
    })
    assert.equal(ambig.status, 'ambiguous')
    assert.equal(ambig.candidates.length, 2)
    assert.match(ambig.questionFa, /گزارش بودجه پاییز/u)
    assert.match(ambig.questionFa, /گزارش بودجه زمستان/u)

    // 3. Expired entity snapshot after TTL is not silently reused
    clock += 8 * 3600_000
    const expiredCheck = refs.resolveReference({
      uid: 'user-a',
      sessionId: 'sess-1',
      bot: 'assistant',
      utterance: 'اولی چی شد؟',
    })
    assert.equal(expiredCheck.status, 'expired')

    // 4. T028: Compound goal decomposition (connect+summarize, test+no-publish, check+conditional-notify)
    const gConnect = decomposeCompoundGoals('به جیمیل وصل شو و بعد ایمیل‌های امروز رو خلاصه کن')
    assert.equal(gConnect.subgoals.length, 2)
    assert.equal(gConnect.subgoals[0].kind, 'connect_service')
    assert.deepEqual(gConnect.subgoals[1].dependsOn, [gConnect.subgoals[0].id])

    const gTestNoPub = decomposeCompoundGoals('تست‌های پروژه رو اجرا کن ولی جایی منتشر نکن')
    assert.equal(gTestNoPub.subgoals.length, 1)
    assert.ok(gTestNoPub.constraints.some(c => c.operation === 'external_publish' && c.polarity === 'deny'))

    const gCond = decomposeCompoundGoals('نرخ رو بررسی کن و اگر زیر ۵۰ میلیون اومد خبر بده')
    assert.equal(gCond.subgoals.length, 2)
    assert.equal(gCond.subgoals[1].conditional, true)
  } finally {
    store.db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
