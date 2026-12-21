import React,{useEffect,useRef,useState} from 'react'
import {ChevronDown,CodeXml,Download,Laptop,RefreshCw} from 'lucide-react'
import {CloudAntigravity} from './CloudAntigravity.jsx'
import './coding.css'

export const codingProviders={antigravity:'Antigravity',claude:'Claude Code',codex:'Codex',hamrah:'اعتبار همراه'}
const sources={chat:'همراه',telegram:'تلگرام',whatsapp:'واتساپ'}
const states={inbox:'منتظر تأیید',queued:'در صف',running:'در حال اجرا',paused:'متوقف',done:'انجام شد',failed:'ناموفق',cancelled:'لغو شد'}
const number=n=>n.toLocaleString('fa-IR')
const time=new Intl.DateTimeFormat('fa-IR',{month:'short',day:'numeric',hour:'2-digit',minute:'2-digit'})
const provider=id=>codingProviders[id]||id
const command=<bdi dir="ltr">/bug</bdi>

function CodingDownload(){
  return <a href="/coding.zip" download><Download size={15} aria-hidden/>دریافت ابزار کدنویسی</a>
}

export function CodingSetup(){
  return <div className="codingSetup">
    <CodingDownload/>
    <p>روی مک با Node.js ۲۴ یا بالاتر، فایل فشرده رو باز کن و <bdi dir="ltr">Code.command</bdi> رو اجرا کن. برای Antigravity، Claude Code یا Codex وارد حساب همون ابزار شو. با انتخاب و تأیید <bdi dir="ltr">hamrah</bdi> از اعتبار همراه استفاده می‌کنی و به حساب مدل روی مک نیاز نداری.</p>
    <p>برای ساخت برنامه با Antigravity می‌تونی یک پوشهٔ خالی انتخاب کنی. برای رفع باگ، کد و آزمون خطا رو کنار هم بذار. حداکثر ۲۴ فایل جاوااسکریپت یا پایتون، بدون رمز و کلید.</p>
    <p>از «کامپیوترها» کد بگیر، در ترمینال وارد کن و پنجره رو باز نگه دار. بعد از اتصال، فهرست دستگاه‌ها رو تازه کن.</p>
  </div>
}

function Route({devices,route,busy,save,Disconnect,compact=false}){
  const [editing,edit]=useState(false)
  const [device,select]=useState(route?.device||'')
  const [rounds,setRounds]=useState(route?.rounds||3)
  const [auto,setAuto]=useState(!!route?.auto)
  const current=devices.find(d=>d.id===route?.device)
  const submit=e=>{
    e.preventDefault()
    save('route',{device,rounds,auto},()=>edit(false))
  }
  return <div className="codingRoute stack">
    {route&&!editing?<div className="row">
      <Laptop size={18} aria-hidden/>
      <div className="fill">
        <strong>{current?<><bdi>{current.name}</bdi> · <bdi>{provider(current.provider)}</bdi></>:'دستگاه در دسترس نیست'}</strong>
        <small>{current?.online?'آنلاین':'آفلاین'} · {route.auto?'ارسال خودکار روشن':'تأیید جدا برای هر گزارش'} · تا {number(route.rounds)} دور</small>
      </div>
      <button type="button" disabled={busy} onClick={()=>{
        select(route.device);setRounds(route.rounds);setAuto(route.auto);edit(true)
      }}>تنظیم مسیر</button>
    </div>:<>
      {route&&<small>{compact?'برای تغییر مسیر، اول کارهای باز دستگاه قبلی رو تمام یا لغو کن.':'قطع مسیر یا تغییر دستگاه، کارهای فعال و متوقف و صف دستگاه قبلی رو لغو می‌کنه.'}</small>}
      {!!devices.length&&<form className="stack" onSubmit={submit}>
        <div className="row">
          <label className="fill">دستگاه و ابزار
            <select id="coding-device" required disabled={busy} value={device}
              onChange={event=>{select(event.target.value);setAuto(false)}}>
              <option value="" disabled>انتخاب دستگاه</option>
              {devices.map(d=><option key={d.id} value={d.id}>{d.name} · {provider(d.provider)} · {d.online?'آنلاین':'آفلاین'}</option>)}
            </select>
          </label>
          <label>سقف دورها
            <select id="coding-rounds" value={rounds} disabled={busy} onChange={e=>{setRounds(Number(e.target.value));setAuto(false)}}>
              {Array.from({length:24},(_,i)=><option key={i+1} value={i+1}>{number(i+1)}</option>)}
            </select>
          </label>
        </div>
        <label className="row codingOptIn">
          <input type="checkbox" id="coding-auto" checked={auto} disabled={busy||!device} onChange={e=>setAuto(e.target.checked)}/>
          گزارش‌های جدید بدون تأیید جداگانه ارسال بشن
        </label>
        {auto&&<p className="codingWarning">
          {devices.find(d=>d.id===device)?.provider==='antigravity'&&<>پیام‌های <bdi>/agy</bdi> در چت از سهمیهٔ Antigravity استفاده می‌کنن. </>}
          {!devices.find(d=>d.id===device)?.cloud&&<>گزارش‌های این بخش و پیام‌های {command} از چت، تلگرام خصوصی متصل و واتساپ تجاری تنظیم‌شده مستقیم به دستگاه انتخابی می‌رن.</>}
        </p>}
        <div className="row codingActions">
          <button type="submit" className="primary" disabled={busy||!devices.some(d=>d.id===device)}>{auto?'فعال‌سازی ارسال خودکار':'ذخیرهٔ مسیر'}</button>
          {route&&<button type="button" disabled={busy} onClick={()=>edit(false)}>انصراف</button>}
        </div>
      </form>}
      {route&&!compact&&<Disconnect title="مسیر کدنویسی" busy={busy} onRemove={()=>save('route',{device:null})}/>}
    </>}
    {!compact&&(devices.length?<details><summary>اتصال دستگاه دیگر</summary><CodingSetup/></details>:<CodingSetup/>)}
  </div>
}

