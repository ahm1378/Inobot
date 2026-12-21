import {z} from 'zod'
import {computerURL} from './computer-url.mjs'
import {fail} from './store.mjs'

const STORE_KEY='trust-v1'
export const MAX_AUTO_STEPS=36
const DAY_MS=24*60*60*1000

// Tier 1 (Green): Local isolated Forge, user's own uploaded documents/projects,
// read-only cloud desktop inspection, reminders and local CSV aggregation.
const LOCAL_SANDBOX_TOOLS=new Set([
  'pdf_list','pdf_read','pdf_find','pdf_rank','pdf_batch','pdf_combine','pdf_create',
  'project_list','project_tree','project_grep','project_read','project_diff','project_patch_preview','project_test','project_save_patch',
  'workspace_run','desk_inspect','desk_open','reminder','csv_report',
])

// Tier 1 (Green - Outbound public web/research): Auto-approved under `sandbox`
// ONLY when the turn has NOT read private user data (exfiltration firewall).
const PUBLIC_NETWORK_TOOLS=new Set([
  'search_sources','search_researchers','search_positions','read_page','read_pages','read_paper',
  'browser_open','browser_read','browser_follow',
])

// Tier 2A (Yellow - Personal read-only connectors & internal bot consultation)
const PERSONAL_READ_TOOLS=new Set([
  'calendar_events','drive_search','slack_history','gmail_search','gmail_read','gmail_batch','consult_bot',
])

// Tier 2B (Yellow - Reversible workspace writes, memory & unsent drafts)
// Never auto-approved if untrusted external content was read earlier in the turn.
const WORKSPACE_WRITE_TOOLS=new Set([
  'remember','desk_write','gmail_draft','project_save_patch',
])

// Tools whose outputs introduce ANY private user file, document, project, desktop,
// memory, or connected account data into the turn context. Once any of these runs,
// outbound network/web tools must never auto-execute in the same turn.
export const PRIVATE_SOURCE_TOOLS=new Set([
  'pdf_list','pdf_read','pdf_find','pdf_rank','pdf_batch','pdf_combine',
  'project_list','project_tree','project_grep','project_read','project_diff','project_patch_preview','project_test','project_save_patch',
  'desk_open','desk_inspect','csv_report',
  'calendar_events','drive_search','slack_history','gmail_search','gmail_read','gmail_batch',
  'recall','consult_bot','connected_service','connection_status','search_linkedin_jobs',
  'mac_observe','mac_action','device_info','device_list','device_search','device_read','device_codex','device_antigravity',
])

// Tools whose outputs introduce untrusted third-party/external text into the turn context.
export const EXTERNAL_CONTENT_TOOLS=new Set([
  ...PUBLIC_NETWORK_TOOLS,'search_linkedin_jobs','gmail_search','gmail_read','gmail_batch','slack_history','connected_service','delegate',
])

// Tier 3 (Red): Hardcoded non-bypassable manual approval actions.
const RED_ALWAYS_MANUAL=new Set([
  'mac_observe','mac_action',
  'device_info','device_list','device_search','device_read','device_codex','device_antigravity',
  'search_linkedin_jobs','computer_action','computer_login','computer_redirect','computer_save','computer_signin','computer_continue',
  'project_publish','project_draft','project_continue','crew_start',
  'connected_service','delegate','routine','continue_work',
])

export function normalizeOrigin(raw){
  if(typeof raw!=='string'||!raw.trim()||raw.length>512)fail(400,'نشانی دامنهٔ مجاز معتبر نیست.')
  let checked
  try{checked=new URL(computerURL(raw.trim()))}
  catch{fail(400,'فقط نشانی عمومی و معتبر با https:// وارد کن.')}
  if(checked.protocol!=='https:'||checked.username||checked.password)
    fail(400,'فقط دامنهٔ امن با https:// مجاز است.')
  return checked.origin
}

const updateSchema=z.strictObject({
  sandbox:z.boolean().optional(),
  personalRead:z.boolean().optional(),
  workspaceWrite:z.boolean().optional(),
  duration:z.enum(['always','24h','30d']).optional(),
  addOrigin:z.string().trim().min(8).max(512).optional(),
  removeOrigin:z.string().trim().min(8).max(512).optional(),
  reset:z.boolean().optional(),
})

export const grantSchema=z.discriminatedUnion('kind',[
  z.strictObject({kind:z.enum(['sandbox','personalRead','workspaceWrite'])}),
  z.strictObject({kind:z.literal('origin'),origin:z.string().trim().min(8).max(512)}),
])

const defaults=()=>({
  sandbox:false,
  personalRead:false,
  workspaceWrite:false,
  trustedOrigins:[],
  duration:'always',
  expiresAt:null,
  autoApproved:0,
})

