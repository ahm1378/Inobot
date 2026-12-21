import React, { useEffect, useState } from 'react'
import { Building2, Folder, MapPin, Pencil, Plus, Search, ShieldCheck, Tag, Trash2, UserRound, X } from 'lucide-react'
import './memory.css'

const kinds = {
  person: ['شخص', UserRound], organization: ['سازمان', Building2], project: ['پروژه', Folder],
  place: ['مکان', MapPin], topic: ['موضوع', Tag],
}
const categories = {
  fact: 'یادداشت عمومی',
  standing_rule: 'قانون دائمی',
  preference: 'ترجیح شخصی',
  decision: 'تصمیم ثبت‌شده',
  commitment: 'تعهد و وعده',
  habit: 'عادت کاری',
  project: 'پروژه',
  person: 'شخص',
  deadline: 'ضرب‌الاجل',
}
const example = { subject: 'من', subjectType: 'person', predicate: 'همکار', object: 'سارا', objectType: 'person' }
const date = new Intl.DateTimeFormat('fa-IR', { dateStyle: 'medium', timeStyle: 'short' })
const displayTime = value => date.format(new Date(value))
function localTime(value) {
  if (!value) return ''
  const d = new Date(value)
  return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0,16)
}

const ALWAYS_ACTIVE_STANDING_LIMIT = 4

function FactInfo({ fact, expired, standingRank, api, notify }) {
  const [message,setMessage] = useState(null)
  const [loading,setLoading] = useState(false)
  const chat = fact.source.startsWith('chat/')
  async function toggle() {
    if (message) return setMessage(null)
    setLoading(true)
    try { setMessage((await api('/api/memory?source=' + encodeURIComponent(fact.id))).message) }
    catch (e) { notify(e.message) }
    finally { setLoading(false) }
  }
  return <>
    <div className="memory-meta muted">
      {fact.standing && <span><strong>{standingRank
        ? `قانون دائمی · اولویت ${standingRank.toLocaleString('fa-IR')} (${standingRank <= ALWAYS_ACTIVE_STANDING_LIMIT ? 'همیشه فعال' : 'یادآوری موضوعی'})`
        : 'قانون دائمی'}</strong></span>}
      {!fact.standing && fact.category && fact.category !== 'fact' && <span>{categories[fact.category] || fact.category}</span>}
      <span>{fact.source==='preferences' ? 'سلیقه از گفت‌وگو' : chat ? 'از گفت‌وگو' : 'ثبت دستی'} · {displayTime(fact.createdAt)}</span>
      {fact.updatedAt !== fact.createdAt && <span>آخرین تغییر · {displayTime(fact.updatedAt)}</span>}
      {fact.expiresAt && <span>{expired ? 'پایان یادآوری' : 'تا'} {displayTime(fact.expiresAt)}</span>}
      {(chat || fact.sourceTurn) && <button type="button" disabled={loading} onClick={toggle} aria-expanded={!!message}>
        {loading ? 'در حال دریافت…' : message ? 'بستن پیام' : 'دیدن پیام اصلی'}
      </button>}
    </div>
    {message && <blockquote className="memory-source">
      <small className="muted"><bdi>{message.bot}</bdi> · {displayTime(message.created)}</small>
      <div dir="auto">{message.input}</div>
    </blockquote>}
  </>
}

function Entity({ type, name, onSelect }) {
  if (type === 'text') return <bdi dir="auto" className="memory-note">{name}</bdi>
  const [label, Icon] = kinds[type]
  const content = <><Icon size={16} aria-hidden /><bdi>{name}</bdi></>
  if (!onSelect) return <span className="memory-entity">{content}</span>
  return <button type="button" className="memory-entity" title={label}
    aria-label={'جست‌وجوی ' + name + '، ' + label} onClick={() => onSelect(name)}>{content}</button>
}

function Relationship({ fact, onSelect }) {
  const { subject, subjectType, predicate, object, objectType } = fact
  const long = subject.length + predicate.length + object.length > 38 || object.includes('\n')
  return <div className={'memory-link' + (long ? ' memory-long' : '')}>
    <Entity type={subjectType} name={subject} onSelect={onSelect} />
    <span className="memory-predicate muted"><bdi>{predicate}</bdi></span>
    <Entity type={objectType} name={object} onSelect={onSelect} />
  </div>
}

