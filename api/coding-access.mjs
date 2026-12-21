import {normalize} from '../memory/language.mjs'
import {studioAccount} from './studio/provider.mjs'

// A connection check must never consume a task, a repository command or a
// question about a different subject just because it mentions the provider.
const provider=/(?:^| )(?:[آا]نتی ?گرا?ویتی(?:م|مو)?|anti ?gravity|agy)(?= |$)/u
const access=/(?:^| )(?:وضعیت|اتصال\S*|وصل\S*|متصل\S*|دسترس\S*|کانکت\S*|لاگین|ورود|[آا]نلاین\S*|[آا]فلاین\S*|فعاله|فعال هست|استفاده کنی|می ?بینی|ببینی|کار می ?کنه|(?:چک|بررسی) کنی?|status|connect(?:ed|ion)?|disconnected|access|available|online|offline|log(?:ged)? in|sign(?:ed)? in|login|linked|running|see|check|detect|use)(?= |$)/gu
// Keep this shortcut narrow. Unknown content (a task, a second service, a
// quoted example, etc.) belongs to the normal planner, even in a question.
const contextWords=new Set(`
  ببین سلام لطفا الان من منو رو را به با از تو توی توش روی در برای که ازش هم خودم خودت ما این همون برام
  آیا می تونی توانی میتونی میتوانی میشه میشی شه شود بشی شی شو بشو بشه کن کنی کنم کرده کردی دارم داری داره
  هست هستی هستم است شده شد شدی یا نه نیست چرا چطور چطوری چجوری چگونه چی چیه چطوره کجاست هنوز دوباره
  کردم کردیم شدم باشم باشه باشی همونجا همینجا قبلا فعلا الانم
  حساب حسابم اکانت اکانتم کاربری ترمینال ترمینالم مک مکم سیستم سیستمم لپ تاپ تاپم کامپیوتر کامپیوترم
  دستگاه دستگاهم سرور سرورم ابر ابری شخصی لوکال محلی ابزار خط فرمان طریق همراه همینجا اینجا همین جا
  please hi hello can could would do does am i you we have my the to from for in into on with via this a
  how what s it there is are me if or not currently now still already here again whether your using
  account cli terminal laptop device mac macbook computer server cloud local personal desktop hamrah
`.trim().split(/\s+/u))

