import {randomUUID} from 'node:crypto'
import {guardComputerText} from './computer-url.mjs'
import {fail} from './store.mjs'

// A change is input for this planner, never an approval or a new chat turn.
// Keep the original bubble intact and the journal independent of state:
// an approved action can be in flight with turns.state deliberately NULL.
const tag=(uid,id)=>'steering/'+uid+'/'+id
const active=['running','remote','waiting']
const conflict=()=>fail(409,'این کار دیگه قابل تغییر نیست. پیام رو به‌عنوان درخواست تازه بفرست.')
const eligible=s=>s?.pilot?!s.pilot.rank&&!s.pilot.saving:
  Array.isArray(s?.messages)&&Array.isArray(s.calls)&&!s.local&&!s.brief&&!s.report
const change=input=>'تغییر مسیر از این مرحله به بعد — '+input
const limit=8

const SINGLE_OCCURRENCE_SKIP_RE =
  /(?:^|\s)(?:امروز\s+نه|فقط\s+(?:نوبت\s+)?امروز(?:\s+رو)?(?:\s+لغو\s+کن|\s+نفرست|\s+رد\s+کن)?|این\s+(?:یکی|نوبت)\s+رو\s+(?:فعلاً?\s+)?(?:رد\s+کن|نفرست|لغو\s+کن)|فعلاً?\s+امروز\s+(?:نفرست|بگذر)|\bskip\s+today(?:'s)?\b)(?:$|\s|[،.؟!])/iu

const SERIES_CANCEL_RE =
  /(?:^|\s)(?:کلاً?\s+(?:لغو|متوقف|حذف)\s+کن|دیگه\s+(?:هیچ[\s‌]?وقت|اصلاً?|خبر\s+نده)|همه\s+تکرارها\s+رو\s+لغو|\bcancel\s+(?:all|series)\b)(?:$|\s|[،.؟!])/iu

/**
 * Classifies a steering / modification message so `"امروز نه"` skips ONLY today's occurrence
 * instead of wiping out all future recurring reminders/routines (`T029`, `D08`).
 */
export function classifySteeringScope(rawInput) {
  const text = String(rawInput || '').trim()
  if (SINGLE_OCCURRENCE_SKIP_RE.test(text) && !SERIES_CANCEL_RE.test(text)) {
    return {
      scope: 'single_occurrence_skip',
      keepRecurringSeriesActive: true,
      invalidatePendingExternalSend: true,
    }
  }
  if (SERIES_CANCEL_RE.test(text)) {
    return {
      scope: 'cancel_entire_series',
      keepRecurringSeriesActive: false,
      invalidatePendingExternalSend: true,
    }
  }
  const touchesDestination = /(?:روی\s+(?:مک|سرور)|به\s+جای|مقصد|کانال|گیرنده)/u.test(text)
  const touchesOutputOnly = /(?:کوتاه[\s‌]?تر|رسمی[\s‌]?تر|جدول|خلاصه[\s‌]?تر|فهرست[\s‌]?وار)/u.test(text) && !touchesDestination
  return {
    scope: touchesOutputOnly ? 'format_only_patch' : 'task_revision_patch',
    keepRecurringSeriesActive: true,
    invalidateApprovals: touchesOutputOnly ? 'outbound_only' : 'all_unexecuted',
  }
}

export function applyScopedRecurringSteer(
  store,
  { uid, seriesKind = 'routine', seriesId, input, occurrenceKey = null, now = Date.now },
) {
  if (!uid || !seriesId) fail(400, 'شناسهٔ برنامهٔ دوره‌ای مشخص نیست.')
  const parsed = classifySteeringScope(input)
  const dayKey = occurrenceKey || new Date(now()).toISOString().slice(0, 10)
  const skipStoreKey = `recurring-skips:${seriesKind}:${seriesId}`
  const current = store.read(uid, skipStoreKey) || { seriesActive: true, skippedOccurrences: [], revision: 0 }

  if (parsed.scope === 'single_occurrence_skip') {
    const skipped = current.skippedOccurrences.includes(dayKey)
      ? current.skippedOccurrences
      : [...current.skippedOccurrences, dayKey]
    const next = {
      seriesActive: true,
      skippedOccurrences: skipped,
      revision: (current.revision || 0) + 1,
      updatedAt: now(),
    }
    store.put(uid, skipStoreKey, next)
    return { ...next, appliedScope: 'single_occurrence_skip' }
  }

  if (parsed.scope === 'cancel_entire_series') {
    const next = {
      seriesActive: false,
      skippedOccurrences: current.skippedOccurrences,
      revision: (current.revision || 0) + 1,
      updatedAt: now(),
    }
    store.put(uid, skipStoreKey, next)
    return { ...next, appliedScope: 'cancel_entire_series' }
  }

  return { ...current, appliedScope: parsed.scope }
}

function apply(s,journal){
  const fresh=journal.items.slice(s.steered||0)
  if(!fresh.length)return false
  // Close the outstanding tool-call protocol without re-executing confirmed
  // results or pretending any other proposal ran. Drop the old batch grant.
  if(!s.pilot){
    // Later entries in a multi-call response may not yet have gone through
    // argument validation. Do not send those unexecuted payloads back.
    const proposed=s.calls.length&&s.messages.findLast(m=>m.tool_calls?.length)
    if(proposed){
      for(const call of proposed.tool_calls.slice(-s.calls.length))call.function.arguments='{}'
    }
    const skipped=s.calls.map(c=>({role:'tool',tool_call_id:c.id,content:'{"error":"Not executed. User changed the task."}'}))
    s.messages=s.messages.concat(skipped,fresh.map(({input})=>({role:'user',content:change(input)})))
    s.calls=[]
    delete s.inside
    delete s.checklist
    delete s.needsCheck
    if(s.cross&&s.cross.status!=='agreed')s.revisionPending??=[s.cross.name]
    delete s.cross
    // A changed workflow is no longer evidence for the original intent.
    delete s.experience
  }
  const suffix=fresh.map(({input})=>'\n\n'+change(input)).join('')
  s.input+=suffix
  if(s.pilot?.collection)s.pilot.collection.goal+=suffix
  s.steered=journal.items.length
  s.events.push('تغییر مسیر با حفظ مرحله‌های قبلی')
  return true
}

function replaceApproval(s,approval){
  // Never reuse a permission to start, sign in, follow a redirect, or act
  // on the site. A previously displayed interaction is discarded outright.
  if(!s.pilot){
    s.pending={name:'continue_work',title:'با تغییر جدید ادامه بدم؟',args:{},replan:true}
    approval={name:s.pending.name,title:s.pending.title,details:{last:s.events.at(-2)||'درخواست اولیه'}}
  }else if(s.pending.name==='computer_action'){
    s.pending={name:'computer_continue',title:'صفحه رو با درخواست تازه بررسی کنم؟',args:{},details:{url:s.pilot.origin}}
    approval={name:s.pending.name,title:s.pending.title,details:s.pending.details,screen:'computer'}
  }
  return {...approval,nonce:randomUUID()}
}

export function createSteering({db,run,get,open,seal}){
  const workers=new Map()
  const decrypt=(uid,id,data)=>data?open(tag(uid,id),data):{items:[],applied:0}
  const read=s=>decrypt(s.uid,s.id,get('SELECT steering FROM turns WHERE uid=? AND id=?',s.uid,s.id)?.steering)
  const state=(uid,t)=>t.status==='waiting'&&t.state?open(uid+'/'+t.id,t.state):workers.get(t.id)
  function track(s){
    if(eligible(s))workers.set(s.id,s)
    return ()=>{if(workers.get(s.id)===s)workers.delete(s.id)}
  }
  function describe(uid,t){
    const journal=decrypt(uid,t.id,t.steering)
    const live=active.includes(t.status)
    const canSteer=live&&journal.items.length<limit&&eligible(state(uid,t))
    const steering=journal.items.map((row,i)=>({...row,status:i<journal.applied?'applied':live?'queued':'missed'}))
    return {...(canSteer?{canSteer:true}:{}),...(steering.length?{steering}:{})}
  }
  function steer(uid,bot,id,input){
    if(typeof input!=='string'||input.length>2000||!/[^\s\p{Cf}]/u.test(input)||/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\p{Bidi_Control}]/u.test(input))
      fail(400,'تغییر رو در حداکثر ۲۰۰۰ نویسه و بدون رمز یا کلید بنویس.')
    guardComputerText(input)
    input=input.trim()
    db.exec('BEGIN IMMEDIATE')
    try{
      const t=get(`SELECT id,input,status,approval,state,steering FROM turns
        WHERE uid=? AND bot=? AND id=? AND thread='' AND (status IN ('running','remote') OR (status='waiting' AND until>?))`,uid,bot,id,Date.now())
      if(!t)conflict()
      const s=state(uid,t)
      if(!eligible(s)||s.uid!==uid||s.bot!==bot||s.id!==id)conflict()
      if(s.pilot&&/https?:\/\/|\.(?:csv|txt|md)\b/i.test(input))
        fail(400,'تغییر فقط روی همین سایت و با همون فایل ممکنه. نشانی یا نام فایل تازه نفرست.')
      const journal=decrypt(uid,id,t.steering)
      if(journal.items.length>=limit)conflict()
      journal.items.push({input,created:Date.now()})
      if(journal.items.reduce((n,r)=>n+change(r.input).length+2,t.input.length)>(s.pilot?3500:16000))
        fail(400,'متن درخواست و تغییرها طولانی شده. تغییر کوتاه‌تری بنویس.')
      const data=seal(tag(uid,id),journal)
      if(t.status==='waiting'){
        apply(s,journal)
        const approval=replaceApproval(s,JSON.parse(t.approval))
        run('UPDATE turns SET steering=?,state=?,approval=?,events=? WHERE uid=? AND id=?',data,seal(uid+'/'+id,s),JSON.stringify(approval),JSON.stringify(s.events),uid,id)
      }else{
        run('UPDATE turns SET steering=? WHERE uid=? AND id=?',data,uid,id)
      }
      db.exec('COMMIT')
      return {id,status:'queued'}
    }catch(error){db.exec('ROLLBACK');throw error}
  }
  function update(s){
    return eligible(s)&&apply(s,read(s))
  }
  // An answer to the previous goal (including an automatic tool request)
  // cannot leave the planner once the new instruction has been accepted.
  function check(s){
    if(eligible(s)&&!s.pending&&read(s).items.length>(s.steered||0))throw redirected
  }
  const redirected=Symbol('redirected')
  function delivered(s){
    if(!s.steered)return
    const journal=read(s)
    if(journal.applied>=s.steered)return
    journal.applied=s.steered
    run("UPDATE turns SET steering=? WHERE uid=? AND id=? AND status='running'",seal(tag(s.uid,s.id),journal),s.uid,s.id)
  }
  return {track,describe,steer,update,check,redirected,delivered}
}
