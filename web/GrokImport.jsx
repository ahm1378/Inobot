import React, { useState } from 'react'
import { FileJson } from 'lucide-react'
import { labels, maxFile, previewGrok, selectionFits } from '../api/grok-export.mjs'
import './grok-import.css'

export function GrokImport({ api, refresh, close }) {
  const [preview, show] = useState(null)
  const [picked, choose] = useState(new Set())
  const [confirmed, confirm] = useState(false)
  const [busy, wait] = useState(false)
  const [error, fail] = useState('')
  const [receipt, done] = useState(null)
  const items = preview?.items.filter((_, i) => picked.has(i)) || []
  const fits = selectionFits(items)
  const ready = items.length > 0 && fits && confirmed && !busy

  async function read(event) {
    const file = event.target.files[0]
    event.target.value = ''
    if (!file || busy) return
    wait(true)
    show(null)
    choose(new Set())
    confirm(false)
    fail('')
    try {
      if (!/\.json$/i.test(file.name) || file.size > maxFile) throw Error('یک فایل JSON تا ۵۱۲ کیلوبایت انتخاب کن.')
      const bytes = await file.arrayBuffer()
      let text
      try { text = new TextDecoder('utf-8', { fatal:true }).decode(bytes) }
      catch { throw Error('فایل باید متن UTF-8 باشه.') }
      show(previewGrok(text))
    } catch (e) { fail(e.message) }
    finally { wait(false) }
  }
  function toggle(index) {
    const next = new Set(picked)
    if (next.has(index)) next.delete(index)
    else next.add(index)
    choose(next)
    confirm(false)
    fail('')
  }
  async function save() {
    if (!ready) return
    wait(true)
    fail('')
    try {
      const result = await api('/api/grok-import', {confirmed:true, items})
      done(result)
      show(null)
      if (result.bots) {
        try { await refresh() }
        catch { fail('موارد ذخیره شدن. برای دیدن دستیارها، صفحه رو تازه کن.') }
      }
    } catch (e) { fail(e.message) }
    finally { wait(false) }
  }
  return <div className="grokImport stack">
    <strong className="row"><FileJson size={18}/>ورود از Grok Bot</strong>
    {receipt ? <>
      <div role="status">
        <p>{receipt.bots} دستیار جدید، {receipt.memories} یادداشت، {receipt.skills} مهارت و {receipt.drafts} پیش‌نویس برنامه ذخیره شد.</p>
        <p>{receipt.skipped} مورد تکراری یا هم‌نام کنار گذاشته شد.</p>
      </div>
      <small className="muted">پیش‌نویس‌ها در مهارت‌ها هستن. هیچ برنامه‌ای فعال نشده.</small>
    </> : <>
      <p>فایل <bdi dir="ltr">grok-bot-export</bdi> نسخهٔ ۱ رو روی همین دستگاه باز کن. فقط مواردی که انتخاب و تأیید می‌کنی به سرور همراه می‌رسن.</p>
      <label>انتخاب فایل JSON
        <input type="file" accept=".json,application/json" dir="ltr" disabled={busy} onChange={read}/>
      </label>
      <small className="muted">فایل‌های همراه، اتصال‌ها، گروه‌ها و زمان‌بندی‌ها منتقل نمی‌شن. متن برنامه فقط به‌صورت مهارت غیرفعال ذخیره می‌شه.</small>
      {preview && <>
        {preview.skipped > 0 && <small role="status">{preview.skipped} مورد طولانی، نامعتبر یا مشکوک به اطلاعات محرمانه حذف شد.</small>}
        {!preview.items.length ? <p role="status">موردی برای ورود پیدا نشد.</p> : <>
          <small>دستور هر دستیار در گفت‌وگوهای بعدی اون اعمال می‌شه. حافظه و مهارت‌ها بین همهٔ دستیارهای حسابت مشترک‌اند. متن رو بررسی کن و موارد خصوصی یا دستورهای نامطمئن رو انتخاب نکن.</small>
          <div className="grokItems">
            {preview.items.map(({kind, title, text}, i) => <label key={i}>
              <input type="checkbox" disabled={busy} checked={picked.has(i)} onChange={() => toggle(i)}/>
              <span><strong>{labels[kind]}</strong>{title && <bdi>{title}</bdi>}<span dir="auto">{text}</span></span>
            </label>)}
          </div>
          <label className="grokConfirm">
            <input type="checkbox" checked={confirmed} disabled={!items.length || !fits || busy} onChange={e => confirm(e.target.checked)}/>
            متن موارد انتخابی رو بررسی کردم و می‌خوام در این حساب ذخیره بشن.
          </label>
          {!fits && <small role="alert">هر بار حداکثر ۶۴ مورد و ۹۰ کیلوبایت انتخاب کن.</small>}
          <button className="primary" disabled={!ready} onClick={save}>ذخیرهٔ {items.length.toLocaleString('fa-IR')} مورد</button>
        </>}
      </>}
    </>}
    {error && <small role="alert" className="danger">{error}</small>}
    <button className="ghost" disabled={busy} onClick={close}>بازگشت به مهارت‌ها</button>
  </div>
}
