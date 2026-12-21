// The app authenticates the user. Each Google profile belongs to a different
// OS account. Neither the login URL nor the one-time code enters chat storage.
import {createConnection} from 'node:net'
import {statSync} from 'node:fs'
import {mkdir,realpath,readdir,rm} from 'node:fs/promises'
import {randomUUID} from 'node:crypto'
import {crc32} from 'node:zlib'
import {join} from 'node:path'
import {z} from 'zod'
import {fail} from './store.mjs'
import {workspace} from '../devices/workspace.mjs'
import {work,collect,editPrompt} from '../devices/coding.mjs'
import {inspectFiles,hash} from '../devices/coding-contract.mjs'

const socket=n=>'/run/hamrah-agy/account-'+n+'.sock'
const unavailable=()=>fail(503,'اتصال ابری Antigravity در دسترس نیست. کمی بعد دوباره امتحان کن.')
const session=z.uuid()
const auth=z.discriminatedUnion('op',[
  z.strictObject({op:z.enum(['start','disconnect','status'])}),
  z.strictObject({op:z.literal('finish'),session,code:z.string().trim().min(6).max(2048).regex(/^[!-~]+$/)}),
  z.strictObject({op:z.literal('cancel'),session}),
])
async function request(slot,body){
  const stream=createConnection({path:socket(slot),signal:AbortSignal.timeout(body.op==='model'?(body.prompt?.startsWith('Hamrah Studio v1. Repository ')?605000:275000):55000)})
  try{
    const chunks=[]
    let length=0
    stream.write(JSON.stringify(body)+'\n')
    for await(const part of stream){
      if((length+=part.length)>260000)unavailable()
      chunks.push(part)
    }
    return JSON.parse(Buffer.concat(chunks).toString())
  }finally{stream.destroy()}
}

// Stored (uncompressed) ZIP for a small verified flat project. inspectFiles
// rejects paths and case collisions and bounds both count and total size.
export function projectZip(files){
  const {names}=inspectFiles(files)
  const local=[],central=[]
  let offset=0
  for(const name of names){
    const path=Buffer.from(name),content=Buffer.from(files[name])
    const h=Buffer.alloc(30)
    h.writeUInt32LE(0x04034b50)
    h.writeUInt16LE(20,4)
    h.writeUInt16LE(33,12)
    h.writeUInt32LE(crc32(content),14)
    h.writeUInt32LE(content.length,18)
    h.writeUInt32LE(content.length,22)
    h.writeUInt16LE(path.length,26)
    local.push(h,path,content)
    const dir=Buffer.alloc(46)
    dir.writeUInt32LE(0x02014b50)
    dir.writeUInt16LE(20,4)
    h.copy(dir,6,4)
    dir.writeUInt32LE(offset,42)
    central.push(dir,path)
    offset+=h.length+path.length+content.length
  }
  const end=Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50)
  end.writeUInt16LE(names.length,8)
  end.writeUInt16LE(names.length,10)
  end.writeUInt32LE(central.reduce((n,b)=>n+b.length,0),12)
  end.writeUInt32LE(offset,16)
  return Buffer.concat([...local,...central,end])
}

