import {createRepoJobs,repoIntent} from './repo-jobs.mjs'
import {createDevWorkspace} from './dev/index.mjs'
import {createDevHttpRouter} from './dev/http/router.mjs'
import {createManagerWorkspace} from './manager/index.mjs'
import {createManagerHttpRouter} from './manager/http/router.mjs'
import {createCreatorWorkspace} from './creator/index.mjs'
import {createCreatorHttpRouter} from './creator/http/router.mjs'
import {createDailyPersona} from './daily/index.mjs'
import {createDailyHttpRouter} from './daily/http/router.mjs'
import {createIntelligenceFlagController} from './intelligence/flags.mjs'
import {createLearnedPatternRegistry} from './learned.mjs'
import {createLinkedInRetry} from './linkedin.mjs'
import {createOutreach} from './outreach.mjs'
import {createCloudCoding} from './cloud-coding.mjs'
import {createDocuments} from './documents.mjs'
import {unsentEmail} from '../channels/gmail.mjs'
import {createApplications} from './applications.mjs'
import {createWatches} from './watch.mjs'
import {createForge} from './forge.mjs'
import {installedReview} from './review-client.mjs'
import {createCoding} from './coding.mjs'
import {createWhatsApp} from '../channels/whatsapp.mjs'
import {createSites} from './sites.mjs'
import {createStack,archive} from './stack/service.mjs'
import {createExperience} from './experience.mjs'
import {createEffectsLedger} from './effects.mjs'
import {createTrust} from './trust.mjs'
import {summarizePilotTelemetry} from './pilot-telemetry.mjs'
import {createPreferences} from './preferences.mjs'
import {createThreads} from './threads.mjs'
import {createReminders} from './reminders.mjs'
import {createArtifacts} from './artifacts.mjs'
import {createBot,updateBot} from './bots.mjs'
import http from 'node:http'
import {randomUUID} from 'node:crypto'
import {readFile} from 'node:fs/promises'
import {existsSync} from 'node:fs'
import {extname} from 'node:path'
import {z} from 'zod'
import {fail,openStore} from './store.mjs'
import {createBudget} from './budget.mjs'
import {MemoryGraph} from '../memory/index.mjs'
import {createDeviceBridge} from '../devices/server.mjs'
import {createChannelSetup} from './channel-setup.mjs'
import {skills} from '../skills/index.mjs'
import {createRoutines} from './routines.mjs'
import {createMcp} from './mcp.mjs'
import {createOpenApi} from './openapi.mjs'
import {createLocalApps} from './local-apps.mjs'
import {searchConnections} from './registry.mjs'
import {createAgent} from './agent.mjs'
import {createHandoff} from './handoff.mjs'
import {createSlack} from './slack.mjs'
import {memoryView,saveMemory} from './memory.mjs'
import {rakazo} from './providers.mjs'
import {importGrok} from './grok-import.mjs'
import {createPlaybooks} from './playbooks.mjs'
import {createScreens} from './screens.mjs'

const field=max=>z.string().trim().min(1).max(max)
const credentials=z.object({name:field(42).regex(/^[\p{L}\p{M}\p{N}_.@ -]+$/u),password:z.string().min(10).max(256),code:z.string().max(100).optional()})
const apiKey=field(512).regex(/^[\x21-\x7e]{12,}$/)
const creditAmount=z.number().finite().nonnegative().max(Number.MAX_SAFE_INTEGER)
const credits=z.object({data:z.object({total_credits:creditAmount,total_usage:creditAmount})})
const mime={'.webmanifest':'application/manifest+json','.png':'image/png','.webp':'image/webp','.html':'text/html; charset=utf-8','.js':'text/javascript','.css':'text/css','.woff2':'font/woff2','.svg':'image/svg+xml','.zip':'application/zip'}
async function bodyOf(req,limitBytes=98304){
  if(req.headers['content-type']?.split(';')[0]!=='application/json')fail(415,'نوع پیام معتبر نیست.')
  const chunks=[]
  let total=0
  for await (const chunk of req){
    if((total+=chunk.length)>limitBytes)fail(413,'پیام خیلی طولانیه.')
    chunks.push(chunk)
  }
  try{return z.record(z.string(),z.unknown()).parse(JSON.parse(Buffer.concat(chunks).toString()))}
  catch{fail(400,'درخواست معتبر نیست.')}
}

