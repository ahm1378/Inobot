import {createHash,randomUUID} from 'node:crypto'
import {parseFragment} from 'parse5'
import {browserAsset,browserURL} from './public-page.mjs'
import {publicEndpoint} from './public-mcp.mjs'
import {isSecret} from './tools.mjs'
import {fail} from './store.mjs'

const invalid=()=>fail(400,'نشانی فایل عمومی OpenAPI 3 با فرمت JSON رو وارد کن.')
const denied=()=>fail(403,'این ابزار برای حساب تو فعال نیست.')
const changed=()=>fail(409,'اتصال یا فهرست ابزارها تغییر کرده. دوباره بررسی کن.')
const badArgs=()=>fail(400,'ورودی ابزار معتبر نیست. فقط دادهٔ عمومی وارد کن.')
const hash=v=>createHash('sha256').update(v).digest('hex')
const object=v=>!!v&&typeof v==='object'&&!Array.isArray(v)
const nameOk=v=>typeof v==='string'&&/^[a-zA-Z0-9._-]{1,100}$/.test(v)&&!['__proto__','prototype','constructor','.','..'].includes(v)
const sensitive=v=>isSecret(v)||/Bearer\s+|(?:password|token|key|secret|signature|session|cookie)\s*[:=]|(?:github_pat_|gh[pousr]_|eyJ)[\w.-]{12,}|[\w-]{40,}/i.test(v)
const privateField=name=>/(?:auth(?!or$)|password|passwd|cookie|secret|token|credential|session|signature|jwt|(?:api|access|client|private)[-_]?key|^key$|^code$|^pass$|^pin$|^otp$|callback|redirect|webhook|^url$|^uri$)/i.test(name)
const safeSegment=s=>/^[a-z0-9._~-]{1,100}$/i.test(s)&&s!=='.'&&s!=='..'&&!sensitive(s)&&
  !/^(?:login|logout|sign[-_]?out|auth|oauth|token|password|secret|session|key|api[-_]?key|delete|remove|revoke|reset|unsubscribe|activate|confirm|send)$/i.test(s)
const clean=text=>text.replace(/[\p{Cc}\p{Cf}]+/gu,' ').trim()
function documentUrl(raw){
  const url=publicEndpoint(raw)
  if(url.length>512||!new URL(url).pathname.split('/').every(s=>!s||safeSegment(s)))invalid()
  return url
}
const basePath=(raw,origin)=>{
  if(typeof raw!=='string'||!raw)return
  const path=raw.startsWith(origin+'/')||raw===origin?raw.slice(origin.length)||'/':raw
  if(path[0]!=='/'||path.includes('//')||path.length>500||!path.split('/').every(s=>!s||safeSegment(s)))return
  return path.replace(/\/$/,'')
}