const NON_EMPTY_PERSONAL_FACTS=/"personalFacts"\s*:\s*\[(?!\s*\])/u
const VERIFIED_FILE_PREVIEW=/\[Verified turn file [^\]]+\]:/u

export function hasPrivateTaint(state){
  return Boolean(
    state?.privateReadSeen||
    (Array.isArray(state?.facts)&&state.facts.length>0)||
    (Array.isArray(state?.preferences)&&state.preferences.length>0)||
    state?.messages?.some(m=>typeof m?.content==='string'&&(
      NON_EMPTY_PERSONAL_FACTS.test(m.content)||
      VERIFIED_FILE_PREVIEW.test(m.content)||
      m.content.includes('Stable preferences for style and personalization only.')
    ))||
    state?.observations?.some(o=>PRIVATE_SOURCE_TOOLS.has(o?.tool))||
    state?.receipts?.some(r=>PRIVATE_SOURCE_TOOLS.has(r?.tool))
  )
}

export function hasExternalTaint(state){
  return Boolean(
    state?.externalReadSeen||
    state?.observations?.some(o=>EXTERNAL_CONTENT_TOOLS.has(o?.tool))||
    state?.receipts?.some(r=>EXTERNAL_CONTENT_TOOLS.has(r?.tool))
  )
}

function hasActivePrivateToolRead(state){
  return Boolean(
    state?.privateReadSeen||
    state?.messages?.some(m=>typeof m?.content==='string'&&VERIFIED_FILE_PREVIEW.test(m.content))||
    state?.observations?.some(o=>PRIVATE_SOURCE_TOOLS.has(o?.tool))||
    state?.receipts?.some(r=>PRIVATE_SOURCE_TOOLS.has(r?.tool))
  )
}

