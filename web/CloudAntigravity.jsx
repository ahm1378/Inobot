import React,{useEffect,useRef,useState} from 'react'
import {ArrowUpLeft,Cloud,CheckCircle2} from 'lucide-react'
import './cloud-coding.css'

const endpoint='/api/antigravity'
// Several unanswered requests can appear in one chat. Only share the pending
// read, never the login session, a code or a cached account response.
const checking=new WeakMap()
function status(api){
  if(!checking.has(api))checking.set(api,api(endpoint).finally(()=>checking.delete(api)))
  return checking.get(api)
}

export function CloudAntigravity({api,onChange,inline=false,selected}){
  const [state,set]=useState(null),[busy,wait]=useState(false),[error,warn]=useState('')
  const [confirm,review]=useState(false)
  const [replacement,replace]=useState(null)
  const code=useRef(null),refresh=useRef(onChange)
  refresh.current=onChange
  useEffect(()=>{
    let live=true
    status(api).then(async s=>{
      if(!live)return
      set(s)
      if(inline&&s.selected)await refresh.current?.()
    }).catch(e=>{if(live)warn(e.message)})
    return ()=>{live=false}
  },[api,inline])
  useEffect(()=>{
    if(!state?.session)return
    const timer=setTimeout(()=>{if(code.current)code.current.value=''
      set({enabled:true,connected:false});warn('مهلت ورود تموم شد. دوباره شروع کن.')
    },Math.max(1,state.expires-Date.now()))
    return ()=>clearTimeout(timer)
  },[state])
  async function act(op){
    if(busy)return
    warn('');wait(true)
    const input={op}
    if(state?.session)input.session=state.session
    if(op==='finish'){
      input.code=code.current.value.trim()
      code.current.value=''
    }
    let data
    try{
      data=op==='status'?await status(api):await api(endpoint,input)
      set(data);review(false)
      if(!data.session)await onChange?.()
    }catch(e){
      if(!data&&(op==='finish'||op==='cancel'))set({enabled:true,connected:false})
      warn(e.message)
    }finally{wait(false)}
  }
  async function chooseCloud(){
    if(busy)return
    warn('');wait(true)
    try{
      const {devices,route,tickets}=await api('/api/coding')
      const worker=devices.find(d=>d.cloud&&d.provider==='antigravity')
      if(!worker?.online)throw Error('کامپیوتر ابری در دسترس نیست. کمی بعد دوباره امتحان کن.')
      if(route?.device!==worker.id){
        if(route&&tickets.some(t=>['queued','running','paused'].includes(t.status))){
          replace(null)
          throw Error('هنوز روی دستگاه فعلی کار باز داری. اول از بخش «کارهای کدنویسی» کارهای قبلی رو تمام یا لغو کن.')
        }
        if(route&&replacement?.device!==route.device){
          replace(route)
          return
        }
        await api('/api/coding/route',{device:worker.id,rounds:4,auto:false,expectedDevice:route?.device??null})
      }
      replace(null)
      set(s=>({...s,selected:true}))
      await onChange?.()
    }catch(e){warn(e.message)}
    finally{wait(false)}
  }
  if(!state&&!error)return inline?<small role="status">دارم اتصال Antigravity رو بررسی می‌کنم…</small>:null
  const chosen=selected??state?.selected
  return <section className="agyCloud" aria-busy={busy}>
    <strong>{state?.connected?<CheckCircle2 size={17}/>:<Cloud size={18}/>}Antigravity روی کامپیوتر ابری</strong>
    {!state?.enabled?<>
      <p>اتصال ابری فعلاً برای این حساب در دسترس نیست. برای استفاده از Antigravity روی دستگاه خودت، در «اتصال‌ها» بخش «کارهای کدنویسی» رو باز کن.</p>
      <button type="button" disabled={busy} onClick={()=>act('status')}>بررسی دوباره</button>
    </>:state.connected&&inline?<>
      {chosen?<button type="button" disabled={busy} onClick={()=>act('status')}>تازه‌سازی وضعیت کار</button>:replacement?<>
        <p>مسیر کدنویسی از <bdi>{replacement.name||replacement.provider}</bdi> به کامپیوتر ابری تغییر می‌کنه. ارسال خودکار خاموش می‌شه و هر کار تا ۴ دور ادامه پیدا می‌کنه.</p>
        <div className="row">
          <button type="button" className="primary" disabled={busy} onClick={chooseCloud}>تأیید تغییر مسیر</button>
          <button type="button" disabled={busy} onClick={()=>replace(null)}>انصراف</button>
        </div>
      </>:<>
        <p>حسابت وصله. برای این کار کامپیوتر ابری رو انتخاب کن. قبل از شروع تأییدت رو می‌گیرم.</p>
        <button type="button" className="primary" disabled={busy} onClick={chooseCloud}>انتخاب کامپیوتر ابری</button>
      </>}
    </>:state.connected?<>
      <p>{chosen?'وصله. برای شروع توی چت بنویس «بسپار به آنتی‌گرویتی» و کار رو توضیح بده.':'وصله. برای استفاده، در تنظیم مسیر «کامپیوتر ابری من» رو انتخاب کن.'}</p>
      {confirm?<div className="row"><button type="button" disabled={busy} onClick={()=>act('disconnect')}>خروج از حساب ابری</button>
        <button type="button" onClick={()=>review(false)}>انصراف</button></div>:
        <button type="button" disabled={busy} onClick={()=>review(true)}>قطع اتصال</button>}
    </>:state?.session?<form onSubmit={e=>{e.preventDefault();act('finish')}} className="agySignin">
      <a className="primary" href={state.url} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer">ورود در Google <ArrowUpLeft size={16}/></a>
      <label>کد یک‌بارمصرفی که Google نشون می‌ده رو اینجا وارد کن.
        <input ref={code} type="password" dir="ltr" autoComplete="off" autoCapitalize="off" spellCheck={false} required minLength={6} maxLength={2048} disabled={busy} aria-label="کد یک‌بارمصرف Google"/>
      </label>
      <small>بعد از ورود به این صفحه برگرد. کد رو فقط در همین کادر وارد کن. رمز حسابت رو اینجا ننویس.</small>
      <div className="row"><button type="submit" className="primary" disabled={busy}>تکمیل اتصال</button>
        <button type="button" disabled={busy} onClick={()=>act('cancel')}>انصراف</button></div>
    </form>:<>
      <p>{inline?'حسابت رو وصل کن تا کار حتی با لپ‌تاپ خاموش ادامه پیدا کنه. قبل از شروع ازت تأیید می‌گیرم.':'با حساب خودت کار کدنویسی بسپار، حتی وقتی لپ‌تاپت خاموشه. هر کار از سهمیهٔ همین حساب استفاده می‌کنه.'}</p>
      <button type="button" className="primary" onClick={()=>act('start')} disabled={busy}>اتصال Antigravity</button>
    </>}
    {busy&&<small role="status">دارم اتصال رو بررسی می‌کنم…</small>}
    {error&&<small role="alert">{error}</small>}
  </section>
}
