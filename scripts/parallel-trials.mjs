// Offline by default. Launch only the paid variant inside the installed app,
// with its own throwaway account, database, loopback port and spending ceiling.
//   node scripts/parallel-trials.mjs --dry-run
//   node scripts/parallel-trials.mjs --synthetic-paid [--baseline] > results.jsonl
//   node scripts/parallel-trials.mjs --synthetic-paid --replay
//   node scripts/parallel-trials.mjs --synthetic-paid --holdout [--baseline]
import assert from 'node:assert/strict'
import {createHash,randomUUID} from 'node:crypto'
import {mkdtempSync,rmSync} from 'node:fs'
import {request} from 'node:http'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {setTimeout as wait} from 'node:timers/promises'
import {isDeepStrictEqual} from 'node:util'
import {exactJSON} from '../api/parallel-input.mjs'

// Neither these evaluators nor their outputs enter any chat or sandbox job.
function coverage({weights,budget,sites,conflicts}){
  const choices=[]
  for(let mask=0;mask<2**sites.length;mask++){
    const subset=sites.filter((_,i)=>mask&(1<<i))
    const ids=subset.map(row=>row[0]).sort().join('')
    if(conflicts.some(([a,b])=>ids.includes(a)&&ids.includes(b)))continue
    const cost=subset.reduce((s,row)=>s+row[1],0)
    if(cost>budget)continue
    const covered=new Set(subset.flatMap(row=>row[2]))
    const score=[...covered].reduce((s,index)=>s+weights[index],0)
    choices.push({score,cost,ids})
  }
  choices.sort((a,b)=>b.score-a.score||a.cost-b.cost||(a.ids<b.ids?-1:1))
  const best=choices[0]
  return {...best,ways:choices.filter(p=>p.score===best.score&&p.cost===best.cost).length}
}

function transfers({stock,events}){
  const final={...stock},rejected=[]
  const latest=new Map()
  for(const row of events)if(!latest.has(row[0])||latest.get(row[0])[1]<row[1])latest.set(row[0],row)
  const timeline=[...latest.values()].sort((a,b)=>a[2]-b[2]||a[0]-b[0])
  for(const [id,,,from,to,n] of timeline){
    if(n===0)continue
    if(final[from]<n){rejected.push(id);continue}
    final[from]-=n
    final[to]+=n
  }
  return {final,rejected}
}

function cache({capacity,ttl,size,reads}){
  const items=new Map(),evicted=[],expired=[]
  let hits=0
  for(const [t,id] of reads){
    for(const [k,last] of items)if(t-last>=ttl){expired.push(k);items.delete(k)}
    if(items.delete(id))hits++
    if(size[id]>capacity)continue
    items.set(id,t)
    while([...items.keys()].reduce((s,k)=>s+size[k],0)>capacity){
      const oldest=items.keys().next().value
      evicted.push(oldest)
      items.delete(oldest)
    }
  }
  return {hits,evicted,expired,remaining:[...items.keys()]}
}