function Ticket({item,busy,route,save,inline=false,children}){
  const [confirm,setConfirm]=useState(false)
  const {status,id,source,text,round,rounds,note,result}=item
  const site=item.workflow==='agy-web'
  const task=site||item.workflow==='agy'
  const mac=inline&&!!item.pinned&&status==='inbox'
  const url='/api/coding/website?id='+encodeURIComponent(id)
  if(item.pinned&&item.pinned!==route?.device||site&&route?.cloud)route=null
  if(task?route?.provider!=='antigravity':route?.cloud)route=null
  const active=['inbox','queued','running','paused'].includes(status)
  const change=action=>save('ticket',{id,action,...(task&&action==='approve'&&route&&{device:route.device,rounds:route.rounds})},()=>setConfirm(false))
  return <article className={mac?'codingTicket macProposal':'codingTicket'} data-status={status}>
    <div className="row">
      {mac?<><Laptop size={18} aria-hidden/><strong className="fill"><bdi>{route?.name||'Antigravity'}</bdi></strong></>:
        <><strong>{task?'Antigravity':sources[source]}</strong><time className="fill">{time.format(item.created)}</time></>}
      <span className="codingState" role="status">{states[status]}</span>
    </div>
    {!inline&&<p dir="auto">{text}</p>}
    {mac&&route&&<small>تا {number(route.rounds)} دور از سهمیهٔ Antigravity استفاده می‌شه. {site?(item.research?'همراه متن سایت‌های عمومی رو هم می‌فرسته. فایل‌های شخصی مکت خونده نمی‌شن.':'فایل‌های شخصی مکت خونده نمی‌شن.'):'فقط درخواست و کد انتخابی فرستاده می‌شن.'}</small>}
    {mac&&text&&<details>
      <summary>متنی که فرستاده می‌شه</summary>
      <p dir="auto" tabIndex={0} style={{unicodeBidi:'plaintext',maxHeight:'35dvh',overflowY:'auto'}}>{text}</p>
    </details>}
    {status==='inbox'?route?mac?null:<small>تا {number(route.rounds)} دور با <bdi>{provider(route.provider)}</bdi>{route.name&&<> روی <bdi>{route.name}</bdi></>}</small>:
      children||<small>{task?'در «اتصال‌ها» بخش «کارهای کدنویسی»، اول مسیر Antigravity رو انتخاب کن.':'برای رفع باگ، یک پروژهٔ محلی همراه با آزمون انتخاب کن.'}</small>:
      <small>{!task&&item.provider&&<><bdi>{provider(item.provider)}</bdi> · </>}{item.cloud&&'روی سرور · '}دور {number(round)} از {number(rounds)}</small>}
    {!mac&&status==='inbox'&&site&&route&&<small>از سهمیهٔ Antigravity مکت استفاده می‌شه. {item.research?'همراه صفحهٔ اصلی چند سایت عمومی رو می‌خونه و متنشون رو همراه درخواستت به Antigravity می‌ده. ':''}فایل‌های شخصی مکت خونده نمی‌شن.</small>}
    {!mac&&status==='inbox'&&!site&&task&&route&&<small>درخواست و کد انتخابی به Antigravity می‌رن. هزینه از سهمیهٔ همین حساب کم می‌شه.</small>}
    {status==='queued'&&route?.online===false&&<small>{route.cloud?'اتصال حساب ابری رو بررسی کن.':'دستگاه آفلاینه. ابزار کدنویسی رو روی همون دستگاه اجرا کن.'}</small>}
    {note&&<small dir="auto">{note}</small>}
    {item.spend&&<small>هزینهٔ مدل مشترک · {item.spend.used.toLocaleString('fa-IR',{maximumFractionDigits:9})} دلار
      {item.spend.reserved>0?' · بخشی از هزینه هنوز مشخص نیست':''}</small>}
    {site&&status==='done'&&result&&<>
      <a className="codingResult" target="_blank" rel="noopener noreferrer" href={url}>دیدن پیش‌نمایش</a>
      <a className="codingResult" download="index.html" href={url+'&download=1'}><Download size={15}/>دریافت صفحه</a>
      {!!result.sources?.length&&<details><summary>نمونه‌های بررسی‌شده</summary>
        {result.sources.map(link=><a key={link} href={link} className="codingResult" target="_blank" rel="noopener noreferrer" dir="ltr">{new URL(link).hostname}</a>)}
      </details>}
    </>}
    {result&&!site&&<small>{number(result.tests)} آزمون موفق {result.files.length>0&&<>· <bdi dir="ltr">{result.files.join(', ')}</bdi></>}</small>}
    {status==='done'&&item.cloud&&result&&<a className="codingResult" href={'/api/antigravity/result?id='+encodeURIComponent(id)} download><Download size={15}/>دریافت پروژه و آزمون‌ها</a>}
    {!site&&result?.profile&&<bdi className="codingPath" dir="ltr">{'~/Hamrah-results/'+result.profile+'/'+id+'/round-'+String(result.round).padStart(2,'0')+'/'}</bdi>}
    {!site&&round>0&&!item.cloud&&!result?.profile&&<details><summary>پوشهٔ نتیجه روی دستگاه</summary>
      <small>در پوشهٔ اتصال خودت در <bdi dir="ltr">~/Hamrah-results</bdi> این نام رو پیدا کن.</small>
      <bdi dir="ltr" style={{overflowWrap:'anywhere'}}>{id}</bdi></details>}
    {active&&<div className="row codingActions">
      {confirm?<><button type="button" className="danger" disabled={busy} onClick={()=>change('cancel')}>تأیید لغو</button>
        <button type="button" onClick={()=>setConfirm(false)} disabled={busy}>انصراف</button></>:<>
        {status==='inbox'&&(!inline||route)&&<button type="button" className="primary" disabled={busy||!route||!!item.pinned&&!route.online} data-action="approve" onClick={()=>change('approve')}>{site?'شروع روی مک من':'تأیید و ارسال'}</button>}
        {status==='paused'&&<button type="button" className="primary" disabled={busy||!route||round>=rounds} data-action="resume" onClick={()=>change('resume')}>ادامهٔ کار</button>}
        <button type="button" className="ghost" data-action="cancel" disabled={busy} onClick={()=>setConfirm(true)}>{task?'لغو کار':'لغو گزارش'}</button>
      </>}
    </div>}
  </article>
}

