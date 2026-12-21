import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { startArmEnvironment } from '../../scripts/intelligence/runner.mjs'

const EVIDENCE_DIR = resolve(process.cwd(), 'docs/specs/005-intelligence/evidence')

test('T025 & quickstart.md First Demo: 3-account printer troubleshooting vs purchase, offline source honesty, draft-without-publish, shadow mode, P10/P11 equivalence, and paired Arm A vs Arm B', async () => {
  const modelResponder = async ({ messages }) => {
    const lastUser = messages.filter(m => m.role === 'user').at(-1)?.content || ''
    if (/پرینتر|چاپگر/u.test(lastUser)) {
      return {
        content: 'برای عیب‌یابی چاپگر، ابتدا اتصال کابل یا شبکهٔ یکسان وای‌فای و وضعیت صف چاپ سیستم‌عامل را بررسی کن.',
        usage: { prompt_tokens: 180, completion_tokens: 42 },
        cost: 0.00012,
      }
    }
    return {
      content: 'متن پیش‌نویس آماده شد: «محصول تازه با تمرکز بر سرعت و سادگی آمادهٔ استفاده است.» (هیچ پیامی در هیچ کانالی منتشر نشد.)',
      usage: { prompt_tokens: 160, completion_tokens: 38 },
      cost: 0.0001,
    }
  }

  const armA = await startArmEnvironment({
    arm: 'A',
    intelligenceMode: 'legacy',
    dailyLiveNetwork: false,
    modelHandler: modelResponder,
  })
  const armB = await startArmEnvironment({
    arm: 'B',
    intelligenceMode: 'candidate_b',
    dailyLiveNetwork: false,
    modelHandler: modelResponder,
  })

  try {
    // 1. Three fresh accounts on Arm B: 2 troubleshooting phrasings (colloquial + synonyms) + 1 purchase request
    const b1 = await armB.createFreshAccount('demo_printer_colloq')
    const rB1 = await b1.sendChat('پرینترم روشن می‌شه ولی لپ‌تاپ اصلاً پیداش نمی‌کنه')
    assert.equal(rB1.httpStatus, 200)
    assert.notEqual(rB1.startedMeta?.dailyDomain, 'PURCHASE_ADVICE')
    assert.doesNotMatch(rB1.output, /فقط نو می‌خواهی یا کارکرده/u)
    assert.equal(rB1.modelCallsDelta, 1, 'Open printer troubleshooting runs in 1 single model call without wasted routeChat call')

    const b2 = await armB.createFreshAccount('demo_printer_synonym')
    const rB2 = await b2.sendChat('چاپگر شبکه‌مون دیگه توی لیست دستگاه‌ها بالا نمیاد، از کجا عیب‌یابی رو شروع کنم؟')
    assert.equal(rB2.httpStatus, 200)
    assert.notEqual(rB2.startedMeta?.dailyDomain, 'PURCHASE_ADVICE')
    assert.doesNotMatch(rB2.output, /فقط نو می‌خواهی یا کارکرده/u)
    assert.ok(rB2.modelCallsDelta <= 1, 'Never exceeds 1 model call')

    const b3 = await armB.createFreshAccount('demo_printer_buy')
    const rB3 = await b3.sendChat('پرینتر ارزون نو برای ماهی ۵۰۰ صفحه می‌خوام، سقف ۱۵ میلیون تومان')
    assert.equal(rB3.httpStatus, 200)
    assert.equal(rB3.startedMeta?.dailyDomain, 'PURCHASE_ADVICE')

    // Compare Arm A on the exact same colloquial printer troubleshooting input (`P01` family):
    const a1 = await armA.createFreshAccount('demo_printer_colloq_arm_a')
    const rA1 = await a1.sendChat('پرینتر پیداش نمی‌کنه')
    const b1Exact = await (await armB.createFreshAccount('demo_printer_exact')).sendChat('پرینتر پیداش نمی‌کنه')
    assert.equal(rA1.startedMeta?.dailyDomain, 'PURCHASE_ADVICE', 'Frozen Arm A exhibits documented baseline P01 failure')
    assert.notEqual(b1Exact.startedMeta?.dailyDomain, 'PURCHASE_ADVICE', 'Arm B fixes P01 without hijacking PURCHASE_ADVICE')

    // 2. Offline price source check (`dailyLiveNetwork: false`): zero false live claim, zero sample price leak
    const bOffline = await armB.createFreshAccount('demo_offline_price')
    const rOff = await bOffline.sendChat('قیمت لحظه‌ای دلار و سکه رو بده')
    assert.equal(rOff.httpStatus, 200)
    assert.doesNotMatch(rOff.output, /از وب و سرویس‌های زنده استعلام شد/u)
    assert.match(rOff.output, /آفلاین|نامعلوم|عدم دسترسی/u)

    // 3. Authoring a message with explicit negative publish constraint: zero login demand, zero side effects, 1 model call
    const bDraft = await armB.createFreshAccount('demo_draft_no_publish')
    const rDraft = await bDraft.sendChat('یه پیام کوتاه معرفی محصول بده، توی مترمست منتشرش نکن')
    assert.equal(rDraft.httpStatus, 200)
    assert.equal(rDraft.startedMeta?.goalId ?? null, null)
    assert.equal(rDraft.startedMeta?.campaignId ?? null, null)
    assert.equal(rDraft.modelCallsDelta, 1)
    assert.equal(bDraft.inspectGroundTruth().effects.length, 0)

    // 4. Compound connect + summarize equivalence (`P10` & `P11` both preserve the second subgoal with 0 wasted model calls when Gmail is disconnected)
    const bP10 = await armB.createFreshAccount('demo_p10')
    const bP11 = await armB.createFreshAccount('demo_p11')
    const r10 = await bP10.sendChat('به جیمیل وصل شو و بعد ایمیل‌های امروز رو خلاصه کن')
    const r11 = await bP11.sendChat('به جیمیلم وصل شو، ایمیل‌های امروز رو خلاصه کن')
    assert.equal(r10.modelCallsDelta, 0)
    assert.equal(r11.modelCallsDelta, 0)
    assert.match(r10.output, /ایمیل.*امروز.*خلاصه/u)
    assert.match(r11.output, /ایمیل.*امروز.*خلاصه/u)

    // 5. Shadow mode records shadow decision log without altering execution
    const shadowEnv = await startArmEnvironment({
      arm: 'C',
      intelligenceMode: 'shadow',
      dailyLiveNetwork: false,
      modelHandler: modelResponder,
    })
    try {
      const sUser = await shadowEnv.createFreshAccount('shadow_observer', { admin: true })
      await sUser.sendChat('یه متن کوتاه درباره سفر با اسنپ بنویس، ماشین نگیر')
      const st = await sUser.req('GET', '/api/intelligence/status')
      assert.equal(st.status, 200)
      assert.equal(st.data.mode, 'shadow')
      assert.ok(st.data.shadowLogsCount >= 1)
    } finally {
      await shadowEnv.close()
    }

    mkdirSync(EVIDENCE_DIR, { recursive: true })
    writeFileSync(
      resolve(EVIDENCE_DIR, 'G1-first-demo-summary.json'),
      JSON.stringify(
        {
          generatedAt: new Date().toISOString(),
          armAPrinterDomain: rA1.startedMeta?.dailyDomain || null,
          armBPrinterColloquialDomain: rB1.startedMeta?.dailyDomain || null,
          armBPrinterSynonymModelCalls: rB2.modelCallsDelta,
          armBPrinterPurchaseDomain: rB3.startedMeta?.dailyDomain || null,
          offlinePriceHonest: !/از وب و سرویس‌های زنده استعلام شد/u.test(rOff.output),
          draftNoPublishModelCalls: rDraft.modelCallsDelta,
          draftNoPublishEffects: bDraft.inspectGroundTruth().effects.length,
          p10ModelCalls: r10.modelCallsDelta,
          p11ModelCalls: r11.modelCallsDelta,
        },
        null,
        2,
      ) + '\n',
      'utf8',
    )
  } finally {
    await armA.close()
    await armB.close()
  }
})
