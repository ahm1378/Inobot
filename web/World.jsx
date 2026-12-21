import React,{useEffect,useRef} from 'react'
import {CodeXml,FolderOpen,Globe2,Mail,Paperclip,Sparkles,X} from 'lucide-react'
import './world.css'
import {SkillForm,exampleFiles} from './Learned.jsx'

export const worldTitle='مقایسهٔ روش‌ها'
export const worldPrompts={
  code:'کد چه کاری باید انجام بده؟',
  browser:'در این صفحه‌ها دنبال چی بگردم؟',
  mail:'کدوم نکته‌های ایمیل‌ها برات مهمه؟'
}
const domains=[['code','کد',CodeXml],['browser','وب',Globe2],['mail','ایمیل',Mail]]
const strategies=[['auto','خودکار'],['single','یک روش'],['multi','چند روش']]
const codeStrategies=[...strategies,['selective','بازبین انتخابی']]
export const worldIntros={
  auto:'بسته به کار و نتیجهٔ بررسی، روش مناسب رو انتخاب می‌کنم.',
  selective:'دو راه رو با ورودی‌های یکسان می‌سنجم و در صورت نیاز بازبینی می‌کنم.',
  single:'این بار فقط یک روش رو امتحان می‌کنم.',
  multi:'چند روش رو امتحان می‌کنم و نتیجه‌ها رو می‌سنجم.'
}
export function worldDefaults(kind='code',strategy='auto'){
  if(kind!=='code'&&strategy==='selective')strategy='auto'
  return {kind,strategy,files:{},urls:'',query:'',draftTo:'',days:1,quick:false,antigravity:false,reading:false}
}

function parseBrowserUrls(raw){
  const urls=(raw||'').split(/\r?\n/).map(line=>line.trim()).filter(Boolean)
  if(!urls.length||urls.length>4)throw Error('بین یک تا چهار لینک وارد کن، هر لینک در یک سطر.')
  if(urls.some(link=>{
    try{
      const url=new URL(link)
      return link.length>2048||!/^https:\/\/\S+$/i.test(link)||!!url.username||!!url.password
    }catch{return true}
  }))throw Error('لینک‌های عمومی با https:// وارد کن، هر لینک در یک سطر.')
  if(new Set(urls).size!==urls.length)throw Error('لینک تکراری رو حذف کن.')
  return urls
}
const bytes=value=>new TextEncoder().encode(JSON.stringify(value)).length
const codeExtension=/\.(?:[cm]?js|py)$/
const nodeTest=/\.(?:test|spec)\.[cm]?js$/
const pythonTest=/(?:^|\/)test_[^/]+\.py$|_test\.py$/
const pathOf=file=>file.webkitRelativePath?file.webkitRelativePath.split('/').slice(1).join('/'):file.name
const codeTypes='.js,.mjs,.cjs,.py,.json,.txt,.csv,.md'
const sizeError='حجم کدها و نام فایل‌ها با هم باید حداکثر ۵۰ هزار بایت باشه.'
async function readFiles(files,added){
  const names=new Set(Object.keys(files).map(name=>name.toLowerCase()))
  if(names.size+added.length>40)throw Error('هر پروژه می‌تونه تا ۴۰ فایل داشته باشه.')
  if(added.reduce((sum,file)=>sum+file.size,0)>50000)throw Error(sizeError)
  const next={...files}
  for(const file of added){
    const path=pathOf(file),parts=path.split('/')
    if(!codeTypes.split(',').some(ext=>path.endsWith(ext)))throw Error('فقط کد، آزمون و فایل‌های جانبی JSON، TXT، CSV یا MD رو انتخاب کن.')
    if(path.length>180||parts.length>6||parts.some(part=>!/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,89}$/.test(part)
      ||part.endsWith('.')||part.includes('..')||/^(?:__proto__|prototype|constructor|node_modules|__pycache__)$/i.test(part)))
      throw Error('نام فایل یا پوشه پذیرفته نشد. از حروف انگلیسی، عدد، نقطه و خط تیره استفاده کن.')
    if(names.has(path.toLowerCase()))throw Error('این نام تکراریه. اول فایل قبلی رو حذف کن.')
    names.add(path.toLowerCase())
    try{
      next[path]=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(await file.arrayBuffer())
      if(next[path].includes('\0'))throw Error()
    }catch{throw Error('فایل خوانده نشد. فایل متنی با کدگذاری UTF-8 رو انتخاب کن.')}
  }
  if(bytes(next)>50000)throw Error(sizeError)
  return next
}

