import {createConnection} from 'node:net'
import {setTimeout as delay} from 'node:timers/promises'
import {stripVTControlCharacters} from 'node:util'
import {fail} from './store.mjs'
import {isSecret} from './tools.mjs'

const offline=()=>Object.assign(Error('محیط آزمون مخزن پاسخ نداد. پیشرفت کار ذخیره شده.'),{public:true,status:503})
const bad=()=>fail(422,'فایل‌ها یا دستور آزمون مخزن معتبر نیستند یا بیش از ظرفیت اجرا هستند.')
const envRe=/^[a-f0-9]{32}$/

// Send a length first so a busy runner never needs to buffer another repository.
function send(path,data,signal,timeoutMs=205000){
  return new Promise((resolve,reject)=>{
    const client=createConnection({path,signal}),chunks=[]
    let length=0,ready=false
    client.setTimeout(timeoutMs,()=>client.destroy(offline()))
    client.once('connect',()=>{
      const frame=Buffer.alloc(4)
      frame.writeUInt32BE(data.length)
      client.write(frame)
    })
    client.on('data',part=>{
      if(!ready){
        if(part.length===1&&part[0]===66){resolve(null);client.destroy();return}
        if(part.length!==1||part[0]!==82){client.destroy(offline());return}
        ready=true
        client.write(data)
        return
      }
      if((length+=part.length)>98304){client.destroy(offline());return}
      chunks.push(part)
    })
    client.once('error',()=>reject(signal.aborted?signal.reason:offline()))
    client.once('end',()=>{
      try{
        const reply=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks)))
        if(!Number.isInteger(reply.code)||reply.code<0||reply.code>255||reply.ok!==(reply.code===0)||
           typeof reply.log!=='string'||!reply.log.isWellFormed())throw offline()
        const log=stripVTControlCharacters(reply.log).replace(/[\p{Bidi_Control}\x00-\x08\x0b-\x1f\x7f-\x9f]/gu,'')
        resolve({code:reply.code,ok:reply.ok,log:isSecret(log)?'[sensitive output withheld]':log.slice(-12000).toWellFormed()})
      }catch{reject(offline())}
    })
    client.once('close',()=>reject(signal.aborted?signal.reason:offline()))
  })
}

export function createRepoRunner(path){
  async function runRepo({files,command,envId,net},signal=new AbortController().signal){
    signal.throwIfAborted()
    if(envId!==undefined&&(typeof envId!=='string'||!envRe.test(envId)))bad()
    if(net!==undefined&&(typeof net!=='boolean'||(net&&!envId)))bad()
    if(!files||Array.isArray(files)||![Object.prototype,null].includes(Object.getPrototypeOf(files))||
       !Object.keys(files).length||Object.keys(files).length>12000||
       typeof command!=='string'||!command.trim()||command.includes('\0')||!command.isWellFormed()||Buffer.byteLength(command)>32768)bad()
    let bytes=0
    for(const [name,text] of Object.entries(files)){
      const parts=name.split('/')
      if(!name.isWellFormed()||Buffer.byteLength(name)>2048||/[\\\p{Cc}]/u.test(name)||parts.length>128||
         parts.some(p=>!p||p==='.'||p==='..'||p.toLowerCase()==='.git'||Buffer.byteLength(p)>255)||
         typeof text!=='string'||!text.isWellFormed()||text.includes('\0')||
         (bytes+=Buffer.byteLength(text))>16*1024*1024)bad()
      for(let i=name.indexOf('/');i!==-1;i=name.indexOf('/',i+1))if(Object.hasOwn(files,name.slice(0,i)))bad()
    }
    const payload={files,command,...(envId?{envId}:{}),...(net?{net:true}:{})}
    const data=Buffer.from(JSON.stringify(payload))
    if(data.length>48*1024*1024)bad()
    const timeoutMs=net?335000:205000
    for(let i=0;i<100;i++){
      const reply=await send(path,data,signal,timeoutMs)
      if(reply)return reply
      await delay(2000,undefined,{signal})
    }
    throw offline()
  }
  runRepo.purge=async function purgeRepoEnv(envId){
    if(typeof envId!=='string'||!envRe.test(envId))return
    const data=Buffer.from(JSON.stringify({purgeEnv:envId}))
    await send(path,data,AbortSignal.timeout(15000),15000).catch(()=>{})
  }
  return runRepo
}
export const runRepo=createRepoRunner('/run/hamrah-forge/repo.sock')
