import {z} from 'zod'
import {fail} from './store.mjs'
import {computerURL as browserURL} from './computer-url.mjs'
import {screenAction} from '../devices/screen-protocol.mjs'
import {createTransfers} from './transfers.mjs'
import {createHash} from 'node:crypto'

const manual=z.discriminatedUnion('kind',[
  z.strictObject({kind:z.enum(['focus','terminal','files','status','back','reload','restart'])}),
  z.strictObject({kind:z.literal('open'),url:z.string().min(1).max(2048)}),
  z.strictObject({kind:z.literal('private'),origin:z.string().max(270),text:z.string().min(1).max(256).refine(t=>t.isWellFormed()&&!/\p{Cc}/u.test(t))})
])
const unavailable=()=>fail(503,'کامپیوتر شخصی در دسترس نیست. چند لحظه بعد دوباره امتحان کن.')
const busy=()=>fail(409,'دستیار روی این کامپیوتر کار می‌کنه. برای کنترل دستی اول کارش رو متوقف کن.')
const codes={
  stale:'صفحه عوض شد. دوباره وضعیت صفحه رو بررسی کن.',
  login:'اول ورود رو در مرورگر کامپیوتر کامل کن.',
  closed:'یک سایت رو در مرورگر کامپیوتر باز کن.',
  blocked:'این مرحله رو خودت در مرورگر انجام بده.',
  exists:'این نام قبلاً استفاده شده. یک نام جدید برای فایل انتخاب کن.',
  invalid:'ورودی رو بررسی کن. برای تایپ خصوصی اول داخل کادر سایت کلیک کن.',
  busy:'صبر کن تا حرکت قبلی انجام بشه.',
  failed:'کامپیوتر این مرحله رو انجام نداد. صفحه رو بررسی کن.'
}
export function createComputer({env={},slotFor,fetch=globalThis.fetch}){
  const keys=[1,2,3].map(n=>env['COMPUTER_TOKEN_'+n])
  const enabled=keys.every(t=>/^[a-f0-9]{64}$/.test(t||''))&&new Set(keys).size===3
  const sessions=new Set()
  const slotForUser=uid=>enabled&&slotFor(uid)
  const status=uid=>({enabled:!!slotForUser(uid),busy:sessions.has(uid)})
  async function send(uid,action,signal){
    const slot=slotForUser(uid)
    if(!slot)unavailable()
    signal?.throwIfAborted()
    const headers={authorization:'Bearer '+keys[slot-1]}
    if(action)headers['content-type']='application/json'
    const timeout=AbortSignal.timeout(action?.kind==='open'?46000:action?35000:9000)
    const result=await fetch('http://computer'+slot+':7920/'+(action?'action':'frame'),{
      headers,redirect:'error',method:action?'POST':'GET',body:action?JSON.stringify(action):undefined,
      signal:signal?AbortSignal.any([signal,timeout]):timeout
    }).catch(unavailable)
    const bytes=[]
    let length=0
    for await(const chunk of result.body){
      if((length+=chunk.length)>(action?240000:1500000))unavailable()
      bytes.push(chunk)
    }
    const body=Buffer.concat(bytes)
    if(!action){
      if(!result.ok||body.length<100||body.readUInt16BE()!==0xffd8||body.readUInt16BE(body.length-2)!==0xffd9)unavailable()
      return body
    }
    let value
    try{value=JSON.parse(body)}catch{unavailable()}
    if(!result.ok||value?.error){
      const code=Object.hasOwn(codes,value?.error)?value.error:'failed'
      throw Object.assign(new Error(codes[code]),{status:409,public:true,computerCode:code})
    }
    if(!value||typeof value!=='object')unavailable()
    return value
  }
  async function control(uid,input){
    const action=manual.parse(input)
    if(action.kind==='status'){
      const d=await send(uid,action)
      let origin=''
      try{origin=new URL(browserURL(d.origin)).origin}catch{}
      return {open:d.open===true,origin,title:typeof d.title==='string'?d.title.slice(0,120):''}
    }
    if(sessions.has(uid))busy()
    if(action.kind==='open')action.url=browserURL(action.url)
    if(action.kind==='private'&&new URL(browserURL(action.origin)).origin!==action.origin)fail(400,'نشانی سایت رو دوباره بررسی کن.')
    await send(uid,action)
    return {ok:true}
  }
  async function input(uid,action){
    if(sessions.has(uid))busy()
    screenAction(action)
    if(action.kind==='observe')fail(400,'حرکت نامعتبره.')
    await send(uid,action)
    return {ok:true}
  }
  // Serialize one user's tasks. No manual input races a model proposal. Release
  // on handoff, cancellation, timeout or completion. Frame viewing stays live.
  async function use(uid,signal,fn){
    if(sessions.has(uid))busy()
    sessions.add(uid)
    try{
      return await fn(async action=>{
        signal.throwIfAborted()
        const value=await send(uid,action,signal)
        signal.throwIfAborted()
        return value
      })
    }finally{sessions.delete(uid)}
  }
  const transfers=createTransfers({slotForUser,keys,fetch})
  async function readCsv(uid,name,signal){
    const slot=slotForUser(uid)
    if(!slot)unavailable()
    const q=new URLSearchParams({folder:'Transfers',name})
    const response=await fetch('http://computer'+slot+':7920/transfers?'+q,{
      method:'GET',headers:{authorization:'Bearer '+keys[slot-1]},redirect:'error',
      signal:AbortSignal.any([signal,AbortSignal.timeout(30000)])
    }).catch(unavailable)
    if(!response.ok||response.headers.get('content-type')!=='application/octet-stream'){
      await response.body?.cancel()
      fail(404,'فایل پیدا نشد. از «انتقال فایل» به کامپیوتر شخصی بفرستش.')
    }
    let size=0
    const chunks=[]
    for await(const part of response.body){
      if((size+=part.length)>2097152)fail(413,'برای گزارش، فایل رو به بخش‌های حداکثر دو مگابایتی تقسیم کن.')
      chunks.push(part)
    }
    const data=Buffer.concat(chunks)
    if(createHash('sha256').update(data).digest('hex')!==response.headers.get('x-file-sha256'))unavailable()
    return data
  }
  return {status,slotForUser,input,control,use,transfers,readCsv,frame:uid=>send(uid,null)}
}
