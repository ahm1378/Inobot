import React,{useEffect,useRef,useState} from 'react'
import {
  ArrowUpLeft,Bookmark,BookmarkCheck,BookOpen,CalendarDays,Check,ChevronLeft,
  CircleCheck,ClipboardList,Copy,ExternalLink,FilePenLine,GraduationCap,LoaderCircle,
  Mail,Monitor,Pencil,Plus,RefreshCw,Search,Send,ShieldCheck,Trash2,UserRound,X,
} from 'lucide-react'
import './applications.css'

const pages=[
  ['search','جست‌وجو',Search],['position','موقعیت',FilePenLine],['saved','پیگیری',Bookmark],
  ['profile','مشخصات',UserRound],['form','فرم سایت',ClipboardList],
]
const statuses={saved:'ذخیره‌شده',contacted:'مکاتبه کردم',applied:'درخواست دادم'}
const labels={
  firstName:'نام',lastName:'نام خانوادگی',email:'ایمیل',phone:'شمارهٔ تماس',city:'شهر',country:'کشور',
  website:'وب‌سایت',linkedin:'صفحهٔ لینکدین',education:'تحصیلات',interests:'علایق پژوهشی',bio:'معرفی و تجربه‌های مرتبط',
}
const profileTypes={email:'email',phone:'tel',website:'url',linkedin:'url'}
const blankPosition={title:'',url:'',description:'',professor:'',paper:'',topic:'',analyze:false}
const count=n=>n.toLocaleString('fa-IR')
const cleanProfile=data=>Object.fromEntries(Object.keys(labels).map(key=>[key,data?.[key]||'']))
const sameURL=(a,b)=>a&&b&&a===b
const schedulable=result=>!!result?.query&&!result.alerts&&!/(?:[a-z][a-z\d+.-]*:\/\/|www\.|(?:^|\s)\S+\.[a-z]{2,}(?:[/?#:\s]|$))/i.test(result.query)
const pendingLabels={
  load:'در حال دریافت اطلاعات…',search:'در حال جست‌وجوی موقعیت‌ها…',profile:'در حال ذخیرهٔ مشخصات…',alerts:'در حال بررسی اعلان‌های لینکدین…',
  save:'در حال ذخیرهٔ تغییرات…',prepare:'در حال بررسی منابع و آماده‌کردن نامه…',review:'در حال بررسی ایمیل…',
  exportMail:'دارم فایل نامه رو می‌سازم…',send:'در حال ارسال ایمیل…',scan:'در حال بررسی فرم باز در کامپیوتر شخصی…',fill:'در حال پر کردن کادرهای انتخابی…',schedule:'در حال ثبت جست‌وجوی دوره‌ای…',
}

function webURL(raw,linkedin=false){
  try{
    const url=new URL(raw)
    if(url.protocol!=='https:'||url.username||url.password)return ''
    if(linkedin&&!/(^|\.)linkedin\.com$/i.test(url.hostname))return ''
    return url.href
  }catch{return ''}
}

function Heading({title,children,action}){
  return <div className="appHeading">
    <div><h2>{title}</h2>{children&&<p>{children}</p>}</div>
    {action}
  </div>
}

function Website({url,openComputer,label='باز کردن سایت'}){
  const href=webURL(url)
  if(!href)return null
  return <button type="button" className="appQuiet" title={href} onClick={()=>openComputer(href)}>
    <Monitor size={15} aria-hidden/>{label}
  </button>
}

function RecipientSource({draft}){
  const url=webURL(draft?.sourceUrl)
  if(draft?.recipientSource==='user')return <small>نشانی از پیام خودت</small>
  if(draft?.recipientSource==='edited')return <small>نشانی ویرایش‌شده</small>
  if(!url)return null
  return <a className="outreachSource" href={url} rel="noopener noreferrer" target="_blank" title={url}>
    نشانی در <bdi>{new URL(url).hostname}</bdi><ExternalLink size={13}/>
  </a>
}

export function OutreachCards({drafts,apply,sync}){
  if(!drafts?.length)return null
  return <div dir="rtl" className="outreachCards">
    {drafts.map(draft=>{
      const sent=draft.status==='sent',editable=draft.status==='draft'
      return <section className="outreachCard" key={draft.id} aria-label={draft.subject}>
        <div className="outreachTop">
          {sent?<CircleCheck size={17}/>:<Mail size={17}/>}
          {sent?'ارسال شد':editable?'پیش‌نویس خصوصی':'وضعیت ارسال نامشخصه. پوشهٔ ارسال‌شده‌ها رو بررسی کن.'}
        </div>
        <strong dir="auto">{draft.subject}</strong>
        <div className="outreachContact">
          {draft.to?<bdi dir="ltr">{draft.to}</bdi>:<span>نشانی گیرنده رو باید وارد کنی.</span>}
          <RecipientSource draft={draft}/>
        </div>
        {draft.attachment&&<small>پیوست · <bdi>{draft.attachment.name}</bdi></small>}
        {editable?<button type="button" onClick={()=>apply('email',{...draft,sync})}>
          <Pencil size={15}/>ویرایش و بازبینی نامه
        </button>:<details><summary>متن نامه</summary><div dir="auto">{draft.body}</div></details>}
      </section>
    })}
  </div>
}

function Profile({profile,update,submit}){
  return <form className="applicationProfile appStack" autoComplete="off" onSubmit={e=>{e.preventDefault();submit()}}>
    <Heading title="مشخصات من">فقط اطلاعاتی رو ذخیره کن که می‌خوای در نامه‌ یا پیشنهادهای فرم استفاده بشن. همهٔ کادرها اختیاری‌اند.</Heading>
    <div className="appGrid">
      {Object.entries(labels).map(([name,label])=>{
        const type=profileTypes[name]
        const props={name,value:profile[name],onChange:e=>update({...profile,[name]:e.target.value}),dir:type?'ltr':'auto'}
        return <label key={name} className={['education','interests','bio'].includes(name)?'appWide':''}>
          {label}
          {name==='bio'?<textarea {...props} rows={5} maxLength={3000} placeholder="یک پروژهٔ مرتبط، مهارت‌های اصلی و نتیجهٔ کار…"/>:
            <input {...props} type={type||'text'} maxLength={type==='url'?2048:200} placeholder={type==='url'?'https://':''}/>}
        </label>
      })}
    </div>
    <div className="appActions">
      <button className="primary" type="submit"><Check size={16}/>ذخیرهٔ مشخصات</button>
      <small>رمز، کد ورود و شمارهٔ مدرک هویتی وارد نکن.</small>
    </div>
  </form>
}

function Schedule({query,schedule,active}){
  const [frequency,setFrequency]=useState('weekly'),[time,setTime]=useState('09:00')
  const day=new Intl.DateTimeFormat('fa-IR',{weekday:'long',timeZone:'Asia/Tehran'}).format(new Date())
  if(active)return <div className="appHint"><CircleCheck size={18}/><p>
    جست‌وجوی «<bdi>{query}</bdi>» {active.frequency==='weekly'?'هفتگی':'روزانه'} ساعت <bdi>{active.time}</bdi> به وقت تهران ثبت شد. از بخش کامپیوتر می‌تونی حذفش کنی.
  </p></div>
  return <details className="appPapers applicationSchedule">
    <summary>این جست‌وجو رو تکرار کن</summary>
    <form className="appStack" onSubmit={event=>{event.preventDefault();schedule(query,{frequency,time})}}>
      <p>نتیجهٔ جست‌وجوی «<bdi>{query}</bdi>» بدون مصرف اعتبار مدل در همین گفت‌وگو میاد. می‌تونی برنامه رو از بخش کامپیوتر حذف کنی.</p>
      <div className="appGrid">
        <label>دورهٔ تکرار<select name="frequency" value={frequency} onChange={event=>setFrequency(event.target.value)}>
          <option value="daily">روزانه</option><option value="weekly">هفتگی، هر {day}</option>
        </select></label>
        <label>ساعت به وقت تهران<input type="time" name="time" dir="ltr" required value={time} onChange={event=>setTime(event.target.value)}/></label>
      </div>
      <div className="appActions">
        <button type="submit" className="primary" id="application-schedule"><CalendarDays size={16}/>ثبت جست‌وجوی دوره‌ای</button>
      </div>
    </form>
  </details>
}

function SearchPage({query,setQuery,search,result,openComputer,manual,actions,interests,alerts,schedule,active}){
  const linkedin=webURL(result?.linkedin,true)
  const examples=[...new Set([interests?.slice(0,150),'Machine Learning','Public Health','Renewable Energy'].filter(Boolean))].slice(0,3)
  return <div className="appStack">
    <Heading title="جست‌وجوی فرصت‌ها">برای جست‌وجو در هفت دانشگاه سوئد، سوئیس و بریتانیا، رشته یا موضوع پژوهش رو بنویس. می‌تونی در گفت‌وگو هم بنویسی «اپلای دکتری یادگیری ماشین».</Heading>
    <form className="applicationSearch" onSubmit={event=>{event.preventDefault();search(query)}}>
      <Search size={19} aria-hidden/>
      <input id="application-query" type="search" dir="auto" aria-label="عبارت جست‌وجو" minLength={2} maxLength={150}
        value={query} onChange={event=>setQuery(event.target.value)} placeholder="مثلاً PhD in Robotics"/>
      <button className="primary" disabled={query.trim().length<2||query.length>150} type="submit">جست‌وجو</button>
    </form>
    {query.length>150&&<small role="alert">عبارت جست‌وجو رو به ۱۵۰ نویسه یا کمتر کوتاه کن.</small>}
    {!result&&<div className="appExamples">{examples.map(text=><button type="button" key={text} onClick={()=>setQuery(text)}>
      <bdi>{text}</bdi><ArrowUpLeft size={14} aria-hidden/>
    </button>)}</div>}
    <div className="appActions">
      <button type="button" onClick={manual}><Plus size={16}/>افزودن آگهی از لینک یا متن</button>
      {linkedin&&<button type="button" className="appQuiet" onClick={()=>openComputer(linkedin)}>
        <ExternalLink size={15}/>جست‌وجو در لینکدین
      </button>}
    </div>
    {alerts&&<div className="appActions appAlerts">
      <button type="button" className="appQuiet" onClick={alerts}><Mail size={16}/>فرصت‌های لینکدین از جیمیل</button>
      <small>با انتخاب این گزینه، حداکثر ۸ ایمیل هشدار شغلی در ۳۰ روز گذشته بررسی می‌شه.</small>
    </div>}
    {!result?<div className="appHint">
      <BookOpen size={22} aria-hidden/>
      <div><strong>آگهی رو در لینکدین دیدی؟</strong>
        <p>متن آگهی رو کپی کن و در بخش «موقعیت» بذار. می‌تونی نکات اصلی رو بررسی کنی و قبل از ارسال، نامه رو خودت ویرایش کنی.</p>
      </div>
    </div>:<>
      <div className="appResultTitle">
        <h3>{count(result.results.length)} نتیجه برای «<bdi>{result.query}</bdi>»</h3>
        <small>مهلت و شرایط رو در سایت اصلی بررسی کن.</small>
      </div>
      {schedule&&schedulable(result)&&
        <Schedule key={result.query} query={result.query} schedule={schedule} active={active}/>}
      {!!result.unavailable?.length&&<p className="appHint" role="status">این منابع پاسخ ندادن‌ · {result.unavailable.join('، ')}</p>}
      {!result.results.length&&<p className="appHint">با یک عبارت کوتاه‌تر جست‌وجو کن یا متن آگهی رو مستقیم وارد کن.</p>}
      {result.results.map((item,index)=><article className="appOpportunity" key={item.url+'-'+index}>
        <div className="appMeta"><bdi>{item.source}</bdi>{item.deadline&&<span><CalendarDays size={14}/>مهلت <bdi>{item.deadline}</bdi></span>}</div>
        <h3 dir="auto">{item.title}</h3>
        {item.match&&<p dir="auto">{item.match}</p>}
        {actions(item)}
      </article>)}
    </>}
  </div>
}

function PositionForm({value,onChange,onPrepare,onSave,openComputer}){
  const tooLong=value.url.length>2048||value.description.length>12000
  function field(name){
    return {name,value:value[name],onChange:e=>onChange({...value,[name]:e.target.value}),maxLength:200,dir:'auto'}
  }
  return <form className="applicationPosition appStack" autoComplete="off" onSubmit={e=>{e.preventDefault();if(!tooLong)onPrepare(value)}}>
    <Heading title="بررسی موقعیت و نوشتن نامه">لینک عمومی یا متن آگهی رو وارد کن. برای صفحه‌های نیازمند ورود مثل لینکدین، متن رو کپی کن. رمز یا لینک خصوصی وارد نکن.</Heading>
    <div className="appGrid">
      <label className="appWide">لینک موقعیت
        <input {...field('url')} type="url" dir="ltr" maxLength={2048} placeholder="https://…"/>
      </label>
      <label className="appWide">عنوان موقعیت<input {...field('title')} placeholder="عنوان آگهی یا نام آزمایشگاه"/></label>
      <label className="appWide">متن آگهی
        <textarea {...field('description')} maxLength={12000} rows={5} placeholder="شرح موقعیت، شرایط پذیرش و اطلاعات تماس منتشرشده…"/>
      </label>
      <label>نام استاد<input {...field('professor')}/></label>
      <label>موضوع پژوهش<input {...field('topic')}/></label>
      <small className="appWide">برای جست‌وجوی مقاله در Crossref و arXiv، نام عمومی استاد (از آگهی یا این کادر) و موضوع پژوهش استفاده می‌شن. مشخصات تو برای این جست‌وجو ارسال نمی‌شه.</small>
      <label className="appWide">لینک مقاله، در صورت تمایل
        <input {...field('paper')} type="url" dir="ltr" maxLength={2048} placeholder="https://…"/>
      </label>
    </div>
    {tooLong&&<small role="alert">لینک باید حداکثر ۲۰۴۸ نویسه و متن آگهی حداکثر ۱۲ هزار نویسه باشه.</small>}
    <div className="appOpt">
      <label><input type="checkbox" name="analyze" checked={value.analyze} onChange={e=>onChange({...value,analyze:e.target.checked})}/>
        تحلیل مقاله و پیشنهاد سؤال پژوهشی با مدل
      </label>
      <small>این گزینه یک بار از اعتبار مدل استفاده می‌کنه. فقط عنوان موقعیت، عنوان مقاله و بخش‌هایی از متن عمومی مقاله به مدل فرستاده می‌شن. مشخصات و ایمیل تو ارسال نمی‌شن.</small>
    </div>
    <div className="appActions">
      <button type="submit" className="primary" disabled={tooLong||![value.url,value.title,value.description,value.topic].some(v=>v.trim())}><FilePenLine size={16}/>بررسی و نوشتن نامه</button>
      {!tooLong&&webURL(value.url)&&onSave(value)}
      {!tooLong&&<Website url={value.url} openComputer={openComputer}/>}
    </div>
    <small>مشخصات ذخیره‌شده برای تهیهٔ پیش‌نویس استفاده می‌شن. در این مرحله ایمیلی ارسال نمی‌شه.</small>
  </form>
}

function SavedCard({item,save,actions}){
  const [edit,setEdit]=useState(false),[remove,confirm]=useState(false)
  const [status,setStatus]=useState(item.status),[notes,setNotes]=useState(item.notes||'')
  return <article className="appOpportunity">
    <div className="appMeta">
      <span className="appBadge">{statuses[item.status]}</span>
      {webURL(item.url)&&<bdi dir="ltr">{new URL(item.url).hostname}</bdi>}
    </div>
    <h3 dir="auto">{item.title}</h3>
    {edit?<form className="appStack" onSubmit={e=>{
      e.preventDefault()
      save({...item,status,notes},()=>setEdit(false))
    }}>
      <label>وضعیت درخواست
        <select value={status} name="status" onChange={e=>setStatus(e.target.value)}>
          {Object.entries(statuses).map(([key,title])=><option key={key} value={key}>{title}</option>)}
        </select>
      </label>
      <label>یادداشت شخصی<textarea dir="auto" name="notes" rows={3} maxLength={2000} value={notes} onChange={e=>setNotes(e.target.value)}/></label>
      {remove?<div className="appActions">
        <span>موقعیت و یادداشتش حذف بشن؟</span>
        <button type="button" className="danger" onClick={()=>save({...item,status:'remove'})}>تأیید حذف</button>
        <button type="button" onClick={()=>confirm(false)}>انصراف</button>
      </div>:<div className="appActions">
        <button className="primary" type="submit">ذخیرهٔ تغییرات</button>
        <button type="button" onClick={()=>setEdit(false)}>انصراف</button>
        <button className="appQuiet" type="button" onClick={()=>confirm(true)}><Trash2 size={15}/>حذف</button>
      </div>}
    </form>:<>
      {item.notes&&<p dir="auto">{item.notes}</p>}
      {actions(item,<button type="button" onClick={()=>{setStatus(item.status);setNotes(item.notes||'');setEdit(true)}}>
        <Pencil size={14}/>وضعیت و یادداشت
      </button>)}
    </>}
  </article>
}

function Saved({items,actions,save,go}){
  const [filter,choose]=useState('')
  const visible=items.filter(item=>!filter||item.status===filter)
  return <div className="appStack">
    <Heading title="پیگیری درخواست‌ها">وضعیت هر موقعیت و تاریخ پیگیری بعدی رو در یادداشت خودت ثبت کن.</Heading>
    {items.length>0?<div className="appFilters">
      {Object.entries({'':'همه',...statuses}).map(([key,title])=><button key={key} type="button" aria-pressed={key===filter} onClick={()=>choose(key)}>
        {title} <span>{count(key?items.filter(item=>item.status===key).length:items.length)}</span>
      </button>)}
    </div>:<div className="appHint">
      <Bookmark size={20}/><div><strong>هنوز موقعیتی ذخیره نکردی.</strong>
        <p>برای شروع، کنار یکی از آگهی‌ها روی «ذخیره» بزن.</p>
        <button type="button" className="appQuiet" onClick={()=>go('search')}>جست‌وجوی فرصت‌ها<ChevronLeft size={15}/></button>
      </div>
    </div>}
    {items.length>0&&!visible.length&&<small>در این وضعیت هنوز موردی ثبت نشده.</small>}
    {visible.map(item=><SavedCard key={item.url} {...{item,save,actions}}/>)}
  </div>
}

function Letter({files,linkGmail,refreshGmail,attachments=[],draft,update,emails,gmail,run,post,sent,onSent,flash,outreach}){
  const [review,setReview]=useState(null)
  const [uncertain,setUncertain]=useState(false)
  const confirmation=useRef(null)
  const connected=gmail?.connected&&gmail.drafts
  const canReview=draft.to.trim()&&draft.subject.trim()&&draft.body.trim()
  const address=/^[^\s@,;<>?&#]+@[^\s@,;<>?&#]+\.[^\s@,;<>?&#]+$/.test(draft.to.trim())?draft.to.trim():''
  const mailto=connected?'':'mailto:'+encodeURIComponent(address).replace('%40','@')+'?subject='+encodeURIComponent(draft.subject)+'&body='+encodeURIComponent(draft.body)
  function field(key,maxLength){
    return {name:key,value:draft[key],required:true,maxLength,dir:'auto',readOnly:!!sent,
      onChange:e=>update({...draft,[key]:e.target.value})}
  }
  async function exportMail(){
    const response=await fetch('/api/applications/eml',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(draft)})
    if(!response.ok)throw Error((await response.json()).error||'فایل نامه ساخته نشد.')
    const link=document.createElement('a')
    link.href=URL.createObjectURL(await response.blob())
    link.download='Hamrah-letter.eml'
    document.body.append(link)
    link.click()
    link.remove()
    setTimeout(()=>URL.revokeObjectURL(link.href),60000)
    flash('فایل نامه آماده شد. هنوز چیزی ارسال نشده.')
  }
  async function copy(){
    try{
      await navigator.clipboard.writeText([draft.to,draft.subject,'',draft.body].join('\n'))
      flash('نامه کپی شد.')
    }catch{flash('کپی خودکار ممکن نیست. متن نامه رو انتخاب و کپی کن.')}
  }
  useEffect(()=>{
    if(!review)return
    confirmation.current?.focus()
    confirmation.current?.scrollIntoView({block:'start'})
    const delay=Number(review.expires)-Date.now()
    if(!Number.isFinite(delay))return
    const timer=setTimeout(()=>{setReview(null);flash('زمان تأیید تموم شد. نامه رو دوباره بررسی کن.')},Math.max(0,delay))
    return ()=>clearTimeout(timer)
  },[review])
  if(review)return <div className="applicationLetter appStack appReview" tabIndex={-1} ref={confirmation}>
    <Heading title="تأیید نهایی ایمیل">آدرس‌ها و متن نهایی رو بررسی کن. پس از تأیید، این ایمیل از حساب جیمیل تو ارسال می‌شه.</Heading>
    <dl>{[['فرستنده',review.from],['گیرنده',review.to],['موضوع',review.subject]].map(([label,value])=>
      <React.Fragment key={label}><dt>{label}</dt><dd dir="auto">{value}</dd></React.Fragment>
    )}</dl>
    {review.attachment?<strong>پیوست · <a href={'/api/documents/download?id='+review.attachment.id} download><bdi>{review.attachment.name}</bdi></a> · {count(Math.ceil(review.attachment.bytes/1024))} کیلوبایت</strong>:<small>بدون پیوست</small>}
    <div className="appLetterBody" dir="auto">{review.body}</div>
    <div className="appActions">
      <button type="button" className="primary" id="application-send" onClick={()=>run('send',async()=>{
        try{
          await post('send',{ticket:review.ticket})
          onSent(review.to)
          setUncertain(false)
          flash('ایمیل ارسال شد.')
        }catch(error){setUncertain(true);throw error}
        finally{setReview(null);Promise.resolve(outreach?.sync?.()).catch(()=>{})}
      })}><Send size={16}/>تأیید و ارسال ایمیل</button>
      <button type="button" onClick={()=>setReview(null)}>بازگشت به ویرایش</button>
    </div>
  </div>
  return <form className="applicationLetter appStack" autoComplete="off" onSubmit={e=>{
    e.preventDefault()
    if(connected&&!sent&&canReview)run('review',async()=>setReview(await post('review',
      outreach?{...draft,draftId:outreach.id}:draft)))
  }}>
    <Heading title={sent?'نامهٔ ارسال‌شده':'پیش‌نویس نامه'}>
      {sent?<>نامه به <bdi>{sent}</bdi> ارسال شد.</>:'قبل از ارسال، متن، پیوندها و نشانی گیرنده رو با منبع اصلی تطبیق بده.'}
    </Heading>
    {uncertain&&<p role="alert" className="appHint">پیش از تلاش مجدد، پوشهٔ ایمیل‌های ارسال‌شده رو بررسی کن.</p>}
    <label>گیرنده<input {...field('to',254)} type="email" dir="ltr" placeholder="name@university.edu"/></label>
    {!sent&&outreach?.to===draft.to&&<RecipientSource draft={outreach}/>}
    {!sent&&(emails.length?<div className="appExamples"><small>نشانی‌های متن منبع</small>
      {emails.map(email=><button type="button" key={email} onClick={()=>update({...draft,to:email})}><bdi>{email}</bdi></button>)}
    </div>:!draft.to&&<small>نشانی ایمیلی در منبع پیدا نشد. نشانی تأییدشده رو خودت وارد کن.</small>)}
    <label>موضوع<input {...field('subject',300)}/></label>
    <label>متن نامه<textarea {...field('body',30000)} rows={12}/></label>
    {!sent&&attachments.length>0&&<label>پیوست PDF
      <select value={draft.pdfId||''} onChange={e=>{
        const {pdfId,...rest}=draft
        update(e.target.value?{...rest,pdfId:e.target.value}:rest)
      }}>
        <option value="">بدون پیوست</option>
        {attachments.map(f=><option key={f.id} value={f.id} disabled={f.bytes>8*1024**2}>{f.name} · {count(Math.ceil(f.bytes/1024))} کیلوبایت{f.bytes>8*1024**2?' (بیشتر از ۸ مگابایت)':''}</option>)}
      </select>
    </label>}
    {!sent&&!draft.pdfId&&/\b(?:attached|enclosed|attaching|enclosing)\b|پیوست|ضمیمه/iu.test(draft.body)&&<small role="alert">در متن از پیوست گفتی ولی فایلی انتخاب نشده.</small>}
    {!sent&&gmail?.configured&&!gmail.connected&&<div className="appActions">
      <button type="button" onClick={linkGmail}>اتصال جیمیل برای ارسال</button>
      <button type="button" onClick={refreshGmail}>اتصال رو بررسی کن</button>
      <small>برای ورود حساب خودت رو در Google انتخاب کن. بعد از برگشت، اتصال رو بررسی کن تا همین پیش‌نویس باز بمونه.</small>
    </div>}
    {!sent&&<small>{connected?<>ارسال با <bdi>{gmail.email}</bdi> پس از بازبینی و تأیید نهایی</>:
      'ارسال از جیمیل فعال نیست. می‌تونی فایل نامه رو با پیوستش بگیری و در برنامهٔ ایمیلت باز کنی.'}</small>}
    <div className="appActions">
      {connected&&!sent&&<button id="application-review" type="submit" disabled={!canReview} className="primary">
        <ShieldCheck size={16}/>بازبینی پیش از ارسال
      </button>}
      {files&&<button type="button" onClick={()=>files({seed:draft.body})}>ساخت PDF از نامه</button>}
      <button type="button" onClick={copy} className={connected?'':'primary'}><Copy size={15}/>کپی نامه</button>
      {!sent&&<button type="button" disabled={!canReview} onClick={()=>run('exportMail',exportMail)}>دریافت فایل نامه</button>}
      {!connected&&!sent&&!draft.pdfId&&<a href={mailto}><ExternalLink size={15}/>باز کردن در ایمیل</a>}
    </div>
  </form>
}

function Prepared({position,result,edit,prepare,saveButton,openComputer,...letterProps}){
  const item={url:result.url||position.url,title:result.title||position.title}
  const papers=(result.papers||[]).filter(paper=>webURL(paper.url))
  return <div className="appStack">
    <Heading title={<bdi>{item.title||'بررسی موقعیت'}</bdi>} action={
      !result.fromMail&&<button type="button" onClick={edit}><Pencil size={15}/>ویرایش آگهی</button>
    }/>
    {webURL(item.url)&&<div className="appActions">{saveButton(item)}{letterProps.files&&<button type="button" onClick={()=>letterProps.files({target:[item.title,...result.highlights].join(' ').slice(0,2000)})}>مقایسهٔ رزومه‌ها</button>}<Website url={item.url} openComputer={openComputer}/></div>}
    {!!result.highlights?.length&&<div className="appHighlights">
      <h3>نکات آگهی</h3>
      <ul>{result.highlights.map((line,i)=><li key={i} dir="auto">{line}</li>)}</ul>
    </div>}
    {result.analysis&&<div className="appHighlights">
      <h3>تحلیل مدل و پیشنهاد پژوهشی</h3>
      <p dir="auto">{result.analysis}</p>
    </div>}
    {!!papers.length&&<details className="appPapers">
      <summary>مقاله‌های مرتبط ({count(papers.length)})</summary>
      <p>این بخش‌ها از متن در دسترس مقاله‌ها گرفته شدن. پیش از استناد، اصل مقاله و نام نویسنده‌ها رو بررسی کن.</p>
      {papers.map(({url,title,excerpt,scope},index)=><div key={index} className="appPaper">
        <h3 dir="auto">{title}</h3>
        {scope&&<small dir="auto">{scope}</small>}
        <p dir="auto">{excerpt||'بخشی از متن در دسترس نیست.'}</p>
        <div className="appActions">
          <button type="button" onClick={()=>prepare({...position,paper:url})}><BookOpen size={15}/>بازنویسی با این مقاله</button>
          <a href={webURL(url)} rel="noopener noreferrer" target="_blank">اصل مقاله · <bdi>{new URL(url).hostname}</bdi><ExternalLink size={14}/></a>
        </div>
      </div>)}
    </details>}
    <Letter key={result.outreach?.id} outreach={result.outreach} emails={result.emails||[]} {...letterProps}/>
  </div>
}

function ScanPage({scan,setScan,inspect,fill,outcome,openComputer}){
  const selected=scan?.fields.filter(field=>field.checked)||[]
  const complete=selected.length>0&&selected.every(field=>field.value.trim())
  function update(index,changes){
    setScan({...scan,fields:scan.fields.map((field,i)=>i===index?{...field,...changes}:field)})
  }
  return <div className="appStack">
    <Heading title="تکمیل فرم سایت">فرم درخواست رو در مرورگر کامپیوتر شخصی باز کن و به اینجا برگرد. فقط کادرهایی رو که می‌خوای پر بشن انتخاب کن.</Heading>
    <div className="appActions">
      <button id="application-scan" className={scan?'':'primary'} type="button" onClick={inspect}>
        <RefreshCw size={15}/>{scan?'بررسی دوباره':'بررسی فرم باز'}
      </button>
      <button type="button" onClick={()=>openComputer()}><Monitor size={15}/>کامپیوتر شخصی</button>
    </div>
    {outcome&&<div className="appHint" role="status"><CircleCheck size={22}/>
      <div><strong>{count(outcome.filled)} کادر پر شد و {count(outcome.skipped)} کادر رد شد.</strong>
        <p>فرم رو در سایت بررسی کن. ارسال نهایی با خودته.</p>
      </div>
    </div>}
    {scan&&<>
      <div className="appResultTitle"><strong>سایت مقصد</strong><bdi dir="ltr">{scan.origin}</bdi></div>
      {!scan.fields.length?<div className="appHint">کادر قابل تکمیلی در این صفحه پیدا نشد.</div>:<>
        <div className="appActions">
          <button type="button" onClick={()=>setScan({...scan,fields:scan.fields.map(field=>({...field,checked:!!field.value.trim()&&field.value===field.suggestion}))})}>
            <Check size={16}/>انتخاب پیشنهادها
          </button>
          {!!selected.length&&<button type="button" className="appQuiet" onClick={()=>setScan({...scan,fields:scan.fields.map(field=>({...field,checked:false}))})}>لغو انتخاب‌ها</button>}
          <small>رمز، کد ورود و اطلاعات حساس وارد نکن.</small>
        </div>
        <div className="appFields">
          {scan.fields.map((field,i)=>{
            const id='application-value-'+i
              const props={id,autoComplete:'off',value:field.value,dir:'auto',maxLength:4000,onChange:e=>update(i,{value:e.target.value})}
            return <div className="applicationField" key={field.id}>
              <label>
                <input type="checkbox" checked={field.checked} onChange={e=>update(i,{checked:e.target.checked})}/>
                <bdi>{field.label}</bdi>{field.required&&<small>الزامی</small>}
              </label>
              <label htmlFor={id} className="appAccessible">مقدار {field.label}</label>
              {field.type==='select'?<select {...props}><option value="">انتخاب کن</option>
                {(field.options||[]).map((text,index)=><option value={text} key={index}>{text}</option>)}
              </select>:field.type==='textarea'?<textarea {...props} rows={3}/>:<input {...props} type={field.type}/>}
            </div>
          })}
        </div>
        <div className="appHint"><ShieldCheck size={21}/><p>سایت <bdi dir="ltr">{scan.origin}</bdi> می‌تونه مقادیر انتخابی رو همون لحظه ذخیره کنه. همراه دکمهٔ ارسال فرم رو نمی‌زنه.</p></div>
        <div className="appActions">
          <button id="application-fill" type="button" className="primary" disabled={!complete} onClick={()=>fill(selected)}>
            <Check size={16}/>پر کردن کادرهای انتخابی ({count(selected.length)})
          </button>
          {!!selected.length&&!complete&&<small>کادرهای انتخابی نباید خالی باشن.</small>}
        </div>
      </>}
    </>}
  </div>
}

export function Applications({files,api,notify,close,openComputer,bot,initial='search',seed=''}){
  const fromMail=initial==='email'
  const outreach=fromMail&&seed?.id?seed:null
  const first=fromMail?'position':pages.some(([key])=>key===initial)?initial:'search'
  const dialog=useRef(null),pane=useRef(null),lock=useRef(false),alive=useRef(true)
  const [page,setPage]=useState(first),[busy,setBusy]=useState(''),[error,setError]=useState(''),[message,flash]=useState('')
  const [data,setData]=useState(null),[profile,setProfile]=useState(cleanProfile())
  const [query,setQuery]=useState(first==='search'?seed.trim():''),[results,setResults]=useState(null)
  const [position,setPosition]=useState(()=>{
    const text=first==='position'&&!fromMail?seed.trim():''
    return {...blankPosition,[/^https:\/\/\S+$/i.test(text)?'url':'description']:text}
  })
  const [prepared,setPrepared]=useState(fromMail?{title:'نامه از متن گفت‌وگو',emails:[],papers:[],context:blankPosition,fromMail:true,outreach}:null),[editing,setEditing]=useState(!fromMail)
  const [draft,setDraft]=useState(fromMail?{to:outreach?.to||'',subject:outreach?.subject||'',body:outreach?.body||seed}:null),[dirty,setDirty]=useState(false),[sent,setSent]=useState('')
  const [scan,setScan]=useState(null),[outcome,setOutcome]=useState(null)
  const [schedules,setSchedules]=useState(new Map())
  const committing=['send','fill','save','profile','schedule'].includes(busy)
  const post=(path,body)=>api('/api/applications/'+path,body)
  const toTop=()=>{if(pane.current)pane.current.scrollTop=0}
  function go(next){
    setError('');flash('');setPage(next);toTop()
  }
  async function run(kind,task){
    if(lock.current)return
    lock.current=true
    setBusy(kind);setError('');flash('')
    try{await task()}
    catch(err){
      const reason=err.message||'درخواست انجام نشد. دوباره تلاش کن.'
      if(alive.current)setError(reason)
      else if(kind==='send'||kind==='fill')notify(reason)
    }finally{
      lock.current=false
      if(alive.current)setBusy('')
    }
  }
  async function find(text,alerts=false){
    const query=text.trim()
    if(!alerts&&(query.length<2||query.length>150))return
    const response=await post(alerts?'alerts':'search',alerts?{}:{query})
    setResults({...response,alerts,query:alerts?'اعلان‌های لینکدین':query})
    toTop()
  }
  function schedule(query,options){
    if(!bot||!schedulable(results)||results.query!==query||schedules.has(query))return
    run('schedule',async()=>{
      await api('/api/routines',{bot,input:'/apply '+query,...options})
      setSchedules(new Map(schedules).set(query,options))
      flash('جست‌وجوی دوره‌ای ثبت شد.')
    })
  }
  async function inspect(){
    setScan(null);setOutcome(null)
    const result=await post('scan',{})
    setScan({...result,fields:result.fields.map(field=>{
      const value=field.suggestion||''
      const valid=field.type!=='select'||field.options?.includes(value)
      return {...field,value:valid?value:'',checked:false}
    })})
    toTop()
  }
  function linkGmail(){
    if(lock.current)return
    const popup=window.open('about:blank','_blank')
    if(!popup){setError('باز شدن پنجرهٔ ورود رو در مرورگر مجاز کن.');return}
    popup.opener=null
    run('load',async()=>{
      try{
        const {url}=await api('/api/gmail/link',{drafts:true})
        const login=new URL(url)
        if(login.origin!=='https://accounts.google.com'||!login.pathname.startsWith('/o/oauth2/'))throw Error('لینک ورود معتبر نیست.')
        popup.location.replace(login.href)
      }catch(e){popup.close();throw e}
    })
  }
  function refreshGmail(){
    run('load',async()=>{
      const me=await api('/api/applications')
      setData(d=>({...d,gmail:me.gmail}))
      flash(me.gmail?.connected&&me.gmail.drafts?'جیمیل وصله. نامه رو بازبینی کن.':'اتصال جیمیل هنوز کامل نشده.')
    })
  }
  function load(){
    run('load',async()=>{
      const workspace=await api('/api/applications')
      if(!alive.current)return
      setData(workspace);setProfile(cleanProfile(workspace.profile))
      if(first==='form'){setBusy('scan');await inspect()}
      else if(first==='search'&&query){setBusy('search');await find(query)}
    })
  }
  useEffect(()=>{
    const modal=dialog.current
    alive.current=true
    modal.showModal()
    load()
    return ()=>{alive.current=false;modal.close()}
  },[])
  useEffect(()=>{toTop()},[page,prepared,editing])
  function save(item,done){
    run('save',async()=>{
      const {url,status='saved',notes=''}=item
      const title=(item.title?.trim()||new URL(url).hostname).slice(0,200)
      const {saved}=await post('save',{title,url,status,notes})
      setData({...data,saved})
      flash(status==='remove'?'موقعیت حذف شد.':'در بخش پیگیری ذخیره شد.')
      done?.()
    })
  }
  function saveButton(item){
    if(!webURL(item.url))return null
    if(data.saved.some(other=>sameURL(webURL(other.url),webURL(item.url)))){
      return <button type="button" onClick={()=>go('saved')}><BookmarkCheck size={15}/>در پیگیری</button>
    }
    return <button type="button" onClick={()=>save(item)}><Bookmark size={15}/>ذخیره</button>
  }
  function prepare(value){
    if(dirty&&!window.confirm('با نوشتن نامهٔ تازه، ویرایش‌های پیش‌نویس فعلی از دست می‌رن. ادامه می‌دی؟'))return
    run('prepare',async()=>{
      setPosition({...value,analyze:false});setEditing(true);setPage('position')
      const result=await post('prepare',value)
      setPrepared({...result,context:{...value,analyze:false}});setEditing(false)
      const {to,subject,body}=result.letter
      setDraft({to:result.emails?.includes(to)?to:'',subject,body})
      setSent('');setDirty(false)
    })
  }
  function actions(item,edit){
    const value={...blankPosition,title:(item.title||'').slice(0,200),url:webURL(item.url)}
    const linkedin=webURL(item.url,true)
    return <div className="appActions">
      {linkedin?<button type="button" className="primary" onClick={()=>{setPosition(value);setEditing(true);go('position')}}>
        <FilePenLine size={15}/>افزودن متن آگهی
      </button>:<button type="button" className="primary" onClick={()=>prepare(value)}><FilePenLine size={15}/>بررسی و نوشتن نامه</button>}
      {edit||saveButton(item)}
      <Website url={item.url} openComputer={openComputer}/>
    </div>
  }
  function fill(fields){
    run('fill',async()=>{
      const {ticket,origin}=scan
      const values=fields.map(({id,value})=>({id,value}))
      if(new Blob([JSON.stringify({ticket,origin,values})]).size>98304){
        throw new Error('حجم اطلاعات زیاده. کادرهای کمتری انتخاب کن و بقیه رو در سایت تکمیل کن.')
      }
      try{setOutcome(await post('fill',{origin,ticket,values}))}
      finally{setScan(null);toTop()}
    })
  }
  function leave(){
    if(committing)return
    if(dirty&&!window.confirm('با بستن این پنجره ویرایش‌های نامه پاک می‌شن. ادامه می‌دی؟'))return
    close()
  }
  function computer(url){
    if(dirty&&!window.confirm('با رفتن به کامپیوتر، ویرایش‌های نامه از دست می‌رن. ادامه می‌دی؟'))return
    openComputer(url)
  }
  const gmail=data?.gmail
  return <dialog className="applications" ref={dialog} dir="rtl" aria-labelledby="application-heading"
    onCancel={e=>{e.preventDefault();leave()}} onKeyDown={e=>e.stopPropagation()}>
    <div className="appBar">
      <span><GraduationCap size={21}/></span>
      <h1 id="application-heading">فرصت‌های تحصیلی و شغلی</h1>
      <button type="button" className="icon" aria-label="بستن" disabled={committing} onClick={leave}><X size={20}/></button>
    </div>
    <div className="appLayout">
      <div className="appNav" role="navigation" aria-label="بخش‌های درخواست">
        {pages.map(([key,label,Icon])=><button type="button" key={key} data-view={key} aria-pressed={page===key}
          disabled={!!busy} onClick={()=>go(key)}>
          <Icon size={18} aria-hidden/>{label}
          {key==='saved'&&!!data?.saved.length&&<span>{count(data.saved.length)}</span>}
        </button>)}
      </div>
      <div className="appBody">
        {(busy||error||message)&&<div className="appStatus" role={error?'alert':'status'}>
          {busy?<LoaderCircle className="appSpin" size={16}/>:!error&&<CircleCheck size={17}/>}
          <span>{busy?pendingLabels[busy]:error||message}</span>
          {!busy&&<button type="button" className="icon" aria-label="بستن پیام" onClick={()=>{flash('');setError('')}}><X size={15}/></button>}
        </div>}
        <div className="appPane" ref={pane}>
          {!data&&!busy&&<button type="button" onClick={load}>تلاش دوباره</button>}
          {data&&<fieldset className="appPage" disabled={!!busy} aria-busy={!!busy}>
            {page==='search'&&<SearchPage query={query} setQuery={setQuery} result={results} actions={actions}
              interests={data.profile?.interests} openComputer={computer} manual={()=>{if(!editing)setPosition(blankPosition);setEditing(true);go('position')}}
              search={value=>run('search',()=>find(value))}
              schedule={bot?schedule:null} active={schedules.get(results?.query)}
              alerts={gmail?.connected&&gmail.read?()=>run('alerts',()=>find('',true)):null}/>}
            {page==='profile'&&<Profile profile={profile} update={setProfile} submit={()=>run('profile',async()=>{
              const payload=cleanProfile(profile)
              const response=await post('profile',payload)
              const stored=cleanProfile(response?.profile||payload)
              setProfile(stored);setData({...data,profile:stored});setScan(null);flash('مشخصات ذخیره شد.')
            })}/>}
            {page==='position'&&(prepared&&!editing?<Prepared
              attachments={data?.attachments} {...{files,prepare,saveButton,draft,gmail,run,post,sent,flash,linkGmail,refreshGmail}} openComputer={computer}
              result={prepared} position={prepared.context} edit={()=>{setPosition(prepared.context);setEditing(true)}} update={value=>{setDraft(value);setDirty(true)}}
              onSent={to=>{setSent(to);setDirty(false)}}/>:
              <div className="appStack">
                {prepared&&<div className="appActions">
                  <button type="button" onClick={()=>setEditing(false)}><Mail size={15}/>بازگشت به نامه</button>
                  <button type="button" className="appQuiet" onClick={()=>setPosition(blankPosition)}><Plus size={15}/>آگهی تازه</button>
                </div>}
                <PositionForm value={position} onChange={setPosition} onPrepare={prepare} onSave={saveButton} openComputer={computer}/>
              </div>)}
            {page==='saved'&&<Saved items={data.saved} {...{actions,save,go}}/>}
            {page==='form'&&<ScanPage {...{scan,setScan,fill,outcome}} inspect={()=>run('scan',inspect)} openComputer={computer}/>}
          </fieldset>}
        </div>
      </div>
    </div>
  </dialog>
}
