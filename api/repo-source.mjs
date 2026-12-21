import {crc32,gunzipSync,gzipSync,inflateRawSync} from 'node:zlib'
import {fail} from './store.mjs'
import {isSecret} from './tools.mjs'

const MiB=1024**2, textLimit=16*MiB, archiveLimit=20*MiB, rawLimit=48*MiB, countLimit=12000
const utf8=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true})
const malformed=()=>fail(422,'بایگانی کد معتبر نیست. فایل ZIP یا tar.gz تازه بساز.')
const oversize=()=>fail(413,'مخزن بزرگه. بخشی از اون رو با حداکثر ۱۲ هزار فایل و ۱۶ مگابایت متن در یک فایل ZIP یا tar.gz تا ۲۰ مگابایت بفرست.')
const noSource=()=>fail(422,'فایل متنی قابل استفاده‌ای در این مخزن پیدا نشد.')
const privateName=/^(?:\.git|\.svn|\.hg|\.ssh|\.gnupg|\.aws|\.gcloud|\.azure|\.kube|\.docker|\.config|\.npmrc|\.pypirc|\.netrc|\.git-credentials|\.env(?:$|\..*)|id_(?:rsa|dsa|ecdsa|ed25519)|secrets?|credentials?|client_secret[^/]*|service[-_]account)(?:\.[^/]*)?$/i
const excluded=/^(?:node_modules|__pycache__|\.venv|\.tox|\.DS_Store|__MACOSX|\._.*)$|\.(?:pem|p12|pfx|key|keystore|jks|kdbx|sqlite3?|db|log|pyc)$/i
const secret=s=>isSecret(s)||/\b(?:github_pat_|gh[pousr]_|glpat-|npm_|pypi-|hf_|ya29\.|GOCSPX-)[\w-]{12,}|\b(?:ASIA|AKIA)[A-Z\d]{16}\b|\bBearer\s+[\w.~-]{16,}|-----BEGIN [A-Z ]*PRIVATE KEY-----|:\/\/[^\s/@:]+:[^\s/@]+@|\b(?:api[_-]?key|client[_-]?secret|auth[_-]?token|access[_-]?token|password|passwd|secret[_-]?key)["']?[ \t]*[:=][ \t]*["'][A-Za-z0-9+_/=.-]{12,}["']|^[ \t]*(?:export[ \t]+)?(?:api[_-]?key|client[_-]?secret|auth[_-]?token|access[_-]?token|password|passwd|secret[_-]?key)[ \t]*=[ \t]*[A-Za-z0-9+_/=-]{14,}[ \t]*$/im.test(s)
export function safeRepoText(text){
  return typeof text==='string'&&text.isWellFormed()&&!/[\0-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text)&&!secret(text)
}
export function safeRepoPath(name){
  if(typeof name!=='string'||!name||!name.isWellFormed()||Buffer.byteLength(name)>1024||/[\\:\p{Cc}\p{Bidi_Control}]/u.test(name)||secret(name))return false
  const parts=name.split('/')
  return parts.length<=64&&parts.every(p=>p&&Buffer.byteLength(p)<=255&&!/[. ]$/.test(p)&&
    !['__proto__','prototype','constructor'].includes(p)&&!privateName.test(p)&&!excluded.test(p))
}
function decode(b){
  try{return utf8.decode(b)}catch{malformed()}
}
const field=b=>decode(b.subarray(0,b.indexOf(0)<0?b.length:b.indexOf(0)))
function octal(b){
  const n=field(b).trim()
  if(!/^[0-7]+$/.test(n))malformed()
  return parseInt(n,8)
}
// PAX length values count bytes, not UTF-16 code units. Ignore timestamps,
// owner IDs and extended attributes. No archive paths ever touch the host.
function pax(b){
  let path
  for(let i=0;i<b.length;){
    const space=b.indexOf(32,i)
    if(space<=i||space-i>8)malformed()
    const n=Number(b.toString('latin1',i,space))
    if(!Number.isSafeInteger(n)||n<=space-i+2||i+n>b.length||b[i+n-1]!==10)malformed()
    const item=b.subarray(space+1,i+n-1),k=item.indexOf(61)
    if(k<1)malformed()
    const key=item.toString('latin1',0,k)
    if(key==='path')path=decode(item.subarray(k+1))
    if(key==='size'||key.startsWith('GNU.sparse'))malformed()
    i+=n
  }
  return path
}
function validate(files){
  const names=Object.keys(files)
  if(!names.length)noSource()
  if(names.length>countLimit)oversize()
  let bytes=0
  for(const name of names){
    if(!safeRepoPath(name)||!safeRepoText(files[name]))fail(422,'نام یا محتوای فایل در این پروژه مجاز نیست.')
    if((bytes+=Buffer.byteLength(files[name]))>textLimit)oversize()
    for(let i=name.indexOf('/');i>=0;i=name.indexOf('/',i+1))if(Object.hasOwn(files,name.slice(0,i)))malformed()
  }
}

