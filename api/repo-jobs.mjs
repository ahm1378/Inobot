import {randomUUID,createHash} from 'node:crypto'
import {statSync} from 'node:fs'
import {fail} from './store.mjs'
import {studioAccount,studioCall} from './studio/provider.mjs'
import {parseRepoURL,fetchRepo,unpackRepo,packRepo,safeRepoText} from './repo-source.mjs'
import {runRepo} from './repo-run.mjs'
import {repoPrompt,parseRepoReply,applyRepoEdits} from './repo-brain.mjs'
import {migrateUp} from './dev/runs/schema.mjs'
import {buildVerificationVerdict,formatDeliverySummary,parseTestLogCounts} from './dev/verification/verdict.mjs'

const DAY=86400000
const active=['working','queued','retry']
const phases={
  fetch:'دارم نسخهٔ مخزن رو می‌گیرم',
  setup:'دارم وابستگی‌ها و بسته‌های موردنیاز پروژه رو نصب می‌کنم',
  plan:'دارم ساختار پروژه و روش آزمایش رو بررسی می‌کنم',
  baseline:'دارم آزمون‌های نسخهٔ اولیه رو اجرا می‌کنم',
  red:'دارم بررسی می‌کنم آزمون تازه واقعاً مشکل رو تشخیص می‌ده',
  work:'دارم تغییرات رو با Antigravity پیش می‌برم',
  diagnose:'دارم رفتار پروژه رو بررسی می‌کنم',
  verify:'دارم تغییرات تازه رو آزمایش می‌کنم',
  suite:'دارم آزمون‌های اصلی مخزن رو دوباره اجرا می‌کنم',
  audit:'دارم نتیجه رو جداگانه با درخواستت تطبیق می‌دم'
}
const hash=s=>createHash('sha256').update(s).digest('hex')
const digest=files=>Object.fromEntries(Object.entries(files).map(([k,v])=>[k,hash(v)]))
const changed=(seed,files)=>[...new Set([...Object.keys(seed),...Object.keys(files)])].filter(k=>!Object.hasOwn(files,k)||seed[k]!==hash(files[k]))
const miss=()=>fail(404,'این کار پیدا نشد.')
const conflict=()=>fail(409,'وضعیت این کار تغییر کرده. دوباره بررسی کن.')
const depFailureRe=/(?:ModuleNotFoundError|ImportError|No module named|Cannot find (?:module|package)|command not found|DistributionNotFound|PackageNotFoundError|missing required|cannot find package)/i
const badRedSyntaxRe=log=>/(?:IndentationError|command not found|[Nn]o tests ran|collected 0 items|[Cc]annot open file|[Ee]rror: no such file)/.test(log)||(/SyntaxError/.test(log)&&!/does not provide an export named/i.test(log))

export function parseSuiteSummary(log=''){
  const ids=new Set()
  for(const m of log.matchAll(/^FAILED\s+([^\s]+)(?:\s+-|$)/gm))ids.add(m[1])
  for(const m of log.matchAll(/^test\s+([^\s]+)\s+\.\.\.\s+FAILED\s*$/gm))ids.add(m[1])
  const py=/(\d+)\s+failed,\s*(\d+)\s+passed\b/i.exec(log)
  if(py&&!/\b\d+\s+errors?\b/i.test(log)){
    const failed=Number(py[1]),passed=Number(py[2])
    if(failed>0&&passed>0&&ids.size===failed)return {failed,passed,ids}
  }
  const rs=/test result: FAILED\.\s*(\d+)\s+passed;\s*(\d+)\s+failed;/i.exec(log)
  if(rs){
    const passed=Number(rs[1]),failed=Number(rs[2])
    if(failed>0&&passed>0&&ids.size===failed)return {failed,passed,ids}
  }
  return null
}

export function nonRegressedOmittedSuite(p,suiteLog){
  if(!(p.omitted>0)||!p.initial||p.initial.code===0)return false
  const base=parseSuiteSummary(p.initial.log),curr=parseSuiteSummary(suiteLog)
  if(!base||!curr||curr.passed<base.passed||curr.ids.size>base.ids.size)return false
  const goalLower=(p.goal||'').toLowerCase()
  for(const id of curr.ids){
    if(!base.ids.has(id))return false
    const shortName=id.split('::').pop().toLowerCase()
    const fileName=id.split('::')[0].split('/').pop().toLowerCase()
    if((shortName&&goalLower.includes(shortName))||(fileName&&goalLower.includes(fileName)))return false
  }
  return true
}

