import {normalize} from '../memory/language.mjs'

// A negative signal can withhold an implicit route or reject a draft. It
// never grants permission, establishes evidence, or initiates a second action.
const steering=/(?:^|\n)[ \t]*تغییر مسیر از این مرحله به بعد\s*[—–-]\s*/u
const quoted=/^[ \t]*>[^\n]*|\x60\x60\x60[\s\S]*?(?:\x60\x60\x60|$)|«[^»]*»|“[^”]*”|"[^"\n]*"|\x60[^\x60\n]*\x60/gmu
const fold=text=>normalize(text).replace(/[آأإ]/gu,'ا').replace(/[’‘]/gu,"'").replace(/[*_]/g,'')
  .replace(/پرومپت/gu,'پرامپت').replace(/انتی ?گرا?ویتی|anti[ -]?gravity/gu,'agy')
function request(input){
  if(typeof input!=='string')return ''
  const raw=input.slice(-16000).split(steering).at(-1)
  const outer=fold(raw.replace(quoted,' ')).replace(/^(?:(?:ببین|سلام|میشه|لطفا|please|hey|hi)[ ,،]+)+/u,'')
  // A quotation with no surrounding instruction is not an implicit launch.
  return outer||(/^\s*(?:«|“|"|>|\x60)/u.test(raw)?null:'')
}

const command=/^\/(?:agy|bug|repo)(?:\s|$)/u
const reported=[
  /این چه (?:جواب|پاسخ)|چه (?:جواب|پاسخ)یه|(?:این|همین) (?:جواب|پاسخ|متن|پرامپت).{0,55}(?:نقد کن|نظرت|چطوره|برام فرستاد|بهم داد|به من داد|بد بود|بده که)/u,
  /(?:جواب|پاسخ)(?:ش|ی)? (?:که )?(?:برام فرستاد|بهم داد|داده رو)|نظرت (?:درباره|راجع به|چیه)|به نظرت (?:این|چطور)/u,
  /\b(?:critique|review|rewrite|evaluate|what do you think (?:of|about)) (?:this|the following|my|that) (?:response|answer|prompt|reply|message)\b/u,
]
const hold=[
  /(?:^|[ ،,])(?:نساز|اجرا نکن|انجام نده|نسپار|واگذار نکن|نفرست|نگو به agy|به agy (?:فعلا )?(?:نده|نگو)|(?:بهش|دست به چیزی) نزن|دست نگه دار|فعلا دست نزن)(?=$|[ ،,.؟!])/u,
  /نمی ?خوام (?:خودت )?(?:اجرا کنی|بسازی|انجام بدی|به agy بدی)|قبل از (?:ارسال|اجرا|شروع).{0,40}تایید/u,
  /\b(?:do not|don't|never|no need to) (?:actually )?(?:build|run|execute|delegate|start|send|assign|implement|create)\b|\b(?:no execution|wait for (?:my )?approval)\b/u,
]
const guidance=[
  /^(?:(?:برام|بهم|به من|فقط|می ?تونی|بگو|می ?خوام بدونم|میشه|لطفا) )*(?:چطور(?:ی)?|چگونه|چجور(?:ی)?|ایا باید|چه پرامپتی|چی (?:بگم|بنویسم))(?= |$)/u,
  /فقط (?:نظر بده|توضیح|بگو|راهنمایی|مشورت|نقد کن|تحلیل کن)|یادم بده|اموزش بده|(?:توضیح بده|راهنمایی(?:م)? کن) (?:که )?چطور/u,
  /(?:دستورالعمل|راهنمای (?:اجرای|ساخت|نصب)|مراحل (?:اجرای|ساخت|نصب)|متن درخواست|متن پیام).{0,95}(?:بده|بنویس|تهیه کن|توضیح بده)/u,
  /(?:متن|جمله|پیام|پاسخ|پرامپت|دستور).{0,45}(?:ترجمه کن|نقد کن|بازنویسی کن)|^(?:translate|critique|rewrite) (?:this|the following)\b/u,
  /^(?:(?:can you|could you|tell me|just|please) )*(?:how (?:to|do i|can i|would i|should i)|what (?:prompt|should i))\b/u,
  /\b(?:explain|show me|teach me|walk me through) (?:how|the steps)|\b(?:instructions|advice|explanation|feedback|prompt) only\b/u,
  /\b(?:give|provide|write|draft|make)\b.{0,40}\b(?:instructions|tutorial|guide|steps)\b/u,
]
const delegation=[
  /(?:به (?:agy|خودش|اون|او|همون|دستیار)|بهش) (?:هم )?(?:(?:یه|یک|این|همین) )?(?:پرامپت )?(?:بد[هی]|بگ[وی]|بسپار|بفرست|واگذار کن)/u,
  /(?:بسپر|بسپار|بدی|بده|بفرست|واگذار کن) (?:(?:برای|به) )?(?:agy|بهش)|از agy (?:بخواه|بپرس)/u,
  /\b(?:ask|tell|have|let|instruct|use) agy\b|\b(?:delegate|send|pass|hand|assign|give)\b.{0,60}\bto agy\b/u,
]
const performPrompt=[
  /(?:پرامپت|prompt|همینو|اینو|همین رو|این رو).{0,64}(?:اجرا کن|انجام بده|بهش بده|برایش بفرست|پیگیری کن|خودت بساز)/u,
  /از این (?:پرامپت|prompt).{0,85}استفاده کن/u,
  /(?:خودت|بعد(?:ش)?|سپس) (?:هم )?(?:اجرا(?:ش)? کن|انجام(?:ش)? بده|پیگیری کن|بفرست|با agy بساز)/u,
  /\b(?:run|execute|apply|use|submit|send) (?:this |that |the |my )?(?:prompt|it)\b|\b(?:then|and) (?:run|execute|submit|send|implement) (?:it|the prompt)\b/u,
]
const prompt=/پرامپت(?:ی|ش|شو|شون|ها|هایی|و)?(?=$|[ ،,.؟!:])|\bprompts?\b/u
const author=/(?:بنویس|بدی|بده|بساز|تهیه کن|اماده کن|تولید کن|می ?خوام|می ?خواهم|ویرایش کن|اصلاح کن|بهتر(?:ش)? کن|بازنویسی کن|ترجمه کن|طراحی کن|تبدیل به)|\b(?:produce|write|draft|craft|prepare|design|generate|give|rewrite|edit|improve|translate|create|make|want|need|provide|compose|build)\b/u
const toolAboutPrompts=/پرامپت (?:ساز|نویسی|سازنده)|(?:کتابخانه|فروشگاه|مدیریت|ویرایشگر) (?:ی )?پرامپت|\bprompt (?:generator|library|manager|editor|builder|marketplace|engineering|app)\b/u
const matches=(list,text)=>list.some(re=>re.test(text))

// Examine the user's framing, not the imperatives in a pasted project brief.
// In particular, "write me a prompt for X" differs from "give X a prompt".
function advice(text){
  if(text===null)return true
  if(!text||command.test(text))return false
  const head=text.split(/[:：]/u,1)[0].slice(0,420)
  if(matches(reported,head)||matches(hold,head))return true
  if(matches(guidance,head)&&!/(?:بعد(?:ش)?|سپس|و خودت|and then|then you) (?:خودت |تو )?(?:اجرا|بساز|به agy|انجام|run\b|build\b|implement\b)/u.test(head))return true
  if(!prompt.test(head))return false
  if(/پرامپت (?:نده|نمی ?خوام|لازم نیست|ننویس)|\b(?:no prompt|don't give me a prompt|instead of a prompt)\b/u.test(head))return false
  if(toolAboutPrompts.test(head)||/(?:وب اپ|سایت|برنامه) بساز (?:که|برای).{0,45}(?:پرامپت|prompt)/u.test(head))return false
  if(/\bprompt to (?:give|send|pass|hand|submit) to agy\b/u.test(head))return true
  if(/پرامپت.{0,35}(?:بهم بده|به من بده|که خودم|تا خودم)|\b(?:for me to|i can|i could|i should) (?:paste|give|send|copy|run)\b/u.test(head))return true
  if(/پرامپت (?:رو |را )?بده (?:که|تا) /u.test(head)&&!/(?:به agy|بهش) (?:یه )?پرامپت/u.test(head))return true
  if(matches(delegation,head)||matches(performPrompt,head))return false
  return author.test(head)||/^(?:(?:یه|یک|فقط|خود|متن|a|the|only|just) )*(?:پرامپت|prompt)(?: |$)/u.test(head)
}
export function adviceOnly(input){
  return advice(request(input))
}

const act=/(?:بساز|درست کن|طراحی کن|پیاده ?سازی|برنامه ?نویسی کن|بنویس|اجرا(?:ش)? کن|انجام(?:ش)? بده|دیپلوی کن|تست کن|ادامه بده|پیگیری کن|تحویل بده|راه بنداز|راه اندازی کن|ایجاد کن|فایل.{0,40}اماده کن|باز کن|وصل شو|بسپار|بفرست|واگذار کن)|\b(?:build|write|implement|make|create|run|execute|deploy|install|test|fix|code|delegate|assign|continue|deliver|set up|do it|do this)\b/u
const deferral=[
  /(?:پرامپت|این (?:متن|کد|دستور|پیام|درخواست)|دستور(?:های|ات)? (?:زیر|بعدی)|کد (?:زیر|بالا)|متن (?:زیر|بالا)).{0,220}(?:کپی|پیست|جای ?گذاری|وارد(?: agy)?|قرار|اجرا|ارسال|تایپ|منتقل) (?:کن(?:ی|ید|ین)?|بده|بدی|دهید)/u,
  /(?:خودت(?:ون|ان)?|شخصا).{0,120}(?:(?:اجرا|پیاده ?سازی|کپی|پیست|وارد|نصب|دیپلوی) کن(?:ی|ید|ین)?|انجام بد(?:ه|ی|ید)|بساز(?:ی|ید)?)/u,
  /(?:پرامپت|این متن).{0,75}(?:به agy (?:بد(?:ه|ی|ید)|بفرست)|برا(?:ی|ش) agy بفرست)|پرامپت (?:برای اجرا|اماده برای کپی|قابل کپی)/u,
  /(?:پرامپت|این متن).{0,75}(?:بذار|بزن|بگذار)(?: |$)/u,
  /\b(?:copy|paste|enter|run|execute|submit) (?:and paste )?(?:the following |this |the |my |that )?(?:prompt|instructions|code|command|script|message|text)\b/u,
  /\b(?:copy|paste|put) (?:this|it|the following|that)\b.{0,75}\b(?:into|in|to) (?:your |the )?(?:agy|terminal|editor|ide|console|cli)\b/u,
  /\b(?:run|do|execute|build|deploy|paste|copy|implement) (?:this|it|the code|the project) (?:yourself|manually|on your own)\b|\b(?:ready.to.paste prompt|prompt (?:to|for) (?:paste|run|execution))\b/u,
]
const optional=/نیازی نیست|لازم نیست|نمی ?خواد خودت|برای (?:اجرای مجدد|تکرار|بازاجرا|دیدن خروجی|مشاهده نتیجه)|(?:اگر|اگه) (?:خواستی|می ?خوای)|\b(?:no need to|don't need to|do not need to|if you (?:want|wish)|optionally|to (?:rerun|repeat|reproduce|view|preview))\b/u
const prerequisite=/کد (?:تایید|ورود|اتصال|یک ?بارمصرف|[0-9]+ رقمی)|(?:صفحه|پنجره|برای) ورود|احراز هویت|\b(?:sign ?in|log ?in|authentication|pairing code|verification code|one.time code)\b/u

// Scan only a direct hand-back to the user. A real prerequisite (sign-in,
// approval, selecting a folder) or an optional rerun is not such a hand-back.
// Callers must also check execution receipts before deciding what to retry.
export function handoffFailure(input,final){
  const goal=request(input)
  if(!goal||typeof final!=='string'||!final.trim()||advice(goal))return false
  if(!command.test(goal)&&!act.test(goal)&&!matches(delegation,goal)&&!matches(performPrompt,goal))return false
  const reply=final.slice(0,32000).replace(quoted,' ')
  return reply.split(/[\n.!?؟؛]+/u).some(part=>{
    const line=fold(part)
    if(optional.test(line)||(!prompt.test(line)&&prerequisite.test(line)))return false
    return matches(deferral,line)
  })
}

const UNGROUNDED_INABILITY_RE =
  /(?:دسترسی\s+ندارم|نمی[\s‌]?تونم\s+(?:وصل|متصل)|نمی[\s‌]?توانم\s+(?:وصل|متصل)|امکان\s+اتصال\s+ندارم|\b(?:cannot|can't|do\s+not\s+have)\s+(?:connect|access)\b)/iu

/**
 * Action-vs-Text & Capability-Grounded Inability Policy (`T056`, `contracts/conversation.md`).
 * - Blocks copy-paste command deferral when execution was requested and is authorized.
 * - Allows direct inline text delivery when the user asked ONLY for text (`adviceOnly`).
 * - Requires a real capability/connection inspection receipt before claiming inability to connect/access.
 */
export function enforceActionAndCapabilityHonesty({
  input,
  draftReply,
  executionAuthorized = false,
  capabilityChecked = false,
}) {
  const textOnlyRequested = adviceOnly(input)
  if (textOnlyRequested) {
    return { ok: true, mode: 'direct_text', violation: null }
  }
  if (executionAuthorized && handoffFailure(input, draftReply)) {
    return {
      ok: false,
      mode: 'execute',
      violation: 'copy_paste_deferral_when_executable',
    }
  }
  if (!capabilityChecked && UNGROUNDED_INABILITY_RE.test(String(draftReply || ''))) {
    return {
      ok: false,
      mode: 'inspect_capability_first',
      violation: 'ungrounded_inability_without_capability_check',
    }
  }
  return { ok: true, mode: executionAuthorized ? 'execute' : 'assist', violation: null }
}
