import React, { useEffect, useRef, useState } from 'react'
import {
  ArrowLeft, ArrowUp, ArrowUpLeft, Check, ChevronDown, Copy, Download,
  FileSpreadsheet, FileText, Menu, MousePointerClick, Pause, Play, Plus, QrCode, RotateCcw,
  Smartphone, X,
} from 'lucide-react'
import {encodeQrMatrix} from './qr.mjs'
import './landing.css'
import {Night, StoryFlight, useVista} from './LandingMotion.jsx'

const links = [
  ['capabilities','آشنایی با همراه'],
  ['demo','نمونه‌کارها'],
  ['downloads','دانلود'],
  ['faq','سوالات متداول'],
]
const publicUrl = location.protocol === 'file:' ? 'https://app.inobot.example/' : location.origin + '/'
const standalone=document.documentElement.hasAttribute('data-static-site')
const packagePath=file=>(standalone?publicUrl:'/')+file

function Companion({size = 44}) {
  return <svg className="hm-mascot" viewBox="0 0 52 50" width={size} height={size} aria-hidden="true">
    <g transform="rotate(-7 26 26)">
      <path d="M25 14V6" stroke="currentColor" strokeWidth="2.8" />
      <circle cx="25" cy="5.8" r="3.9" fill="#ec501c"/>
      <path d="M8 21Q8 12 17 11.6Q26 10.7 36 11.8Q45 12.5 45 22V31Q45 40 36 40.3Q26 41 16 40Q8 39.4 8 31Z" fill="currentColor"/>
      <path d="M11 21H8Q4.2 21 4.2 26Q4.2 31 8 31H11M42 21H45Q48.8 21 48.8 26Q48.8 31 45 31H42" stroke="currentColor" strokeWidth="2.3" fill="currentColor"/>
      <g className="hm-eyes" fill="#fff9ee">
        <rect x="18" y="20" width="4.7" height="11" rx="2.35"/>
        <rect x="31.5" y="20" width="4.7" height="11" rx="2.35"/>
      </g>
    </g>
    <path d="M13 38Q21 43 39 39L39 43Q25 48 13 43L3 47L5 43L1 41Q6 38 13 38" fill="#ee511c"/>
  </svg>
}

function Wordmark() {
  return <a className="hm-brand" href="#top" aria-label="همراه، بالای صفحه"><Companion/>همراه</a>
}

function Scene() {
  return <div className="hm-art" aria-hidden="true">
    <img width="1774" height="887" fetchPriority="high" src="/hamrah-journey.webp" alt=""/>
    <svg viewBox="0 0 1774 887" className="hm-weather">
      <defs>
        <path id="hm-leaf" d="M-12 2C-6-4 0-7 11 0Q1 8-12 2M-15 4L5 0L-8 3Z"/>
        <radialGradient id="hm-haze">
          <stop stopColor="#fff7eb" stopOpacity=".73"/>
          <stop offset="1" stopColor="#fff7eb" stopOpacity="0"/>
        </radialGradient>
      </defs>
      <g fill="url(#hm-haze)">
        <ellipse className="hm-mist" cx="1050" cy="707" rx="415" ry="49"/>
        <ellipse className="hm-mist hm-mist-low" cx="1340" cy="775" rx="350" ry="44"/>
      </g>
      <circle className="hm-signal" cx="371" cy="236" r="5"/>
      <g className="hm-wink" fill="none" strokeLinecap="round">
        <path d="M456 309l2 20m23-16 2 20" stroke="#36322e" strokeWidth="10"/>
        <path d="M454 320l7-1m18 4 6-1" stroke="#f8d9b8" strokeWidth="3.5"/>
      </g>
      {[0,1,2,3,4,5,6].map((n)=><g key={n} className={'hm-fall hm-fall-'+n}>
        <use href="#hm-leaf" />
      </g>)}
    </svg>
  </div>
}

