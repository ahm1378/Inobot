import React,{useEffect,useRef,useState} from 'react'
import {Globe2,ArrowLeft,ArrowRight,ArrowDown,ArrowUp,X,Laptop,ArrowUpRight,Download,Maximize2,Minimize2,MousePointer2,Monitor,RefreshCw,CornerDownLeft,Pause,Plus,LockKeyhole,FolderOpen,SquareTerminal,RotateCcw,ChevronsUp,ChevronsDown,ArrowRightLeft,QrCode,Briefcase,ClipboardPenLine} from 'lucide-react'
import {Transfers} from './Transfers'
import {Demonstration,useDemonstration} from './Demonstration'
import './computer-controls.css'

const point=e=>{
  const bounds=e.currentTarget.getBoundingClientRect()
  const coord=n=>Math.min(1,Math.max(0,Number(n.toFixed(5))))
  return {x:coord((e.clientX-bounds.left)/bounds.width),y:coord((e.clientY-bounds.top)/bounds.height)}
}

function Feed({target,control,send,report}){
  const [image,paint]=useState(null), [error,setError]=useState(''), [retry,reset]=useState(0)
  const drag=useRef(),wheel=useRef(0),lastClick=useRef()
  useEffect(()=>{
    let timer,url,active=true
    const controller=new AbortController()
    async function tick(){
      let next=target==='browser'?4400:target==='cloud'?1150:800
      try{
        if(document.visibilityState!=='visible'){paint(null);report(false);return}
        const r=await fetch('/api/screen?target='+encodeURIComponent(target),{
          cache:'no-store',signal:AbortSignal.any([controller.signal,AbortSignal.timeout(10500)])})
        if(!active)return
        if(r.status===204){next=800;paint(null);setError('');report(false);return}
        if(!r.ok||r.headers.get('content-type')!=='image/jpeg')throw Error()
        const frame=await r.blob()
        if(!active)return
        const src=URL.createObjectURL(frame)
        const old=url;url=src;paint(src);setError('');report(true)
        if(old)URL.revokeObjectURL(old)
      }catch{
        if(!active)return
        next=3000;setError(target==='browser'?'ارتباط با مرورگر قطع شد.':target==='computer'?'تصویر کامپیوتر شخصی در دسترس نیست.':target==='cloud'?'تصویر میزکار در دسترس نیست.':'اشتراک مک متوقف شده یا اتصال ضعیفه.');paint(null);report(false)
      }finally{if(active)timer=setTimeout(tick,next)}
    }
    function hide(){if(document.visibilityState!=='visible'){paint(null);report(false)}}
    document.addEventListener('visibilitychange',hide)
    tick()
    return()=>{active=false;clearTimeout(timer);clearTimeout(lastClick.current);controller.abort();if(url)URL.revokeObjectURL(url);document.removeEventListener('visibilitychange',hide)}
  },[target,retry])
  function up(e){
    const from=drag.current
    drag.current=null
    if(!from||!control||!image)return
    const to=point(e)
    if(Math.hypot(to.x-from.x,to.y-from.y)>.013){
      clearTimeout(lastClick.current);lastClick.current=null
      if(target==='browser'){send({kind:'scroll',...from,delta:Math.round((from.y-to.y)*800)||10});return}
      send({kind:'drag',...from,endX:to.x,endY:to.y});return
    }
    if(lastClick.current){
      clearTimeout(lastClick.current);lastClick.current=null
      send({kind:'doubleClick',...to})
    }else lastClick.current=setTimeout(()=>{lastClick.current=null;send({kind:'click',...to})},250)
  }
  useEffect(()=>()=>{clearTimeout(lastClick.current);lastClick.current=null;drag.current=null},[control])
  if(!image)return <div className="viewPlaceholder"><Monitor size={24}/>{error||'در حال دریافت تصویر…'}
    {error&&<button onClick={()=>reset(x=>x+1)}><RefreshCw size={14}/>تلاش دوباره</button>}</div>
  return <img alt="تصویر زندهٔ کامپیوتر" draggable={false} src={image} className={control?'pointer':''}
    onPointerDown={e=>{if(control&&e.button===0){e.currentTarget.setPointerCapture(e.pointerId);drag.current=point(e)}}}
    onPointerCancel={()=>{drag.current=null}} onPointerUp={up}
    onWheel={e=>{if(control&&e.deltaY&&Date.now()-wheel.current>550){wheel.current=Date.now();send({kind:'scroll',...point(e),delta:(['cloud','browser','computer'].includes(target)?1:-1)*Math.sign(e.deltaY)*200})}}}/>
}