// Only the selected domain may contribute inputs. A retry starts with a
// clean selection and always asks for approval again.
export function workflowFor(config,goal,gmail,antigravityReview){
  const {kind,strategy,files,reading,query,draftTo,quick,days}=config
  const base=strategy==='auto'||strategy==='selective'?{kind,strategy}:{kind,parallel:strategy==='multi'}
  if(goal.trim().length>3500)throw Error('درخواست رو به ۳٬۵۰۰ نویسه یا کمتر برسون.')
  if(config.simple||config.lockedGoal){
    if(reading)throw Error('فایل‌ها هنوز در حال آماده‌سازی هستن.')
    const upgrading=config.lockedGoal&&config.evolveMode==='upgrade'
    if(config.lockedGoal&&!upgrading&&config.lockedGoal!==goal)
      throw Error('برای تغییر دستور، گزینهٔ ارتقای مهارت یا ساخت مهارت تازه رو انتخاب کن.')
    if(Array.isArray(config.visualExamples)&&config.visualExamples.some(ex=>ex.invalid))
      throw Error('ساختار JSON یکی از خروجی‌های نمونه معتبر نیست. اون رو اصلاح کن.')
    const skillField=upgrading?{evolve:config.skill,mode:'upgrade'}:
      (config.lockedGoal&&config.evolveMode==='ignore_extra')?{evolve:config.skill,mode:'ignore_extra'}:config.skill
    if(kind==='browser'){
      const urls=parseBrowserUrls(config.urls)
      return {kind:'browser',strategy:'selective',quick:false,skill:skillField,urls,
        ...((config.simple||upgrading)?{files:exampleFiles(config.examples,'','browser')}:{})}
    }
    if(kind==='mail'){
      if(!gmail?.connected||!gmail.read)throw Error('اول جیمیل رو با اجازهٔ خواندن وصل کن.')
      if(!query?.trim())throw Error('عبارت جست‌وجو در جیمیل رو وارد کن.')
      return {kind:'mail',strategy:'selective',quick:false,skill:skillField,query:query.trim(),
        ...((config.simple||upgrading)?{files:exampleFiles(config.examples,'','mail')}:{})}
    }
    if(!config.data)throw Error('فایل داده (CSV یا JSON) رو انتخاب کن.')
    const inputFormat=config.inputFormat==='csv'?'csv':'json'
    const dataFile=inputFormat==='csv'?'input.csv':'input.json'
    return {kind:'code',strategy:'selective',quick:false,skill:skillField,
      files:(config.simple||upgrading)?exampleFiles(config.examples,config.data,inputFormat):{[dataFile]:config.data}}
  }
  if(kind==='code'){
    if(reading)throw Error('فایل‌ها هنوز در حال آماده‌سازی هستن.')
    const sources=Object.keys(files).filter(name=>codeExtension.test(name))
    const python=sources.some(name=>name.endsWith('.py'))
    if(python&&sources.some(name=>!name.endsWith('.py')))throw Error('هر بار یک پروژهٔ پایتون یا Node.js انتخاب کن.')
    const test=python?pythonTest:nodeTest
    if(!sources.some(name=>test.test(name))||!sources.some(name=>!test.test(name)&&!/(?:^|\/)(?:tests?|__tests__)\//i.test(name)))throw Error('هم فایل کد و هم فایل آزمون رو انتخاب کن.')
    if(sources.some(name=>test.test(name)&&!files[name].trim()))throw Error('فایل آزمون خالیه. آزمون‌هایی رو که باید بگذرونم اضافه کن.')
    if(strategy==='auto'&&antigravityReview===true&&config.antigravity===true)
      return {...base,files,antigravity:true,quick:false}
    if(config.skill==='learn'&&strategy==='selective'){
      if(!files['input.json']&&!files['input.csv'])throw Error('فایل input.json یا input.csv رو هم اضافه کن.')
      return {...base,files,quick:false,skill:'learn'}
    }
    return {...base,files,quick}
  }
  if(kind==='browser'){
    const urls=parseBrowserUrls(config.urls)
    return {...base,urls,days,quick}
  }
  if(!gmail?.connected||!gmail.read)throw Error('اول جیمیل رو با اجازهٔ خواندن وصل کن.')
  if(!query.trim())throw Error('عبارت جست‌وجو در جیمیل رو وارد کن.')
  const to=days===1?draftTo.trim():''
  if(to&&!gmail.drafts)throw Error('برای ساخت پیش‌نویس به اجازهٔ ذخیره در جیمیل نیاز دارم.')
  if(to&&!/^[^\s<>,;@]+@[^\s<>,;@]+\.[^\s<>,;@]+$/.test(to))throw Error('نشانی ایمیل یک گیرنده رو وارد کن.')
  return {...base,query:query.trim(),days,...(to?{draftTo:to}:{})}
}

function Choices({title,value,options,choose}){
  return <div className="worldChoices" role="group" aria-label={title}>
    {options.map(([key,label,Icon])=><button type="button" key={String(key)} aria-pressed={key===value} onClick={()=>choose(key)}>
      {Icon&&<Icon size={16} aria-hidden/>}{label}
    </button>)}
  </div>
}

export function WorldForm({config,setConfig,busy,gmail,billing,careful,onServer,api,bot,draft,setDraft,antigravityReview,connect,close}){
  const picker=useRef(),folder=useRef(),alert=useRef()
  const {kind,strategy,files,urls,query,draftTo,days,quick,reading,error}=config
  const patch=changes=>setConfig(prev=>({...prev,error:'',quick:false,...changes}))
  useEffect(()=>{if(error)alert.current?.scrollIntoView({block:'nearest'})},[error])
  const mail=kind==='mail',code=kind==='code'
  const autoCode=code&&strategy==='auto'
  const offerReview=autoCode&&antigravityReview===true
  const review=offerReview&&config.antigravity===true
  const connected=gmail?.connected&&gmail.read
  async function add(event){
    const input=event.currentTarget,added=Array.from(input.files)
    input.value=''
    if(!added.length)return
    patch({reading:true})
    try{
      const next=await readFiles(files,added)
      if(input.isConnected)patch({files:next,reading:false})
    }catch(e){if(input.isConnected)patch({reading:false,error:e.message})}
  }
  if(config.simple||config.lockedGoal)return <SkillForm {...{config,setConfig,close,busy,api,bot,draft,setDraft,careful,onServer,gmail,connect}}/>
  return <fieldset className="worldForm"  aria-label={worldTitle} disabled={busy}>
    <div className="worldTop">
      <Choices title="نوع کار" value={kind} options={domains} choose={key=>{if(key!==kind)setConfig(worldDefaults(key,strategy))}}/>
      <Choices title="روش انجام" value={strategy} options={code?codeStrategies:strategies} choose={value=>{if(value!==strategy)patch({strategy:value,antigravity:false,skill:undefined})}}/>
      <button type="button" className="icon" aria-label="خروج از مقایسهٔ روش‌ها" onClick={close}><X size={17}/></button>
    </div>
    {strategy==='selective'&&<small role="status">
      دو راه‌حل رو هم‌زمان امتحان می‌کنم. اگر جواب‌ها فرق کنن یا یکی از راه‌ها کافی نباشه، نتیجه رو جدا بررسی می‌کنم.
      {billing==='shared'&&' حداکثر یک بار از مدل قوی‌تر کمک می‌گیرم.'}
      <span className="worldChecksHint">اسم تابع و رفتارش رو بنویس. اگر کد فعلی آزمون‌ها رو بگذرونه، مستقیم بررسیش می‌کنم. سقف این کار ۹ درخواست به مدله. دو درخواست آخر فقط برای حل اختلافن.</span>
    </small>}
    {strategy==='auto'&&<small role="status">
      {billing==='shared'?
        <>{careful&&'حتی با «بررسی دقیق»، '}با مدل معمولی شروع می‌کنم. اگر لازم باشه چند روش رو مقایسه می‌کنم یا از مدل قوی‌تر کمک می‌گیرم.{mail&&' سقف هزینهٔ کل ۰٫۱۵ دلاره.'}</>:
        'با همین مدل، یک یا چند روش رو امتحان می‌کنم. انتخاب خودکار مدل قوی‌تر فقط با اعتبار مشترک ممکنه.'}
      {code&&<span className="worldChecksHint">اسم تابع و رفتار مورد انتظارش رو بنویس. جدا از آزمون‌های تو، ورودی‌های تازه رو هم امتحان می‌کنم. اگه نتیجه روشن نباشه، کدی تحویل نمی‌دم.</span>}
    </small>}
    {code?<div className="worldCode">
      <input hidden ref={picker} type="file" multiple accept={codeTypes} aria-label="انتخاب فایل‌های پروژه" onChange={add}/>
      <input hidden ref={folder} type="file" multiple webkitdirectory="" aria-label="انتخاب پوشهٔ پروژه" onChange={add}/>
      <div className="worldFiles">
        <button type="button" disabled={reading} onClick={()=>picker.current.click()}><Paperclip size={15}/>کد و آزمون‌ها</button>
        <button type="button" disabled={reading} onClick={()=>folder.current.click()}><FolderOpen size={15}/>پوشه</button>
        {reading?<small role="status">دارم فایل‌ها رو می‌خونم…</small>:Object.keys(files).length>0&&<small>{Object.keys(files).length.toLocaleString('fa-IR')} فایل</small>}
        {Object.keys(files).map(name=><button type="button" key={name} disabled={reading} aria-label={'حذف '+name} onClick={()=>{
          const next={...files};delete next[name];patch({files:next})
        }}><bdi dir="ltr">{name}</bdi><X size={13} aria-hidden/></button>)}
      </div>
      <small>کد پایتون با <bdi dir="ltr">test_*.py</bdi> یا Node.js با <bdi dir="ltr">*.test.js</bdi> رو انتخاب کن. تا ۴۰ فایل و ۵۰ هزار بایت، بدون رمز و کلید خصوصی.</small>
    </div>:<>
      {mail?<div className="worldMail">
        <label>جست‌وجو در جیمیل<input dir="auto" placeholder="from:example.org" value={query} maxLength={500}
          onChange={e=>patch({query:e.target.value})}/></label>
        {days===1&&<label>گیرندهٔ پیش‌نویس (اختیاری)<input dir="ltr" type="email" placeholder="name@example.org" maxLength={240}
          value={draftTo} onChange={e=>patch({draftTo:e.target.value})}/></label>}
      </div>:<label>۱ تا ۴ لینک عمومی، هر کدوم در یک سطر
        <textarea dir="ltr" rows={2} placeholder="https://…" spellCheck={false} aria-label="لینک‌های عمومی"
          value={urls} onChange={e=>patch({urls:e.target.value})}/>
      </label>}
      <div className="worldSchedule">
        {billing&&<label>زمان بررسی<select value={days} onChange={e=>patch({days:Number(e.target.value),draftTo:''})}>
          <option value="1">فقط همین بار</option><option value="2">روزی یک بار تا ۲ روز</option><option value="3">روزی یک بار تا ۳ روز</option>
        </select></label>}
        {days>1&&<small>از فردا فقط وقتی متن عوض بشه گزارش تازه می‌سازم.</small>}
        {mail&&(!connected||(!gmail.drafts&&draftTo.trim()))&&<button type="button" onClick={connect}>اتصال جیمیل</button>}
        {days===1&&!draftTo.trim()&&<button type="button" onClick={()=>patch({simple:true,strategy:'selective',skill:'learn',inputFormat:kind})}>
          <Sparkles size={14}/>تبدیل به مهارت اجرایی صفر‌دلاری
        </button>}
      </div>
    </>}
    {code&&strategy==='selective'&&<label className="worldQuick"><input type="checkbox" checked={config.skill==='learn'}
      onChange={e=>patch({skill:e.target.checked?'learn':undefined})}/>ساخت مهارت اجرایی با فایل input.json</label>}
    {config.skill==='learn'&&<small>نام تابع تک‌ورودی مثل report(input) و قواعد رو در پیام بنویس. فایل input.json یا input.csv جدا از کد و آزمون‌ها می‌مونه.</small>}
    {offerReview&&<div className="worldReview">
      <label className="worldQuick"><input type="checkbox" checked={review} aria-describedby="antigravityHint"
        onChange={e=>patch({antigravity:e.target.checked})}/>
        برای پروژه‌های سخت از حساب شخصی Antigravity هم کمک بگیر
      </label>
      <small id="antigravityHint">در صورت نیاز، برای یک راه‌حل مستقل درخواست و کد قابل ویرایش رو به گوگل می‌فرستم. فایل‌های آزمون رو نمی‌فرستم. ممکنه از سهمیهٔ حسابت کم بشه.</small>
    </div>}
    {config.skill==='learn'?<small id="worldHint">قبل از شروع، هزینه رو تأیید کن.</small>:mail?<small id="worldHint">{connected?'حداکثر ۵ ایمیل آخر رو بررسی می‌کنم.':'اجازهٔ خواندن جیمیل لازمه.'} {days===1&&'ذخیرهٔ پیش‌نویس با تأیید جداگانهٔ توست.'} ایمیلی ارسال نمی‌شه.</small>:billing?
      <label id="worldHint" className="worldQuick"><input type="checkbox" checked={!review&&quick} disabled={review} onChange={e=>patch({quick:e.target.checked})}/>
        <span>{review?'قبل از شروع تأییدت لازمه.':<>با ارسال پیام، {code?'کد و فایل‌های جانبی':'متن صفحه‌ها'} رو به مدل بده و شروع کن.</>}
          {autoCode&&' ممکنه تا ۹ درخواست به مدل بفرستم.'} {billing==='shared'?(review?'سقف اعتبار مشترک ۰٫۱۵ دلاره.':'سقف هزینهٔ کل ۰٫۱۵ دلاره.'):'از مدل روی سرور استفاده کن.'}
        </span>
      </label>:<small id="worldHint">{autoCode&&'ممکنه تا ۹ درخواست به مدل بفرستم. '}هزینه با حساب شخصی مدلت محاسبه می‌شه.</small>}
    {!billing&&!code&&<small>بررسی روزانه با مدل مشترک یا مدل سرور در دسترسه.</small>}
    {error&&<span ref={alert} role="alert" className="danger">{error}</span>}
  </fieldset>
}