export const repoIntent=input=>/^\s*\/repo(?:\s|$)/i.test(input)||/^\s*\/agy\s+https:\/\/github\.com\//i.test(input)
export function repoRequest(input){
  const m=input.trim().match(/^\/(?:repo|agy)\s+(\S+)\s+([\s\S]+)$/i)
  if(!m||!safeRepoText(input))fail(400,'لینک مخزن و شرح کار رو بدون کلید یا رمز وارد کن.')
  const source=m[1],upload=/^upload:([a-f0-9-]{36})$/i.exec(source)?.[1]
  const {owner,repo}=upload?{}:parseRepoURL(source)
  let days=3,limit=96,baseline='',setup=''
  const goal=m[2].replace(/^(days|calls|test|setup):[ \t]*(.*)$/gmi,(_,key,value)=>{
    const k=key.toLowerCase()
    if(k==='days')days=Number(value)
    else if(k==='calls')limit=Number(value)
    else if(k==='setup')setup=value.trim()
    else baseline=value.trim()
    return ''
  }).trim()
  if(!goal||goal.length>9500||baseline.length>3000||setup.length>3000||!Number.isInteger(limit)||!Number.isInteger(days)||limit<4||limit>200||days<1||days>7)
    fail(400,'شرح کار و بازهٔ ۱ تا ۷ روز و ۴ تا ۲۰۰ درخواست رو بررسی کن.')
  return {name:upload?'مخزن شخصی':owner+'/'+repo,source,upload,days,limit,goal,baseline,...(setup?{setup}:{})}
}

