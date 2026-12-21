import {isDeepStrictEqual} from 'node:util'
import {createHash,randomInt} from 'node:crypto'
import {setTimeout as delay} from 'node:timers/promises'
import {z} from 'zod'
import {fail} from './store.mjs'
import {guardComputerText,computerURL} from './computer-url.mjs'
import {browserURL} from './public-page.mjs'
import {codeSpec,codeRun} from './world-code.mjs'
import {askSkillStep,executeSkill,prepareLiveSkill,prepareSkill,trustedSkill} from './learned.mjs'
import {extractSchemaSummary,sensitiveText} from './skill-data.mjs'
import {compileTabularContract,extractDatasetRows} from './skill-contract.mjs'
import {buildSourcePayload} from './source-skill.mjs'
import {digestSuite} from './world-verify.mjs'
import {specialist,routing} from './adaptive.mjs'
import {readRun,rejectsDraft} from './world-read.mjs'

const DAY=86400000
// Never raise the cap of an already accepted task when a new strategy ships.
const callLimit=v=>[3,5,6,7,8,9,10,11,12,13].includes(v)?9:[2,4].includes(v)?7:v?5:4
const digest=data=>createHash('sha256').update(JSON.stringify(data)).digest('hex')
const unavailable=()=>fail(409,'این بررسی در دسترس نیست.')
const common={strategy:z.literal('auto').optional(),parallel:z.boolean().optional(),quick:z.boolean().default(false),autoMatched:z.boolean().optional()}
const daily=z.int().min(1).max(3).default(1)
const skillSpec=z.union([
  z.literal('learn'),
  z.uuid(),
  z.strictObject({evolve:z.uuid(),mode:z.enum(['ignore_extra','upgrade'])})
])
const liveSkillSpec=z.union([
  z.literal('learn'),
  z.uuid(),
  z.strictObject({evolve:z.uuid(),mode:z.literal('upgrade')})
])
const skillParamsSpec=z.record(z.string().trim().min(1).max(60),z.union([z.string().max(240),z.number().finite(),z.boolean()]))
const workflow=z.discriminatedUnion('kind',[
  z.strictObject({...common,strategy:z.enum(['auto','selective']).optional(),kind:z.literal('code'),skill:skillSpec.optional(),skillParams:skillParamsSpec.optional(),files:z.unknown(),antigravity:z.boolean().optional(),days:z.literal(1).default(1)}),
  z.strictObject({...common,strategy:z.enum(['auto','selective']).optional(),kind:z.literal('browser'),urls:z.array(z.string().trim().min(1).max(2048)).min(1).max(4),skill:liveSkillSpec.optional(),files:z.unknown().optional(),days:daily}),
  z.strictObject({...common,strategy:z.enum(['auto','selective']).optional(),kind:z.literal('mail'),query:z.string().trim().min(1).max(500),draftTo:z.email().max(240).optional(),skill:liveSkillSpec.optional(),files:z.unknown().optional(),days:daily})
])
const who=model=>digest([model.provider,model.model,!!model.shared])
const methods=['direct','alternate','reference']
const title={code:'روی کپی پروژه کار کنم؟',browser:'این صفحه‌ها رو بررسی کنم؟',mail:'پیام‌های این جست‌وجو رو بررسی کنم؟'}
const typeOf=p=>p.spec.language||p.world.kind