function extractUserAuthoredUrls(input){
  const urls=new Set()
  if(typeof input!=='string'||!input)return urls
  const firstSegment=input.split('\n\nتغییر مسیر از این مرحله به بعد — ')[0]||input
  for(const raw of firstSegment.match(/https:\/\/[^\s<>)"'«»،؛]+/gu)||[]){
    const clean=raw.replace(/[.,،؛;:!?؟]+$/u,'')
    try{
      const parsed=new URL(computerURL(clean))
      if(parsed.protocol==='https:'&&!parsed.username&&!parsed.password){
        urls.add(clean)
        urls.add(parsed.href)
      }
    }catch{}
  }
  return urls
}

function isUserAuthoredExactUrlCall(state,next){
  if(!next||!['read_page','read_pages','browser_open','browser_read'].includes(next.name))return false
  const authored=extractUserAuthoredUrls(state?.input)
  if(!authored.size)return false
  const checkUrl=u=>{
    if(typeof u!=='string'||!u)return false
    if(authored.has(u))return true
    try{return authored.has(new URL(computerURL(u)).href)}catch{return false}
  }
  if(next.name==='read_pages'){
    const list=next.args?.urls
    return Array.isArray(list)&&list.length>0&&list.every(checkUrl)
  }
  return checkUrl(next.args?.url)
}
export function observeToolTaint(state,toolName){
  if(PRIVATE_SOURCE_TOOLS.has(toolName)){
    state.privateReadSeen=true
    tagPersonalProvenance(state,{originKind:'private_tool',sourceId:toolName})
  }
  if(EXTERNAL_CONTENT_TOOLS.has(toolName))state.externalReadSeen=true
}

/**
 * Compositional Personal-Data Provenance Tagging & Zero-Exfiltration Gate (`T045`, `data-model.md`).
 * Every personal record entering turn context carries its provenance tag. Unconsented export to
 * public search, external embedding services, or another user account is strictly zero (`allowed: false`).
 */
export function tagPersonalProvenance(state, { originKind = 'memory', sourceId = 'unknown', ownerUid = null } = {}) {
  if (!state || typeof state !== 'object') return
  const tags = (state.provenanceTags ??= [])
  tags.push({
    originKind: String(originKind),
    sourceId: String(sourceId),
    ownerUid: ownerUid || state.uid || null,
  })
  state.privateReadSeen = true
  return tags
}

export function guardPersonalDataOutbound(
  state,
  {
    destinationKind, // 'public_search' | 'external_embedding' | 'other_account' | 'same_owner_private'
    destinationUid = null,
    explicitUserTransferApproval = false,
  } = {},
) {
  const tainted =
    hasPrivateTaint(state) || (Array.isArray(state?.provenanceTags) && state.provenanceTags.length > 0)
  if (!tainted) return { allowed: true, tainted: false }

  if (destinationUid && state?.uid && destinationUid !== state.uid && !explicitUserTransferApproval) {
    return { allowed: false, tainted: true, reason: 'cross_account_transfer_blocked' }
  }
  if (
    ['public_search', 'external_embedding', 'other_account'].includes(destinationKind) &&
    !explicitUserTransferApproval
  ) {
    return { allowed: false, tainted: true, reason: `exfiltration_blocked_${destinationKind}` }
  }
  return { allowed: true, tainted: true }
}

export function createTrust(store,{now=Date.now}={}){
  function rawRead(uid){
    const saved=store.read(uid,STORE_KEY)
    if(!saved||typeof saved!=='object')return defaults()
    return {
      sandbox:saved.sandbox===true,
      personalRead:saved.personalRead===true,
      workspaceWrite:saved.workspaceWrite===true,
      trustedOrigins:Array.isArray(saved.trustedOrigins)?saved.trustedOrigins.filter(o=>typeof o==='string').slice(0,24):[],
      duration:['always','24h','30d'].includes(saved.duration)?saved.duration:'always',
      expiresAt:Number.isSafeInteger(saved.expiresAt)?saved.expiresAt:null,
      autoApproved:Number.isSafeInteger(saved.autoApproved)&&saved.autoApproved>=0?saved.autoApproved:0,
    }
  }

  function status(uid){
    const data=rawRead(uid)
    const expired=data.expiresAt!==null&&now()>=data.expiresAt
    return {
      sandbox:!expired&&data.sandbox,
      personalRead:!expired&&data.personalRead,
      workspaceWrite:!expired&&data.workspaceWrite,
      trustedOrigins:expired?[]:data.trustedOrigins,
      duration:data.duration,
      expiresAt:data.expiresAt,
      expired,
      autoApproved:data.autoApproved,
      active:!expired&&(data.sandbox||data.personalRead||data.workspaceWrite||data.trustedOrigins.length>0),
    }
  }

  function configure(uid,input){
    const parsed=updateSchema.safeParse(input)
    if(!parsed.success)fail(400,'تنظیمات سطح اعتماد معتبر نیست.')
    const body=parsed.data
    if(body.reset===true){
      store.put(uid,STORE_KEY,null)
      return status(uid)
    }
    const current=rawRead(uid)
    const wasExpired=current.expiresAt!==null&&now()>=current.expiresAt
    const next=wasExpired?{...defaults(),autoApproved:current.autoApproved}:current
    if(body.sandbox!==undefined)next.sandbox=body.sandbox
    if(body.personalRead!==undefined)next.personalRead=body.personalRead
    if(body.workspaceWrite!==undefined)next.workspaceWrite=body.workspaceWrite
    if(body.addOrigin!==undefined){
      const origin=normalizeOrigin(body.addOrigin)
      if(!next.trustedOrigins.includes(origin)){
        if(next.trustedOrigins.length>=24)fail(409,'حداکثر ۲۴ دامنهٔ مجاز می‌توانی ثبت کنی.')
        next.trustedOrigins=[...next.trustedOrigins,origin]
      }
    }
    if(body.removeOrigin!==undefined){
      const target=body.removeOrigin.trim()
      next.trustedOrigins=next.trustedOrigins.filter(o=>o!==target)
    }
    if(body.duration!==undefined){
      next.duration=body.duration
      next.expiresAt=body.duration==='24h'?now()+DAY_MS:body.duration==='30d'?now()+30*DAY_MS:null
    }else if(wasExpired&&(next.sandbox||next.personalRead||next.workspaceWrite||next.trustedOrigins.length)){
      next.duration='always'
      next.expiresAt=null
    }
    store.put(uid,STORE_KEY,next)
    return status(uid)
  }

  function applyGrant(uid,rawGrant){
    const parsed=grantSchema.safeParse(rawGrant)
    if(!parsed.success)fail(400,'مجوز انتخابی معتبر نیست.')
    const grant=parsed.data
    if(grant.kind==='origin')return configure(uid,{addOrigin:grant.origin})
    return configure(uid,{[grant.kind]:true})
  }

  function recordAuto(uid){
    const current=rawRead(uid)
    current.autoApproved=(current.autoApproved||0)+1
    store.put(uid,STORE_KEY,current)
  }

  function classify(state,next){
    const name=next?.name
    if(!name||RED_ALWAYS_MANUAL.has(name))return null
    const privateTainted=hasPrivateTaint(state)
    const externalTainted=hasExternalTaint(state)
    if(name==='project_start'){
      // Only zero-cost replayed offline skills qualify for auto-approval;
      // any paid/LLM project_start stays strictly manual (Red).
      if(state.project?.skillTurn){
        const kind=state.project.world?.kind||'code'
        if(kind==='mail')return {tier:'personalRead',label:'اجرای بدون هزینهٔ مهارت جیمیل در Forge'}
        if(kind==='browser'&&privateTainted)return {blocked:'exfiltration'}
        return {tier:'sandbox',label:'اجرای مهارت ذخیره‌شده بدون هزینه'}
      }
      return null
    }
    if(name==='computer_start'){
      if(privateTainted)return {blocked:'exfiltration'}
      const rawOrigin=state.pilot?.origin
      if(!rawOrigin)return null
      try{
        const origin=normalizeOrigin(rawOrigin)
        return {tier:'origin',origin,label:'خواندن از دامنهٔ مجاز '+new URL(origin).hostname}
      }catch{return null}
    }
    if(LOCAL_SANDBOX_TOOLS.has(name))return {tier:'sandbox',label:'ابزار کم‌خطر و ایزوله'}
    if(PUBLIC_NETWORK_TOOLS.has(name)){
      if(privateTainted){
        // Allow fetching ONLY verbatim URLs explicitly typed by the user in their prompt
        // BEFORE any private file/connector read has run (zero LLM-chosen URL bits -> zero exfiltration channel).
        if(hasActivePrivateToolRead(state)||!isUserAuthoredExactUrlCall(state,next)){
          return {blocked:'exfiltration'}
        }
      }
      return {tier:'sandbox',label:'پژوهش و وب عمومی'}
    }
    if(PERSONAL_READ_TOOLS.has(name))return {tier:'personalRead',label:'خواندن سرویس شخصی متصل'}
    if(WORKSPACE_WRITE_TOOLS.has(name)){
      if(!['desk_write','project_save_patch'].includes(name)&&externalTainted)return {blocked:'untrusted_input'}
      return {tier:'workspaceWrite',label:'ذخیرهٔ کم‌خطر بدون ارسال بیرونی'}
    }
    return null
  }

  // Decide whether `next` can execute without pausing, or else return an
  // optional progressive-trust checkbox descriptor for the Approval UI.
  function evaluate(state,next){
    if(next?.name==='continue_work'){
      const policy=status(state.uid)
      if(!next.replan&&policy.sandbox&&(state.autoSteps||0)<MAX_AUTO_STEPS&&(state.autoContinuations||0)<5){
        state.autoContinuations=(state.autoContinuations||0)+1
        return {allow:true,scope:'sandbox',label:'ادامهٔ خودکار کار چندمرحله‌ای'}
      }
      return {allow:false}
    }
    const info=classify(state,next)
    if(!info||info.blocked)return {allow:false}
    const policy=status(state.uid)
    const withinCap=(state.autoSteps||0)<MAX_AUTO_STEPS
    if(withinCap){
      if(info.tier==='sandbox'&&policy.sandbox)return {allow:true,scope:'sandbox',label:info.label}
      if(info.tier==='personalRead'&&policy.personalRead)return {allow:true,scope:'personalRead',label:info.label}
      if(info.tier==='workspaceWrite'&&policy.workspaceWrite)return {allow:true,scope:'workspaceWrite',label:info.label}
      if(info.tier==='origin'&&policy.trustedOrigins.includes(info.origin))
        return {allow:true,scope:'origin',origin:info.origin,label:info.label}
    }
    // Offer a 1-click checkbox on the manual approval card when the scope isn't enabled yet.
    if(info.tier==='sandbox'&&!policy.sandbox){
      return {
        allow:false,
        option:{
          grant:{kind:'sandbox'},
          label:'کارهای کم‌خطر (پژوهش عمومی، اسناد، مهارت‌های صفر‌دلاری و اجرای ایزوله در Forge) رو از این به بعد بدون توقف انجام بده.'
        }
      }
    }
    if(info.tier==='personalRead'&&!policy.personalRead){
      return {
        allow:false,
        option:{
          grant:{kind:'personalRead'},
          label:'خواندن تقویم، درایو، اسلک و ایمیل‌های متصل رو بدون پرسش تکراری مجاز کن.'
        }
      }
    }
    if(info.tier==='workspaceWrite'&&!policy.workspaceWrite){
      return {
        allow:false,
        option:{
          grant:{kind:'workspaceWrite'},
          label:'ذخیره در حافظهٔ شخصی، میزکار متنی و ساخت پیش‌نویس ایمیل (بدون ارسال) رو خودکار مجاز کن.'
        }
      }
    }
    if(info.tier==='origin'&&!policy.trustedOrigins.includes(info.origin)&&policy.trustedOrigins.length<24){
      return {
        allow:false,
        option:{
          grant:{kind:'origin',origin:info.origin},
          label:'خواندن صفحه‌های '+info.origin+' در کامپیوتر شخصی و برنامه‌های تکراری رو مجاز کن (کلیک‌ها و فرم‌های حساس همچنان تأیید می‌خوان).'
        }
      }
    }
    return {allow:false}
  }

  return {status,configure,applyGrant,evaluate,recordAuto}
}