export function CodingProgress({ticket,api,onChange}){
  const [busy,setBusy]=useState(false)
  const [error,setError]=useState('')
  async function save(kind,body,done){
    if(busy)return
    setBusy(true);setError('')
    try{
      await api('/api/coding/'+kind,body)
      done()
      await onChange()
    }catch(e){setError(e.message)}
    finally{setBusy(false)}
  }
  if(!ticket)return null
  return <div dir="rtl" className="codingProgress">
    <Ticket inline item={ticket} route={ticket.route} save={save} busy={busy}>
      {ticket.status==='inbox'&&!ticket.pinned&&ticket.workflow==='agy'&&ticket.route?.provider!=='antigravity'&&
        <CloudAntigravity inline api={api} onChange={onChange}/>}
    </Ticket>
    {error&&<small role="alert" className="danger">{error}</small>}
  </div>
}

function WhatsApp({status,auto,busy,save,notify,CopyLine,Disconnect}){
  const [setup,setSetup]=useState(null)
  const path=setup?.urlPath||status.urlPath
  function submit(e){
    e.preventDefault()
    const {appSecret,phoneId,from}=e.currentTarget.elements
    const body={appSecret:appSecret.value,phoneId:phoneId.value.trim(),from:from.value.trim()}
    appSecret.value=''
    save('whatsapp',body,({urlPath,verifyToken})=>setSetup({urlPath,verifyToken}))
  }
  return <details className="codingWhatsApp" onToggle={e=>{
    if(!e.currentTarget.open){
      setSetup(null)
      e.currentTarget.querySelector('form')?.reset()
    }
  }}>
    <summary>واتساپ تجاری{status.connected?' · متصل':''}</summary>
    {status.connected||setup?<div className="stack">
      {status.phoneId&&<small>شناسهٔ شمارهٔ تجاری · <bdi dir="ltr">{status.phoneId}</bdi></small>}
      {status.from&&<small>فقط پیام‌های {command} از <bdi dir="ltr">{status.from}</bdi> پذیرفته می‌شن.</small>}
      {path&&<><strong>نشانی بازگشت</strong><CopyLine title="نشانی بازگشت واتساپ" text={location.origin+path} notify={notify}/></>}
      {setup&&<>
        <p>در تنظیمات واتساپ در Meta، نشانی بازگشت و کد تأیید رو وارد کن و دریافت رویداد <bdi>messages</bdi> رو فعال کن.</p>
        <strong>کد تأیید · فقط همین بار نمایش داده می‌شه</strong>
        <CopyLine title="کد تأیید واتساپ" text={setup.verifyToken} notify={notify}/>
        <button type="button" onClick={()=>setSetup(null)}>کد رو ذخیره کردم</button>
      </>}
      <Disconnect title="واتساپ" busy={busy} onRemove={()=>save('whatsapp',{disconnect:true},()=>setSetup(null))}/>
    </div>:<form className="stack" onSubmit={submit} autoComplete="off">
      <small>برای دریافت پیام‌های {command} از یک شماره، اطلاعات برنامهٔ واتساپ تجاری رو از Meta وارد کن.</small>
      <label>شناسهٔ شمارهٔ تجاری
        <input required name="phoneId" dir="ltr" inputMode="numeric" pattern="[1-9][0-9]{0,23}" maxLength={24} placeholder="Phone Number ID"/>
      </label>
      <label>شمارهٔ فرستندهٔ مجاز با کد کشور
        <input required name="from" dir="ltr" type="tel" pattern="[+][1-9][0-9]{1,14}" maxLength={16} placeholder="+989123456789"/>
      </label>
      <label>کلید خصوصی برنامه
        <input required name="appSecret" dir="ltr" type="password" autoComplete="off" spellCheck={false} minLength={16} maxLength={128} placeholder="App Secret"/>
      </label>
      {auto&&<p className="codingWarning">ارسال خودکار روشنه. گزارش این شماره بدون تأیید جداگانه به دستگاهت می‌ره.</p>}
      <button className="primary" type="submit" disabled={busy}>اتصال واتساپ</button>
    </form>}
  </details>
}

