import {z} from 'zod'
import {referenceTarget,referenceJob,referencePrompt,matchingResult,numericJSON,referenceAnswer} from './result-check.mjs'
import {localReview} from './quality.mjs'
import {isSecret} from './tools.mjs'

const format=z.toJSONSchema(referenceAnswer,{target:'draft-7'})
delete format.$schema
const restricted=/https?:|ارسال|ایمیل|جیمیل|پیام بده|زمان‌بندی کن|منتشر|پی‌دی‌اف|تلگرام|اپلود|آپلود|میزکار|کامپیوتر|مرورگر|حافظه|فردا|pdf|publish|upload|send|[eg]mail|device|browser|remember/i
// This short path is only for self-contained, expressly named numerical
// downloads. A request involving accounts, prior tools or devices still
// needs the regular planner. Rechecking consumes one approved local step.
export function candidate(s,artifacts){
  if(!localReview(s)||s.revisionPending||restricted.test(s.input))return
  const files=s.observations.at(-1).value.files
  if(!Array.isArray(files)||!files.length||!files.every(f=>f.verified))return
  const published=artifacts.list(s.uid,s.id).filter(r=>files.some(f=>r.name===f.name)&&s.drafts?.includes(r.id))
  const values=Object.fromEntries(published.map(r=>[r.name,artifacts.file(s.uid,r.id).text]))
  const name=referenceTarget(s.input,values)
  if(!name)return
  const named=s.input.match(/[\p{L}\d_-]+\.(?:json|csv|txt|md|log)\b/gu)||[]
  if(!named.length||!named.every(n=>Object.hasOwn(values,n)))return
  return {name,text:values[name]}
}
// A disagreement is evidence against either calculation. Only arbitrate a
// single draft with an unspent grant. A third program never sees prior values.
async function arbitrate(s,target,{ask,signal,forge,stage,artifacts,guard}){
  const audit=s.cross
  if(s.inside<1||!s.inside||audit.arbitrated||s.drafts?.length!==1)return
  audit.arbitrated=true
  s.inside--
  stage(s,'دارم اختلاف دو محاسبه رو با روش سوم بررسی می‌کنم')
  const messages=referencePrompt(s.input,target.name)
  messages[0].content+=' Use a separate direct simulation or enumerator, with explicit checks of precedence and boundary cases. Keep code concise. Use goal.txt for input.'
  const reply=await ask(s,messages,[],false,format)
  signal.throwIfAborted()
  guard()
  let job
  try{
    if(!reply?.content||isSecret(reply.content)||reply.tool_calls?.length)return
    job=referenceJob(JSON.parse(reply.content.trim().replace(/^\x60{3}(?:json)?\s*|\s*\x60{3}$/gi,'')),s.input)
  }catch{return}
  const result=await forge(job,signal)
  signal.throwIfAborted()
  guard()
  const third=result.files?.['reference.json']??result.files?.[target.name]
  if(!result.ok||result.tests!==1||numericJSON(third)===undefined)return
  if(matchingResult(target.text,third)){
    audit.reference=third
  }else if(matchingResult(audit.reference,third)){
    // Only the file backed by this turn's one workspace draft can change.
    const files=artifacts.publish(s.uid,s.id,{[target.name]:third},s.drafts)
    if(!files)return
    s.drafts=files.map(f=>f.id)
    if(s.workFiles)s.workFiles[target.name]=third
    s.revised=true
    const saved=s.observations.at(-1).value
    saved.samples=[{name:target.name,preview:third.slice(0,480).toWellFormed(),truncated:third.length>480}]
    saved.log='The previous candidate was superseded by two matching isolated computations. Only the new file is current.'
    const update=JSON.stringify(saved)
    const receipt=s.receipts.findLast(r=>r.tool==='workspace_run')
    if(receipt)receipt.output=update.slice(0,850).toWellFormed()
    const evidence=s.messages.findLast(m=>m.role==='tool')
    if(evidence)evidence.content=update
    audit.replaced=true
  }else{audit.disagreements=2;return}
  audit.status='agreed'
  s.events.push(audit.replaced?'فایل رو با جواب مشترک دو محاسبه اصلاح کردم':'دو محاسبه از سه محاسبه جواب اصلی رو تأیید کردن')
}
export async function independent(s,target,options){
  const {ask,signal,forge,stage,guard}=options
  if(!s.cross){
    if(!(s.inside>0))return
    s.inside--
    const {name}=target
    s.cross={name,status:'pending'}
    stage(s,'دارم از اول و با یک روش جدا نتیجه رو بررسی می‌کنم')
    const messages=referencePrompt(s.input,name)
    messages[0].content+=' Check the order and scope of each rule, ties, missing inputs and boundary cases. Do not copy data from any prior conversation.'
    const reply=await ask(s,messages,[],true,format)
    signal.throwIfAborted()
    guard()
    let job
    try{
      if(!reply?.content||isSecret(reply.content)||reply.tool_calls?.length)throw Error()
      job=referenceJob(JSON.parse(reply.content.trim().replace(/^\x60{3}(?:json)?\s*|\s*\x60{3}$/gi,'')),s.input)
    }catch{ s.cross.status='unavailable';return }
    const result=await forge(job,signal)
    signal.throwIfAborted()
    const text=result.files?.['reference.json']??result.files?.[name]
    if(!result.ok||result.tests!==1||numericJSON(text)===undefined){
      s.cross.status='unavailable'
      return
    }
    s.cross.reference=text
  }
  const audit=s.cross
  if(!audit.reference||audit.name!==target.name)return
  if(matchingResult(target.text,audit.reference)){
    audit.status='agreed'
    s.events.push('دو محاسبهٔ جداگانه به یک جواب رسیدن')
  }else{
    audit.status='conflict'
    audit.disagreements=(audit.disagreements||0)+1
    s.events.push('دو جواب متفاوت گرفتم')
    if(audit.disagreements===1)await arbitrate(s,target,options)
  }
}
export const unresolved='دو محاسبه جواب یکسان ندادن. فایل رو نگه داشتم، ولی نتیجه هنوز تأیید نشده. ترتیب شرط‌ها و موارد مرزی رو با هم بررسی کنیم.'
export function delivered(s){
  if(s.cross?.status==='agreed')return 'فایل آماده‌ست. دو محاسبهٔ جداگانه به یک نتیجه رسیدن. توضیح پایانی مدل کامل نشد.'
  return 'فایل ساخته شد و قالبش قابل خوندنه. بررسی نهایی کامل نشد، پس قبل از استفاده محتوای فایل رو بررسی کن.'
}