export function createCloudCoding(ctx){
  const {store,screens,env}=ctx
  const rpc=ctx.agyRequest||request
  const lock=new Set(),active=new Set()
  const key='agy-cloud'
  const root=join(env.DATA_DIR||'.data','agy-jobs')
  const seat=uid=>screens.computer.slotForUser(uid)
  const enabled=slot=>!!(ctx.forge&&[1,2,3].includes(slot)&&(ctx.agyRequest||statSync(socket(slot),{throwIfNoEntry:false})?.isSocket()))
  const owner=uid=>hash('hamrah/agy/account/'+uid)
  function device(uid){
    const state=store.read(uid,key)
    if(!state||state.slot!==seat(uid))return
    return {id:state.id,name:'کامپیوتر ابری من',provider:'antigravity',cloud:true,online:enabled(state.slot)}
  }
  async function call(uid,slot,spec){
    if(!enabled(slot)||slot!==seat(uid))unavailable()
    const result=await rpc(slot,{...spec,owner:owner(uid)}).catch(()=>null)
    if(result?.ok===true)return result
    if(result?.error==='expired')fail(409,'مهلت ورود تموم شد. دوباره شروع کن.')
    if(result?.error==='login')fail(409,'ورود تأیید نشد. دوباره از صفحهٔ Google وارد شو.')
    if(result?.error==='busy')fail(409,'هنوز مشغول کارم. چند لحظه بعد دوباره امتحان کن.')
    unavailable()
  }
  // Unlike onboarding, a chat status check must never create a device or
  // select a route. Don't interrupt an OAuth flow or a running project.
  async function inspect(uid){
    const slot=seat(uid)
    if(!enabled(slot))return {enabled:false}
    if(lock.has(uid)||active.has(uid))return {enabled:true}
    lock.add(uid)
    try{
      const {connected}=await call(uid,slot,{op:'status'})
      const id=device(uid)?.id
      return {enabled:true,connected,selected:!!(id&&connected&&store.read(uid,'coding-route')?.device===id)}
    }finally{lock.delete(uid)}
  }
  async function connect(uid,input){
    const data=auth.parse(input)
    const slot=seat(uid)
    if(data.op==='status'&&!enabled(slot))return {enabled:false,connected:false}
    if(lock.has(uid))fail(409,'اتصال در حال بررسیه.')
    lock.add(uid)
    try{
      const previous=device(uid)
      if(data.op==='disconnect'&&previous&&(active.has(uid)||store.get("SELECT 1 FROM coding_jobs WHERE uid=? AND device=? AND status IN ('queued','running','paused')",uid,previous.id)))
        fail(409,'برای قطع اتصال، اول کارهای باز این حساب رو تموم یا لغو کن.')
      const result=await call(uid,slot,data)
      if(data.op==='start'&&result.connected===false){
        const url=new URL(result.url)
        if(url.origin!=='https://accounts.google.com'||url.username||url.password||!url.pathname.startsWith('/o/oauth2/')||
           !session.safeParse(result.session).success||!Number.isSafeInteger(result.expires)||result.expires<=Date.now())unavailable()
        return {enabled:true,connected:false,url:url.href,session:result.session,expires:result.expires}
      }
      if(result.connected===true&&data.op!=='disconnect'){
        const id=previous?.id||randomUUID()
        if(!previous)store.put(uid,key,{id,slot})
        // Explicit connection only. Never replace a chosen Mac or enable auto-spend.
        if(['finish','start'].includes(data.op)&&!store.read(uid,'coding-route'))ctx.coding.configure(uid,{device:id,rounds:4,auto:false})
        return {enabled:true,connected:true,selected:store.read(uid,'coding-route')?.device===id}
      }
      if(data.op==='disconnect'&&result.connected===false){
        if(previous)ctx.coding.detach(uid,previous.id)
        store.put(uid,key,null)
      }else if(data.op==='finish'||typeof result.connected!=='boolean'||data.op==='disconnect')unavailable()
      return {enabled:true,connected:false}
    }finally{lock.delete(uid)}
  }
  async function processUser(uid){
    if(active.has(uid)||lock.has(uid))return
    const worker=device(uid)
    if(!worker?.online)return
    active.add(uid)
    let job
    try{
      ;({job}=ctx.coding.claim(worker.id,{protocol:2}))
      if(!job)return
      const slot=seat(uid)
      const dir=join(root,owner(uid)),empty=join(dir,'empty')
      await mkdir(empty,{recursive:true,mode:0o700})
      const config={...workspace(empty),names:[],provider:'antigravity',results:join(await realpath(dir),'results')}
      await work(config,job,body=>ctx.coding.step(worker.id,body),async(provider,data)=>{
        if(provider!==worker.provider||device(uid)?.id!==worker.id)unavailable()
        const result=await call(uid,slot,{op:'model',prompt:editPrompt(data)})
        if(typeof result.content!=='string')unavailable()
        return result.content
      })
    }catch{
      // work() normally pauses its own lease. Cover preflight errors too.
      if(job)await ctx.coding.step(worker.id,{op:'pause',id:job.id,lease:job.lease,round:job.round}).catch(()=>{})
    }finally{active.delete(uid)}
  }
  async function download(uid,id,res){
    const job=store.get("SELECT round,evidence FROM coding_jobs WHERE uid=? AND id=? AND cloud=1 AND status='done'",uid,z.uuid().parse(id))
    if(!job?.evidence)fail(404,'این پروژه در حساب تو پیدا نشد.')
    const proof=store.open('coding/'+uid+'/'+id+'/result',job.evidence)
    const dir=join(root,owner(uid),'results',id,'round-'+String(job.round).padStart(2,'0'))
    const files=await collect(workspace(dir))
    if(inspectFiles(files).snapshot!==proof.snapshot)fail(409,'فایل‌ها با نسخهٔ تست‌شده یکسان نیستن.')
    res.setHeader('Content-Type','application/zip')
    res.setHeader('Content-Disposition','attachment; filename="Hamrah-'+id.slice(0,8)+'.zip"')
    res.end(projectZip(files))
  }
  async function cleanup(){
    for(const dir of await readdir(root).catch(()=>[])){
      if(!/^[a-f0-9]{64}$/.test(dir))continue
      const folder=join(root,dir,'results')
      for(const id of await readdir(folder).catch(()=>[])){
        if(session.safeParse(id).success&&!store.get('SELECT 1 FROM coding_jobs WHERE id=?',id))
          await rm(join(folder,id),{recursive:true,force:true})
      }
    }
  }
  function start(){
    if(!ctx.forge||(!ctx.agyRequest&&![1,2,3].some(enabled)))return ()=>{}
    const tick=setInterval(()=>{
      for(const {uid} of store.all("SELECT DISTINCT uid FROM coding_jobs WHERE cloud=1 AND status='queued'"))void processUser(uid).catch(()=>{})
    },2500).unref()
    const clean=setInterval(()=>void cleanup().catch(()=>{}),86400000).unref()
    return ()=>{clearInterval(tick);clearInterval(clean)}
  }
  async function studio(uid,id,prompt){
    if(device(uid)?.id!==id||lock.has(uid)||active.has(uid))fail(409,'حساب Antigravity در دسترس نیست یا کار دیگری در حال اجراست.')
    active.add(uid)
    try{return await call(uid,seat(uid),{op:'model',prompt})}
    finally{active.delete(uid)}
  }
  return {connect,inspect,device,processUser,download,start,studio}
}