const fixtures=[
  [coverage,'برای درمانگاه‌های سیار چند محل را انتخاب کن. weights وزن محله‌ها با شماره‌گذاری از صفر است. هر سطر sites به ترتیب حرف شناسه، هزینه و فهرست محله‌های زیر پوشش است. هزینهٔ کل نباید از budget بیشتر شود. هر دو حرف در هر رشتهٔ conflicts نباید هم‌زمان انتخاب شوند. وزن هر محله را حتی اگر چند بار پوشش دارد فقط یک بار بشمار. ابتدا مجموع وزن زیر پوشش را بیشینه و سپس هزینه را کمینه کن. خروجی شامل score وزن بهینه، cost هزینه، ways تعداد زیرمجموعه‌های دارای این دو مقدار بهینه و ids کوچک‌ترین رشتهٔ الفبایی حاصل از چسباندن حروف مرتب‌شدهٔ چنین زیرمجموعه‌ای به ترتیب صعودی باشد.',{
    weights:[9,17,5,12,8,7,10,6,11,14,4,8],budget:17,conflicts:['AC','EH','DF','BJ'],
    sites:[['H',6,[4,5,6,7]],['C',5,[0,3,7]],['J',7,[0,3,9,11]],['D',6,[5,6,10,11]],
      ['A',4,[0,1,2]],['G',4,[1,5,9]],['K',5,[2,6,8]],['B',5,[1,3,4]],
      ['L',5,[2,6,8]],['F',3,[4,8]],['I',7,[3,7,9,10]],['E',4,[2,7,8]]]
  }],
  [transfers,'گزارش گردش چهار انبار را بازسازی کن. stock موجودی اولیه است. هر ردیف events به ترتیب شناسهٔ عددی، نسخه، دقیقه، مبدأ، مقصد و تعداد انتقال است. ابتدا برای هر شناسه فقط بالاترین نسخه را یک بار نگه دار. تعداد صفر در آخرین نسخه یعنی کل آن انتقال لغو شده است. سپس انتقال‌ها را به ترتیب دقیقه و در تساوی به ترتیب عددی صعودی شناسه اجرا کن. اگر همان لحظه موجودی کافی نیست کل آن انتقال رد می‌شود و دیگر تکرار نخواهد شد. خروجی شامل final شیء موجودی نهایی همهٔ انبارها حتی با مقدار صفر و rejected آرایهٔ عددی شناسه‌های ردشده به ترتیب وقوع باشد. لغوها رد محسوب نمی‌شوند.',{
    stock:{A:9,B:2,C:4,D:2},
    events:[[10,1,12,'D','A',10],[5,3,10,'D','C',11],[8,2,12,'B','D',10],[1,1,4,'B','A',2],
      [2,1,9,'B','D',9],[5,1,3,'A','D',1],[4,2,4,'C','D',0],[7,1,11,'C','B',10],
      [1,2,9,'A','B',7],[3,2,8,'C','A',4],[3,1,6,'C','B',2],[6,1,11,'A','C',8],
      [8,1,7,'B','A',2],[9,1,4,'D','C',3],[4,1,4,'A','B',9],[5,2,10,'D','B',2],[7,1,11,'C','B',10]]
  }],
  [cache,'حافظهٔ موقت خالی با ظرفیت کل capacity و اندازهٔ هر فایل در size داریم. reads جفت‌های زمان و نام فایل را به ترتیب اجرا می‌دهد. پیش از هر درخواست، حتی برای فایل بیش از ظرفیت، هر فایل با فاصلهٔ زمانی بزرگ‌تر یا مساوی ttl از آخرین دسترسی را از قدیمی به جدید منقضی و حذف کن. اگر فایل در حافظه مانده، یک برخورد بشمار و دسترسی‌اش را تازه کن. اگر نیست و به تنهایی جا می‌شود، از قدیمی‌ترین دسترسی‌ها به ترتیب حذف کن تا جا شود و سپس آن را درج کن. فایل بزرگ‌تر از ظرفیت را وارد نکن. در زمان برابر ترتیب درخواست‌ها ملاک است. خروجی شامل hits تعداد برخوردها، evicted آرایهٔ نام‌ها به ترتیب حذف برای کمبود جا، expired آرایهٔ نام‌ها به ترتیب انقضا و remaining آرایهٔ نام‌های نهایی از قدیمی به جدید باشد.',{
    capacity:9,ttl:5,size:{A:4,B:3,C:5,D:2,E:10,F:1},
    reads:[[0,'A'],[1,'B'],[2,'A'],[3,'C'],[5,'C'],[7,'A'],[7,'D'],[8,'D'],[9,'E'],[11,'F'],
      [12,'D'],[13,'A'],[13,'C'],[14,'C'],[17,'E'],[18,'D'],[19,'A'],[20,'D']]
  }]
]

