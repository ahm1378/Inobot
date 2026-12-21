import React, {useRef, useState} from 'react'
import {ArrowRight, CheckCircle2, Globe2, Laptop, Network, Search, SquareTerminal, Wrench} from 'lucide-react'
import {OpenApiConnect} from './OpenApiConnect.jsx'
import './connection-finder.css'

const routes = [
  ['devices','کامپیوترها',Laptop],
  ['connect','اتصال برنامه‌ها',Network],
  ['coding','کدنویسی',SquareTerminal],
]
const limit = 8
const count = n=>n.toLocaleString('fa-IR')
const publicName = value=>value.length>=2&&value.length<=64&&
  /^[\p{L}\d][\p{L}\p{N}_.+-]*( [\p{L}\p{N}_.+-]+){0,4}$/u.test(value) &&
  !/(?:^|\s)(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-|bearer\s)|[a-z0-9_-]{32,}/i.test(value)
const invalidAddress = 'نشانی کامل HTTPS رو بدون اطلاعات ورود، پارامتر یا علامت # وارد کن.'

function address(value) {
  if(!value || !/^https:\/\/[^@/?#]+(?:\/[^?#]*)?$/i.test(value) || /[\s\p{Cc}\\\u202a-\u202e\u2066-\u2069]/u.test(value))return ''
  try {return new URL(value).href} catch {return ''}
}

function ToolSelection({preview,existing,busy,back,connect}) {
  const [picked,select]=useState([])
  function toggle(tool) {
    select(current=>current.includes(tool)?current.filter(t=>t!==tool):current.length<limit?[...current,tool]:current)
  }
  return <section className="cfGroup">
    <button className="ghost cfBack" type="button" disabled={busy} onClick={back}><ArrowRight size={16}/>بازگشت</button>
    <strong>کدوم ابزارها رو به همراه وصل کنم؟</strong>
    <bdi dir="ltr" className="cfAddress">{preview.url}</bdi>
    {preview.tools.length?<>
      <small>توضیحات رو خود سرویس نوشته. تا ۸ ابزار انتخاب کن تا همراه بتونه ازشون استفاده کنه.</small>
      {existing&&<p>با تأیید، انتخاب تازه جای {count(existing.tools.length)} ابزار فعلی این سرویس رو می‌گیره.</p>}
      <div className="cfChoices">
        {preview.tools.map(({tool,description})=><label key={tool}>
          <input type="checkbox" aria-label={tool} checked={picked.includes(tool)}
            disabled={busy||picked.length>=limit&&!picked.includes(tool)} onChange={()=>toggle(tool)}/>
          <span><bdi dir="ltr">{tool}</bdi>{description&&<small dir="auto">{description}</small>}</span>
        </label>)}
      </div>
      <div className="cfActions">
        <button className="primary" type="button" disabled={busy||!picked.length} onClick={()=>connect(picked)}>اتصال ابزارهای انتخاب‌شده</button>
        <small role="status">{count(picked.length)} از ۸ انتخاب شده</small>
      </div>
    </>:<p>این سرویس ابزار قابل اتصالی معرفی نکرد.</p>}
  </section>
}

function AccountLogin({url,api,run,busy,feedback,back,done}) {
  const [login,setLogin]=useState(null)
  const [code,setCode]=useState('')
  const pair=code.trim().toUpperCase()
  function start(){
    run('oauth',async()=>{
      const data=await api('/api/connections/oauth/start',{url})
      const target=new URL(data.authorizationUrl)
      if(data.url!==url||target.protocol!=='https:'||target.username||target.password||target.origin!==new URL(data.issuer).origin)
        throw Error('نشانی ورود معتبر نیست.')
      setCode('')
      setLogin({...data,host:target.host})
    })
  }
  function finish(e){
    e.preventDefault()
    run('oauth',async()=>{
      const data=await api('/api/connections/oauth/finish',{url,pair})
      if(url!==data.url||!Array.isArray(data.tools))throw Error('بررسی ابزارها کامل نشد.')
      done(data)
    })
  }
  return <section className="cfGroup">
    <button className="ghost cfBack" type="button" disabled={busy} onClick={back}><ArrowRight size={16}/>بازگشت</button>
    <strong>این سرویس ورود به حساب می‌خواد</strong>
    <bdi dir="ltr" className="cfAddress">{url}</bdi>
    {login?<form className="cfGroup" onSubmit={finish} autoComplete="off">
      <small>نشانی و دسترسی‌ها رو بررسی کن. اگر سرویس رو می‌شناسی، در صفحهٔ خودش وارد شو.</small>
      {login.scope&&<bdi dir="ltr" className="cfAddress">{login.scope}</bdi>}
      <a className="cfLogin" href={login.authorizationUrl} target="_blank" rel="noopener noreferrer">ورود در <bdi dir="ltr">{login.host}</bdi></a>
      <label htmlFor="cfPair">کد اتصال همراه</label>
      <input id="cfPair" value={code} dir="ltr" spellCheck={false} autoComplete="off" disabled={busy}
        onChange={e=>setCode(e.target.value.toUpperCase())} maxLength={10}/>
      <small>بعد از تأیید، کد ۱۰ حرفی صفحهٔ آخر رو فقط اینجا وارد کن. رمز یا کد ورود حسابت رو اینجا ننویس.</small>
      <div className="cfActions">
        <button type="submit" className="primary" disabled={busy||!/^[A-F0-9]{10}$/.test(pair)}>دیدن ابزارها</button>
        <button type="button" disabled={busy} onClick={start}>شروع دوباره</button>
      </div>
    </form>:<>
      <small>برای ورود، همراه مشخصات عمومی خودش رو در صورت نیاز در سرویس ثبت می‌کنه. بعد از ورود خودت ابزارها رو انتخاب می‌کنی.</small>
      <button type="button" className="primary" disabled={busy} onClick={start}>آماده‌سازی ورود</button>
    </>}
    {feedback('oauth')}
  </section>
}

export function ConnectionFinder({seed={},api,refresh,openComputer,show,services=[]}) {
  const [query,setQuery]=useState(()=>publicName(seed.query||'')?seed.query:'')
  const [url,setUrl]=useState(()=>address(seed.url)?seed.url:'')
  const [results,setResults]=useState(null)
  const [preview,setPreview]=useState(null)
  const [saved,setSaved]=useState(null)
  const [pending,setPending]=useState('')
  const [error,setError]=useState(null)
  const root=useRef(null)
  const busy=!!pending
  const name=query.trim().replace(/ +/g,' '), target=url.trim()
  function resetView(){
    setError(null)
    root.current?.closest('dialog')?.scrollTo(0,0)
  }
  async function run(key,action){
    if(busy)return
    setError(null)
    setPending(key)
    try {await action()} catch(e){setError({key,message:e.message})}
    finally {setPending('')}
  }
  const feedback=key=>error?.key===key?<p role="alert">{error.message}</p>:null
  function search(e){
    e.preventDefault()
    if(!publicName(name))return setError({key:'search',message:'فقط نام عمومی برنامه رو در ۲ تا ۶۴ حرف و حداکثر ۵ کلمه بنویس.'})
    run('search',async()=>{
      setResults(null)
      const data=await api('/api/connections/search',{query:name})
      setResults(data.results)
    })
  }
  function check(value,key) {
    const endpoint=address(value)
    if(!endpoint)return setError({key,message:invalidAddress})
    if(endpoint.length>512)return setError({key,message:'نشانی سرویس باید حداکثر ۵۱۲ حرف باشه.'})
    run(key,async()=>{
      const data=await api('/api/connections/preview',{url:value})
      if(address(data.url)!==endpoint)throw Error('نشانی سرویس عوض شد. آدرس رو دوباره بررسی کن.')
      resetView()
      setPreview(data)
    })
  }
  function add(tools){
    run('add',async()=>{
      const data=await api('/api/connections/add',{url:preview.url,tools})
      resetView()
      setSaved(data)
      try {await refresh()} catch {setError({key:'add',message:'فهرست اتصال‌ها به‌روز نشد. صفحه رو دوباره باز کن.'})}
    })
  }
  return <div dir="rtl" className="connectionFinder" ref={root} aria-busy={busy}>
    {saved?<section className="cfGroup">
      <strong role="status"><CheckCircle2 size={20}/>اتصال برقرار شد</strong>
      <bdi dir="ltr" className="cfAddress">{saved.url}</bdi>
      <p>{count(saved.tools.length)} ابزار متصل شد. از «اتصال برنامه‌ها» می‌تونی دسترسی رو قطع کنی.</p>
    </section>:preview?.oauth?
      <AccountLogin url={preview.url} {...{api,run,busy,feedback}} back={()=>{resetView();setPreview(null)}}
        done={data=>{resetView();setPreview(data)}}/>:preview?
      <ToolSelection preview={preview} existing={services.find(s=>s.publicUrl===preview.url)}
        busy={busy} back={()=>{resetView();setPreview(null)}} connect={add}/>:
    <>
      <form className="cfGroup" onSubmit={search} autoComplete="off">
        <label htmlFor="cfName">نام برنامه</label>
        <div className="cfSearch">
          <input id="cfName" dir="auto" placeholder="مثلاً Linear" value={query} spellCheck={false}
            maxLength={64} disabled={busy} onChange={e=>{setQuery(e.target.value);setResults(null);setError(null)}}/>
          <button type="submit" className="primary" disabled={busy||!name}><Search size={16}/>جست‌وجو</button>
        </div>
        <small>با جست‌وجو، فقط نام بالا به فهرست عمومی <bdi>MCP</bdi> فرستاده می‌شه. نام خصوصی یا کلید دسترسی ننویس.</small>
        {feedback('search')}
      </form>
      {results!==null&&<section className="cfGroup">
        {results.length?<>
          <small role="status">این سرویس‌ها رو اشخاص ثالث ارائه می‌کنن. قبل از بررسی ابزارها، نشانی رو چک کن.</small>
          {results.map(({name,url},i)=><article key={url+'-'+i} className="connectionResult">
            <strong><bdi>{name}</bdi></strong>
            <bdi dir="ltr" className="cfAddress">{url}</bdi>
            <button type="button" disabled={busy} onClick={()=>check(url,'result'+i)}><Wrench size={15}/>بررسی ابزارها</button>
            {feedback('result'+i)}
          </article>)}
        </>:<p role="status">اتصالی پیدا نشد. اگر نشانی سایت رو داری، از پایین بازش کن.</p>}
      </section>}
      <section className="cfGroup cfSeparated">
        <label htmlFor="cfUrl">نشانی سایت یا سرویس</label>
        <input id="cfUrl" type="url" dir="ltr" spellCheck={false} autoComplete="off" maxLength={2048}
          placeholder="https://example.com" disabled={busy} value={url} onChange={e=>{setUrl(e.target.value);setError(null)}}/>
        <small>سایت رو در مرورگر کامپیوتر همراه باز کن یا برای بررسی ابزارها، نشانی عمومی <bdi>MCP</bdi> رو بده. رمز و توکن وارد نکن.</small>
        <div className="cfActions">
          <button type="button" disabled={busy||!target} onClick={()=>{
            if(!address(target))return setError({key:'url',message:invalidAddress})
            openComputer(target)
          }}><Globe2 size={16}/>باز کردن در مرورگر</button>
          <button type="button" disabled={busy||!target} onClick={()=>check(target,'url')}><Wrench size={15}/>بررسی ابزارها</button>
        </div>
        {feedback('url')}
      </section>
      <OpenApiConnect api={api} refresh={refresh}/>
    </>}
    {feedback('add')}
    {pending&&<small role="status">{pending==='search'?'دارم جست‌وجو می‌کنم…':pending==='add'?'دارم وصل می‌کنم…':'دارم ابزارها رو بررسی می‌کنم…'}</small>}
    <div className="cfActions cfSeparated">
      {routes.map(([id,label,Icon])=><button type="button" key={id} disabled={busy} className={id===seed.section?'cfSuggested':''}
        onClick={()=>show(id)}><Icon size={16}/>{label}</button>)}
    </div>
  </div>
}
