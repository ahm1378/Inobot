import React, { useEffect, useState } from 'react'
import { CalendarClock, ChevronDown, Plus, Trash2 } from 'lucide-react'
import './watch.css'

const time = new Intl.DateTimeFormat('fa-IR', { dateStyle: 'medium', timeStyle: 'short' })

export function Reminders({ api, bot, notify }) {
  const [expanded, expand] = useState(false)
  const [items, setItems] = useState(null)
  const [adding, add] = useState(false)
  const [confirm, remove] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [version, refresh] = useState(0)

  useEffect(() => {
    if (!expanded) return
    let active = true, timer
    async function load() {
      try {
        const result = await api('/api/reminders?bot=' + encodeURIComponent(bot.id))
        if (active) setItems(result.items)
      } catch (e) { if (active) setError(e.message) }
      if (active) timer = setTimeout(load, 15000)
    }
    load()
    return () => { active = false; clearTimeout(timer) }
  }, [api, expanded, bot.id, version])

  async function submit(data) {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      await api(data.id ? '/api/reminders/remove' : '/api/reminders', { bot: bot.id, ...data })
      if (!data.id) add(false)
      remove('')
      refresh(value => value + 1)
      notify(data.id ? 'یادآوری حذف شد.' : 'یادآوری ثبت شد.')
    } catch (e) { setError(e.message) }
    finally { setBusy(false) }
  }

  return <details className="watches" onToggle={e => expand(e.currentTarget.open)}>
    <summary className="row"><CalendarClock size={16}/><span className="fill">یادآوری یک‌باره</span>
      <ChevronDown size={16}/>
    </summary>
    <div className="stack">
      <small className="muted">ساعت‌ها به وقت این دستگاهه. یادآوری فقط در همین گفت‌وگو ظاهر می‌شه و هزینهٔ مدل نداره.</small>
      {!items && !error && <small role="status">در حال دریافت فهرست…</small>}
      {items?.map(item => <div key={item.id} className="watch-item">
        <p dir="auto">{item.input}</p>
        <div className="row">
          {confirm === item.id ? <>
            <button type="button" className="danger" disabled={busy} onClick={() => submit({ id: item.id })}>حذف یادآوری</button>
            <button type="button" disabled={busy} onClick={() => remove('')}>انصراف</button>
          </> : <>
            <small className="muted">{time.format(item.at)}{item.at <= Date.now() && ' · در انتظار نمایش'}</small>
            <button type="button" className="icon" aria-label="حذف یادآوری" disabled={busy}
              onClick={() => remove(item.id)}><Trash2 size={15}/></button>
          </>}
        </div>
      </div>)}
      {adding ? <form className="stack" onSubmit={e => {
        e.preventDefault()
        const form = new FormData(e.currentTarget)
        submit({ input: form.get('input'), at: Date.parse(form.get('at')) })
      }}>
        <label>متن یادآوری
          <textarea required autoFocus rows={3} dir="auto" name="input" maxLength={2000}
            disabled={busy} placeholder="مثلاً به سارا زنگ بزنم"/>
        </label>
        <label>تاریخ و ساعت به وقت این دستگاه
          <input required type="datetime-local" dir="ltr" name="at" disabled={busy}/>
        </label>
        <div className="row">
          <button className="primary" disabled={busy}>ثبت یادآوری</button>
          <button type="button" disabled={busy} onClick={() => { add(false); setError('') }}>انصراف</button>
        </div>
      </form> : <button type="button" className="newJob" disabled={busy}
        onClick={() => { add(true); remove(''); setError('') }}><Plus size={15}/>یادآوری جدید</button>}
      {error && <small className="danger" role="alert">{error}</small>}
    </div>
  </details>
}