// Follow at most one explicit same-origin link. No script evaluation, implicit
// endpoint probes, external references, forms, or user-supplied request headers.
function linkedSpec(source,url){
  const stack=[parseFragment(source.slice(0,48000))]
  while(stack.length){
    const node=stack.pop()
    if(node.tagName==='link'||node.tagName==='a'){
      const attrs=Object.fromEntries(node.attrs.map(a=>[a.name,a.value]))
      const href=attrs.href
      if(!href||href.startsWith('//')||/[?#\\%]|\.\./u.test(href)||
        !(attrs.rel==='service-desc'||/(?:^|\/)(?:openapi|swagger)(?:[-.]\d+)*\.json$/i.test(href)))continue
      try{
        const target=new URL(href,url)
        if(target.origin===new URL(url).origin)return documentUrl(target.href)
      }catch{}
    }
    for(let i=(node.childNodes?.length||0)-1;i>=0;i--)stack.push(node.childNodes[i])
  }
  invalid()
}

function resolve(doc,item,group){
  if(!object(item))return
  if(!Object.hasOwn(item,'$ref'))return item
  const prefix='#/components/'+group+'/'
  const key=typeof item.$ref==='string'&&item.$ref.startsWith(prefix)&&item.$ref.slice(prefix.length)
  const map=doc.components?.[group]
  if(nameOk(key)&&object(map)&&Object.hasOwn(map,key)&&object(map[key])&&!map[key].$ref)return map[key]
}
function scalar(v,type){
  if(type==='integer')return Number.isSafeInteger(v)
  if(type==='number')return Number.isFinite(v)
  if(type==='boolean')return typeof v==='boolean'
  return type==='string'&&typeof v==='string'&&v.length<=512&&v.isWellFormed()&&
    !/[\p{Cc}\p{Cf}]|https?:\/\/|@|%[a-f0-9]{2}/iu.test(v)&&!sensitive(v)
}
function shape(doc,p){
  const s=resolve(doc,p.schema,'schemas')
  if(!s||!['string','number','integer','boolean'].includes(s.type)||s.format==='password'||
     s.anyOf||s.oneOf||s.allOf||s.writeOnly||p.content||p.allowReserved)return
  const field={type:s.type}
  if(s.enum!==undefined){
    if(!Array.isArray(s.enum)||!s.enum.length||s.enum.length>24||!s.enum.every(v=>scalar(v,s.type)))return
    field.enum=s.enum
  }
  for(const key of ['minimum','maximum','minLength','maxLength'])if(Number.isFinite(s[key]))field[key]=s[key]
  return field
}

function operation(doc,origin,path,item){
  const op=item?.get
  if(!object(op)||item.$ref||op.$ref||op.requestBody||op.callbacks||op.deprecated)return
  const security=op.security===undefined?doc.security:op.security
  if(security!==undefined&&(!Array.isArray(security)||security.length&&!security.some(s=>object(s)&&!Object.keys(s).length)))return
  const servers=op.servers??item.servers??doc.servers??[{url:'/'}]
  if(!Array.isArray(servers))return
  const prefix=basePath(servers[0]?.url,origin)
  if(prefix===undefined||!path.startsWith('/')||path.includes('//')||path.length>512)return
  const placeholders=new Set()
  for(const part of path.split('/')){
    if(!part||safeSegment(part))continue
    if(!/^\{[\w.-]+\}$/.test(part))return
    placeholders.add(part.slice(1,-1))
  }
  const properties=Object.create(null),required=[],query=[]
  for(const group of [item.parameters??[],op.parameters??[]]){
    if(!Array.isArray(group)||group.length>32)return
    for(const entry of group){
      const p=resolve(doc,entry,'parameters')
      if(!p||!nameOk(p.name)||privateField(p.name)||!['query','path'].includes(p.in)||
         Object.hasOwn(properties,p.name)||placeholders.has(p.name)!==(p.in==='path')||
         (p.in==='path'&&p.required!==true))return
      const field=shape(doc,p)
      if(!field)return
      properties[p.name]=field
      if(p.required)required.push(p.name)
      if(p.in==='query')query.push(p.name)
    }
  }
  if([...placeholders].some(k=>!Object.hasOwn(properties,k)))return
  const inputSchema={type:'object',properties,required,additionalProperties:false}
  if(JSON.stringify(inputSchema).length>4096)return
  const tool=op.operationId??('get_'+path.replace(/[^\w]+/g,'_').replace(/^_|_$/g,''))
  if(!nameOk(tool)||sensitive(tool))return
  const summary=typeof op.summary==='string'?clean(op.summary).slice(0,160).toWellFormed():''
  const description='GET '+prefix+path+(summary&&!sensitive(summary)?' — '+summary:'')
  return {tool,description,inputSchema,path:prefix+path,query}
}

function toolsFrom(doc,url){
  if(!/^3\.[01]\.\d+$/.test(doc?.openapi)||!object(doc.paths))invalid()
  const origin=new URL(url).origin,tools=new Map()
  const entries=Object.entries(doc.paths)
  if(entries.length>2000)invalid()
  for(const [path,item] of entries){
    const op=operation(doc,origin,path,item)
    if(!op)continue
    if(tools.has(op.tool))invalid()
    tools.set(op.tool,op)
    if(tools.size===128)break
  }
  if(!tools.size)fail(400,'در این سرویس ابزار خواندن عمومی و سازگار پیدا نشد.')
  return [...tools.values()]
}

function requestUrl(service,op,args){
  if(!object(args)||op.inputSchema.required.some(k=>!Object.hasOwn(args,k)))badArgs()
  const query=new URLSearchParams()
  let path=op.path
  for(const [name,v] of Object.entries(args)){
    const props=op.inputSchema.properties
    if(!Object.hasOwn(props,name))badArgs()
    const f=props[name]
    if(!scalar(v,f.type)||(f.enum&&!f.enum.includes(v))||v.length<f.minLength||v.length>f.maxLength||
      v<f.minimum||v>f.maximum)badArgs()
    if(op.query.includes(name))query.set(name,String(v))
    else{
      if(!safeSegment(String(v)))badArgs()
      path=path.replaceAll('{'+name+'}',String(v))
    }
  }
  if(/[{}]/.test(path))badArgs()
  const origin=new URL(service.url).origin
  const raw=origin+path+(query.size?'?'+query:'')
  if(raw.length>2048)badArgs()
  return browserURL(raw)
}

export function createOpenApi(store,{env=process.env,asset=browserAsset}={}){
  const key='public-openapi-v1',previews=new Map()
  const reserved=new Set(),configured=JSON.parse(env.MCP_SERVERS||'{}')
  for(const value of [env.BASE_URL,...Object.values(configured).map(s=>s.url)])
    if(value&&URL.canParse(value))reserved.add(new URL(value).hostname)
  const visible=url=>!reserved.has(new URL(url).hostname)
  const saved=uid=>store.read(uid,key)||[]
  const active=uid=>saved(uid).filter(s=>visible(s.url)&&!Object.hasOwn(configured,s.id))
  const slot=(uid,url)=>JSON.stringify([uid,url])

  // browserAsset pins DNS to a validated public IP per GET, sends neither
  // cookies nor authorization, and returns redirects without following them.
  async function load(url,allowHtml,signal){
    if(!visible(url))denied()
    try{
      const data=await asset(browserURL(url),'document',signal)
      signal.throwIfAborted()
      if(data.location||!data.body||data.body.length>2_300_000)invalid()
      const type=data.headers['content-type'].split(';')[0].trim().toLowerCase()
      const text=new TextDecoder('utf-8',{fatal:true}).decode(data.body)
      if(allowHtml&&type==='text/html')return {link:linkedSpec(text,url)}
      if(!['application/json','text/plain'].includes(type))invalid()
      const doc=JSON.parse(text)
      return {doc,text}
    }catch(error){
      if(signal.aborted)fail(504,'مهلت پاسخ سرویس تموم شد.')
      if(error.public)throw error
      fail(502,'پاسخ سرویس قابل خواندن نبود.')
    }
  }

  return {
    async preview(uid,raw){
      let url=documentUrl(raw)
      const signal=AbortSignal.timeout(12000)
      let data=await load(url,true,signal)
      if(data.link){url=data.link;data=await load(url,false,signal)}
      const tools=toolsFrom(data.doc,url)
      const ref=slot(uid,url)
      previews.delete(ref)
      if(previews.size>=120)previews.delete(previews.keys().next().value)
      previews.set(ref,{expires:Date.now()+600000,hashes:new Map(tools.map(t=>[t.tool,hash(JSON.stringify(t))]))})
      return {url,tools:tools.map(({tool,description})=>({tool,description}))}
    },
    async addPublic(uid,raw,names){
      const url=documentUrl(raw),ref=slot(uid,url),preview=previews.get(ref)
      if(!Array.isArray(names)||!names.length||names.length>8||!names.every(nameOk)||new Set(names).size!==names.length)badArgs()
      if(!preview||Date.now()>=preview.expires||names.some(n=>!preview.hashes.has(n)))changed()
      const id='rest-'+new URL(url).hostname.slice(0,14).replaceAll('.','-')+'-'+hash(url).slice(0,16)
      if(Object.hasOwn(configured,id))denied()
      const before=saved(uid).find(s=>s.id===id)?.version
      const data=await load(url,false,AbortSignal.timeout(12000))
      const tools=toolsFrom(data.doc,url).filter(t=>names.includes(t.tool))
      const rows=saved(uid),old=rows.find(s=>s.id===id)
      if(previews.get(ref)!==preview||preview.expires<=Date.now()||old?.version!==before||old&&old.url!==url||
         tools.length!==names.length||tools.some(t=>preview.hashes.get(t.tool)!==hash(JSON.stringify(t))))changed()
      if(!old&&rows.length>=6)fail(409,'برای افزودن سرویس تازه، یکی از شش اتصال عمومی رو قطع کن.')
      store.put(uid,key,[...rows.filter(s=>s.id!==id),{id,url,tools,version:randomUUID()}])
      previews.delete(ref)
      return {id,url,tools:tools.map(t=>t.tool)}
    },
    list(uid){
      return active(uid).map(s=>({id:s.id,connected:true,publicUrl:s.url,version:s.version,tools:s.tools.map(t=>t.tool)}))
    },
    describe(uid){
      return active(uid).flatMap(s=>s.tools.map(({tool,description,inputSchema})=>({server:s.id,tool,description,inputSchema})))
    },
    async call(uid,{server,tool,arguments:args}){
      const current=()=>active(uid).find(s=>s.id===server)
      const service=current(),op=service?.tools.find(t=>t.tool===tool)
      if(!op)denied()
      const {text}=await load(requestUrl(service,op,args),false,AbortSignal.timeout(12000))
      if(service.version!==current()?.version)changed()
      if(isSecret(text))fail(502,'پاسخ سرویس شامل اطلاعات حساس بود.')
      return {text:clean(text).slice(0,8000).toWellFormed(),truncated:text.length>8000}
    },
    disconnect(uid,id){
      const rows=saved(uid),service=rows.find(s=>s.id===id)
      if(!service)denied()
      previews.delete(slot(uid,service.url))
      const rest=rows.filter(s=>s.id!==id)
      store.put(uid,key,rest.length?rest:null)
    }
  }
}
