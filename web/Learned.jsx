import React,{useEffect,useRef,useState} from 'react'
import {AlertTriangle,CalendarClock,CheckCircle2,Code2,FileSpreadsheet,Globe2,Mail,Paperclip,Play,Plus,RefreshCw,Sparkles,Trash2,X} from 'lucide-react'
import {exactJSON} from '../api/parallel-json.mjs'
import {
  CSV_MAX_BYTES,
  JSON_MAX_BYTES,
  parseSkillCsv,
  parseSkillJson,
  extractSchemaSummary,
  diagnoseSchemaCompatibility,
  summarizeSkillData,
} from '../api/skill-data.mjs'
import {schemaForSourceKind} from '../api/source-skill.mjs'

export const skillBoilerplate='\nتابع report(input) را برای همهٔ ورودی‌ها پیاده کن. فقط از آرگومان تابع استفاده کن.'
export const stripSkillBoilerplate=text=>typeof text==='string'?text.replace(/\nتابع report\(input\) را برای همهٔ ورودی‌ها پیاده کن\. فقط از آرگومان تابع استفاده کن\.?$/u,'').trim():''

// Turn reviewed examples into literal public assertions. No source from
// either JSON field is interpolated as JavaScript expressions.
export function exampleFiles(raw,data,inputFormat='json'){
  let rows
  try{rows=exactJSON(raw)}catch{}
  if(!Array.isArray(rows)||rows.length<2||rows.length>12||
    rows.some(r=>!Array.isArray(r)||r.length!==2||!r[0]||typeof r[0]!=='object')||
    new Set(rows.map(r=>JSON.stringify(r[0]))).size!==rows.length)
    throw Error('۲ تا ۱۲ نمونهٔ متفاوت انتخاب یا تولید کن. هر نمونه باید ورودی و جواب درستش رو داشته باشه.')
  const literal=value=>'JSON.parse('+JSON.stringify(JSON.stringify(value))+')'
  const base={
    'report.mjs':'export function report(input) { return null }\n',
    'report.test.mjs':"import test from 'node:test'\nimport assert from 'node:assert/strict'\nimport {report} from './report.mjs'\n"+
      rows.map(([x,y],i)=>"test('example "+i+"',()=>assert.deepEqual(report("+literal(x)+"),"+literal(y)+"))").join('\n')
  }
  if(inputFormat==='browser'||inputFormat==='mail')return base
  const dataFile=inputFormat==='csv'?'input.csv':'input.json'
  return {[dataFile]:data,...base}
}

const summarizeFile=summarizeSkillData

function InputPreview({value}){
  if(value&&typeof value==='object'&&!Array.isArray(value)){
    if(Array.isArray(value.columns)&&Array.isArray(value.rows)&&value.columns.length<=8){
      return <div className="skillTableWrap"><table className="skillMiniTable">
        <thead><tr>{value.columns.map(col=><th key={col}>{col}</th>)}</tr></thead>
        <tbody>{value.rows.slice(0,5).map((r,i)=><tr key={i}>{value.columns.map(col=><td key={col}>{r?.[col]===null||r?.[col]===undefined?'—':String(r[col])}</td>)}</tr>)}</tbody>
      </table></div>
    }
    if(value.kind==='browser'&&Array.isArray(value.pages)){
      return <div className="stack" style={{gap:4}}>{value.pages.slice(0,3).map((p,i)=><div key={i} className="skillCodePreview" dir="auto">
        <strong>{p.title||p.url}</strong>{'\n'}{(p.lines||[]).slice(0,4).join('\n')}
      </div>)}</div>
    }
    if(value.kind==='mail'&&Array.isArray(value.messages)){
      return <div className="stack" style={{gap:4}}>{value.messages.slice(0,3).map((m,i)=><div key={i} className="skillCodePreview" dir="auto">
        <strong>{m.subject||'بدون عنوان'}</strong> · <small>{m.from}</small>{'\n'}{(m.lines||[]).slice(0,4).join('\n')}
      </div>)}</div>
    }
  }
  return <pre className="skillCodePreview" dir="ltr">{JSON.stringify(value,null,2)}</pre>
}

const sourceModes=[
  ['code','فایل CSV / JSON',FileSpreadsheet],
  ['browser','صفحهٔ وب',Globe2],
  ['mail','جیمیل',Mail],
]
const badgeLabels={csv:'CSV',browser:'وب',mail:'جیمیل'}

