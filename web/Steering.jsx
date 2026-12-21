import React,{useState} from 'react'
import {Route} from 'lucide-react'
import './steering.css'

const labels={queued:'در انتظار بررسی',applied:'به مدل رسید',missed:'بررسی این تغییر کامل نشد'}

export function Steering({turn,bot,api,sync,busy}){
  const [open,setOpen]=useState(false)
  const [draft,setDraft]=useState('')
  const [pending,setPending]=useState(false)
  const [error,setError]=useState('')
  const {id,canSteer,steering=[]}=turn
  if(!open&&!canSteer&&!steering.length&&!error)return null
  async function submit(event){
    event.preventDefault()
    if(!canSteer||!draft.trim()||pending||busy)return
    setPending(true)
    setError('')
    try{
      const response=await api('/api/steer',{bot,id,input:draft})
      if(response.id!==id)throw Error('نتونستم ثبت تغییر رو بررسی کنم. تاریخچه رو ببین.')
      setDraft('')
      setOpen(false)
      try{await sync()}catch{setError('تغییر ثبت شد. برای دیدن وضعیت، صفحه رو تازه کن.')}
    }catch(e){setError(e.message)}
    finally{setPending(false)}
  }
  return <section className="turn-steering" aria-label="تغییرهای این کار">
    {steering.length>0&&<div aria-live="polite">
      {steering.map(({input,created,status},i)=><div className="steering-entry" key={created+'-'+i}>
        <small className="muted">تغییر مسیر · {labels[status]}</small>
        <div dir="auto">{input}</div>
      </div>)}
    </div>}
    {!open&&canSteer&&<button type="button" disabled={busy||pending} onClick={()=>{setError('');setOpen(true)}}>
      <Route size={16}/>تغییر مسیر
    </button>}
    {open&&<form className="panel stack" onSubmit={submit}>
      <label>از اینجا به بعد چه تغییری بدم؟
        <textarea autoFocus dir="auto" rows={3} maxLength={2000} value={draft} disabled={pending}
          placeholder="مثلاً فقط موقعیت‌های فول‌فاند کانادا رو بررسی کن" onChange={event=>setDraft(event.target.value)}/>
      </label>
      <small className="muted">{!canSteer?'دیگه نمی‌شه این کار رو تغییر داد. متن رو می‌تونی برای پیام تازه کپی کنی.':
        turn.approval?'کارت قبلی عوض می‌شه. برای ادامه باید کارت تازه رو تأیید کنی.':
        'مرحلهٔ در حال اجرا ممکنه کامل بشه. تغییرت رو با نتیجه‌های قبلی به مدل می‌فرستم.'}</small>
      <div className="row">
        <button type="submit" className="primary" disabled={!canSteer||pending||busy||!draft.trim()}>{pending?'در حال ثبت…':'ثبت تغییر'}</button>
        <button type="button" disabled={pending} onClick={()=>{setOpen(false);setError('')}}>بستن</button>
      </div>
    </form>}
    {error&&<small role="alert">{error}</small>}
  </section>
}