const examples = {
  Gmail:'ایمیل‌های امروز رو مرور کن. اون‌هایی که جواب فوری می‌خوان جدا کن و برای هر کدوم یه پیش‌نویس کوتاه بنویس.',
  Slack:'از ۱۵ پیام آخر کانال تیم، کارهای باز رو دربیار. کنار هر کار، اسم مسئولش رو فقط اگه توی پیام‌ها اومده بنویس.',
  'Google Drive':'توی درایوم فایل‌هایی که اسمشون با «بودجه» شروع می‌شه پیدا کن. لینک آخرین نسخه رو با تاریخ تغییرش بده.',
  Telegram:'صفحهٔ ثبت‌نام رو هر شش ساعت چک کن. وقتی ثبت‌نام باز شد، لینک فرم رو توی تلگرام برام بفرست.',
  WhatsApp:'برای این پیام مشتری توی واتس‌اپ، یه جواب کوتاه بنویس. بابت تأخیر عذرخواهی کن و شمارهٔ سفارش رو بپرس.',
}

function CopyText({text,label,className}) {
  const [copied,setCopy]=useState(false)
  async function copy() {
    try {await navigator.clipboard.writeText(text);setCopy(true)}
    catch {setCopy('manual')}
  }
  return <button type="button" className={className} onClick={copy} aria-live="polite">
    {copied===true?<Check size={17}/>:<Copy size={16}/>}{copied===true?'کپی شد':copied==='manual'?'متن رو انتخاب کن':label}
  </button>
}

function Tools() {
  const [name,show]=useState('')
  return <div className="hm-tools">
    <div className="hm-bound">
      <span><MousePointerClick aria-hidden="true" size={18}/>با هر کدوم چی کار می‌کنه؟</span>
      <div className="hm-logotypes" dir="ltr">
        <button type="button" aria-label="نمونهٔ کار با Gmail" aria-haspopup="dialog" onClick={()=>show('Gmail')}>
          <span>
            <svg viewBox="0 0 32 28"><path d="M0 24V5c0-3 3-4 5-2l11 8 11-8c2-2 5-1 5 2v19q0 2-2 2h-5V12l-9 7-9-7v14H2q-2 0-2-2"/></svg>Gmail
          </span>
        </button>
        <button type="button" aria-label="نمونهٔ کار با Slack" aria-haspopup="dialog" onClick={()=>show('Slack')}>
          <span className="hm-slack">
            <svg viewBox="0 0 32 32"><g id="hm-slack-piece"><rect x="0" y="8" width="15" height="6.8" rx="3.4"/><path d="M15 7h-3.5a3.5 3.5 0 1 1 3.5-3.5Z"/></g>{[90,180,270].map(n=><use key={n} href="#hm-slack-piece" transform={'rotate('+n+' 16 16)'}/>)}</svg>slack
          </span>
        </button>
        <button type="button" aria-label="نمونهٔ کار با Google Drive" aria-haspopup="dialog" onClick={()=>show('Google Drive')}>
          <span>
            <svg viewBox="0 0 34 31"><path d="M11 1h11l11 19H22zM10 2l5.5 9.5L5.1 30 0 20zM11 21.5h22l-5 8.6H6.3z" fillRule="evenodd"/></svg>Google Drive
          </span>
        </button>
        <button type="button" aria-label="نمونهٔ کار با Telegram" aria-haspopup="dialog" onClick={()=>show('Telegram')}>
          <span>
            <svg viewBox="0 0 32 32" fillRule="evenodd"><path d="M16 0a16 16 0 1 0 .01 0M6 15.6l17.8-7.1q1.5-.6 1.2 1.2l-2.9 14q-.4 1.5-1.6.7l-6-4.4q-.6-.4.2-1.2l6-5.8q.6-.7-.5-.2l-8.3 5.3q-.6.3-1.3.1L6 16.8q-1.5-.5 0-1.2"/></svg>Telegram
          </span>
        </button>
        <button type="button" aria-label="نمونهٔ کار با WhatsApp" aria-haspopup="dialog" onClick={()=>show('WhatsApp')}>
          <span>
            <svg viewBox="0 0 32 32" fillRule="evenodd"><path d="M2 32l2.2-8A15 15 0 1 1 10 30zm4-4.5 4.5-1.3a12 12 0 1 0-3.1-3.4z"/><path d="M11 9q1-.6 2 .3l1.5 3.5q.4 1-1 2.2-.3.4.2 1c1.2 2 2.9 3.2 4.4 3.7q.5.2 1-.4l1.2-1.5q.4-.5 1.2-.1l3 1.5c1.4 1-1.1 5-5 3.7-5-1.2-8.5-5-10-9Q8.6 11 11 9"/></svg>WhatsApp
          </span>
        </button>
      </div>
    </div>
    {name&&<Sheet title={'نمونهٔ کار با '+name} close={()=>show('')}>
      <div className="hm-prompt">
        <h2>همراه و <bdi dir="ltr">{name}</bdi></h2>
        <p>{examples[name]}</p>
        <CopyText className="hm-button" text={examples[name]} label="کپی درخواست"/>
      </div>
    </Sheet>}
  </div>
}

