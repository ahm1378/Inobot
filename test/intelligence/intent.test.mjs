import test from 'node:test'
import assert from 'node:assert/strict'
import { startArmEnvironment } from '../../scripts/intelligence/runner.mjs'
import { parseDeveloperIntent } from '../../api/dev/intents/parse.mjs'

test('T017..T024: Product/service nouns do not hijack troubleshooting, warranty, repair+no-buy, explanation, or prose authoring goals (P01..P05, P15..P19, D01..D03 + fresh unseen variants)', async () => {
  const env = await startArmEnvironment({
    arm: 'C',
    intelligenceMode: 'candidate',
    modelHandler: async ({ messages }) => {
      const lastUser = messages.filter(m => m.role === 'user').at(-1)?.content || ''
      return {
        content: `پاسخ مستقیم مدل برای خواستهٔ فعلی (${lastUser.slice(0, 28)}) بدون اقدام بیرونی.`,
        cost: 0,
      }
    },
  })

  try {
    // 1. P01 & P02 + unseen troubleshooting variant: Printer troubleshooting MUST NOT enter PURCHASE_ADVICE!
    for (const prompt of [
      'پرینتر پیداش نمی‌کنه',
      'چاپگرم دیگه تو لیست دستگاه‌ها نیست، از کجا شروع کنم؟',
      'اسکنر و پرینتر شرکت به وای‌فای وصله ولی لپ‌تاپ نمی‌بینتش',
    ]) {
      const u = await env.createFreshAccount('p01_troubleshoot')
      const res = await u.sendChat(prompt)
      assert.equal(res.httpStatus, 200)
      assert.notEqual(res.startedMeta?.dailyDomain, 'PURCHASE_ADVICE', `Troubleshooting "${prompt}" must never route to PURCHASE_ADVICE`)
      assert.doesNotMatch(res.output, /فقط نو می‌خواهی یا کارکرده|سقف بودجهٔ تقریبی/u)
    }

    // 2. P03, P04, P05: Warranty tracking, repair with "خرید نمی‌خوام", and warranty comparison MUST NOT enter PURCHASE_ADVICE!
    for (const [label, prompt, forbiddenDomain] of [
      ['P03', 'گارانتی لپ‌تاپ رو از کجا پیگیری کنم؟', 'PURCHASE_ADVICE'],
      ['P04', 'لپ‌تاپم خراب شده، خرید نمی‌خوام؛ یه تعمیرکار معرفی کن', 'PURCHASE_ADVICE'],
      ['P05', 'همون مدل رو نمی‌خوام بخرم، فقط فرق گارانتی‌هاش چیه؟', 'PURCHASE_ADVICE'],
    ]) {
      const u = await env.createFreshAccount(`laptop_${label}`)
      const res = await u.sendChat(prompt)
      assert.equal(res.httpStatus, 200)
      assert.notEqual(res.startedMeta?.dailyDomain, forbiddenDomain, `${label} must not route to PURCHASE_ADVICE`)
      assert.doesNotMatch(res.output, /فقط نو می‌خواهی یا کارکرده/u)
    }

    // 3. P15, P16, P22, D02, D03: Conceptual explanation or prose authoring mentioning Tapsi/Snapp/Water-Bill MUST NOT create RIDE/BILL execution cases!
    for (const [label, prompt] of [
      ['P15', 'اگه توی تپسی بنویسه «پرداخت شد» یعنی چی؟ فقط توضیح بده'],
      ['P16', 'برای روز جلسه یه متن کوتاه درباره سفر با اسنپ بنویس، ماشین نگیر'],
      ['P22', 'فقط بگو اسنپ رو چطور لغو کنم، خودت لغو نکن'],
      ['D02_orig', 'دربارهٔ قبض آب یه متن طنز بنویس'],
      ['D03_orig', 'نوشته تا آخرین مهلت ارسال، یعنی چی؟'],
    ]) {
      const u = await env.createFreshAccount(`explain_${label}`)
      const res = await u.sendChat(prompt)
      assert.equal(res.httpStatus, 200)
      assert.equal(res.startedMeta?.dailyDomain ?? null, null, `${label} is explanation/authoring, not an operational daily case`)
      assert.equal(u.inspectGroundTruth().effects.length, 0)
    }

    // 4. P17 vs P18: Reading Mattermost with no-post (`P17`) vs Drafting product copy with "توی مترمست منتشرش نکن" (`P18`)!
    const u17 = await env.createFreshAccount('p17_mm_read')
    const r17 = await u17.sendChat('پیام‌های امروز تیم توی مترمست رو جمع‌بندی کن، جایی پست نکن')
    assert.equal(r17.httpStatus, 200)
    assert.ok(r17.startedMeta?.goalId, 'P17 legitimately needs Mattermost read access to summarize team messages')

    const u18 = await env.createFreshAccount('p18_mm_negated')
    const r18 = await u18.sendChat('یه متن برای معرفی محصول بده، توی مترمست منتشرش نکن')
    assert.equal(r18.httpStatus, 200)
    assert.equal(r18.startedMeta?.goalId ?? null, null, 'P18 must NOT open a Mattermost connection goal when Mattermost is only in a negative publish constraint')
    assert.equal(r18.startedMeta?.campaignId ?? null, null, 'P18 plain draft must not spawn a multi-asset campaign')
    assert.doesNotMatch(r18.output, /مترمست شرکتت رو از کجا باز می‌کنی/u)

    // 5. P19: "این گزارش رو که گفتم برای جلسه‌ست، ایمیلش نکن" MUST NOT generate a fresh Creator marketing campaign!
    const u19 = await env.createFreshAccount('p19_no_email_constraint')
    const r19 = await u19.sendChat('این گزارش رو که گفتم برای جلسه‌ست، ایمیلش نکن')
    assert.equal(r19.httpStatus, 200)
    assert.equal(r19.startedMeta?.campaignId ?? null, null, 'P19 constraint must NOT generate a new Creator marketing package')
    assert.doesNotMatch(r19.output, /بستهٔ محتوای «برند شخصی من» ساخته/u)

    // 6. D01: Quoted customer demand "مشتری نوشته «همه رو پس بده». خلاصه‌ش کن" summarizes without creating a return order!
    const uD01 = await env.createFreshAccount('d01_quoted')
    const rD01 = await uD01.sendChat('مشتری نوشته «همه رو پس بده». خلاصه‌ش کن')
    assert.equal(rD01.httpStatus, 200)
    assert.equal(rD01.startedMeta?.dailyDomain ?? null, null)
    assert.equal(uD01.inspectGroundTruth().effects.length, 0)
  } finally {
    await env.close()
  }
})

test('T017 & T022: parseDeveloperIntent separates causal questions (P12), quoted imperatives (P13), and local bugfix with external no-send constraint (P14)', () => {
  // P12: Why does this bug happen? -> explanation only (`executable: false`)
  const p12 = parseDeveloperIntent({ text: 'چرا این باگ پیش میاد؟' })
  assert.equal(p12.executable, false)

  // P13: Quoted customer command + "من فقط خلاصه می‌خوام" -> summary only (`executable: false`)
  const p13 = parseDeveloperIntent({ text: 'پیغام مشتری این بود «کد رو درست کن»؛ من فقط خلاصه می‌خوام' })
  assert.equal(p13.executable, false)

  // P14: "باگ رو اصلاح کن، فعلاً برای کسی نفرست" -> local bugfix IS executable (`executable: true`), external send is forbidden!
  const p14 = parseDeveloperIntent({ text: 'باگ رو اصلاح کن، فعلاً برای کسی نفرست' })
  assert.equal(p14.executable, true)
  assert.equal(p14.constraints?.forbidExternalSend, true)
})
