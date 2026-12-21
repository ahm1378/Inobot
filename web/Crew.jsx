import React from 'react'
import {X} from 'lucide-react'

export function Crew({rows,onChange,options,close,busy}){
  const change=(n,patch)=>onChange(old=>old.map((row,i)=>i===n?{...row,...patch}:row))
  return <fieldset className="worldForm" disabled={busy} aria-label="کار تیمی">
    <div className="worldTop"><strong>کار تیمی</strong><small>هدف نهایی رو در پیام بنویس. هر نفر فقط بخش خودش رو می‌بینه.</small>
      <button type="button" className="icon" aria-label="خروج از کار تیمی" onClick={close}><X size={16}/></button></div>
    {rows.map(({bot,kind,url,task},i)=><div className="stack" key={i}>
      <div className="worldFiles"><select aria-label={'دستیار '+(i+1)} value={bot} onChange={e=>change(i,{bot:e.target.value})}>
        {options.map(b=><option key={b.id} value={b.id}>{b.name}</option>)}</select>
        <select aria-label={'ابزار '+(i+1)} value={kind} onChange={e=>change(i,{kind:e.target.value,url:undefined})}>
          <option value="compute">محاسبه با پایتون</option><option value="read">مطالعهٔ صفحهٔ وب</option><option value="review">بازبینی متن</option>
        </select></div>
      {kind==='read'&&<input dir="ltr" type="url" aria-label={'صفحهٔ عمومی '+(i+1)} value={url||''} placeholder="https://" onChange={e=>change(i,{url:e.target.value})}/>}
      <textarea rows={2} dir="auto" value={task} aria-label={'شرح بخش '+(i+1)} placeholder="کار و اطلاعات لازم برای این بخش" maxLength={2000}
        onChange={e=>change(i,{task:e.target.value})}/>
    </div>)}
  </fieldset>
}
