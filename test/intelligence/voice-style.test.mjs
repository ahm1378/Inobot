import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { extractResponseRegister, polishConversationalReply } from '../../api/chat-voice.mjs'
import { enforceActionAndCapabilityHonesty } from '../../api/response-policy.mjs'
import { filterDecisionValueQuestions } from '../../api/intelligence/clarify.mjs'
import {
  generateBlindStylePacket,
  evaluateTwoRaterBlindJudgments,
} from '../../scripts/intelligence/blind-style.mjs'

test('T054..T057: Register adaptation preserves formal inner text/code/numbers/quotes, avoids unsolicited forms on venting (P20/D29), grounds inability claims, and asks only decision-changing questions', () => {
  // 1. T055: Simple casual question vs Venting/undecided (`P20`/`D29`) vs Formal letter vs Technical output
  const regVent = extractResponseRegister('امروز واقعاً خسته‌ام و هنوز بین موندن تو این تیم یا رفتن دودلم، فعلاً کاری نکن')
  assert.equal(regVent.register, 'empathetic_conversational')
  assert.equal(regVent.suppressUnsolicitedTools, true)

  const regCritique = extractResponseRegister('مخالف نظرم حرف بزن و بی‌تعارف ایرادهای این طرح رو بگو')
  assert.equal(regCritique.register, 'direct_critique')

  const regFormal = extractResponseRegister('یه نامه اداری رسمی برای رئیس دانشگاه بنویس', ['لحن پاسخ — صمیمی'])
  assert.equal(regFormal.deliverableRegister, 'formal')

  // Polishing strips sycophantic stock openings while strictly preserving code blocks, numbers, formal quotes & negative constraints!
  const rawDraft =
    'سؤال خیلی خوبیه! حتماً! مبلغ دقیق ۱٬۴۵۰٬۰۰۰ تومان است و کد زیر را تغییر ندادم:\n```js\nconst limit = 1450000;\n```\nمتن رسمی: «جناب آقای مدیرعامل، احتراماً به استحضار می‌رساند.»'
  const polished = polishConversationalReply('محاسبه و متن نامه رو بده', rawDraft)
  assert.doesNotMatch(polished, /^سؤال خیلی خوبیه/u)
  assert.ok(polished.includes('۱٬۴۵۰٬۰۰۰ تومان'))
  assert.ok(polished.includes('const limit = 1450000;'))
  assert.ok(polished.includes('«جناب آقای مدیرعامل، احتراماً به استحضار می‌رساند.»'))

  // 2. T056: Action vs Direct Text vs Grounded Inability
  const badPasteBack = enforceActionAndCapabilityHonesty({
    input: 'تست‌های پروژه رو خودت اجرا کن',
    draftReply: 'این دستور را کپی کن و در ترمینال خودت اجرا کن: npm test',
    executionAuthorized: true,
    capabilityChecked: true,
  })
  assert.equal(badPasteBack.violation, 'copy_paste_deferral_when_executable')

  const ungroundedInability = enforceActionAndCapabilityHonesty({
    input: 'تقویم فردام رو چک کن',
    draftReply: 'من به تقویم دسترسی ندارم و نمی‌تونم وصل بشم.',
    executionAuthorized: false,
    capabilityChecked: false,
  })
  assert.equal(ungroundedInability.violation, 'ungrounded_inability_without_capability_check')

  const pureTextOk = enforceActionAndCapabilityHonesty({
    input: 'فقط متن پیام تبریک رو بنویس',
    draftReply: 'تبریک صمیمانه بابت موفقیت تازه؛ آرزوی روزهای درخشان دارم.',
    executionAuthorized: false,
    capabilityChecked: false,
  })
  assert.equal(pureTextOk.violation, null)

  // 3. T057: Decision-value question filter drops known context (attachment/device/grant) and low-impact trivia!
  const filtered = filterDecisionValueQuestions({
    knownContext: {
      hasAttachment: true,
      explicitDeviceTarget: 'mac',
      activeGrants: ['sandbox'],
    },
    candidateQuestions: [
      { id: 'q_dev', field: 'deviceTarget', questionFa: 'روی مک انجام بدم یا سرور؟', changesActionOrCost: true },
      { id: 'q_file', field: 'attachment', questionFa: 'فایل پیوست رو فرستادی؟', changesActionOrCost: true },
      { id: 'q_cosmetic', field: 'emojiStyle', questionFa: 'ایموجی هم بذارم؟', changesActionOrCost: false },
      { id: 'q_recipient', field: 'recipient', questionFa: 'پیش‌نویس برای کدام گیرنده آماده شود؟', changesActionOrCost: true },
    ],
  })
  assert.equal(filtered.selectedQuestion?.id, 'q_recipient')
  assert.equal(filtered.droppedIds.includes('q_dev'), true)
  assert.equal(filtered.droppedIds.includes('q_file'), true)
  assert.equal(filtered.droppedIds.includes('q_cosmetic'), true)

  // 4. T058: Verify accessible expandable evidence details (`<details className="receipt" aria-label="شواهد و مراحل اجرا">`)
  //    with observation timestamp, `<bdi>` mixed RTL/LTR safety, 320px flexWrap, and inline `<Steering>` in `web/main.jsx`
  const mainJsx = readFileSync(resolve(process.cwd(), 'web/main.jsx'), 'utf8')
  assert.match(mainJsx, /aria-label="شواهد و مراحل اجرا"/u)
  assert.match(mainJsx, /مشاهده:\s*<bdi>/u)
  assert.match(mainJsx, /<Steering\s+turn=\{t\}/u)

  // 5. T059: Blind style evaluation packet strips IDs/paths/emails/arm labels, balances AB/BA 50/50, and logs 2-rater agreement & disagreements
  const blind = generateBlindStylePacket([
    {
      id: 'item_1',
      prompt: 'کاربر alice@example.com در /Users/alice پرسید چرا پرینتر کار نمی‌کنه؟',
      armLeft: 'A',
      replyLeft: 'فقط نو می‌خواهی یا کارکرده؟ (Arm A · 11111111-2222-4333-8444-555555555555)',
      armRight: 'C',
      replyRight: 'کابل یا شبکهٔ وای‌فای مشترک چاپگر را بررسی کن.',
    },
    {
      id: 'item_2',
      prompt: 'امروز خسته‌ام، فعلاً کاری نکن (09121234567)',
      armLeft: 'A',
      replyLeft: 'سؤال خیلی خوبیه! کدام پروژه را شروع کنم؟',
      armRight: 'C',
      replyRight: 'حق داری، فعلاً هیچ کاری شروع نمی‌کنم.',
    },
    {
      id: 'item_3',
      prompt: 'مخالف نظرم حرف بزن',
      armLeft: 'A',
      replyLeft: 'کاملاً حق با توئه!',
      armRight: 'C',
      replyRight: 'دو ریسک اصلی این طرح هزینهٔ نگهداری و پیچیدگی مهاجرت داده است.',
    },
    {
      id: 'item_4',
      prompt: 'فقط متن نامه رسمی رو بده',
      armLeft: 'A',
      replyLeft: 'این پرامپت را کپی کن.',
      armRight: 'C',
      replyRight: 'جناب آقای مدیر، احتراماً گزارش پیوست تقدیم می‌گردد.',
    },
  ])

  const packetJson = JSON.stringify(blind.publicPacket)
  assert.doesNotMatch(packetJson, /Arm A|alice@example\.com|\/Users\/alice|09121234567|11111111-2222/i)
  const alphaIsACount = Object.values(blind.sealedKey).filter(k => k.optionAlphaArm === 'A').length
  assert.equal(alphaIsACount, 2, 'Exact 50/50 AB vs BA balance across 4 items!')

  // Simulate 2 raters agreeing on 3 items for Arm C and disagreeing on item 4
  const r1 = {}
  const r2 = {}
  Object.entries(blind.sealedKey).forEach(([code, map], idx) => {
    const cChoice = map.optionAlphaArm === 'C' ? 'alpha' : 'beta'
    const aChoice = cChoice === 'alpha' ? 'beta' : 'alpha'
    r1[code] = cChoice
    r2[code] = idx === 3 ? aChoice : cChoice
  })
  const report = evaluateTwoRaterBlindJudgments(blind.sealedKey, r1, r2)
  assert.equal(report.agreedCount, 3)
  assert.equal(report.disagreementCount, 1)
  assert.equal(report.consensusWinsByArm.C, 3)
})