export function isCodingAccess(input){
  if(typeof input!=='string'||input.length>240)return false
  const phrase=normalize(input)
  if(phrase.startsWith('/'))return /^\/agy (?:status|وضعیت(?: اتصال)?)[?؟!.]*$/u.test(phrase)
  if(/[\/`]/u.test(phrase))return false
  let text=phrase.replace(/[^\p{L}\p{N}]+/gu,' ').trim()
  text=text.replace(/(^| )لاگ ?ین(?:یم|ید|ین|م|ی|ه)?(?= |$)/gu,'$1لاگین')
  if(!provider.test(text))return false
  // “وضعیت ... رو بگو” asks us, “به ... بگو” delegates to the provider.
  if(text.startsWith('وضعیت ')&&!text.includes(' به '))text=text.replace(/ بگو$/u,'')
  const query=text.replace(provider,' ').replace(/ +/g,' ')
  const rest=query.replace(/(?:^| )کار کنی(?= |$)/u,' ').replace(access,' ')
  return rest!==query&&rest.split(/ +/u).every(w=>!w||contextWords.has(w))
}

function localState(ctx,uid){
  const devices=ctx.devices.list(uid)
  const route=ctx.store.read(uid,'coding-route')
  const workers=devices.filter(d=>d.capabilities.includes('coding_antigravity'))
  if(workers.some(d=>d.online&&d.id===route?.device))return 'selected'
  if(workers.some(d=>d.online))return 'online'
  const advisors=devices.filter(d=>d.capabilities.includes('antigravity'))
  if(advisors.some(d=>d.online))return 'advisor'
  return workers.length||advisors.length?'offline':'unpaired'
}

function cloudState(state){
  if(state?.enabled===false)return 'disabled'
  if(state?.enabled!==true)return 'unknown'
  if(state.connected===false)return 'disconnected'
  if(state.connected===true)return state.selected===true?'selected':'connected'
  return 'unknown'
}

const localText={
  selected:'ابزار کدنویسی Antigravity روی دستگاهت آنلاینه و برای کارها انتخاب شده.',
  online:'ابزار کدنویسی Antigravity روی دستگاهت آنلاینه، ولی هنوز برای کارها انتخاب نشده.',
  advisor:'روی دستگاهت فقط اتصال مشورت با Antigravity آنلاینه.',
  offline:'اتصال Antigravity روی دستگاهت الان آفلاینه.',
  unpaired:'هنوز Antigravity روی دستگاهت به همراه وصل نشده.',
  unknown:'نتونستم وضعیت Antigravity روی دستگاهت رو بررسی کنم.'
}
const cloudText={
  selected:'حساب ابری‌ات وصله و برای کدنویسی انتخاب شده.',
  connected:'حساب ابری‌ات وصله، ولی برای کدنویسی انتخاب نشده.',
  disconnected:'حساب ابری‌ات هنوز وصل نشده.',
  disabled:'اتصال حساب ابری فعلاً در دسترس نیست.',
  unknown:'وضعیت حساب ابری‌ات رو نتونستم تأیید کنم.'
}

// Report only fixed labels scoped to this user. A bridge heartbeat is not a
// successful provider invocation, and the owner studio is a separate route.
// Four distinct readiness levels (`T035`, `contracts/evidence.md`):
//   1. `installed`
//   2. `authenticated` (independent of server `ctx.forge`!)
//   3. `workspaceReady`
//   4. `projectAuthorized`
export async function codingAccess(ctx,uid,{live=false,targetDevice=null,accountHint=null}={}){
  const ts = typeof ctx.now === 'function' ? ctx.now() : Date.now()
  const level = (state, observedAt = state === 'unknown' ? null : ts) => ({ state, observedAt })

  let local='unknown',cloud='unknown',ownerStudio=false
  try{local=localState(ctx,uid)}catch{}
  try{cloud=cloudState(await ctx.cloudCoding.inspect(uid))}catch{}
  try{ownerStudio=studioAccount(ctx,uid)==='owner'}catch{}

  // 1. Explicit Server / Cloud query (`P08`: "روی سرور آنتی‌گرویتی وصله؟") — Mac default NEVER hijacks server answers (`T034`)!
  if(targetDevice==='server'){
    const cloudVerified = cloud === 'selected' || cloud === 'connected' || ownerStudio
    const readinessLevels = {
      installed: level(cloud === 'disabled' ? 'failed' : cloud === 'unknown' && !ownerStudio ? 'unknown' : 'verified'),
      authenticated: level(cloudVerified ? 'verified' : cloud === 'disconnected' ? 'failed' : 'unknown'),
      workspaceReady: level(ctx.forge ? 'verified' : 'unknown'),
      projectAuthorized: level(ctx.activeProjectAuthorized ? 'verified' : 'not_selected'),
    }
    const studioNote = ownerStudio ? ' روی سرور هم Antigravity برای پروژه‌های نرم‌افزاری فعاله.' : ''
    const answer = cloudVerified
      ? `روی سرور همراه: ${cloudText[cloud]}${studioNote}`
      : `روی سرور همراه هنوز حساب Antigravity فعالی تأیید نشده (${cloudText[cloud]}). وضعیت مک شخصی جداست و جایگزین سرور نشد.`
    return {
      answer,
      local,
      cloud,
      ownerStudio,
      verified: cloudVerified,
      targetDevice: 'server',
      accountHint,
      silentFailover: false,
      readinessLevels,
    }
  }

  // 2. Explicit Mac query (`P07`: "آنتی‌گرویتی روی مکم وصله؟") or live check when Mac is selected
  if(targetDevice==='mac' && (local==='offline' || local==='unpaired' || local==='unknown')){
    const readinessLevels = {
      installed: level('unknown'),
      authenticated: level('unknown'),
      workspaceReady: level(local === 'offline' ? 'failed' : 'unknown'),
      projectAuthorized: level('not_selected'),
    }
    return {
      answer: `${localText[local]} به سرور یا دستگاه دیگری سوییچ نکردم.`,
      local,
      cloud,
      ownerStudio,
      verified: false,
      targetDevice: 'mac',
      accountHint,
      silentFailover: false,
      readinessLevels,
    }
  }

  // Only a user-authored check can reach the Mac. A stale heartbeat, the
  // owner's server login or an installed executable alone are insufficient.
  // Note (`T035`): Mac CLI login verification is independent of server `ctx.forge`!
  if(live&&(local==='selected'||(targetDevice==='mac'&&local==='online'))&&ctx.localApps){
    const observed=await ctx.localApps.inspect(uid,'antigravity',{selectedOnly:local==='selected'})
    const currentLocal = localState(ctx,uid)
    const cliInstalled = observed?.state === 'ready' || observed?.state === 'signed_out'
    const cliAuthed = observed?.state === 'ready' && observed.kind === 'cli'
    const routeSelected = currentLocal === 'selected'
    const confirmed = cliAuthed && routeSelected

    const readinessLevels = {
      installed: level(cliInstalled ? 'verified' : observed?.state === 'not_found' ? 'failed' : 'unknown'),
      authenticated: level(cliAuthed ? 'verified' : observed?.state === 'signed_out' ? 'failed' : 'unknown'),
      workspaceReady: level(routeSelected ? 'verified' : currentLocal === 'online' ? 'not_selected' : 'failed'),
      projectAuthorized: level(ctx.activeProjectAuthorized ? 'verified' : 'not_selected'),
    }

    const answer=confirmed?'آره، به Antigravity روی مکت وصلم. ورودت رو همین الان چک کردم. چه کاری بهش بسپارم؟'
      :cliAuthed&&!routeSelected?'ابزار Antigravity روی مکت نصب و وارد حسابه، ولی هنوز در بخش «کدنویسی» به عنوان مسیر فعال انتخاب نشده.'
      :observed?.state==='signed_out'?'به مکت وصلم و ابزار نصب شده، ولی Antigravity ورود فعال گزارش نکرد. توی ترمینال مک وارد حساب شو و دوباره ازم بپرس.'
      :observed?.state==='not_found'?'به مک وصلم ولی ابزار ترمینال Antigravity رو پیدا نکردم.'
      :'مک قبلاً وصل شده، ولی الان نتونستم ورود به Antigravity رو تأیید کنم. وضعیت اتصال مک رو بررسی کن.'
    return {
      answer,
      local: currentLocal,
      cloud,
      ownerStudio,
      verified: confirmed,
      targetDevice: targetDevice || 'mac',
      accountHint,
      silentFailover: false,
      readinessLevels,
    }
  }

  const readinessLevels = {
    installed: level(local === 'selected' || local === 'online' ? 'verified' : 'unknown'),
    authenticated: level(cloud === 'selected' || cloud === 'connected' ? 'verified' : 'unknown'),
    workspaceReady: level(local === 'selected' || cloud === 'selected' ? 'verified' : 'not_selected'),
    projectAuthorized: level(ctx.activeProjectAuthorized ? 'verified' : 'not_selected'),
  }
  const studio=ownerStudio?' روی سرور هم Antigravity جداگانه برای پروژه‌های نرم‌افزاری تنظیم شده.':''
  const next=local==='selected'
    ? 'برای شروع بنویس «بسپار به آنتی‌گرویتی» و کارت رو توضیح بده.'
    : local==='online'?'در «اتصال Antigravity» دستگاهت رو برای کدنویسی انتخاب کن.'
    : 'برای راه‌اندازی روی مک همین‌جا «اتصال Antigravity» رو بزن.'
  const answer=localText[local]+' '+cloudText[cloud]+studio+
    '\n\nاین اتصال دسترسی آزاد به ترمینال نمی‌ده. '+next
  if(!live&&!targetDevice&&!accountHint){
    return {answer,local,cloud,ownerStudio}
  }
  return {
    answer,
    local,
    cloud,
    ownerStudio,
    verified: false,
    targetDevice,
    accountHint,
    silentFailover: false,
    readinessLevels,
  }
}
