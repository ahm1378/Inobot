import {createBrowser} from './browser.mjs'
import {createComputer} from './computer.mjs'
import {randomUUID} from 'node:crypto'
import {fail} from './store.mjs'
import {screenAction,validMacAppName} from '../devices/screen-protocol.mjs'

const invalid=()=>fail(400,'درخواست نمایشگر معتبر نیست.')
const unavailable=()=>fail(409,'اشتراک صفحه روی مک فعال نیست.')
const maxWindow=15*60*1000
const maxAge=12000
const limit=850000
const appKey=name=>name.normalize('NFC').toLowerCase()
function selectedApps(names=[]){
  if(!Array.isArray(names)||names.length>16||!names.every(validMacAppName))invalid()
  return names.filter(label=>names.filter(v=>appKey(v)===appKey(label)).length===1)
}
function jpeg(data){
  if(!Buffer.isBuffer(data)||data.length<100||data.length>limit||data[0]!==255||data[1]!==216||
    data.at(-2)!==255||data.at(-1)!==217)invalid()
  return data
}
function normalizeObservation(result){
  if(!Array.isArray(result?.items)) invalid()
  return {app:String(result.app||'').slice(0,128),items:result.items.slice(0,50).map(o=>{
    if(!o || typeof o.text!=='string'||![o.x,o.y].every(n=>Number.isFinite(n)&&n>=0&&n<=1))invalid()
    return {text:o.text.slice(0,150),x:o.x,y:o.y}
  })}
}
// Only fully authenticated device heartbeats can open a session. No screenshots,
// live Mac requests, keys or OCR responses are written to the device queue.
export function createScreens(store,devices,{env={},fetch=globalThis.fetch,now=Date.now}={}){
  const {db,get,run}=store
  const desks=Array.from({length:3},(_,i)=>env['DESK_TOKEN_'+(i+1)])
  const enabled=desks.every(k=>typeof k==='string'&&k.length>=32)&&new Set(desks).size===3
  const live=new Map(), stopped=new Map()
  db.exec('CREATE TABLE IF NOT EXISTS desktop_slots(uid TEXT PRIMARY KEY,slot INTEGER UNIQUE NOT NULL CHECK(slot BETWEEN 1 AND 3))')
  function slotFor(uid){
    if(!enabled)return
    if(!get('SELECT 1 FROM accounts WHERE id=?',uid))fail(403,'دسترسی ندارید.')
    let binding=get('SELECT slot FROM desktop_slots WHERE uid=?',uid)
    if(!binding){
      run('INSERT OR IGNORE INTO desktop_slots(uid,slot) SELECT ?,n FROM (SELECT 1 n UNION ALL SELECT 2 UNION ALL SELECT 3) WHERE n NOT IN (SELECT slot FROM desktop_slots) LIMIT 1',uid)
      binding=get('SELECT slot FROM desktop_slots WHERE uid=?',uid)
    }
    return binding?.slot
  }
  const browser=createBrowser({env,slotFor,now})
  const computer=createComputer({env,slotFor,fetch})
  async function cloud(uid,action){
    const slot=slotFor(uid)
    if(!slot)fail(409,'میزکار در دسترس نیست.')
    const headers={Authorization:'Bearer '+desks[slot-1]}
    if(action)headers['Content-Type']='application/json'
    const result=await fetch('http://desk'+slot+':7890/'+(action?'action':'frame'),{
      headers,redirect:'error',method:action?'POST':'GET',body:action?JSON.stringify(action):undefined,
      signal:AbortSignal.timeout(8500)
    }).catch(()=>fail(503,'منتظر روشن شدن میزکارم. کمی بعد دوباره امتحان کن.'))
    if(!result.ok){
      await result.body?.cancel()
      if(result.status===409)fail(409,'فایلی با این نام وجود داره. اسم دیگه‌ای انتخاب کن.')
      fail(502,'میزکار این درخواست رو انجام نداد. وضعیت صفحه رو بررسی کن.')
    }
    let size=0;const chunks=[]
    for await(const part of result.body){
      if((size+=part.byteLength)>(action?1000000:limit))invalid()
      chunks.push(part)
    }
    const b=Buffer.concat(chunks)
    if(!action)return jpeg(b)
    const raw=JSON.parse(b.toString())
    if(raw?.ok===false)fail(502,'این کار روی میزکار انجام نشد.')
    return raw
  }
  function stop(uid,target){
    const s=live.get(target)
    if(!s||s.uid!==uid)return
    stopped.set(s.session,Math.max(s.until,now()+maxWindow))
    s.pending?.finish(null)
    live.delete(target)
  }
  function purge(){
    for(const [id,s] of live) {
      if(s.until<=now()||now()-s.seen>(s.pending?.sent?55000:maxAge)||
         !get('SELECT 1 FROM paired_devices WHERE owner=? AND id=?',s.uid,id))stop(s.uid,id)
      else if(s.frame&&(s.viewUntil<=now()||now()-s.frameAt>4800))s.frame=null
    }
    for(const [sid,expires] of stopped)if(expires<=now())stopped.delete(sid)
  }
  const timer=setInterval(purge,1500).unref()
  function close(){clearInterval(timer);void browser.close();for(const [id,s] of live)stop(s.uid,id)}
  function device(uid,target){
    purge()
    const s=live.get(target)
    if(!s||s.uid!==uid)unavailable()
    return s
  }
  // Internal, process-local identity. Never expose the grant to the UI, model
  // or a persisted turn. Even a reused session ID cannot resume a prior turn.
  function delegation(uid,target,session){
    if(!target||!live.has(target))return
    purge()
    const s=live.get(target)
    if(s&&s.uid===uid&&s.session===session&&now()-s.seen<=maxAge)return s.grant
  }
  function heartbeat(token,body){
    const target=devices.authenticate(token)
    const user=get(`SELECT owner FROM paired_devices WHERE id=? AND capabilities='["screen"]'`,target)
    if(!user)unavailable()
    const uid=user.owner
    const {session,ttlMs,frame,closing,outcome,opening}=body
    if(typeof session!=='string'||!/^[a-f0-9-]{36}$/.test(session))invalid()
    purge()
    const old=live.get(target)
    if(closing===true||stopped.has(session)){
      if(old?.session===session)stop(uid,target)
      devices.revoke(uid,target)
      return {stop:true}
    }
    if(!Number.isInteger(ttlMs)||ttlMs<1||ttlMs>maxWindow)invalid()
    if(old&&old.session!==session)fail(409,'یک جلسهٔ دیگه روی این مک فعاله.')
    if(!old&&opening!==true)return {stop:true}
    const s=old||{uid,session,until:now()+ttlMs,viewUntil:0,frameAt:0}
    if(!old&&body.delegation===true){
      s.apps=selectedApps(body.apps)
      s.grant=Symbol('local Mac consent')
    }
    // The local helper may be awaiting a one-off native confirmation. Allow
    // that reply inside the pending-job timeout, never a new command.
    if(s.grant&&body.delegation!==true){
      delete s.grant
      delete s.apps
      if(s.pending?.delegated)s.pending.finish(null)
    }
    s.seen=now()
    s.until=Math.min(s.until,now()+ttlMs)
    if(frame&&s.viewUntil>now()){
      if(typeof frame!=='string'||frame.length>Math.ceil(limit/3)*4)invalid()
      s.frame=jpeg(Buffer.from(frame,'base64'));s.frameAt=now()
    }
    live.set(target,s)
    if(outcome&&s.pending?.sent&&outcome.id===s.pending.id){
      s.pending.finish(outcome.result?.ok===true?
        (s.pending.action.kind==='observe'?normalizeObservation(outcome.result):{ok:true}):null)
    }
    const response={viewing:s.viewUntil>now()}
    if(s.pending&&!s.pending.sent){
      s.pending.sent=true
      response.job={id:s.pending.id,action:s.pending.action}
      if(s.pending.delegated)response.job.delegation=true
    }
    return response
  }
  function status(uid){
    purge()
    const sharing=[...live].filter(([,s])=>s.uid===uid).map(([id,s])=>{
      const active=s.grant&&now()-s.seen<=maxAge
      return {id,until:s.until,...(active?{delegation:true}:{}),...(active&&s.apps?.length?{apps:[...s.apps]}:{})}
    })
    return {cloud:!!slotFor(uid),browser:browser.status(uid),...(computer.slotForUser(uid)?{computer:computer.status(uid)}:{}),sharing}
  }
  async function frame(uid,target){
    if(target==='computer')return computer.frame(uid)
    if(target==='browser')return browser.frame(uid)
    if(target==='cloud')return cloud(uid)
    const s=device(uid,target)
    s.viewUntil=now()+3600
    return s.frame||null
  }
  async function input(uid,target,action,options={}){
    const delegated=options.grant!==undefined
    if(delegated&&(!options.grant||options.grant!==delegation(uid,target,options.session)))unavailable()
    if(action?.kind==='focus'&&(!delegated||options.focus!==true||
       !validMacAppName(action.app)||!live.get(target)?.apps?.some(label=>appKey(label)===appKey(action.app))))invalid()
    options.signal?.throwIfAborted()
    if(target==='computer')return computer.input(uid,action)
    screenAction(action,options)
    if(target==='browser')return browser.action(uid,action)
    if(target==='cloud'){
      if(action.kind==='observe')invalid()
      return cloud(uid,action)
    }
    const s=device(uid,target)
    if(s.pending)fail(409,'اول حرکت قبلی رو روی مک تأیید کن.')
    return new Promise((resolve,reject)=>{
      const job={id:randomUUID(),action,sent:false,delegated}
      const cancel=()=>job.finish(null)
      const timeout=setTimeout(()=>job.finish(null),Math.min(52000,s.until-now()))
      s.pending=job
      job.finish=result=>{
        if(s.pending!==job)return
        clearTimeout(timeout)
        options.signal?.removeEventListener('abort',cancel)
        delete s.pending
        if(!result)reject(Object.assign(new Error('روی مک تأیید نشد یا مهلت تموم شد. قبل از تکرار صفحه رو بررسی کن.'),{public:true,status:409}))
        else resolve(result)
      }
      options.signal?.addEventListener('abort',cancel,{once:true})
    })
  }
  function binding(uid,target){
    if(target==='computer')return computer.slotForUser(uid)||unavailable()
    if(!target||target==='rakazo')return null
    if(target==='browser')return browser.slotForUser(uid)||unavailable()
    if(target==='cloud')return slotFor(uid)||unavailable()
    return device(uid,target).session
  }
  return {heartbeat,stop,status,frame,input,close,cloud,binding,delegation,browser,computer}
}
