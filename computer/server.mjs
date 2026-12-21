import http from 'node:http'
import {randomUUID,timingSafeEqual} from 'node:crypto'
import {constants,link,mkdir,open} from 'node:fs/promises'
import {isIP} from 'node:net'
import {firefox} from 'playwright-core'
import {desktop,frame,manual,fields,checkText,firefoxActive,focusFirefox,reject} from './desktop.mjs'
import {pageAction} from './page.mjs'
import {createForms} from './form.mjs'
import {transfer} from './transfers.mjs'

const auth=Buffer.from('Bearer '+process.env.COMPUTER_TOKEN)
delete process.env.COMPUTER_TOKEN
const proxy=process.env.HTTPS_PROXY
if(!/^Bearer [a-f0-9]{64}$/i.test(auth.toString())||!proxy||process.getuid()!==1000)
  throw Error('Invalid computer configuration')
process.umask(0o077)

// DNS, redirects and the final address are checked by the isolated egress proxy.
function publicURL(raw){
  if(typeof raw!=='string'||raw.length>2048||!/^https:\/\/[a-z\d.-]+(?::443)?(?:[/?#]|$)/i.test(raw)||
     /[\s\\\p{Cc}\u202a-\u202e\u2066-\u2069]/u.test(raw)||!URL.canParse(raw))reject()
  const url=new URL(raw),host=url.hostname
  if(url.username||url.password||url.port||host.length>253||!host.includes('.')||isIP(host)||
    host.split('.').some(s=>!/^[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?$/.test(s))||
    /\.(?:arpa|local|localhost|localdomain|internal|intranet|lan|home|corp|private|onion|test|invalid|example|svc|cluster)$/.test(host))reject('blocked')
  return url
}

async function report({name,text}){
  if(typeof name!=='string'||!/^[\p{L}\p{N}][\p{L}\p{N} _.-]{0,80}\.(txt|md|csv)$/u.test(name)||
    Buffer.byteLength(name)>255||typeof text!=='string'||!text.trim()||text.length>16000||
    !text.isWellFormed()||/[\0-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text))reject()
  let dir,file
  try{
    await mkdir('/work/Reports',{mode:0o700,recursive:true})
    dir=await open('/work/Reports',constants.O_DIRECTORY|constants.O_NOFOLLOW)
    if((await dir.stat()).uid!==process.getuid())reject('exists')
    // Resolve through the open directory handle even if someone renames it.
    const dest='/proc/self/fd/'+dir.fd+'/'+name
    const safe=constants.O_NOFOLLOW|constants.O_NONBLOCK
    const bytes=Buffer.from(text)
    try{
      file=await open(dest,safe|constants.O_RDWR|constants.O_EXCL|constants.O_CREAT,0o600)
      await file.writeFile(bytes)
      await file.sync()
    }catch(error){
      if(error.code!=='EEXIST')throw error
      file=await open(dest,safe|constants.O_RDONLY)
    }
    const meta=await file.stat()
    if(!meta.isFile()||meta.uid!==process.getuid()||meta.nlink!==1||meta.size!==bytes.length)reject('exists')
    const copy=Buffer.alloc(bytes.length)
    const {bytesRead}=await file.read(copy,0,copy.length,0)
    if(bytesRead!==bytes.length||!bytes.equals(copy))reject('exists')
    return {ok:true,verified:true,name}
  }catch{reject('exists')}
  finally{await file?.close(); await dir?.close()}
}

let context,selected,agentActive=false
const privatePages=new WeakSet()
const privateFields=new WeakMap()
const forms=createForms()
async function downloadFile(d){
  if(agentActive){
    await d.cancel().catch(()=>{})
    await d.delete()
    return
  }
  const path=await d.path()
  if(!path)return
  const name=d.suggestedFilename().replace(/[\\/\p{Cc}\u202a-\u202e\u2066-\u2069]/gu,'_').replace(/^[. ]+/,'')
  const target=Buffer.byteLength(name)<=210&&name?name:'download-'+randomUUID()
  // Playwright deletes temporary downloads on shutdown. Keep a second link
  // with the display name and never overwrite a local file.
  try{await link(path,'/work/Downloads/'+target)}
  catch(e){
    if(e.code!=='EEXIST')throw e
    await link(path,'/work/Downloads/'+randomUUID()+'-'+target)
  }
  await d.delete()
}
async function start(){
  if(context)return
  const ctx=await firefox.launchPersistentContext('/work/profile',{
    headless:false,viewport:null,proxy:{server:proxy},timeout:20000,
    acceptDownloads:true,downloadsPath:'/work/Downloads',serviceWorkers:'block',
    handleSIGINT:false,handleSIGTERM:false,handleSIGHUP:false,
    firefoxUserPrefs:{
      'media.peerconnection.enabled':false,'network.prefetch-next':false,
      'network.dns.disablePrefetch':true,'network.http.speculative-parallel-limit':0,
      'network.proxy.allow_hijacking_localhost':true,'network.proxy.no_proxies_on':'',
      'dom.webnotifications.enabled':false,'geo.enabled':false,'signon.rememberSignons':false,
      'browser.sessionstore.resume_from_crash':false,'browser.shell.checkDefaultBrowser':false
    }
  })
  context=ctx
  ctx.setDefaultTimeout(4500)
  ctx.setDefaultNavigationTimeout(15000)
  ctx.once('close',()=>{if(context===ctx){context=null;selected=null}})
  function track(page){
    selected=page
    page.on('download',d=>void downloadFile(d).catch(()=>{}))
  }
  ctx.on('page',track)
  ctx.pages().forEach(track)
  if(!selected)await ctx.newPage()
  await selected.bringToFront()
  await focusFirefox(true).catch(()=>{})
}
async function closeBrowser(){
  if(context)await context.close()
  context=null
  selected=null
}

async function bounded(operation,fallback){
  let timer
  try{return await Promise.race([operation.catch(()=>fallback),
    new Promise(resolve=>{timer=setTimeout(()=>resolve(fallback),1400)})])}
  finally{clearTimeout(timer)}
}
async function currentPage(){
  const pages=context?.pages().filter(p=>!p.isClosed())||[]
  if(!pages.length)reject('closed')
  if(pages.length===1)return selected=pages[0]
  // Tab switches performed directly through X11 do not emit a Playwright page event.
  const states=await Promise.all(pages.map(p=>bounded(p.evaluate(()=>{
    return document.hidden?0:document.hasFocus()?2:1
  }),0)))
  const active=pages[states.indexOf(2)]||
    (states[pages.indexOf(selected)]===1?selected:pages[states.indexOf(1)])
  if(!active||active.isClosed())reject('stale')
  return selected=active
}
async function status(){
  if(!context?.pages().length)return {open:false,origin:'',title:''}
  const page=await currentPage()
  let origin='',title=''
  try{
    origin=publicURL(page.url()).origin
    const raw=privatePages.has(page)?'':await bounded(page.title(),'')
    if(!/[\\/]|@|(?:bearer|token|secret|password|passcode|otp|api[ _-]?key|session|رمز|کد تأیید)|[a-z\d_-]{24,}|\p{Nd}{6}/iu.test(raw))
      title=raw.replace(/[\p{Cc}\u202a-\u202e\u2066-\u2069]/gu,' ').trim().slice(0,120)
  }catch{}
  return {open:true,origin,title}
}
async function privateInput(text,origin){
  checkText(text,256)
  const page=await currentPage()
  if(publicURL(page.url()).origin!==origin)reject('stale')
  if(!await firefoxActive().catch(()=>false))reject('login')
  const frames=page.frames()
  const targets=await Promise.all(frames.map(f=>bounded(f.evaluateHandle(expected=>{
    if(location.origin!==expected)return null
    let el=document.activeElement
    while(el?.shadowRoot?.activeElement)el=el.shadowRoot.activeElement
    if(!document.hasFocus()||document.hidden||!el||el.disabled||el.readOnly)return null
    return el.matches('textarea,input:is([type=text],[type=tel],[type=number],[type=password],[type=email],[type=search],[type=url],:not([type]))')?el:null
  },origin),null)))
  let retained
  try{
    const index=targets.findIndex(t=>t?.asElement())
    const target=frames[index],field=targets[index]
    if(!target||target.isDetached()||page.isClosed())reject('login')
    if(publicURL(page.url()).origin!==origin||publicURL(target.url()).origin!==origin||!await firefoxActive())reject('stale')
    privatePages.add(page)
    // Validate and write synchronously in the specific frame. No global
    // key event can land in a different window while waiting on another tab.
    const typed=await field.evaluate((el,{origin,text})=>{
      let active=document.activeElement
      while(active?.shadowRoot?.activeElement)active=active.shadowRoot.activeElement
      if(location.origin!==origin||top.location.origin!==origin||active!==el||!el.isConnected||
        el.disabled||el.readOnly||document.hidden||!document.hasFocus()||
        !el.checkVisibility({opacityProperty:true,visibilityProperty:true})||!el.getClientRects().length)return false
      const prototype=el instanceof HTMLInputElement?HTMLInputElement.prototype:HTMLTextAreaElement.prototype
      const setter=Object.getOwnPropertyDescriptor(prototype,'value').set
      const start=el.selectionStart??0,end=el.selectionEnd??el.value.length
      setter.call(el,el.value.slice(0,start)+text+el.value.slice(end))
      if(el.selectionStart!==null)el.setSelectionRange(start+text.length,start+text.length)
      el.dispatchEvent(new InputEvent('input',{bubbles:true,composed:true,inputType:'insertText'}))
      return true
    },{origin,text}).catch(()=>false)
    if(!typed)reject('login')
    const fields=privateFields.get(page)||[]
    retained=field
    fields.push(field)
    if(fields.length>12)await fields.shift().dispose().catch(()=>{})
    privateFields.set(page,fields)
  }finally{await Promise.all(targets.map(t=>t&&t!==retained?t.dispose().catch(()=>{}):null))}
}

async function privateFormActive(page){
  const fields=privateFields.get(page)||[]
  for(const field of fields){
    const active=field.evaluate(el=>el.isConnected&&el.checkVisibility({opacityProperty:true,visibilityProperty:true}))
      .catch(e=>!/destroyed|disposed|does not belong|different document|detached|context.*closed|cannot find context/i.test(e.message))
    if(await bounded(active,true))return true
  }
  privateFields.delete(page)
  await Promise.all(fields.map(f=>f.dispose().catch(()=>{})))
  return false
}

async function action(a){
  if(a.kind==='report'){fields(a,'name','text');return report(a)}
  if(a.kind==='status'){fields(a);return status()}
  if(a.kind==='form_scan'||a.kind==='form_fill'){
    try{
      const page=await currentPage()
      if(publicURL(page.url()).origin!==a.origin||!await firefoxActive().catch(()=>false))reject('stale')
      if(await privateFormActive(page))reject('login')
      if(a.kind==='form_fill')privatePages.add(page)
      return await forms.action(page,a)
    }catch(error){await forms.reset();throw error}
  }
  await forms.reset()
  if(a.kind==='observe'||a.kind==='interact'||a.kind==='linkedin_jobs'){
    const page=await currentPage()
    publicURL(page.url())
    if(forms.privateActive(page)||await privateFormActive(page))reject('login')
    if(a.kind==='linkedin_jobs'){
      fields(a,'query')
      checkText(a.query,150)
      if(!await firefoxActive().catch(()=>false))reject('stale')
    }
    agentActive=true
    try{return await pageAction(page,a)}
    finally{agentActive=false}
  }
  if(a.kind==='private'){
    fields(a,'text','origin')
    await privateInput(a.text,a.origin)
  }else if(['open','focus','restart','back','reload'].includes(a.kind)){
    let url
    if(a.kind==='open'){fields(a,'url');url=publicURL(a.url)}
    else fields(a)
    if(a.kind==='restart')await closeBrowser()
    if(!['back','reload'].includes(a.kind))await start()
    const page=await currentPage()
    await page.bringToFront()
    await focusFirefox(false).catch(()=>{})
    if(url)await page.goto(url.href,{waitUntil:'domcontentloaded'})
    if(a.kind==='back')await page.goBack({waitUntil:'domcontentloaded'})
    if(a.kind==='reload')await page.reload({waitUntil:'domcontentloaded'})
  }else await manual(a)
  return {ok:true}
}

function reply(res,status,data){
  const jpeg=Buffer.isBuffer(data)
  res.writeHead(status,{'Content-Type':jpeg?'image/jpeg':'application/json; charset=utf-8',
    'Cache-Control':'private, no-store','X-Content-Type-Options':'nosniff','Connection':'close'})
  res.end(jpeg?data:JSON.stringify(data))
}
async function readAction(req){
  if(!/^application\/json(?:;|$)/i.test(req.headers['content-type']||''))reject()
  let size=0
  const chunks=[]
  for await(const part of req){
    if((size+=part.length)>1250000)reject()
    chunks.push(part)
  }
  const a=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks)))
  if(!a||typeof a.kind!=='string'||a.kind.length>24||(size>100000&&a.kind!=='form_fill'))reject()
  return a
}
const codes={closed:409,invalid:400,stale:409,login:409,blocked:403,exists:409,failed:422,busy:409}
let busy=false,stopping=false,transferring=false
const server=http.createServer({requestTimeout:10000,headersTimeout:5000},async(req,res)=>{
  try{
    if(req.method==='GET'&&req.url==='/health'&&req.socket.remoteAddress==='127.0.0.1')
      return reply(res,200,{ok:true})
    const header=Buffer.from(req.headers.authorization||'')
    if(header.length!==auth.length||!timingSafeEqual(header,auth)||req.headersDistinct.authorization.length!==1)
      return reply(res,401,{error:'blocked'})
    if(req.url.split('?',1)[0]==='/transfers'){
      if(transferring||stopping)reject('busy')
      transferring=true
      try{return await transfer(req,res)}
      finally{transferring=false}
    }
    if(req.method==='GET'&&req.url==='/frame')return reply(res,200,await frame())
    if(req.method!=='POST'||req.url!=='/action')return reply(res,404,{error:'invalid'})
    const a=await readAction(req).catch(()=>reject())
    if(busy||stopping)reject('busy')
    busy=true
    // A frozen renderer must not hold the user's desktop indefinitely.
    const watchdog=setTimeout(()=>void stop(1),a.kind==='open'?41000:26000).unref()
    try{reply(res,200,await action(a))}
    finally{clearTimeout(watchdog);busy=false}
  }catch(error){
    const code=Object.hasOwn(codes,error?.code)?error.code:'failed'
    reply(res,codes[code],{error:code})
  }
})
let stopDesktop
async function stop(exitCode){
  if(stopping)return
  stopping=true
  server.close()
  setTimeout(()=>process.exit(1),8500).unref()
  await closeBrowser().catch(()=>{})
  stopDesktop?.()
  process.exit(exitCode)
}
for(const signal of ['SIGINT','SIGTERM','SIGHUP'])process.on(signal,()=>void stop(0))
stopDesktop=await desktop(()=>void stop(1))
server.listen(7920,'0.0.0.0')
