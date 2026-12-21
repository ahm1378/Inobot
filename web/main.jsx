import {LinkedInRetry} from './LinkedInRetry.jsx'
import {Documents} from './Documents'
import {GraduationCap,FileInput,FileText,Mail} from 'lucide-react'
import {parallelFileDraft,parallelLimit,parallelRange} from './parallel-file.mjs'
import {Applications,OutreachCards} from './Applications'
import {CodingProgress} from './Coding.jsx'
import {RepoDraft,RepoProgress,repoActive} from './Repo.jsx'
import {GitBranch} from 'lucide-react'
import {Artifacts,TurnArtifacts} from './Artifacts'
import {Crew} from './Crew.jsx'
import {Steering} from './Steering.jsx'
import {LearnedLibrary,skillBoilerplate} from './Learned.jsx'
import {extractInlineSkillData,extractSchemaSummary,summarizeSkillData} from '../api/skill-data.mjs'
import {schemaForSourceKind} from '../api/source-skill.mjs'
import {Playbooks} from './Playbooks'
import {Handoff} from './Handoff'
import {Project,ProjectLibrary,parallelTitle} from './Project'
import {WorldForm,worldDefaults,workflowFor,worldPrompts,worldIntros,worldTitle} from './World'
import {GitCompareArrows,Wrench,Users} from 'lucide-react'
import {ToolPicker,ToolPriority} from './ToolPicker'
import {SquareTerminal,Globe2,SquarePen,History,CloudDownload,Star,AudioLines,Database,Download,Share,Split} from 'lucide-react'
import {VoiceSession,voiceAvailable} from './VoiceSession'
import {ModelViewer} from './ModelViewer'
import {Box,Headphones} from 'lucide-react'
import {BotForm,roles} from './BotForm'
import React,{useEffect,useRef,useState} from 'react'
import {createRoot} from 'react-dom/client'
import Markdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { PanelRight, ArrowUp, Plus, Search, Sun, Moon, LogOut, Copy, Monitor, Paperclip,
  Network, Brain, X, Sparkles, Check, ChevronLeft, Ellipsis, PenLine, Compass,
  Trash2, Square, RotateCw, UserPlus, WandSparkles, Workflow, ArrowUpLeft } from 'lucide-react'
import {Computer} from './Computer'
import {MacSession} from './Screen'
import {Avatar} from './Avatar'
import {Dictate,speechAvailable} from './Dictate'
import {Settings,serviceNames} from './Settings'
import {ConnectionFinder} from './ConnectionFinder'
import {Memory} from './Memory'
import {PilotTelemetry} from './PilotTelemetry.jsx'
import {AppLogin,Landing} from './Landing.jsx'
import {DeveloperInbox} from './developer/DeveloperInbox.jsx'
import {ManagerCard} from './manager/ManagerCard.jsx'
import {CreatorCampaignCard} from './creator/CreatorCampaignCard.jsx'
import {DailyCaseCard} from './daily/DailyCaseCard.jsx'
import '@fontsource-variable/vazirmatn'
import './main.css'
import './screen.css'
import './monochrome.css'
import './reference.css'

// Keep the installed client on its own entry page even when its session ends.
const searchQuery=new URLSearchParams(location.search)
const initialDevRunId=searchQuery.get('run')||''
const initialDevOpen=searchQuery.get('view')==='developer'||Boolean(initialDevRunId)
const appMode=searchQuery.get('app')==='1'||initialDevOpen||
  window.matchMedia('(display-mode: standalone)').matches||navigator.standalone===true
