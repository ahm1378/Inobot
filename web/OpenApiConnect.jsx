import React,{useId,useState} from 'react'
import {CheckCircle2,Search} from 'lucide-react'
import './connection-finder.css'
import './openapi-connect.css'

const maxTools=8
const example='https://api.sunrise-sunset.org/openapi.json'
const invalid='نشانی عمومی HTTPS رو بدون رمز، کلید یا پارامتر وارد کن.'

export function OpenApiConnect({api,refresh}){
  const field=useId()
  const [url,setUrl]=useState('')
  const [preview,setPreview]=useState(null)
  const [picked,setPicked]=useState([])
  const [busy,setBusy]=useState(false)
  const [error,setError]=useState('')
  const [saved,setSaved]=useState(null)
  function edit(value){
    setError('');setPicked([]);setPreview(null);setUrl(value);setSaved(null)
  }
  async function submit(event){
    event.preventDefault()
    if(busy)return
    const raw=url.trim()
    if(!/^https:\/\/[a-z\d.-]+(?:\/[a-z\d._~-]{0,80})*$/i.test(raw)||
       /\/(?:auth|session|bearer|token|key|api[_-]?key|password|secret|[\w-]{40,})(?:\/|$)/i.test(raw)||
       !URL.canParse(raw))return setError(invalid)
    setBusy(true);setError('')
    try{
      if(!preview){
        const result=await api('/api/openapi/preview',{url:raw})
        if(new URL(result.url).origin!==new URL(raw).origin)throw Error('نشانی راهنما تغییر کرد. لینک مستقیم رو بررسی کن.')
        setPreview(result)
      }else if(picked.length){
        const result=await api('/api/openapi/add',{url:preview.url,tools:picked})
        setSaved(result)
        try{await refresh()}catch{setError('اتصال ذخیره شد. برای دیدنش فهرست رو دوباره باز کن.')}
      }
    }catch(e){setError(e.message)}
    finally{setBusy(false)}
  }
  return <details className="connectionFinder openApiConnect" dir="rtl">
    <summary>اتصال از روی راهنمای سرویس</summary>
    {saved?<section className="cfGroup">
      <strong role="status"><CheckCircle2 size={17}/>{saved.tools.length.toLocaleString('fa-IR')} ابزار وصل شد</strong>
      <bdi dir="ltr" className="cfAddress">{saved.url}</bdi>
      <small>حالا توی چت بگو از این سرویس چه اطلاعاتی می‌خوای. از «اتصال برنامه‌ها» می‌تونی دسترسی رو قطع کنی.</small>
      <button type="button" disabled={busy} onClick={()=>edit('')}>افزودن سرویس دیگه</button>
    </section>:<form className="cfGroup" onSubmit={submit} autoComplete="off" aria-busy={busy}>
      {!preview?<><label htmlFor={field}>نشانی راهنمای سرویس</label>
        <small>لینک مستندات رسمی یا فایل <bdi>OpenAPI 3</bdi> با فرمت <bdi>JSON</bdi> رو بده. فقط برای خوندن داده‌های عمومی استفاده می‌شه. رمز یا کلید وارد نکن.</small>
        <input id={field} type="url" required maxLength={512} disabled={busy} value={url} placeholder="https://example.org/openapi.json"
          dir="ltr" spellCheck={false} autoComplete="off" onChange={event=>edit(event.target.value)}/>
        <div className="cfActions">
          <button type="submit" className="primary" disabled={busy||!url.trim()}><Search size={16}/>{busy?'در حال بررسی…':'پیدا کردن ابزارها'}</button>
          <button type="button" className="ghost" disabled={busy} onClick={()=>edit(example)}>مثال طلوع و غروب</button>
        </div></>:<>
        <bdi dir="ltr" className="cfAddress">{preview.url}</bdi>
        <small>تا ۸ ابزار انتخاب کن. توضیح‌ها رو خود سرویس نوشته. انتخاب تازه جای انتخاب قبلی این سرویس رو می‌گیره.</small>
        <div className="cfChoices">
          {preview.tools.map(({tool,description})=><label key={tool}>
            <input type="checkbox" aria-label={tool} checked={picked.includes(tool)}
              disabled={busy||picked.length>=maxTools&&!picked.includes(tool)}
              onChange={()=>setPicked(prev=>prev.includes(tool)?prev.filter(t=>t!==tool):[...prev,tool])}/>
            <span><bdi dir="ltr">{tool}</bdi><small dir="auto">{description}</small></span>
          </label>)}
        </div>
        <small role="status">{picked.length.toLocaleString('fa-IR')} از ۸ انتخاب شده</small>
        <div className="cfActions">
          <button type="submit" className="primary" disabled={busy||!picked.length}>{busy?'در حال اتصال…':'اتصال ابزارهای انتخاب‌شده'}</button>
          <button type="button" className="ghost" disabled={busy} onClick={()=>edit(url)}>تغییر نشانی</button>
        </div>
      </>}
    </form>}
    {error&&<p role="alert">{error}</p>}
  </details>
}
