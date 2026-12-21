import {randomUUID} from 'node:crypto'
import {execFile,spawn} from 'node:child_process'
import {fileURLToPath,pathToFileURL} from 'node:url'
import {hostname} from 'node:os'
import {createInterface} from 'node:readline/promises'
import {Writable} from 'node:stream'
import {setTimeout as sleep} from 'node:timers/promises'
import {post} from './client.mjs'
import {screenAction} from './screen-protocol.mjs'
const server='https://app.inobot.example'
const app=fileURLToPath(new URL('./macos/Hamrah.app/Contents/MacOS/Hamrah',import.meta.url))
const session=randomUUID()
const stop=new AbortController()
let until=0
function native(command,action){
  const env={...process.env,HAMRAH_SCREEN_SHARING:until?'1':'0',HAMRAH_SHARING_UNTIL:String(until)}
  return new Promise((resolve,reject)=>{
    const child=execFile(app,[command],{env,encoding:'buffer',signal:stop.signal,maxBuffer:900000,timeout:command==='capture'?6000:48000},(error,out,err)=>{
      if(error){reject(new Error(String(err).trim()||'cancelled'));return}
      try{resolve(command==='capture'?out:JSON.parse(out))}catch{reject(new Error('invalid'))}
    })
    child.stdin.on('error',()=>{})
    child.stdin.end(action?JSON.stringify(action):'')
  })
}
// Keep the helper that actually displayed consent alive. A fresh executable
// invocation cannot inherit delegation, including a manual fallback.
async function consent(){
  const child=spawn(app,['session'],{stdio:['pipe','pipe','ignore']})
  const close=()=>{child.stdin.destroy();child.kill()}
  const lines=createInterface({input:child.stdout,crlfDelay:Infinity})[Symbol.asyncIterator]()
  let delegated=false
  child.once('error',close)
  child.stdin.on('error',close)
  child.once('exit',()=>{if(delegated)stop.abort()})
  const receive=async ms=>{
    const timer=setTimeout(close,ms)
    try{
      const {value,done}=await lines.next()
      if(done||value.length>65536)throw Error('session ended')
      return JSON.parse(value)
    }finally{clearTimeout(timer)}
  }
  try{
    const answer=await receive(42000)
    const now=Date.now()
    if(answer.ok!==true||!Number.isSafeInteger(answer.until)||answer.until<=now||answer.until>now+900000)
      throw Error('consent')
    until=answer.until
    delegated=answer.delegation===true
    if(!delegated){close();return null}
    if(child.exitCode!==null||child.signalCode!==null)throw Error('session ended')
    stop.signal.addEventListener('abort',close,{once:true})
    const request=async line=>{
      if(stop.signal.aborted||Date.now()>=until)throw Error('session ended')
      child.stdin.write(line+'\n')
      return receive(9000)
    }
    const send=action=>request(action.kind==='observe'?'observe':action.kind==='focus'?'focus '+action.app:JSON.stringify(action))
    return {send,clear:()=>request('clear'),apps:answer.apps}
  }catch(error){close();throw error}
}

export async function executeJob(job,delegate,manual=native){
  const {action}=job
  const granted=!!delegate&&job.delegation===true
  screenAction(action,{observe:true,focus:granted})
  if(delegate&&!granted)await delegate.clear()
  if(granted){
    if(action.kind==='focus'&&!delegate.apps.some(app=>app.toLowerCase()===action.app.toLowerCase()))return {ok:false}
    const result=await delegate.send(action)
    if(action.kind==='focus')return {ok:result.ok===true}
    if(result.manual!==true)return result
  }
  return action.kind==='observe'?{...await manual('observe'),ok:true}:manual('action',action)
}

async function run(){
  if(process.platform!=='darwin'||!process.stdout.isTTY||!process.stdin.isTTY)throw Error('interactive')
  let status=await native('status')
  if(!status.screen||!status.accessibility){
    console.log('در تنظیمات مک، مجوز نمایش صفحه و دسترسی‌پذیری رو برای همین برنامه بررسی کن.')
    status=await native('permissions')
    if(!status.screen||!status.accessibility){console.log('بعد از دادن مجوزها، این برنامه رو دوباره باز کن.');return}
  }
  console.log('نمایشگر مک فقط برای حساب خودت در '+server+' به اشتراک گذاشته می‌شه. برنامه‌ها و اعلان‌های خصوصی رو ببند.')
  console.log('از بخش کامپیوترها یک کد تازه بگیر. کد شخص دیگه‌ای رو وارد نکن.')
  process.stdout.write('کد اتصال  ')
  const rl=createInterface({input:process.stdin,output:new Writable({write(c,e,cb){cb()}}),terminal:true})
  let code
  try{code=(await rl.question('',{signal:AbortSignal.timeout(180000)})).trim()}finally{rl.close();console.log()}
  if(!/^[a-f0-9 -]{24,32}$/i.test(code))throw Error('code')
  const delegate=await consent()
  const halt=()=>stop.abort()
  const expiry=setTimeout(halt,Math.max(0,until-Date.now()))
  process.once('SIGINT',halt);process.once('SIGTERM',halt)
  let token
  let state={opening:true,...delegate&&{apps:delegate.apps}}
  try{
    const pair=await post(server,'pair',{name:hostname().slice(0,60),code,capabilities:['screen']})
    token=pair.token
    console.log(delegate?'🟢 کنترل برنامه‌های انتخابی فعاله.':'🟢 اشتراک با تأیید هر مرحله فعاله.')
    console.log('برای توقف فوری Ctrl+C بزن. بعد از ۱۵ دقیقه خودکار قطع می‌شه.')
    while(!stop.signal.aborted&&Date.now()<until){
      const response=await post(server,'screen',{session,ttlMs:until-Date.now(),...delegate&&{delegation:true},...state},token)
      if(response.stop||stop.signal.aborted)break
      state={}
      if(response.job){
        const {id}=response.job
        let result={ok:false}
        try{
          result=await executeJob(response.job,delegate)
        }catch{console.log('مرحله تأیید نشد یا امکان اجرا نداشت.')}
        state.outcome={id,result}
      }else if(response.viewing){
        await sleep(420,undefined,{signal:stop.signal})
        const image=await native('capture')
        if(image.length>850000)throw Error('size')
        state.frame=image.toString('base64')
      }else await sleep(1050,undefined,{signal:stop.signal})
    }
  }finally{
    clearTimeout(expiry);until=0
    halt()
    if(token)await post(server,'screen',{session,closing:true},token).catch(()=>{})
    console.log('اشتراک صفحه تموم شد.')
  }
}
if(process.argv[1]&&pathToFileURL(process.argv[1]).href===import.meta.url)run().catch(e=>{
  if(e.name==='AbortError')return
  console.error(e.status?e.message:'اتصال انجام نشد یا قطع شد. مجوزهای مک و کد تازه رو بررسی کن.')
  process.exitCode=1
})
