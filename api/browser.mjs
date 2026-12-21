import {createHash} from 'node:crypto'
import {browserURL,browserAsset} from './public-page.mjs'
import {fail} from './store.mjs'
import {screenAction} from '../devices/screen-protocol.mjs'

const width=1280,height=800
const missing=()=>fail(409,'اول یک صفحه در مرورگر باز کن.')
const stale=()=>fail(409,'صفحه تغییر کرده. لینک رو دوباره بررسی کن.')
const unavailable=()=>fail(503,'این صفحه در مرورگر عمومی باز نشد. لینک مستقیم یک صفحهٔ عمومی رو امتحان کن.')
const safeUrl=url=>{try{return browserURL(url)}catch{return ''}}
const nameOf=page=>safeUrl(page.url())
const clean=(value,n)=>String(value||'').replace(/[\p{Cc}\u202a-\u202e\u2066-\u2069]/gu,' ').replace(/\s+/g,' ').trim().slice(0,n)
const attach=async url=>(await import('playwright-core')).firefox.connect(url,{timeout:6500})
export const linkRef=(url,href)=>createHash('sha256').update(url+'\n'+href).digest('hex').slice(0,12)

export function createBrowser({env={},slotFor,connect=attach,asset=browserAsset,now=Date.now,isolatedReader=false}){
  const keys=[1,2,3].map(n=>env['BROWSER_TOKEN_'+n])
  const enabled=keys.every(k=>/^[a-f0-9]{64}$/.test(k||''))&&new Set(keys).size===3
  const sessions=new Map()
  const slotForUser=uid=>enabled&&slotFor(uid)
  const status=uid=>{
    const s=sessions.get(uid)
    return {enabled:!!slotForUser(uid),url:s?.url||'',title:s?.title||'',busy:!!s?.busy,back:!!s?.past?.length}
  }
  async function stop(uid){
    const s=sessions.get(uid)
    if(!s)return
    sessions.delete(uid)
    s.controller.abort()
    await s.browser?.close().catch(()=>{})
  }
  const timer=setInterval(()=>{
    for(const [uid,s] of sessions)if(s.last+12*60000<=now())void stop(uid)
  },30000).unref()
  function close(){clearInterval(timer);return Promise.all([...sessions.keys()].map(stop))}
  function allocate(uid){
    const slot=slotForUser(uid)
    if(!slot)fail(409,'مرورگر هنوز فعال نشده.')
    let s=sessions.get(uid)
    if(!s){
      s={slot,last:now(),controller:new AbortController(),past:[],url:'',title:''}
      sessions.set(uid,s)
    }
    return s
  }
  async function ensure(uid,s){
    if(s.page)return
    const browser=await connect('ws://browse'+s.slot+':7900/'+keys[s.slot-1])
    if(s.controller.signal.aborted){await browser.close();stale()}
    s.browser=browser
    browser.on('disconnected',()=>{if(sessions.get(uid)===s){sessions.delete(uid);s.controller.abort()}})
    const context=await browser.newContext({viewport:{width,height},locale:'fa-IR',serviceWorkers:'block',
      acceptDownloads:false,javaScriptEnabled:false,permissions:[],ignoreHTTPSErrors:false})
    s.page=await context.newPage()
    s.page.setDefaultTimeout(4500)
    context.on('page',p=>{if(p!==s.page)void p.close().catch(()=>{})})
    await context.routeWebSocket('**/*',ws=>ws.close())
    await context.route('**/*',async route=>{
      try{
        const r=route.request()
        const kind=r.resourceType()
        const q=s.quota
        if(!q||r.method()!=='GET'||r.frame()!==s.page.mainFrame()||++q.requests>70||
          q.bytes>10000000||q.deadline<now()||!['document','image','stylesheet','font'].includes(kind))throw Error()
        const url=browserURL(r.url())
        if(kind==='document'){
          if(url!==q.next||++q.hops>5)throw Error()
          q.next=null
        }
        // Never forward cookies, client-supplied headers, login data, or POSTs.
        const result=await asset(url,kind,AbortSignal.any([AbortSignal.timeout(8500),s.controller.signal]))
        if(s.quota!==q||s.controller.signal.aborted)throw Error()
        if(result.location){
          if(kind!=='document'||isolatedReader&&new URL(result.location).origin!==new URL(url).origin)throw Error()
          q.next=browserURL(result.location)
          return await route.fulfill({status:302,headers:{location:q.next},body:''})
        }
        if((q.bytes+=result.body.length)>12500000)throw Error()
        if(kind==='document')q.loaded=url
        await route.fulfill({status:200,...result})
      }catch{await route.abort().catch(()=>{})}
    })
  }
  async function observe(s,offset=0){
    if(!s.url||!s.page)missing()
    if(s.url!==nameOf(s.page))stale()
    const value=await s.page.evaluate(start=>{
      const primary=document.querySelector('main,article,[role=main]')||document.body
      // Firefox may concatenate headings and paragraphs before the stylesheet
      // finishes loading. Preserve block boundaries for evidence selection.
      const parts=[]
      const blocks='p,li,h1,h2,h3,h4,h5,h6,article,section,div,td,th,blockquote,pre,dl,dt,dd,main,aside,nav,header,footer'
      const walker=document.createTreeWalker(primary,NodeFilter.SHOW_TEXT)
      let prev,visited=0
      while(walker.nextNode()&&++visited<=40000){
        const node=walker.currentNode,el=node.parentElement
        if(!el||el.closest('script,style,noscript,template,nav,[hidden],[aria-hidden=true]')||
            !el.getClientRects().length||getComputedStyle(el).visibility!=='visible')continue
        const block=el.closest(blocks)
        if(block!==prev){
          const sameRow=block?.matches('td,th')&&prev?.matches('td,th')&&block.closest('tr')===prev.closest('tr')
          parts.push(sameRow?' | ':'\n')
        }
        parts.push(node.nodeValue.replace(/\s+/gu,' '))
        prev=block
      }
      const txt=(parts.join('').trim()||primary.innerText||'').replace(/[^\S\n]+/gu,' ').replace(/ *\n[\s\n]*/gu,'\n').trim()
      const links=[]
      const seen=new Set()
      for(const root of primary===document.body?[primary]:[primary,document.body]){
        for(const a of root.querySelectorAll('a[href]')){
          if(links.length>=36)break
          const label=a.innerText?.trim()
          if(!label||a.href.length>2048||seen.has(a.href)||!a.getClientRects().length)continue
          seen.add(a.href)
          links.push({label:label.slice(0,100),href:a.href})
        }
      }
      return {text:txt.slice(start,start+4800),more:txt.length>start+4800,links,title:document.title.slice(0,180)}
    },offset)
    if(s.url!==nameOf(s.page))stale()
    s.title=clean(value.title,180)
    s.links=[]
    for(const {label,href} of value.links){
      const url=safeUrl(href)
      if(!url||url===s.url||s.links.some(l=>l.url===url))continue
      s.links.push({ref:linkRef(s.url,url),label:clean(label,80),url})
    }
    return {url:s.url,title:s.title,text:value.text.split('\n').map(line=>clean(line,4800)).join('\n').trim(),...(value.more?{nextOffset:offset+4800}:{}),
      links:s.links.slice(0,20).map(({ref,label,url})=>({ref,label,site:new URL(url).hostname}))}
  }
  async function go(s,raw,back=false){
    const url=browserURL(raw)
    const previous=s.url
    s.quota={requests:0,bytes:0,hops:0,deadline:now()+16000,next:url}
    s.url='';s.title='';s.links=[]
    const result=await s.page.goto(url,{waitUntil:'domcontentloaded',timeout:15500})
    const final=nameOf(s.page)
    if(!result?.ok()||!final||s.quota.loaded!==final)unavailable()
    if(back)s.past.pop()
    else if(previous&&previous!==final)s.past=[...s.past,previous].slice(-30)
    s.url=final
    return observe(s)
  }
  function preview(uid,ref){
    const s=sessions.get(uid)
    if(!s?.url||s.busy||nameOf(s.page)!==s.url)missing()
    if(ref==null)return s.url
    return s.links?.find(l=>l.ref===ref)?.url||stale()
  }
  async function action(uid,a){
    const s=allocate(uid)
    if(s.busy)fail(409,'صبر کن صفحه باز بشه.')
    s.last=now()
    s.busy=true
    try{
      if(a.kind==='open'){
        browserURL(a.url)
        await ensure(uid,s)
        return await go(s,a.url)
      }
      if(!s.page||!s.url)missing()
      if(s.url!==nameOf(s.page))stale()
      if(a.kind==='read'){
        if(a.url!==s.url)stale()
        return await observe(s,a.offset||0)
      }
      if(a.kind==='follow'){
        const link=s.links?.find(l=>l.ref===a.ref)
        if(!link||link.url!==a.url)stale()
        return await go(s,link.url)
      }
      if(a.kind==='back'&&s.past.length)return await go(s,s.past.at(-1),true)
      if(a.kind==='reload')return await go(s,s.url)
      screenAction(a)
      if(a.kind==='scroll'){
        await s.page.evaluate(delta=>window.scrollBy(0,delta),a.delta)
        return {ok:true}
      }
      if(a.kind==='click'||a.kind==='doubleClick'){
        const url=await s.page.evaluate(([x,y])=>document.elementFromPoint(x,y)?.closest('a[href]')?.href||'',
          [Math.round(a.x*(width-1)),Math.round(a.y*(height-1))])
        if(!url)fail(400,'یک پیوند رو انتخاب کن.')
        return await go(s,url)
      }
      fail(400,'در مرورگر عمومی می‌تونی لینک باز کنی و صفحه رو پیمایش کنی.')
    }catch(error){
      if(!s.url&&sessions.get(uid)===s)await stop(uid)
      if(error.public)throw error
      unavailable()
    }finally{s.busy=false}
  }
  async function frame(uid){
    const s=sessions.get(uid)
    if(!s?.page||!s.url||s.busy)return null
    s.last=now()
    if(!s.frame){
      s.frame=s.page.screenshot({type:'jpeg',quality:74,timeout:6000}).catch(()=>null).finally(()=>{s.frame=null})
    }
    const result=await s.frame
    return sessions.get(uid)===s&&!s.busy&&result?.length<=850000?result:null
  }
  const isolated=()=>createBrowser({env,slotFor,connect,asset,now,isolatedReader:true})
  return {status,action,preview,frame,stop,close,slotForUser,isolated}
}