// Standard single-disk ZIP (stored or deflated). Validate central and local
// metadata against each other before inflating. Never materialize symlinks.
function *zipEntries(buf){
  const u16=i=>buf.readUInt16LE(i),u32=i=>buf.readUInt32LE(i)
  let end=buf.length-22
  const earliest=Math.max(0,end-65535)
  while(end>=earliest&&(u32(end)!==0x06054b50||end+22+u16(end+20)!==buf.length))end--
  if(end<earliest||u32(end+4)!==0||u16(end+8)!==u16(end+10))malformed()
  const count=u16(end+10),central=u32(end+16),rows=[]
  if(count>36000)oversize()
  if(central+u32(end+12)!==end)malformed()
  let p=central,expanded=0
  for(let i=0;i<count;i++){
    if(p+46>end||u32(p)!==0x02014b50||u16(p+34)!==0)malformed()
    const flags=u16(p+8),method=u16(p+10),crc=u32(p+16),length=u32(p+20),size=u32(p+24)
    const n=u16(p+28),next=p+46+n+u16(p+30)+u16(p+32),attrs=u32(p+38),loc=u32(p+42)
    // Only UTF-8, deflate level and streaming data descriptor flags are supported.
    if(flags&~0x080e||![0,8].includes(method)||n===0||n>4096||next>end)malformed()
    if((expanded+=size)>rawLimit)oversize()
    if(loc+30+n>central||u32(loc)!==0x04034b50||u16(loc+6)!==flags||u16(loc+8)!==method||u16(loc+26)!==n)malformed()
    const nameBytes=buf.subarray(p+46,p+46+n)
    if(!nameBytes.equals(buf.subarray(loc+30,loc+30+n)))malformed()
    const start=loc+30+n+u16(loc+28),stop=start+length
    if(stop>central||method===0&&length!==size)malformed()
    for(const [j,value] of [crc,length,size].entries()){
      const local=u32(loc+14+j*4)
      if(local!==value&&(!(flags&8)||local!==0))malformed()
    }
    const name=decode(nameBytes),mode=attrs>>>28
    const type=name.endsWith('/')||mode===4||attrs&16?53:mode===8||mode===0?48:50
    rows.push({loc,start,stop,name,type,size,crc,method,flags})
    p=next
  }
  if(p!==end)malformed()
  rows.sort((a,b)=>a.loc-b.loc)
  for(const [i,{loc,start,stop,name,type,size,crc,method,flags}] of rows.entries()){
    if(!i&&loc!==0)malformed()
    const boundary=rows[i+1]?.loc??central
    let pos=stop
    if(flags&8){
      if(boundary-pos===16&&u32(pos)===0x08074b50)pos+=4
      if(boundary-pos!==12||u32(pos)!==crc||u32(pos+4)!==stop-start||u32(pos+8)!==size)malformed()
      pos+=12
    }
    if(pos!==boundary)malformed()
    let b=buf.subarray(start,stop)
    if(method===8){
      let out
      try{out=inflateRawSync(b,{maxOutputLength:Math.max(1,size),info:true})}catch{malformed()}
      if(out.engine.bytesWritten!==b.length)malformed()
      b=out.buffer
    }
    if(b.length!==size||crc32(b)!==crc)malformed()
    yield {name,b,type}
  }
}

function *tarEntries(buffer){
  let raw
  try{raw=gunzipSync(buffer,{maxOutputLength:rawLimit})}
  catch(e){if(e.code==='ERR_BUFFER_TOO_LARGE')oversize();malformed()}
  let next,headers=0,offset=0
  while(offset+512<=raw.length){
    const h=raw.subarray(offset,offset+512)
    if(!h.some(Boolean))break
    if(++headers>36000)oversize()
    const sum=h.reduce((n,c,i)=>n+(i>=148&&i<156?32:c),0)
    if(sum!==octal(h.subarray(148,156)))malformed()
    const size=octal(h.subarray(124,136)),type=h[156]
    const b=raw.subarray(offset+512,offset+512+size)
    offset+=512+Math.ceil(size/512)*512
    if(offset>raw.length)malformed()
    if([120,103,76,75].includes(type)){
      if(size>65536)malformed()
      if(type===120)next=pax(b)
      if(type===76)next=field(b)
      continue
    }
    const prefix=h.toString('latin1',257,263)==='ustar\0'?field(h.subarray(345,500)):''
    yield {name:next??((prefix?prefix+'/':'')+field(h.subarray(0,100))),b,type}
    next=undefined
  }
  if(offset+1024>raw.length||raw.subarray(offset).some(Boolean)||next!==undefined)malformed()
}

