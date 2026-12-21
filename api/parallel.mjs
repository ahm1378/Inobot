import {isDeepStrictEqual as same} from 'node:util'
import {fail} from './store.mjs'
import {validFiles} from './forge.mjs'
import {assignment,executeProgram,makeProbes,program,sha256} from './parallel-jobs.mjs'
import {exactJSON,parseParallelInput} from './parallel-input.mjs'

const roles=['direct','alternate','reference']
const number=n=>n.toLocaleString('fa-IR')
const lane=(p,id)=>p.parallel.lanes.find(x=>x.id===id)
const notFound=()=>fail(404,'این نمونه پیدا نشد.')
const sameTask=(a,b)=>a.request===b.request&&Array.isArray(a.data)===Array.isArray(b.data)
const unavailable='راه‌حل قابل اجرا نبود.'
const conflict='نتیجه با نمونه‌های تأییدشده سازگار نبود.'
const tooLittle='نمونه‌های متفاوت کافی برای مقایسه نداشتم.'
const missing='امکان بررسی جداگانه فراهم نشد. خروجی‌ای رو به‌عنوان جواب تحویل ندادم.'
const batchChanged='نمونه‌های ذخیره‌شده تغییر کردن. با انتخاب جدیدت دوباره درخواست بده.'
const identity=model=>JSON.stringify([model?.provider,model?.model,!!model?.shared])
const finalCheck='نتیجه در اجرای دوباره تغییر کرد.'
const reasonFor=e=>e?.status===429?'اعتبار یا ظرفیت کافی نبود.':e?.status===503?'محیط اجرا پاسخ نداد.':unavailable
const short=text=>text.length>1200?text.slice(0,1200).toWellFormed()+'…':text

