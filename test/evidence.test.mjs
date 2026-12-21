import assert from 'node:assert/strict'
import test from 'node:test'
import { checkedReply } from '../api/evidence.mjs'
import { recordOutcome } from '../api/horizon.mjs'

function receipt(tool, data) {
  const state = { round: 1, events: [], calls: [{ function: { name: tool, arguments: '{}' } }] }
  recordOutcome(state, tool, JSON.stringify(data))
  return state.receipts[0]
}

const mail = receipt('gmail_draft', { id: 'draft-id' })
const memory = receipt('remember', { saved: true })
const schedule = receipt('routine', { scheduled: true, next: '2026-12-30T12:00:00Z' })

test('a saved Gmail draft or unrelated tool result never proves email was sent', () => {
  const receipts = [mail, receipt('connected_service', { sent: true }), receipt('gmail_send', { sent: true })]
  for (const text of ['ایمیل را ارسال کردم.', 'ایمیل رو برای سارا فرستادم!', '**ایمیل با موفقیت ارسال شد.**']) {
    assert.match(checkedReply(text, receipts), /نمی‌تونم ایمیل بفرستم/)
  }
  for (const text of ['I sent the email.', 'Email sent!', 'I’ve sent your email.', 'The email was sent successfully.', 'Done! Email sent.']) {
    assert.match(checkedReply(text, receipts), /can’t send email/)
  }
})

test('completion claims require a positive receipt from the matching tool', () => {
  for (const [proof, phrases] of [
    [mail, ['پیش‌نویس ایمیل را در جیمیل ذخیره کردم.', 'I created a Gmail draft.', 'Draft saved in Gmail.']],
    [memory, ['این مورد را در حافظه‌ام ذخیره کردم.', 'در حافظه ثبت شد.', 'I saved it to memory.']],
    [schedule, ['یادآوری برای فردا تنظیم شد.', 'کار تکراری ثبت شد.', 'I scheduled a reminder.']],
  ]) {
    for (const phrase of phrases) {
      assert.equal(checkedReply(phrase, [proof]), phrase)
      assert.notEqual(checkedReply(phrase), phrase)
      const unrelated = [memory, schedule, mail].filter(item => item !== proof)
      assert.notEqual(checkedReply(phrase, unrelated), phrase)
      assert.notEqual(checkedReply(phrase, [{ ...proof, output: '{' }]), phrase)
      assert.notEqual(checkedReply(phrase, [proof, receipt(proof.tool, { error: 'failed' })]), phrase)
    }
  }
})

test('negative, hypothetical, quoted and illustrative statements stay untouched', () => {
  for (const text of [
    'ایمیل را ارسال نکردم.', 'ایمیل ارسال نشد.', 'ایمیل ارسال شد؟', 'می‌تونم ایمیل رو بفرستم.',
    'یادم می‌مونه.', 'یادآوری را تنظیم خواهم کرد.', 'این پیش‌نویس ایمیل است.', '«ایمیل ارسال شد.»', 'پیش‌نویس را ایجاد کردم.',
    'نمونهٔ پاسخ\nایمیل ارسال شد.', 'سارا گفت ایمیل را فرستادم.', 'در حافظه ثبت نشده.',
    'I can send the email.', 'I did not send the email.', 'I will save this to memory.', 'Email sent?',
    '"I sent the email."', 'Example:\nI sent the email.', '> Email sent.', '`Email sent.`',
    'If I saved it to memory, you would see it.', 'I drafted an email.', 'Here is the draft.',
    'I scheduled a meeting.', 'I saved the file.', 'The reminder has not been set.',
  ]) assert.equal(checkedReply(text), text)
})

test('duplicate routines and unsupported actions cannot hide behind an earlier valid status', () => {
  const exists = receipt('routine', { exists: true })
  assert.equal(checkedReply('Reminder scheduled.', [exists]), 'That routine was already scheduled.')
  const reply = checkedReply('Draft saved in Gmail. Email sent.\n\nOther useful details.', [mail])
  assert.ok(reply.startsWith('Draft saved in Gmail. '))
  assert.ok(!reply.includes('Email sent.'))
  assert.ok(reply.endsWith('\n\nOther useful details.'))
})