export function unpackRepo(buffer){
  if(!Buffer.isBuffer(buffer))malformed()
  if(buffer.length>archiveLimit)oversize()
  const source=buffer[0]===80&&buffer[1]===75?zipEntries(buffer):tarEntries(buffer)
  let total=0,omitted=0
  const entries=[],dirs=new Set()
  for(const {name:original,b,type} of source){
    const name=original.replace(/^(?:\.\/)+/,'')
    if(name.startsWith('/')||name.split('/').includes('..')||/^[A-Za-z]:|[\\\0]/.test(name))malformed()
    if(type===53){dirs.add(name.replace(/\/$/,''));continue}
    if(++total>countLimit)oversize()
    if(type!==0&&type!==48||!safeRepoPath(name)){omitted++;continue}
    entries.push([name,b])
  }
  const root=entries[0]?.[0].split('/')[0]
  const strip=root&&!dirs.has('')&&dirs.has(root)&&entries.every(([name])=>name.startsWith(root+'/'))?root.length+1:0
  const files={}
  let bytes=0
  for(const [path,b] of entries){
    const name=path.slice(strip)
    if(Object.hasOwn(files,name))malformed()
    let content
    try{content=utf8.decode(b)}catch{omitted++;continue}
    if(!safeRepoText(content)){omitted++;continue}
    if((bytes+=b.length)>textLimit)oversize()
    files[name]=content
  }
  validate(files)
  return {files,omitted}
}

export function packRepo(files){
  validate(files)
  const blocks=[]
  function append(path,body,type){
    const h=Buffer.alloc(512)
    const oct=(i,n,v)=>h.write(v.toString(8).padStart(n-1,'0')+'\0',i,n,'ascii')
    h.write(path)
    oct(100,8,0o644);oct(108,8,0);oct(116,8,0);oct(124,12,body.length);oct(136,12,0)
    h.fill(32,148,156);h.write(type,156);h.write('ustar\0',257);h.write('00',263)
    h.write(h.reduce((n,c)=>n+c,0).toString(8).padStart(6,'0')+'\0 ',148)
    blocks.push(h,body,Buffer.alloc((512-body.length%512)%512))
  }
  for(const [i,name] of Object.keys(files).sort().entries()){
    const long=Buffer.byteLength(name)>100
    if(long){
      const suffix=' path='+name+'\n'
      let n=Buffer.byteLength(suffix)
      while(n!==Buffer.byteLength(n+suffix))n=Buffer.byteLength(n+suffix)
      append('PaxHeader/'+i,Buffer.from(n+suffix),'x')
    }
    append(long?'PaxFile/'+i:name,Buffer.from(files[name]),'0')
  }
  const bytes=Buffer.concat([...blocks,Buffer.alloc(1024)])
  if(bytes.length>rawLimit)oversize()
  const archive=gzipSync(bytes,{level:3})
  if(archive.length>archiveLimit)oversize()
  return archive
}

const sha=/^[0-9a-f]{40}$/i
export function parseRepoURL(url){
  const invalid=()=>fail(400,'لینک مستقیم مخزن عمومی GitHub رو بدون کلید یا مشخصات ورود وارد کن.')
  if(typeof url!=='string'||url.length>420||secret(url))invalid()
  const m=/^https:\/\/github\.com\/([a-z0-9-]{1,39})\/([a-z0-9._-]{1,104})(?:(?:\/tree\/|\/commit\/|#|@)([a-z0-9_.\/-]{1,210}?))?\/?$/i.exec(url)
  if(!m)invalid()
  const [,owner,slug,ref='HEAD']=m,repo=slug.replace(/\.git$/i,'')
  if(!repo||repo==='.'||repo.includes('..')||ref.split('/').some(s=>!s||s.startsWith('.')||s.includes('..')))invalid()
  return {owner,repo,ref}
}
async function download(url,accept,max,signal){
  try{
    const r=await fetch(url,{headers:{accept,'user-agent':'Hamrah-repo'},redirect:'error',credentials:'omit',
      signal:AbortSignal.any([signal,AbortSignal.timeout(45000)].filter(Boolean))})
    if(!r.ok||Number(r.headers.get('content-length'))>max){
      await r.body?.cancel()
      if(r.ok)oversize()
      if(r.status===404||r.status===422)fail(404,'مخزن عمومی یا نسخهٔ درخواستی پیدا نشد.')
      if(r.status===403||r.status===429)fail(429,'دسترسی به مخزن فعلاً محدود شده. کمی بعد دوباره امتحان کن.')
      throw Error()
    }
    const chunks=[]
    let n=0
    for await(const b of r.body){
      if((n+=b.length)>max)oversize()
      chunks.push(b)
    }
    return Buffer.concat(chunks)
  }catch(e){
    signal?.throwIfAborted()
    if(e.public)throw e
    fail(503,'دریافت مخزن از GitHub فعلاً مقدور نیست.')
  }
}
export async function fetchRepo(url,signal){
  const {owner,repo,ref}=parseRepoURL(url),project=owner+'/'+repo
  const commit=sha.test(ref)?ref.toLowerCase():(await download('https://api.github.com/repos/'+project+'/commits/'+encodeURIComponent(ref),
    'application/vnd.github.sha',256,signal)).toString().trim()
  if(!sha.test(commit))fail(503,'شناسهٔ نسخهٔ مخزن قابل تأیید نبود.')
  const archive=await download('https://codeload.github.com/'+project+'/tar.gz/'+commit,'application/octet-stream',archiveLimit,signal)
  return {...unpackRepo(archive),commit}
}
