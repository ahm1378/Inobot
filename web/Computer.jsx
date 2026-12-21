import {Watches} from './Watches'
import {Reminders} from './Reminders'
import React,{useEffect,useState} from 'react'
import {CalendarClock,Play,Plus,X,Trash2,SlidersHorizontal} from 'lucide-react'
import {Screen} from './Screen'
import {stripSkillBoilerplate} from './Learned.jsx'

const timeFmt=new Intl.DateTimeFormat('fa-IR',{weekday:'long',hour:'2-digit',minute:'2-digit',timeZone:'Asia/Tehran'})
const statusNames={
  waiting:'منتظر تأیید',
  running:'در حال انجام',
  remote:'در حال انجام',
  done:'تغییر جدید گزارش شد',
  unchanged:'بدون تغییر (۰$)',
  failed:'ناموفق',
  declined:'متوقف شد',
  skipped:'دستیار مشغول بود',
}

export function Computer({profile,bot,close,show,api,notify,last,refresh,target,choose,routineDraft,clearDraft,routineTarget,routineSkill,clearRoutineSkill,onServer,compileSkill}){
  const [routines,setList]=useState([]),[adding,toggle]=useState(false),[busy,setBusy]=useState(false)
  const [runningId,setRunningId]=useState('')
  const [confirm,removal]=useState('')
  const [mode,setMode]=useState('custom') // 'custom' | 'computer' | 'brief' | 'skill'
  const [liveSkills,setLiveSkills]=useState([])
  const [selectedSkill,setSelectedSkill]=useState('')
  const [notifyOnChange,setNotifyOnChange]=useState(true)
  const [telegramPush,setTelegramPush]=useState(true)

  const get=async()=>setList((await api('/api/routines?bot='+bot.id)).items)
  useEffect(()=>{get().catch(e=>notify(e.message))},[bot.id,last?.status])

  useEffect(()=>{
    let live=true
    api('/api/learned?bot='+encodeURIComponent(bot.id))
      .then(res=>{
        if(!live)return
        const eligible=(res.items||[]).filter(s=>s.sourceKind==='browser'||s.sourceKind==='mail')
        setLiveSkills(eligible)
        if(eligible.length&&!selectedSkill)setSelectedSkill(eligible[0].id)
      })
      .catch(()=>{})
    return()=>{live=false}
  },[bot.id,api])

  useEffect(()=>{
    if(routineSkill){
      setLiveSkills(prev=>prev.some(s=>s.id===routineSkill.id)?prev:[routineSkill,...prev])
      setSelectedSkill(routineSkill.id)
      setMode('skill')
      setNotifyOnChange(true)
      setTelegramPush(true)
      toggle(true)
    }else if(routineDraft){
      setMode(routineTarget==='computer'?'computer':'custom')
      toggle(true)
    }
  },[routineDraft,routineTarget,routineSkill])

  async function submit(data){
    if(busy)return
    setBusy(true)
    try{
      await api(data.id?'/api/routines/remove':'/api/routines',{...data,bot:bot.id})
      toggle(false);clearDraft();clearRoutineSkill?.();setMode('custom');removal('');await get()
    }catch(e){notify(e.message)}finally{setBusy(false)}
  }

  async function runSkillNow(id){
    if(busy||runningId)return
    setRunningId(id)
    try{
      const res=await api('/api/routines/run',{id})
      await get()
      if(res.changed){
        await refresh?.()
        notify(res.telegramSent?'تغییر جدید در چت ثبت و به تلگرام ارسال شد (۰ دلار).':'تغییر جدید در چت ثبت شد (۰ دلار).')
      }else{
        notify('بررسی با هزینهٔ صفر انجام شد؛ خروجی نسبت به بار قبل تغییری نکرده.')
      }
    }catch(e){
      notify(e.message)
      await get().catch(()=>{})
    }finally{
      setRunningId('')
    }
  }

  const activeSkill=liveSkills.find(s=>s.id===selectedSkill)||routineSkill
  const tgConnected=!!profile.telegram?.connected

  return <section className="computer">
    <div className="row railhead">
      <button className="icon" title="تنظیمات کامپیوترها" onClick={()=>show('devices')}><SlidersHorizontal size={17}/></button>
      <strong className="fill">کامپیوتر {bot.name}</strong>
      <button className="icon" title="بستن پنل" onClick={close}><X size={18}/></button>
    </div>
    <Screen {...{profile,api,notify,refresh,show,target,choose,compileSkill}}/>
    <div className="schedules stack">
      {routines.map(r=><div className="job" key={r.id}>
        <div className="row">
          <CalendarClock size={16}/>
          <span className="fill">{r.frequency==='daily'?'هر روز':'هر هفته'} · {r.time}</span>
          {r.zeroDollarSkill&&<small className="skillBadge">۰ دلار</small>}
          {r.zeroDollarSkill&&r.telegram&&tgConnected&&<small className="skillBadge">تلگرام</small>}
          {r.zeroDollarSkill&&<button
            type="button"
            className="icon"
            disabled={!!runningId||busy}
            title="اجرای فوری آزمایشی (بدون هزینهٔ مدل)"
            aria-label="اجرای فوری مهارت صفر‌دلاری"
            onClick={()=>runSkillNow(r.id)}
          ><Play size={14}/></button>}
          <button className="icon" aria-label="حذف برنامه" onClick={()=>removal(r.id)}><Trash2 size={14}/></button>
        </div>
        <p dir="auto">
          {r.zeroDollarSkill?(r.skillKind==='mail'?'مهارت جیمیل · ':'مهارت وب · '):r.brief?'گزارش جیمیل · ':r.screen==='computer'?'کامپیوتر شخصی · ':''}
          {r.input}
        </p>
        <small className="muted">
          {runningId===r.id?'در حال بررسی در Forge (۰$)…':(statusNames[r.status]||'نوبت بعدی')} · {timeFmt.format(r.nextAt)}
          {r.zeroDollarSkill&&r.unchangedCount>0?` · ${r.unchangedCount.toLocaleString('fa-IR')} بار بدون تغییر`:''}
        </small>
        {confirm===r.id&&<div className="row"><button disabled={busy} className="danger" onClick={()=>submit({id:r.id})}>حذف کن</button>
          <button onClick={()=>removal('')}>انصراف</button></div>}
      </div>)}
      {!adding&&!routines.length&&<p className="muted">کارهای تکراری رو به {bot.name} بسپار تا سر وقت برات انجام بده.</p>}
      {adding?<form className="stack" onSubmit={e=>{
        e.preventDefault()
        const fd=Object.fromEntries(new FormData(e.target))
        if(mode==='skill'){
          if(!activeSkill)return notify('یک مهارت وب یا جیمیل انتخاب کن.')
          return submit({
            time:fd.time,
            frequency:fd.frequency,
            input:fd.input||stripSkillBoilerplate(activeSkill.input),
            skillTurn:activeSkill.id,
            notifyOnChange,
            telegram:telegramPush,
          })
        }
        submit({
          ...fd,
          brief:mode==='brief',
          ...(mode==='computer'?{screen:'computer',onServer}:{}),
        })
      }}>
        {(profile.screens?.computer?.enabled||(profile.gmail?.connected&&profile.gmail.read)||liveSkills.length>0)&&<select
          aria-label="نوع برنامه"
          value={mode}
          onChange={e=>setMode(e.target.value)}
        >
          <option value="custom">کار دلخواه (با مدل)</option>
          {liveSkills.length>0&&<option value="skill">مهارت صفر‌دلاری (وب / جیمیل + اعلان تلگرام)</option>}
          {profile.screens?.computer?.enabled&&<option value="computer">کامپیوتر شخصی</option>}
          {profile.gmail?.connected&&profile.gmail.read&&<option value="brief">گزارش خودکار جیمیل (با مدل)</option>}
        </select>}

        {mode==='skill'?<>
          <label>مهارت ذخیره‌شده
            <select value={activeSkill?.id||''} onChange={e=>setSelectedSkill(e.target.value)}>
              {liveSkills.map(s=><option key={s.id} value={s.id}>
                {s.sourceKind==='mail'?'[جیمیل] ':'[وب] '}{stripSkillBoilerplate(s.input).slice(0,70)}
              </option>)}
            </select>
          </label>
          <input
            name="input"
            dir="auto"
            maxLength={200}
            defaultValue={activeSkill?stripSkillBoilerplate(activeSkill.input).slice(0,140):''}
            key={activeSkill?.id||'empty'}
            placeholder="عنوان پایش خودکار"
          />
          <label className="row" style={{fontSize:13}}>
            <input type="checkbox" checked={notifyOnChange} onChange={e=>setNotifyOnChange(e.target.checked)}/>
            <span>فقط زمانی که خروجی تغییر کرد خبر بده (بدون پیام تکراری)</span>
          </label>
          <label className="row" style={{fontSize:13}}>
            <input type="checkbox" checked={telegramPush} onChange={e=>setTelegramPush(e.target.checked)}/>
            <span>ارسال اعلان فوری به تلگرام{tgConnected?' (متصل)':' (در صورت اتصال تلگرام)'}</span>
          </label>
          {!tgConnected&&telegramPush&&<small className="muted">تلگرام هنوز وصل نیست؛ گزارش تغییر در چت ثبت می‌شه و بعد از اتصال تلگرام در «اتصال‌ها» به موبایلت هم میاد.</small>}
        </>:<>
          {mode==='computer'&&<small>آدرس کامل سایت رو در متن کار بنویس. هر نوبت اول در چت ازت اجازه می‌گیرم. تاریخ روز رو به اسم گزارش اضافه می‌کنم.{onServer?' مدل روی سرور انتخاب شده.':''}</small>}
          <textarea key={mode+routineDraft} name="input" rows={4} maxLength={2000} required placeholder="چه کاری انجام بدم؟" autoFocus
            defaultValue={mode==='brief'?'ایمیل‌های خوانده‌نشده رو خلاصه کن. کارهای مهم و مهلت‌ها رو اول بگو.':routineDraft||''}/>
        </>}

        <select name="frequency" aria-label="تکرار"><option value="daily">هر روز</option><option value="weekly">هر هفته، همین روز</option></select>
        <label>ساعت تهران<input name="time" type="time" defaultValue="09:00" required/></label>
        <small className="muted">
          {mode==='skill'
            ?'در هر نوبت منبع با دو برنامهٔ تست‌شده در محیط آفلاین Forge پردازش می‌شه و مصرف مدل دقیقاً ۰ دلاره.'
            :mode==='brief'
              ?<>هر بار بدون تأیید دوباره، فرستنده، تاریخ، عنوان و پیش‌نمایش ۵ ایمیل خوانده‌نشده از <bdi>{profile.gmail.email}</bdi> به مدل فعلی می‌رسه. فقط گزارش می‌گیری. هزینهٔ مدل جدا حساب می‌شه.</>
              :'هر بار از سهم مدل استفاده می‌شه. کارهایی که اجازه می‌خوان تا تأییدت منتظر می‌مونن.'}
        </small>
        <div className="row">
          <button disabled={busy} className="primary">{mode==='skill'?'فعال‌سازی پایش ۰$':mode==='brief'?'اجازه و ذخیره':'ذخیره'}</button>
          <button type="button" onClick={()=>{toggle(false);setMode('custom');clearDraft();clearRoutineSkill?.()}}>انصراف</button>
        </div>
      </form>:<button className="newJob" onClick={()=>{setMode(liveSkills.length?'skill':'custom');toggle(true)}}><Plus size={16}/>برنامهٔ تکراری</button>}
    </div>
    <Reminders key={'reminder-'+bot.id} {...{bot,api,notify}}/>
    <Watches key={bot.id} {...{bot,api,notify,refresh}}/>
  </section>
}