export function createApp(env=process.env,opts={}){
  const origin=new URL(env.BASE_URL||'http://127.0.0.1:8787')
  const baseUrl=origin.origin
  const local=['127.0.0.1','localhost'].includes(origin.hostname)&&(!env.HOST || ['127.0.0.1','localhost'].includes(env.HOST))
  if(!local && origin.protocol!=='https:')throw Error('Set an HTTPS BASE_URL for remote access.')
  const cookie=local?'hamrah':'__Host-hamrah'
  const store=openStore(env.DATA_DIR||'.data',env)
  const {db,read,put,all,run,get}=store
  const memory=new MemoryGraph(db)
  const devices=createDeviceBridge(store)
  const artifacts=createArtifacts(store)
  const playbooks=createPlaybooks(store)
  const screens=createScreens(store,devices,{env,fetch:opts.fetch})
  const setup=createChannelSetup(store,{env,baseUrl,fetch:opts.fetch})
  const channels=setup.channels
  const budget=createBudget(db,{env})
  const rakazoUrl=env.RAKAZO_URL
  const remote=createMcp(store,{env,baseUrl,fetch:opts.fetch,publicFetch:opts.publicFetch,oauthFetch:opts.oauthFetch})
  const rest=createOpenApi(store,{env,asset:opts.openApiAsset})
  const service=(uid,id)=>id?.startsWith('rest-')&&!remote.list(uid).some(s=>s.id===id)?rest:remote
  const mcp={...remote,
    list:uid=>remote.list(uid).concat(rest.list(uid)),
    describe:uid=>remote.describe(uid).concat(rest.describe(uid)),
    call:(uid,args)=>service(uid,args.server).call(uid,args),
    disconnect:(uid,id)=>service(uid,id).disconnect(uid,id)
  }
  const reminders=createReminders(store)
  const slack=createSlack({store,fetch:opts.fetch})
  const preferences=createPreferences(store,memory)
  const threads=createThreads(store)
  const effects=createEffectsLedger(store,{...(opts.now?{now:opts.now}:{})})
  const intelligenceFlags=createIntelligenceFlagController(store,{env,opts,...(opts.now?{now:opts.now}:{})})
  const allowTestInjection=opts.allowTestInjection===false||env.ALLOW_TEST_INJECTION==='0'
    ?false
    :(opts.allowTestInjection===true||env.ALLOW_TEST_INJECTION==='1'||Boolean(process.env.NODE_TEST_CONTEXT))
  const ctx={store,reminders,artifacts,memory,devices,channels,slack,budget,env,baseUrl,rakazoUrl,mcp,screens,reviewCode:installedReview(),
    preferences,experience:createExperience(store),learnedPatterns:createLearnedPatternRegistry(store),effects,intelligenceFlags,allowTestInjection,trust:createTrust(store),sites:createSites(store,{baseUrl}),stack:createStack(store,{baseUrl,path:env.STACK_DIR}),forge:createForge(env.FORGE_SOCKET),...opts}
  ctx.linkedinRetry=createLinkedInRetry(store,screens.computer)
  const documents=ctx.documents=createDocuments(store)
  const outreach=ctx.outreach=createOutreach(store)
  const applications=ctx.applications=createApplications(ctx)
  const cloudCoding=ctx.cloudCoding=createCloudCoding(ctx)
  const coding=ctx.coding=createCoding(ctx)
  const localApps=ctx.localApps=createLocalApps(ctx)
  const repos=ctx.repos=createRepoJobs(ctx)
  const stopCoding=cloudCoding.start()
  const whatsapp=createWhatsApp(store,coding.receive)
  const agent=createAgent(ctx)
  const handoff=createHandoff(store,agent)
  agent.recover()
  const dev=ctx.dev=createDevWorkspace(ctx)
  const devHttp=createDevHttpRouter(ctx)
  if(opts.managerFetch)ctx.managerFetch=opts.managerFetch
  if(opts.managerLlmExtractor)ctx.managerLlmExtractor=opts.managerLlmExtractor
  if(opts.managerAllowLocalUrls)ctx.managerAllowLocalUrls=opts.managerAllowLocalUrls
  if(opts.now)ctx.managerNow=opts.now
  const manager=ctx.manager=createManagerWorkspace(ctx)
  const managerHttp=createManagerHttpRouter(ctx)
  if(opts.creatorLlmExtractor)ctx.creatorLlmExtractor=opts.creatorLlmExtractor
  if(opts.now)ctx.creatorNow=opts.now
  const creator=ctx.creator=createCreatorWorkspace(ctx)
  const creatorHttp=createCreatorHttpRouter(ctx)
  if(opts.dailyPublicFetch)ctx.dailyPublicFetch=opts.dailyPublicFetch
  if(opts.dailyResolveIps)ctx.dailyResolveIps=opts.dailyResolveIps
  if(opts.now)ctx.dailyNow=opts.now
  const daily=ctx.daily=createDailyPersona(ctx)
  const dailyHttp=createDailyHttpRouter(ctx)
  const stopDailyMonitors=daily.startMonitorDaemon()
  const routines=createRoutines(store,agent,{channels:ctx.channels,effects:ctx.effects,...(opts.now?{now:opts.now}:{})})
  ctx.routines=routines
  const watches=createWatches(store,{read:opts.readPage,...(opts.now?{now:opts.now}:{})})
  const stopWatches=watches.start()
  const stopReminders=reminders.start()
  const stopRoutines=routines.start()
  const stop=setup.start((uid,text,messageId)=>{
    if(!/^\/bug(?:\s|$)/i.test(text))return agent.telegram(uid,text)
    if(!messageId)return 'شمارهٔ پیام پیدا نشد.'
    const result=coding.receive(uid,'telegram',messageId,text.slice(4).trim())
    return result.status==='queued'?'گزارش باگ در صف کدنویسی ثبت شد.':'گزارش باگ ثبت شد. در «کارهای کدنویسی» بررسیش کن.'
  })
  const counts=new Map()
  function limit(key,n){
    const value=(counts.get(key)||0)+1
    counts.set(key,value)
    if(value>n)fail(429,'کمی صبر کن و دوباره امتحان کن.')
  }
  const timer=setInterval(()=>{counts.clear();agent.expire();ctx.stack?.cleanup?.().catch(()=>{})},60000).unref()
  async function handle(req,res){
    res.setHeader('Cache-Control','private, no-store')
    res.setHeader('X-Content-Type-Options','nosniff')
    res.setHeader('Referrer-Policy','no-referrer')
    res.setHeader('Content-Security-Policy',"default-src 'self'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'; form-action 'self'; img-src 'self' data: blob:; media-src 'self' data: blob:; frame-src 'self' https://app.inobot.example:8443/hamrah-view/")
    res.setHeader('Content-Type','application/json; charset=utf-8')
    const {pathname:path,searchParams:q}=new URL(req.url,baseUrl)
    const route=req.method+' '+path
    const post=req.method==='POST'
    if(req.headers.host!==origin.host)fail(403,'دامنه معتبر نیست.')
    if(path.startsWith('/hooks/whatsapp/'))return whatsapp.handle(req,res,path,q)
    if(ctx.stack&&path.startsWith('/a/'))return ctx.stack.serve(req,res,path)
    if(ctx.sites.serve(req,res,path))return
    if(route==='GET /health')return {ok:true}
    if(!path.startsWith('/api/')){
      const file=path==='/'?'/index.html':path
      const type=mime[extname(file)]
      if(!['GET','HEAD'].includes(req.method)||!/^\/[\w.-]+$/.test(file)||!type)fail(404,'پیدا نشد.')
      const data=await readFile(new URL('../dist'+file,import.meta.url)).catch(()=>fail(404,'پیدا نشد.'))
      res.setHeader('Content-Type',type)
      res.setHeader('Content-Length',data.byteLength)
      res.end(req.method==='HEAD'?undefined:data)
      return
    }
    const stream=route==='POST /api/devices/screen'
    const worker=['POST /api/devices/coding/claim','POST /api/devices/coding/step','POST /api/devices/coding/presence'].includes(route)
    const deviceOnly=stream||worker||['POST /api/devices/pair','POST /api/devices/poll','POST /api/devices/result'].includes(route)
    if((post||req.method==='PATCH')&&!deviceOnly&&req.headers.origin!==baseUrl)fail(403,'از داخل برنامه دوباره تلاش کن.')
    if(stream&&!req.headers.authorization)fail(401,'اتصال معتبر نیست.')
    const body=post&&!['POST /api/computer/transfers','POST /api/documents/upload','POST /api/repo/upload'].includes(route)?
      await bodyOf(req,stream?1200000:['POST /api/documents/create','POST /api/chat'].includes(route)?220000:98304):{}
    const ip=req.socket.remoteAddress
    if(deviceOnly){
      const bearer=req.headers.authorization?.match(/^Bearer ([A-Za-z0-9_-]+)$/)?.[1]
      if(worker){
        const device=devices.authenticate(bearer)
        limit('coding/'+device,100)
        if(path.endsWith('/presence'))return localApps.receive(device,body)
        return path.endsWith('/claim')?coding.claim(device,body):coding.step(device,body)
      }
      if(stream)return screens.heartbeat(bearer,body)
      if(path.endsWith('/pair')){limit('pair'+ip,40);return devices.pair(body)}
      if(path.endsWith('/poll'))return devices.poll(bearer)
      return devices.complete(bearer,body)
    }
    const id=req.headers.cookie?.split(/;\s*/).find(c=>c.startsWith(cookie+'='))?.slice(cookie.length+1)
    const user=store.identify(id)
    function setSession(value){
      res.setHeader('Set-Cookie',cookie+'='+value+'; Path=/; HttpOnly; SameSite=Lax; Max-Age='+(value?1209600:0)+(local?'':'; Secure'))
    }
    if(['POST /api/register','POST /api/login'].includes(route)){
      limit('login'+ip,20)
      const {name,password,code}=credentials.parse(body)
      const uid=path.endsWith('login')?await store.login(name,password):await store.register(name,password,code,local)
      if(path.endsWith('register')&&body.learnPreferences===true)preferences.enable(uid,true)
      setSession(store.session(uid))
      return {ok:true}
    }
    if(route==='GET /api/connections/oauth/client.json')return mcp.oauthMetadata()
    if(route==='GET /api/connections/oauth/callback'){
      res.setHeader('Content-Type','text/plain; charset=utf-8')
      try{
        limit('oauth-callback/'+ip,40)
        res.end(await mcp.oauthCallback(q,user?.id))
      }catch{
        res.statusCode=400
        res.end('ورود کامل نشد. از داخل همراه دوباره شروع کن.')
      }
      return
    }
    if(route==='GET /api/me'&&!user)return {user:null,first:local&&store.first()&&!store.reserved()}
    if(req.method==='GET'&&path.startsWith('/api/creator/shared/'))return creatorHttp.handle(req,res,{uid:user?.id||null,path,q,body})
    if(!user){
      if(path.startsWith('/api/dev/v1/')){
        res.statusCode=401
        res.end(JSON.stringify({code:'auth_required',request_id:randomUUID(),error:'لطفاً دوباره وارد شو.',message:'لطفاً دوباره وارد شو.',retryable:false,next_action:'login'}))
        return
      }
      fail(401,'لطفاً دوباره وارد شو.')
    }
    const uid=user.id
    if(post)limit(route==='POST /api/screen/input'?'manual/'+uid:uid,route==='POST /api/screen/input'?240:90)
    if(path.startsWith('/api/dev/v1/'))return devHttp.handle(req,res,{uid,path,q,body})
    if(path.startsWith('/api/manager/'))return managerHttp.handle(req,res,{uid,path,q,body})
    if(path.startsWith('/api/creator/'))return creatorHttp.handle(req,res,{uid,path,q,body})
    if(path.startsWith('/api/daily/'))return dailyHttp.handle(req,res,{uid,path,q,body})
    if(route==='GET /api/intelligence/status')return {
      ...intelligenceFlags.resolveForAccount(uid),
      shadowLogsCount:intelligenceFlags.listShadowLogs(uid,20).length,
    }
    if(route==='POST /api/intelligence/mode'){
      if(!store.manages(uid))fail(403,'فقط مدیر فضا می‌تونه حالت هوشمندی رو تغییر بده.')
      return intelligenceFlags.configureByAdmin(body)
    }
    const bots=()=>all(`SELECT b.id,b.name,b.role,b.instructions,t.created,t.status,
        substr(CASE WHEN t.output!='' THEN t.output ELSE t.input END,1,100) AS preview
        FROM bots b LEFT JOIN turns t ON t.id=(SELECT id FROM turns WHERE uid=b.uid AND bot=b.id AND thread='' ORDER BY (status IN ('running','waiting','remote')) DESC,created DESC,rowid DESC LIMIT 1)
        WHERE b.uid=? ORDER BY b.rowid`,uid)
    if(route==='GET /api/install/mac'){
      const bytes=await readFile(new URL('../dist/Hamrah.dmg',import.meta.url)).catch(()=>fail(404,'نسخهٔ مک موجود نیست.'))
      res.setHeader('Content-Type','application/octet-stream')
      res.setHeader('Content-Disposition','attachment; filename="Hamrah.dmg"')
      res.end(bytes)
      return
    }
    if(route==='POST /api/applications/eml'){
      limit('applications/eml/'+uid,10)
      const {pdfId,...fields}=body
      const pdf=pdfId===undefined?undefined:documents.file(uid,z.uuid().parse(pdfId))
      const bytes=unsentEmail(fields,pdf)
      res.setHeader('Content-Type','message/rfc822')
      res.setHeader('Content-Disposition','attachment; filename="Hamrah-letter.eml"')
      res.end(bytes)
      return
    }
    if(route==='POST /api/linkedin/resume'){
      const {turn,query}=z.strictObject({turn:z.uuid(),query:z.string().min(2).max(150)}).parse(body)
      limit('linkedin/resume/'+uid,6)
      return ctx.linkedinRetry.retry(uid,turn,query)
    }
    if(route==='GET /api/applications')return applications.get(uid)
    if(post&&path.startsWith('/api/applications/')){
      const op=path.slice('/api/applications/'.length)
      if(!['profile','save','search','alerts','prepare','review','send','scan','fill'].includes(op))fail(404,'پیدا نشد.')
      if(['prepare','alerts','review','send'].includes(op))limit('applications/'+op+'/'+uid,10)
      return applications[op](uid,body)
    }
    switch(route){
      case 'GET /api/documents':return {files:documents.list(uid)}
      case 'GET /api/documents/download':return documents.download(uid,q.get('id'),res)
      case 'GET /api/documents/text':return documents.text(uid,q.get('id'))
      case 'POST /api/documents/upload':return documents.upload(uid,req,q)
      case 'POST /api/documents/create':return documents.create(uid,body)
      case 'POST /api/documents/combine':return documents.combine(uid,body)
      case 'POST /api/documents/rank':limit('rank/'+uid,10);return documents.rank(uid,body)
      case 'POST /api/documents/delete':return documents.remove(uid,body)
      case 'GET /api/antigravity':return cloudCoding.connect(uid,{op:'status'})
      case 'POST /api/antigravity':
        limit('agy/'+uid,15)
        return cloudCoding.connect(uid,body)
      case 'GET /api/antigravity/result':return cloudCoding.download(uid,q.get('id'),res)
      case 'GET /api/coding':return {...coding.status(uid),whatsapp:whatsapp.status(uid)}
      case 'POST /api/coding/add':return coding.receive(uid,'chat',randomUUID(),body.text)
      case 'POST /api/coding/route':return coding.configure(uid,body)
      case 'POST /api/coding/ticket':return coding.ticket(uid,body)
      case 'POST /api/coding/whatsapp':
        if(body.disconnect===true){whatsapp.disconnect(uid);break}
        return whatsapp.configure(uid,body)
      case 'GET /api/computer/transfers':
      case 'POST /api/computer/transfers':return screens.computer.transfers(uid,req,res,q)
      case 'GET /api/me':{
        const model=read(uid,'model'),remote=read(uid,'rakazo')
        return {user,repos:repos.enabled,macInstaller:existsSync(new URL('../dist/Hamrah.dmg',import.meta.url)),projects:!!ctx.forge,fullstack:!!(ctx.forge&&ctx.stack),serverModel:!!env.LOCAL_MODEL,owner:!!read(uid,'owner'),admin:store.manages(uid),seats:store.manages(uid)?store.seats():undefined,antigravityReview:!!(ctx.reviewCode&&ctx.forge&&read(uid,'owner')),bots:bots(),devices:devices.list(uid),...channels.status(uid),
          screens:screens.status(uid),skills:skills.map(({id,title})=>({id,title})),
          services:mcp.list(uid).map(({id,connected,tools,publicUrl})=>({id,connected,tools,publicUrl})),
          budget:(read('_','pool')||env.OPENROUTER_API_KEY)?budget.summary(uid):null,
          model:model?{provider:model.provider,model:model.model}:null,
          rakazo:{configured:!!rakazoUrl,url:rakazoUrl,connected:!!remote,bot:remote?.bot,bots:remote?.bots||[]},
          active:all("SELECT bot,status FROM turns WHERE uid=? AND status IN ('waiting','running','remote')",uid)}
      }
      case 'POST /api/grok-import':limit('grok-import/'+uid,10);return importGrok({store,memory,playbooks},uid,body)
      case 'GET /api/playbooks':return {items:playbooks.list(uid)}
      case 'POST /api/playbooks':return playbooks.save(uid,body)
      case 'POST /api/playbooks/remove':playbooks.remove(uid,z.uuid().parse(body.id));break
      case 'POST /api/logout':
        await screens.browser.stop(uid)
        for(const s of screens.status(uid).sharing)screens.stop(uid,s.id)
        ctx.daily?.onSessionLogout?.(uid)
        preferences.purgeDerivedState?.(uid,{reason:'logout'})
        store.logout(id);setSession('');break
      case 'GET /api/screen':{
        if(req.headers['sec-fetch-site']&&!['same-origin','none'].includes(req.headers['sec-fetch-site']))fail(403,'دسترسی ندارید.')
        limit('frames/'+uid,300)
        const frame=await screens.frame(uid,field(60).parse(q.get('target')))
        res.setHeader('Cross-Origin-Resource-Policy','same-origin')
        if(!frame){res.writeHead(204);res.end();return}
        res.setHeader('Content-Type','image/jpeg')
        res.end(frame)
        return
      }
      case 'POST /api/computer':return screens.computer.control(uid,body)
      case 'POST /api/browser':{
        limit('browse/'+uid,24)
        const command=z.discriminatedUnion('kind',[
          z.strictObject({kind:z.literal('open'),url:field(2048)}),
          z.strictObject({kind:z.enum(['close','back','reload'])})
        ]).parse(body)
        if(command.kind==='close')await screens.browser.stop(uid)
        else await screens.browser.action(uid,command)
        return screens.browser.status(uid)
      }
      case 'POST /api/screen/input':
        await screens.input(uid,field(60).parse(body.target),body.action)
        break
      case 'GET /api/screen/document':{
        if(req.headers['sec-fetch-site']&&!['same-origin','none'].includes(req.headers['sec-fetch-site']))fail(403,'دسترسی ندارید.')
        const doc=await screens.cloud(uid,{kind:'inspect'})
        const filename=typeof doc.title==='string'&&/^[\p{L}\p{M}\p{N} _.-]{1,100}\.(?:txt|csv|json|md|log)$/u.test(doc.title)?doc.title:'Hamrah.txt'
        res.setHeader('Content-Type','text/plain; charset=utf-8')
        res.setHeader('Content-Disposition',"attachment; filename=Hamrah.txt; filename*=UTF-8''"+encodeURIComponent(filename))
        res.end(String(doc.text||''))
        return
      }
      case 'POST /api/screen/stop':screens.stop(uid,z.uuid().parse(body.target));break
      case 'POST /api/invite':
        if(!store.manages(uid))fail(403,'فقط مدیر فضا می‌تونه دعوت کنه.')
        if(get('SELECT count(*) AS n FROM accounts').n>=Number(env.MAX_USERS||3))fail(409,'ظرفیت این فضا پر شده.')
        if(store.reserved()){
          const {role}=z.strictObject({role:z.enum(['admin','member'])}).parse(body)
          return {url:baseUrl+'/#invite='+store.renewSeat(uid,role).code}
        }
        return {url:baseUrl+'/#invite='+store.invite()}
      case 'POST /api/bots':return createBot(store,uid,body)
      case 'POST /api/bots/edit':agent.expire();return updateBot(store,uid,body)
      case 'GET /api/watches':return {items:watches.list(uid,field(60).parse(q.get('bot')))}
      case 'POST /api/watches':return watches.add(uid,body)
      case 'POST /api/watches/check':return watches.check(uid,body)
      case 'POST /api/watches/remove':return watches.remove(uid,body)
      case 'GET /api/reminders':return {items:reminders.list(uid,field(60).parse(q.get('bot')))}
      case 'POST /api/reminders':return reminders.add(uid,z.strictObject({bot:field(60),input:field(2000),at:z.number().int()}).parse(body))
      case 'POST /api/reminders/remove':reminders.remove(uid,z.uuid().parse(body.id));break
      case 'GET /api/routines':return {items:routines.list(uid,field(60).parse(q.get('bot')))}
      case 'POST /api/routines':return routines.add(uid,body)
      case 'POST /api/routines/run':limit('routine-run/'+uid,20);return await routines.runNow(uid,z.uuid().parse(body.id))
      case 'POST /api/routines/remove':routines.remove(uid,z.uuid().parse(body.id));break
      case 'GET /api/artifacts':return {items:artifacts.list(uid,q.get('turn'))}
      case 'GET /api/artifacts/file':return artifacts.file(uid,q.get('id'))
      case 'GET /api/artifacts/download':return artifacts.download(uid,q.get('id'),res)
      case 'GET /api/threads':return {items:threads.list(uid,field(60).parse(q.get('bot')))}
      case 'POST /api/threads':{
        threads.switchTo(uid,field(60).parse(body.bot),z.uuid().nullable().parse(body.thread))
        break
      }
      case 'POST /api/repo/upload':return repos.upload(uid,req)
      case 'POST /api/repo/control':return repos.control(uid,z.strictObject({turn:z.uuid(),op:z.enum(['approve','pause','resume','cancel','extend'])}).parse(body))
      case 'GET /api/repo/download':{
        const file=repos.download(uid,z.uuid().parse(q.get('turn')))
        res.setHeader('Content-Type','application/gzip')
        res.setHeader('Content-Disposition','attachment; filename="repository.tar.gz"')
        res.end(file)
        return
      }
      case 'GET /api/history':{
        const turns=repos.attach(uid,documents.attach(uid,agent.history(uid,field(60).parse(q.get('bot')))))
        return {turns:agent.projects.attach(uid,handoff.attach(uid,budget.attach(uid,artifacts.attach(uid,outreach.attach(uid,coding.attach(uid,turns))))))}
      }
      case 'GET /api/projects':{
        const projects=all(`SELECT t.id,t.status,t.created,b.name AS bot,substr(t.input,1,100) AS request
          FROM turns t JOIN projects p ON t.id=p.id AND p.uid=t.uid JOIN bots b ON b.uid=t.uid AND b.id=t.bot
          WHERE t.uid=? ORDER BY t.created DESC,t.rowid DESC`,uid)
        const demos=store.manages(uid)?ctx.sites.list('public-demo').map(({turn,url})=>({turn,url})):[]
        if(ctx.stack&&store.manages(uid))demos.push(...ctx.stack.list('public-demo'))
        return {projects,demos}
      }
      case 'GET /api/project':{
        const row=get('SELECT id,status,input FROM turns WHERE uid=? AND id=?',uid,z.uuid().parse(q.get('turn')))
        const item=row&&agent.projects.attach(uid,[row])[0]
        if(!item?.project)fail(404,'این پروژه پیدا نشد.')
        return item
      }
      case 'POST /api/project/remove-demo':{
        const demo=z.uuid().parse(body.turn)
        if(!store.manages(uid)||(!ctx.sites.remove('public-demo',demo)&&!await ctx.stack?.stop('public-demo',demo)))fail(404,'این برنامه پیدا نشد.')
        break
      }
      case 'GET /api/project/bundle':
      case 'GET /api/project/image':{
        const p=agent.projects.state(uid,z.uuid().parse(q.get('turn'))).project
        if(p.kind!=='stack'||!p.preview||!p.screenshot)fail(404,'برنامه آماده نیست.')
        const image=route.endsWith('/image')
        res.setHeader('Content-Security-Policy',"sandbox; default-src 'none'")
        res.setHeader('Cross-Origin-Resource-Policy','same-origin')
        res.setHeader('Content-Type',image?'image/jpeg':'application/gzip')
        if(!image)res.setHeader('Content-Disposition','attachment; filename="project.tar.gz"')
        res.end(image?Buffer.from(p.screenshot,'base64'):p.bundle?Buffer.from(p.bundle,'base64'):archive(p.files,p.build))
        return
      }
      case 'GET /api/project/file':{
        const name=field(180).parse(q.get('name'))
        const text=agent.projects.source(uid,z.uuid().parse(q.get('turn')),name)
        res.setHeader('Content-Security-Policy',"sandbox; default-src 'none'")
        res.setHeader('Content-Type','application/octet-stream')
        res.setHeader('Content-Disposition',"attachment; filename*=UTF-8''"+encodeURIComponent(name.split('/').at(-1)))
        res.end(text)
        return
      }
      case 'GET /api/coding/website':
      case 'GET /api/project/preview':{
        const html=path==='/api/coding/website'?coding.website(uid,z.uuid().parse(q.get('id'))):agent.projects.source(uid,z.uuid().parse(q.get('turn')),'index.html',true)
        if(path==='/api/coding/website'&&q.get('download')==='1')res.setHeader('Content-Disposition','attachment; filename="index.html"')
        res.setHeader('Content-Security-Policy',"sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; script-src-attr 'none'; style-src 'unsafe-inline'; img-src data:; connect-src 'none'; frame-src 'none'; worker-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'")
        res.setHeader('Content-Type','text/html; charset=utf-8')
        res.setHeader('Cross-Origin-Resource-Policy','same-origin')
        res.end(html)
        return
      }
      case 'GET /api/learned':return {items:agent.projects.learned(uid,field(60).parse(q.get('bot')))}
      case 'POST /api/learned/examples':limit('learned-draft/'+uid,15);return await agent.draftExamples(uid,body)
      case 'POST /api/project/remember':return agent.projects.remember(uid,z.uuid().parse(body.turn),z.boolean().parse(body.enabled))
      case 'POST /api/project/unpublish':await agent.projects.unpublish(uid,z.uuid().parse(body.turn));break
      case 'POST /api/project/resume':return {id:agent.resume(uid,z.uuid().parse(body.turn)).id}
      case 'POST /api/experience':return ctx.experience.enable(uid,z.boolean().parse(body.enabled))
      case 'POST /api/experience/clear':return ctx.experience.clear(uid)
      case 'POST /api/experience/pattern':return ctx.learnedPatterns.updatePattern(uid,field(80).parse(body.id),{
        title:typeof body.title==='string'?body.title:undefined,
        disabled:typeof body.disabled==='boolean'?body.disabled:undefined,
        delete:body.delete===true,
      })
      case 'GET /api/trust':return ctx.trust.status(uid)
      case 'POST /api/trust':return ctx.trust.configure(uid,body)
      case 'GET /api/pilot/telemetry':{
        if(!store.manages(uid))fail(403,'فقط مدیر فضا می‌تواند گزارش مصرف کلی پایلوت را ببیند.')
        const month=q.get('month')||undefined
        return summarizePilotTelemetry(store,{month})
      }
      case 'POST /api/preferences':return preferences.enable(uid,z.boolean().parse(body.enabled))
      case 'POST /api/handoff':return handoff.start(uid,body)
      case 'POST /api/clear':{
        const bot=field(60).parse(body.bot)
        if(get("SELECT 1 FROM turns WHERE uid=? AND bot=? AND status IN ('running','waiting','remote','replying')",uid,bot))fail(409,'اول کار جاری رو متوقف کن.')
        if([...ctx.sites.list(uid),...(ctx.stack?.list(uid)||[])].some(entry=>get("SELECT 1 FROM turns WHERE uid=? AND id=? AND bot=? AND thread=''",uid,entry.turn,bot)))fail(409,'قبل از حذف پیام‌ها، انتشار برنامه‌های این گفت‌وگو رو لغو کن.')
        run("DELETE FROM turns WHERE uid=? AND bot=? AND thread=''",uid,bot)
        break
      }
      case 'GET /api/chat/tools':return {groups:agent.inventory(uid,field(60).parse(q.get('bot')))}
      case 'POST /api/chat':{
        const {bot,input,careful,onServer,screen}=z.object({bot:field(60),input:field(16000),careful:z.boolean().optional(),onServer:z.boolean().optional(),screen:z.union([z.literal('cloud'),z.literal('computer'),z.literal('browser'),z.literal('rakazo'),z.uuid()]).optional()}).parse(body)
        const mode=z.enum(['terminal','web','stack','parallel','parallelFresh','world','team']).optional().parse(body.project)
        const docs=z.array(z.uuid()).min(1).max(25).optional().parse(body.documentIds)
        if(docs&&(body.alongside||mode||screen))fail(400,'فایل‌های انتخابی رو در چت عادی بفرست.')
        const groups=z.array(z.string().min(1).max(40)).max(12).optional().parse(body.toolGroups)
        if(groups?.length&&(body.alongside||mode||screen))fail(400,'ابزارها رو در گفت‌وگوی عادی انتخاب کن.')
        const revision=z.uuid().optional().parse(body.revision)
        if(['world','team'].includes(mode)&&(revision||body.alongside))fail(400,'این بررسی رو در یک پیام تازه شروع کن.')
        if(revision&&(!mode||body.alongside))fail(400,'برای تغییر پروژه، نسخهٔ قبلی رو انتخاب کن.')
        if(mode&&screen&&screen!=='computer')fail(400,'پروژه رو از گفت‌وگوی عادی یا کامپیوتر شخصی شروع کن.')
        if(repoIntent(input)&&dev.parseDeveloperIntent({text:input}).kind!=='critique_or_question'){
          if(mode||screen||body.alongside||docs||groups?.length)fail(400,'درخواست مخزن رو از چت عادی بفرست.')
          return repos.start(uid,bot,input)
        }
        if(body.alongside)return {id:agent.reply(uid,bot,input,z.uuid().parse(body.alongside),onServer)}
        const creatorAssets=z.array(z.string().min(3).max(80)).max(25).optional().parse(body.assetIds)
        const creatorOpts={
          assetIds:creatorAssets||[],
          brandId:typeof body.brandId==='string'?body.brandId.slice(0,80):null,
          campaignId:typeof body.campaignId==='string'?body.campaignId.slice(0,80):null,
          clientRequestId:typeof body.clientRequestId==='string'?body.clientRequestId.slice(0,120):null,
          inputModality:body.inputModality==='voice'?'voice':'text',
          // T010: Never accept test/demo/world/fixture injection from untrusted production HTTP bodies!
          dailyContext:allowTestInjection&&body.dailyContext&&typeof body.dailyContext==='object'?body.dailyContext:null,
          dailyCaseId:typeof body.dailyCaseId==='string'?body.dailyCaseId.slice(0,80):null,
        }
        const started=agent.start(uid,bot,input,careful,onServer,null,screen,mode,true,revision,['world','team'].includes(mode)?body.workflow:undefined,groups,docs,creatorOpts)
        if(started.managerReady)await started.managerReady
        if(started.creatorReady)await started.creatorReady
        if(started.dailyReady)await started.dailyReady
        return {id:started.id,...(started.managerMeta||{}),...(started.creatorMeta||{}),...(started.dailyMeta||{})}
      }
      case 'POST /api/steer':{
        const {bot,id,input}=z.strictObject({bot:field(60),id:z.uuid(),input:field(2000)}).parse(body)
        return agent.steer(uid,bot,id,input)
      }
      case 'POST /api/decide':agent.decide(uid,z.uuid().parse(body.id),z.uuid().parse(body.nonce),z.boolean().parse(body.allow),z.boolean().optional().parse(body.inside),z.boolean().optional().parse(body.background),body.trustGrant);break
      case 'POST /api/cancel':agent.cancel(uid,z.uuid().parse(body.id));break
      case 'GET /api/memory':return memoryView(ctx,uid,q)
      case 'POST /api/memory':return saveMemory(ctx,uid,body)
      case 'POST /api/memory/edit':return saveMemory(ctx,uid,body,true)
      case 'POST /api/memory/forget':{
        const forgetId=z.uuid().parse(body.id)
        const priorFact=memory.get(uid,forgetId)
        memory.forget(uid,forgetId)
        ctx.daily?.onMemoryForgotten?.(uid,priorFact)
        preferences.purgeDerivedState?.(uid,{reason:'memory_forget',forgottenFactId:forgetId})
        break
      }
      case 'POST /api/devices/code':return devices.pairCode(uid)
      case 'POST /api/devices/revoke':screens.stop(uid,z.uuid().parse(body.id));coding.detach(uid,body.id);if(devices.revoke(uid,body.id))localApps.stop(body.id);break
      case 'POST /api/setup':await setup.configure(uid,body);break
      case 'POST /api/gmail/link':{
        const flags=z.strictObject({read:z.boolean().optional(),drafts:z.boolean().optional(),drive:z.boolean().optional(),calendar:z.boolean().optional()}).parse(body)
        if(Object.keys(flags).length&&!Object.values(flags).some(Boolean))fail(400,'حداقل یک سرویس گوگل رو انتخاب کن.')
        return {url:channels.gmailAuth(uid,flags)}
      }
      case 'GET /api/slack':return slack.status(uid)
      case 'POST /api/slack':limit('slack/'+uid,10);return slack.save(uid,body)
      case 'GET /api/gmail/callback':{
        let ok=false
        try{await channels.gmailCallback(uid,{code:q.get('code'),state:q.get('state')});ok=true}catch{}
        res.writeHead(303,{Location:'/#gmail='+(ok?'ok':'failed')})
        res.end();return
      }
      case 'POST /api/telegram/link':return channels.telegramLink(uid)
      case 'POST /api/pool':{
        if(!store.manages(uid))fail(403,'فقط مدیر فضا می‌تونه کلید مشترک رو تغییر بده.')
        const key=apiKey.parse(body.key)
        if(!key.startsWith('sk-or-'))fail(400,'کلید OpenRouter رو بررسی کن.')
        put('_','pool',{key,version:randomUUID()})
        break
      }
      case 'POST /api/pool/balance':{
        if(!store.manages(uid))fail(403,'فقط مدیر فضا می‌تونه موجودی حساب مشترک رو ببینه.')
        z.strictObject({}).parse(body)
        const key=read('_','pool')?.key||env.OPENROUTER_API_KEY
        if(!key)fail(409,'اول کلید مشترک رو ثبت کن.')
        limit('balance/'+uid,12)
        try{
          const response=await (opts.fetch??globalThis.fetch)('https://openrouter.ai/api/v1/credits',{
            method:'GET',headers:{Authorization:'Bearer '+key},redirect:'error',cache:'no-store',signal:AbortSignal.timeout(10000)
          })
          if(!response.ok)throw Error()
          const {data}=credits.parse(await response.json())
          return {balance:Number((data.total_credits-data.total_usage).toFixed(9))}
        }catch{
          fail(502,'موجودی OpenRouter دریافت نشد. دسترسی کلید مشترک رو بررسی کن یا کمی بعد دوباره تلاش کن.')
        }
      }
      case 'POST /api/connections/oauth/start':{
        limit('oauth-start/'+uid,6)
        const {url}=z.strictObject({url:field(512)}).parse(body)
        return mcp.oauthStart(uid,url)
      }
      case 'POST /api/connections/oauth/finish':{
        limit('oauth-finish/'+uid,8)
        const {url,pair}=z.strictObject({url:field(512),pair:z.string().regex(/^[A-F0-9]{10}$/)}).parse(body)
        return mcp.oauthFinish(uid,url,pair)
      }
      case 'POST /api/openapi/preview':{
        limit('rest/'+uid,12)
        const {url}=z.strictObject({url:field(512)}).parse(body)
        return rest.preview(uid,url)
      }
      case 'POST /api/openapi/add':{
        limit('rest/'+uid,12)
        const {url,tools}=z.strictObject({url:field(512),tools:z.array(field(128)).min(1).max(8)}).parse(body)
        return rest.addPublic(uid,url,tools)
      }
      case 'POST /api/connections/search':{
        limit('registry/'+uid,15)
        const {query}=z.strictObject({query:field(64)}).parse(body)
        return searchConnections(query,opts.registryFetch)
      }
      case 'POST /api/connections/preview':{
        limit('catalog/'+uid,12)
        const {url}=z.strictObject({url:field(512)}).parse(body)
        return mcp.preview(uid,url)
      }
      case 'POST /api/connections/add':{
        limit('catalog/'+uid,12)
        const {url,tools}=z.strictObject({url:field(512),tools:z.array(field(128)).min(1).max(8)}).parse(body)
        return mcp.addPublic(uid,url,tools)
      }
      case 'POST /api/service':{
        const {id,token,disconnect}=z.strictObject({id:field(40),token:z.string().max(4096).optional(),disconnect:z.boolean().optional()}).parse(body)
        if(disconnect)mcp.disconnect(uid,id)
        else await mcp.connect(uid,id,token)
        break
      }
      case 'POST /api/model':{
        const value=z.object({key:apiKey,provider:z.enum(['openrouter','gemini']),model:field(180).regex(/^[\w.\-/:]+$/)}).parse(body)
        put(uid,'model',{...value,version:randomUUID()})
        break
      }
      case 'POST /api/rakazo':{
        if(!rakazoUrl)fail(400,'کامپیوتر ابری هنوز آماده نیست.')
        const previous=read(uid,'rakazo')
        const key=apiKey.parse(body.key??previous?.key)
        const list=await rakazo({url:rakazoUrl,key,signal:AbortSignal.timeout(15000),fetch:opts.fetch})
        const selected=body.bot??previous?.bot
        const bot=list.some(b=>b.id===selected)?selected:list[0]?.id
        put(uid,'rakazo',{key,bot,bots:list,version:randomUUID()})
        break
      }
      case 'POST /api/disconnect':{
        const channel=z.enum(['gmail','telegram','model','rakazo']).parse(body.channel)
        if(['gmail','telegram'].includes(channel))await channels.disconnect(uid,channel)
        else put(uid,channel,null)
        break
      }
      default:fail(404,'پیدا نشد.')
    }
    return {ok:true}
  }
  const server=http.createServer({requestTimeout:30000},(req,res)=>{
    handle(req,res).then(data=>{if(!res.writableEnded) res.end(JSON.stringify(data))}).catch(e=>{
      if(res.headersSent){res.end();return}
      const invalid=e instanceof z.ZodError
      res.statusCode=e.public?e.status:invalid?400:500
      if(!invalid&&!e.public)console.error('Request error',e.name,e.code||'')
      res.end(JSON.stringify({error:e.public?e.message:invalid?'اطلاعات واردشده رو بررسی کن.':'مشکلی پیش اومد. دوباره امتحان کن.'}))
    })
  })
  server.on('close',()=>{clearInterval(timer);stopReminders();stopWatches();stopRoutines();stopDailyMonitors();repos.stop();stopCoding();stop();localApps.close();screens.close()})
  return {...ctx,dev,manager,creator,daily,agent,server}
}
if(import.meta.main){
  process.umask(0o077)
  const {server,baseUrl}=createApp()
  server.listen(Number(process.env.PORT||8787),process.env.HOST||'127.0.0.1',()=>console.log('Hamrah · '+baseUrl))
}