const story = [
  ['روش کارت رو یاد می‌گیره', 'دوست داری گزارش‌ها با یک خلاصهٔ کوتاه شروع بشن؟ یک بار بگو تا برای گزارش بعدی یادش بمونه.'],
  ['کامپیوتر خودش رو داره', 'از گوشی بهش کار بسپار. توی مرورگرش جست‌وجو می‌کنه، فایل‌ها رو می‌خونه و حتی کد می‌نویسه و تست می‌کنه.'],
  ['نتیجه رو بهت می‌رسونه', 'فایل آماده رو از همون گفت‌وگو بگیر. اگه منتظر تغییری توی یک سایت هستی، می‌تونه توی تلگرام بهت خبر بده.'],
]

function Story() {
  const section=useRef(null)
  return <section ref={section} id="capabilities" className="hm-story hm-bound">
    <h2>یه بار بگو، دفعه‌های بعد <em>بسپر به همراه.</em></h2>
    <div className="hm-steps">
      <StoryFlight section={section}/>
      {story.map(([title,text],i)=><article key={title}>
        <div className={'hm-print hm-print-'+i} aria-hidden="true"/>
        <h3>{title}</h3>
        <p>{text}</p>
      </article>)}
    </div>
  </section>
}

const demos = [
  {
    label:'گزارش فروش', icon:FileSpreadsheet,
    request:'مثل هفتهٔ پیش فروش سه شعبه رو مقایسه کن. کدوم بیشتر رشد کرده؟',
    work:['فایل‌های فروش هر دو هفته رو خوندم.', 'فروش هر شعبه رو با هفتهٔ قبل مقایسه کردم.', 'جمع گزارش رو با فاکتورها تطبیق دادم.'],
    reply:'شیراز با ۲۵٪ رشد جلوتره. فروشش از ۸۰ به ۱۰۰ میلیون تومان رسید.',
    heading:'فروش هفتگی',columns:['شعبه','هفتهٔ پیش','این هفته','رشد'],
    rows:[['شیراز',80,100,'25%'],['تبریز',100,110,'10%'],['تهران',150,150,'0%']],
  },
  {
    label:'پیگیری ایمیل', icon:FileText,
    request:'آخرین ایمیل نازنین دربارهٔ طرح بسته‌بندی رو بخون و یه جواب کوتاه براش آماده کن.',
    work:['گفت‌وگو با نازنین رو توی جیمیل پیدا کردم.', 'آخرین تغییرات طرح رو خوندم.', 'جواب رو با لحن خودت نوشتم.'],
    reply:'نازنین زمان تحویل طرح رو پرسیده. این پیش‌نویس رو برات آماده کردم. هنوز چیزی ارسال نشده.',
    heading:'پاسخ به نازنین',
    text:'سلام نازنین، ممنون بابت اصلاح رنگ‌ها. طرح نهایی بسته‌بندی رو تا ظهر چهارشنبه برات می‌فرستم.',
  },
  {
    label:'بررسی وب‌سایت',icon:Check,
    request:'فرم تماس سایت رو روی موبایل هم تست کن. اگه دکمهٔ ارسال دیده نمی‌شه، درستش کن.',
    work:['فرم رو توی سه اندازهٔ صفحه باز کردم.', 'جای دکمه رو توی نسخهٔ آزمایشی اصلاح کردم.', 'فرم اصلاح‌شده رو روی هر سه اندازه دوباره تست کردم.'],
    reply:'روی صفحهٔ کوچک، دکمه از کادر بیرون زده بود. الان هر سه تست قبول شدن. تغییرات آمادهٔ بررسی توئه.',
    heading:'نتیجهٔ تست فرم',columns:['دستگاه','عرض نمایشگر','قبل','بعد'],
    rows:[['موبایل',375,'رد','قبول'],['تبلت',768,'قبول','قبول'],['دسکتاپ',1440,'قبول','قبول']],
  },
]