export function tasks(){
  return fixtures.map(([oracle,instructions,data])=>{
    const prompt=instructions+'\nبا کد محاسبه و بررسی کن. فقط یک شیء JSON با همین کلیدها در فایل قابل دانلود result.json بنویس. دادهٔ ورودی در خط آخر است.\n'+JSON.stringify(data)
    assert.ok(prompt.length<=3500)
    assert.doesNotMatch(instructions,/[\[\]{}]/)
    const expected=oracle(JSON.parse(prompt.split('\n').at(-1)))
    return {id:oracle.name,prompt,expected}
  })
}
export function replayTasks(){
  const [oracle,,data]=fixtures[1],prompt=tasks()[1].prompt
  const request=prompt.slice(0,prompt.lastIndexOf('\n')+1)
  return [data,{...data,stock:{A:13,B:6,C:0,D:7}},
    {...data,events:[...data.events.slice().reverse(),[4,3,7,'B','C',3],[3,3,1,'A','D',2]]}]
    .map((input,i)=>({id:'replay-'+i,prompt:request+JSON.stringify(input),expected:oracle(input)}))
}

export function grade(expected,text){
  if(text===undefined)return {ok:false,reason:'missing_file'}
  let actual
  try{actual=exactJSON(text)}catch{return {ok:false,reason:'invalid_json'}}
  return {ok:isDeepStrictEqual(expected,actual),actual}
}

function client(port,base){
  let cookie
  return async(path,body,raw=false)=>{
    const url=new URL('/api/'+path,base)
    const text=await new Promise((resolve,reject)=>{
      const req=request({hostname:'127.0.0.1',port,method:body?'POST':'GET',path:url.pathname+url.search,
        headers:{host:url.host,origin:url.origin,'Content-Type':'application/json',...(cookie?{cookie}:{})},
        signal:AbortSignal.timeout(15000)},res=>{
        const chunks=[]
        res.on('data',c=>chunks.push(c)).on('error',reject).on('end',()=>{
          if(res.statusCode!==200)return reject(Error('Trial route '+url.pathname+' '+res.statusCode))
          if(res.headers['set-cookie'])cookie=res.headers['set-cookie'][0].split(';')[0]
          resolve(Buffer.concat(chunks).toString())
        })
      }).on('error',reject)
      req.end(body?JSON.stringify(body):undefined)
    })
    return raw?text:JSON.parse(text)
  }
}

async function trial(api,item,project,store,uid,replay){
  const bot='assistant',start=Date.now()
  const {id}=await api('chat',{bot,input:item.prompt,project})
  let t,approved=false
  for(;;){
    t=(await api('history?bot='+bot)).turns.find(row=>row.id===id)
    if(!['running','waiting','remote'].includes(t.status))break
    if(Date.now()>start+300000){
      await api('cancel',{id})
      t=(await api('history?bot='+bot)).turns.find(row=>row.id===id)
      break
    }
    if(t.approval){
      const allow=!approved&&t.approval.name==='project_start'&&t.project?.kind===project
      await api('decide',{id,nonce:t.approval.nonce,allow})
      approved||=allow
    }else await wait(350)
  }
  const text=t.project?.files?.includes('result.json')?await api('project/file?turn='+id+'&name=result.json',undefined,true):undefined
  const {ok:matched,actual,reason}=item.check?item.check({'result.json':text}):grade(item.expected,text)
  const ok=approved&&matched&&t.status==='done'
  if(replay&&ok)await api('project/remember',{turn:id,enabled:true})
  const requests=store.all('SELECT model,cost FROM budget_requests WHERE uid=? AND turn=? ORDER BY rowid',uid,id)
    .map(r=>[r.model,r.cost==null?null:r.cost/1e9])
  return {type:'trial',id:item.id,project,status:t.status,ms:Date.now()-start,ok,matched,falseSuccess:!matched&&t.status==='done',requests,
    expected:item.expected,actual,reason,spend:t.spend??{used:0,reserved:0},steps:t.project?.steps,tests:t.project?.tests,
    parallel:t.project?.parallel,...(!ok&&t.status!=='done'?{message:t.output.slice(0,320)}:{})}
}

