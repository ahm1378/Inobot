import {validProduct} from './local-apps.mjs'

// Only intercept a question or a request to connect the Mac itself. Any
// actual task involving its screen belongs to the normal planner.
export function macAccess(text){
  const phrase=text.replace(/[،,؟?!؛:.]/gu,' ').replace(/ +/g,' ').trim()
  if(phrase.length>160)return false
  if(/^(?:can you |do you |are you |please |is |check |connect to )+(?:(?:access|control|see|have access to|connected to|my|the|mac|macbook|screen|connected|online|desktop) ?)+$/u.test(phrase))
    return /\bmac(?:book)?\b/u.test(phrase)
  if(!/(?:^| )(?:مکم?|مک ?بوکم?)(?: |$)/u.test(phrase)||!/(?:دسترسی|وصل|متصل|کنترل|اختیار|اجازه|آنلاین|می ?بینی|اشتراک)/u.test(phrase))return false
  return /^(?:(?:ببین|الان|من|خودم|منو|می|تونی|میتونی|به|داری|رو|را|مک|مکم|بوک|بوکم|مکبوک|مکبوکم|روی|صفحه|صفحهٔ|نمایش|نمایشگر|کامپیوتر|وضعیت|بگو|کامل|خودت|دسترسی|کنی|کن|اجازه|کنترل|کنترلش|اختیار|اشتراک|آیا|لطفا|بگیری|بگیر|هستی|هست|فعاله|فعال|وصلی|وصله|وصل|متصل|میشه|شو|بشی|آنلاین|آنلاینه|میبینی|بینی|چقدر|چیه|یا|نه)(?: |$))+$/u.test(phrase)
}

// A single public app name only. The client never receives the original message.
export function localIntent(text){
  if(text.length>170||/https?:|[\/\\@]|\b(?:then|and)\b| و | سپس | بعد |بسپار|بنویس|بساز|اجرا کن|انجام بده|نصب کن|بفرست|نمی ?خوام|نکن/.test(text))return
  const phrase=text.replace(/[،,؟?!؛:]/gu,' ').replace(/\.+$/u,'').replace(/ +/g,' ').trim()
  const names=phrase.match(/[a-z][a-z0-9_.+-]*/gi)||[]
  const en=!/[\u0600-\u06ff]/u.test(phrase)
  const learn=/یاد بگیر|یاد گرفتی|راهنما|دستورها|دستورات|قابلیت|چه گزینه|\b(?:learn|commands|help|capabilities)\b/u.test(phrase)
  const device=/ترمینال|(?:^| )مکم?(?: |$)|روی سیستم|نصبه|نصب شده|\b(?:mac|cli|installed|terminal)\b/u.test(phrase)
  if(!learn&&!device)return
  let name
  if(en){
    const match=phrase.match(/^(?:(?:please|can you|check|is|whether|learn|how to use|the|help for|commands for|find|connect to|access|my) )+(.+?)(?: (?:cli|help|commands|installed|available|on my mac|in my terminal))*$/)
    if(!match)return
    name=match[1]
  }else{
    name=names.filter(n=>!['cli','help','mac','terminal'].includes(n)).join(' ')
    const remainder=phrase.replace(/[a-z][a-z0-9_.+-]*/gi,' ').replace(/ +/g,' ').trim()
    if(!learn&&!/(?:وصل|متصل|بررسی|چک کن|نصب|ببین|دسترسی|کانکت|پیدا کن|داری|می ?بینی)/u.test(remainder))return
    if(/برام بنویس|برام بگیر|بده به|بگو به|برام باز|باز کن|پخش کن|دانلود کن|حذف کن|بخون|ذخیره کن|ترجمه کن|قطع کن|وصل نشو|چرا |خطا|مشکل/u.test(remainder))return
    if(!name||!phrase.includes(name))return
  }
  if(!validProduct(name))return
  return {query:name,local:true,learn,section:'devices'}
}

const features={'open-documents':'باز کردن سند','open-links':'باز کردن لینک',AppleScript:'خودکارسازی با AppleScript'}
export async function inspectLocal(ctx,uid,req){
  if(!ctx.localApps||!validProduct(req.query))return
  const data=await ctx.localApps.inspect(uid,req.query,{learn:req.learn===true})
  if(!data)return
  const name='\x60'+req.query+'\x60'
  if(data.state==='not_found')return req.local?{state:data.state,answer:name+' رو توی برنامه‌ها و ابزارهای معمول مک پیدا نکردم. می‌تونی اسم دقیقش رو بفرستی یا از «پیدا کردن راه اتصال» استفاده کنی.'}:undefined
  if(data.state!=='installed')return req.local?{state:'unknown',answer:'الان از مک نتیجهٔ قطعی نگرفتم. کمی بعد دوباره امتحان کن.'}:undefined
  const label=data.kind==='app'?'برنامه':'ابزار ترمینال'
  const version=data.version?' نسخهٔ '+data.version:''
  let answer=label+' '+name+version+' روی مکت نصبه.'
  if(req.learn&&data.commands?.length){
    const names=data.commands.slice(0,6).map(k=>features[k]||'\x60'+k+'\x60')
    answer+=' '+(data.kind==='app'?'قابلیت‌های ثبت‌شدهٔ برنامه رو بررسی کردم.':
      data.manual?'راهنمای نصب‌شده روی مک رو بدون اجرای برنامه خوندم.':
      data.cached?'راهنمای همین نسخه رو قبلاً خوندم.':'راهنمای خودش رو خوندم.')+' '+names.join('، ')+'.'
    if(data.kind==='cli'&&!data.cached&&data.versionVerified)answer+=' شمارهٔ نسخه رو هم با خود برنامه چک کردم.'
  }else if(req.learn){
    answer+=' راهنمای قابل تأیید نگرفتم. برای خواندن راهنمای ابزارهای ترمینال باید اسمش رو روی مک مجاز کنی.'
  }else answer+=' نصبش رو تأیید کردم. هنوز دسترسی به حساب یا کنترل برنامه بررسی نشده.'
  return {state:'installed',answer}
}
