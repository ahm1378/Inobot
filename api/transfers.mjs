import {createHash} from 'node:crypto'
import {fail} from './store.mjs'

const limit=20*1024*1024
const folders=['Transfers','Downloads','Reports']
const digest=data=>createHash('sha256').update(data).digest('hex')
const valid=name=>typeof name==='string'&&name.length>0&&name===name.trim()&&
  name.isWellFormed()&&Buffer.byteLength(name)<=255&&!/^[.]|[.]$|[\/\\\p{Cc}\p{Bidi_Control}\uFFFD]/u.test(name)
const unavailable=()=>fail(503,'ارتباط با کامپیوتر برقرار نشد. دوباره تلاش کن.')
const integrity=()=>fail(422,'محتوای فایل هنگام انتقال تغییر کرد. دوباره تلاش کن.')
const large=()=>fail(413,'حجم هر فایل باید حداکثر ۲۰ مگابایت باشه.')
const busy=()=>fail(409,'صبر کن تا انتقال قبلی تموم بشه.')
const invalid=()=>fail(400,'نام فایل معتبر نیست. یک نام ساده و بدون مسیر انتخاب کن.')

async function bytes(stream,max,tooLarge){
  const chunks=[]
  let size=0
  for await(const part of stream){
    if((size+=part.length)>max)tooLarge()
    chunks.push(part)
  }
  return Buffer.concat(chunks,size)
}
function parse(data){
  try{return JSON.parse(data)}catch{unavailable()}
}
function workerError(code){
  switch(code){
    case 'exists':fail(409,'فایلی با این نام وجود داره. نام فایل رو عوض کن.')
    case 'missing':fail(404,'این فایل دیگه وجود نداره. فهرست رو تازه کن.')
    case 'blocked':fail(403,'دریافت این فایل مجاز نیست.')
    case 'invalid':invalid()
    case 'busy':busy()
    case 'large':large()
    case 'integrity':case 'stale':integrity()
    default:unavailable()
  }
}

function fileList(data){
  if(!Array.isArray(data?.files)||data.files.length>600)unavailable()
  const files=data.files.map(({folder,name,size,modified})=>{
    if(!folders.includes(folder)||!valid(name)||!Number.isSafeInteger(size)||size<0||size>limit||
      !Number.isSafeInteger(modified))unavailable()
    return {folder,name,size,modified}
  })
  return {files,truncated:data.truncated===true}
}

// This endpoint is only mounted after account and request origin checks. It is
// independent of chat, file attachments and model-accessible computer actions.
export function createTransfers({slotForUser,keys,fetch}){
  const active=new Set()
  return async function transfers(uid,req,res,q){
    if(req.headers['sec-fetch-site']&&!['same-origin','none'].includes(req.headers['sec-fetch-site']))
      fail(403,'از داخل برنامه دوباره تلاش کن.')
    const slot=slotForUser(uid)
    if(!Number.isInteger(slot)||slot<1||slot>keys.length)unavailable()
    const upload=req.method==='POST',download=!upload&&q.size>0
    const name=q.get('name')
    if((upload||download)&&!valid(name))invalid()
    if(upload&&q.size!==1||download&&(q.size!==2||!folders.includes(q.get('folder'))))invalid()
    if(active.has(slot))busy()
    active.add(slot)
    try{
      const headers={authorization:'Bearer '+keys[slot-1]}
      let body
      if(upload){
        if(req.headers['content-type']!=='application/octet-stream'||req.headers['content-encoding'])
          fail(415,'نوع فایل ارسالی معتبر نیست.')
        if(Number(req.headers['content-length'])>limit)large()
        body=await bytes(req.iterator({destroyOnReturn:false}),limit,large)
        headers['content-type']='application/octet-stream'
        headers['x-file-sha256']=digest(body)
        const hash=req.headers['x-file-sha256']
        if(hash!==undefined&&headers['x-file-sha256']!==hash)integrity()
      }
      const path='/transfers'+(q.size?'?'+q.toString():'')
      const result=await fetch('http://computer'+slot+':7920'+path,{
        method:upload?'POST':'GET',headers,body,redirect:'error',signal:AbortSignal.timeout(30000)
      }).catch(unavailable)
      const binary=download&&result.ok
      const data=await bytes(result.body,binary?limit:1200000,unavailable).catch(unavailable)
      if(!result.ok)workerError(parse(data)?.error)
      res.setHeader('Cross-Origin-Resource-Policy','same-origin')
      if(upload){
        const value=parse(data)
        if(!value?.ok||value.sha256!==headers['x-file-sha256']||value.size!==body.length)integrity()
        return {ok:true,sha256:value.sha256,size:body.length}
      }
      if(!download)return fileList(parse(data))
      const hash=digest(data)
      if(result.headers.get('content-type')!=='application/octet-stream'||hash!==result.headers.get('x-file-sha256'))integrity()
      const filename=encodeURIComponent(name).replace(/['()*]/g,ch=>'%'+ch.charCodeAt(0).toString(16))
      res.setHeader('Content-Security-Policy',"sandbox; default-src 'none'; frame-ancestors 'none'")
      res.setHeader('Content-Type','application/octet-stream')
      res.setHeader('Content-Disposition',"attachment; filename=\"download\"; filename*=UTF-8''"+filename)
      res.setHeader('X-File-Sha256',hash)
      res.setHeader('Content-Length',data.length)
      res.end(data)
    }finally{active.delete(slot)}
  }
}