function Kind({ label, value, change, allowText = false }) {
  return <select aria-label={label} value={value} onChange={event => change(event.target.value)}>
    {Object.entries(kinds).map(([type, [name]]) => <option value={type} key={type}>{name}</option>)}
    {allowText && <option value="text">متن</option>}
  </select>
}

function FactForm({ initial, save, cancel, busy }) {
  const [data, setData] = useState(initial)
  const [until, setUntil] = useState(() => localTime(initial.expiresAt))
  const preference = initial.source === 'preferences'
  const edit = changes => setData(prev => ({
    ...prev, ...changes,
    replace: prev.replace && !('subject' in changes || 'subjectType' in changes || 'predicate' in changes),
  }))
  const field = name => ({ value: data[name], required: true, onChange: e => edit({ [name]: e.target.value }) })
  const { subject, predicate, object, subjectType, objectType, category = 'fact', standing = false } = data
  const tooLong = objectType !== 'text' && object.length > 160
  const invalidTime = until && !Number.isFinite(Date.parse(until))
  const ready = !tooLong && !invalidTime && subject.trim() && predicate.trim() && object.trim()
  const submit = event => {
    event.preventDefault()
    if (!ready || busy) return
    const expiresAt = !until ? null : until === localTime(initial.expiresAt) ? initial.expiresAt : new Date(until).toISOString()
    const values = { subject: subject.trim(), predicate: predicate.trim(), object: object.trim(), subjectType, objectType, category, standing: Boolean(standing), expiresAt }
    if (initial.id) save({ ...values, id: initial.id, updatedAt: initial.updatedAt })
    else save({ ...values, replace: data.replace })
  }

  return <form className="memory-form panel stack" onSubmit={submit}>
    <div className="row">
      <strong className="fill">{initial.id ? 'ویرایش حافظه' : 'چه چیزی یادم بماند؟'}</strong>
      <button type="button" className="icon" aria-label="انصراف" disabled={busy} onClick={cancel}><X size={18} /></button>
    </div>
    <fieldset className="stack" disabled={busy}>
      {preference ? <label>{predicate}
        {initial.choices?.length
          ? <select autoFocus {...field('object')}>{initial.choices.map(value => <option key={value}>{value}</option>)}</select>
          : <input dir="auto" autoFocus maxLength={160} {...field('object')} />}
      </label> : <>
      <div>
        <label htmlFor="memory-subject">دربارهٔ چه کسی یا چه چیزی؟</label>
        <div className="memory-fields">
          <Kind label="نوع موضوع" value={subjectType} change={type => edit({
            subjectType: type, subject: subject === 'من' && type !== 'person' ? '' : subject,
          })} />
          <input id="memory-subject" dir="auto" maxLength={160} placeholder="مثلاً من یا سارا" {...field('subject')} />
        </div>
      </div>
      <label>رابطه یا ویژگی
        <input dir="auto" autoFocus maxLength={80} placeholder="مثلاً همکار یا شهر محل زندگی" {...field('predicate')} />
      </label>
      <div>
        <label htmlFor="memory-object">نام یا توضیح</label>
        <div className="memory-fields">
          <Kind label="نوع پاسخ" value={objectType} change={type => edit({ objectType: type })} allowText />
          {objectType === 'text'
            ? <textarea id="memory-object" dir="auto" rows={2} maxLength={2000} placeholder="مثلاً ترجیح می‌دهد صبح تماس بگیریم" {...field('object')} />
            : <input id="memory-object" dir="auto" maxLength={160} placeholder={objectType === 'person' ? 'مثلاً سارا' : 'نام را وارد کن'} {...field('object')} />}
        </div>
        {tooLong && <small role="alert">برای توضیح طولانی، گزینهٔ «متن» را انتخاب کن.</small>}
      </div>
      </>}
      {!preference && <div className="row" style={{ flexWrap: 'wrap' }}>
        <label className="fill">دستهٔ حافظه
          <select value={category} onChange={e => {
            const nextCat = e.target.value
            edit({ category: nextCat, standing: nextCat === 'standing_rule' ? true : standing && nextCat !== 'standing_rule' ? false : standing })
          }}>
            {Object.entries(categories).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
          </select>
        </label>
        <label className="memory-replace" style={{ marginTop: 18 }}>
          <input type="checkbox" checked={Boolean(standing)} onChange={e => {
            const on = e.target.checked
            edit({ standing: on, category: on ? 'standing_rule' : category === 'standing_rule' ? 'fact' : category })
          }} />
          <span>قانون دائمی (همیشه فعال و بدون افت مرور زمان)</span>
        </label>
      </div>}
      <div className="memory-expiry">
        <label>پایان یادآوری (اختیاری)
          <input type="datetime-local" dir="ltr" value={until} max="9999-12-31T23:59"
            onChange={event => setUntil(event.target.value)} />
        </label>
        <div className="row">
          <button type="button" onClick={() => setUntil(localTime(Date.now()+86400000))}>یک روز</button>
          <button type="button" onClick={() => setUntil(localTime(Date.now()+7*86400000))}>یک هفته</button>
          <button type="button" onClick={() => setUntil('')}>بدون محدودیت</button>
        </div>
        <small className="muted" role="status">{invalidTime ? 'تاریخ رو بررسی کن.' : !until ? 'اگر این قسمت رو خالی بذاری، زمان پایان نداره.'
          : new Date(until).getTime() <= Date.now() ? 'این زمان گذشته. بعد از ذخیره، فقط در «منقضی‌شده» می‌بینیش.'
            : 'تا ' + displayTime(until) + ' به وقت این دستگاه ازش استفاده می‌کنم. بعدش به «منقضی‌شده» می‌ره.'}</small>
      </div>
      {!initial.id && <label className="memory-replace">
        <input type="checkbox" checked={data.replace} onChange={e => setData({ ...data, replace: e.target.checked })} />
        <span>جایگزین همهٔ موارد قبلی با همین موضوع و رابطه شود</span>
      </label>}
      <button className="primary" type="submit" disabled={!ready}>
        {initial.id ? 'ذخیرهٔ تغییرات' : data.replace ? 'جایگزینی و ذخیره' : 'ذخیره در حافظه'}
      </button>
    </fieldset>
  </form>
}

export function Memory({ api, notify, refresh }) {
  const [query, setQuery] = useState('')
  const [expired, setExpired] = useState(false)
  const [standingOnly, setStandingOnly] = useState(false)
  const [version, setVersion] = useState(0)
  const [facts, setFacts] = useState([])
  const [preferences, setPreferences] = useState(null)
  const [experience,setExperience] = useState(null)
  const [learnedPatterns, setLearnedPatterns] = useState([])
  const [editingPattern, setEditingPattern] = useState(null)
  const [trust, setTrust] = useState(null)
  const [originDraft, setOriginDraft] = useState('')
  async function updateTrust(patch){
    if (busy) return
    setBusy(true)
    try{
      setTrust(await api('/api/trust', patch))
    }catch(e){notify(e.message)}finally{setBusy(false)}
  }
  async function changeExperience(clear, enabled){
    if (busy) return
    setBusy(true)
    try{
      setExperience(await api(clear?'/api/experience/clear':'/api/experience', clear?{}:{enabled}))
      reload()
    }catch(e){notify(e.message)}finally{setBusy(false)}
  }
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [adding, setAdding] = useState(null)
  const [deleting, setDeleting] = useState(null)
  const [busy, setBusy] = useState(false)
  const search = query.trim()
  useEffect(() => {
    let current = true
    setLoading(true)
    setError('')
    setDeleting(null)
    const timer = setTimeout(async () => {
      try {
        const result = await api('/api/memory?q=' + encodeURIComponent(search) + (expired ? '&expired=1' : standingOnly ? '&standing=1' : ''))
        if (current) {setFacts(result.facts);setPreferences(result.preferences);setExperience(result.experience);setLearnedPatterns(result.learnedPatterns||[]);if(result.trust)setTrust(result.trust)}
      } catch (e) {
        if (current) setError(e.message)
      } finally {
        if (current) setLoading(false)
      }
    }, search ? 220 : 0)
    return () => { current = false; clearTimeout(timer) }
  }, [api, search, version, expired, standingOnly])

  useEffect(() => {
    if (expired || adding) return
    const now = Date.now()
    const next = Math.min(...facts.map(f => Date.parse(f.expiresAt)).filter(time => time > now))
    if (!Number.isFinite(next)) return
    const timer = setTimeout(() => setVersion(n => n+1), Math.min(2147483647,next-now+100))
    return () => clearTimeout(timer)
  }, [facts, expired, adding])

  const standingRanks = new Map()
  if (!expired && !search) {
    let rank = 0
    for (const f of facts) {
      if (f.standing && f.source !== 'preferences') standingRanks.set(f.id, ++rank)
    }
  }
  const reload = () => setVersion(n => n + 1)
  function add() {
    const match = search && facts.find(f => f.subject === search || (f.object === search && f.objectType !== 'text'))
    const subjectType = match && (match.subject === search ? match.subjectType : match.objectType)
    setDeleting(null)
    setAdding({
      subject: match ? search : 'من', subjectType: subjectType || 'person',
      predicate: '', object: '', objectType: standingOnly ? 'text' : 'person',
      category: standingOnly ? 'standing_rule' : 'fact', standing: standingOnly,
      replace: false,
    })
  }
  async function change(path, data) {
    if (busy) return
    setBusy(true)
    try {
      await api(path, data)
      setAdding(null)
      setDeleting(null)
      const deleted = path === '/api/memory/forget'
      if (!deleted) {
        setQuery('')
        setExpired(!!data.expiresAt && Date.parse(data.expiresAt) <= Date.now())
      }
      reload()
      notify(deleted ? 'از حافظه پاک شد.' : data.id ? 'تغییرات ذخیره شد.' : 'در حافظه ذخیره شد.')
      await refresh()
    } catch (e) { notify(e.message) }
    finally { setBusy(false) }
  }

  return <div className="memory-view stack" dir="rtl">
    {preferences&&!adding&&<div className="panel stack">
      <label className="row"><input type="checkbox" checked={preferences.enabled} disabled={busy} onChange={async event=>{
        const enabled=event.target.checked
        setPreferences({enabled})
        setBusy(true)
        try{setPreferences(await api('/api/preferences',{enabled}));reload()}
        catch(e){setPreferences({enabled:!enabled});notify(e.message)}finally{setBusy(false)}
      }}/>سلیقه‌ام رو بین گفت‌وگوها به خاطر بسپار</label>
      <small className="muted">وقتی مستقیم دربارهٔ علایق یا سبک جواب دلخواهت می‌گی، اینجا ذخیره می‌شه و همهٔ دستیارهای خودت می‌تونن ازش استفاده کنن. هر مورد رو جدا می‌تونی پاک کنی.</small>
    </div>}
    {experience&&!adding&&<div className="panel stack">
      <label className="row"><input type="checkbox" checked={experience.enabled} disabled={busy}
        onChange={event=>changeExperience(false,event.target.checked)}/>از روش‌های موفقم یاد بگیر</label>
      <small className="muted">برای کارهای مشابه، ترتیب ابزارها و روش رفع خطا رو نگه می‌دارم. متن پیام‌ها، فایل‌ها و کدها توی این بخش ذخیره نمی‌شن. خاموش کردنش این تجربه‌ها رو پاک می‌کنه.</small>
      {experience.enabled&&<>
        <small>{experience.runs.toLocaleString('fa-IR')} اجرای موفق · {experience.recoveries.toLocaleString('fa-IR')} بار رفع خطا</small>
        {experience.lessons?.map((lesson,index)=><small key={index}>{lesson}</small>)}
        {learnedPatterns.length>0&&<div className="stack" style={{marginTop:6}}>
          <small><strong>الگوهای یادگرفته‌شده و قابل‌ویرایش</strong></small>
          {learnedPatterns.map(pat=><div key={pat.id} className="row" style={{flexWrap:'wrap',gap:6,alignItems:'center'}}>
            {editingPattern?.id===pat.id
              ?<><input dir="auto" className="fill" value={editingPattern.title} maxLength={160} onChange={e=>setEditingPattern({...editingPattern,title:e.target.value})}/>
                <button type="button" disabled={busy||!editingPattern.title.trim()} onClick={async()=>{
                  setBusy(true)
                  try{await api('/api/experience/pattern',{id:pat.id,title:editingPattern.title});setEditingPattern(null);reload()}
                  catch(e){notify(e.message)}finally{setBusy(false)}
                }}>ذخیره</button>
                <button type="button" disabled={busy} onClick={()=>setEditingPattern(null)}>لغو</button></>
              :<><span className="fill"><bdi>{pat.title}</bdi> <small className="muted">({pat.domain} · {pat.status==='active'?'فعال':pat.status==='quarantined'?'قرنطینه به علت خطا':'غیرفعال'}{pat.sourceTurn?' · منشأ: گفت‌وگو':''})</small></span>
                <button type="button" disabled={busy} onClick={()=>setEditingPattern({id:pat.id,title:pat.title})}>ویرایش</button>
                <button type="button" disabled={busy} onClick={async()=>{
                  setBusy(true)
                  try{await api('/api/experience/pattern',{id:pat.id,disabled:pat.status==='active'});reload()}
                  catch(e){notify(e.message)}finally{setBusy(false)}
                }}>{pat.status==='active'?'خاموش کردن':'فعال کردن'}</button>
                <button type="button" className="danger" disabled={busy} onClick={async()=>{
                  setBusy(true)
                  try{await api('/api/experience/pattern',{id:pat.id,delete:true});reload()}
                  catch(e){notify(e.message)}finally{setBusy(false)}
                }}>حذف</button></>}
          </div>)}
        </div>}
        {experience.count>0&&<button type="button" disabled={busy} onClick={()=>changeExperience(true)}>پاک کردن تجربه‌ها</button>}
      </>}
    </div>}
    {trust&&!adding&&<div className="panel stack">
      <div className="row"><ShieldCheck size={17} aria-hidden/><strong className="fill">سطح اعتماد و حذف تأییدهای تکراری</strong>
        {trust.autoApproved>0&&<small className="muted">{trust.autoApproved.toLocaleString('fa-IR')} مرحله بدون توقف</small>}
      </div>
      <label className="row"><input type="checkbox" checked={trust.sandbox} disabled={busy}
        onChange={e=>updateTrust({sandbox:e.target.checked})}/>کارهای کم‌خطر (پژوهش عمومی، اسناد، مهارت‌های صفر‌دلاری و اجرای ایزوله در Forge)</label>
      <label className="row"><input type="checkbox" checked={trust.personalRead} disabled={busy}
        onChange={e=>updateTrust({personalRead:e.target.checked})}/>خواندن تقویم، درایو، اسلک و ایمیل‌های متصل (فقط‌خواندنی)</label>
      <label className="row"><input type="checkbox" checked={trust.workspaceWrite} disabled={busy}
        onChange={e=>updateTrust({workspaceWrite:e.target.checked})}/>ذخیره در حافظهٔ شخصی، میزکار متنی و پیش‌نویس جیمیل (بدون ارسال ایمیل)</label>
      <div className="row" style={{flexWrap:'wrap'}}>
        <small className="muted">مدت اعتبار مجوزها:</small>
        <select aria-label="مدت اعتبار سطح اعتماد" value={trust.duration} disabled={busy} onChange={e=>updateTrust({duration:e.target.value})}>
          <option value="always">همیشه (تا زمان لغو دستی)</option>
          <option value="24h">۲۴ ساعت</option>
          <option value="30d">۳۰ روز</option>
        </select>
        {trust.expiresAt&&!trust.expired&&<small className="muted">تا {displayTime(trust.expiresAt)}</small>}
      </div>
      <form className="row" style={{flexWrap:'wrap'}} onSubmit={async e=>{
        e.preventDefault()
        if(!originDraft.trim()||busy)return
        setBusy(true)
        try{
          setTrust(await api('/api/trust',{addOrigin:originDraft.trim()}))
          setOriginDraft('')
        }catch(err){notify(err.message)}finally{setBusy(false)}
      }}>
        <input className="fill" dir="ltr" placeholder="https://example.org (دامنهٔ مجاز کامپیوتر شخصی و روتین‌ها)"
          aria-label="افزودن دامنهٔ مجاز" value={originDraft} disabled={busy} onChange={e=>setOriginDraft(e.target.value)}/>
        <button type="submit" disabled={busy||!originDraft.trim()}>افزودن سایت مجاز</button>
      </form>
      {trust.trustedOrigins?.length>0&&<div className="row" style={{flexWrap:'wrap'}}>
        {trust.trustedOrigins.map(origin=><button type="button" key={origin} disabled={busy}
          aria-label={'حذف دامنهٔ مجاز '+origin} onClick={()=>updateTrust({removeOrigin:origin})}>
          <bdi dir="ltr">{origin}</bdi> <X size={13} aria-hidden/>
        </button>)}
      </div>}
      <small className="muted">ارسال واقعی ایمیل، کنترل مک، کلیک‌ها و فرم‌های حساس سایت‌ها و شروع پروژه‌های پولی همیشه تأیید جداگانه می‌خوان. پس از خواندن دادهٔ خصوصی در یک پیام، فراخوانی خودکار وب بیرونی مسدود می‌مونه.</small>
      {trust.active&&<button type="button" disabled={busy} onClick={()=>updateTrust({reset:true})}>بازنشانی همه به تأیید دستی</button>}
    </div>}
    {adding ? <FactForm initial={adding} busy={busy} cancel={() => {setAdding(null); reload()}}
      save={data => change(data.id ? '/api/memory/edit' : '/api/memory', data)} /> : <>
      <div className="row">
        <div className="memory-search fill">
          <Search size={17} aria-hidden />
          <input type="search" dir="auto" maxLength={256} placeholder="جست‌وجو در حافظه" aria-label="جست‌وجو در حافظه"
            value={query} onChange={event => setQuery(event.target.value)} />
        </div>
        <button type="button" className="primary" disabled={busy} onClick={add}><Plus size={16} aria-hidden /> افزودن</button>
      </div>
      <div className="memory-filter row" role="group" aria-label="وضعیت یادآوری">
        <button type="button" disabled={busy} aria-pressed={!expired && !standingOnly} onClick={() => { setExpired(false); setStandingOnly(false) }}>فعال</button>
        <button type="button" disabled={busy} aria-pressed={!expired && standingOnly} onClick={() => { setExpired(false); setStandingOnly(true) }}>قوانین دائمی</button>
        <button type="button" disabled={busy} aria-pressed={expired} onClick={() => { setExpired(true); setStandingOnly(false) }}>منقضی‌شده</button>
      </div>
      {standingOnly && !expired && <small className="muted">قوانین دائمی با گذر زمان افت نمی‌کنن. تا ۴ قانون دائمیِ آخر (اولویت ۱ تا ۴) در همهٔ گفت‌وگوها همیشه تزریق می‌شن و موارد بعدی هنگام ارتباط موضوعی یادآوری می‌شن؛ با ویرایش هر قانون، به اولویت ۱ منتقل می‌شه.</small>}
      {expired && <small className="muted">از این موارد در پاسخ‌ها استفاده نمی‌کنم. برای فعال کردن دوباره، زمان پایان رو تغییر بده یا بردار.</small>}
      {error ? <div className="row" role="alert">
        <span className="fill">{error}</span><button type="button" onClick={reload}>تلاش دوباره</button>
      </div> : loading ? <span role="status" className="muted">در حال جست‌وجو…</span>
        : !facts.length ? <div className="memory-empty panel stack">
          {search ? <>
            <span>برای «<bdi>{search}</bdi>» چیزی پیدا نکردم.</span>
            <button type="button" onClick={() => setQuery('')}>نمایش همه</button>
          </> : expired ? <span>هنوز مورد منقضی‌شده‌ای نداری.</span> : <>
            <strong>هنوز چیزی به خاطر نسپرده‌ام.</strong>
            <span className="muted">از اینجا یا در گفت‌وگو بگو چه چیزی یادم بماند. مثلاً «سارا همکار من است».</span>
            <Relationship fact={example} />
          </>}
        </div> : <>
          {!expired && <small className="muted" role="status">{search ? 'نتایج جست‌وجو و موارد مرتبط' : 'نام‌ها را انتخاب کن تا ارتباط‌هایشان را ببینی.'}</small>}
          <ul className="memory-list">
            {facts.map(fact => <li key={fact.id}>
              <div className="memory-row">
                <Relationship fact={fact} onSelect={expired ? null : setQuery} />
                <button type="button" className="icon" disabled={busy}
                  aria-label={'ویرایش ' + fact.predicate + ' برای ' + fact.subject} title="ویرایش"
                  onClick={() => {setDeleting(null); setAdding(fact)}}><Pencil size={16} aria-hidden /></button>
                <button type="button" className="icon" disabled={busy}
                  aria-label={'پاک کردن ' + fact.predicate + ' برای ' + fact.subject} title="پاک کردن از حافظه"
                  onClick={() => setDeleting(fact.id)}><Trash2 size={16} aria-hidden /></button>
              </div>
              <FactInfo fact={fact} expired={expired} standingRank={standingRanks.get(fact.id)} api={api} notify={notify} />
              {deleting === fact.id && <div className="row memory-confirm">
                <small className="fill">فقط همین مورد از حافظه پاک می‌شود.</small>
                <button type="button" disabled={busy} className="danger" onClick={() => change('/api/memory/forget', { id: fact.id })}>پاک کن</button>
                <button type="button" disabled={busy} onClick={() => setDeleting(null)}>انصراف</button>
              </div>}
            </li>)}
          </ul>
        </>}
    </>}
  </div>
}
