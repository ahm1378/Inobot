import {randomUUID} from 'node:crypto'
import {normalize} from '../memory/language.mjs'
import {repairClass} from './quality.mjs'
import {fail} from './store.mjs'

// A closed vocabulary, not snippets or embeddings. A prompt, file, exception,
// model-supplied argument or tool output must never become an instruction.
const labels={
  csv:/\bcsv\b|سی اس وی/,json:/\bjson\b|جیسون/,pdf:/\bpdfs?\b|پی ?دی ?(?:اف|ایف)/,
  report:/گزارش|جدول|\b(?:report|table|summary)\b/,text:/\b(?:txt|markdown|md)\b|مارک داون|فایل متنی/,
  research:/مقاله|منبع|منابع|جستجو|جست و جو|پژوهش|https:\/\/|\b(?:paper|research|sources?|search)\b/,
  extract:/استخراج|بخون|بخوان|واکشی|\b(?:extract|read|parse)\b/,
  combine:/ترکیب|ادغام|مشترک|یکی کن|بچسبان|تجمیع|\b(?:merge|combine|join|intersection)\b/,
  compare:/مقایسه|تطبیق|تفاوت|رتبه|\b(?:compare|diff|rank|match)\b/,
  count:/مجموع|جمع بزن|بشمار|تعداد|میانه|میانگین|آمار|درصد|محاسبه|حساب کن|\b(?:total|sum|average|mean|median|count|calculate|percent)\b/,
  convert:/تبدیل|بازنویسی|\b(?:convert|transform|reformat)\b/,
  clean:/تکراری|یکسان سازی|پاکسازی|مرتب|فیلتر|\b(?:sort|filter|clean|deduplicate|duplicates?)\b/,
  optimize:/بهینه|کمترین|بیشترین|کوتاه ترین|زمان بندی|\b(?:optimal|optimi[sz]e|minimize|maximize|shortest|schedule)\b/,
  check:/اعتبارسنجی|راستی آزمایی|آزمون|تست کن|\b(?:validate|verify|audit|test)\b/,
}
const tools={
  search_sources:'جست‌وجوی منبع',search_positions:'جست‌وجوی موقعیت',read_page:'خواندن صفحه',read_paper:'بررسی مقاله',
  pdf_list:'یافتن سند',pdf_read:'خواندن سند',pdf_rank:'مقایسهٔ سندها',pdf_batch:'خواندن گروهی',
  workspace_run:'محاسبه و ساخت فایل',pdf_combine:'ترکیب صفحات',pdf_create:'ساخت پی‌دی‌اف',
}
const lessons={
  stdlib:['Use only standard-library imports.','انتخاب کتابخانهٔ در دسترس'],
  shape:['Inspect key names and value types in the actual inputs before indexing.','بررسی ساختار داده‌ها'],
  assertion:['Check boundary cases and totals independently. Keep the tests.','بررسی موارد مرزی و آزمون‌ها'],
  time:['Use a bounded algorithm and test its running time on smaller examples.','بررسی زمان اجرا روی نمونه‌های کوچک'],
  review:['Compare saved values and fields against the original requirements and check a counterexample.','تطبیق خروجی با خواستهٔ اصلی و جست‌وجوی مثال نقض'],
  files:['Write every declared file under its exact name within the size limit.','بررسی نام و اندازهٔ خروجی‌ها'],
  format:['Parse generated files back and validate their format.','بررسی قالب خروجی'],
  schema:['Validate arguments against the current tool schema.','بررسی ورودی ابزار'],
  general:['Check the failing step in isolation before attempting it again.','آزمایش دوبارهٔ مرحلهٔ ناموفق'],
}
const key='experience-v1'
const capacity=32
const inputs=new Set(['pdf_read','pdf_batch','pdf_rank','pdf_list','search_positions','search_sources','read_page','read_paper'])
const match=(row,tags)=>{
  const shared=row.tags.filter(v=>tags.includes(v))
  if(!shared.length)return 0
  // Sharing only the final format is a poor match for a different operation.
  const formats=['csv','pdf','json','report','text']
  const actions=arr=>arr.filter(v=>!formats.includes(v))
  if(!actions(shared).length&&(actions(tags).length||actions(row.tags).length))return 0
  if(row.path.some(v=>v.startsWith('pdf_')&&v!=='pdf_create')&&!tags.includes('pdf'))return 0
  if(row.path.some(v=>v.startsWith('search_')||v.startsWith('read_'))&&!tags.includes('research'))return 0
  if(row.formats.some(v=>row.tags.includes(v)&&!tags.includes(v)))return 0
  const ratio=shared.length/(row.tags.length+tags.length-shared.length)
  if(ratio<0.5)return 0
  return ratio+Math.min(row.runs,5)*0.02-0.05*row.recoveries/row.runs
}
function hint(row){
  const guidance=row.errors.map(code=>lessons[code][0]).join(' ')
  return 'Optional past workflow for a similar request. Only output creation was verified. Use current instructions, available tools and approvals. Never infer access or prior data. '+row.path.join(' -> ')+'. '+guidance
}
function summary(row){
  const route=row.path.map(tool=>tools[tool]).join('، سپس ')
  const outputs=row.formats.map(f=>f==='text'?'متنی':f.toUpperCase()).join(' و ')
  const advice=row.errors.map(code=>lessons[code][1]).join(' و ')
  return route+' ('+outputs+')'+(advice?' · پیشنهاد برای دفعهٔ بعد، '+advice:'')
}
const goodPdf=f=>f?.verified===true&&Number.isSafeInteger(f.pages)&&f.pages>0
const text=x=>typeof x==='string'&&x.trim().length>0
function readOK(tool,v){
  if(tool==='pdf_list')return Array.isArray(v)&&v.some(f=>text(f?.id))
  if(tool==='pdf_batch')return Array.isArray(v)&&v.length>0&&v.every(f=>text(f?.text))
  if(tool==='read_paper')return text(v.excerpt)
  if(tool==='pdf_read'||tool==='read_page')return text(v.text)
  return Array.isArray(v.results)&&v.results.length>0
}
function verifiedFormats(tool,v){
  if(tool!=='workspace_run')return goodPdf(v)?['pdf']:null
  if(v.ok!==true||!Array.isArray(v.files)||!Number.isSafeInteger(v.checks)||v.checks<1)return null
  const formats=[]
  if(v.checks!==v.files.length+Number(!!v.pdf))return null
  if(v.pdf){
    if(!goodPdf(v.pdf))return null
    formats.push('pdf')
  }
  for(const entry of v.files){
    if(entry?.verified!==true||!text(entry.name))return null
    const ext=entry.name.match(/\.(csv|json|txt|md|log)$/i)?.[1]?.toLowerCase()
    if(!ext)return null
    formats.push(ext==='csv'||ext==='json'?ext:'text')
  }
  return formats.length?formats:null
}