const entry=initialDevOpen?(initialDevRunId?`/?app=1&view=developer&run=${encodeURIComponent(initialDevRunId)}`:'/?app=1&view=developer'):appMode?'/?app=1':'/'
const params=new URLSearchParams(location.hash.slice(1))
const invitation=params.get('invite')||''
const direction=text=>/[\u0600-\u06ff]{2}/u.test(text)?'rtl':'auto'
const visibleInput=t=>t.repo?t.input.replace(/^\/repo\s+upload:\S+\s*/i,'').replace(/^\/repo\s+/i,''):t.input
if(location.hash&&!/^#(top|capabilities|demo|night|downloads|faq|login)$/.test(location.hash))history.replaceState(null,'',entry)
const times=stamp=>new Date(stamp).toLocaleTimeString('fa-IR',{hour:'2-digit',minute:'2-digit'})
async function api(path,body){
  const res=await fetch(path,{method:body?'POST':'GET',headers:body?{'Content-Type':'application/json'}:{},body:body?JSON.stringify(body):undefined})
  const data=await res.json().catch(()=>({error:'اتصال قطع شد. دوباره تلاش کن.'}))
  if(!res.ok) {
    if(res.status===401 && path!=='/api/login') location.replace(entry)
    throw new Error(data.error||'دوباره امتحان کن.')
  }
  return data
}
function Brand(){return <div className="brand row"><img src="/mark.svg" width="36" alt=""/>همراه</div>}
function IconButton({title,children,...rest}){
  return <button className="icon" aria-label={title} title={title} {...rest}>{children}</button>
}
function Sky(){
  const target=useRef()
  useEffect(()=>{
    const canvas=target.current
    const render=()=>{
      const w=canvas.width=canvas.clientWidth*2,h=canvas.height=canvas.clientHeight*2
      const c=canvas.getContext('2d')
      c.translate(w*.5,h*.45)
      c.scale(Math.min(w,h)/860,Math.min(w,h)/860)
      c.rotate(-.43)
      for(let j=0;j<125;j++){
        c.beginPath()
        const t=j/125
        for(let i=0;i<=420;i++){
          const a=i/420*Math.PI*2
          const d=246+58*Math.sin(a*2.7+t*2.4)*Math.sin(a*.5)**2
          const x=(d+t*125)*Math.cos(a),y=(d*.63+t*85)*Math.sin(a)+78*Math.sin(2*a+t*3)
          c.lineTo(x,y)
        }
        c.strokeStyle='hsla('+(232+32*t)+',90%,'+(66+22*t)+'%,'+(.03+.56*t*t)+')'
        c.lineWidth=.85
        c.stroke()
      }
    }
    const observer=new ResizeObserver(render);observer.observe(canvas)
    return()=>observer.disconnect()
  },[])
  return <div className="sky"><canvas ref={target}/><div className="haze"/><div className="skyTitle"><Brand/><h2>از همین‌جا شروع کنیم.</h2></div></div>
}
function SignIn({first,refresh}){
  const [signup,setSignup]=useState(Boolean(first||invitation)),[error,setError]=useState(''),[busy,setBusy]=useState(false)
  async function submit(e){
    e.preventDefault();setBusy(true);setError('')
    try{
      const data=Object.fromEntries(new FormData(e.target))
      await api(signup?'/api/register':'/api/login',{...data,code:invitation,learnPreferences:signup&&data.learnPreferences==='on'})
      await refresh()
    }catch(e){setError(e.message)}finally{setBusy(false)}
  }
  return <main className="welcome"><Sky/><div className="gate">
    <form className="stack" onSubmit={submit}>
      <Brand/><h1>{signup?'فضای خودت رو بساز':'خوش برگشتی'}</h1>
      <p className="muted">{signup?'یک نام و رمز برای ورود انتخاب کن.':'برای ادامه، وارد حساب همراه شو.'}</p>
      <label>نام کاربری<input dir="auto" name="name" autoComplete="username" required maxLength={42}/></label>
      <label>رمز عبور<input type="password" dir="ltr" name="password" required minLength={10} maxLength={256} placeholder={signup?'حداقل ۱۰ نویسه':''} autoComplete={signup?'new-password':'current-password'}/></label>
      {signup&&<label className="row preferenceOptIn"><input type="checkbox" name="learnPreferences"/>سلیقه‌ام رو بین گفت‌وگوها به خاطر بسپار</label>}
      {error&&<div role="alert" className="danger">{error}</div>}
      <button className="primary" disabled={busy}>{busy?'یک لحظه…':signup?'ساخت حساب':'ورود'}<ChevronLeft size={18}/></button>
      {first||invitation?<button type="button" className="ghost" onClick={()=>setSignup(!signup)}>{signup?'حساب دارم':'ساخت حساب'}</button>
        :<small className="muted">برای اولین ورود، لینک دعوتت رو باز کن.</small>}
    </form>
  </div></main>
}
const titles={developer:'کارهای من',finder:'پیدا کردن راه اتصال',coding:'اتصال Antigravity',tools:'ابزارها',share:'اشتراک‌گذاری گفت‌وگو',threads:'گفت‌وگوهای قبلی',modelView:'نمایش فایل سه‌بعدی',artifacts:'فایل‌های من',editBot:'ویرایش دستیار',connect:'اتصال‌ها',devices:'کامپیوترها',memory:'حافظه',bot:'دستیار جدید',profile:'حساب من',clear:'پاک کردن گفت‌وگو',skills:'مهارت‌ها',search:'جست‌وجو در گفت‌وگو'}
function Transcript({items,bot,close}){
  // Freeze the visible exchange at the time the dialog opens, even while a task is polling.
  const [lines]=useState(()=>items.flatMap(t=>[
    'من\n'+visibleInput(t),
    ...(t.output&&!t.approval?[bot.name+'\n'+t.output]:[])
  ]))
  function download(){
    const url=URL.createObjectURL(new Blob(['\ufeff',lines.join('\n\n')],{type:'text/plain;charset=utf-8'}))
    const link=document.createElement('a')
    link.href=url
    link.download='hamrah-chat.txt'
    link.click()
    setTimeout(()=>URL.revokeObjectURL(url),30000)
    close()
  }
  return <div className="stack">
    {lines.length?<><p>متن {lines.length.toLocaleString('fa-IR')} پیام و پاسخ بارگذاری‌شده در این گفت‌وگو در یک فایل متنی روی دستگاهت ذخیره می‌شه. فایل‌های پیوست و جزئیات اجرای کارها داخلش نیست.</p>
      <p className="muted">چیزی برای دیگران فرستاده نمی‌شه. قبل از اشتراک‌گذاری، اطلاعات خصوصی رو از فایل پاک کن.</p>
      <button className="primary" onClick={download}><Download size={17}/>دانلود فایل متنی</button></>:<p>هنوز پیامی برای ذخیره کردن نداری.</p>}
    <button className="ghost" onClick={close}>بستن پنجره</button>
  </div>
}
function PastChats({bot,select,busy}){
  const [chats,setChats]=useState(null), [error,setError]=useState('')
  useEffect(()=>{
    let active=true
    api('/api/threads?bot='+encodeURIComponent(bot.id))
      .then(data=>{if(active)setChats(data.items)})
      .catch(e=>{if(active)setError(e.message)})
    return ()=>{active=false}
  },[bot.id])
  if(error)return <p role="alert">{error}</p>
  if(!chats)return <p role="status">دارم گفت‌وگوهات رو پیدا می‌کنم…</p>
  return <div className="pastChats stack">
    <p className="muted">{chats.length?'با باز کردن هر گفت‌وگو، چت فعلی اینجا می‌مونه.':'هنوز گفت‌وگوی دیگه‌ای با '+bot.name+' نداری.'}</p>
    {chats.map(c=><button className="line" key={c.id} disabled={busy} onClick={()=>select(c.id)}>
      <span className="fill"><bdi>{c.title}</bdi>
        <small className="muted">{new Date(c.created).toLocaleDateString('fa-IR')} · {c.count.toLocaleString('fa-IR')} پیام</small>
      </span><ChevronLeft size={17}/></button>)}
  </div>
}
function Modal({section,close,children}){
  const ref=useRef()
  useEffect(()=>{const el=ref.current;el.showModal();return()=>el.close()},[])
  return <dialog ref={ref} aria-label={titles[section]} onCancel={close} onClick={e=>{if(e.target===ref.current)close()}}>
    <div><header className="row"><strong className="fill">{titles[section]}</strong><IconButton title="بستن" onClick={close}><X size={19}/></IconButton></header>
      <div className="modalBody">{children}</div></div></dialog>
}
const labels={first:'بخش اول',second:'بخش دوم',code:'برنامه',purpose:'هدف',language:'زبان',outputs:'فایل‌ها',pdfTitle:'عنوان گزارش',style:'قالب',title:'عنوان',limit:'تعداد',days:'تعداد روزها',scope:'روش انجام',source:'منبع',specialist:'دستیار',offset:'ادامه از نویسهٔ',ref:'ارجاع',kind:'حرکت',x:'افقی',y:'عمودی',endX:'پایان افقی',endY:'پایان عمودی',modifiers:'همراه با',key:'کلید',delta:'پیمایش',text:'متن',name:'نام فایل',params:'جزئیات',tool:'کار',server:'سرویس',goal:'درخواست',last:'آخرین مرحله',time:'زمان تهران',frequency:'تکرار',url:'نشانی',device:'دستگاه',prompt:'درخواست',input:'درخواست',to:'گیرنده',subject:'موضوع',predicate:'رابطه',object:'مقدار',objectType:'نوع پاسخ',subjectType:'نوع موضوع',query:'جست‌وجو',id:'شناسهٔ پیام',body:'متن',replace:'جایگزینی اطلاعات قبلی',path:'مسیر'}
const values={daily:'هر روز',weekly:'هر هفته',text:'متن',person:'شخص',organization:'سازمان',topic:'موضوع',project:'پروژه',place:'مکان',true:'بله',false:'خیر'}
const queryLabels=new Map([['query','جست‌وجو'],['limit','تعداد'],['cursor','ادامه از']])
function ApprovalDetail({field:k,value:v}){
  if(k==='code')return <details><summary>دیدن برنامه</summary><pre style={{maxHeight:180,overflow:'auto',whiteSpace:'pre-wrap',overflowWrap:'anywhere'}} dir="ltr">{v}</pre></details>
  if(k==='sources')return <div className="stack"><small>فقط از این صفحه‌ها گزارش می‌گیرم. تغییر یا ارسال اطلاعات در سایت جزو این کار نیست.</small>
    {v.map(url=><bdi dir="ltr" key={url} style={{overflowWrap:'anywhere'}}>{url}</bdi>)}</div>
  if(k==='params'){
    const data=Object.entries(JSON.parse(v))
    return data.map(([name,value])=><div key={name} className="pair"><span className="muted">{queryLabels.get(name)||name}</span><bdi>{typeof value==='string'?value:JSON.stringify(value)}</bdi></div>)
  }
  const display=k==='source'?({github:'GitHub',crossref:'Crossref',wiki_fa:'ویکی‌پدیای فارسی',wiki_en:'ویکی‌پدیای انگلیسی'})[v]
    :k==='kind'?({click:'کلیک',doubleClick:'دو کلیک',scroll:'پیمایش',drag:'کشیدن',move:'حرکت نشانگر',key:'کلید',text:'تایپ'})[v]
    :k==='modifiers'?v.join(' + '):k==='tool'?new Map([['search_openai_docs','جست‌وجو در مستندات'],['microsoft_docs_search','جست‌وجو در مستندات']]).get(v)
    :k==='server'?serviceNames.get(v):k.endsWith('Type')||k==='replace'||k==='frequency'?values[v]:v
  return <div className="pair"><span className="muted">{labels[k]||k}</span><bdi>{display??String(v)}</bdi></div>
}
function Approval({turn,action,busy}){
  const {approval:a}=turn
  const world=turn.project?.world
  const worldCopy={
    code:world?.skill==='running'?'فقط دادهٔ تازه رو در محیط جدا بررسی می‌کنم.':world?.skill==='learning'?'صورت کار و کد به مدل می‌رسن. دادهٔ اصلی رو جدا نگه می‌دارم.':'فایل‌هایی که انتخاب کردی برای حل مسئله به مدل می‌رسن.',
    browser:'متن این صفحه‌ها برای بررسی به مدل می‌رسه.',
    mail:'قبل از شروع، حساب و عبارت جست‌وجو رو بررسی کن.'
  }
  const computerCopy={
    computer_save:'گزارش با تغییرات تازه آماده‌ست. فقط بعد از تأیید، همین متن در فایل مشخص‌شده ذخیره می‌شه.',
    workspace_run:'محاسبات با متن همین پیام و نتایج تأییدشدهٔ این کار، در محیط جدا و بدون اینترنت انجام می‌شه. فایل‌های خروجی در همین چت می‌مونن.',
    pdf_list:'نام و مشخصات فایل‌های PDF حساب برای این درخواست به مدل می‌رسه.',
    pdf_rank:'متن فایل‌ها روی سرور خودت بررسی می‌شه. اسم و کلیدواژه‌های مشترک ده نتیجهٔ اول به مدل می‌رسن.',
    pdf_batch:'بخش‌هایی از این سندها برای این کار به مدل می‌رسه.',
    pdf_read:'بخشی از متن فایل برای این درخواست به مدل می‌رسه.',
    pdf_create:'فایل تازه در «فایل و PDF» ذخیره می‌شه و بعد از پاک کردن چت هم می‌مونه.',
    pdf_combine:'فایل تازه فقط شامل صفحه‌های ثابت می‌شه. کادرهای قابل ویرایش و یادداشت‌ها حذف می‌شن.',
    computer_signin:'فقط سایت رو باز می‌کنم. محتوای صفحه رو به مدل نمی‌فرستم. تأیید ورود با خودته.',
    csv_report:'این فایل روی سرور خودت بررسی می‌شه. فایل و گزارش رو به مدل نمی‌فرستم. جمع کل و فایل گزارش توی همین چت می‌مونن.',
    project_start:world?worldCopy[world.kind]:turn.project?.kind==='parallel'?'می‌تونی همین‌جا پیام بدی یا هر وقت خواستی بررسی رو متوقف کنی.':'بعد از شروع می‌تونی همین‌جا پیام بدی یا صفحه رو ببندی. اگر لازم باشه قبل از انتشار ازت اجازه می‌گیرم.',
    project_draft:'قبل از ذخیره، گیرنده و متن رو بررسی کن.',
    project_publish:'می‌تونی هر وقت خواستی لینک رو غیرفعال کنی.',
    project_continue:'هر وقت خواستی می‌تونی کار رو متوقف کنی.',
    computer_start:'برای همین درخواست، صفحه‌خوانی، باز کردن لینک‌ها و مرتب‌سازی در این سایت مجاز می‌شن. اگر نام فایل رو مشخص کردی، گزارش روی کامپیوترت ساخته می‌شه.',
    computer_login:'از «کنترل دستی» وارد سایت شو. داخل کادر سایت کلیک کن و از «ورود خصوصی» استفاده کن. رمز یا کد رو اینجا در چت نفرست. وقتی صفحهٔ حسابت باز شد، ادامه بده.',
    computer_redirect:'آدرس سایت تغییر کرد. اگر نشانی تازه رو می‌شناسی، با همون مجوزهای قبلی فقط در مقصد جدید ادامه می‌دم.',
    computer_continue:'صفحه رو خودت بررسی کن. ادامهٔ کار از وضعیت فعلی همین سایت شروع می‌شه.',
    computer_action:'قبل از تأیید، صفحه و مقصد رو بررسی کن. این حرکت ممکنه اطلاعات سایت رو تغییر بده.'
  }
  const [continueLocal,remember]=useState(false)
  const [background,setBackground]=useState(false)
  const [trustRemember,setTrustRemember]=useState(false)
  const offer=a.name==='project_start'&&!(world?.days>1)&&turn.project?.backgroundOffer
  const internal=['workspace_run','pdf_create'].includes(a.name)
  const allowText=a.name==='project_draft'?'ذخیرهٔ پیش‌نویس در جیمیل':a.name==='project_start'?'شروع کن':a.name==='project_publish'?'انتشار و دریافت لینک':a.name==='computer_login'?'ورود انجام شد، ادامه بده':['computer_continue','project_continue'].includes(a.name)?'ادامه بده':'تأیید همین مرحله'
  return <div className="approval panel stack">
    <strong>{a.title}</strong>
    {Object.entries(a.details).map(([k,v])=>world||a.name==='project_draft'?
      k==='days'&&v===1?null:k==='scope'?<span key={k}>{v}</span>:
      <div key={k} className="worldDetails">
        <small className="muted">{({urls:'صفحه‌های وب',files:'فایل‌های پروژه',budget:'سقف هزینه',days:'تعداد روزها',draftTo:'گیرندهٔ پیش‌نویس',body:'متن پیش‌نویس'})[k]||labels[k]||k}</small>
        {(Array.isArray(v)?v:[v]).map((value,index)=><bdi key={index} className={k==='body'?'draftBody':''} tabIndex={k==='body'?0:undefined}
          dir={['urls','to','draftTo','files'].includes(k)?'ltr':'auto'}>{typeof value==='number'?value.toLocaleString('fa-IR'):String(value)}</bdi>)}
      </div>:<ApprovalDetail key={k} field={k} value={v}/>)}
    <small className="muted">{computerCopy[a.name]|| (a.name==='reminder'?'یادآوری فقط در همین چت نمایش داده می‌شه. اعتباری مصرف نمی‌کنه.':a.name==='consult_bot'?'فقط همین درخواست برای دستیار دوم فرستاده می‌شه. به ابزارها و گفت‌وگوهات دسترسی نداره و از اعتبار همین مدل استفاده می‌کنه.':a.name.startsWith('browser_')?'متن صفحهٔ عمومی برای بررسی به مدل می‌رسه.':a.name==='mac_observe'?'با تأیید جداگانه روی مک، نوشته‌های روی صفحه برای این درخواست به مدل می‌رسه.':a.name==='mac_action'?'برای انجام این حرکت، روی خود مک هم تأیید می‌گیری.':a.name==='desk_write'?'فایل روی میزکارت ساخته می‌شه و بعد از بررسی، نسخه‌ای کنار این پیام می‌مونه.':a.name==='continue_work'?'از آخرین نتیجه ادامه می‌دم. اگر مدل پولی باشه هزینهٔ عادی داره.':a.name==='routine'?'هر اجرا از اعتبار مدل استفاده می‌کنه و تأییدهای لازم همچنان ازت خواسته می‌شه.':a.name==='remember'?'در حافظهٔ شخصی تو ذخیره می‌شه.':'نتیجه برای ادامهٔ همین کار در اختیار مدل قرار می‌گیره.')} تا {times(turn.until)}</small>
    {internal&&<label className="row"><input type="checkbox" checked={continueLocal} style={{width:16,height:16}} onChange={e=>remember(e.target.checked)}/>تا پنج مرحلهٔ دیگه برای محاسبه، بازبینی مستقل و ساخت فایل همین کار ادامه بده. هر مرحله ممکنه هزینه داشته باشه.</label>}
    {a.trustOption&&<label className="row"><input type="checkbox" checked={trustRemember} style={{width:16,height:16,flex:'none'}} onChange={e=>setTrustRemember(e.target.checked)}/><span>{a.trustOption.label}</span></label>}
    {offer&&<label className="row"><input type="checkbox" checked={background} style={{width:16,height:16,flex:'none'}} onChange={e=>setBackground(e.target.checked)}/>
      <span>تا ۷۲ ساعت در پس‌زمینه ادامه بده و بعد از قطعی موقت دوباره تلاش کن.{!world&&<> حداکثر ۲۰۰ مرحله{offer==='shared'?' و ۰٫۲۵ دلار از اعتبار مشترک':''}.</>}</span>
    </label>}
    <div className="row">{[true,false].map(allow=><button key={String(allow)} disabled={busy} className={allow?'primary':''}
      onClick={()=>action('/api/decide',{id:turn.id,nonce:a.nonce,allow,...(allow&&internal&&continueLocal?{inside:true}:{}),...(allow&&offer&&background?{background:true}:{}),...(allow&&trustRemember&&a.trustOption?{trustGrant:a.trustOption.grant}:{})})}>{allow?allowText:'انجام نده'}</button>)}</div>
  </div>
}
const md={img:({alt})=><span>{alt}</span>,a:({href,children})=>/^https?:\/\//i.test(href)?<a href={href} target="_blank" rel="noopener noreferrer">{children}</a>:<span>{children}</span>}
const safeInlineData=text=>{try{return extractInlineSkillData(text)}catch{return null}}
function Turn({item:t,bot,apply,files,openComputer,openCoding,findConnection,action,retry,notify,saveSkill,compileSkill,canCompile,busy,handoff,sync,revise}){
  const hasInlineData=t.status==='done'&&!t.project&&!t.repo&&!!safeInlineData(t.input)
  const compilable=canCompile&&t.status==='done'&&!t.project&&!t.repo&&!t.skillSuggestion&&(
    hasInlineData||
    t.artifacts?.some(a=>/\.(?:csv|json)$/i.test(a.name||''))||
    /https:\/\/[^\s<>)"'«»]+/i.test(t.input)||
    t.events?.some(e=>/جیمیل|ایمیل|خواندن صفحه|مرورگر|فضای جداگانه/.test(e))
  )
  return <article id={'t'+t.id} className="turn">
    <div className="timestamp">{times(t.created)}</div>
    <div className="bubble" dir={direction(t.input)}>{t.project?.kind==='parallel'?<ParallelInput text={t.input}/>:visibleInput(t)}</div>
    <div className="reply"><div className="fill">

      {(t.events.length>0||t.spend)&&<details className="receipt" aria-label="شواهد و مراحل اجرا"><summary style={{display:'flex',flexWrap:'wrap',gap:8,alignItems:'center'}}><span>{t.events.length>0?t.events.length.toLocaleString('fa-IR')+' مرحله و شاهد':'هزینهٔ پیام'}</span><small className="muted">مشاهده: <bdi>{times(t.updatedAt||t.created)}</bdi></small></summary>
        {t.spend&&<div className="row" style={{flexWrap:'wrap'}}>هزینهٔ مدل مشترک · <bdi dir="ltr">${t.spend.used.toLocaleString('en-US',{maximumFractionDigits:6})}</bdi></div>}
        {t.spend?.reserved>0&&<div className="row" style={{flexWrap:'wrap'}}>در انتظار تسویه · <bdi dir="ltr">${t.spend.reserved.toLocaleString('en-US',{maximumFractionDigits:6})}</bdi></div>}
        {t.events.map((s,i)=><div className="row" style={{flexWrap:'wrap',overflowWrap:'anywhere'}} key={i}><Check size={14}/><bdi dir="auto">{s}</bdi></div>)}</details>}
      {t.project&&<Project item={t} {...{api,notify,sync,revise}}/>}
      {t.coding&&(!t.coding.pinned||!t.output||t.approval)&&<CodingProgress ticket={t.coding} api={api} onChange={sync}/>}
      {t.repo&&<RepoProgress item={t} api={api} sync={sync}/>}
      {t.linkedinLogin&&<LinkedInRetry turn={t} openComputer={openComputer} api={api}/>}
      {t.outreach?.length>0&&<OutreachCards drafts={t.outreach} apply={apply} sync={sync}/>}
      {t.documents?.map(doc=><a className="row" dir="auto" key={doc.id} download href={'/api/documents/download?id='+doc.id}><FileText size={17}/>{doc.name} · {doc.pages.toLocaleString('fa-IR')} صفحه</a>)}
      {t.artifacts?.length>0&&<TurnArtifacts items={t.artifacts} api={api}/>}
      {t.crew?.map((row,i)=><details key={i} className="receipt"><summary>{row.name} · {row.kind} · {row.stage}</summary>
        {row.result&&<div className="crewResult" dir="auto">{row.result}</div>}</details>)}
      <Steering turn={t} bot={bot.id} api={api} sync={sync} busy={busy}/>
      {t.approval?<Approval key={t.approval.nonce} turn={t} action={action} busy={busy}/>:t.output?
        <><div className="answer" dir={direction(t.output)}><Markdown remarkPlugins={[remarkGfm]} components={md}>{t.output}</Markdown></div>
        {t.managerGoal&&<ManagerCard managerGoal={t.managerGoal} api={api} sync={sync} openComputer={openComputer}/>}
        {t.creatorCampaign&&<CreatorCampaignCard creatorCampaign={t.creatorCampaign} api={api} sync={sync}/>}
        {t.dailyCase&&<DailyCaseCard dailyCase={t.dailyCase} api={api} sync={sync} notify={notify}/>}
        {t.coding?.pinned&&<CodingProgress ticket={t.coding} api={api} onChange={sync}/>}
        {t.codingAccess===true&&<button type="button" className="row" onClick={openCoding}><SquareTerminal size={17}/>اتصال Antigravity</button>}
        {t.applicationQuery&&<button type="button" className="row" onClick={()=>apply('search',t.applicationQuery)}><GraduationCap size={17}/>بررسی موقعیت‌ها و آماده کردن نامه</button>}
        {canCompile&&t.status==='done'&&t.skillSuggestion&&<div className="panel row" style={{marginTop:8,gap:10,flexWrap:'wrap',alignItems:'center'}}>
          <WandSparkles size={16}/>
          <span className="fill" style={{fontSize:13}}>
            این کار تکراری را <strong>{t.skillSuggestion.occurrences.toLocaleString('fa-IR')} بار</strong> در چت انجام دادی؛ می‌تونی به مهارت دائمی تبدیلش کنی تا دفعات بعد <strong>بدون هزینهٔ مدل (۰ دلار)</strong> اجرا شود.
          </span>
          <button type="button" className="primary" style={{fontSize:12,padding:'5px 12px'}} onClick={()=>compileSkill({prompt:t.input,suggestion:t.skillSuggestion,autoDraft:true})}>
            تبدیل خودکار به مهارت صفر‌دلاری
          </button>
        </div>}
        <div className="row tools"><IconButton title="کپی پاسخ" onClick={()=>navigator.clipboard.writeText(t.output).then(()=>notify('کپی شد.')).catch(()=>notify('متن رو انتخاب کن.'))}><Copy size={15}/></IconButton>
        {t.status==='done'&&!t.outreach?.length&&<IconButton title="آماده‌سازی ایمیل از پاسخ" onClick={()=>apply('email',t.output)}><Mail size={15}/></IconButton>}
        {t.status==='done'&&<IconButton title="ساخت PDF از پاسخ" onClick={()=>files({seed:t.output})}><FileText size={15}/></IconButton>}
        {t.status==='done'&&<IconButton title="ذخیره به‌عنوان مهارت" onClick={()=>saveSkill(t)}><WandSparkles size={15}/></IconButton>}
        {compilable&&<IconButton type="button" title="ساخت مهارت صفر‌دلاری" onClick={()=>compileSkill({prompt:t.input})}><Workflow size={15}/></IconButton>}
        <IconButton title="ویرایش و تلاش دوباره" onClick={()=>retry(t.input,t.screen,t.project?.kind,t.project?.world)}><RotateCw size={15}/></IconButton></div></>
        :t.project||t.repo?null:<div role="status" className="muted row pulse"><Avatar {...bot} status={t.status}/>{t.stage||'دارم بررسی می‌کنم'}<span>•••</span></div>}
      {t.connection&&<button type="button" className="cfLaunch" onClick={()=>findConnection(t.connection)}><Search size={16}/>پیدا کردن راه اتصال</button>}
      {!t.repo&&(t.status==='done'||t.handoff)&&<Handoff item={t} bot={bot} {...handoff}/>}
    </div></div>
  </article>
}
const ideas={
  assistant:['برای هفته‌ام برنامه بچین','یادت باشه جواب کوتاه رو ترجیح می‌دم','کمکم کن بین دو گزینه تصمیم بگیرم'],
  writer:['این متن رو روان‌تر کن','برای یک جلسه دعوت‌نامه بنویس','یک متن کوتاه برای معرفی محصول بنویس'],
  researcher:['این دو گزینه رو مقایسه کن','سؤال‌های تحقیق رو مشخص کن','این ادعا رو بررسی کن'],
  developer:['کدم رو بررسی کن','برای این تابع تست بنویس','ریشهٔ این خطا رو پیدا کن']
}
const parallelIdeas=[
  'جمع این عددها رو حساب کن. هر مقدار رو فقط یک بار بشمار.\n[8, 3, 8, 12, 3, 6]',
  'بیشترین مجموع سه روز پشت سر هم رو پیدا کن.\n[15, 3, 8, 22, 7, 4]',
  'از بین این قیمت‌ها، مجموع دو خرید با بیشترین هزینهٔ ممکن تا سقف ۱۰۰ رو حساب کن.\n[55, 62, 18, 83, 37, 41]'
]
function ParallelInput({text}){
  const range=parallelRange(text)
  if(!range)return text
  const [start,end]=range
  const lines=part=>part.split('\n').map((line,i)=>{
    const check=/^(\s*(?:آزمون|check)\s*:\s*)(.*)$/i.exec(line)
    return <React.Fragment key={i}>{i>0?'\n':''}{check?<>{check[1]}<bdi dir="ltr">{check[2]}</bdi></>:line}</React.Fragment>
  })
  return <>{lines(text.slice(0,start))}<bdi dir="ltr">{text.slice(start,end)}</bdi>{lines(text.slice(end))}</>
}
const skillIdeas={memory:'یادت باشه ',inbox:'ایمیل‌های مهم امروز رو خلاصه کن',research:'دربارهٔ این موضوع تحقیق کن و لینک منبع بده',computer:'روی کامپیوترم در پوشه دنبال این فایل بگرد',schedule:'هر روز ساعت ۹ صبح ',plan:'برنامه اجرایی این پروژه رو آماده کن',draft:'این پیش‌نویس رو ویرایش کن',compare:'مقایسه کن',meeting:'صورت‌جلسه رو خلاصه کن',code:'این تابع رو پیاده‌سازی کن','code-review':'این کد رو بررسی کن'}
function Workspace({profile:p,refresh}){
  const [id,choose]=useState('assistant'), [items,update]=useState([]),[draft,setDraft]=useState(''),[busy,setBusy]=useState(false)
  const [section,show]=useState(initialDevOpen?'developer':params.has('gmail')?'connect':''),[toast,setToast]=useState(''),[careful,mode]=useState(false)
  const [source,selectSource]=useState(null),[routineDraft,setRoutineDraft]=useState(''),[routineSkill,setRoutineSkill]=useState(null)
  const preferred=p.screens?.computer?.enabled?'computer':'cloud'
  const [target,setTarget]=useState(preferred)
  const [watchOnly,setWatchOnly]=useState(false)
  const [documents,setDocuments]=useState(null)
  const [pdfs,selectPdfs]=useState([])
  const [applications,setApplications]=useState(null)
  const [connectionSeed,setConnectionSeed]=useState({})
  function findConnection(seed={}){
    setConnectionSeed(seed)
    show('finder')
  }
  function apply(initial='search',seed=''){
    setMenu(false);setVoice(false);setApplications({initial,seed})
  }
  async function openComputer(url){
    setApplications(null)
    if(!p.screens?.computer?.enabled)return notify('کامپیوتر شخصی در دسترس نیست.')
    setRail(true);setTarget('computer');setWatchOnly(false)
    if(innerWidth<=1040)toggle(false)
    if(url){
      notify('دارم صفحه رو در کامپیوتر شخصی باز می‌کنم…')
      try{await api('/api/computer',{kind:'open',url})}catch(e){notify(e.message)}
    }
  }
  const [rail,setRail]=useState(false),[filter,setFilter]=useState(''),[menu,setMenu]=useState(false)
  const [searching,setSearching]=useState(false)
  const [onServer,setOnServer]=useState(false)
  const pcChat=rail&&target==='computer'&&!watchOnly
  useEffect(()=>{setWatchOnly(false)},[id,rail,target])
  const [voice,setVoice]=useState(false)
  useEffect(()=>setVoice(false),[id,section,rail])
  const [drawer,toggle]=useState(window.innerWidth>760),[query,search]=useState(''),[theme,setTheme]=useState(localStorage.getItem('theme')||(matchMedia('(prefers-color-scheme: dark)').matches?'dark':'light'))
  const [invite,setInvite]=useState(''),[loaded,setLoaded]=useState(false)
  const bot=p.bots.find(b=>b.id===id)||p.bots[0],input=useRef(),box=useRef(),file=useRef(),timer=useRef(),epoch=useRef(0)
  const active=items.find(t=>['waiting','running','remote'].includes(t.status))
  const last=active||items.at(-1),working=!!active
  const polling=working||items.some(t=>t.status==='replying')
  const tracking=items.some(t=>['queued','running'].includes(t.coding?.status)||repoActive(t.repo?.status))
  const [project,selectProject]=useState(''),[revision,setRevision]=useState(null)
  const [repoSource,setRepoSource]=useState({})
  const repoMode=project==='repo'&&!working
  const parallel=['parallel','parallelFresh'].includes(project)&&!working
  const [crew,setCrew]=useState([])
  const teammates=p.bots.filter(b=>b.id!==id)
  const [workflow,setWorkflow]=useState(()=>worldDefaults())
  const world=project==='world'&&!working
  const [priority,setPriority]=useState([])
  const regularChat=!project&&!rail&&!voice&&!working&&!applications
  useEffect(()=>{
    setPriority([])
    if(!regularChat&&section==='tools')show('')
  },[id,regularChat,careful,onServer])
  const billing=p.serverModel&&(onServer||(!p.model&&!p.budget))?'local':!p.model&&p.budget?'shared':null
  const antigravityReview=p.owner===true&&p.antigravityReview===true
  useEffect(()=>setWorkflow(prev=>({...prev,quick:false,days:1,antigravity:false})),[billing,careful,antigravityReview])
  const dataPicker=useRef(),dataRead=useRef(0)
  async function importData(e){
    const picker=e.currentTarget,source=picker.files[0]
    picker.value=''
    if(!source)return
    const ticket=++dataRead.current
    const currentDraft=()=>ticket===dataRead.current&&picker===dataPicker.current&&input.current?.value===draft&&id===current.current
    try{
      const next=await parallelFileDraft(source,draft)
      if(!currentDraft())return
      setDraft(next)
      notify(/\.csv$/i.test(source.name)?'مقدارهای CSV به صورت متن در پیش‌نویس قرار گرفتن.':'داده‌ها به پیش‌نویس اضافه شدن.')
      requestAnimationFrame(()=>{
        const el=input.current
        if(!el||el.value!==next)return
        el.focus()
        if(!draft.trim())el.setSelectionRange(0,0)
      })
    }catch(error){if(currentDraft())notify(error.message)}
  }
  function setProject(value,previous){
    setRepoSource({})
    if(value==='team'){
      setRail(false);setVoice(false)
      setCrew(teammates.slice(0,2).map((b,i)=>({bot:b.id,kind:i?'review':'compute',task:''})))
    }else setCrew([])
    selectProject(value);setRevision(null)
    setPriority([])
    const strategy=!previous?'auto':previous.strategy||(previous.parallel?'multi':'single')
    setWorkflow(worldDefaults(previous?.kind,strategy))
    if(value==='world'){setVoice(false);setRail(false)}
  }
  function revise(item,fresh=false){
    close()
    if(item.project?.world?.skill==='ready'){
      const sourceKind=item.project.world.kind||item.sourceKind||'code'
      const savedUrls=item.project.world.skillUrls||item.urls||[]
      const savedQuery=item.project.world.skillQuery||item.query||''
      setProject('world')
      setDraft(item.input)
      setWorkflow({
        ...worldDefaults(sourceKind,'selective'),
        kind:sourceKind,
        strategy:'selective',
        skill:item.id,
        lockedGoal:item.input,
        previousDraft:draft,
        urls:Array.isArray(savedUrls)?savedUrls.join('\n'):'',
        query:savedQuery,
        oldSchema:item.project.world.skillSchema||item.schema||null,
        skillRevision:item.project.world.skillRevision||item.revision||1
      })
      return
    }
    if(item.project.kind==='parallel'){
      setRail(false)
      fill(item.input,undefined,fresh?'parallelFresh':'parallel')
      // Start a fresh request, highlighting only the data for replacement.
      requestAnimationFrame(()=>{
        const range=parallelRange(item.input)
        if(range&&input.current?.value===item.input)input.current.setSelectionRange(...range)
      })
      return
    }
    setProject(item.project.kind)
    setRevision({turn:item.id,label:item.input.slice(0,40)})
    setRail(false)
    requestAnimationFrame(()=>input.current?.focus())
  }
  useEffect(()=>setProject(''),[id])
  const close=()=>{show('');selectSource(null);search('');setMenu(false);setToast('')}
  const drafts=useRef({})
  const current=useRef(id)
  current.current=id
  const menuRef=useRef(),headerRef=useRef()
  const [more,setMore]=useState(false)
  useEffect(()=>{
    // Close the drawer on rotation and when the computer needs the space.
    const compact=matchMedia(rail?'(max-width: 1040px)':'(max-width: 760px)')
    const collapse=()=>{if(compact.matches)toggle(false)}
    collapse()
    compact.addEventListener('change',collapse)
    return()=>compact.removeEventListener('change',collapse)
  },[rail])
  useEffect(()=>{
    function dismiss(e){
      if(!menuRef.current?.contains(e.target))setMenu(false)
      if(!headerRef.current?.contains(e.target))setMore(false)
    }
    function escape(e){
      if(e.key!=='Escape')return
      if(more)setMore(false)
      else if(menu)setMenu(false)
      else if(!section)setRail(false)
    }
    document.addEventListener('pointerdown',dismiss);document.addEventListener('keydown',escape)
    return()=>{document.removeEventListener('pointerdown',dismiss);document.removeEventListener('keydown',escape)}
  },[section,more,menu])
  const notify=s=>{setToast(s);clearTimeout(timer.current);timer.current=setTimeout(()=>setToast(''),3800)}
  function open(botId){if(botId!==id){selectPdfs([]);setRoutineDraft('');setTarget(preferred);epoch.current++;update([]);setLoaded(false);drafts.current[id]=draft;choose(botId);setDraft(drafts.current[botId]||'')}if(innerWidth<=760)toggle(false);close()}
  async function sync(){
    if(current.current!==id)return
    const seq=++epoch.current
    const response=await api('/api/history?bot='+encodeURIComponent(id))
    if(seq===epoch.current){update(response.turns);setLoaded(true)}
  }
  useEffect(()=>{
    let active=true
    const poll=()=>{if(active&&document.visibilityState==='visible')sync().catch(e=>notify(e.message))}
    poll()
    const iv=setInterval(poll,polling?1250:tracking?2400:10500)
    document.addEventListener('visibilitychange',poll)
    return()=>{active=false;clearInterval(iv);document.removeEventListener('visibilitychange',poll)}
  },[id,polling,tracking])
  useEffect(()=>{
    if(last?.approval?.screen){
      setWatchOnly(false)
      setTarget(last.approval.screen)
      setRail(true)
    }
    const boxEl=box.current
    if(boxEl)boxEl.scrollTop=boxEl.scrollHeight
  },[id,last?.id,last?.status,last?.approval?.nonce])
  useEffect(()=>{
    if(box.current)box.current.scrollTop=box.current.scrollHeight
  },[items.at(-1)?.id,items.at(-1)?.status])
  useEffect(()=>{
    const stream=box.current
    if(rail&&stream&&last?.approval?.screen)stream.scrollTop=stream.scrollHeight
  },[rail,last?.approval?.nonce])
  useEffect(()=>{input.current.style.height='auto';input.current.style.height=Math.min(170,input.current.scrollHeight)+'px'},[draft])
  useEffect(()=>{localStorage.setItem('theme',theme)},[theme])
  useEffect(()=>{
    const reload=()=>{if(document.visibilityState==='visible')refresh().catch(e=>notify(e.message))}
    if(section||last?.status||rail)reload()
    const timer=setInterval(reload,8000)
    return()=>clearInterval(timer)
  },[section,last?.status,rail])
  async function action(path,body){
    if(busy)return
    setBusy(true)
    try{
      const {displayDraft,...payload}=body
      await api(path,payload)
      if(path==='/api/chat'&&payload.documentIds&&current.current===id)selectPdfs([])
      if(path==='/api/chat'){delete drafts.current[id];if(current.current===id){setDraft(value=>value===(displayDraft??body.input)?(workflow.lockedGoal?workflow.previousDraft||'':''):value);setProject('')}}
      await sync()
      await refresh()
    }catch(e){notify(e.message)}finally{setBusy(false)}
  }
  async function switchChat(thread=null){
    if(busy||!loaded)return
    if(polling)return notify('بعد از پایان کار می‌تونی گفت‌وگو رو عوض کنی. همین‌جا هم می‌تونی سؤال بپرسی.')
    setBusy(true)
    try{
      await api('/api/threads',{bot:id,thread})
      if(current.current!==id)return
      close()
      setRail(false);setVoice(false);setRoutineDraft('');setProject('')
      selectPdfs([]);setLoaded(false);update([])
      await sync()
      await refresh()
      input.current?.focus()
    }catch(e){notify(e.message)}finally{setBusy(false)}
  }
  async function voiceSubmit(text){
    if(current.current!==id||!loaded||working||busy||rail||section||!voice)throw Error('این گفت‌وگو آماده نیست.')
    setBusy(true)
    try{
      const {id:turnId}=await api('/api/chat',{bot:id,input:text,onServer,careful})
      await sync()
      await refresh()
      return turnId
    }finally{setBusy(false)}
  }
  function fill(text,screen,retryKind,previous){
    if(retryKind==='world'){
      if(working||busy)return notify('بعد از پایان کار می‌تونی دوباره مقایسه کنی.')
      setProject('world',previous)
    }
    if(['parallel','parallelFresh'].includes(retryKind)&&!working)setProject(retryKind)
    if(screen==='computer'){
      if(!p.screens?.computer?.enabled)return notify('کامپیوتر شخصی در دسترس نیست.')
      setRail(true);setTarget(screen);setWatchOnly(false)
      if(innerWidth<=1040)toggle(false)
    }else if(screen==='browser'||screen==='cloud'){
      if(!(screen==='browser'?p.screens?.browser?.enabled:p.screens?.cloud))return notify('نمایشگر این مهارت در دسترس نیست.')
      setProject('');setRail(true);setTarget(screen);setWatchOnly(false)
      if(innerWidth<=1040)toggle(false)
    }
    close();setDraft(text);if(innerWidth<=760)toggle(false);requestAnimationFrame(()=>input.current?.focus())
  }
  const reportIdea='از یک صفحهٔ وب برام گزارش بساز'
  function suggest(idea){
    if(idea!==reportIdea)return fill(idea)
    if(innerWidth<=1040)toggle(false)
    setRail(true);setTarget('browser')
    const link=p.screens.browser.url||'https://www.iana.org/help/example-domains'
    fill('صفحهٔ '+link+' رو در مرورگر باز کن. خلاصهٔ فارسی همراه با منبع رو در فایل report.txt بنویس.')
    requestAnimationFrame(()=>{const start=input.current?.value.indexOf(link);if(start>=0)input.current.setSelectionRange(start,start+link.length)})
  }
  function compileSkill({target:demoTarget,prompt,activeUrl='',suggestion=null,autoDraft=true}){
    if(working||busy)return notify('بعد از پایان کار جاری می‌تونی مهارت اجرایی بسازی.')
    const inline=safeInlineData(prompt)
    const foundUrls=suggestion?.urls||[...(prompt.match(/https:\/\/[^\s<>«»"'،؛)]+/gi)||[]),...(activeUrl&&/^https:\/\//i.test(activeUrl)?[activeUrl]:[])]
    const uniqueUrls=[...new Set(foundUrls)].slice(0,4)
    const mailHint=/\bgmail\b|جیمیل|ایمیل|صندوق ورودی/iu.test(prompt)&&demoTarget!=='browser'
    const kind=suggestion?.kind||(inline?'code':(demoTarget==='browser'||uniqueUrls.length)?'browser':mailHint?'mail':'code')
    const inlineSchema=inline?(()=>{try{return extractSchemaSummary(inline.data)}catch{return null}})():null
    const inputFormat=kind==='code'?(inline?.format||'json'):kind
    const cleanPrompt=(inline?.intentText||suggestion?.goal||prompt).trim()
    const readyForAutoDraft=autoDraft&&cleanPrompt.length>=4&&(kind!=='code'||!!inlineSchema)
    close()
    setRail(false)
    setProject('world')
    setWorkflow({
      ...worldDefaults(kind,'selective'),
      kind,
      strategy:'selective',
      skill:'learn',
      simple:true,
      inputFormat,
      inputSchema:kind==='code'?inlineSchema:schemaForSourceKind(kind),
      ...(inline&&inlineSchema?{
        file:inline.fileName,
        data:inline.raw,
        summary:summarizeSkillData(inline.data,inline.format),
      }:{}),
      urls:uniqueUrls.join('\n'),
      ...(kind==='mail'?{query:suggestion?.query||'newer_than:7d'}:{}),
      ...(readyForAutoDraft?{autoDraftNonce:Date.now()}:{}),
    })
    setDraft(cleanPrompt.slice(0,3200))
    notify(readyForAutoDraft?'داده و قاعده بارگذاری شد؛ دارم مثال‌های آزمون مهارت صفر‌دلاری رو هم خودکار می‌سازم…':'منبع و قاعده آماده شد؛ «پیشنهاد خودکار مثال‌های آزمون» رو بزن تا برنامهٔ اجرایی بدون هزینه ساخته بشه.')
    requestAnimationFrame(()=>input.current?.focus())
  }
  function schedule(text,screen){
    if(screen==='computer'){
      if(!p.screens?.computer?.enabled)return notify('کامپیوتر شخصی در دسترس نیست.')
      setTarget(screen)
    }
    close();setRoutineSkill(null);setRoutineDraft({text,screen});if(innerWidth<=1040)toggle(false);setRail(true)
  }
  function scheduleLearnedSkill(skillRow){
    close();setRoutineDraft('');setRoutineSkill(skillRow);if(innerWidth<=1040)toggle(false);setRail(true)
  }
  function send(){
    if(!draft.trim()||busy)return
    if(project==='repo'||/^\/repo(?:\s|$)/i.test(draft.trim())){
      if(!p.repos)return notify('کار روی مخزن کد برای این سرور فعال نیست.')
      if(working||rail||voice||pdfs.length||project&&!repoMode)return notify('برای کار روی مخزن به چت عادی و بدون پیوست برگرد.')
      const source=repoSource.ref?.trim()
      if(repoMode&&repoSource.loading)return notify('فایل هنوز در حال بارگذاریه.')
      if(repoMode&&!source)return notify('نشانی مخزن عمومی گیت‌هاب رو بده یا فایل کد رو بارگذاری کن.')
      if(repoMode&&!repoSource.name&&!/^https:\/\/github\.com\/[^\s?]+$/i.test(source))return notify('نشانی کامل مخزن عمومی گیت‌هاب رو بدون اطلاعات ورود وارد کن.')
      const message=repoMode?'/repo '+source+'\n'+draft.trim():draft.trim()
      if(message.length>16000)return notify('متن پیام رو کمی کوتاه‌تر کن.')
      return action('/api/chat',{bot:id,input:message,displayDraft:draft})
    }
    if(pdfs.length){
      if(project||working||rail||voice)return notify('برای فرستادن پیوست‌ها به چت عادی برگرد.')
      return action('/api/chat',{bot:id,input:draft,careful,onServer,documentIds:pdfs.map(f=>f.id)})
    }
    if(project==='team'&&!working){
      if(crew[0]?.bot===crew[1]?.bot||crew.length!==2||crew.some(row=>!row.task.trim()||row.kind==='read'&&!row.url))
        return notify('دو دستیار متفاوت با شرح کار و نشانی لازم انتخاب کن.')
      return action('/api/chat',{bot:id,input:draft,project:'team',workflow:crew,careful,onServer})
    }
    if(world){
      try{
        const upgrading=!!workflow.lockedGoal&&workflow.evolveMode==='upgrade'
        const needsBoilerplate=(workflow.simple||upgrading)&&!/\breport\s*\(\s*input\s*\)/.test(draft)
        const input=needsBoilerplate?draft.trim()+skillBoilerplate:draft
        const data=workflowFor(workflow,input,p.gmail,antigravityReview)
        if(input.length>3500)throw Error('متن پیام رو کوتاه‌تر کن.')
        action('/api/chat',{bot:id,input,careful,onServer,project:'world',workflow:data,displayDraft:draft})
      }catch(error){setWorkflow(prev=>({...prev,error:error.message,quick:false}))}
      return
    }
    if(parallel&&draft.length>parallelLimit)return notify('متن و داده‌ها با هم باید حداکثر ۳٬۵۰۰ نویسه باشن.')
    if(!project&&!working){
      const text=draft.trim()
      if(/^(?:فرم(?: این (?:صفحه|سایت))?(?: رو| را)? (?:پر|تکمیل) کن|تکمیل فرم|\/fill)$/u.test(text)){setDraft('');return apply('form')}
      if(/^(?:اپلای|\/apply)$/i.test(text)){setDraft('');return apply()}
      const position=text.match(/^(?:اپلای|\/apply)\s+(https:\/\/\S+)$/i)
      if(position){setDraft('');return apply('position',position[1])}
    }
    const screen=!project&&!working&&rail&&(!watchOnly||target!=='computer')&&(target!=='cloud'||p.screens?.cloud)?target:undefined
    const toolGroups=regularChat&&priority.length?priority.map(group=>group.id):undefined
    action('/api/chat',{bot:id,input:draft,careful,onServer,screen,project:!working&&project||undefined,revision:working?undefined:revision?.turn,alongside:active?.id,toolGroups})
  }
  const websiteIdeas=['محتوای همین صفحه رو خلاصه کن','گزارش همین صفحه رو در فایل report.txt ذخیره کن','از چند صفحه گزارش بساز']
  function websiteIdea(idea){
    if(idea!==websiteIdeas[2])return fill(idea)
    fill('این صفحه‌ها رو بررسی کن. برای مریخ، زهره و زمین هر کدوم در یک جملهٔ فارسی بگو چندمین سیاره از خورشیده. ترتیب رو به حروف بنویس. نتیجه رو در فایل planets.txt ذخیره کن.\nhttps://science.nasa.gov/venus/venus-facts/\nhttps://science.nasa.gov/earth/facts/\nhttps://science.nasa.gov/mars/facts/')
  }
  async function attach(e){
    const f=e.target.files[0];e.target.value=''
    if(!f)return
    if(f.size>50000)return notify('یک فایل متنی کوچک‌تر انتخاب کن.')
    const content=await f.text()
    if(content.includes('\0')||draft.length+content.length+f.name.length+8>16000)return notify('فایل متنی حداکثر ۱۶ هزار حرف باشه.')
    fill(draft+'\n'+f.name+'\n'+content)
  }
  const nav=[['developer',GitBranch,'کارهای من'],['artifacts',Paperclip,'فایل‌های من'],['memory',Brain,'حافظه'],['devices',Monitor,'کامپیوترها'],['skills',WandSparkles,'مهارت‌ها']]
  const primary=p.bots.find(b=>b.id==='assistant')
  const primaryStatus=id===primary?.id?last?.status:primary?.status
  const initials=p.user.name.trim().split(/\s+/).slice(0,2).map(s=>Array.from(s)[0]).join('').toUpperCase()
  const roster=p.bots.filter(b=>(searching||b!==primary)&&(b.name+' '+(b.preview||'')+' '+roles[b.role]).toLowerCase().includes(filter.trim().toLowerCase()))
  function searchBots(value){setSearching(value);setFilter('')}
  function toggleComputer(){
    if(!rail&&last?.approval?.screen)setTarget(last.approval.screen)
    setRail(!rail)
    if(innerWidth<=1040)toggle(false)
  }
  const macSessions=p.screens?.sharing||[]
  function openMac(device){
    close()
    if(!macSessions.some(s=>s.id===device)){show('devices');return}
    setTarget(device);setWatchOnly(false);setRail(true)
    if(innerWidth<=1040)toggle(false)
  }
  const settings={api,profile:p,refresh,notify,section}
  return <main className={'space '+theme+(drawer?' expanded':'')}>
    {drawer&&<div className="backdrop" onClick={()=>toggle(false)}/>}
    <aside>
      <div className="row sidebarHead">
        <IconButton title="بستن فهرست" onClick={()=>toggle(false)}><PanelRight size={17}/></IconButton>
        <span className="fill"/>
        <IconButton title="جست‌وجوی دستیار" aria-expanded={searching} onClick={()=>searchBots(!searching)}>{searching?<X size={20}/>:<Search size={20}/>}</IconButton>
        <IconButton title="دستیار جدید" onClick={()=>show('bot')}><Plus size={23}/></IconButton>
      </div>
      {searching?<label className="rosterSearch"><Search size={16}/><input autoFocus aria-label="جست‌وجوی دستیار" placeholder="جست‌وجو" value={filter} onChange={e=>setFilter(e.target.value)} onKeyDown={e=>{if(e.key==='Escape'){e.stopPropagation();searchBots(false)}}}/></label>:
        primary&&<button className="primaryBot" aria-current={id===primary.id} onClick={()=>open(primary.id)}>
          <span className="face"><Avatar {...primary} big status={primaryStatus}/><span className="star"><Star size={11} fill="currentColor"/></span>
            {['running','waiting','remote'].includes(primaryStatus)&&<i className={'dot '+primaryStatus}/>}</span>
          <bdi>{primary.name}</bdi>
        </button>}
      <nav className="fill">
        {!roster.length&&searching&&<p className="muted" dir="rtl">دستیاری پیدا نشد.</p>}
        {roster.map(b=>{
          const status=b.id===id?last?.status:b.status
          const preview=b.id!==id&&drafts.current[b.id]?'پیش‌نویس · '+drafts.current[b.id]:
            status==='waiting'?'منتظر تأیید تو':status==='remote'?'در حال کار روی کامپیوتر':status==='running'?'در حال بررسی…':b.preview||roles[b.role]
          return <button key={b.id} className={b.id===id?'selected':''} aria-current={b.id===id} onClick={()=>{searchBots(false);open(b.id)}}>
            <span className="face"><Avatar {...b} status={status}/>{['running','waiting','remote'].includes(status)&&<i className={'dot '+status}/>}</span>
            <span className="fill navInfo">
              <span className="row"><bdi className="fill">{b.name}</bdi></span>
              <span className="sub" dir="auto">{preview}</span>
            </span>
          </button>
        })}
      </nav>
      <div className="lower">{nav.map(([key,I,label])=><button key={key} aria-label={label} title={label} onClick={()=>show(key)}><I size={17}/></button>)}</div>
      <div className="sideActions">
        <button className="profile" aria-label="حساب من" title={p.user.name} onClick={()=>show('profile')}><span className="initial">{initials}</span></button>
        <button className="connectApps fill" aria-label="اتصال‌ها" onClick={()=>show('connect')}>اتصال برنامه‌ها</button>
        <IconButton title="کامپیوتر دستیار" aria-pressed={rail} onClick={toggleComputer}><CloudDownload size={19}/></IconButton>
      </div>
    </aside>
    <section className="chat fill">
      <header className="row head">
        <div className="row headActions" ref={headerRef}>
          {!drawer&&<IconButton title="فهرست" onClick={()=>toggle(true)}><PanelRight size={19}/></IconButton>}
          <IconButton title="گزینه‌های گفت‌وگو" aria-expanded={more} onClick={()=>setMore(!more)}><Ellipsis size={19}/></IconButton>
          <div className="row chatTools" onClick={()=>setMore(false)}>
            {items.length>0&&<IconButton title="گفت‌وگوی تازه" onClick={()=>switchChat()} disabled={busy||!loaded}><SquarePen size={17}/><span>گفت‌وگوی تازه</span></IconButton>}
            <IconButton title="گفت‌وگوهای قبلی" onClick={()=>show('threads')}><History size={17}/><span>گفت‌وگوهای قبلی</span></IconButton>
            <IconButton title="جست‌وجو" onClick={()=>show('search')}><Search size={17}/><span>جست‌وجو</span></IconButton>
          </div>
        </div>
        <button className="botHeading" title="ویرایش دستیار" onClick={()=>show('editBot')}><Avatar {...bot} status={last?.status}/><strong>{bot.name}</strong></button>
        <div className="row shareActions">
          <IconButton title="کارهای من" onClick={()=>show('developer')}><GitBranch size={18}/></IconButton>
          {!drawer&&<IconButton title="کامپیوتر دستیار" aria-pressed={rail} onClick={toggleComputer}><CloudDownload size={19}/></IconButton>}
          <button className="share" aria-label="اشتراک‌گذاری" title="اشتراک‌گذاری" onClick={()=>show('share')}><Share size={17}/><span>اشتراک‌گذاری</span></button>
        </div>
      </header>
      <div className="stream fill" ref={box}>
       <div className="content">
        {loaded&&!items.length&&<div className="hello">
          <Avatar {...bot} big/>
          <h1>{world?worldPrompts[workflow.kind]:parallel?'چی رو با چند روش حساب کنیم؟':pcChat?'روی کدوم سایت کار کنیم؟':id==='assistant'?'امروز از کجا شروع کنیم؟':bot.name}</h1>
          {world?<p className="muted">{worldIntros[workflow.strategy]}</p>:<div className="ideas">{(parallel?parallelIdeas:pcChat?websiteIdeas:ideas[bot.role].map((item,i)=>i===2&&['assistant','researcher'].includes(bot.role)&&p.screens?.browser?.enabled?reportIdea:item)).map((idea,i)=><button key={i} onClick={()=>parallel?fill(idea):pcChat?websiteIdea(idea):suggest(idea)}>
            {[<Sparkles size={16}/>,<PenLine size={16}/>,<Compass size={16}/>][i]}<span className="fill">{parallel?<>{idea.split('\n')[0]}<br/><bdi dir="ltr">{idea.split('\n')[1]}</bdi></>:idea}</span><ArrowUpLeft size={16}/></button>)}</div>}
        </div>}
        {items.map(t=><Turn key={t.id} openComputer={openComputer} openCoding={()=>show('coding')} findConnection={findConnection} apply={apply} files={setDocuments} revise={p.projects&&!working?revise:null} compileSkill={compileSkill} canCompile={!!p.projects&&!working} sync={sync} busy={busy} handoff={{bots:p.bots,api,open,notify,onServer,careful}} saveSkill={item=>{selectSource(item);show('skills')}} item={t} bot={bot} action={action} retry={fill} notify={notify}/>)}
       </div>
      </div>
      <footer>
        {repoMode&&<RepoDraft busy={busy} source={repoSource} setSource={setRepoSource} close={()=>setProject('')}/>}
        {regularChat&&priority.length>0&&<ToolPriority selected={priority} busy={busy} edit={()=>show('tools')} clear={()=>setPriority([])}/>}
        {working&&items.at(-1)!==active&&<button className="followTask" onClick={()=>document.getElementById('t'+active.id)?.scrollIntoView({block:'end'})}>
          {active.approval?'منتظر تصمیم تو':'مشاهدهٔ کار در حال انجام'}<ArrowUp size={14}/></button>}
        {project==='team'&&!working?<Crew rows={crew} onChange={setCrew} options={teammates} busy={busy} close={()=>setProject('')}/>:world?<WorldForm config={workflow} setConfig={setWorkflow} billing={billing} careful={careful} onServer={onServer} api={api} bot={id} draft={draft} setDraft={setDraft} busy={busy} gmail={p.gmail} antigravityReview={antigravityReview}
          connect={()=>show('connect')} close={()=>{if(workflow.lockedGoal)setDraft(workflow.previousDraft||'');setProject('')}}/>:parallel?<div className="parallelHint">
          <button className="followTask" aria-label="خروج از حالت چند راه‌حل موازی" onClick={()=>setProject('')}><Split size={15}/>{project==='parallelFresh'?'مقایسه با روش‌های تازه':parallelTitle}<X size={14}/></button>
          <input ref={dataPicker} type="file" hidden accept=".csv,.json" onChange={importData} aria-label="انتخاب فایل داده"/>
          <button type="button" className="ghost" title="CSV یا JSON" disabled={busy} onClick={()=>dataPicker.current.click()}><FileInput size={15} aria-hidden/>ورودی از فایل</button>
          {!draft.trim()&&<button className="ghost" onClick={()=>fill(parallelIdeas[0]+'\nآزمون: [2,3,2] => 5')}>درج نمونه</button>}
          <span id="parallelHint">داده‌ها داخل <bdi dir="ltr">[]</bdi> یا <bdi dir="ltr">{'{}'}</bdi>. فایل CSV یا JSON تا زمان ارسال روی دستگاهت می‌مونه. <span className={draft.length>parallelLimit?'danger':''}>{draft.length.toLocaleString('fa-IR')} از ۳٬۵۰۰ نویسه</span></span>
        </div>:project&&!working&&!repoMode&&<button className="followTask" onClick={()=>setProject('')}>{revision?'نسخهٔ جدید · '+revision.label:project==='web'?'ساخت وب‌اپ':project==='stack'?'وب‌اپ با ورود و دیتابیس':'کار با ترمینال'}<X size={14}/></button>}
        {voice&&!rail&&!section&&<VoiceSession key={id} bot={bot} last={last} working={working} submit={voiceSubmit} close={()=>setVoice(false)} notify={notify}/>}
        {!repoMode&&!p.serverModel&&!p.budget&&!p.model&&<button className="notice" onClick={()=>show('connect')}>برای شروع گفت‌وگو یک مدل وصل کن <ChevronLeft size={15}/></button>}
        {!!pdfs.length&&<div className="docSelection">{pdfs.map(f=>
          <button type="button" disabled={busy} key={f.id} onClick={()=>selectPdfs(list=>list.filter(x=>x.id!==f.id))} aria-label={'برداشتن پیوست '+f.name}>
            <FileText size={14}/><bdi>{f.name}</bdi><X size={14}/>
          </button>)}</div>}
        {macSessions.filter(s=>!rail||target!==s.id).map(s=>
          <MacSession key={s.id} session={s} name={p.devices?.find(d=>d.id===s.id)?.name||'مک'} {...{api,notify,refresh,openMac}}/>)}
        <div className="composer" ref={menuRef}>
          {menu&&<div className="pop">
            {regularChat&&<button disabled={!loaded||busy} onClick={()=>{setMenu(false);show('tools')}}><Wrench size={17}/>ابزارها</button>}
            {regularChat&&p.repos&&!pdfs.length&&<button disabled={!loaded||busy} onClick={()=>{setProject('repo');setMenu(false)}}><GitBranch size={17}/>کار روی مخزن کد</button>}
            {!working&&[[p.projects&&teammates.length>=2,'team',Users,'کار تیمی'],[p.projects,'web',Globe2,'ساخت وب‌اپ'],[p.fullstack,'stack',Database,'وب‌اپ با ورود و دیتابیس'],[p.projects,'terminal',SquareTerminal,'کار با ترمینال'],[p.projects,'world',GitCompareArrows,worldTitle],[p.projects,'parallel',Split,parallelTitle]].map(([enabled,kind,Icon,label])=>enabled&&
              <button key={kind} onClick={()=>{setProject(kind);setMenu(false);if(kind!=='world')input.current?.focus()}}><Icon size={17}/>{label}</button>)}
            <button onClick={()=>{setMenu(false);setDocuments({})}}><FileText size={17}/>فایل و PDF</button>
            <button onClick={()=>apply()}><GraduationCap size={17}/>اپلای</button>
            <button onClick={()=>{show('artifacts');setMenu(false)}}><Paperclip size={17}/>فایل‌های من</button>
            {voiceAvailable&&!voice&&!rail&&!world&&!repoMode&&<button disabled={!loaded||working||busy} onClick={()=>{setVoice(true);setMenu(false)}}><Headphones size={17}/>مکالمهٔ صوتی</button>}
            <button onClick={()=>{show('modelView');setMenu(false)}}><Box size={17}/>نمایش فایل سه‌بعدی</button>
            {p.screens?.computer?.enabled&&<button onClick={()=>{setRail(true);setTarget('computer');setWatchOnly(pcChat);setMenu(false)}}><Monitor size={17}/>{pcChat?'فقط نمایش کامپیوتر':'کامپیوتر شخصی'}</button>}
            {(macSessions.length>0||location.origin==='https://app.inobot.example')&&<button onClick={()=>openMac(macSessions.length===1?macSessions[0].id:null)}><Monitor size={17}/>مک من</button>}
            {p.screens?.browser?.enabled&&<button onClick={()=>{setRail(true);setTarget('browser');setMenu(false)}}><Compass size={17}/>مرورگر وب</button>}
            <button onClick={()=>fill(draft+(draft?'\n':'')+'با تیم مشورت کن و ')}><Network size={17}/>مشورت با تیم</button>
            <button onClick={()=>{setMenu(false);(parallel?dataPicker:file).current.click()}}><Paperclip size={17}/>{parallel?'افزودن CSV یا JSON':'افزودن فایل متنی'}</button>
            <button onClick={()=>{show('skills');setMenu(false)}}><WandSparkles size={17}/>مهارت‌ها</button>
            <button onClick={()=>{mode(!careful);setMenu(false)}}><Brain size={17}/>بررسی دقیق {careful&&<Check size={16}/>}</button>
            {p.serverModel&&(p.model||p.budget)&&<button onClick={()=>{setOnServer(!onServer);setMenu(false)}}><Monitor size={17}/>مدل روی سرور {onServer&&<Check size={16}/>}</button>}
            <button onClick={()=>{show('clear');setMenu(false)}}><Trash2 size={17}/>پاک کردن گفت‌وگو</button>
          </div>}
          <button className="plus icon" title="گزینه‌های پیام" aria-label="گزینه‌های پیام" aria-expanded={menu} onClick={()=>setMenu(!menu)}>{menu?<X size={18}/>:<Plus size={23}/>}</button>
          <input ref={file} type="file" hidden onChange={attach} accept=".txt,.md,.csv,.ts,.json,.py,.js,.css,.html"/>
          <textarea ref={input} rows={1} placeholder={working?'حین کار هم می‌تونی سؤال بپرسی':repoMode?'چه تغییری توی کد بدم؟':revision?'چه چیزی رو تغییر بدم؟':world?worldPrompts[workflow.kind]:parallel?'چه چیزی رو حساب کنم؟':project==='web'?'چه برنامه‌ای بسازم؟':project==='stack'?'چه وب‌اپی با ورود و دیتابیس بسازم؟':project?'با ترمینال چه کاری انجام بدم؟':pcChat?'آدرس سایت یا کار روی صفحهٔ باز':'پیام به '+bot.name} aria-label="متن پیام" readOnly={world&&!!workflow.lockedGoal&&workflow.evolveMode!=='upgrade'} aria-describedby={world?'worldHint':parallel?'parallelHint':repoMode?'repoHint':undefined} value={draft} dir={parallel&&draft?'auto':draft?direction(draft):'rtl'} maxLength={16000}
            onChange={e=>setDraft(e.target.value)} onKeyDown={e=>{if(e.key==='Enter'&&!e.shiftKey&&!e.nativeEvent.isComposing&&innerWidth>760){e.preventDefault();send()}}}/>
          {careful&&<IconButton title="لغو بررسی دقیق" onClick={()=>mode(false)}><Brain color="var(--accent)" size={18}/></IconButton>}
          {onServer&&<IconButton title="خروج از حالت محلی" onClick={()=>setOnServer(false)}><Monitor color="var(--accent)" size={17}/></IconButton>}
          {working&&!draft.trim()?<IconButton title="توقف" onClick={()=>action('/api/cancel',{id:last.id})}><Square fill="currentColor" size={16}/></IconButton>:
            !draft&&speechAvailable&&!voice?<><span className="micControl"><Dictate key={id} fill={fill} notify={notify}/></span>
              {voiceAvailable&&!rail&&!world&&!repoMode&&<button className="send voiceQuick" disabled={!loaded||busy} title="گفت‌وگوی صوتی" aria-label="گفت‌وگوی صوتی" onClick={()=>{setMenu(false);setVoice(true)}}><AudioLines size={21}/></button>}</>:
            <button disabled={busy||!draft.trim()} className="send" aria-label="ارسال" onClick={send}><ArrowUp size={21}/></button>}
        </div>
      </footer>
    </section>
    {documents&&<Documents {...documents} choose={!working&&!project?files=>{
      setRail(false);setVoice(false);setApplications(null);setDocuments(null)
      selectPdfs(files);requestAnimationFrame(()=>input.current?.focus())
    }:undefined} api={api} notify={notify} computer={!!p.screens?.computer?.enabled} close={()=>setDocuments(null)} onAttach={text=>{
      const content=[draft,text].filter(Boolean).join('\n\n')
      if(content.length>16000){window.alert('برای جا شدن در پیام، بخش کوتاه‌تری انتخاب کن.');return}
      setApplications(null);setDocuments(null);fill(content)
    }}/>}
    {applications&&<Applications files={setDocuments} bot={bot.id} {...applications} {...{api,notify,openComputer}} close={()=>setApplications(null)}/>}
    {rail&&<Computer onServer={onServer} compileSkill={compileSkill} routineDraft={routineDraft.text} routineTarget={routineDraft.screen} clearDraft={()=>setRoutineDraft('')} routineSkill={routineSkill} clearRoutineSkill={()=>setRoutineSkill(null)} key={bot.id} {...settings} bot={bot} last={last} target={target} choose={setTarget} close={()=>{setRail(false);setRoutineDraft('');setRoutineSkill(null)}} show={key=>key==='applicationForm'?apply('form'):show(key)}/>}
    {section&&<Modal key={section==='finder'?'finder':'main'} section={section} close={close}>
      {section==='developer'&&<DeveloperInbox initialRunId={initialDevRunId} notify={notify}/>}
      {section==='tools'&&<ToolPicker key={id} bot={id} api={api} selected={priority} apply={groups=>{
        setPriority(groups);close();requestAnimationFrame(()=>input.current?.focus())
      }}/>}
      {section==='share'&&<Transcript items={items} bot={bot} close={close}/>}
      {section==='finder'&&<ConnectionFinder seed={connectionSeed} services={p.services} {...{api,refresh,show}} openComputer={url=>{close();openComputer(url)}}/>}
      {['connect','devices','coding'].includes(section)&&<Settings {...settings} findConnection={findConnection} openMac={openMac}/>}
      {section==='artifacts'&&<><ProjectLibrary {...{api,sync,notify}} revise={p.projects&&!working?revise:null}/><Artifacts api={api}/></>}
      {section==='modelView'&&<ModelViewer/>}
      {section==='memory'&&<Memory {...settings}/>}
      {section==='threads'&&<PastChats bot={bot} select={switchChat} busy={busy||!loaded}/>}
      {['bot','editBot'].includes(section)&&<BotForm bot={section==='editBot'?bot:undefined} save={async data=>{const b=await api(data.id?'/api/bots/edit':'/api/bots',data);await refresh();open(b.id)}}/>}
      {section==='clear'&&<div className="stack"><p>پیام‌ها و نسخه‌های ذخیره‌شدهٔ فایل‌های این گفت‌وگو حذف می‌شن. فایل‌های روی میزکار، مهارت‌ها و حافظهٔ شخصی‌ات تغییری نمی‌کنن.</p>
        <button className="danger" onClick={()=>{action('/api/clear',{bot:id});close()}}>پاک کردن پیام‌ها</button></div>}
      {section==='skills'&&<Playbooks {...{api,notify,fill,bot,source,schedule,compileSkill,draft,refresh}}><LearnedLibrary api={api} bot={id} busy={working||busy} revise={revise} scheduleSkill={scheduleLearnedSkill} notify={notify}
          learn={()=>{close();setProject('world');setWorkflow({...worldDefaults('code','selective'),skill:'learn',simple:true})}}/><div className="stack"><span className="muted">مهارت مناسب با توجه به پیامت انتخاب می‌شه. برای شروع یکی رو امتحان کن.</span>
        {p.skills.map(skill=><button className="line" key={skill.id} onClick={()=>fill(skillIdeas[skill.id]||skill.title)}>{skill.title}<ArrowUpLeft size={16}/></button>)}</div></Playbooks>}
      {section==='search'&&<div className="stack"><input autoFocus aria-label="جست‌وجو" value={query} placeholder="جست‌وجو در ۸۰ پیام آخر" onChange={e=>search(e.target.value)}/>
        {items.filter(t=>(t.input+' '+t.output).toLowerCase().includes(query.toLowerCase())).map(t=><button className="line" key={t.id} onClick={()=>{close();document.getElementById('t'+t.id)?.scrollIntoView()}}>{t.input.slice(0,90)}</button>)}</div>}
      {section==='profile'&&<div className="stack"><strong>{p.user.name}</strong>
        <button onClick={()=>setTheme(theme==='dark'?'light':'dark')}>{theme==='dark'?<Sun size={18}/>:<Moon size={18}/>}ظاهر {theme==='dark'?'روشن':'تیره'}</button>
        {p.admin&&p.seats?.length>0&&<div className="panel stack">
          <strong>دسترسی‌های این فضا</strong>
          {p.seats.map(s=><div className="row" key={s.role}>
            <span className="fill">{{owner:'مدیر اصلی',admin:'مدیر دوم',member:'کاربر عادی'}[s.role]}</span>
            <small>{s.active?'فعال':s.expires>Date.now()?'دعوت شده':'منقضی'}</small>
            {!s.active&&(s.role==='member'||s.role==='admin'&&p.owner)&&<button disabled={busy} onClick={async()=>{
              if(!window.confirm('لینک قبلی این نفر از اعتبار می‌افته. دعوت تازه بسازم؟'))return
              try{setInvite((await api('/api/invite',{role:s.role})).url);await refresh()}catch(e){notify(e.message)}
            }}>دعوت تازه</button>}
          </div>)}
        </div>}
        {p.admin&&<PilotTelemetry api={api} notify={notify}/>}
        {p.owner&&!p.seats?.length&&<button onClick={async()=>{try{setInvite((await api('/api/invite',{})).url)}catch(e){notify(e.message)}}}><UserPlus size={18}/>دعوت یک نفر</button>}
        {invite&&<><small>این لینک یک‌بارمصرف تا نیم ساعت معتبره.</small><input readOnly dir="ltr" value={invite} onClick={e=>e.target.select()}/></>}
        <button onClick={async()=>{await api('/api/logout',{});location.replace(entry)}}><LogOut size={18}/>خروج</button>
      </div>}
      {toast&&<div role="status" className="toast">{toast}</div>}
    </Modal>}
    {toast&&!section&&<div className="toast" role="status">{toast}</div>}
  </main>
}
function App(){
  const [profile,set]=useState(null),[error,err]=useState(false)
  const refresh=async()=>set(await api('/api/me'))
  useEffect(()=>{refresh().catch(()=>err(true))},[])
  if(error)return <button onClick={()=>location.reload()}>تلاش دوباره</button>
  if(!profile)return null
  if(profile.user)return <Workspace profile={profile} refresh={refresh}/>
  const Guest=appMode?AppLogin:Landing
  return <Guest first={profile.first} invitation={invitation} api={api} refresh={refresh}/>
}
createRoot(document.getElementById('root')).render(<App/>)