const faNumber = value => String(value).replace(/[0-9]/g, digit=>'۰۱۲۳۴۵۶۷۸۹'[+digit]).replace('%','٪')
function Deliverable({demo}) {
  const {heading,columns,rows,text}=demo
  const [csv,setCsv]=useState('')
  useEffect(()=>{
    if(!rows)return
    // The Mac client permits same-origin blob downloads, but not data: navigation.
    const body='\uFEFF'+[columns,...rows].map(r=>r.join(',')).join('\r\n')
    const url=URL.createObjectURL(new Blob([body],{type:'text/csv;charset=utf-8'}))
    setCsv(url)
    return ()=>URL.revokeObjectURL(url)
  },[columns,rows])
  return <div className="hm-result">
    <div><strong>{heading}</strong>
      {rows?<a href={csv||undefined} download={heading+'.csv'} aria-label="دانلود فایل نمونه"><Download size={17}/>CSV</a>:
        <CopyText text={text} label="کپی متن"/>}
    </div>
    {rows?<table>
      <thead><tr>{columns.map(v=><th key={v}>{v}</th>)}</tr></thead>
      <tbody>{rows.map(row=><tr key={row[0]}>{row.map((v,i)=><td key={i}>{faNumber(v)}</td>)}</tr>)}</tbody>
    </table>:<p>{text}</p>}
  </div>
}

function Walkthrough({run}) {
  const [index,select]=useState(0)
  const [step,advance]=useState(4)
  const [playing,play]=useState(false)
  const demo=demos[index]
  const begin=()=>{
    advance(0)
    play(true)
  }
  useEffect(()=>{
    if (run) begin()
  },[run])
  useEffect(()=>{
    if(!playing || step===4) return
    const id=setTimeout(()=>advance(s=>s+1),step===0?1250:1400)
    return ()=>clearTimeout(id)
  },[step,playing])
  return <section id="demo" className="hm-demo">
    <div className="hm-bound">
      <div className="hm-demo-copy">
        <h2>ببین همراه<br/> چطور کار می‌کنه.</h2>
        <p>یکی از این سه نمونه رو انتخاب کن و از اولین پیام تا نتیجه، کار همراه رو ببین.</p>
        <div className="hm-choices" role="group" aria-label="انتخاب نمونه">
          {demos.map(({label,icon:Icon},i)=><button type="button" key={label} aria-pressed={i===index} onClick={()=>{
            select(i)
            if(matchMedia('(prefers-reduced-motion: reduce)').matches){advance(4);play(false)}else begin()
          }}>
            <Icon size={20}/>{label}<ArrowLeft size={18}/>
          </button>)}
        </div>
      </div>
      <div className="hm-example">
        <div className="hm-example-top">
          <span><Companion size={31}/> {demo.label}</span>
          <button type="button" onClick={()=>step===4?begin():play(p=>!p)}>
            {step===4?<><RotateCcw size={15}/>پخش دوباره</>:playing?<><Pause size={15}/>مکث</>:<><Play size={15}/>ادامه</>}
          </button>
        </div>
        <div className="hm-track"><div style={{transform:'scaleX('+step/4+')'}}/></div>
        <div key={index} className="hm-conversation" aria-live="polite">
          <p className="hm-request">{demo.request}</p>
          {step<4?<div className="hm-work">
            {demo.work.slice(0,step).map(task=><p key={task}><Check size={18}/>{task}</p>)}
            <span className="hm-typing" aria-label="در حال انجام"><i/><i/><i/></span>
            <button type="button" onClick={()=>advance(4)}>دیدن نتیجه <ArrowLeft size={14}/></button>
          </div>:<div className="hm-reply">
            <p>{demo.reply}</p>
            <Deliverable demo={demo}/>
          </div>}
        </div>
      </div>
    </div>
  </section>
}