function AddressBar({url='',origin,back,reload,busy,navigate}){
  const [address,edit]=useState(url)
  useEffect(()=>{edit(url)},[url])
  async function open(e){
    e.preventDefault()
    const raw=address.trim()
    if(!raw||busy)return
    const current=await navigate('open',raw.includes('://')?raw:'https://'+raw)
    if(current!==undefined)edit(current)
  }
  return <form className="address row" dir="ltr" onSubmit={open}>
    <button type="button" className="icon" title="صفحهٔ قبلی" disabled={!back||busy} onClick={()=>navigate('back')}><ArrowLeft size={17}/></button>
    <button type="button" className="icon" title="بارگذاری دوباره" disabled={!reload||busy} onClick={()=>navigate('reload')}><RefreshCw size={15}/></button>
    <input className="fill" autoComplete="off" autoCapitalize="none" spellCheck={false} inputMode="url" aria-label="نشانی صفحه" value={address} disabled={busy} onChange={e=>edit(e.target.value)} placeholder={origin||'https://…'} maxLength={2048}/>
    <button className="icon" disabled={busy||!address.trim()} title="باز کردن صفحه"><ArrowRight size={17}/></button>
  </form>
}

function LoginShortcuts({desktop,busy,control,origin}){
  const whatsapp=origin==='https://web.whatsapp.com'
  const linkedIn=origin==='https://www.linkedin.com'||origin==='https://linkedin.com'
  return <>
    {!control&&<div className="row loginShortcuts" role="group" aria-label="باز کردن سایت برای ورود دستی">
      <small className="muted">ورود دستی</small>
      <button type="button" disabled={busy} onClick={()=>desktop('open','https://web.whatsapp.com/')}>
        <QrCode size={15} aria-hidden/>واتساپ وب
      </button>
      <button type="button" disabled={busy} onClick={()=>desktop('open','https://www.linkedin.com/login')}>
        <Briefcase size={15} aria-hidden/>لینکدین
      </button>
    </div>}
    {whatsapp?<small className="muted">اگر کد QR می‌بینی، از «دستگاه‌های متصل» در واتساپ گوشی اسکنش کن. کد رو برای کسی نفرست.</small>
      :linkedIn?<small className="muted">برای ورود به لینکدین، {control?'':'«کنترل دستی» رو بزن و '}هر کادر رو جدا انتخاب کن. ایمیل، رمز و کد رو فقط با «ورود خصوصی» وارد کن.</small>
      :!control&&<small className="muted">برای ورود به حساب، «کنترل دستی» و بعد «ورود خصوصی» رو بزن.</small>}
  </>
}

function useComputerStatus(api,enabled,revision){
  const [status,setStatus]=useState(null)
  useEffect(()=>{
    if(!enabled){setStatus(null);return}
    let active=true,timer
    async function check(){
      if(document.visibilityState==='visible'){
        const info=await api('/api/computer',{kind:'status'}).catch(()=>null)
        if(active)setStatus(info)
      }
      if(active)timer=setTimeout(check,4500)
    }
    check()
    return()=>{active=false;clearTimeout(timer)}
  },[api,enabled,revision])
  return status
}

function PrivateTyping({send,close,origin}){
  const field=useRef()
  useEffect(()=>{
    const input=field.current
    return()=>{input.value=''}
  },[])
  function type(){
    const text=field.current.value
    field.current.value=''
    if(!text)return
    close()
    send(text,origin)
  }
  // Keep the value out of React state, form submission and the regular input path.
  return <div className="stack hand privateTyping">
    <strong dir="ltr"><LockKeyhole size={14}/>{origin}</strong>
    <small>نشانی سایت و کادر انتخاب‌شده در فایرفاکس رو بررسی کن. فقط متن تایپ می‌شه و Enter زده نمی‌شه.</small>
    <div className="row">
      <input className="fill" ref={field} type="password" dir="ltr" maxLength={256} autoComplete="off" autoCapitalize="none" autoCorrect="off" spellCheck={false} autoFocus
        aria-label="متن خصوصی" placeholder="متن خصوصی" onKeyDown={e=>{if(e.key==='Enter')e.preventDefault()}}/>
      <button type="button" className="primary" onClick={type}>تایپ خصوصی</button>
      <button type="button" className="icon" title="انصراف" onClick={close}><X size={15}/></button>
    </div>
  </div>
}