function Board({api,notify,CopyLine,Disconnect,pairMac}){
  const [data,setData]=useState(null),[error,setError]=useState('')
  const [busy,setBusy]=useState(false),[loading,setLoading]=useState(false)
  const [text,setText]=useState('')
  const revision=useRef(0),working=useRef(false),mounted=useRef(false)
  async function load(){
    const id=++revision.current
    setLoading(true)
    try{
      const snapshot=await api('/api/coding')
      if(revision.current===id)setData(snapshot)
    }catch(e){if(revision.current===id)setError(e.message)}
    finally{if(revision.current===id)setLoading(false)}
  }
  useEffect(()=>{
    mounted.current=true
    load()
    const timer=setInterval(()=>{if(!document.hidden&&!working.current)load()},10000)
    return ()=>{mounted.current=false;revision.current++;clearInterval(timer)}
  },[api])
  async function save(kind,body,done){
    if(working.current)return
    working.current=true
    revision.current++
    setLoading(false);setBusy(true);setError('')
    try{
      const result=await api('/api/coding/'+kind,pairMac&&kind==='route'?{...body,expectedDevice:data.route?.device??null}:body)
      if(!mounted.current)return
      done?.(result)
      await load()
    }catch(e){if(mounted.current)setError(e.message)}
    finally{working.current=false;if(mounted.current)setBusy(false)}
  }
  const route=data?.route
  return <div className="codingBoard stack">
    {pairMac&&<section className="panel stack">
      <strong className="row"><Laptop size={17} aria-hidden/>Antigravity روی مک</strong>
      <div className="codingSetup">
        <CodingDownload/>
        <p>به <bdi>Node.js 24</bdi> یا بالاتر و ورود به <bdi>Antigravity CLI</bdi> نیاز داری. فایل فشرده رو باز کن و <bdi>Code.command</bdi> رو اجرا کن.</p>
        <p>برای اتصال اول، <bdi>Enter</bdi> بزن، <bdi>antigravity</bdi> و یک پوشهٔ بدون رمز و کلید رو انتخاب کن. کد رو فقط در ترمینال خودت وارد کن.</p>
        <p>ترمینال رو باز نگه دار و پایین همین پنجره مک رو به‌عنوان مسیر کدنویسی انتخاب کن.</p>
      </div>
      {data&&pairMac(data.devices.filter(d=>!d.cloud),load)}
    </section>}
    <CloudAntigravity api={api} onChange={load} selected={data?!!data.route?.cloud:undefined}/>
    <div className="row">
      <strong className="fill">{pairMac?'مسیر کدنویسی':'مسیر و گزارش‌ها'}</strong>
      <button type="button" className="icon" aria-label="تازه کردن کارهای کدنویسی" disabled={busy||loading}
        onClick={()=>{setError('');load()}}><RefreshCw size={16}/></button>
    </div>
    {error&&<p role="alert" className="danger">{error}</p>}
    {!data&&loading&&<small role="status">{pairMac?'دارم دستگاه‌ها رو بررسی می‌کنم…':'در حال دریافت گزارش‌ها…'}</small>}
    {data&&pairMac&&(data.devices.length?
      <Route compact key={JSON.stringify([route?.device,route?.auto,route?.rounds])} devices={data.devices} {...{route,busy,save,Disconnect}}/>:
      <small>بعد از اتصال، دستگاهت اینجا ظاهر می‌شه.</small>)}
    {data&&!pairMac&&<>
      <small className="codingWarning">برای ساخت یک برنامهٔ کوچک توی چت بنویس <bdi>/agy</bdi> و بعدش چیزی که می‌خوای رو توضیح بده. حداقل دو دور برای ساخت و آزمون نیازه. ابزار از سهمیهٔ حساب انتخابی استفاده می‌کنه و سرور همراه آزمون‌ها رو اجرا می‌کنه. {route?.cloud?'پروژهٔ آماده رو از چت بگیر.':'اصل پروژه تغییر نمی‌کنه. نتیجه در پوشهٔ Hamrah-results دستگاهت می‌مونه.'}</small>
      <Route key={JSON.stringify([route?.device,route?.auto,route?.rounds])} devices={data.devices} {...{route,busy,save,Disconnect}}/>
      {!route?.cloud&&<form className="codingAdd stack" onSubmit={e=>{
        e.preventDefault()
        if(text.trim())save('add',{text:text.trim()},()=>setText(''))
      }}>
        <label>گزارش تازه
          <textarea required id="coding-report" dir="auto" rows={3} maxLength={2000} value={text} disabled={busy}
            onChange={e=>setText(e.target.value)} placeholder="مثلاً بعد از حذف آخرین خرید، جمع هزینه‌ها صفر نمی‌شه."/>
        </label>
        <small>در چت همراه، گفت‌وگوی خصوصی تلگرام متصل یا واتساپ تجاری، اول پیام {command} و بعد یک فاصله و شرح مشکل رو بنویس. رمز و کلید نفرست.</small>
        <button type="submit" disabled={!text.trim()||busy}>{route?.auto?'ثبت و ارسال گزارش':'ثبت گزارش'}</button>
      </form>}
      <WhatsApp status={data.whatsapp} auto={route?.auto} {...{busy,save,notify,CopyLine,Disconnect}}/>
      <div className="codingTickets">
        <strong>گزارش‌ها ({number(data.tickets.length)})</strong>
        {!route&&<small>برای تأیید گزارش، اول مسیر ارسال رو ذخیره کن.</small>}
        {data.tickets.map(item=><Ticket key={item.id} {...{item,busy,save,route}}/>)}
      </div>
    </>}
  </div>
}

export function Coding(props){
  const [open,setOpen]=useState(false)
  if(props.pairMac)return <div className="codingPanel"><Board {...props}/></div>
  return <section className="panel codingPanel">
    <button className="codingToggle" type="button" aria-expanded={open} aria-label="کارهای کدنویسی" onClick={()=>setOpen(!open)}>
      <CodeXml size={20} aria-hidden/>
      <span className="fill"><strong>کارهای کدنویسی</strong><small>ساخت برنامه، پیگیری آزمون‌ها و تحویل نتیجه</small></span>
      <ChevronDown size={17} aria-hidden/>
    </button>
    {open&&<Board {...props}/>}
  </section>
}