function Platform({id}) {
  if(id==='phone')return <Smartphone size={31} strokeWidth={1.7}/>
  return <svg viewBox="0 0 32 32" width={29} height={29} fill="currentColor" aria-hidden="true">
    {id==='mac'?<path d="M21.5 0c.2 2-1 4-2 5.2-1.3 1.3-3.2 2.3-5 2.2-.1-1.8.8-3.8 2.1-5.1C17.9 1.1 19.9.1 21.5 0zm6.8 23.2c-.7 1.8-1.1 2.6-2 4.1-1.5 2.2-3.5 4.9-5.8 4.7-2-.1-2.5-1.3-5.2-1.3s-3.4 1.3-5.3 1.3c-2.2 0-4-2.4-5.4-4.7C.5 21.2.1 13.9 3 10.4c1.9-2.4 4.8-3.6 7.5-3.1 1.7.2 3.4 1.5 4.8 1.5s4.1-1.8 6.7-1.5c1.1.1 4 .4 5.9 3.3-5.1 3-4.8 10.1.4 12.6Z"/>:
    <path d="M0 4.2 13.3 2.4V15H0ZM15.2 2.2 32 0v15H15.2ZM0 16.8h13.3v12.7L0 27.7Zm15.2 0H32V32l-16.8-2.3Z"/>}
  </svg>
}

const platforms=[
  ['mac','مک','macOS 14+','Hamrah-macOS.zip'],
  ['windows','ویندوز','Windows 10 / 11','Hamrah-Windows.zip'],
  ['phone','موبایل','iOS / Android','Hamrah-Mobile.zip'],
]
function Downloads({mobile,mac,login,first}) {
  return <section className="hm-downloads hm-bound" id="downloads">
    <h2>همراهت رو کجا می‌خوای؟</h2>
    <p>برای شروع به حساب همراه یا لینک دعوت نیاز داری.</p>
    <div className="hm-platforms">
      {platforms.map(([id,label,version,file])=><div key={id}>
        <Platform id={id}/>
        <div><h3>{label}</h3><span dir="ltr">{version}</span></div>
        {id==='phone'?<button className="hm-button" type="button" onClick={mobile}>راهنمای نصب <QrCode size={18}/></button>:
          <a className="hm-button" href={packagePath(file)} download={file}>دانلود برای {label} <Download size={18}/></a>}
        {id==='phone'?<a className="hm-extra" href={packagePath(file)} download={file}>دریافت بستهٔ موبایل (ZIP)</a>:
          id==='mac'?<button className="hm-extra" type="button" onClick={mac}>نصب وب‌اپ روی مک</button>:
          <span className="hm-extra">میان‌بر دسکتاپ و ابزار اتصال پوشه در یک ZIP</span>}
      </div>)}
    </div>
    <button className="hm-in-browser" type="button" onClick={login}>{first?'ساخت حساب در مرورگر':'ورود از مرورگر، بدون نصب'}<ArrowUpLeft size={18}/></button>
  </section>
}

