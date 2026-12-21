import React, { useEffect, useRef, useState } from 'react'
import { Bell, ChevronDown, Plus, RefreshCw, Trash2 } from 'lucide-react'
import './watch.css'

const time = new Intl.DateTimeFormat('fa-IR', {
  timeZone: 'Asia/Tehran', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit',
})
const labels = {
  pending: 'در انتظار بررسی', checking: 'در حال بررسی', baseline: 'بررسی اولیه انجام شد',
  unchanged: 'بدون تغییر', changed: 'متن تغییر کرده', failed: 'بررسی ناموفق بود',
}

export function Watches({ bot, api, notify, refresh }) {
  const [expanded, expand] = useState(false)
  const [items, setItems] = useState(null)
  const [adding, add] = useState(false)
  const [confirm, remove] = useState('')
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  const latest = useRef(0)
  const botId = bot.id

  async function load() {
    const request = ++latest.current
    try {
      const result = await api('/api/watches?bot=' + encodeURIComponent(botId))
      if (request === latest.current) setItems(result.items)
    } catch (e) {
      if (request === latest.current) setError(e.message)
    }
  }
  useEffect(() => {
    if (!expanded) return
    load()
    const timer = setInterval(() => { if (!document.hidden) load() }, 30000)
    return () => { ++latest.current; clearInterval(timer) }
  }, [expanded, botId])

  async function submit(action, fields) {
    if (busy) return
    setBusy(fields.id || 'new')
    setError('')
    try {
      const result = await api('/api/watches' + action, { bot: botId, ...fields })
      if (!action) add(false)
      remove('')
      notify(labels[result.status] || 'پایش حذف شد.')
      if (result.status === 'changed') await refresh()
    } catch (e) {
      setError(e.message)
    } finally {
      await load()
      setBusy('')
    }
  }

  return <details className="watches" onToggle={e => expand(e.currentTarget.open)}>
    <summary className="row"><Bell size={16}/><span className="fill">پایش تغییرات سایت</span>
      {items?.length > 0 && <small className="muted">{items.length.toLocaleString('fa-IR')}</small>}
      <ChevronDown size={16}/>
    </summary>
    <div className="stack">
      {items?.map(item => <div key={item.id} className="watch-item">
        <div className="row">
          <strong className="fill" dir="ltr">{new URL(item.url).hostname}</strong>
          <small className="muted">{item.interval === '6h' ? 'هر ۶ ساعت' : 'روزانه'}</small>
        </div>
        <div dir="ltr" className="watch-url muted">{item.url}</div>
        <div className={item.status === 'failed' ? 'danger' : ''}>
          {labels[item.status]}{item.lastAt && ' · ' + time.format(item.lastAt)}
        </div>
        {item.pending && <small>بعد از پایان کار جاری، تغییر در گفت‌وگو اعلام می‌شه.</small>}
        {item.truncated && <small>فقط ۸۰۰۰ نویسهٔ اول این صفحه بررسی می‌شه.</small>}
        <small className="muted">نوبت بعدی · {time.format(item.nextAt)}</small>
        <div className="row">
          {confirm === item.id ? <>
            <button type="button" className="danger" disabled={!!busy}
              onClick={() => submit('/remove', { id: item.id })}>حذف پایش</button>
            <button type="button" onClick={() => remove('')}>انصراف</button>
          </> : <>
            <button type="button" disabled={!!busy || item.status === 'checking'}
              onClick={() => submit('/check', { id: item.id })}>
              <RefreshCw size={13}/>{busy === item.id ? 'در حال بررسی…' : 'بررسی الان'}
            </button>
            <button type="button" className="icon" aria-label="حذف پایش" disabled={!!busy}
              onClick={() => remove(item.id)}><Trash2 size={15}/></button>
          </>}
        </div>
      </div>)}
      {!items && !error && <small role="status">در حال دریافت فهرست…</small>}
      {adding ? <form className="stack" onSubmit={e => {
        e.preventDefault()
        submit('', Object.fromEntries(new FormData(e.currentTarget)))
      }}>
        <label>نشانی صفحهٔ عمومی
          <input required autoFocus dir="ltr" type="url" name="url" maxLength={2048} autoComplete="off"
            disabled={!!busy} placeholder="https://example.org/news"/>
        </label>
        <label>فاصلهٔ بررسی‌ها
          <select name="interval" disabled={!!busy}>
            <option value="daily">هر ۲۴ ساعت</option>
            <option value="6h">هر ۶ ساعت</option>
          </select>
        </label>
        <small className="muted">با ذخیره، همین الان و سپس در هر نوبت تا ۸۰۰۰ نویسه از متن صفحه بدون مدل بررسی می‌شه. تغییرها توی همین گفت‌وگو اعلام می‌شن. لینک خصوصی یا حاوی کلید وارد نکن.</small>
        <div className="row">
          <button className="primary" disabled={!!busy}>{busy === 'new' ? 'در حال بررسی…' : 'ذخیره و شروع پایش'}</button>
          <button type="button" disabled={!!busy} onClick={() => { add(false); setError('') }}>انصراف</button>
        </div>
      </form> : <button className="newJob" type="button" disabled={!!busy}
        onClick={() => { add(true); setError('') }}><Plus size={15}/>پایش صفحهٔ جدید</button>}
      {error && <small className="danger" role="alert">{error}</small>}
    </div>
  </details>
}