export function createWorld({ctx,state,ask,checkpoint,guard,end,signal,modelFor,binding,propose}){
  const {db,get,run}=ctx.store
  const {now=Date.now,sleep=(ms,sig)=>delay(ms,undefined,{signal:sig})}=ctx.worldClock||{}
  db.exec(`CREATE TABLE IF NOT EXISTS world_examples (
    turn TEXT PRIMARY KEY REFERENCES turns(id) ON DELETE CASCADE, uid TEXT NOT NULL,bot TEXT NOT NULL,domain TEXT NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS world_by_owner ON world_examples(uid,bot,domain)`)
  const remembered=(uid,id)=>!!get('SELECT 1 FROM world_examples WHERE uid=? AND turn=?',uid,id)
  function remember(uid,id,enabled){
    const row=get("SELECT bot FROM turns WHERE uid=? AND id=? AND status='done'",uid,id)
    if(!row)unavailable()
    const p=state(uid,id).project
    if(p.world?.skill==='replayed'||!methods.includes(p.world?.method)||!p.world.checks||digest(p.files)!==p.resultHash)unavailable()
    if(enabled)run('INSERT OR IGNORE INTO world_examples(turn,uid,bot,domain) VALUES (?,?,?,?)',id,uid,row.bot,typeOf(p))
    else run('DELETE FROM world_examples WHERE uid=? AND turn=?',uid,id)
    return {remembered:remembered(uid,id)}
  }
  function preference(s){
    const example=get(`SELECT e.turn FROM world_examples e JOIN turns t ON t.id=e.turn AND e.uid=t.uid AND e.bot=t.bot
      WHERE e.uid=? AND e.bot=? AND e.domain=? AND t.status='done' ORDER BY e.rowid DESC LIMIT 1`,s.uid,s.bot,typeOf(s.project))
    if(example)return state(s.uid,example.turn).project.world.method
  }

  // Only an explicitly bookmarked, completed run for this exact input can
  // supply a regression suite. Match the user's original or delivered tree.
  function savedCheck(s){
    const snapshot=digest(s.project.spec.files)
    const candidates=ctx.store.all(`SELECT e.turn FROM world_examples e JOIN turns t ON t.id=e.turn AND e.uid=t.uid AND e.bot=t.bot
      WHERE e.uid=? AND e.bot=? AND e.domain=? AND t.status='done' AND t.input=? ORDER BY e.rowid DESC`,s.uid,s.bot,typeOf(s.project),s.input)
    for(const {turn} of candidates){
      const old=state(s.uid,turn).project
      if((old?.world?.strategy==='selective')!==(s.project.world.strategy==='selective'))continue
      if(!old?.verificationPlan||!old.world?.checks||old.resultHash!==digest(old.files))continue
      if(snapshot!==digest(old.spec.files)&&snapshot!==old.resultHash)continue
      if(digestSuite(old.verificationPlan)!==old.days?.[0]?.evidence?.verification?.digest)continue
      return turn
    }
  }

  function learnedSource(uid,bot,id,goal){
    const row=get(`SELECT t.input FROM world_examples e JOIN turns t ON t.id=e.turn AND e.uid=t.uid AND e.bot=t.bot
      WHERE e.turn=? AND e.uid=? AND e.bot=? AND t.status='done'`,id,uid,bot)
    if(!row||(goal!==undefined&&row.input!==goal))unavailable()
    const old=state(uid,id).project
    if(!trustedSkill(old,row.input))unavailable()
    return Object.assign(old,{savedGoal:row.input})
  }
  function canReview(uid){
    if(!ctx.reviewCode||!ctx.store.read(uid,'owner'))fail(403,'این بررسی برای حسابت در دسترس نیست.')
  }
  function initial(uid,bot,input,model,goal=''){
    const parsed=workflow.safeParse(input)
    if(!parsed.success)fail(400,'تنظیمات این بررسی رو چک کن.')
    const {kind,strategy,parallel=true,days,quick,files,urls,query,draftTo,skillParams}=parsed.data
    if(skillParams&&(!parsed.data.skill||parsed.data.skill==='learn'||(typeof parsed.data.skill==='object'&&parsed.data.skill.mode==='upgrade')||sensitiveText(JSON.stringify(skillParams))))
      fail(400,'پارامتر اجرایی فقط برای تکرار مهارت معتبر است.')
    if(kind!=='code'&&strategy==='selective'&&!parsed.data.skill)fail(400,'تنظیمات این بررسی رو چک کن.')
    if(strategy&&parsed.data.parallel!==undefined)fail(400,'فقط یک روش انجام رو انتخاب کن.')
    const expert=strategy?specialist(ctx.env,model):null
    const auto=strategy?{strategy,expertAvailable:!!expert,expertCalls:0}:{}
    if(parsed.data.antigravity){
      if(kind!=='code'||strategy!=='auto'||quick)fail(400,'برای Antigravity حالت خودکار و تأیید قبل از شروع رو انتخاب کن.')
      canReview(uid)
      auto.antigravityStatus='ready'
    }
    const offer=binding(model)
    if((days>1||quick)&&!offer)fail(400,'برای شروع فوری یا پیگیری روزانه از مدل مشترک یا مدل سرور استفاده کن.')
    let spec,skillFields={},sourceSpec={}
    if(kind==='browser'){
      if(!ctx.screens.browser?.slotForUser(uid))fail(409,'مرورگر عمومی فعال نیست.')
      sourceSpec={urls:[...new Set(urls.map(url=>browserURL(computerURL(url))))]}
    }
    if(kind==='mail'){
      if(quick||days>1&&draftTo)fail(400,'برای جیمیل تأیید لازمه. ذخیرهٔ پیش‌نویس رو فقط برای بررسی یک‌روزه انتخاب کن.')
      if(draftTo&&rejectsDraft(goal))fail(400,'برای بررسی بدون پیش‌نویس، نشانی گیرنده رو حذف کن.')
      guardComputerText(query)
      const g=ctx.channels.status(uid).gmail
      if(!g.connected||!g.read||draftTo&&!g.drafts)fail(409,'اول دسترسی لازم به جیمیل رو وصل کن.')
      sourceSpec={query,draftTo,account:g.email}
    }
    if(parsed.data.skill){
      const rawSkill=parsed.data.skill
      const evolving=typeof rawSkill==='object'?rawSkill:null
      const repeat=rawSkill!=='learn'&&(!evolving||evolving.mode==='ignore_extra')
      const sourceTurn=evolving?evolving.evolve:(repeat?rawSkill:null)
      const autoMatched=parsed.data.autoMatched===true&&repeat&&!evolving
      if(strategy!=='selective'||quick||days>1||draftTo||parsed.data.antigravity)
        fail(400,'مهارت اجرایی به بازبین انتخابی، اجرای یک‌روزه و تأیید شروع نیاز داره.')
      const old=sourceTurn?learnedSource(uid,bot,sourceTurn,(evolving?.mode==='upgrade'||autoMatched)?undefined:goal):null
      if(old&&(old.world?.kind||'code')!==kind)unavailable()
      const effectiveGoal=autoMatched?old.savedGoal:goal
      const prepared=kind==='code'?
        prepareSkill(files,effectiveGoal,old,evolving?.mode):
        prepareLiveSkill(files,effectiveGoal,old,evolving?.mode)
      spec={...prepared.spec,...sourceSpec}
      skillFields={
        ...(prepared.data!==undefined?{data:prepared.data}:{}),
        ...(prepared.inputFile&&prepared.inputFile!=='input.json'?{skillInputFile:prepared.inputFile}:{}),
        ...(prepared.projected?{projected:true,droppedFields:prepared.droppedFields||[]}:{}),
        ...(repeat?{skillTurn:sourceTurn}:{}),
        ...(repeat&&skillParams&&Object.keys(skillParams).length?{skillParams}:{}),
        ...(autoMatched?{autoMatched:true,skillGoal:old.savedGoal}:{}),
        ...(evolving?.mode==='upgrade'?{evolveTurn:sourceTurn,evolveRevision:old.skillProof?.revision||1}:{})
      }
      auto.skill=repeat?'running':'learning'
      if(evolving?.mode==='upgrade')auto.skillRevision=(old.skillProof?.revision||1)+1
    }else if(kind==='code')spec=codeSpec({files})
    else spec=sourceSpec
    return {kind:'world',phase:'آمادهٔ بررسی',world:{kind,parallel,...auto,days,day:1,unchanged:0,lanes:[],checks:0,calls:0,resumes:0,learned:false},
      quick,spec,offer,...skillFields,...(strategy?{specialist:expert}:{}),...(strategy&&(kind==='code'||parsed.data.skill)?{verifyVersion:strategy==='selective'?13:3}:{}),provider:who(model),limitNano:150_000_000,files:{},steps:0,tests:0,log:'',journal:{},next:'start'}
  }
  function begin(s){
    const p=s.project,{kind,days,parallel}=p.world
    if(p.quick)return work(s)
    const dataFile=p.skillInputFile||'input.json'
    const droppedLabel=p.projected?(p.droppedFields?.length?'هشدار: فیلدهای اضافهٔ «'+p.droppedFields.join('، ')+'» نادیده گرفته می‌شن و ':'ستون‌های اضافهٔ فایل جدید نادیده گرفته می‌شن و '):''
    const autoLabel=p.autoMatched&&p.skillGoal?'مهارت منطبق: «'+p.skillGoal.slice(0,90)+'». ':''
    const replayScope=kind==='browser'?autoLabel+'متن صفحه‌های عمومی انتخابی رو می‌خونم و فقط در محیط جداشدهٔ Forge با دو برنامهٔ ذخیره‌شده (بدون درخواست به مدل) پردازش می‌کنم.':
      kind==='mail'?autoLabel+'حداکثر پنج ایمیل مطابق جست‌وجو از '+p.spec.account+' رو می‌خونم و فقط در محیط آفلاین Forge با دو برنامهٔ ذخیره‌شده پردازش می‌کنم. هیچ متنی برای مدل ارسال نمی‌شه.':
      autoLabel+'فقط در محیط جدا، بدون درخواست به مدل. '+droppedLabel+'دادهٔ تازه رو با دو برنامه اجرا می‌کنم و آزمون‌ها و نتیجهٔ قبلی رو دوباره می‌سنجم.'
    const learnScope=kind==='browser'?'از روی مثال‌ها دو برنامه می‌سازم و روی متن صفحه‌های عمومی انتخابی در محیط جدا آزمایش می‌کنم. متن صفحه‌ها به مدل فرستاده نمی‌شه.':
      kind==='mail'?'از روی مثال‌های تمرینی دو برنامه می‌سازم و روی حداکثر پنج ایمیل از '+p.spec.account+' فقط در محیط آفلاین Forge آزمایش می‌کنم. متن ایمیل‌های واقعی هرگز برای مدل ارسال نمی‌شه.':
      (p.evolveTurn?'برای ارتقای مهارت به ساختار جدید دو برنامه می‌سازم. ':'برای ساخت مهارت دو برنامه می‌سازم. ')+'محتوای فایل '+dataFile+' برای مدل فرستاده نمی‌شه. کد و خلاصهٔ خطا برای مدل فرستاده می‌شه. فایل‌ها در محیط جدا آزمایش می‌شن. نسخهٔ اصلی تغییر نمی‌کنه.'
    const scope=p.skillTurn?replayScope:p.world.skill?learnScope:
      (kind==='code'?'کد و خلاصهٔ خطا برای مدل فرستاده می‌شه. فایل‌ها در محیط جدا آزمایش می‌شن. نسخهٔ اصلی تغییر نمی‌کنه.':
      kind==='browser'?'فقط متن صفحه‌های عمومی رو می‌خونم. به حسابی وارد نمی‌شم.':
      'متن حداکثر پنج ایمیل اخیر از '+p.spec.account+' برای مدل فرستاده می‌شه. هیچ پیامی ارسال نمی‌شه.'+
        (p.spec.draftTo?' پیش‌نویس رو بعد از تأیید جداگانه ذخیره می‌کنم.':''))+
      (days>1?' به مدت '+days+' روز، هر ۲۴ ساعت یک‌بار بررسی می‌کنم. اگر متن عوض نشه هزینهٔ مدل نداره.':'' )+
      (p.world.strategy==='selective'?' برای اصلاح کد دو راه رو هم‌زمان امتحان می‌کنم. اگر نتیجه‌ها فرق کنن یا شواهد کافی نباشه، جداگانه بررسی می‌کنم.'+
        (p.specialist?' حداکثر یک بار از مدل قوی‌تر کمک می‌گیرم.':''):
       p.world.strategy==='auto'?' با یک روش شروع می‌کنم و در صورت نیاز روش دوم رو امتحان می‌کنم.'+
        (p.specialist?' در هر نوبت حداکثر یک بار از مدل قوی‌تر هم کمک می‌گیرم.':' روی مدل انتخابی تو می‌مونم.'):
        parallel?' دو روش رو مقایسه می‌کنم.':' یک روش رو امتحان می‌کنم.')+
      (p.verifyVersion?' حتی بعد از موفقیت آزمون‌ها، رفتار تابع رو با ورودی‌های جداگانه بررسی می‌کنم. برای ساخت، بررسی و اصلاح حداکثر '+callLimit(p.verifyVersion).toLocaleString('fa-IR')+' درخواست می‌فرستم.':'')+
      (p.world.antigravityStatus?' اگر روش دوم لازم شد، صورت کار و کد قابل ویرایش رو یک بار برای Antigravity گوگل می‌فرستم. سهمیهٔ شخصی‌ات جدا حساب می‌شه.':'')
    const approvalFiles=kind!=='code'?(p.skillTurn?undefined:p.spec.files&&Object.keys(p.spec.files)):
      (p.skillTurn?[dataFile]:p.world.skill?[...Object.keys(p.spec.files),dataFile]:p.spec.files&&Object.keys(p.spec.files))
    return propose(s,{name:'project_start',title:p.skillTurn?'مهارت رو با این منبع اجرا کنم؟'.replace('منبع',kind==='code'?'داده':'منبع'):p.evolveTurn?'نسخهٔ جدید مهارت رو بسازم؟':title[kind],args:{},details:{scope,goal:s.input,days,
      budget:p.skillTurn?'بدون هزینهٔ مدل':p.offer?.startsWith('shared/')?'حداکثر ۰٫۱۵ دلار در مجموع':p.offer?'از مدل سرور استفاده می‌کنم.':'هزینه طبق حساب مدل خودت محاسبه می‌شه.',
      ...(approvalFiles?{files:approvalFiles}:{}),urls:p.spec.urls,query:p.spec.query,draftTo:p.spec.draftTo}})
  }

  async function collect(s,check){
    const p=s.project,{spec}=p
    if(p.world.kind==='mail'){
      const hits=await ctx.channels.gmailSearch(s.uid,{query:spec.query,limit:p.world.skill?6:5})
      check()
      p.moreMailMatched=hits.length>5
      const sources=[]
      for(const {id} of hits.slice(0,5)){
        const mail=await ctx.channels.gmailRead(s.uid,{id})
        check()
        if(mail.truncated||mail.id!==id)fail(422,'متن کامل یکی از پیام‌ها در دسترس نبود. جست‌وجو رو محدودتر کن.')
        guardComputerText(mail.body)
        sources.push({id,title:mail.subject||'',from:mail.from||'',date:mail.date||'',text:mail.body})
      }
      return sources
    }
    const reader=ctx.screens.browser.isolated()
    const sources=[]
    let count=0
    try{
      for(const url of spec.urls){
        check()
        let part=await reader.action(s.uid,{kind:'open',url})
        const final=browserURL(computerURL(part.url))
        if(new URL(final).origin!==new URL(url).origin)fail(422,'نشانی صفحه عوض شد. لینک مستقیم مقصد رو وارد کن.')
        const source={id:'page-'+(sources.length+1),url:final,title:part.title||'',text:''}
        for(;;){
          check()
          if(part.url!==final)unavailable()
          if((count+=part.text.length)>24000)fail(413,'متن صفحه‌ها از ۲۴ هزار نویسه بیشتر شد. لینک‌های کمتری انتخاب کن.')
          source.text+=part.text
          if(!part.nextOffset)break
          part=await reader.action(s.uid,{kind:'read',url:final,offset:part.nextOffset})
        }
        sources.push(source)
      }
      return sources
    }finally{await reader.close()}
  }

  async function evaluate(s,check){
    const p=s.project,w=p.world,sig=signal(s)
    let inflight=0
    const seen=new Map()
    const progress=(label,lanes)=>{
      check()
      if(lanes)w.lanes=lanes
      checkpoint(s,label)
    }
    const adaptive=w.strategy?routing({kind:w.skill?'code':w.kind,spec:w.skill?codeSpec({files:p.spec.files}):p.spec,sources:p.sources,goal:s.input,expert:!!p.specialist,
      onChange(route,reason,stages){
        check()
        w.route=route
        w.reason=w.strategy==='selective'&&stages.at(-1)?.reason==='review'?'دارم نتیجه رو جداگانه بررسی می‌کنم.':reason
        p.decisions=stages
        checkpoint(s,p.phase)
      }}):undefined
    const request=async(messages,format,expert=false,alternate=false)=>{
      // Only the first alternate proposal and at most one specialist call.
      // Keep old resumable request keys byte-identical.
      // The focused referee already has a short list of disputed calls.
      // v8 reserves extended reasoning for the alternate proposal alone.
      const deliberate=[12,13].includes(p.verifyVersion)?alternate&&!expert:[6,7,8].includes(p.verifyVersion)&&(alternate||expert&&
        (p.verifyVersion===6||p.verifyVersion===7&&!format?.properties?.program))
      check()
      // Persist outputs by request and occurrence, independent of lane completion order.
      const hash=digest(adaptive?[expert?p.specialist:p.provider,messages,format,...(deliberate?[true]:[])]:[messages,format]),n=seen.get(hash)||0
      seen.set(hash,n+1)
      const key=hash+'-'+n
      const cached=p.journal[key]
      if(cached){
        if(cached.failed)fail(502,'پاسخ این مرحله قبلاً کامل نرسید.')
        return cached
      }
      if(p.callsToday>=callLimit(p.verifyVersion))fail(429,'تعداد تلاش‌های این نوبت کامل شد.')
      if(expert){
        if(!adaptive?.expert||w.route!=='expert'||p.usedExpert)unavailable()
        p.usedExpert=true
        w.expertCalls++
      }
      p.callsToday++;w.calls++;p.steps++
      p.inference=true;inflight++
      checkpoint(s,p.phase)
      try{
        const send=()=>ask(s,messages,[],s.careful,format,expert,deliberate)
        const result=w.skill==='learning'&&!expert?await askSkillStep({send,active:check,now,
          pause:async ms=>{
            if(p.callsToday>=callLimit(p.verifyVersion))fail(429,'تعداد تلاش‌های این نوبت کامل شد.')
            progress('مدل فعلاً شلوغه. از همین مرحله دوباره تلاش می‌کنم.')
            await sleep(ms,sig)
          },
          reserve:()=>{
            if(p.callsToday>=callLimit(p.verifyVersion))return false
            p.callsToday++;w.calls++;p.steps++
            w.rejectionsRetried=(w.rejectionsRetried||0)+1
            checkpoint(s,'دارم همون مرحله رو ادامه می‌دم.')
            return true
          }}):await send()
        check()
        if(result?.tool_calls?.length||result?.function_call||typeof result?.content!=='string'||result.content.length>100000)fail(422,'پاسخ قابل بررسی نبود.')
        return p.journal[key]={content:result.content}
      }catch(e){
        // A billed length stop is a finished, unusable generation. Record it
        // as such. The bounded solver may select a different step on replay.
        if([2,3,4,5,6,7,8,9,10,11,12,13].includes(p.verifyVersion)&&e.truncated===true&&e.priced===true&&!sig.aborted){
          check()
          return p.journal[key]={content:'',truncated:true}
        }
        // No automatic second charge for a lost or refused response.
        p.journal[key]={failed:true}
        throw e
      }finally{
        p.inference=--inflight>0
        if(!sig.aborted)checkpoint(s,p.phase)
      }
    }
    const args={goal:s.input,parallel:w.parallel,adaptive,guard:check,progress,signal:sig,ask:request,prior:p.prior}
    if(w.kind==='code'||w.skill){
      const codeTarget=w.kind==='code'?p.spec:codeSpec({files:p.spec.files})
      if([4,5,6,7,8,9,10,11,12,13].includes(p.verifyVersion)!==(w.strategy==='selective'))unavailable()
      if([1,2,3,4,5,6,7,8,9,10,11,12,13].includes(p.verifyVersion)&&adaptive){
        if([4,5,6,7,8,9,10,11,12,13].includes(p.verifyVersion))args.selective=summary=>{
          check()
          w.selective=summary
          checkpoint(s,p.phase)
        }
        args.repairReserve=p.verifyVersion===3
        args.conflictReserve=[5,6,7,8,9,10,11,12,13].includes(p.verifyVersion)
        args.crosscheck=[7,8,9,10,11,12,13].includes(p.verifyVersion)
        args.economy=[8,9,10,11,12,13].includes(p.verifyVersion)
        args.calibrate=[9,10,11,12,13].includes(p.verifyVersion)
        args.earlyRepair=[10,11,12,13].includes(p.verifyVersion)
        args.trust=[11,12,13].includes(p.verifyVersion)
        args.resolve=[12,13].includes(p.verifyVersion)
        args.quorum=p.verifyVersion===13
        if(p.verifyVersion>=2)args.recover=summary=>{
          check()
          w.recovery=summary
          checkpoint(s,p.phase)
        }
        args.verify=summary=>{
          check()
          w.verification=summary
          checkpoint(s,p.phase)
        }
        if(p.regressionTurn)args.remembered=state(s.uid,p.regressionTurn).project.verificationPlan
      }
      if(w.antigravityStatus&&adaptive)adaptive.delegate=async()=>{
        check()
        const stopped=()=>fail(502,'پاسخ Antigravity کامل نرسید.')
        if(p.journal.antigravity)return p.journal.antigravity.failed?stopped():p.journal.antigravity
        if(!p.approved||p.quick||w.antigravityStatus!=='ready'||p.callsToday>=4)unavailable()
        w.antigravityStatus='running'
        p.callsToday++;w.calls++;p.steps++;inflight++
        p.inference=true
        checkpoint(s,'دارم با Antigravity یک راه دیگه رو بررسی می‌کنم.')
        try{
          // The local worker re-derives the editable allowlist from the original
          // snapshot. It withholds tests and fixtures from the Google CLI.
          const reply=await ctx.reviewCode({goal:s.input,files:codeTarget.files},sig)
          check()
          if(!reply?.edits?.length)stopped()
          w.antigravityStatus='done'
          w.antigravityMs=reply.elapsedMs
          if(reply.usage)p.antigravityUsage=reply.usage
          return p.journal.antigravity={content:JSON.stringify({edits:reply.edits})}
        }catch{
          w.antigravityStatus='failed'
          p.journal.antigravity={failed:true}
          check()
          stopped()
        }finally{
          p.inference=--inflight>0
          if(!sig.aborted)checkpoint(s,p.phase)
        }
      }
      const forge=async job=>{
        check()
        const key='forge-'+digest(job)
        const cached=p.journal[key]
        if(cached)return {...cached,files:cached.same?job.files:{}}
        // Offline replay is safe. Retry an unavailable runner without asking the model again.
        for(let i=0;;i++){
          try{
            const reply=await ctx.forge(job,sig)
            check()
            const {files,...meta}=reply
            p.journal[key]={...meta,same:isDeepStrictEqual(job.files,files)}
            checkpoint(s,p.phase)
            return reply
          }
          catch(e){
            if(e.status!==503)throw e
            if(i>=2)throw Object.assign(e,{offlineJob:true})
            progress('محیط اجرا پاسخ نداد. دوباره امتحان می‌کنم.')
            await sleep([1500,5000][i],sig)
            check()
          }
        }
      }
      if(!w.skill)return codeRun({...args,spec:codeTarget,forge,probe:true})
      if(w.kind!=='code'){
        if(!p.skillTurn&&!p.sources?.length)
          fail(422,w.kind==='mail'?'ایمیلی مطابق این جست‌وجو پیدا نشد تا مهارت روی آن آزمایش شود.':'متنی از صفحه‌های انتخابی دریافت نشد.')
        try{p.data=buildSourcePayload(w.kind,p.sources||[])}
        catch(e){fail(422,e instanceof SyntaxError?e.message:'منبع دریافت‌شده برای اجرای مهارت معتبر نبود.')}
      }
      const old=p.skillTurn?learnedSource(s.uid,s.bot,p.skillTurn,p.autoMatched?undefined:s.input):null
      const evolvedFrom=p.evolveTurn?{turn:p.evolveTurn,revision:learnedSource(s.uid,s.bot,p.evolveTurn).skillProof?.revision||1}:null
      const trained=old?null:await codeRun({...args,spec:codeTarget,forge,probe:true,learning:true})
      // Never use the per-run Forge memo for independent clean replays.
      const independent=async job=>{
        check()
        const res=await ctx.forge(job,sig)
        check()
        return res
      }
      const runtimeData=p.skillParams&&p.data&&typeof p.data==='object'&&!Array.isArray(p.data)?{...p.data,params:p.skillParams}:p.data
      const result=await executeSkill({spec:codeTarget,goal:p.skillGoal||s.input,trained,old,evolvedFrom,projected:!!p.projected,droppedFields:p.droppedFields||[],data:runtimeData,forge:independent,
        signal:sig,active:check,progress,ask:request,canRequest:()=>p.callsToday<callLimit(p.verifyVersion)})
      check()
      if(result.proof){
        p.skillProof=result.proof
        if((w.kind||'code')==='code'){
          const primaryCode=Object.values(result.proof.primary||{}).join('\n')
          p.skillContract=compileTabularContract({text:p.skillGoal||s.input,schema:extractSchemaSummary(p.data),rows:extractDatasetRows(p.data),code:primaryCode})
        }
      }
      w.skill=old?'replayed':'ready'
      w.verification={status:'verified',tested:result.plan.cases.length,failed:0}
      return result
    }
    return readRun({...args,kind:w.kind,sources:p.sources,draftTo:p.spec.draftTo,reviewOrder:p.reviewOrder})
  }

  async function work(s){
    const p=s.project,w=p.world,sig=signal(s)
    const check=()=>{
      guard(s)
      const model=modelFor(s.uid,s.careful,s.onServer)
      if(!model||p.provider!==who(model))unavailable()
      if(w.strategy&&p.specialist!==specialist(ctx.env,model))unavailable()
      if(w.antigravityStatus)canReview(s.uid)
      if(p.skillTurn&&!remembered(s.uid,p.skillTurn))unavailable()
      if(p.evolveTurn&&!remembered(s.uid,p.evolveTurn))unavailable()
      if(p.regressionTurn&&!remembered(s.uid,p.regressionTurn))unavailable()
      if(p.background&&now()>=p.background.until)fail(409,'زمان پیگیری تموم شد. نتیجه‌های قبلی ذخیره شدن.')
      if(w.kind==='mail'){
        const g=ctx.channels.status(s.uid).gmail
        if(!g.connected||!g.read||g.email!==p.spec.account||p.spec.draftTo&&!g.drafts)unavailable()
      }
    }
    check()
    if(p.next==='drafting')fail(409,'نتیجهٔ ذخیره روشن نیست. برای جلوگیری از تکرار، بخش پیش‌نویس‌های جیمیل رو بررسی کن.')
    if(p.next==='draft'){
      const pending=s.pending
      if(pending?.name!=='project_draft'||!p.spec.draftTo||digest(p.draft)!==pending.args.hash||p.draft.to!==p.spec.draftTo)unavailable()
      delete s.pending
      // Claim before the API call. A restart can never resubmit this draft.
      p.next='drafting'
      checkpoint(s,'دارم پیش‌نویس رو در جیمیل ذخیره می‌کنم')
      try{
        const created=ctx.effects
          ? (await ctx.effects.execute({
              uid:s.uid,
              ownerKind:'world_project',
              ownerId:s.id,
              occurrenceSeq:1,
              stepKey:'project_draft',
              channel:'gmail_draft',
              payload:{to:p.draft.to,subject:p.draft.subject},
              perform:async()=>{
                const r=await ctx.channels.gmailDraft(s.uid,p.draft)
                if(!r?.id){const err=new Error('پیش‌نویس ساخته نشد.');err.status=409;err.rejected=true;throw err}
                return r
              }
            })).receipt
          : await ctx.channels.gmailDraft(s.uid,p.draft)
        if(!created?.id)unavailable()
      }
      catch{fail(502,'ذخیرهٔ پیش‌نویس تأیید نشد. قبل از تکرار جیمیل رو بررسی کن.')}
      check()
      p.next='done'
      p.answer+='\n\nپیش‌نویس در جیمیل ذخیره شد. ایمیلی ارسال نشده.'
      delete p.draft
    }
    if(p.next==='start'){
      if(s.pending?.name!=='project_start'&&(!p.quick||w.kind==='mail'||!p.offer))unavailable()
      p.approved=true
      delete s.pending
      if(w.days>1)p.background={until:now()+3*DAY,waits:0,streak:0,limitNano:p.limitNano}
      p.prior=w.parallel?preference(s):undefined
      w.learned=!!p.prior
      if(p.skillTurn){w.reusedChecks=true;w.learned=true}
      if(p.verifyVersion&&!w.skill){
        p.regressionTurn=savedCheck(s)
        if(p.regressionTurn)w.reusedChecks=true
      }
      p.days=[]
      p.next='collect'
      checkpoint(s,'دارم بررسی رو شروع می‌کنم')
    }
    if(!p.approved)unavailable()
    function postpone(){
      const b=p.background
      if(!b||b.waits>=16)return false
      const seconds=[15,60,300,1200,3600,14400,43200,86400,86400][b.streak]
      const wake=now()+seconds*1000
      if(!seconds||wake>=b.until-(w.days-w.day)*DAY)return false
      b.streak++;b.waits++
      b.wake=p.retryAt=wake
      checkpoint(s,'اتصال پایدار نیست. کمی بعد از همین‌جا ادامه می‌دم.')
      return true
    }
    cycle: while(p.next!=='done'){
      check()
      if(p.retryAt){
        if(p.retryAt>now()){await sleep(p.retryAt-now(),sig);continue}
        delete p.retryAt
        delete p.background.wake
      }
      if(p.next==='wait'){
        const ms=w.wake-now()
        if(ms>0){await sleep(ms,sig);continue}
        if(ms<=-DAY)fail(409,'یک نوبت کامل از دست رفت. گزارش روزهای قبل رو نگه داشتم.')
        delete w.wake
        delete p.background.wake
        w.day++
        p.next='collect'
        checkpoint(s,'بررسی روز '+w.day)
      }
      if(p.next==='collect'){
        const reading=w.kind!=='code'
        p.callsToday=0
        if(w.strategy){
          w.route='single';delete w.reason
          p.usedExpert=false
          p.decisions=[{route:'single',reason:'single'}]
        }
        p.reviewOrder=!!randomInt(2)
        if(reading){
          checkpoint(s,w.kind==='mail'?'دارم پیام‌های مرتبط رو می‌خونم':'دارم صفحه‌های عمومی رو باز می‌کنم')
          for(let attempt=0;;attempt++){
            try{p.sources=await collect(s,check);break}
            catch(e){
              check()
              if(![502,503,504].includes(e.status))throw e
              if(attempt>=2){
                if(postpone())continue cycle
                throw e
              }
              checkpoint(s,'دریافت متن کامل نشد. یک بار دیگه امتحان می‌کنم.')
              await sleep([2000,8000][attempt],sig)
            }
          }
        }
        check()
        p.next='evaluate'
        checkpoint(s,'دارم نتیجه‌ها رو بررسی می‌کنم')
      }
      if(p.next!=='evaluate')unavailable()
      const hash=digest(p.sources??p.spec.files)
      const same=p.days.at(-1)?.hash===hash
      const record={day:w.day,at:now(),hash,same}
      if(same){
        w.unchanged++
        record.message='تغییری در متن منبع‌ها نبود.'
      }else if(!p.sources?.length&&w.kind==='mail'&&!w.skill){
        record.message=p.answer='ایمیلی مطابق جست‌وجو پیدا نشد.'
        delete p.files['report.txt']
        delete p.files['draft.txt']
        delete w.method
        w.checks=0
      }else{
        let result
        try{result=await evaluate(s,check)}
        catch(e){
          check()
          if(e.offlineJob&&postpone())continue
          throw e
        }
        check()
        const {files,lanes,answer,method,checks,evidence,draft}=result
        if(result.plan)p.verificationPlan=result.plan
        if(w.antigravityStatus==='ready')w.antigravityStatus='unused'
        w.lanes=lanes;w.method=method;w.checks=checks
        p.tests+=checks
        p.answer=answer+(w.kind==='mail'&&p.moreMailMatched?'\n\nتوجه: بیش از ۵ ایمیل با این جست‌وجو مطابقت داشت و ۵ پیام جدیدتر بررسی شد. برای پوشش همهٔ پیام‌ها جست‌وجو را دقیق‌تر کن.':'')
        if(w.kind==='browser'){
          if(w.skill){
            if(p.spec.urls?.length)p.answer+='\n\n'+p.spec.urls.join('\n\n')
          }else{
            // Only previously approved, actually cited links go to the chat.
            // Text rendered by a model cannot choose an additional destination.
            const refs=new Set(evidence.citations.flat())
            const links=evidence.sources.filter(row=>[...refs].some(n=>row.first<=n&&n<=row.last))
              .map(row=>p.sources.find(src=>src.id===row.id).url)
            if(links.length)p.answer+='\n\n'+links.join('\n\n')
          }
        }
        record.evidence=evidence
        record.message='گزارش آماده شد.'
        if(w.days===1)p.files=files
        else{
          for(const [name,text] of Object.entries(files))p.files['day-'+w.day+'-'+name]=text
          p.files['report.txt']=files['report.txt']
        }
        if(p.spec.draftTo){
          if(!draft||w.kind!=='mail'||w.days>1)unavailable()
          p.draft={to:p.spec.draftTo,subject:draft.subject,body:draft.body}
        }
      }
      if(p.background)p.background.streak=0
      if(w.strategy){
        if(!p.callsToday){
          delete w.route
          w.reason=w.reusedChecks?'بررسی‌های ذخیره‌شده رو بدون هزینهٔ مدل دوباره اجرا کردم.':same?'منبع‌ها تغییری نداشتن. نیازی به درخواست تازه نبود.':'مطلبی برای بررسی نبود.'
        }else if(w.strategy==='selective')w.reason=w.reusedChecks?'نسخهٔ اصلاح‌شده آزمون‌های ذخیره‌شده رو گذروند.':
          w.selective?.reason==='agreement'&&!w.selective.reviewed?'هر دو راه روی ورودی‌های تازه به یک جواب رسیدن.':'نتیجه رو جداگانه بررسی کردم.'
        else if(w.route==='single')w.reason='نتیجه با همون روش اول تأیید شد.'
        record.routing={steps:p.callsToday?p.decisions:[],calls:p.callsToday,expert:!!p.usedExpert}
      }
      p.days.push(record)
      delete p.sources
      p.journal={}
      p.steps++
      if(w.days>1)p.files['timeline.txt']=p.days.map(d=>'روز '+d.day+' — '+new Date(d.at).toISOString()+' — '+d.message).join('\n')
      p.resultHash=digest(p.files)
      if(w.day<w.days){
        p.next='wait'
        p.background.wake=w.wake=now()+DAY
        p.background.waits++
        checkpoint(s,'بررسی روز '+w.day+' تموم شد. فردا دوباره بررسی می‌کنم.')
        continue
      }
      if(p.draft){
        p.next='draft'
        checkpoint(s,'پیش‌نویس آمادهٔ بررسیه')
        return propose(s,{name:'project_draft',title:'این پیش‌نویس رو در جیمیل ذخیره کنم؟',args:{hash:digest(p.draft)},
          details:{...p.draft,scope:'فقط پیش‌نویس ذخیره می‌شه. چیزی ارسال نمی‌شه.'}})
      }
      if(w.days>1)p.answer='در '+w.day+' نوبت بررسی کردم. '+w.unchanged+' بار متن‌ها تغییری نداشتن.\n\n'+p.answer
      p.next='done'
    }
    checkpoint(s,'بررسی کامل شد')
    return end(s,p.answer)
  }
  function learned(uid,bot){
    const rows=ctx.store.all(`SELECT t.id,t.input,t.created FROM world_examples e JOIN turns t ON t.id=e.turn AND e.uid=t.uid AND e.bot=t.bot
      WHERE e.uid=? AND e.bot=? AND t.status='done' AND e.domain IN ('node','python') ORDER BY e.rowid DESC`,uid,bot)
    const valid=[],superseded=new Set()
    for(const row of rows){
      const p=state(uid,row.id).project
      if(!trustedSkill(p,row.input))continue
      if(p.skillProof?.previousTurn)superseded.add(p.skillProof.previousTurn)
      const sourceKind=p.world?.kind||'code'
      const schema=extractSchemaSummary(p.data)
      const primaryCode=sourceKind==='code'&&p.skillProof?.primary?Object.values(p.skillProof.primary).join('\n'):''
      const contract=sourceKind==='code'?(p.skillContract||compileTabularContract({text:row.input,schema,rows:extractDatasetRows(p.data),code:primaryCode})):null
      valid.push({
        ...row,
        revision:p.skillProof?.revision||1,
        previousTurn:p.skillProof?.previousTurn||null,
        sourceKind,
        inputFormat:sourceKind==='browser'?'browser':sourceKind==='mail'?'mail':p.skillInputFile==='input.csv'?'csv':'json',
        ...(p.spec?.urls?{urls:p.spec.urls}:{}),
        ...(p.spec?.query?{query:p.spec.query}:{}),
        ...(primaryCode?{code:primaryCode}:{}),
        ...(contract?{contract}:{}),
        schema
      })
    }
    return valid.filter(r=>!superseded.has(r.id)).slice(0,100)
  }

  const stripBoilerplate=text=>typeof text==='string'
    ? text.replace(/\nتابع report\(input\) را برای همهٔ ورودی‌ها پیاده کن\. فقط از آرگومان تابع استفاده کن\.?$/u,'').trim()
    : ''

  function prepareSkillRoutine(uid,bot,{skillTurn,urls,query,notifyOnChange=true,telegram=true}){
    if(!ctx.forge)fail(503,'محیط اجرای مهارت فعال نیست.')
    const old=learnedSource(uid,bot,z.uuid().parse(skillTurn))
    const kind=old.world?.kind||'code'
    if(kind!=='browser'&&kind!=='mail')
      fail(400,'برای پایش خودکار دوره‌ای، یک مهارت وب یا جیمیل انتخاب کن.')
    const cleanTitle=stripBoilerplate(old.savedGoal).slice(0,240)||'پایش خودکار مهارت'
    if(kind==='browser'){
      if(!ctx.screens?.browser?.slotForUser(uid))fail(409,'مرورگر عمومی فعال نیست.')
      const rawUrls=Array.isArray(urls)&&urls.length?urls:old.spec?.urls
      if(!Array.isArray(rawUrls)||!rawUrls.length||rawUrls.length>4)
        fail(400,'بین یک تا چهار نشانی عمومی برای پایش مهارت انتخاب کن.')
      const normalized=[...new Set(rawUrls.map(u=>browserURL(computerURL(String(u).trim()))))]
      return {
        skillTurn,
        kind:'browser',
        title:cleanTitle,
        urls:normalized,
        notifyOnChange:notifyOnChange!==false,
        telegram:telegram!==false,
      }
    }
    const g=ctx.channels?.status(uid)?.gmail
    if(!g?.connected||!g.read||!g.email)fail(400,'اول جیمیل رو با اجازهٔ خواندن وصل کن.')
    const q=(typeof query==='string'&&query.trim()?query.trim():old.spec?.query||'').trim()
    if(!q||q.length>500)fail(400,'عبارت جست‌وجوی جیمیل را مشخص کن.')
    guardComputerText(q)
    return {
      skillTurn,
      kind:'mail',
      title:cleanTitle,
      query:q,
      email:g.email,
      notifyOnChange:notifyOnChange!==false,
      telegram:telegram!==false,
    }
  }

  async function runSkillRoutine(uid,bot,spec){
    if(!ctx.forge)fail(503,'محیط اجرای مهارت فعال نیست.')
    const old=learnedSource(uid,bot,spec.skillTurn)
    const kind=old.world?.kind||'code'
    if(kind!==spec.kind||(kind!=='browser'&&kind!=='mail'))unavailable()
    const sig=AbortSignal.timeout(90000)
    const active=()=>sig.throwIfAborted()
    let sources=[]
    if(kind==='mail'){
      const verifyMail=()=>{
        const g=ctx.channels?.status(uid)?.gmail
        if(!g?.connected||!g.read||g.email!==spec.email)fail(403,'اتصال جیمیل تغییر کرده.')
      }
      verifyMail()
      const hits=await ctx.channels.gmailSearch(uid,{query:spec.query,limit:6})
      active()
      verifyMail()
      if(!hits?.length){
        return {empty:true,resultHash:'empty',title:spec.title,kind}
      }
      for(const {id} of hits.slice(0,5)){
        const mail=await ctx.channels.gmailRead(uid,{id})
        active()
        verifyMail()
        if(mail.truncated||mail.id!==id)fail(422,'متن کامل یکی از ایمیل‌ها در دسترس نبود.')
        guardComputerText(mail.body)
        sources.push({id,title:mail.subject||'',from:mail.from||'',date:mail.date||'',text:mail.body})
      }
    }else{
      if(!ctx.screens?.browser?.slotForUser(uid))fail(409,'مرورگر عمومی فعال نیست.')
      const reader=ctx.screens.browser.isolated()
      let count=0
      try{
        for(const url of spec.urls){
          active()
          let part=await reader.action(uid,{kind:'open',url})
          const final=browserURL(computerURL(part.url))
          if(new URL(final).origin!==new URL(url).origin)fail(422,'نشانی صفحه عوض شد.')
          const source={id:'page-'+(sources.length+1),url:final,title:part.title||'',text:''}
          for(;;){
            active()
            if(part.url!==final)unavailable()
            if((count+=part.text.length)>24000)fail(413,'متن صفحه‌ها از ۲۴ هزار نویسه بیشتر شد.')
            source.text+=part.text
            if(!part.nextOffset)break
            part=await reader.action(uid,{kind:'read',url:final,offset:part.nextOffset})
          }
          sources.push(source)
        }
      }finally{await reader.close()}
    }
    const data=buildSourcePayload(kind,sources)
    const codeTarget=codeSpec({files:old.spec.files})
    const result=await executeSkill({
      spec:codeTarget,
      goal:old.savedGoal,
      old,
      data,
      forge:job=>ctx.forge(job,sig),
      signal:sig,
      active,
      progress(){},
      ask:()=>fail(422,'اجرای زمان‌بندی‌شدهٔ مهارت بدون مدل انجام می‌شود.'),
    })
    const resultText=result.files['result.json']
    return {
      empty:false,
      kind,
      title:spec.title,
      resultHash:digest(resultText),
      resultText,
      csvText:result.files['result.csv']||null,
      checks:result.checks,
      regressions:result.plan.cases.length,
    }
  }

  return {initial,begin,work,remembered,remember,learned,prepareSkillRoutine,runSkillRoutine}
}