// Keep opt-in as a reference, never a copy of the input or answer. Deletion of
// the underlying chat invalidates both the example and its reusable procedure.
export function createParallel({store,state,forge,ask,checkpoint,guard,end,signal,modelFor}){
  const {db,run,get,all}=store
  db.exec(`CREATE TABLE IF NOT EXISTS parallel_examples (
    turn TEXT PRIMARY KEY REFERENCES turns(id) ON DELETE CASCADE,
    uid TEXT NOT NULL, bot TEXT NOT NULL, created INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS examples_by_bot ON parallel_examples(uid,bot,created)`)
  const remembered=(uid,id)=>!!get('SELECT 1 FROM parallel_examples WHERE uid=? AND turn=?',uid,id)
  function remember(uid,id,enabled){
    const t=get("SELECT bot FROM turns WHERE uid=? AND id=? AND status='done'",uid,id)
    if(!t)notFound()
    const {project:p}=state(uid,id)
    if(p.kind!=='parallel'||!p.winner||!p.parallel.sha256||p.parallel.sha256!==sha256(p.files['result.json']))notFound()
    if(enabled)run('INSERT OR IGNORE INTO parallel_examples(turn,uid,bot,created) VALUES(?,?,?,?)',id,uid,t.bot,Date.now())
    else run('DELETE FROM parallel_examples WHERE uid=? AND turn=?',uid,id)
    return {remembered:remembered(uid,id)}
  }
  function examples(uid,bot,task){
    const found=[]
    for(const {turn} of all(`SELECT e.turn FROM parallel_examples e JOIN turns t ON t.id=e.turn AND t.uid=e.uid AND t.bot=e.bot
      WHERE e.uid=? AND e.bot=? AND t.status='done' ORDER BY e.created DESC,e.rowid DESC`,uid,bot)){
      const previous=state(uid,turn)
      const other=parseParallelInput(previous.input)
      if(!sameTask(task,other))continue
      const {winner,files,parallel}=previous.project
      if(!winner||sha256(files['result.json'])!==parallel.sha256)fail(409,batchChanged)
      const expected=exactJSON(files['result.json'])
      const duplicate=found.find(x=>same(x.input,other.data))
      const supplied=task.checks.find(x=>same(x.input,other.data))
      if(duplicate&&!same(expected,duplicate.expected)||supplied&&!same(expected,supplied.expected))
        fail(409,'برای ورودی یکسان دو جواب مختلف داری. نمونهٔ قبلی یا آزمون جدید رو بررسی کن.')
      if(duplicate)continue
      // Reusing a procedure must never extend its lifetime. A descendant
      // keeps the origin ID only, and the original opt-in is checked again.
      const origin=winner.origin||turn
      const owner=origin===turn?previous:remembered(uid,origin)?state(uid,origin):null
      const procedure=owner?.bot===bot&&sameTask(task,parseParallelInput(owner.input))?owner.project.winner:null
      const source=previous.project.replayFrom||turn
      const parent=source===turn?previous:remembered(uid,source)?state(uid,source):null
      const pair=parent?.bot===bot&&parent.project.winner?.origin===origin&&sameTask(task,parseParallelInput(parent.input))
        ?parent.project.pair:null
      found.push({turn,input:other.data,expected,...(procedure?.code?{origin,procedure,...(pair?{source,pair}:{})}:{})})
      if(found.length===3)break
    }
    return found
  }
  // A pair is created only after two different answers have been approved,
  // with both candidate programs agreeing with a separate reference. A
  // stored result is always another test, never a substitute for execution.
  function replaySource(previous){
    if(!previous.some(item=>!same(item.expected,previous[0].expected)))return
    const active=previous.find(x=>x.procedure)
    return active?.pair?active.source:undefined
  }
  function initial(uid,bot,input,model,fresh=false){
    const task=parseParallelInput(input)
    const previous=examples(uid,bot,task)
    const replayFrom=fresh?undefined:replaySource(previous)
    return {kind:'parallel',phase:'آمادهٔ مقایسه',steps:0,tests:0,files:{},log:'',approved:false,next:'plan',
      limitNano:model.shared?100_000_000:undefined,modelIdentity:identity(model),exampleIds:previous.map(x=>x.turn),
      origin:previous.find(x=>x.procedure)?.origin,replayFrom,fresh,
      parallel:{checks:0,rounds:0,history:previous.length,offline:!!replayFrom,lanes:roles.map(id=>({id,status:'pending'}))}}
  }
  function approval(s){
    const p=s.project
    if(p.replayFrom)return {name:'project_start',title:'با روش‌های ذخیره‌شده، بدون هزینهٔ مدل اجرا کنم؟',args:{},
      details:{scope:'داده‌ها روی سرور همراه در محیط‌های جدا و بدون اینترنت بررسی می‌شن. '+number(p.exampleIds.length)+' نمونهٔ قبلی رو هم امتحان می‌کنم. هیچ داده‌ای به مدل نمی‌ره و در صورت اختلاف متوقف می‌شم.'}}
    const history=p.exampleIds.length?' '+(p.origin&&!p.fresh?'روش ذخیره‌شده و ':'')+number(p.exampleIds.length)+' نمونهٔ قبلی رو در محیط آفلاین دوباره امتحان می‌کنم.':''
    const cost=p.limitNano?' سقف هزینهٔ مدل از اعتبار مشترک ۰٫۱۰ دلاره.':modelFor(s.uid,s.careful,s.onServer)?.provider==='server'?' از مدل روی سرور استفاده می‌کنم.':' هزینه به تعرفهٔ مدل حسابت بستگی داره.'
    return {name:'project_start',title:'دو راه‌حل رو با یک محاسبهٔ جدا مقایسه کنم؟',args:{},
      details:{scope:'صورت مسئله و دادهٔ همین پیام برای مدل متصل فرستاده می‌شه. تا چهار درخواست می‌فرستم. برنامه‌ها جدا از هم و بدون اینترنت اجرا می‌شن.'+history+cost+' فقط نتیجه و گزارش بررسی رو تحویل می‌دم.'}}
  }

  async function work(s){
    const p=s.project,q=p.parallel
    const checkModel=()=>{
      guard(s)
      if(identity(modelFor(s.uid,s.careful,s.onServer))!==p.modelIdentity)fail(409,'مدل تغییر کرده. انتخاب مدل رو بررسی کن و دوباره درخواست بده.')
    }
    checkModel()
    if(s.pending?.name==='project_start')p.approved=true
    if(!p.approved||p.inference)fail(409,'شروع دوباره نیاز به تأیید داره.')
    delete s.pending
    const task=parseParallelInput(s.input)
    const history=examples(s.uid,s.bot,task)
    function checkHistory(){
      checkModel()
      const current=examples(s.uid,s.bot,task)
      if(!same(current.map(x=>x.turn),p.exampleIds)||current.find(x=>x.procedure)?.origin!==p.origin||
        p.replayFrom&&replaySource(current)!==p.replayFrom)fail(409,batchChanged)
    }
    checkHistory()
    const previous=history.find(x=>x.procedure)
    const cached=!p.fresh&&previous?.procedure
    const pair=p.replayFrom&&previous.pair
    const reused=cached&&(cached.language==='js'?'alternate':'direct')
    const resolve=id=>pair?(id===reused?cached:pair[id]):p.programs[id]?.origin?cached:p.programs[id]
    const mark=(id,status,extra={})=>Object.assign(lane(p,id),{status},extra)
    function stop(why){
      for(const row of q.lanes)if(['pending','planning','running'].includes(row.status))row.status='stopped'
      p.files={}
      delete p.programs
      p.next='stopped'
      checkpoint(s,'نتیجه قابل تأیید نبود')
      return end(s,why,'failed')
    }
    if(p.next==='stopped')return stop(missing)
    async function plan(ids,repair=false){
      if(q.offline||p.replayFrom||p.steps+ids.length>4)fail(409,'برای اجرای تازه اجازهٔ جدید لازمه.')
      p.inference=true
      p.steps+=ids.length
      q.rounds++
      for(const id of ids){
        Object.assign(lane(p,id),{status:'planning',passed:undefined,total:undefined,reason:undefined})
        delete p.programs[id]
      }
      checkpoint(s,repair?'یک روش تازه رو امتحان می‌کنم':'دارم راه‌حل‌ها رو جدا آماده می‌کنم')
      // All provider calls share the turn ID and its transactional budget.
      // No lane receives another lane's code, feedback, or hidden examples.
      const results=await Promise.allSettled(ids.map(async id=>{
        const {messages,format}=assignment(id,task,repair)
        const reply=await ask(s,messages,[],s.careful,format)
        try{return program(id,reply,task.data)}
        catch{throw Object.assign(new Error('invalid program'),{invalidProgram:true})}
      }))
      checkHistory()
      p.inference=false
      for(const [i,result] of results.entries()){
        const id=ids[i]
        if(result.status==='fulfilled'){
          p.programs[id]=result.value
          mark(id,'running')
        }else{
          if(id==='reference')p.malformedReference=!!result.reason?.invalidProgram
          mark(id,'failed',{reason:reasonFor(result.reason)})
        }
      }
      p.next='compare'
      checkpoint(s,'راه‌حل‌ها رو با داده‌های تازه امتحان می‌کنم')
    }
    if(p.next==='plan'){
      p.programs={}
      if(reused){
        p.programs[reused]={origin:p.origin}
        mark(reused,'running')
        q.reused=reused
        s.events.push('آزمودن روش ذخیره‌شده با داده‌های تازه')
      }
      if(pair){
        for(const id of roles){
          if(id!==reused)p.programs[id]={origin:p.replayFrom}
          mark(id,'running')
        }
        q.rounds=1
        p.next='compare'
        checkpoint(s,'روش‌های ذخیره‌شده رو روی دادهٔ جدید امتحان می‌کنم')
      }else await plan(roles.filter(id=>id!==reused))
    }
    // Generate challenge inputs before grading. A single re-plan is allowed
    // only for an invalid test builder, never to alter a failing verdict.
    while(!p.programs.reference?.probes){
      const current=p.programs.reference
      const generator=pair?.reference.generate??current?.generate
      if(generator){
        checkpoint(s,'دارم نمونه‌های متفاوت برای مقایسه می‌سازم')
        try{
          current.probes=await makeProbes(forge,generator,task.data,signal(s))
        }catch(e){
          checkHistory()
          mark('reference','failed',{reason:tooLittle})
          if(e.status===503)return stop(missing)
        }
        checkHistory()
        if(current.probes){
          checkpoint(s,'راه‌حل‌ها رو با داده‌های تازه امتحان می‌کنم')
          break
        }
      }
      if(pair||q.rounds!==1||!current&&!p.malformedReference)return stop(missing)
      await plan(['reference'],true)
    }
    const verifier=p.programs.reference
    const extra=[...task.checks,...history.filter(x=>!task.checks.some(c=>same(c.input,x.input)))]
    const selectedProbes=verifier.probes.filter(item=>!extra.some(c=>same(item,c.input)))
    if(selectedProbes.length<2){
      mark('reference','conflict',{reason:tooLittle})
      return stop(tooLittle)
    }
    // A shuffled repeat catches stateful or one-off behavior. Historical inputs
    // are always evaluated in a separate disposable job. No answers, historical
    // data, logs or arbitrary worker files ever go back to a model.
    const inputs=[task.data,...selectedProbes,task.data]
    const total=q.checks=inputs.length+extra.length
    const active=roles.filter(id=>p.programs[id])
    async function evaluate(id){
      const worker=resolve(id)
      const values=await executeProgram(forge,worker,inputs,signal(s))
      checkHistory()
      const past=extra.length?await executeProgram(forge,worker,extra.map(c=>c.input),signal(s)):[]
      checkHistory()
      return {id,values,past}
    }
    async function race(ids){
      const runs=await Promise.allSettled(ids.map(evaluate))
      checkHistory()
      const valid={}
      for(const [i,r] of runs.entries()){
        if(r.status==='fulfilled')valid[ids[i]]=r.value
        else mark(ids[i],'failed',{reason:reasonFor(r.reason)})
      }
      return valid
    }
    const candidates=await race(active)
    const reference=candidates.reference
    if(!reference)return stop(missing)
    const answers=reference.values
    const anchorsMatch=(past)=>past.filter((x,i)=>same(x,extra[i].expected)).length
    const anchors=anchorsMatch(reference.past)
    const matchedPrimary=extra.every(x=>!same(x.input,task.data)||same(x.expected,answers[0]))
    const repeats=same(answers[0],answers.at(-1))
    if(!matchedPrimary||anchors!==extra.length||!repeats||!answers.some(x=>!same(x,answers[0]))){
      const reason=!matchedPrimary||anchors!==extra.length?conflict:!repeats?finalCheck:tooLittle
      mark('reference','conflict',{reason})
      return stop(reason+' برای این کار جواب قطعی ندارم.')
    }
    mark('reference','passed',{passed:total,total})
    const passing=[]
    const compareRows={}
    function compare({id,values,past}){
      compareRows[id]=values
      const passed=values.filter((value,i)=>same(value,answers[i])).length+anchorsMatch(past)
      const duplicate=resolve(id).language===resolve('reference').language&&resolve(id).code===resolve('reference').code
      const ok=passed===total&&!duplicate
      mark(id,ok?'passed':'rejected',{passed,total,reason:ok?undefined:duplicate?'کد عین روش بررسی بود.':
        anchorsMatch(past)<extra.length?conflict:'بعضی جواب‌ها با محاسبهٔ جدا فرق داشت.'})
      if(ok)passing.push(id)
    }
    for(const id of ['direct','alternate'])if(candidates[id])compare(candidates[id])
    if(pair&&passing.length!==2)return stop('روش‌های ذخیره‌شده روی دادهٔ جدید به توافق نرسیدن. هزینهٔ مدل صفر بود. می‌تونی با روش‌های تازه امتحان کنی.')
    // Repair one candidate only. The original probes and the verifier stay
    // frozen. A restart during an inference never resends that paid request.
    if(!passing.length&&q.rounds===1&&Object.keys(candidates).length>1){
      s.events.push('اختلاف در جواب‌ها و یک تلاش تازه')
      const id=(lane(p,'direct').passed??0)>=(lane(p,'alternate').passed??0)?'direct':'alternate'
      if(reused===id)delete q.reused
      await plan([id],true)
      if(p.programs[id]){
        const again=await race([id])
        if(again[id])compare(again[id])
      }
    }
    if(!passing.length)return stop('هیچ راه‌حلی همهٔ بررسی‌ها رو با موفقیت نگذروند. نتیجه‌ای تحویل ندادم.')
    p.tests=total
    checkpoint(s,'نتیجهٔ نهایی رو یک بار دیگه جدا اجرا می‌کنم')
    // Equal quality is a tie. Prefer a previously approved implementation;
    // otherwise use the fixed order, never response speed or a model vote.
    if(passing.includes(q.reused))passing.sort((a,b)=>Number(b===q.reused)-Number(a===q.reused))
    for(const id of pair?[reused]:passing){
      const winner=resolve(id)
      let result
      try{[result]=await executeProgram(forge,winner,[task.data],signal(s))}
      catch{checkHistory();mark(id,'failed',{reason:unavailable});continue}
      checkHistory()
      if(!same(result,answers[0])){
        mark(id,'rejected',{reason:finalCheck})
        continue
      }
      const text=JSON.stringify(result)
      const digest=sha256(text)
      // Show a concrete comparison where possible. No private historical
      // fixtures, source, model messages or raw logs are included.
      const peer=id==='direct'?'alternate':'direct'
      const other=compareRows[peer]
      const examples=selectedProbes.map((input,i)=>{
        const answer=answers[i+1]
        const different=!!other&&!same(other[i+1],answer)
        const sample={input,answer,...(different?{other:other[i+1]}:{})}
        return {sample,different,changed:!same(answer,result),size:JSON.stringify(sample).length}
      })
      const visible=examples.filter(x=>x.size<=600&&!/[\u202a-\u202e\u2066-\u2069]/u.test(JSON.stringify(x.sample)))
        .sort((a,b)=>b.different-a.different||b.changed-a.changed||a.size-b.size)
      if(visible[0])q.example=visible[0].sample
      const receipt={
        version:1,inputSHA256:sha256(JSON.stringify(task.data)),outputSHA256:digest,
        method:id,sourceSHA256:sha256(winner.code),reused:q.reused===id,modelRequests:p.steps,offline:q.offline,
        separateInvocation:true,differentSource:true,changedInputs:selectedProbes.length,distinctAnchors:extra.length,
        suppliedExamples:task.checks.length,previousExamples:history.length,
        repeatedInput:true,isolatedReplay:true,
        comparisons:q.lanes.map(row=>({id:row.id,status:row.id===id?'selected':row.status,passed:row.passed,total:row.total})),
        example:q.example,
        probes:examples.map(({sample,different})=>({inputSHA256:sha256(JSON.stringify(sample.input)),
          resultSHA256:sha256(JSON.stringify(sample.answer)),...(other?{peerAgreed:!different}:{})}))
      }
      const files=validFiles({'result.json':text,'checks.json':JSON.stringify(receipt,null,2)})
      mark(id,'selected')
      p.files=files
      q.sha256=digest
      p.winner=p.programs[id]
      if(!pair&&q.reused===id&&verifier.generate&&lane(p,peer).status==='passed'&&
        history.some(x=>!same(x.input,task.data)&&!same(x.expected,result))){
        // The reused winner is only an origin pointer. The other programs
        // belong to this turn, and can be reused only after explicit opt-in.
        const {code,language,generate}=verifier
        p.pair={[peer]:p.programs[peer],reference:{code,language,generate}}
      }
      delete p.programs
      p.tests++
      p.next='delivered'
      s.events.push('تطبیق نتیجه و اجرای مجدد در محیط خالی')
      checkpoint(s,typeof result==='number'?'جواب شد '+String(result).replace(/\d/g,c=>'۰۱۲۳۴۵۶۷۸۹'[c]):'جواب و گزارش بررسی آماده‌ست')
      return deliver(s)
    }
    return stop('اجرای دوبارهٔ نتیجه تأیید نشد. فایلی تحویل ندادم.')
  }
  function deliver(s){
    const p=s.project
    guard(s)
    const text=p.files['result.json']
    if(!text||sha256(text)!==p.parallel.sha256)fail(409,'نسخهٔ نتیجه تغییر کرده.')
    const value=exactJSON(text)
    if(typeof value==='number')return end(s,'جواب **'+String(value)+'** شد. در اجرای جداگانه هم همین عدد به دست اومد.')
    const display=short(JSON.stringify(value,null,2))
    return end(s,'نتیجه رو در یک محیط خالی دوباره حساب کردم و همین جواب به دست اومد.\n\n'+display.split('\n').map(l=>'    '+l).join('\n'))
  }
  return {initial,approval,remember,remembered,work:s=>s.project.next==='delivered'?deliver(s):work(s)}
}