const questions=[
  ['وقتی لپ‌تاپم خاموشه، همراه چه کارهایی می‌تونه انجام بده؟','کارهایی که روی کامپیوتر ابری شروع کردی، مثل بررسی یک سایت یا پردازش فایل‌های آپلودشده، به روشن بودن لپ‌تاپت وابسته نیستن. برای دیدن صفحه یا دسترسی به فایلی که فقط روی دستگاه خودته، اون دستگاه باید روشن و متصل باشه.'],
  ['همراه چطور روش کارم رو یاد می‌گیره؟','می‌تونی بهش بگی چی رو به خاطر بسپره. برای کارهای تکراری هم می‌تونی روش انجام کار رو به‌عنوان مهارت ذخیره کنی و دفعه‌ی بعد با داده‌های تازه اجراش کنی. از بخش حافظه هم می‌تونی چیزهایی رو که یاد گرفته ببینی و پاک کنی.'],
  ['همهٔ فایل‌ها و پیام‌هام رو می‌بینه؟','خودت انتخاب می‌کنی کدوم حساب‌ها، پوشه‌ها یا دستگاه‌ها رو وصل کنی. مثلاً می‌تونی اجازهٔ خوندن جیمیل رو بدی و ارسال ایمیل رو برای تأیید خودت نگه داری.'],
  ['چطور حساب بسازم؟','فعلاً عضویت با دعوته. لینک دعوتت رو توی مرورگر باز کن و نام کاربری و رمز عبورت رو انتخاب کن. بعد با همون حساب، روی گوشی یا کامپیوتر وارد شو.'],
  ['برای استفاده حتماً باید برنامه نصب کنم؟','نه، همین‌جا از «ورود به حساب» استفاده کن. روی گوشی هم می‌تونی میان‌بر وب‌اپ رو به صفحهٔ اصلی اضافه کنی. نسخهٔ مک فعلاً تأیید انتشار اپل رو نداره. اگر مک اجازهٔ باز کردنش رو نداد، از نسخهٔ وب استفاده کن.'],
]
function Questions() {
  return <section className="hm-faq hm-bound" id="faq">
    <h2>سوالات متداول</h2>
    <div>{questions.map(([q,a])=><details key={q}>
      <summary>{q}<Plus size={21}/></summary><p>{a}</p>
    </details>)}</div>
  </section>
}

function Sheet({close,title,children}) {
  const ref = useRef(null)
  useEffect(()=>{
    const dialog=ref.current
    dialog.showModal()
    return ()=>dialog.close()
  },[])
  return <dialog className="hm-sheet" ref={ref} aria-label={title} onCancel={close}
    onClick={e=>{if(e.target===e.currentTarget) close()}}>
    <div className="hm-sheet-in">
      <button type="button" aria-label="بستن" className="hm-close" onClick={close}><X size={21}/></button>
      {children}
    </div>
  </dialog>
}

function InstallGuide({prompt,clear,mac,onLogin}) {
  const [message,setMessage]=useState('')
  const matrix=mac?null:encodeQrMatrix(publicUrl)
  async function install(){
    try {
      await prompt.prompt()
      const {outcome}=await prompt.userChoice
      if(outcome==='accepted')setMessage('درخواست نصب ثبت شد.')
    }catch{setMessage('برای نصب از منوی مرورگر استفاده کن.')}
    finally{clear()}
  }
  const isMac=/Macintosh/.test(navigator.userAgent)&&navigator.maxTouchPoints<2
  const canPrompt=prompt&&!standalone&&(mac?isMac:/Android/.test(navigator.userAgent))
  const action=<>
    {canPrompt&&<button type="button" className="hm-button" onClick={install}>نصب وب‌اپ</button>}
    {message&&<span role="status">{message}</span>}
  </>
  if(mac)return <div className="hm-phone">
    <h2>همراه روی مک</h2>
    <p>نسخهٔ دانلودی هنوز تأیید انتشار اپل رو نداره. می‌تونی همراه رو از مرورگر نصب کنی تا توی پنجرهٔ خودش باز بشه.</p>
    {standalone&&<p>اول <a href={publicUrl}>سایت همراه</a> رو روی مک باز کن.</p>}
    <p><b>Safari</b>از منوی <bdi>File</bdi> گزینهٔ <bdi>Add to Dock</bdi> رو بزن و با <bdi>Add</bdi> تأیید کن.</p>
    <p><b>Chrome</b>از منوی سه‌نقطه، <bdi>Cast, save, and share</bdi> و بعد <bdi>Install page as app</bdi> رو انتخاب کن.</p>
    {action}
    <a className="hm-phone-file" href={publicUrl+'#login'} onClick={standalone?undefined:e=>{e.preventDefault();onLogin()}}>ورود به نسخهٔ وب <ArrowUpLeft size={17}/></a>
  </div>
  return <div className="hm-phone">
    <h2>همراه روی گوشی</h2>
    <svg viewBox={[-4,-4,matrix.length+8,matrix.length+8].join(' ')} role="img" aria-label="کد QR باز کردن همراه روی گوشی" shapeRendering="crispEdges">
      <rect x="-4" y="-4" width="100%" height="100%" fill="white"/>
      <path fill="#161510" d={matrix.flatMap((row,y)=>Array.from(row,(bit,x)=>bit?'M'+x+' '+y+'h1v1h-1Z':'')).join('')}/>
    </svg>
    <a dir="ltr" href={publicUrl}>{new URL(publicUrl).host}</a>
    <p><b>آیفون و آیپد</b> در Safari روی <bdi>Share</bdi> بزن و <bdi>Add to Home Screen</bdi> رو انتخاب کن.</p>
    <p><b>اندروید</b> در منوی Chrome، گزینهٔ <bdi>Install app</bdi> یا <bdi>Add to Home screen</bdi> رو بزن.</p>
    {action}
    <a className="hm-phone-file" href={packagePath('Hamrah-Mobile.zip')} download>دریافت بستهٔ راهنما و ابزارهای موبایل <Download size={17}/></a>
  </div>
}