export function LearnedLibrary({api,bot,busy,revise,learn,scheduleSkill,notify}){
  const [items,setItems]=useState([]),[forget,setForget]=useState('')
  useEffect(()=>{
    let live=true
    api('/api/learned?bot='+encodeURIComponent(bot)).then(r=>{if(live)setItems(r.items||[])}).catch(()=>{})
    return()=>{live=false}
  },[bot,api])
  async function remove(id){
    if(forget!==id)return setForget(id)
    try{
      await api('/api/project/remember',{turn:id,enabled:false})
      setItems(rows=>rows.filter(r=>r.id!==id))
      notify('اجرای دوباره غیرفعال شد. گزارش در گفت‌وگو موند.')
    }catch(e){notify(e.message)}
  }
  return <section className="stack">
    <strong>مهارت‌های اجرایی (بدون هزینه در تکرار)</strong>
    <small>یک بار برای فایل CSV/JSON، صفحهٔ وب یا جست‌وجوی جیمیل قاعده بده تا برنامه و آزمون بسازم. دفعات بعد در محیط آفلاین Forge بدون هزینهٔ مدل اجراش می‌کنم.</small>
    <button className="line" disabled={busy} onClick={learn}><Plus size={16}/>ساخت مهارت با مثال</button>
    {items.map(row=>{
      const cleanTitle=stripSkillBoilerplate(row.input)
      const badge=badgeLabels[row.inputFormat]
      return <div key={row.id} className="row">
        <button className="line fill" disabled={busy} onClick={()=>revise({
          ...row,
          project:{world:{
            kind:row.sourceKind||'code',
            skill:'ready',
            skillSchema:row.schema,
            skillRevision:row.revision||1,
            skillUrls:row.urls,
            skillQuery:row.query
          }}
        })}><Play size={16}/><span className="fill">{cleanTitle.slice(0,64)}</span>
          {badge&&<small className="skillBadge">{badge}</small>}
          {row.revision>1&&<small className="skillBadge">نسخهٔ {row.revision.toLocaleString('fa-IR')}</small>}
        </button>
        {scheduleSkill&&['browser','mail'].includes(row.sourceKind)&&<button
          type="button"
          disabled={busy}
          title="پایش خودکار روزانه/هفتگی بدون هزینهٔ مدل (۰ دلار) + اعلان تلگرام"
          aria-label="زمان‌بندی پایش خودکار صفر‌دلاری"
          onClick={()=>scheduleSkill(row)}
        ><CalendarClock size={15}/></button>}
        <button disabled={busy} onClick={()=>remove(row.id)} aria-label={forget===row.id?'تأیید حذف':'حذف مهارت اجرایی'}>{forget===row.id?'حذف شود؟':<Trash2 size={15}/>}</button>
      </div>
    })}
  </section>
}