export function MacSession({session,name,api,notify,refresh,openMac,stopped}){
  const [stopping,setStopping]=useState(false)
  async function stop(){
    if(stopping)return
    setStopping(true)
    try{
      await api('/api/screen/stop',{target:session.id})
      stopped?.()
      notify('اشتراک مک قطع شد.')
      await refresh().catch(()=>{})
    }catch{notify('قطع اشتراک تأیید نشد. در پنجرهٔ اشتراک مک Ctrl+C بزن.')}
    finally{setStopping(false)}
  }
  const until=new Date(session.until).toLocaleTimeString('fa-IR',{hour:'2-digit',minute:'2-digit'})
  return <div className="macSession row">
    <div role="status" className="fill">
      <strong>{session.delegation?'کنترل برنامه‌های مجاز':'تأیید هر حرکت'}</strong>
      <small className="muted">{name&&<><bdi>{name}</bdi> · </>}تا {until}</small>
    </div>
    {openMac&&<button type="button" className="ghost" onClick={()=>openMac(session.id)}>کار با مک</button>}
    <button type="button" className="primary" onClick={stop} disabled={stopping}>
      <X size={15} aria-hidden/>{stopping?'در حال قطع…':'قطع اشتراک'}
    </button>
  </div>
}

function Controls({send,busy,mac,delegation,personal,origin,typePrivate}){
  const [text,change]=useState(''),[hot,modifier]=useState('')
  const [privateSite,setPrivateSite]=useState('')
  useEffect(()=>{setPrivateSite('')},[origin,busy])
  if(personal&&privateSite&&privateSite===origin&&!busy)return <PrivateTyping origin={privateSite} send={typePrivate} close={()=>setPrivateSite('')}/>
  return <div className="stack hand">
    {personal&&<div className="row privateHint">
      <button disabled={busy||!origin} onClick={()=>setPrivateSite(origin)}><LockKeyhole size={14}/>ورود خصوصی</button>
      <small className="muted">{origin?'اول روی کادر سایت در تصویر بزن. رمز و کد ورود رو فقط با «ورود خصوصی» تایپ کن.':'برای ورود خصوصی یک سایت HTTPS باز کن.'}</small>
    </div>}
    <form className="row" onSubmit={async e=>{
      e.preventDefault()
      const ok=await send(hot?{kind:'key',key:text,modifiers:[hot]}:{kind:'text',text})
      if(ok){change('');modifier('')}
    }}>
      <select aria-label="میان‌بر" onChange={e=>modifier(e.target.value)} value={hot}>
        <option value="">تایپ</option>{mac&&<option value="command">⌘</option>}<option value="control">Ctrl</option>
        <option value="shift">Shift</option>{mac&&<option value="option">Option</option>}
      </select>
      <input className="fill" value={text} dir="auto" spellCheck={false} autoComplete="off" maxLength={hot?1:500}
        placeholder={hot?'حرف':personal?'متن عادی (بدون رمز)':'متن برای تایپ'} onChange={e=>change(e.target.value)} aria-label="متن برای تایپ"/>
      <button className="primary" disabled={busy||!text.trim()||!!hot&&text.length!==1} title="تایپ روی کامپیوتر"><CornerDownLeft size={16}/></button>
    </form>
    <div className="row quick">
      {[['enter','Enter'],['tab','Tab'],['backspace','⌫'],['escape','Esc'],['left','←'],['up','↑'],['down','↓'],['right','→']].map(([key,title])=>
        <button disabled={busy} key={key} onClick={()=>send({kind:'key',key})}>{title}</button>)}
      {personal&&[-1,1].map(n=><button key={n} title={n===1?'پیمایش به پایین':'پیمایش به بالا'} disabled={busy}
        onClick={()=>send({kind:'scroll',x:0.5,y:0.5,delta:420*n})}>{n===1?<ChevronsDown size={15}/>:<ChevronsUp size={15}/>}</button>)}
    </div>
    {!personal&&<small className="muted">{mac?(delegation?'مک برای کارهای حساس دوباره اجازه می‌گیره یا اون‌ها رو مسدود می‌کنه.':'روی مک هر حرکت رو جداگانه تأیید کن.')+' رمز یا کد ورود تایپ نکن.':'برای کلیک یا کشیدن مستقیماً از روی تصویر استفاده کن.'}</small>}
  </div>
}