function Gate({first,invitation,api,refresh}) {
  const [signup,setSignup]=useState(Boolean(first||invitation))
  const [error,setError]=useState('')
  const [busy,setBusy]=useState(false)
  async function submit(e) {
    e.preventDefault()
    if(busy)return
    setBusy(true)
    setError('')
    try {
      const data=Object.fromEntries(new FormData(e.target))
      await api(signup?'/api/register':'/api/login',{...data,code:invitation,learnPreferences:signup&&data.learnPreferences==='on'})
      if(location.hash) history.replaceState(null,'',location.pathname+location.search)
      await refresh()
    } catch (err) {
      setError(err.message)
    } finally {setBusy(false)}
  }
  return <form className="hm-gate" onSubmit={submit}>
    <Companion size={60}/>
    <h2>{signup?'به همراه خوش اومدی':'خوش برگشتی'}</h2>
    <p>{signup?'برای شروع، نام کاربری و رمزت رو انتخاب کن.':'برای ادامه، وارد حساب همراه شو.'}</p>
    <label>نام کاربری
      <input dir="auto" name="name" autoComplete="username" required maxLength={42}/>
    </label>
    <label>رمز عبور
      <input type="password" dir="ltr" name="password" required minLength={10} maxLength={256} placeholder={signup?'حداقل ۱۰ نویسه':''}
        autoComplete={signup?'new-password':'current-password'}/>
    </label>
    {signup&&<label className="hm-consent"><input type="checkbox" name="learnPreferences"/>سلیقه‌ام رو بین گفت‌وگوها به خاطر بسپار</label>}
    {error&&<div role="alert">{error}</div>}
    <button className="hm-button" disabled={busy}>{busy?'یک لحظه…':signup?'ساخت حساب':'ورود'}<ArrowLeft size={18}/></button>
    {first||invitation?<button type="button" className="hm-switch" onClick={()=>{setError('');setSignup(!signup)}}>{signup?'حساب دارم':'ساخت حساب'}</button>:
      <small>برای ساخت حساب، لینک دعوتت رو باز کن.</small>}
  </form>
}

export function AppLogin(props) {
  return <main className="hm-page hm-app-login" dir="rtl">
    <Gate {...props}/>
  </main>
}