const log=row=>console.log(JSON.stringify(row))
async function main(args){
  const paid=args.includes('--synthetic-paid'),project=args.includes('--baseline')?'terminal':'parallel'
  const replay=args.includes('--replay')
  const blind=args.includes('--holdout')
  if(args.some(arg=>!['--synthetic-paid','--baseline','--dry-run','--replay','--holdout'].includes(arg))||paid&&args.includes('--dry-run')||replay&&(project==='terminal'||blind))
    throw Error('Use --dry-run or --synthetic-paid, optionally with --baseline')
  const max=blind?12:fixtures.length
  const count=Number(process.env.TRIAL_COUNT??max),cents=Number(process.env.TRIAL_CENTS??10)
  if(!Number.isInteger(count)||count<1||count>max||!Number.isInteger(cents)||cents<1||cents>20)throw Error('Invalid experiment size')
  const list=(blind?(await import('./holdout.mjs')).cases(process.env.TRIAL_SEED||'worlds-dec18-v1'):replay?replayTasks():tasks()).slice(0,count)
  const hash=createHash('sha256').update(JSON.stringify(list.map(t=>t.prompt))).digest('hex')
  if(!paid){
    for(const {id,prompt,expected} of list){
      if(blind){log({type:'blind',id,prompt});continue}
      assert.ok(grade(expected,JSON.stringify(expected)).ok)
      assert.equal(grade(expected,JSON.stringify({...expected,extra:1})).ok,false)
      log({type:'fixture',id,prompt,expected})
    }
    return log({type:'dry-run',project,count,hash,spent:0})
  }
  const {OPENROUTER_API_KEY,FORGE_SOCKET,DEFAULT_MODEL}=process.env
  if(!OPENROUTER_API_KEY||!FORGE_SOCKET)throw Error('Paid run requires the installed shared key and forge socket')
  const {createApp}=await import('../api/server.mjs')
  const env={DATA_DIR:mkdtempSync(join(tmpdir(),'parallel-check-')),BASE_URL:'http://127.0.0.1:8787',
    OPENROUTER_API_KEY,FORGE_SOCKET,DEFAULT_MODEL,MONTHLY_USD:(cents/100).toFixed(2)}
  let app
  try{
    app=createApp(env)
    const {server,store,budget}=app
    await new Promise((resolve,reject)=>server.once('error',reject).listen(0,'127.0.0.1',resolve))
    const api=client(server.address().port,env.BASE_URL)
    await api('register',{name:'Trial',password:randomUUID()})
    const {uid}=store.get('SELECT id AS uid FROM accounts')
    const {month}=budget.summary(uid),reserve=budget.reserve
    // Keep a UTC month boundary from providing a second allowance mid-run.
    budget.reserve=(...params)=>{
      if(budget.summary(uid).month!==month)throw Error('Trial month changed')
      return reserve(...params)
    }
    log({type:'start',count,hash,project,cents,model:DEFAULT_MODEL})
    const results=[]
    for(const item of list){
      const result=await trial(api,item,project,store,uid,replay)
      log(result)
      results.push(result)
      if(result.spend.reserved||budget.summary(uid).month!==month||/اعتبار/.test(result.message??''))break
      await api('threads',{bot:'assistant',thread:null})
    }
    const passed=results.filter(t=>t.ok).length
    const totals=store.get('SELECT COALESCE(SUM(cost),0) used, COALESCE(SUM(hold) FILTER(WHERE cost IS NULL),0) reserved FROM budget_requests WHERE uid=?',uid)
    log({type:'summary',project,hash,ran:results.length,passed,missed:count-results.length,
      wrongClaims:results.filter(t=>t.falseSuccess).length,ms:results.reduce((n,t)=>n+t.ms,0),
      budget:{limit:cents/100,used:totals.used/1e9,reserved:totals.reserved/1e9},
      costPerPass:passed&&!totals.reserved?totals.used/1e9/passed:null})
  }finally{
    if(app){
      await new Promise(resolve=>app.server.close(resolve))
      app.store.db.close()
    }
    rmSync(env.DATA_DIR,{force:true,recursive:true})
  }
}

if(import.meta.main)await main(process.argv.slice(2))