export function createExperience(store){
  const read=uid=>store.read(uid,key)
  function status(uid){
    const value=read(uid),rows=value?.rows||[],feedbackRows=value?.feedback||[]
    const sum=k=>rows.reduce((n,r)=>n+r[k],0)
    return {
      enabled:!!value,
      count:rows.length,
      runs:sum('runs'),
      recoveries:sum('recoveries'),
      reuses:sum('reuses'),
      lessons:[...new Set(rows.map(summary))].slice(0,5),
      ...(feedbackRows.length?{feedbackItems:feedbackRows.slice(0,20)}:{}),
    }
  }
  const fresh=()=>({epoch:randomUUID(),rows:[],feedback:[]})
  function enable(uid,enabled){
    if(typeof enabled!=='boolean')fail(400,'وضعیت یادگیری معتبر نیست.')
    if(!enabled)store.put(uid,key,null)
    else if(!read(uid))store.put(uid,key,fresh())
    return status(uid)
  }
  function clear(uid){
    if(read(uid))store.put(uid,key,fresh())
    return status(uid)
  }
  function begin(uid,input){
    const value=read(uid)
    if(!value||typeof input!=='string')return
    const request=normalize(input)
    const tags=Object.keys(labels).filter(name=>labels[name].test(request))
    if(!tags.length)return
    let best,score=0
    for(const row of value.rows){
      const weight=match(row,tags)
      if(weight>score){best=row;score=weight}
    }
    return {epoch:value.epoch,tags,path:[],pending:[],errors:[],formats:[],hint:best?hint(best):'',suggested:best?.path}
  }
  function observe(s,tool,content){
    const x=s?.experience
    if(!x||x.skipped||tool==='discover_tools')return
    if(typeof tool!=='string'||!Object.hasOwn(tools,tool)){x.skipped=true;return}
    let v
    try{v=JSON.parse(content)}catch{x.skipped=true;return}
    if(!v||typeof v!=='object'){x.skipped=true;return}
    if(v.ok===false||v.error||v.verified===false||v.success===false){
      if(!x.pending.includes(tool))x.pending.push(tool)
      const code=repairClass(v)
      if(!x.errors.includes(code)&&x.errors.length<2)x.errors.push(code)
      return
    }
    if(inputs.has(tool)){
      if(!readOK(tool,v)){x.skipped=true;return}
    }else{
      const formats=verifiedFormats(tool,v)
      if(!formats){x.skipped=true;return}
      for(const f of formats)if(!x.formats.includes(f))x.formats.push(f)
    }
    x.pending=x.pending.filter(t=>t!==tool)
    if(x.path.at(-1)!==tool)x.path.push(tool)
    if(x.path.length>10)x.skipped=true
  }
  // Called exactly once, after the owning running turn changed to done.
  // A generation token invalidates in-flight work after a reset or opt-out.
  function learn(s){
    const x=s?.experience
    if(!x||x.skipped||x.finished||s.revisionPending||!x.formats.length||x.pending.length||inputs.has(x.path.at(-1)))return false
    const value=read(s.uid)
    if(!value||value.epoch!==x.epoch)return false
    const {tags,path}=x
    const formats=x.formats.slice().sort()
    if(s.revised&&x.path.includes('workspace_run'))x.errors=['review',...x.errors].slice(0,2)
    const same=(a,b)=>a.join(' ')===(b||[]).join(' ')
    const i=value.rows.findIndex(row=>same(row.tags,tags)&&same(row.path,path)&&same(row.formats,formats))
    const row=i>=0?value.rows.splice(i,1)[0]:{tags,path,formats,errors:[],runs:0,recoveries:0,reuses:0}
    row.runs++
    if(x.errors.length){
      row.recoveries++
      row.errors=[...new Set([...x.errors,...row.errors])].slice(0,2)
    }
    if(same(path,x.suggested))row.reuses++
    value.rows.unshift(row)
    value.rows=value.rows.slice(0,capacity)
    store.put(s.uid,key,value)
    x.finished=true
    return true
  }

  /**
   * Opt-out Signal Separation (`T069`, `contracts/evidence.md`):
   * Silence, emoji reactions, and ordinary chat continuation are NEVER consent to store a learned rule!
   * Only `explicit_correction` or `verified_outcome` (`verifiedOutcome === true`) is recorded with domain & timestamp.
   */
  function recordExplicitFeedback(
    uid,
    { signalKind, domain = 'general', text: rawText = '', sourceTurn = null, verifiedOutcome = false, now = Date.now } = {},
  ) {
    const value = read(uid)
    if (!value) return { recorded: false, reason: 'experience_disabled' }
    if (['silence', 'emoji_reaction', 'chat_continuation', 'implicit_dwell'].includes(signalKind)) {
      return { recorded: false, reason: 'passive_signal_not_consent' }
    }
    if (!['explicit_correction', 'verified_outcome'].includes(signalKind)) {
      return { recorded: false, reason: 'unsupported_signal_kind' }
    }
    if (signalKind === 'verified_outcome' && verifiedOutcome !== true) {
      return { recorded: false, reason: 'outcome_not_verified' }
    }
    const cleanText = String(rawText || '').trim().slice(0, 240)
    if (!cleanText) return { recorded: false, reason: 'empty_signal' }
    const item = {
      id: `exp_${randomUUID()}`,
      domain: String(domain || 'general').slice(0, 60),
      signalKind,
      text: cleanText,
      sourceTurn: sourceTurn || null,
      enabled: true,
      recordedAt: now(),
    }
    value.feedback = [item, ...(value.feedback || [])].slice(0, capacity)
    store.put(uid, key, value)
    return { recorded: true, item }
  }

  function updateFeedbackItem(uid, id, patch = {}) {
    const value = read(uid)
    if (!value || !Array.isArray(value.feedback)) fail(404, 'الگوی تجربی پیدا نشد.')
    const idx = value.feedback.findIndex(f => f.id === id)
    if (idx < 0) fail(404, 'الگوی تجربی پیدا نشد.')
    if (patch.delete === true) {
      value.feedback.splice(idx, 1)
    } else {
      if (typeof patch.enabled === 'boolean') value.feedback[idx].enabled = patch.enabled
      if (typeof patch.text === 'string' && patch.text.trim()) {
        value.feedback[idx].text = patch.text.trim().slice(0, 240)
      }
    }
    store.put(uid, key, value)
    return status(uid)
  }

  return {status,enable,clear,begin,observe,learn,recordExplicitFeedback,updateFeedbackItem}
}
