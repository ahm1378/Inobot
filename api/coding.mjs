import {randomUUID} from 'node:crypto'
import {z} from 'zod'
import {fail} from './store.mjs'
import {codingTools,hash,inspectFiles,sensitive,rules,testFile,verifyDesign} from '../devices/coding-contract.mjs'
import {complete as providerCall} from './providers.mjs'
import {MAX_PRICE} from './budget.mjs'
import {validText} from '../devices/protocol.mjs'
import {adviceOnly} from './response-policy.mjs'
import {needsResearch,publicReferences,verifyWebsite} from './coding-web.mjs'
const conflict=()=>fail(409,'این کار تغییر کرده. فهرست رو تازه کن.')
const DAY=86400000
const active="('running','queued','paused')"
const tag=(uid,id)=>'coding/'+uid+'/'+id
const leaseMs=10*60000
const routeFits=(workflow,route)=>!!route&&(workflow==='agy-web'?route.provider==='antigravity'&&!route.cloud:workflow==='agy'?route.provider==='antigravity':!route.cloud)

// Explicit prefix or an actual handoff imperative. Merely discussing the
// provider, login or pricing must not cause a billable model call.
export function chatRequest(input){
  const text=input.trim()
  const command=text.match(/^\/(bug|agy)(?:\s+|$)/i)
  if(command)return {workflow:command[1].toLowerCase(),text:text.slice(command[0].length).trim()}
  if(adviceOnly(text))return null
  const words=text.normalize('NFKC').toLowerCase().replace(/ي/g,'ی').replace(/ك/g,'ک').replace(/[\u200c\s]+/gu,' ')
    .replace(/[آا]نتی ?گر[اِ]?و[یي]تی|anti ?gravity/g,'antigravity')
  if(!words.includes('antigravity')||/[?؟]|(?:^| )(?:نده|نسپار|نفرست|نگو|نخواه|نکن|نمی|اگه|اگر|چطور|چجوری|آیا|چرا|مثلا|مثلاً|don't|do not|how|if)(?: |$)/u.test(words))return null
  const request=/(?:^| )(?:به antigravity (?:بسپار|بده|بگو|واگذار کن)|از antigravity (?:بخواه|بپرس)|(?:بسپار|بده|بفرست) (?:به )?antigravity|(?:delegate|assign|hand) (?:this )?(?:task )?to antigravity)(?=$|[\s:،,.])/u
  if(request.test(words))return {workflow:'agy',text,natural:true}
  return null
}

// Only paired coding workers claim reports. File contents and provider replies
// never enter the queue. Persist the test contract and chargeable-step counter.
export function createCoding(ctx,now=Date.now){
  const {store,devices,forge,env={},budget,complete=providerCall}=ctx
  const {db,get,run,all,seal,open,read,put}=store
  db.exec(`
    CREATE TABLE IF NOT EXISTS coding_jobs(
      id TEXT PRIMARY KEY, uid TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      source TEXT NOT NULL, external TEXT NOT NULL, body BLOB NOT NULL,
      created INTEGER NOT NULL, expires INTEGER NOT NULL, status TEXT NOT NULL,
      device TEXT, provider TEXT, rounds INTEGER NOT NULL, round INTEGER NOT NULL DEFAULT 0,
      contract TEXT, baseline TEXT, lease TEXT, until INTEGER, stage TEXT, note TEXT, proposal TEXT,
      UNIQUE(uid,source,external)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS coding_context(turn TEXT PRIMARY KEY REFERENCES turns(id) ON DELETE CASCADE,uid TEXT NOT NULL,device TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS coding_active ON coding_jobs(device,status,created);
    CREATE UNIQUE INDEX IF NOT EXISTS coding_one_worker ON coding_jobs(device) WHERE status='running';
    CREATE TABLE IF NOT EXISTS coding_rounds(
      job TEXT NOT NULL REFERENCES coding_jobs(id) ON DELETE CASCADE,
      round INTEGER NOT NULL, started INTEGER NOT NULL, PRIMARY KEY(job,round)
    ) STRICT;
  `)
  const columns=all('PRAGMA table_info(coding_jobs)').map(c=>c.name)
  for(const [name,type] of Object.entries({workflow:"TEXT NOT NULL DEFAULT 'bug'",cloud:'INTEGER NOT NULL DEFAULT 0',design:'TEXT',seed:'BLOB',evidence:'BLOB',pin:'TEXT',research:'INTEGER NOT NULL DEFAULT 0',webrefs:'BLOB',website:'BLOB'})){
    if(!columns.includes(name))db.exec('ALTER TABLE coding_jobs ADD COLUMN '+name+' '+type)
  }
  function list(uid){
    const workers=devices.list(uid).filter(d=>codingTools.includes(d.capabilities[0]))
      .map(d=>({name:d.name,id:d.id,online:d.online,provider:d.capabilities[0].slice(7)}))
    const cloud=ctx.cloudCoding?.device(uid)
    if(cloud)workers.push(cloud)
    return workers
  }
  const sharedKey=()=>read('_','pool')?.key||env.OPENROUTER_API_KEY
  function target(uid){
    const route=read(uid,'coding-route')
    const worker=route&&list(uid).find(d=>d.id===route.device)
    return worker?{...route,provider:worker.provider,cloud:!!worker.cloud,online:worker.online,name:worker.name}:null
  }
  function macRoute(uid){
    const r=target(uid)
    if(routeFits('agy-web',r))return r
  }
  function rememberMac(uid,turn){
    const r=macRoute(uid)
    if(r?.online)run('INSERT OR IGNORE INTO coding_context(turn,uid,device) SELECT id,uid,? FROM turns WHERE id=? AND uid=?',r.device,turn,uid)
  }
  function progress(uid,id){
    const row=get('SELECT status,workflow,research,stage,pin,round FROM coding_jobs WHERE uid=? AND id=?',uid,id)
    if(!row)return 'این کار رو توی گفت‌وگو پیدا نکردم.'
    const web=row.workflow==='agy-web'
    if(row.status==='inbox'){
      const r=target(uid)
      if(row.pin&&r?.device!==row.pin)return 'اتصال مک تغییر کرده. هنوز کار رو به دستگاه دیگه‌ای نفرستادم.'
      if(row.pin&&!r?.online)return 'مکت الان آفلاینه. وقتی وصل بشه می‌تونی از همین‌جا کار رو شروع کنی.'
      if(web)return row.research?'با تأییدت اول چند سایت مشابه رو بررسی می‌کنم، بعد ساخت صفحه رو به Antigravity مکت می‌سپرم. پیش‌نمایش رو بعد از تست روی موبایل و دسکتاپ همین‌جا می‌ذارم.':'با تأییدت، ساخت صفحه رو به Antigravity مکت می‌سپرم و پیش‌نمایش رو بعد از تست می‌ذارم همین‌جا.'
      return row.pin?'با تأییدت کار رو به Antigravity مکت می‌سپرم و نتیجهٔ تست رو همین‌جا می‌ذارم.':'هنوز شروع نشده. منتظر تأییدت برای فرستادن کار به Antigravity هستم.'
    }
    if(web&&row.status==='running')return row.stage==='test'?'دارم صفحه رو روی موبایل و دسکتاپ امتحان می‌کنم.':
      row.research&&row.round<2?'دارم نمونه‌های مشابه رو بررسی می‌کنم.':'Antigravity داره صفحه رو روی مکت می‌سازه.'
    if(web&&row.status==='done')return 'صفحه آماده‌ست. تست موبایل و دسکتاپ رو گذروند و می‌تونی همین‌جا ببینیش. هنوز عمومی نشده.'
    return ({running:'کار هنوز در حال انجامه.',queued:'کار توی صفه و هنوز شروع نشده.',failed:'هنوز نتیجهٔ قابل‌تأیید ندارم.',cancelled:'کار لغو شد.',paused:'کار متوقف شده و منتظر ادامه است.',done:'کار تموم شد و تست‌ها گذشتن.'})[row.status]
  }
  function sweep(){
    const t=now()
    run("UPDATE coding_jobs SET status='failed',note='مهلت این کار تموم شد.',lease=NULL WHERE status IN ('queued','running','paused','inbox') AND expires<=?",t)
    run("UPDATE coding_jobs SET status=CASE WHEN round>=rounds THEN 'failed' ELSE 'paused' END,note='اتصال قطع شد. نتیجهٔ آخرین مرحله رو روی دستگاه بررسی کن.',lease=NULL WHERE status='running' AND until<=?",t)
    run("DELETE FROM coding_jobs WHERE expires<?",t-14*DAY)
  }
  const view='id,source,created,status,round,rounds,provider,note,workflow,cloud,evidence,pin,research'
  function present(uid,row){
    const {evidence,cloud,pin,research,...ticket}=row
    return {...ticket,cloud:!!cloud,...(pin&&{pinned:pin}),...(research&&{research:true}),...(evidence&&{result:open(tag(uid,row.id)+'/result',evidence)})}
  }
  function status(uid){
    sweep()
    const tickets=all("SELECT "+view+",body FROM coding_jobs WHERE uid=? ORDER BY status IN ('queued','running','paused','inbox') DESC,created DESC,rowid DESC LIMIT 100",uid)
      .map(({body,...row})=>({...present(uid,row),text:open(tag(uid,row.id),body)}))
    return {devices:list(uid),route:target(uid),tickets:budget?.attach?budget.attach(uid,tickets):tickets}
  }
  function attach(uid,turns){
    if(!turns.length)return turns
    const hashes=turns.map(t=>hash(t.id))
    const where=" WHERE uid=? AND source='chat' AND external IN ("+hashes.map(()=>'?').join(',')+')'
    if(!get('SELECT 1 FROM coding_jobs'+where+' LIMIT 1',uid,...hashes))return turns
    sweep()
    const route=target(uid)
    const byTurn=new Map(all('SELECT external,body,'+view+' FROM coding_jobs'+where,uid,...hashes)
      .map(({external,body,...row})=>[external,{...present(uid,row),
        ...(row.pin&&row.status==='inbox'&&{text:open(tag(uid,row.id),body)})}]))
    return turns.map((turn,i)=>{
      const coding=byTurn.get(hashes[i])
      if(!coding)return turn
      if(routeFits(coding.workflow,route)&&(!coding.pinned||coding.pinned===route.device)&&['inbox','paused','queued'].includes(coding.status))coding.route=route
      if(coding.workflow==='agy-web'||coding.pinned)return {...turn,output:progress(uid,coding.id),coding}
      const output=coding.status==='done'?'نسخهٔ آماده از آزمون‌ها گذشت.':
        coding.status==='failed'?'نتیجهٔ قابل تأیید نگرفتم.':coding.status==='cancelled'?'کار لغو شد.':
        coding.status==='paused'?'کار متوقف شده و منتظر ادامه است.':
        coding.status==='running'?'دارم کار رو پیگیری می‌کنم.':
        coding.status==='queued'?(coding.workflow==='agy'?'کار در صف Antigravity قرار گرفت.':'گزارش باگ در صف کدنویسی قرار گرفت.'):
        coding.workflow==='agy'?'کار برای Antigravity ثبت شد.':'گزارش باگ ثبت شد و منتظر تأییده.'
      return {...turn,output,coding}
    })
  }
  function workerFor(uid,deviceId,rounds=3){
    const w=deviceId&&list(uid).find(d=>d.id===deviceId)
    return w?{device:w.id,provider:w.provider,cloud:!!w.cloud,online:w.online,name:w.name,rounds}:null
  }
  function detach(uid,device){
    if(read(uid,'coding-route')?.device===device)put(uid,'coding-route',null)
    run("UPDATE coding_jobs SET status='cancelled',lease=NULL,note='اتصال کدنویسی قطع شد.' WHERE uid=? AND device=? AND status IN "+active,uid,device)
    ctx.dev?.bindings?.revokeConnection(uid,{deviceId:device,reason:'اتصال کدنویسی قطع شد.'})
  }
  function configure(uid,input){
    const {expectedDevice,...options}=input
    const route=options.device===null?null:z.strictObject({device:z.uuid(),auto:z.boolean(),rounds:z.int().min(1).max(24)}).parse(options)
    if(route&&!forge)fail(503,'اجرای تست روی سرور فعال نیست.')
    const worker=route&&list(uid).find(d=>d.id===route.device)
    if(route&&!worker)conflict()
    if(worker?.provider==='hamrah'&&!sharedKey())fail(409,'اعتبار مشترک مدل فعال نیست.')
    const old=read(uid,'coding-route')
    if(expectedDevice!==undefined){
      if((old?.device??null)!==expectedDevice)conflict()
    }
    // T008 / FR07 / A03: Changing the default route affects FUTURE jobs only;
    // existing bound jobs continue on their approved device unless explicitly detached/cancelled.
    put(uid,'coding-route',route)
    return {ok:true}
  }
  function quota(uid,rounds){
    // Include reserved rounds of unfinished tasks, even across a day boundary.
    const {used}=get("SELECT count(*) used FROM coding_rounds r JOIN coding_jobs j ON j.id=r.job WHERE j.uid=? AND r.started>=?",uid,now()-DAY)
    const {held}=get("SELECT coalesce(sum(rounds-round),0) held FROM coding_jobs WHERE uid=? AND status IN "+active,uid)
    return used+held+rounds<=48
  }
  function receive(uid,source,key,text,{workflow='bug',natural=false,pin,research}={}){
    const web=workflow==='agy-web'
    if(workflow!=='bug'&&(!['agy','agy-web'].includes(workflow)||source!=='chat'))conflict()
    if(!['chat','telegram','whatsapp'].includes(source)||!validText(key,256)||!validText(text,web?16000:2000)||sensitive(text))
      fail(400,'گزارش رو بدون کد ورود، رمز یا کلید و در حداکثر ۲۰۰۰ حرف بفرست.')
    sweep()
    const external=hash(key)
    const previous=get('SELECT id,status FROM coding_jobs WHERE uid=? AND source=? AND external=?',uid,source,external)
    if(previous)return previous
    const route=target(uid)
    if((web||pin)&&(!pin||pin!==macRoute(uid)?.device||!natural))conflict()
    const auto=!!(!natural&&routeFits(workflow,route)&&route.auto&&forge&&quota(uid,route.rounds))
    const id=randomUUID(),state=auto?'queued':'inbox',t=now()
    if(get("SELECT count(*) n FROM coding_jobs WHERE uid=? AND (created>=? OR status IN ('queued','inbox','running','paused'))",uid,t-DAY).n>=60)
      fail(429,'صف گزارش‌ها پر شده. چند مورد رو بررسی کن.')
    run('INSERT INTO coding_jobs(id,uid,source,external,body,created,expires,status,device,provider,rounds,workflow,cloud,pin,research) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      id,uid,source,external,seal(tag(uid,id),text.trim()),t,t+3*DAY,state,auto?route.device:null,
      auto?route.provider:workflow!=='bug'?'antigravity':null,route?.rounds||3,workflow,auto&&route.cloud?1:0,pin||null,web&&(research??needsResearch(text))?1:0)
    ctx.dev?.legacyAdapter?.syncCodingJob(uid,id)
    return {id,status:state}
  }
  function ticket(uid,{id,action,device,rounds}){
    sweep()
    const row=get('SELECT * FROM coding_jobs WHERE uid=? AND id=?',uid,z.uuid().parse(id))
    if(!row)conflict()
    if(action==='cancel'&&['inbox','queued','running','paused'].includes(row.status)){
      run("UPDATE coding_jobs SET status='cancelled',lease=NULL,note='لغو شد. درخواست شروع‌شده ممکنه تا پایان همین مرحله ادامه پیدا کنه.' WHERE id=?",id)
      ctx.dev?.legacyAdapter?.syncCodingJob(uid,id)
      return {ok:true}
    }
    if(action==='resume'&&row.status==='paused'&&row.device&&row.round<row.rounds){
      const bound=workerFor(uid,row.device,row.rounds)
      if(!bound||!forge||bound.provider!==row.provider||!routeFits(row.workflow,bound))conflict()
      if(row.pin&&(row.pin!==bound.device||bound.cloud||!bound.online))fail(409,'همون مکی که برای این کار انتخاب کردی باید وصل باشه.')
      run("UPDATE coding_jobs SET status='queued',note=NULL WHERE id=?",id)
      ctx.dev?.legacyAdapter?.syncCodingJob(uid,id)
      return {ok:true}
    }
    const route=target(uid)
    if(!route||!forge)fail(409,'اول یک دستگاه کدنویسی انتخاب کن.')
    if(row.pin&&(row.pin!==route.device||route.cloud||!route.online))fail(409,'همون مکی که برای این کار انتخاب کردی باید وصل باشه.')
    if(row.research&&!row.webrefs&&route.rounds<2)fail(409,'برای بررسی نمونه‌ها و ساخت صفحه حداقل دو دور لازمه.')
    if(!routeFits(row.workflow,route))fail(409,row.workflow==='agy'?'برای این کار اول مسیر Antigravity رو انتخاب کن.':'برای گزارش باگ، یک پروژهٔ محلی با آزمون ثابت انتخاب کن.')
    if(action==='approve'&&row.status==='inbox'){
      if((device!==undefined&&device!==route.device)||(rounds!==undefined&&rounds!==route.rounds))conflict()
      if(!quota(uid,route.rounds))fail(429,'سقف دورهای کدنویسی امروز پر شده.')
      run("UPDATE coding_jobs SET status='queued',device=?,provider=?,rounds=?,cloud=? WHERE id=?",route.device,route.provider,route.rounds,+route.cloud,id)
      ctx.dev?.legacyAdapter?.syncCodingJob(uid,id)
    }else conflict()
    return {ok:true}
  }
  function claim(device,{protocol,web}={protocol:2}){
    sweep()
    if(!forge||get("SELECT 1 FROM coding_jobs WHERE device=? AND status='running'",device))return {job:null}
    const row=get("SELECT * FROM coding_jobs WHERE device=? AND status='queued' ORDER BY created,rowid LIMIT 1",device)
    if(!row)return {job:null}
    const bound=workerFor(row.uid,device,row.rounds)
    if(!bound||bound.provider!==row.provider||Boolean(bound.cloud)!==Boolean(row.cloud)||(bound.provider==='hamrah'&&!sharedKey())||!routeFits(row.workflow,bound))return {job:null}
    if(ctx.dev?.bindings?.isBindingRevoked(row.uid,{deviceId:device,sinceTimestamp:row.created}))return {job:null}
    const site=row.workflow==='agy-web'
    if(row.pin&&row.pin!==device)return {job:null}
    if(row.workflow!=='bug'&&(protocol!==2||site&&web!==true)){
      run("UPDATE coding_jobs SET note='نسخهٔ جدید ابزار کدنویسی رو دریافت و دوباره اجرا کن.' WHERE id=?",row.id)
      return {job:null,upgrade:true}
    }
    const lease=randomUUID()
    if(!run("UPDATE coding_jobs SET status='running',stage=CASE WHEN stage='design' THEN stage ELSE 'base' END,note='دارم نسخهٔ اولیه رو بررسی می‌کنم.',lease=?,until=? WHERE id=? AND status='queued'",hash(lease),now()+leaseMs,row.id).changes)conflict()
    ctx.dev?.legacyAdapter?.syncCodingJob(row.uid,row.id)
    return {job:{id:row.id,lease,provider:row.provider,workflow:row.workflow,round:row.round,rounds:row.rounds,expires:row.expires,text:open(tag(row.uid,row.id),row.body),
      ...(site&&{research:!!row.research,references:row.webrefs?open(tag(row.uid,row.id)+'/refs',row.webrefs):[]})}}
  }
  function current(device,input){
    sweep()
    const row=get("SELECT * FROM coding_jobs WHERE device=? AND id=? AND lease=? AND status='running'",device,z.uuid().parse(input.id),hash(z.uuid().parse(input.lease)))
    if(!row||input.round!==row.round)conflict()
    const bound=workerFor(row.uid,device,row.rounds)
    if(!bound||bound.provider!==row.provider||ctx.dev?.bindings?.isBindingRevoked(row.uid,{deviceId:device,sinceTimestamp:row.created}))conflict()
    return row
  }
  function stop(row,status,note,evidence){
    run('UPDATE coding_jobs SET status=?,note=?,lease=NULL,evidence=? WHERE id=? AND lease=?',status,note,
      evidence?seal(tag(row.uid,row.id)+'/result',evidence):null,row.id,row.lease)
    ctx.dev?.legacyAdapter?.syncCodingJob(row.uid,row.id)
    return {status,note}
  }
  function design(row){
    if(row.rounds-row.round<2)return stop(row,'failed','برای آزمون‌نویسی و پیاده‌سازی دست‌کم دو دور لازمه. سقف دورها رو بیشتر کن و کار تازه‌ای بساز.')
    run("UPDATE coding_jobs SET stage='plan',until=?,note='اول معیارهای پذیرش کار رو مشخص می‌کنم.' WHERE id=?",now()+leaseMs,row.id)
    return {status:'running',design:true,log:'Design acceptance tests first.'}
  }
  function website(uid,id){
    const row=get("SELECT website FROM coding_jobs WHERE uid=? AND id=? AND workflow='agy-web' AND status='done'",uid,id)
    if(!row?.website)fail(404,'صفحه پیدا نشد.')
    return open(tag(uid,id)+'/html',row.website)
  }
  async function webStep(device,input,row){
    const key=tag(row.uid,row.id)
    const researching=!!row.research&&!row.webrefs
    const sources=input.op==='sources'
    if(!forge||row.pin!==device||row.provider!=='antigravity'||row.cloud||row.stage!=='model'||
       !['web','sources'].includes(input.op)||researching!==sources)conflict()
    const stage=sources?'read':'test'
    run('UPDATE coding_jobs SET stage=?,until=?,note=NULL WHERE id=?',stage,now()+leaseMs,row.id)
    try{
      if(sources){
        const refs=await publicReferences(input.domains,ctx.readPage)
        const fresh=current(device,input)
        if(fresh.stage!==stage)conflict()
        if(refs.length<2||row.round>=row.rounds)return stop(fresh,'failed','برای مقایسه، دو سایت قابل‌بررسی پیدا نکردم. لینک نمونه‌های مدنظرت رو بفرست.')
        run("UPDATE coding_jobs SET stage='ready',webrefs=? WHERE id=?",seal(key+'/refs',refs),row.id)
        return {status:'running',references:refs}
      }
      const {html,checks,profile}=input
      const proof=await verifyWebsite({html,checks,profile},forge)
      const fresh=current(device,input)
      if(fresh.stage!==stage)conflict()
      if(!proof.ok){
        if(row.round>=row.rounds)return stop(fresh,'failed','صفحه از بررسی نهایی نگذشت. این نسخه رو منتشر نکردم.')
        run("UPDATE coding_jobs SET stage='ready' WHERE id=?",row.id)
        return {status:'running',log:proof.log}
      }
      const sourcesUsed=row.webrefs?open(key+'/refs',row.webrefs).map(ref=>ref.url):[]
      const evidence={tests:proof.tests,snapshot:proof.snapshot,files:['index.html'],round:row.round,profile,sources:sourcesUsed}
      run("UPDATE coding_jobs SET status='done',website=?,evidence=?,lease=NULL,note=NULL WHERE id=? AND lease=?",
        seal(key+'/html',html),seal(key+'/result',evidence),row.id,row.lease)
      return {status:'done'}
    }catch(error){
      if(get("SELECT 1 FROM coding_jobs WHERE id=? AND status='running' AND lease=?",row.id,row.lease))
        stop(row,row.round>=row.rounds?'failed':'paused',sources?'نتونستم نمونه‌ها رو بررسی کنم.':'نتونستم تست صفحه رو کامل کنم.')
      throw error
    }
  }
  async function step(device,input){
    const row=current(device,input)
    if(input.op==='pause')return stop(row,row.round>=row.rounds?'failed':'paused','ورود به ابزار، فایل‌ها و وضعیت تست روی دستگاه رو بررسی کن.')
    if(input.op==='begin'){
      const site=row.workflow==='agy-web'
      if(!(site?['base','ready']:['ready','plan']).includes(row.stage)||row.round>=row.rounds)conflict()
      const next=row.stage==='plan'?'design':row.provider==='hamrah'?'pending':'model'
      const note=site?null:next==='design'?'دارم برای این درخواست آزمون مستقل می‌سازم.':
        row.workflow==='agy'?'منتظر نسخهٔ جدید از Antigravity هستم.':'دارم نسخهٔ اصلاحی رو آماده می‌کنم.'
      db.exec('BEGIN IMMEDIATE')
      try{
        if(!run("UPDATE coding_jobs SET stage=?,round=round+1,until=?,note=? WHERE id=? AND lease=? AND round=? AND stage=?",next,now()+leaseMs,note,row.id,row.lease,row.round,row.stage).changes)conflict()
        run('INSERT INTO coding_rounds VALUES(?,?,?)',row.id,row.round+1,now())
        db.exec('COMMIT')
      }catch(e){db.exec('ROLLBACK');throw e}
      return {round:row.round+1}
    }
    if(row.workflow==='agy-web')return webStep(device,input,row)
    if(input.op==='suggest'){
      const {files,log}=input
      if(row.provider!=='hamrah'||row.stage!=='pending'||!validText(log,3000)||sensitive(log)||
        row.proposal!==hash(inspectFiles(files).snapshot+'\0'+log))conflict()
      const key=sharedKey()
      if(!key||!budget)conflict()
      // Bind the paid request to a specific failing snapshot. Only the code
      // and the failure excerpt go to the shared model. Tests stay withheld.
      const source=Object.fromEntries(Object.entries(files).filter(([name])=>!testFile(name)))
      const messages=[{role:'system',content:rules},{role:'user',content:JSON.stringify({
        report:open(tag(row.uid,row.id),row.body),files:source,failedTest:log
      })}]
      const model=env.DEFAULT_MODEL||'deepseek/deepseek-v4.1-flash'
      run("UPDATE coding_jobs SET stage='asking' WHERE id=?",row.id)
      const hold=await budget.reserve(row.uid,{model,messages,turn:row.id,project:true})
      const result=await complete({provider:'openrouter',shared:true,key,model,messages,project:true,
        maxPrice:MAX_PRICE,onUsage:n=>budget.settle(hold,n),signal:AbortSignal.timeout(72000)})
      if(current(device,input).stage!=='asking'||result.tool_calls?.length||!result.content||sensitive(result.content))conflict()
      run("UPDATE coding_jobs SET stage='model' WHERE id=?",row.id)
      return {content:result.content}
    }
    if(!forge||input.op!=='test'||!['base','model','design'].includes(row.stage))conflict()
    const {files,plan,profile}=input
    const task=row.workflow==='agy'
    if(profile!==undefined&&(typeof profile!=='string'||!/^[a-zA-Z0-9_-]{1,48}$/.test(profile)))conflict()
    const {tests,contract,snapshot,names}=inspectFiles(files,{seed:task&&!row.design&&!plan})
    // An approved design step can only append a test and an optional blank
    // module to the exact baseline. Every subsequent test remains immutable.
    const adding=task&&row.stage==='design'&&plan&&!row.design
    const fingerprint=plan?hash(JSON.stringify(plan)):null
    if(adding){
      if((plan.module&&files[plan.module]!=='')||verifyDesign(files,plan)!==row.baseline)conflict()
    }else{
      if(fingerprint!==row.design||row.contract&&row.contract!==contract)conflict()
      if(row.stage==='design'&&snapshot!==row.baseline)conflict()
    }
    const hashes=Object.fromEntries(names.filter(n=>!testFile(n)).map(n=>[n,hash(files[n])]))
    const key=tag(row.uid,row.id)+'/seed'
    const seed=adding||!row.seed?seal(key,hashes):row.seed
    run("UPDATE coding_jobs SET stage='test',until=?,contract=?,baseline=?,design=?,seed=?,note='دارم تست‌های پروژه رو اجرا می‌کنم.' WHERE id=?",
      now()+leaseMs,contract,adding?snapshot:row.baseline||snapshot,fingerprint,seed,row.id)
    if(!tests.length)return design(row)
    const commands=[]
    if(tests.some(t=>t.endsWith('.mjs')))commands.push('node --test --test-reporter=tap *.test.mjs')
    if(tests.some(t=>t.endsWith('.py')))commands.push('python3 -B -m unittest discover -p "test_*.py"')
    try{
      const result=await forge({files,mode:'terminal',commands},AbortSignal.timeout(85000))
      const fresh=current(device,input)
      if(fresh.stage!=='test')conflict()
      const passed=result.ok&&result.tests===commands.length
      // Exit zero alone is insufficient. Empty and skipped suites do not count.
      const evidence=commands.every(c=>c.startsWith('node')?
        /^# pass [1-9]\d*$/m.test(result.log)&&/^# fail 0$/m.test(result.log)&&/^# skipped 0$/m.test(result.log)&&!/^# todo [1-9]/m.test(result.log):
        /^Ran [1-9]\d* tests? in /m.test(result.log)&&/^OK$/m.test(result.log))
      if(passed&&!evidence)return stop(row,'failed','تست قابل استناد پیدا نکردم.')
      if(passed){
        if(task&&!fresh.design&&fresh.baseline===snapshot)return design(fresh)
        if(!row.round||fresh.baseline===snapshot)return stop(row,'failed','خطا با تست‌های اولیه تکرار نشد. یک تست برای باگ اضافه کن.')
        const original=open(key,fresh.seed)
        const changed=Object.keys(hashes).filter(n=>original[n]!==hashes[n])
        const count=commands.reduce((n,c)=>n+Number(result.log.match(c.startsWith('node')?/^# pass (\d+)$/m:/^Ran (\d+) tests? in /m)?.[1]||0),0)
        return stop(row,'done',row.cloud?'نسخهٔ بررسی‌شده آمادهٔ دریافته.':'آزمون‌ها گذشتن. فایل‌ها روی دستگاه آمادهٔ بازبینی‌اند.',
          {round:row.round,snapshot,files:changed,tests:count,...(profile&&!row.cloud&&{profile})})
      }
      if(result.error!=='shell')return stop(row,'failed','تست‌ها قابل اجرا نبودن. محیط و زمان اجرا رو بررسی کن.')
      if(row.round>=row.rounds)return stop(row,'failed','تست‌ها هنوز نمی‌گذرن. به سقف تلاش‌ها رسیدم.')
      const log=result.log.slice(-2600)
      run("UPDATE coding_jobs SET stage='ready',until=?,proposal=?,note='خطا در تست دیده شد.' WHERE id=?",now()+leaseMs,hash(snapshot+'\0'+log),row.id)
      return {status:'running',log}
    }catch(e){
      if(get("SELECT 1 FROM coding_jobs WHERE id=? AND status='running' AND lease=?",row.id,row.lease))
        stop(row,row.round>=row.rounds?'failed':'paused','ارتباط با محیط تست قطع شد.')
      throw e
    }
  }
  return {status,configure,ticket,receive,claim,step,detach,attach,chatRequest,website,progress,macRoute,rememberMac}
}
