import {randomUUID} from 'node:crypto'
import {reject,fields} from './desktop.mjs'

const lifetime=5*60_000
const forbidden=/[\x00-\x09\x0b-\x1f\x7f-\x9f\p{Bidi_Control}]|-----BEGIN .*PRIVATE KEY|\b(?:Bearer\s+\S+|sk-[\w-]{15,}|gh[pousr]_\w{16,}|(?:password|secret|token|api[_ -]?key)\s*[:=])|(?:\p{Nd}[ -]?){16,}/iu

// This closure stays in the renderer as a JSHandle. Only empty-field metadata,
// never current values, DOM ids, option values or the page URL, leaves it.
function scanDocument(origin){
  const href=location.href
  let stale=false
  const invalidate=()=>{stale=true}
  const current=()=>!stale&&location.origin===origin&&location.href===href&&!document.hidden&&document.hasFocus()
  if(!current()||!document.body||document.readyState==='loading')return {error:'stale'}
  const clean=s=>(s||'').replace(/\s+/gu,' ').trim()
  const words=s=>clean(s.normalize('NFKC').replace(/([a-z])([A-Z])/g,'$1 $2')
    .replace(/[\p{Cf}\p{M}]/gu,'').replace(/[يى]/g,'ی').replace(/ك/g,'ک').replace(/[^\p{L}\p{N}]+/gu,' '))
  const auth=/\b(?:log\s*in|sign\s*(?:in|up)|auth(?:enticate|entication|orize)?|oauth\d*|register|registration|captcha|challenge|verification|verify|pass(?:word|code|key|wd)|pwd|otp\d*|2fa|mfa|one time|pin|checkout|payment|billing|bank(?:ing)?|credit card|debit card|wallet)\b|ورود|رمز|گذرواژه|احراز\s*هویت|پرداخت|کد\s*(?:تایید|تأیید|امنیت|یکبار|یک بار|ورود)/iu
  const secret=/\b(?:user\s*name|user\s*id|loginid|security|recovery|code|token|session|secret|api\s*key|private\s*key|card(?:holder|number|no)?|cc|cvv\d*|cvc\d*|pan|iban|swift|routing|account\s*(?:no|number)|expiry|expiration|ssn|passport|national id|tax id|social security|salary|compensation|signature|consent|honeypot|leave blank|do not fill|password\d*)\b|نام\s*کاربری|کارت|شبا|شماره\s*حساب|کد\s*ملی|امضا|درآمد|حقوق|بانکی|انقضا|توکن|کلید\s*خصوصی|کد\s*امنیتی/iu
  const sensitive=s=>auth.test(words(s))||secret.test(words(s))
  const safeLabel=s=>s&&s.length<=160&&!sensitive(s)&&
    !/[\p{Cc}\p{Bidi_Control}@]|(?:https?:|www\.)|(?:\p{Nd}[ .-]?){6,}|[\w-]{25,}/iu.test(s)
  // Bypass per-element framework setters (including autosubmit hooks). The
  // same native getter checks emptiness and the actual value at readback.
  const props=new Map([['input',HTMLInputElement],['textarea',HTMLTextAreaElement],['select',HTMLSelectElement]]
    .map(([name,ctor])=>[name,Object.getOwnPropertyDescriptor(ctor.prototype,'value')]))
  const valueOf=el=>props.get(el.localName).get.call(el)
  const selectIndex=Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype,'selectedIndex').set
  function visible(el){
    if(!el||el.closest('[hidden],[inert],[aria-hidden=true i]')||
       !el.checkVisibility({opacityProperty:true,visibilityProperty:true,checkOpacity:true,checkVisibilityCSS:true}))return false
    const box=el.getBoundingClientRect()
    if(box.width<4||box.height<4||box.right<=0||box.left>=innerWidth||box.bottom+scrollY<=0)return false
    if((box.top>=innerHeight||box.bottom<=0)&&['fixed','absolute'].includes(getComputedStyle(el).position))return false
    for(let n=el;n;n=n.parentElement){
      const s=getComputedStyle(n)
      if(+s.opacity<0.05||s.visibility!=='visible'||s.clip!=='auto'||s.clipPath!=='none'||s.pointerEvents==='none')return false
      if(n===el)continue
      const b=n.getBoundingClientRect()
      if((/hidden|clip/.test(s.overflowY)&&(box.bottom<=b.top||box.top>=b.bottom))||
         (/hidden|clip/.test(s.overflowX)&&(box.right<=b.left||box.left>=b.right)))return false
    }
    // Long applications often continue below the fold. Hit-test controls in
    // the viewport, while keeping the page and the user's focus stationary.
    if(box.top<innerHeight&&box.bottom>0){
      const hit=document.elementFromPoint((Math.max(0,box.left)+Math.min(innerWidth,box.right))/2,
        (Math.max(0,box.top)+Math.min(innerHeight,box.bottom))/2)
      if(hit!==el&&!el.contains(hit))return false
    }
    return true
  }
  function text(label){
    if(!label||label.closest('[hidden],[inert],[aria-hidden=true i]')||
      !label.checkVisibility({opacityProperty:true,visibilityProperty:true}))return ''
    const parts=[],walker=document.createTreeWalker(label,NodeFilter.SHOW_TEXT)
    for(let n=0;walker.nextNode();n++){
      const node=walker.currentNode
      if(n>=100||node.length>500)return ''
      if(!node.parentElement.closest('input,textarea,select,script,style,[hidden],[aria-hidden=true i]')&&
        node.parentElement.checkVisibility({opacityProperty:true,visibilityProperty:true}))parts.push(node.nodeValue)
    }
    return clean(parts.join(' '))
  }
  function labels(el){
    const refs=(el.getAttribute('aria-labelledby')||'').split(/\s+/).slice(0,8)
    return [refs.map(id=>text(document.getElementById(id))).join(' '),el.getAttribute('aria-label'),
      ...Array.from(el.labels||[],text),el.placeholder,el.title,el.name].map(clean)
  }
  const controls=document.querySelectorAll('input,textarea,select')
  if(controls.length>600)return {error:'blocked'}
  function loginPage(){
    return location.hostname==='web.whatsapp.com'||auth.test(words(decodeURIComponent(location.pathname+location.hash)))||
      auth.test(words(document.title))
  }
  if(loginPage())return {error:'login'}
  function restrictedForms(){
    const forms=new Set()
    for(const input of document.querySelectorAll('input,textarea,select')){
      if(input.type==='hidden'||input.disabled)continue
      const info=[input.autocomplete,input.id,input.name,input.type,...labels(input)].join(' ')
      if(auth.test(words(info))||/\b(?:cc-|username|one-time-code)/i.test(input.autocomplete||''))forms.add(input.form)
    }
    return forms
  }
  function describe(el,restricted){
    if(!el.isConnected||el.ownerDocument!==document||el.getRootNode()!==document||
       el.closest(':disabled,[readonly],[aria-disabled=true i],[aria-readonly=true i],[contenteditable],button,a[href]')||
       el.multiple||restricted.has(el.form)||!visible(el))return
    const type=el.localName==='input'?(el.getAttribute('type')||'text').toLowerCase():el.localName
    if(!['text','email','tel','url','textarea','select','number','date'].includes(type))return
    const names=labels(el),label=names.find(Boolean)
    const form=el.form
    const intent=[...names,el.id,el.className,el.autocomplete,el.getAttribute('data-testid'),el.getAttribute('aria-describedby'),
      text(el.closest('fieldset')?.querySelector(':scope > legend')),
      form?.id,form?.name,form?.getAttribute('aria-label'),form?.getAttribute('action')].join(' ')
    if(!safeLabel(label)||sensitive(intent)||el.matches('[onchange],[oninput],[onfocus],[onblur]')||
       form&&new URL(form.action,document.baseURI).origin!==origin)return
    const field={label,type,required:el.required||el.getAttribute('aria-required')==='true'}
    const options=[]
    if(type==='select'){
      if(el.options.length>300||el.size>1)return
      for(const opt of el.options){
        if(!opt.value||opt.matches(':disabled,[hidden],optgroup[hidden] *')||getComputedStyle(opt).display==='none')continue
        const title=clean(opt.label)
        if(!safeLabel(title)||options.some(o=>o.title===title))return
        options.push({title,el:opt,value:opt.value})
      }
      if(!options.length||options.length>300)return
      field.options=options.map(o=>o.title)
    }
    const identity=JSON.stringify([field,intent,form?.action,form?.method,el.min,el.max,el.minLength,el.maxLength,
      el.step,el.pattern,options.map(o=>o.value)])
    return {el,field,identity,form,options}
  }

  const restricted=restrictedForms(),entries=[]
  let budget=0
  for(const el of controls){
    if(valueOf(el)!=='')continue
    const entry=describe(el,restricted)
    if(!entry)continue
    budget+=JSON.stringify(entry.field).length
    if(budget>30000)break
    entries.push(entry)
    if(entries.length===50)break
  }
  function same(entry,blocked){
    const next=describe(entry.el,blocked)
    return next&&next.form===entry.form&&next.identity===entry.identity&&
      entry.options.every((o,i)=>next.options[i].el===o.el)
  }
  const written=[]
  function fill(updates){
    if(!current()||loginPage())return 'stale'
    const blocked=restrictedForms(),plan=[]
    for(const {index,value} of updates){
      const entry=entries[index],{el,field,options}=entry
      if(!same(entry,blocked))return 'stale'
      if(valueOf(el)!=='')continue
      const option=field.type==='select'?options.find(o=>o.title===value):null
      if(field.type==='select'&&!option)continue
      if(!option){
        if((el.maxLength>=0&&value.length>el.maxLength)||(el.minLength>0&&value.length<el.minLength))continue
        if(field.type==='url'){
          let url
          try{url=new URL(value)}catch{continue}
          if(!['http:','https:'].includes(url.protocol)||url.username||url.password)continue
        }
        const probe=el.cloneNode(false)
        probe.value=value
        if(probe.value!==value||!probe.validity.valid)continue
      }
      plan.push({entry,value,option})
    }
    // Native setters only. Focus, input/change handlers, synthetic keystrokes
    // and clicks can all submit forms or trigger unsolicited remote requests.
    for(const row of plan){
      const {entry:{el},option,value}=row
      if(!current()||!el.isConnected||valueOf(el)!=='')continue
      if(option)selectIndex.call(el,option.el.index)
      else props.get(el.localName).set.call(el,value)
      written.push(row)
    }
    return null
  }
  function verify(){
    if(!current()||loginPage())return -1
    const blocked=restrictedForms()
    return written.filter(({entry,option,value})=>same(entry,blocked)&&entry.el.validity.valid&&
      (option?entry.el.selectedOptions[0]===option.el:valueOf(entry.el)===value)).length
  }
  document.addEventListener('visibilitychange',invalidate)
  window.addEventListener('pagehide',invalidate)
  return {view:entries.map(e=>e.field),fill,verify,release(){
    document.removeEventListener('visibilitychange',invalidate)
    window.removeEventListener('pagehide',invalidate)
  }}
}

