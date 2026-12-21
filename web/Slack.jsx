import React,{useEffect,useState} from 'react'
import {Hash} from 'lucide-react'

export function Slack({api,notify}) {
  const [status,setStatus]=useState(null)
  const [busy,setBusy]=useState(false)
  const [editing,setEditing]=useState(false)
  const [error,setError]=useState('')
  const [retry,setRetry]=useState(0)
  useEffect(()=>{
    let active=true
    setError('')
    api('/api/slack').then(value=>{if(active)setStatus(value)})
      .catch(e=>{if(active)setError(e.message)})
    return ()=>{active=false}
  },[api,retry])
  async function save(data) {
    setBusy(true)
    setError('')
    try {
      const next=await api('/api/slack',data)
      setStatus(next)
      setEditing(false)
      notify(next.connected?'کانال اسلک وصل شد.':'اتصال اسلک قطع شد.')
    } catch (e) {setError(e.message)}
    finally {setBusy(false)}
  }
  function submit(e) {
    e.preventDefault()
    const {channel,token}=e.currentTarget.elements
    const data={channel:channel.value.trim(),token:token.value.trim()}
    token.value=''
    save(data)
  }
  const connected=status?.connected
  const cancel=<button type="button" disabled={busy} onClick={()=>{setEditing(false);setError('')}}>انصراف</button>
  return <section className="panel stack">
    <div className="row" style={{flexWrap:'wrap'}}>
      <Hash size={20} aria-hidden/>
      <div className="fill" style={{minWidth:105}}>
        <strong>اسلک</strong>
        <div className="muted">{connected?<><bdi>{status.workspace}</bdi> · <bdi>{status.channel}</bdi></>:'خواندن پیام‌های اخیر یک کانال'}</div>
      </div>
      {status&&!editing&&<button type="button" onClick={()=>setEditing(true)}>
        {connected?'قطع اتصال اسلک':'اتصال اسلک'}
      </button>}
    </div>
    {!status&&!error&&<small role="status">دارم اتصال رو بررسی می‌کنم…</small>}
    {error&&<p className="danger" role="alert">{error}</p>}
    {!status&&error&&<button type="button" onClick={()=>setRetry(retry+1)}>تلاش دوباره</button>}
    {editing&&connected&&<>
      <small className="muted">کلید از همراه پاک می‌شه. برای لغو خود کلید به اسلک برو.</small>
      <div className="row">
        <button type="button" className="danger" disabled={busy} onClick={()=>save({disconnect:true,binding:status.binding})}>تأیید قطع اتصال</button>
        {cancel}
      </div>
    </>}
    {editing&&!connected&&<form className="stack" autoComplete="off" onSubmit={submit}>
      <small className="muted">
        برای یک <a href="https://api.slack.com/apps" target="_blank" rel="noopener noreferrer">برنامهٔ اسلک</a> اختصاصی،
        مجوزهای <bdi>channels:read</bdi> و <bdi>channels:history</bdi> رو بده.
        برای کانال خصوصی از <bdi>groups:read</bdi> و <bdi>groups:history</bdi> استفاده کن.
        برنامه رو نصب و ربات رو به همون کانال دعوت کن.
      </small>
      <label>شناسهٔ کانال
        <input name="channel" required dir="ltr" spellCheck="false" autoCapitalize="off" disabled={busy}
          placeholder="C0123456789" pattern="[CG][A-Z0-9]{8,30}" maxLength={31}/>
      </label>
      <label>کلید ربات یا کاربر اسلک
        <input name="token" type="password" dir="ltr" required placeholder="xoxb-… / xoxp-…"
          autoComplete="new-password" spellCheck="false" maxLength={512} disabled={busy}/>
      </label>
      <small className="muted">کلید برای حساب خودت به‌صورت رمزگذاری‌شده روی سرور ذخیره می‌شه. اتصال اولیه فقط مشخصات حساب و کانال رو بررسی می‌کنه.</small>
      <div className="row">
        <button className="primary" type="submit" disabled={busy}>{busy?'در حال بررسی…':'بررسی و اتصال'}</button>
        {cancel}
      </div>
    </form>}
    {(editing||connected)&&<small className="muted">با تأیید درخواست خواندن، متن حداکثر ۱۵ پیام اخیر همین کانال به مدل متصل فرستاده می‌شه. همراه پیامی به اسلک نمی‌فرسته.</small>}
  </section>
}