export function SkillForm({config,setConfig,close,busy,api,bot,draft='',setDraft,careful,onServer,gmail,connect}){
  const picker=useRef()
  const autoDraftedNonce=useRef(0)
  const [drafting,setDrafting]=useState(false)
  const [rawMode,setRawMode]=useState(false)
  const kind=config.kind||'code'
  const isFile=kind==='code',isBrowser=kind==='browser',isMail=kind==='mail'
  const replay=!!config.lockedGoal
  const upgrading=replay&&config.evolveMode==='upgrade'
  const needsExamples=!replay||upgrading
  const gmailReady=gmail?.connected&&gmail.read
  const patch=x=>setConfig(prev=>({...prev,error:'',...x}))

  function chooseSourceKind(nextKind){
    if(nextKind===kind||replay)return
    patch({
      kind:nextKind,
      file:'',
      data:'',
      summary:'',
      inputFormat:nextKind==='code'?'json':nextKind,
      inputSchema:schemaForSourceKind(nextKind),
      visualExamples:null,
      examples:'',
      compatibility:null,
      evolveMode:undefined,
    })
  }

  function switchEvolveMode(mode){
    if(mode==='upgrade'){
      if(setDraft&&draft===config.lockedGoal)setDraft(stripSkillBoilerplate(config.lockedGoal))
      patch({
        evolveMode:'upgrade',
        ...(kind!=='code'?{inputFormat:kind,inputSchema:schemaForSourceKind(kind)}:{})
      })
    }else{
      if(setDraft&&config.lockedGoal)setDraft(config.lockedGoal)
      patch({evolveMode:mode})
    }
  }

  async function upload(event){
    const target=event.currentTarget,f=target.files[0]
    target.value=''
    if(!f)return
    const isCsv=/\.csv$/i.test(f.name)
    patch({file:'',data:'',summary:'',inputSchema:null,compatibility:null,evolveMode:undefined,reading:true})
    try{
      const maxBytes=isCsv?CSV_MAX_BYTES:JSON_MAX_BYTES
      if(f.size>maxBytes)throw Error(isCsv?'حجم فایل CSV باید حداکثر ۱۲۰ هزار بایت باشه.':'حجم فایل JSON باید حداکثر ۳۰ هزار بایت باشه.')
      const text=new TextDecoder('utf-8',{fatal:true}).decode(await f.arrayBuffer())
      const parsed=isCsv?parseSkillCsv(text):parseSkillJson(text)
      const inputFormat=isCsv?'csv':'json'
      const inputSchema=extractSchemaSummary(parsed)
      const summary=summarizeFile(parsed,inputFormat)
      let compatibility=null,evolveMode=undefined
      if(replay&&config.oldSchema){
        compatibility=diagnoseSchemaCompatibility(config.oldSchema,inputSchema)
        if(compatibility.status==='superset'){
          evolveMode='ignore_extra'
          if(setDraft)setDraft(config.lockedGoal)
        }else if(compatibility.status==='incompatible'){
          evolveMode='upgrade'
          if(setDraft)setDraft(stripSkillBoilerplate(config.lockedGoal))
        }else if(setDraft){
          setDraft(config.lockedGoal)
        }
      }
      if(target.isConnected)patch({file:f.name,data:text,inputFormat,inputSchema,summary,compatibility,evolveMode,reading:false})
    }catch(e){
      if(target.isConnected)patch({reading:false,error:e?.message||'یک فایل CSV یا JSON معتبر انتخاب کن.'})
    }
  }

  async function generateExamples(){
    if(!api||!bot)return
    const activeSchema=isFile?config.inputSchema:schemaForSourceKind(kind)
    const activeFormat=isFile?(config.inputFormat||'json'):kind
    if(!activeSchema)return patch({error:'اول فایل داده (CSV یا JSON) رو انتخاب کن تا ستون‌ها و ساختار رو بشناسم.'})
    const cleanGoal=stripSkillBoilerplate(draft)
    if(cleanGoal.length<4)return patch({error:'اول قاعدهٔ استخراج یا محاسبه رو در کادر پیام پایین بنویس، بعد پیشنهاد خودکار مثال رو بزن.'})
    setDrafting(true)
    patch({error:''})
    try{
      const res=await api('/api/learned/examples',{
        bot,goal:cleanGoal,schema:activeSchema,inputFormat:activeFormat,careful,onServer
      })
      const items=(res.examples||[]).map(ex=>({...ex,expectedText:JSON.stringify(ex.expected,null,2)}))
      const pairs=items.map(ex=>[ex.input,ex.expected])
      setRawMode(false)
      patch({visualExamples:items,examples:JSON.stringify(pairs),inputFormat:activeFormat,inputSchema:activeSchema})
    }catch(e){
      patch({error:e.message})
    }finally{
      setDrafting(false)
    }
  }

  useEffect(()=>{
    if(!config.autoDraftNonce||autoDraftedNonce.current===config.autoDraftNonce)return
    const activeSchema=isFile?config.inputSchema:schemaForSourceKind(kind)
    const cleanGoal=stripSkillBoilerplate(draft)
    if(!activeSchema||cleanGoal.length<4||config.examples||drafting)return
    autoDraftedNonce.current=config.autoDraftNonce
    generateExamples()
  },[config.autoDraftNonce,config.inputSchema,config.examples,draft,drafting,isFile,kind])

  function updateVisualExpected(index,expectedText){
    const next=(config.visualExamples||[]).map((item,i)=>{
      if(i!==index)return item
      try{
        const parsed=exactJSON(expectedText)
        return {...item,expectedText,expected:parsed,invalid:false}
      }catch{
        return {...item,expectedText,invalid:true}
      }
    })
    const allValid=next.every(item=>!item.invalid)
    patch({
      visualExamples:next,
      ...(allValid?{examples:JSON.stringify(next.map(item=>[item.input,item.expected]))}:{})
    })
  }

  function removeVisualExample(index){
    const next=(config.visualExamples||[]).filter((_,i)=>i!==index)
    patch({visualExamples:next,examples:JSON.stringify(next.map(item=>[item.input,item.expected]))})
  }

  const visual=Array.isArray(config.visualExamples)&&config.visualExamples.length>0
  const compat=config.compatibility

  return <fieldset disabled={busy||drafting} className="worldForm" aria-label="مهارت اجرایی">
    <div className="worldTop">
      <strong>{upgrading?'ارتقای مهارت به قالب جدید':replay?'تکرار مهارت بدون هزینهٔ مدل':'ساخت مهارت اجرایی'}</strong>
      {!replay&&<div className="worldChoices" role="group" aria-label="منبع مهارت اجرایی">
        {sourceModes.map(([key,label,Icon])=><button type="button" key={key} aria-pressed={kind===key} onClick={()=>chooseSourceKind(key)}>
          <Icon size={15} aria-hidden/>{label}
        </button>)}
      </div>}
      {replay&&!isFile&&<small className="skillBadge">{isBrowser?'صفحهٔ وب':'جیمیل'}</small>}
      {replay&&config.skillRevision>1&&<small className="skillBadge">نسخهٔ {config.skillRevision.toLocaleString('fa-IR')}</small>}
      <button className="icon" type="button" onClick={close} aria-label="خروج از مهارت اجرایی"><X size={17}/></button>
    </div>

    {isFile&&<div className="worldFiles">
      <input ref={picker} type="file" accept=".json,.csv" hidden aria-label="فایل دادهٔ مهارت" onChange={upload}/>
      <button type="button" disabled={config.reading} onClick={()=>picker.current.click()}>
        <Paperclip size={15}/>{config.file?'تغییر فایل داده':'انتخاب فایل CSV یا JSON'}
      </button>
      <small dir="auto">{config.reading?'در حال بررسی ساختار فایل…':config.file||'فایل CSV یا JSON'}</small>
      {config.summary&&<small className="skillSummary">{config.summary}</small>}
    </div>}

    {isBrowser&&<label>۱ تا ۴ نشانی عمومی HTTPS (هر لینک در یک سطر)
      <textarea dir="ltr" rows={2} placeholder="https://example.org/prices" spellCheck={false}
        aria-label="لینک‌های عمومی" value={config.urls||''} onChange={e=>patch({urls:e.target.value})}/>
    </label>}

    {isMail&&<div className="worldMail">
      <label>عبارت جست‌وجو در جیمیل (حداکثر ۵ ایمیل اول بررسی می‌شود)
        <input dir="auto" placeholder="from:billing@example.org یا subject:فاکتور" aria-label="جست‌وجو در جیمیل"
          maxLength={500} value={config.query||''} onChange={e=>patch({query:e.target.value})}/>
      </label>
      {!gmailReady&&connect&&<button type="button" onClick={connect}>اتصال جیمیل</button>}
    </div>}

    {replay&&!isFile&&<div className="worldFiles">
      <small className="fill">{upgrading?'قالب صفحه یا ایمیل عوض شده؟ قاعده و نمونه‌ها رو به‌روز کن تا نسخهٔ جدید بسازم.':'با همین نشانی/جست‌وجو یا مقدار جدید، بدون هیچ درخواستی به مدل در Forge اجرا می‌شه.'}</small>
      <button type="button" aria-pressed={upgrading} onClick={()=>switchEvolveMode(upgrading?undefined:'upgrade')}>
        <RefreshCw size={14}/>{upgrading?'بازگشت به اجرای بدون هزینه':'ارتقای مهارت برای قالب جدید'}
      </button>
    </div>}

    {replay&&isFile&&compat?.status==='exact'&&<div className="skillCompat ok" role="status">
      <CheckCircle2 size={15}/><span>ساختار فایل کاملاً منطبق است · اجرای فوری بدون درخواست به مدل</span>
    </div>}

    {replay&&isFile&&compat&&compat.status!=='exact'&&<div className="skillCompat warn" role="status">
      <div className="skillCompatHead"><AlertTriangle size={15}/><strong>تغییر ساختار داده شناسایی شد</strong></div>
      <small>{compat.diffs.join(' · ')}</small>
      <div className="skillCompatActions">
        {compat.status==='superset'&&<button type="button" aria-pressed={config.evolveMode==='ignore_extra'}
          onClick={()=>switchEvolveMode('ignore_extra')}>
          اجرای بدون هزینه (نادیده گرفتن ستون‌های جدید)
        </button>}
        <button type="button" aria-pressed={config.evolveMode==='upgrade'}
          onClick={()=>switchEvolveMode('upgrade')}>
          <RefreshCw size={14}/>ارتقای مهارت به نسخهٔ جدید
        </button>
      </div>
    </div>}

    {needsExamples&&<div className="skillExamplesBlock">
      <div className="worldFiles">
        {api&&<button type="button" className="skillDraftBtn" disabled={drafting} onClick={generateExamples}>
          <Sparkles size={15}/>{drafting?'در حال ساخت مثال‌های آزمون…':visual?'ساخت دوبارهٔ مثال‌ها':'پیشنهاد خودکار مثال‌های آزمون'}
        </button>}
        <button type="button" onClick={()=>setRawMode(v=>!v)}>
          <Code2 size={14}/>{rawMode||!visual?'بستن JSON خام':'ویرایش JSON خام'}
        </button>
      </div>

      {visual&&!rawMode?<div className="skillCards">
        <small>خروجی مورد انتظار هر نمونه را چشمی بررسی کن و اگر لازم بود عدد یا متن آن را اصلاح کن:</small>
        {config.visualExamples.map((ex,idx)=><div key={idx} className="skillCard">
          <div className="skillCardTop">
            <strong>نمونهٔ {(idx+1).toLocaleString('fa-IR')} · {ex.note}</strong>
            {config.visualExamples.length>2&&<button type="button" className="icon" aria-label={'حذف نمونهٔ '+(idx+1)} onClick={()=>removeVisualExample(idx)}><X size={14}/></button>}
          </div>
          <small>ورودی نمونه:</small>
          <InputPreview value={ex.input}/>
          <label className="skillExpectedLabel">خروجی مورد انتظار:
            <textarea dir="ltr" rows={2} value={ex.expectedText} onChange={e=>updateVisualExpected(idx,e.target.value)}/>
          </label>
          {ex.invalid&&<small className="danger" role="alert">ساختار JSON این خروجی معتبر نیست.</small>}
        </div>)}
      </div>:<>
        <small>قاعده را در کادر پیام بنویس؛ می‌توانی دکمهٔ «پیشنهاد خودکار مثال‌های آزمون» را بزنی یا دو تا دوازده جفت ورودی و جواب درست را اینجا وارد کنی:</small>
        <textarea dir="ltr" aria-label="مثال‌های درست" rows={2} placeholder="[[[2,2,3],5], [[1,4,1],5]]" value={config.examples||''}
          onChange={e=>patch({examples:e.target.value,visualExamples:null})} maxLength={10000}/>
      </>}
    </div>}

    <small id="worldHint">
      {replay&&!upgrading?
        (isMail?'ایمیل‌های جدید فقط در محیط آفلاین Forge پردازش می‌شن؛ هیچ متنی برای مدل ارسال نمی‌شه و هزینه‌ای نداره.':
         isBrowser?'صفحه‌های جدید خوانده می‌شن و بدون درخواست به مدل در Forge پردازش می‌شن.':
         config.evolveMode==='ignore_extra'?'ستون‌های اضافه نادیده گرفته می‌شن و برنامهٔ قبلی بدون هزینهٔ مدل اجرا می‌شه.':'همون برنامه و آزمون‌ها روی دادهٔ تازه اجرا می‌شن. هزینهٔ مدل نداره.'):
        isMail?'برنامه فقط از روی مثال‌های تمرینی بالا ساخته می‌شه؛ متن ایمیل‌های واقعی جیمیل هرگز برای مدل ارسال نمی‌شه و فقط در Forge آفلاین اجرا می‌شه.':
        isBrowser?'برنامه از روی مثال‌های تمرینی بالا ساخته می‌شه و روی متن صفحه‌های وب در Forge آفلاین اجرا می‌شه.':
        'محتوای فایل داده برای مدل ارسال نمی‌شه؛ فقط نام ستون‌ها و نوع داده‌ها بررسی می‌شه. اگر خروجی جدولی باشه هم JSON و هم فایل CSV قابل دانلود تحویل می‌دم.'}
    </small>
    {config.error&&<span role="alert" className="danger">{errorText(config.error)}</span>}
  </fieldset>
}

const errorText=e=>typeof e==='string'?e:'خطایی رخ داد.'