async function dispose(handle){
  if(!handle)return
  await handle.evaluate(s=>s.release?.()).catch(()=>{})
  await handle.dispose().catch(()=>{})
}

// One desktop, one pending approval. Browser node references never appear in
// the ticket. Consume the ticket before the first await, including failures.
export function createForms(now=Date.now){
  let pending
  const privateDocuments=new WeakSet()
  function take(){
    const previous=pending
    pending=undefined
    clearTimeout(previous?.timer)
    return previous
  }
  const reset=async()=>dispose(take()?.handle)
  async function action(page,a){
    const previous=take()
    let handle
    try{
      const {origin}=a
      const url=new URL(page.url())
      if(url.protocol!=='https:'||url.origin!==origin||url.username||url.password)reject('stale')
      if(a.kind==='form_scan'){
        fields(a,'origin')
        handle=await page.evaluateHandle(scanDocument,origin)
        const {error,view}=await handle.evaluate(s=>({error:s.error,view:s.view}))
        if(error)reject(error==='login'?'login':error==='blocked'?'blocked':'stale')
        const ticket=randomUUID(),ids=view.map(()=>randomUUID())
        const timer=setTimeout(()=>void reset(),lifetime).unref()
        pending={page,href:url.href,origin,ticket,ids,handle,expires:now()+lifetime,timer}
        handle=null
        return {origin,ticket,fields:view.map((field,i)=>({...field,id:ids[i]}))}
      }
      if(a.kind!=='form_fill')reject()
      fields(a,'origin','ticket','values')
      if(!previous||previous.page!==page||previous.origin!==origin||previous.href!==url.href||
        previous.ticket!==a.ticket||now()>=previous.expires)reject('stale')
      if(!Array.isArray(a.values)||!a.values.length||a.values.length>50)reject()
      const seen=new Set()
      const updates=a.values.map(row=>{
        if(!row||Object.keys(row).length!==2||!Object.hasOwn(row,'id')||!Object.hasOwn(row,'value'))reject()
        const {id,value}=row,index=previous.ids.indexOf(id)
        if(index<0||seen.has(id)||typeof value!=='string'||!value.trim()||value.length>4000||
          !value.isWellFormed()||forbidden.test(value))reject()
        seen.add(id)
        return {index,value}
      })
      // Input can be echoed by the page outside of form controls. Keep the
      // complete document out of the model even after a client-side rerender.
      if(!privateDocuments.has(page)){
        privateDocuments.add(page)
        page.once('domcontentloaded',()=>privateDocuments.delete(page))
      }
      const error=await previous.handle.evaluate((s,items)=>s.fill(items),updates)
      if(error)reject('stale')
      await page.waitForTimeout(120)
      const filled=await previous.handle.evaluate(s=>s.verify())
      if(!Number.isInteger(filled)||filled<0||filled>updates.length)reject('stale')
      return {filled,skipped:updates.length-filled}
    }catch(error){
      reject(['invalid','login','blocked','stale'].includes(error?.code)?error.code:'stale')
    }finally{
      await Promise.all([dispose(previous?.handle),dispose(handle)])
    }
  }
  return {action,reset,privateActive:page=>privateDocuments.has(page)}
}