export function Landing(props) {
  const {first,invitation}=props
  const [sheet,open]=useState(invitation||(!standalone&&!first&&location.hash==='#login')?'account':'')
  const [menu,toggle]=useState(false)
  const [prompt,setPrompt]=useState(null)
  const [run,replay]=useState(0)
  const top=useRef(null)
  const hero=useRef(null)
  useVista(hero)
  const menuButton=useRef(null)
  const localSetup=first&&!invitation
  const close=()=>open('')
  function login(){
    toggle(false)
    if(standalone) {location.assign(publicUrl+'#login');return}
    if(localSetup) {
      const input=top.current.querySelector('input[name=name]')
      input?.focus({preventScroll:true})
      input?.scrollIntoView({block:'center'})
    }else open('account')
  }
  useEffect(()=>{
    function onPrompt(e){e.preventDefault();setPrompt(e)}
    const theme=document.querySelector('meta[name=theme-color]')
    const old=theme.content
    theme.content='#fcf8ef'
    window.addEventListener('beforeinstallprompt',onPrompt)
    if(location.hash==='#login') history.replaceState(null,'','/')
    const target=document.getElementById(location.hash.slice(1))
    target?.scrollIntoView({behavior:'instant'})
    return ()=>{theme.content=old;window.removeEventListener('beforeinstallprompt',onPrompt)}
  },[])
  useEffect(()=>{
    if(!menu)return
    function escape(e){if(e.key==='Escape'){toggle(false);menuButton.current?.focus()}}
    document.addEventListener('keydown',escape)
    return ()=>document.removeEventListener('keydown',escape)
  },[menu])
  return <main className="hm-page" ref={top} dir="rtl">
    <header className="hm-header" id="top">
      <div className="hm-bound">
        <Wordmark/>
        <nav className={menu?'hm-show':''} id="hm-navigation" aria-label="بخش‌های صفحه">
          {links.map(([id,label])=><a key={id} href={'#'+id} onClick={()=>toggle(false)}>{label}</a>)}
        </nav>
        <div className="hm-actions">
          <button className="hm-login" type="button" onClick={login}>{localSetup?'شروع کار':'ورود به حساب'}<ArrowUpLeft size={19}/></button>
          <button ref={menuButton} className="hm-menu" type="button" aria-expanded={menu} aria-label="فهرست" aria-controls="hm-navigation" onClick={()=>toggle(v=>!v)}>{menu?<X/>:<Menu/>}</button>
        </div>
      </div>
    </header>
    {menu&&<button className="hm-shade" type="button" aria-label="بستن فهرست" onClick={()=>toggle(false)}/>}
    <section ref={hero} className="hm-hero" aria-labelledby="hm-title">
      <Scene/>
      <div className="hm-bound">
        <div className="hm-copy">
          <h1 id="hm-title">لپ‌تاپت رو ببند.<br/>کارت <span>ادامه داره<svg viewBox="0 0 280 19" fill="none" preserveAspectRatio="none" aria-hidden="true">
            <path d="M3 16C58 3 188 -1 275 10C206 6 115 6 54 14" stroke="currentColor" strokeWidth="4" strokeLinecap="round" strokeLinejoin="round"/>
          </svg></span>.</h1>
          <p>همراه یه دستیار هوشمنده با کامپیوتر ابری خودش. از گوشی بهش کار بسپار و همون‌جا نتیجه رو بگیر.</p>
          <div className="hm-buttons">
            <a href="#downloads" className="hm-button">دانلود همراه <Download strokeWidth={2} size={21}/></a>
            <a href="#demo" className="hm-play" onClick={()=>replay(r=>r+1)}><Play strokeWidth={1.8} size={17} fill="currentColor"/>تماشای دمو</a>
          </div>
        </div>
      </div>
      <a className="hm-down" aria-label="آشنایی با همراه" href="#capabilities"><ChevronDown size={22}/></a>
    </section>
    <Tools/>
    <Story/>
    <Walkthrough run={run}/>
    <Night/>
    <Downloads mobile={()=>open('phone')} mac={()=>open('mac')} login={login} first={localSetup}/>
    <Questions/>
    {localSetup&&<section className="hm-local"><Gate {...props}/></section>}
    <footer className="hm-bound">
      <Wordmark/>
      <span>لپ‌تاپت رو ببند. کارت ادامه داره.</span>
      <a href="#top">بازگشت به بالا <ArrowUp size={17}/></a>
    </footer>
    {sheet&&<Sheet key={sheet} title={sheet==='phone'?'نصب همراه روی موبایل':sheet==='mac'?'همراه روی مک':'حساب همراه'} close={close}>
      {sheet==='account'?<Gate {...props}/>:<InstallGuide mac={sheet==='mac'} prompt={prompt} clear={()=>setPrompt(null)} onLogin={()=>{close();login()}}/>}
    </Sheet>}
  </main>
}
