import net from 'node:net'
import {z} from 'zod'
import {setTimeout as delay} from 'node:timers/promises'
import {fail} from './store.mjs'
import {isSecret} from './tools.mjs'

const MAX=1024*1024
const bad=()=>fail(422,'نتیجهٔ اجرا قابل بررسی نبود. فایل قبلی رو نگه داشتم.')
export function validFiles(files){
  if(!files||Array.isArray(files)||Object.getPrototypeOf(files)!==Object.prototype||Object.keys(files).length>40)bad()
  let bytes=0
  for(const [name,text] of Object.entries(files)){
    const parts=name.split('/')
    if(parts.length>6||Buffer.byteLength(name)>180||parts.some(part=>!/^[\p{L}\p{N}_][\p{L}\p{N}\p{M}_. -]{0,89}$/u.test(part)||
      part.includes('..')||/[. ]$/.test(part)||['__proto__','constructor','prototype'].includes(part))||
      typeof text!=='string'||!text.isWellFormed()||/[\0-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/.test(text)||isSecret(text)||
      (bytes+=Buffer.byteLength(text))>240000)bad()
  }
  return files
}
const reply=z.strictObject({ok:z.boolean(),files:z.unknown(),log:z.string().max(16000),tests:z.int().nonnegative().max(100),error:z.string().max(40).optional()})
const offline=()=>Object.assign(new Error('محیط اجرا پاسخ نداد. از آخرین مرحلهٔ ذخیره‌شده دوباره ادامه بده.'),{public:true,status:503})
function send(path,data,signal){
  return new Promise((resolve,reject)=>{
    const chunks=[]
    let length=0
    const client=net.createConnection({path,signal})
    client.setTimeout(46000,()=>client.destroy(offline()))
    client.once('connect',()=>{
      const size=Buffer.alloc(4)
      size.writeUInt32BE(data.length)
      client.write(size)
      client.write(data)
    })
    client.on('data',part=>{
      if((length+=part.length)>MAX)return client.destroy(offline())
      chunks.push(part)
    })
    client.once('error',()=>reject(offline()))
    client.once('end',()=>{
      try{resolve(JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks))))}
      catch{reject(offline())}
    })
    client.once('close',()=>reject(offline()))
  })
}
export function createForge(path){
  if(!path)return null
  return async(job,signal)=>{
    validFiles(job.files)
    const data=Buffer.from(JSON.stringify(job))
    if(data.length>MAX)bad()
    for(let i=0;i<32;i++){
      signal.throwIfAborted()
      const raw=await send(path,data,signal)
      if(raw.error==='busy'){await delay(2000,undefined,{signal});continue}
      const parsed=reply.safeParse(raw)
      if(!parsed.success)bad()
      validFiles(parsed.data.files)
      if(isSecret(raw.log))bad()
      return parsed.data
    }
    throw offline()
  }
}
