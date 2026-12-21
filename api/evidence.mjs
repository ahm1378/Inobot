import { normalize } from '../memory/language.mjs'

// Only direct, complete status sentences at the start of a reply. In
// particular, do not inspect examples or quoted source material later on.
const claims = [
  ['send',
    /^(?:من )?ایمیل(?:ت|تان| شما)?(?: را| رو)?(?: (?:به|برای) [\p{L}\d@._+-]+(?: [\p{L}]+)?)? (?:با موفقیت )?(?:ارسال کردم|فرستادم|ارسال شد|فرستاده شد|ارسال شده است)$/u,
    /^(?:i(?: have|'ve)? (?:just |successfully )?sent (?:the |your |an )?e-?mail|(?:the |your )?e-?mail (?:(?:has been|was) )?(?:successfully )?sent)(?: to [\w@.+-]+)?(?: successfully)?$/u],
  ['gmail_draft',
    /^(?:من )?پیش ?نویس(?: ایمیل)?(?: را| رو)? (?:(?:(?:در|توی|تو) (?:جیمیل|gmail) )?(?:با موفقیت )?(?:ذخیره|ثبت) (?:کردم|شد)|(?:در|توی|تو) (?:جیمیل|gmail) (?:ایجاد کردم|ایجاد شد|ساخته شد|ساختم))$/u,
    /^(?:i(?: have|'ve)? saved (?:the |your |a )?(?:email |gmail )?draft|(?:the |your )?(?:email |gmail )?draft (?:(?:has been|was) )?saved)(?: (?:in|to) gmail)?(?: successfully)?$|^i(?: have|'ve)? created (?:a |the )?(?:gmail draft|draft in gmail)$/u],
  ['remember',
    /^(?:من )?(?:(?:این|اینو|این مورد|این موضوع|این اطلاعات|اطلاعاتت|این نکته)(?: را| رو)? )?(?:(?:در|تو|توی) حافظه(?: ام| م)? (?:ذخیره|ثبت)|به حافظه(?: ام| م)? اضافه) (?:کردم|شد)$/u,
    /^(?:i(?: have|'ve)? (?:saved|added) (?:this|that|it|your preference|this information)|(?:it |this )?(?:was |has been )?saved) (?:in|to) (?:my )?memory$/u],
  ['routine',
    /^(?:من )?(?:یاد ?آوری|کار دوره ای|کار تکراری|برنامه تکراری)(?: را| رو)?(?: برای (?:فردا|امروز|هر روز|هر هفته))? (?:تنظیم|ثبت|زمان ?بندی|ایجاد) (?:کردم|شد)$/u,
    /^(?:i(?: have|'ve)? (?:set|scheduled|created) (?:a |the |your )?(?:daily |weekly )?(?:reminder|recurring task|routine)|(?:the |your )?(?:reminder|recurring task|routine) (?:(?:has been|was) )?(?:set|scheduled|created))(?: for tomorrow)?$/u],
]

const corrections = {
  send: ['از اینجا نمی‌تونم ایمیل بفرستم. می‌تونم متنش رو آماده کنم.', 'I can prepare the text, but I can’t send email from here.'],
  gmail_draft: ['نتونستم ذخیرهٔ پیش‌نویس رو تأیید کنم. بخش پیش‌نویس‌های جیمیل رو بررسی کن.', 'I can’t confirm the draft was saved. Please check Gmail Drafts.'],
  remember: ['نتونستم ذخیره شدن این مورد در حافظه رو تأیید کنم.', 'I can’t confirm this was saved to memory.'],
  routine: ['نتونستم ثبت برنامه رو تأیید کنم. قبل از ثبت دوباره، کارهای دوره‌ای رو بررسی کن.', 'I can’t confirm the schedule was saved. Check your routines before scheduling it again.'],
  exists: ['این برنامه از قبل ثبت شده بود.', 'That routine was already scheduled.'],
}

function proof(receipts, tool) {
  if (!Array.isArray(receipts)) return false
  const raw = receipts.findLast(item => item?.tool === tool)?.output
  let data
  try { data = typeof raw === 'string' ? JSON.parse(raw) : raw } catch { return false }
  if (!data || data.error || data.ok === false || data.success === false) return false
  if (tool === 'gmail_draft') return typeof data.id === 'string' && data.id.trim().length > 0
  if (tool === 'remember') return data.saved === true
  if (tool === 'routine') return data.scheduled === true || (data.exists === true && 'exists')
  return false
}

export function checkedReply(draft, receipts = []) {
  if (typeof draft !== 'string') return ''
  const parts = draft.split(/(\n+|(?<=[.!])\s+)/u)
  let corrected = false
  let preamble = false
  for (let i = 0; i < parts.length; i += 2) {
    const text = normalize(parts[i]).replaceAll('’', "'").replaceAll('**', '')
      .replace(/^(?:✅|✓)\s*/u, '').replace(/[.!]+$/u, '').trim()
    if (!text) continue
    if (i === 0 && /^(?:done|انجام شد)$/u.test(text)) {
      preamble = true
      continue
    }
    const lang = /[\u0600-\u06ff]/u.test(text) ? 0 : 1
    const match = claims.find(row => row[lang + 1].test(text))
    if (!match) break
    const verified = proof(receipts, match[0])
    if (verified === true) continue
    parts[i] = corrections[verified === 'exists' ? 'exists' : match[0]][lang]
    corrected = true
  }
  return corrected ? parts.slice(preamble ? 2 : 0).join('') : draft
}