export function Screen({profile:p,api,notify,refresh,show,target,choose,compileSkill}){
  const [control,take]=useState(false),[pending,wait]=useState(false),[live,report]=useState(false),[wide,zoom]=useState(false)
  const [transfers,showTransfers]=useState(false)
  const wrap=useRef()
  const [load,redraw]=useState(0)
  const desk=target==='cloud',remote=target==='rakazo',web=target==='browser',personal=target==='computer',mac=!desk&&!remote&&!web&&!personal
  const site=p.screens?.browser,computer=p.screens?.computer
  const occupied=personal&&computer?.busy,busy=pending||occupied
  const status=useComputerStatus(api,personal&&computer?.enabled&&!occupied,load)
  const origin=status?.open&&status.origin?.startsWith('https://')?status.origin:''
  async function navigate(kind,url){
    if(busy)return
    wait(true)
    try{
      const data=await api('/api/browser',{kind,url})
      teaching.accepted({kind})
      redraw(n=>n+1);return data.url
    }catch(e){notify(e.message)}
    finally{wait(false);await refresh().catch(()=>{})}
  }
  async function desktop(kind,url){
    if(busy||!personal||!computer?.enabled)return
    if(kind==='restart'&&!window.confirm('فایرفاکس دوباره اجرا بشه؟ همهٔ زبانه‌ها بسته می‌شن و متن‌های ذخیره‌نشده از دست می‌رن.'))return
    if(kind==='open'){
      let page
      try{page=new URL(url)}catch{}
      if(page?.protocol!=='https:'||page.username||page.password){
        notify('نشانی یک سایت عمومی HTTPS رو بدون نام کاربری یا رمز وارد کن.')
        return
      }
    }
    wait(true)
    try{
      await api('/api/computer',kind==='open'?{kind,url}:{kind})
      teaching.accepted({kind})
      return ''
    }catch(e){notify(e.message)}
    finally{wait(false);redraw(n=>n+1)}
  }
  async function typePrivate(text,expected){
    if(!personal||!computer?.enabled||!control||!live||busy||!expected)return
    wait(true)
    try{
      await api('/api/computer',{kind:'private',text,origin:expected})
      notify('متن تایپ شد. برای ادامه، دکمهٔ ورود سایت رو بزن.')
    }catch{notify('تایپ خصوصی انجام نشد. نشانی سایت و کادر ورود در فایرفاکس رو بررسی کن.')}
    finally{wait(false);redraw(n=>n+1)}
  }
  const devices=p.screens?.sharing||[]
  const shared=devices.find(d=>d.id===target)
  const device=id=>p.devices.find(d=>d.id===id)?.name||'مک'
  const allowed=personal?computer?.enabled:web?site?.enabled:desk?p.screens?.cloud:remote?p.rakazo?.connected&&p.rakazo?.bot:!!shared
  const teachable=!!allowed&&(personal||web||desk)
  const teaching=useDemonstration(target,teachable)
  useEffect(()=>{take(false);report(false);showTransfers(false)},[target,allowed])
  useEffect(()=>{if(occupied)take(false)},[occupied])
  useEffect(()=>{
    // Restore the screen header after a phone scrolls to the typing controls.
    if(!control&&!wide&&wrap.current)wrap.current.closest('.computer')?.scrollTo(0,0)
    if(personal&&control&&!wide&&innerWidth<=760)wrap.current?.querySelector('.hand')?.scrollIntoView({block:'nearest'})
  },[control,wide,target])
  useEffect(()=>{
    if(!wide||transfers||teaching.draft?.phase==='review')return
    const exit=e=>{if(e.key==='Escape'){e.stopPropagation();zoom(false)}}
    document.addEventListener('keydown',exit,true)
    return()=>document.removeEventListener('keydown',exit,true)
  },[wide,transfers,teaching.draft?.phase])
  async function send(action){
    if(!allowed||(!web&&!control)||!live||busy)return false
    wait(true)
    try{
      await api('/api/screen/input',{target,action})
      teaching.accepted(action)
      if(web){redraw(n=>n+1);if(action.kind!=='scroll')await refresh()}
      if(personal&&(['click','doubleClick'].includes(action.kind)||action.key==='enter'))redraw(n=>n+1)
      return true
    }
    catch(e){notify(e.message);return false}
    finally{wait(false)}
  }
  return <div ref={wrap} className={'viewer stack'+(wide?' enlarged':'')+(personal?' personalDesktop':'')}>
    <div className="row screenTabs">
      <select aria-label="انتخاب نمایشگر" value={target} onChange={e=>choose(e.target.value)} className="fill">
        <option value="cloud">میزکار همراه</option>
        {computer?.enabled&&<option value="computer">کامپیوتر شخصی</option>}
        {site?.enabled&&<option value="browser">مرورگر وب</option>}
        {devices.map(s=><option key={s.id} value={s.id}>{device(s.id)}</option>)}
        {mac&&!shared&&<option value={target}>مک قطع شده</option>}
        <option value="rakazo">کامپیوتر راکازو</option>
      </select>
      {live&&allowed&&!remote&&<span className="liveIndicator" role="status">زنده</span>}
      <button className="icon" title={wide?'کوچک کردن':'بزرگ کردن'} onClick={()=>zoom(!wide)}>{wide?<Minimize2 size={17}/>:<Maximize2 size={17}/>}</button>
    </div>
    {mac&&shared&&<MacSession key={target} session={shared} {...{api,notify,refresh}}
      stopped={()=>{take(false);report(false);zoom(false);choose('cloud')}}/>}
    {web&&<AddressBar url={site?.url} back={site?.back} reload={site?.url} {...{busy,navigate}}/>}
    {personal&&allowed&&<AddressBar origin={origin} back={status?.open} reload={status?.open} busy={busy} navigate={desktop}/>}
    <div className="glass">
      {web&&!site?.url?<div className="viewPlaceholder publicPage">
        <Globe2 size={26}/>
        <strong>{busy||site?.busy?'دارم صفحه رو باز می‌کنم…':'کدوم صفحه رو ببینیم؟'}</strong>
        <span>آدرس رو اینجا وارد کن یا لینک رو در چت بفرست.</span>
        {!busy&&!site?.busy&&<button onClick={()=>navigate('open','https://www.w3.org/')}>باز کردن یک نمونه</button>}
      </div>:allowed?(remote?<iframe title="نمای زندهٔ راکازو" sandbox="allow-scripts allow-same-origin allow-popups allow-popups-to-escape-sandbox" referrerPolicy="no-referrer"
          src={'https://app.inobot.example:8443/hamrah-view/#'+encodeURIComponent(p.rakazo.bot)}/>:
        <Feed key={web?target+load+site?.url:target} {...{target,control:(web||control)&&!busy,send,report}}/>):
        <div className="viewPlaceholder">{mac?<Laptop size={25}/>:<Monitor size={25}/>}
        <span>{mac?'اشتراک صفحه روی مک رو شروع کن.':desk?'میزکار هنوز فعال نشده.':personal?'کامپیوتر شخصی در دسترس نیست.':'اول دستیار راکازو رو وصل کن.'}</span>
        {personal?<button onClick={()=>choose('cloud')}>میزکار همراه</button>:<button onClick={()=>{zoom(false);show(mac?'devices':'connect')}}>{mac?'اتصال مک':'اتصال‌ها'}</button>}</div>}
    </div>
    {allowed&&<div className="row viewTools">
      {web&&site?.url&&<>
        {[-1,1].map(n=><button key={n} title={n===1?'پایین صفحه':'بالای صفحه'} disabled={!live||busy} onClick={()=>send({kind:'scroll',x:0.5,y:0.5,delta:520*n})}>{n===1?<ArrowDown size={16}/>:<ArrowUp size={16}/>}</button>)}
        <bdi className="fill siteTitle">{site.title}</bdi>
        <button onClick={()=>navigate('close')} disabled={busy}><X size={14}/>بستن صفحه</button>
      </>}
      {!remote&&!web&&<button disabled={!live||busy} aria-pressed={control} onClick={()=>take(!control)}>{control?<Pause size={15}/>:<MousePointer2 size={15}/>}{control?'پایان کنترل':'کنترل دستی'}</button>}
      {personal&&<>
        <button disabled={busy} onClick={()=>desktop('focus')} title="نمایش فایرفاکس"><Globe2 size={15}/>مرورگر</button>
        <button disabled={busy||!origin} onClick={()=>{zoom(false);show('applicationForm')}}><ClipboardPenLine size={15}/>تکمیل فرم</button>
        <button disabled={busy} onClick={()=>desktop('files')}><FolderOpen size={15}/>فایل‌ها</button>
        <button className="transfer-toggle" aria-haspopup="dialog" disabled={busy} onClick={()=>showTransfers(true)}><ArrowRightLeft size={15}/>انتقال فایل</button>
        <button disabled={busy} onClick={()=>desktop('terminal')}><SquareTerminal size={15}/>ترمینال</button>
        <button className="icon" disabled={busy} onClick={()=>desktop('restart')} title="راه‌اندازی دوبارهٔ فایرفاکس"><RotateCcw size={15}/></button>
      </>}
      {remote&&<a href={p.rakazo.url+'/app/'+encodeURIComponent(p.rakazo.bot)} rel="noreferrer" target="_blank">ورود و کنترل در راکازو <ArrowUpRight size={14}/></a>}
      {desk&&<a href="/api/screen/document" download><Download size={15}/>دریافت متن</a>}
      {!web&&!personal&&<span className="fill"/>}
      {desk&&site?.enabled&&<button onClick={()=>choose('browser')}><Globe2 size={15}/>وب</button>}
      {!mac&&!web&&!personal&&<button title="افزودن مک" onClick={()=>{zoom(false);show('devices')}}><Plus size={14}/>مک</button>}
    </div>}
    {teachable&&<Demonstration {...teaching} {...{target,busy,api}} compileSkill={compileSkill?info=>{
      zoom(false)
      compileSkill({...info,activeUrl:web&&site?.url?site.url:personal&&origin?origin:''})
    }:undefined} saved={()=>{
      zoom(false);notify('مهارت ذخیره شد.');show('skills')
    }}/>}
    {personal&&allowed&&<div className="desktopInfo">
      {occupied?<small role="status">دستیار داره با کامپیوتر کار می‌کنه. کنترل دستی موقتاً غیرفعاله.</small>:<>
        {origin&&<div className="row currentSite">
          <Globe2 size={13}/><bdi dir="ltr">{origin}</bdi><bdi className="fill siteTitle">{status.title}</bdi>
        </div>}
        <LoginShortcuts {...{desktop,busy,control,origin}}/>
      </>}
    </div>}
    {web&&<small className="muted">برای مطالعهٔ صفحات عمومی و دنبال کردن لینک‌ها. برای ورود به حساب از {computer?.enabled?'«کامپیوتر شخصی»':'راکازو'} استفاده کن.</small>}
    {mac&&allowed&&<small className="muted">{busy?'منتظر پاسخ مک…':shared.delegation
      ?'خواندن متن، پیمایش و تایپ در برنامه‌های انتخابی تأیید تکراری نمی‌خواد. بستن پنل اشتراک رو قطع نمی‌کنه.'
      :'برای هر حرکت روی مک اجازه بده. بستن پنل اشتراک رو قطع نمی‌کنه.'}</small>}
    {control&&live&&allowed&&!remote&&!web&&!occupied&&<Controls key={target} delegation={shared?.delegation} {...{send,busy,mac,personal,origin,typePrivate}}/>}
    {personal&&allowed&&transfers&&<Transfers close={()=>showTransfers(false)}/>}
  </div>
}