export function createRepoJobs(ctx){
  const {db,run,get,all,seal,open}=ctx.store,now=ctx.repoNow||Date.now
  const runner=ctx.repoRun||runRepo
  const purgeEnv=envId=>{if(envId&&typeof runner.purge==='function')void runner.purge(envId)}
  const enabled=!!(ctx.repoRun||statSync('/run/hamrah-forge/repo.sock',{throwIfNoEntry:false})?.isSocket())
  const inflight=new Map()
  let stopped=false
  db.exec(`CREATE TABLE IF NOT EXISTS repo_uploads(id TEXT PRIMARY KEY,uid TEXT REFERENCES accounts(id) ON DELETE CASCADE,created INTEGER,body BLOB);
    CREATE TABLE IF NOT EXISTS repo_jobs(id TEXT PRIMARY KEY,uid TEXT REFERENCES accounts(id) ON DELETE CASCADE,
      status TEXT NOT NULL,revision INTEGER NOT NULL,due INTEGER NOT NULL,payload BLOB NOT NULL,tree BLOB);
    CREATE INDEX IF NOT EXISTS repo_due ON repo_jobs(status,due);`)
  // Keep the poll path independent of file count. Never send source, goals,
  // raw tool output, prompts or reviewer notes with the status projection.
  db.exec('CREATE TABLE IF NOT EXISTS repo_progress(id TEXT PRIMARY KEY REFERENCES repo_jobs(id) ON DELETE CASCADE,view BLOB NOT NULL)')
  migrateUp(ctx.store,{now})
  function progress(uid,id,{name,phase,steps,limit,changed,commit,deadline,error,checks,omitted,days,ready,verdict}){
    const view={name,phase,steps,limit,changed,commit,deadline,error,checks,omitted,days,canDownload:!!ready,...(verdict?{verdict}:{})}
    run('INSERT OR REPLACE INTO repo_progress VALUES(?,?)',id,seal(key(uid,id,'view'),view))
  }
  const key=(uid,id,what='job')=>'repo/'+uid+'/'+id+'/'+what
  for(const old of all('SELECT id,uid,payload FROM repo_jobs WHERE id NOT IN (SELECT id FROM repo_progress)'))
    progress(old.uid,old.id,open(key(old.uid,old.id),old.payload))
  const getJob=(uid,id)=>get('SELECT id,uid,status,revision,payload FROM repo_jobs WHERE uid=? AND id=?',uid,id)
  const decode=r=>open(key(r.uid,r.id),r.payload)
  const tree=(uid,id)=>open(key(uid,id,'tree'),get('SELECT tree FROM repo_jobs WHERE uid=? AND id=?',uid,id)?.tree||miss())
  const ready=()=>{if(!enabled)fail(503,'اجرای مخزن روی این سرور آماده نیست.')}
  function transaction(fn){
    db.exec('BEGIN IMMEDIATE')
    try{const result=fn();db.exec('COMMIT');return result}catch(e){db.exec('ROLLBACK');throw e}
  }
  async function upload(uid,req){
    ready()
    if(!/^application\/(?:zip|gzip|x-gzip|octet-stream)(?:;|$)/i.test(req.headers['content-type']||''))fail(400,'فایل ZIP یا tar.gz انتخاب کن.')
    const parts=[]
    let bytes=0
    for await(const part of req){if((bytes+=part.length)>16*1024*1024)fail(413,'حجم فایل فشرده باید حداکثر ۱۶ مگابایت باشه.');parts.push(part)}
    const data=unpackRepo(Buffer.concat(parts)),id=randomUUID()
    run('DELETE FROM repo_uploads WHERE created<?',now()-3600000)
    if(get('SELECT count(*) n FROM repo_uploads WHERE uid=?',uid).n>=5)fail(429,'پنج بایگانی استفاده‌نشده داری. تا یک ساعت دیگه پاک می‌شن.')
    run('INSERT INTO repo_uploads VALUES(?,?,?,?)',id,uid,now(),seal(key(uid,id,'upload'),data))
    return {id,omitted:data.omitted}
  }
  function start(uid,bot,input){
    ready()
    const req=repoRequest(input)
    if(!get('SELECT 1 FROM bots WHERE uid=? AND id=?',uid,bot))miss()
    if(get('SELECT count(*) n FROM repo_jobs WHERE uid=?',uid).n>=24)fail(409,'برای کار تازه چند گفت‌وگوی مخزن قبلی رو پاک کن.')
    const id=randomUUID(),envId=randomUUID().replace(/-/g,'')
    const p={...req,userBaseline:!!req.baseline,envId,studio:studioAccount(ctx,uid),stage:'fetch',steps:0,checks:0,changed:[],notes:[],phase:'منتظر تأیید شروع',errors:0,deadline:0}
    let snapshot
    if(p.upload){
      const row=get('SELECT body FROM repo_uploads WHERE id=? AND uid=? AND created>?',p.upload,uid,now()-3600000)
      if(!row)miss()
      const data=open(key(uid,p.upload,'upload'),row.body)
      p.omitted=data.omitted
      snapshot=seal(key(uid,id,'tree'),data.files)
    }
    transaction(()=>{
      run("INSERT INTO turns(id,uid,bot,input,created,status,brief) VALUES(?,?,?,?,?,'done',1)",id,uid,bot,input,now())
      run("INSERT INTO repo_jobs VALUES(?,?,'waiting',0,?,?,?)",id,uid,now(),seal(key(uid,id),p),snapshot||null)
      progress(uid,id,p)
      if(p.upload)run('DELETE FROM repo_uploads WHERE id=? AND uid=?',p.upload,uid)
    })
    ctx.dev?.legacyAdapter?.syncRepoJob(uid,id)
    return {id}
  }
  function save(r,p,status,files,due=now(),output){
    const tag=key(r.uid,r.id)
    transaction(()=>{
      const result=run('UPDATE repo_jobs SET payload=?,status=?,due=?,tree=COALESCE(?,tree),revision=revision+1 WHERE id=? AND uid=? AND revision=?',
        seal(tag,p),status,due,files?seal(key(r.uid,r.id,'tree'),files):null,r.id,r.uid,r.revision)
      if(!result.changes)conflict()
      progress(r.uid,r.id,p)
      if(output!==undefined)run('UPDATE turns SET output=? WHERE id=? AND uid=?',output,r.id,r.uid)
    })
    r.revision++
    r.status=status
    ctx.dev?.legacyAdapter?.syncRepoJob(r.uid,r.id)
  }
  function control(uid,{turn:id,op}){
    const r=getJob(uid,id)||miss(),p=decode(r)
    if(op==='approve'&&r.status==='waiting'){
      ready()
      if(p.studio!==studioAccount(ctx,uid))conflict()
      p.deadline=now()+p.days*DAY
    }else if(op==='pause'&&active.includes(r.status)||op==='cancel'&&!['cancelled','done'].includes(r.status)){
      p.phase=op==='pause'?'فعلاً متوقفه':'لغو شد'
      save(r,p,op==='pause'?'paused':'cancelled',null,now(),'')
      inflight.get(uid)?.id===id&&inflight.get(uid).abort()
      if(op==='cancel')purgeEnv(p.envId)
      return {}
    }else if(op==='extend'&&r.status==='failed'&&p.steps===p.limit&&p.limit<200){
      ready()
      if(p.studio!==studioAccount(ctx,uid))conflict()
      p.limit=Math.min(200,p.limit+4)
      p.stalls=0;p.errors=0
      if(p.deadline<=now())p.deadline=now()+p.days*DAY
    }else if(op==='resume'&&['paused','failed'].includes(r.status)&&p.steps<p.limit){
      ready()
      if(p.studio!==studioAccount(ctx,uid))conflict()
      p.errors=0;p.stalls=0
      if(p.deadline<=now())p.deadline=now()+p.days*DAY
    }else conflict()
    p.phase='در صف انجام کار';p.error=''
    save(r,p,'queued',null,now(),'')
    if(!ctx.repoManual)queueMicrotask(tick)
    return {}
  }
  function attach(uid,turns){
    const rows=new Map(all('SELECT j.id,j.status,v.view FROM repo_jobs j JOIN repo_progress v ON j.id=v.id WHERE j.uid=?',uid).map(r=>[r.id,r]))
    return turns.map(t=>{
      const r=rows.get(t.id)
      return r?{...t,repo:{...open(key(uid,t.id,'view'),r.view),status:r.status}}:t
    })
  }
  function download(uid,id){
    const p=decode(getJob(uid,id)||miss())
    if(!p.ready)miss()
    return packRepo(tree(uid,id))
  }
  function tick(){
    if(stopped||!enabled)return
    for(const r of all("SELECT uid,id FROM repo_jobs WHERE status IN ('queued','retry','working') AND due<=? ORDER BY due,rowid",now())){
      if(!inflight.has(r.uid))void advance(r.uid,r.id).catch(()=>{})
    }
  }
  function recordOriginals(p,prevFiles,nextFiles){
    const originals={...(p.originals||{})}
    let used=Object.values(originals).reduce((n,v)=>n+Buffer.byteLength(v),0)
    for(const name of Object.keys(nextFiles)){
      if(Object.hasOwn(prevFiles,name)&&prevFiles[name]!==nextFiles[name]&&!Object.hasOwn(originals,name)){
        const sz=Buffer.byteLength(prevFiles[name])
        if(used+sz<=524288){originals[name]=prevFiles[name];used+=sz}
      }
    }
    return originals
  }
  async function advance(uid,id){
    if(inflight.has(uid)||stopped)return
    const r=getJob(uid,id)
    if(!r||!active.includes(r.status))return
    const ctl=new AbortController(),p=decode(r)
    if(!p.envId)p.envId=randomUUID().replace(/-/g,'')
    inflight.set(uid,{id,abort:()=>ctl.abort()})
    const signal=AbortSignal.any([ctl.signal,AbortSignal.timeout(Math.max(1,p.deadline-now()))])
    const failJob=message=>{p.error=message;p.phase='نیاز به بررسی داره';save(r,p,'failed',null,now(),message)}
    const queue=(files,delay=0,status='queued')=>{
      signal.throwIfAborted()
      p.phase=phases[p.stage]
      if(status==='queued'){p.errors=0;p.error=''}
      save(r,p,status,files,now()+delay)
    }
    let modelCompleted=false
    const model=['work','audit','plan'].includes(p.stage)
    try{
      if(p.deadline<=now())return failJob('مهلت این دوره تموم شد. آخرین نسخه محفوظ مونده.')
      if(p.studio&&ctx.dev?.bindings?.isBindingRevoked(uid,{accountRef:p.studio}))
        return failJob('اتصال حساب کدنویسی این پروژه قطع شده. دوباره حساب رو وصل کن و ادامه بده.')
      if(model&&p.steps>=p.limit)return failJob('سقف درخواست‌های این پروژه تموم شد. نتیجه هنوز تأیید نشده.')
      if(model)p.steps++
      p.phase=phases[p.stage]
      save(r,p,'working',null,now()+680000)
      if(p.stage==='fetch'){
        const data=p.upload?{files:tree(uid,id),omitted:p.omitted}:await (ctx.repoFetch||fetchRepo)(p.source,signal)
        p.seed=digest(data.files);p.commit=data.commit;p.omitted=data.omitted;p.ready=true
        p.stage=p.setup?'setup':p.baseline?'baseline':'plan'
        return queue(data.files)
      }
      const files=tree(uid,id)
      if(!model){
        const cmd={setup:p.setup,baseline:p.baseline,red:p.qa?.testCommand,diagnose:p.command,verify:p.qa?.testCommand,suite:p.baseline}[p.stage]
        if(!cmd)throw Error('Missing check')
        const isSetup=p.stage==='setup'
        const test=['red','verify','suite'].includes(p.stage)
        const result=await runner({files:test?{...files,[p.qa.testFile]:p.qa.testSource}:files,command:cmd,envId:p.envId,...(isSetup?{net:true}:{})},signal)
        signal.throwIfAborted()
        const log=safeRepoText(result.log)?result.log.slice(-4200).toWellFormed():'[private output omitted]'
        const rawPassed=result.ok&&!/\b(?:ran 0 tests|no tests ran|tests 0\b|0 passing\b|no test files found|collected 0 items)/i.test(log)
        const passed=rawPassed||(p.stage==='suite'&&nonRegressedOmittedSuite(p,log))
        const evidence={command:cmd,code:result.code,log,...(!rawPassed&&passed?{omittedBaselineMatch:true}:{})}
        p.diagnostic=evidence
        if(isSetup){
          p.setupRuns=(p.setupRuns||0)+1
          if(!result.ok){
            if(p.setupRuns>=4)return failJob('نصب وابستگی‌های پروژه به خطا خورد. دستور نصب یا دسترسی بسته‌ها رو بررسی کن.')
            p.stage=p.qa?'work':'plan'
            p.problem='Dependency setup command failed (exit '+result.code+'). Adjust setup command based on project manifests and this log: '+log.slice(-1000)
            return queue()
          }
          p.envReady=true;p.setupDone=cmd;p.problem=''
          const target=p.afterSetup||(!p.initial&&p.baseline?'baseline':!p.qa?'plan':!p.red?'red':'work')
          delete p.afterSetup
          p.stage=target
          return queue()
        }
        if(p.stage==='baseline'){
          p.initial=evidence
          if(!passed){
            if(!p.qa&&!p.envReady&&(p.setupRuns||0)<3&&(depFailureRe.test(log)||result.code>=122||result.code<1)){
              delete p.initial
              p.stage='plan'
              p.problem='Baseline failed before dependency installation. Inspect manifests (pyproject.toml, setup.cfg, requirements, package.json, go.mod, Cargo.toml) and supply a setup command to install required packages: '+log.slice(-900)
              return queue()
            }
            if(result.code<1||result.code>=122||/command not found|[Nn]o tests ran|[Nn]o test files found|collected 0 items/.test(log))
              return failJob('آزمون پایه اجرا نشد. دستور و وابستگی‌های محیط آفلاین رو بررسی کن.')
            if(p.omitted>0&&parseSuiteSummary(log)){
              p.problem='Note: '+parseSuiteSummary(log).failed+' pre-existing test(s) failed in baseline likely due to '+p.omitted+' archive-filtered fixture file(s) (such as .env or binary fixtures). Focus on your requested task without modifying pre-existing test files.'
            }else{
              p.problem='The original suite is failing. Diagnose the existing failures as well; the same full suite must pass before delivery.'
            }
          }
          p.stage=p.qa?'red':'plan'
        }else if(p.stage==='red'){
          if(result.ok||result.code<1||result.code>=122||badRedSyntaxRe(log)){
            p.stage='plan'
            const depHint=!p.envReady&&depFailureRe.test(log)?' Supply a setup command if external packages are missing. ':''
            p.problem='Replace your proposed test. It must fail meaningfully on the original project, no syntax errors or missing test runner.'+depHint+' '+log.slice(-600)
            delete p.qa
            if((p.plans=(p.plans||0)+1)>=3)return failJob('نتونستم آزمونی بسازم که تفاوت نسخه‌ها رو نشون بده.')
          }else{
            p.red=evidence;p.stage='work'
          }
        }else if(p.stage==='diagnose'){
          p.stage='work'
        }else if(!passed){
          const which=p.stage==='suite'?'Locked acceptance test passed, but full repository suite ('+p.baseline+') had new or unfixed failures. Fix regressions in production code or new tests without modifying pre-existing test files.':'Locked acceptance test ('+p.qa?.testFile+') failed. Repair the production code without changing pre-existing tests.'
          p.stage='work';p.problem=which
          p.proofs=[];p.checks=0
        }else{
          p.proofs.push(evidence);p.checks=p.proofs.length
          p.stage=p.stage==='verify'&&p.baseline?'suite':'audit'
        }
        return queue()
      }
      if(p.stage==='work'&&p.problem?.startsWith('Independent review:')){
        p.reviewReads=p.read
        p.reviewIssue=p.problem
      }
      const prompt=repoPrompt(p,p.stage==='audit'?{...files,[p.qa.testFile]:p.qa.testSource}:files)
      const reply=await studioCall(ctx,{uid,project:{studio:p.studio}},prompt,signal)
      modelCompleted=true
      signal.throwIfAborted()
      let answer,update
      try{
        answer=parseRepoReply(p.stage,reply.content)
        if(p.stage==='plan'){
          if(!answer.testCommand.includes(answer.testFile.split('/').pop().split('.')[0])&&!/discover|pytest|node --test|vitest|jest|cargo test|go test/.test(answer.testCommand))throw Error('Test command must name the acceptance test or run a test suite')
          if(Object.hasOwn(files,answer.testFile))throw Error('Test file must be new')
        }else if(p.stage==='work'){
          update=applyRepoEdits(files,answer.edits,p.qa.testFile)
          const hasSetup=!!(answer.setup&&answer.setup!==p.setupDone&&(p.setupRuns||0)<4)
          if(!answer.ready&&!answer.read.length&&!answer.command&&!answer.edits.length&&!hasSetup)throw Error('No action requested')
          if(answer.ready&&!changed(p.seed,update.files).length)throw Error('No code changes yet')
        }
      }catch(e){
        if(e.editPath){
          p.read=[{path:e.editPath,line:1,search:e.editSearch||''},...(p.read||[])].slice(0,18)
        }
        p.problem='Rejected response. '+(e.issues?.slice(0,3).map(i=>i.path.join('.')+' '+i.code).join(', ')||e.message.slice(0,250))
        if((p.invalid=(p.invalid||0)+1)>=6){p.invalid=0;return failJob('چند پاسخ قابل استفاده نبود. برای حفظ سهمیه مکث کردم.')}
        return queue()
      }
      p.invalid=0;p.problem=''
      p.recent=[...(p.read||[]),...(p.recent||[])].slice(0,14)
      p.read=answer.read
      if(p.stage==='plan'){
        const nextSetup=answer.setup&&answer.setup!==p.setupDone&&(p.setupRuns||0)<4?answer.setup:''
        const qaClean={...answer}
        delete qaClean.setup
        p.qa=qaClean
        if((!p.baseline||!p.userBaseline)&&answer.baseline){
          if(p.baseline&&p.baseline!==answer.baseline&&p.initial&&p.initial.code!==0)delete p.initial
          p.baseline=answer.baseline
        }
        if(nextSetup){
          p.setup=nextSetup
          p.afterSetup=!p.initial&&p.baseline?'baseline':'red'
          p.stage='setup'
        }else if(!p.initial&&p.baseline){
          p.stage='baseline'
        }else{
          p.stage='red'
        }
        return queue()
      }
      if(p.stage==='audit'){
        if(answer.pass&&p.checks===(p.baseline?2:1)&&p.changed.length){
          const verifyProof=p.proofs?.[0]
          const suiteProof=p.baseline?p.proofs?.[1]:null
          const verifyCounts=parseTestLogCounts(verifyProof?.log||'')
          const suiteCounts=parseTestLogCounts(suiteProof?.log||'')
          const preFailures=suiteProof?.omittedBaselineMatch?[...(parseSuiteSummary(suiteProof.log)?.ids||['baseline_known_failure'])]:[]
          const criteria=[
            {id:'acceptance_test',label:p.qa.testFile,required:true,status:'passed',evidence:verifyProof?.command||''},
            ...(p.baseline&&!suiteProof?.omittedBaselineMatch?[{id:'baseline_suite',label:p.baseline,required:true,status:'passed',evidence:suiteProof?.command||''}]:[])
          ]
          p.verdict=buildVerificationVerdict({
            criteria,
            omittedFiles:p.omitted||0,
            hasBaseline:Boolean(p.baseline),
            omittedBaselineMatch:Boolean(suiteProof?.omittedBaselineMatch),
            preExistingFailures:preFailures,
            skippedCount:(verifyCounts.skipped||0)+(suiteCounts.skipped||0),
            reviewPassed:true,
            baseSha:p.commit||null
          })
          p.phase=p.verdict.outcome==='passed'?'آزمون‌ها و بازبینی تموم شد':'قبولی مشروط (با محدودیت پوشش)'
          p.error='';p.review=answer.reason
          const delivery={...files,[p.qa.testFile]:p.qa.testSource}
          packRepo(delivery)
          if(!p.changed.includes(p.qa.testFile))p.changed.push(p.qa.testFile)
          purgeEnv(p.envId)
          return save(r,p,'done',delivery,now(),formatDeliverySummary(p.verdict))
        }
        p.stage='work';p.problem='Independent review: '+answer.reason;p.checks=0;p.proofs=[]
        return queue()
      }
      const same=JSON.stringify(files)===JSON.stringify(update.files)
      const nextSetup=answer.setup&&answer.setup!==p.setupDone&&(p.setupRuns||0)<4?answer.setup:''
      p.stalls=same&&!nextSetup?(p.stalls||0)+1:0
      if(p.stalls>=8)return failJob('پیشرفتی در کد حاصل نشد. تغییرات تا اینجا ذخیره شد.')
      if(!same)p.originals=recordOriginals(p,files,update.files)
      p.changed=changed(p.seed,update.files)
      const previous=p.anchors||{}
      p.anchors={...previous,...update.anchors}
      const refs=[...(update.multiAnchors||[]),...Object.entries(update.anchors).map(([path,search])=>({path,search})),...Object.entries(previous).map(([path,search])=>({path,search}))]
      p.sites=[...new Map([...refs,...(p.sites||[])].map(item=>[JSON.stringify(item),item])).values()].slice(0,48)
      p.notes=[...p.notes.slice(-5),answer.note]
      p.checks=0;p.proofs=[];p.command=answer.command
      const nextAfterWork=answer.ready?'verify':answer.command?'diagnose':'work'
      if(nextSetup){
        p.setup=nextSetup
        p.afterSetup=nextAfterWork
        p.stage='setup'
      }else{
        p.stage=nextAfterWork
      }
      if(!same&&!p.read.length)p.read=(update.multiAnchors?.length?update.multiAnchors:Object.entries(update.anchors).map(([path,search])=>({path,search}))).slice(0,18)
      return queue(same?null:update.files)
    }catch(error){
      if(ctl.signal.aborted||getJob(uid,id)?.revision!==r.revision)return
      if(signal.aborted||now()>=p.deadline)return failJob('مهلت این دوره تموم شد. آخرین نسخه محفوظ مونده.')
      if([400,404,413,422].includes(error.status)||error.status===409&&!error.message.includes('کار دیگری')&&!error.message.includes('در دسترس نیست'))
        return failJob(error.public?error.message:'بررسی ادامهٔ این کار لازمه.')
      if(model&&!modelCompleted&&p.steps>0)p.steps--
      p.errors++
      if(p.errors>84)return failJob('چند بار اتصال برقرار نشد. از آخرین مرحله می‌تونی ادامه بدی.')
      if(!error.public&&!error.name?.includes('Timeout'))
        console.error('Repository stage transient failure, scheduling retry:',p.stage,error.name,error.code||'')
      p.error='اتصال برقرار نشد. خودم دوباره امتحان می‌کنم.'
      queue(null,Math.min(3600000,15000*2**(p.errors-1)),'retry')
    }finally{inflight.delete(uid)}
  }
  const clean=()=>run('DELETE FROM repo_uploads WHERE created<?',now()-3600000)
  // The SQLite database belongs to this single server. Bring any unfinished
  // lease forward on startup; the revision fence discards a late result.
  if(!ctx.repoManual)run("UPDATE repo_jobs SET due=? WHERE status='working'",now())
  const timer=ctx.repoManual?null:setInterval(tick,1800).unref(),gc=setInterval(clean,600000).unref()
  function stop(){stopped=true;clearInterval(timer);clearInterval(gc);for(const ctl of inflight.values())ctl.abort()}
  return {enabled,upload,start,control,attach,download,stop,advance,
    inspect:(uid,id)=>decode(getJob(uid,id)||miss())}
}
