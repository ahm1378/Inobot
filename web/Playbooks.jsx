import React, { useEffect, useState } from 'react'
import { ArrowUpLeft, CalendarClock, ChevronLeft, FileJson, PenLine, Plus, Search, Sparkles, Trash2 } from 'lucide-react'
import { normalize } from '../memory/language.mjs'
import { destinations } from './demonstration.mjs'
import { GrokImport } from './GrokImport'
import './playbooks.css'

function Library({ api, query, search, select, create, openImport, children }) {
  const [items, setItems] = useState(null)
  const [error, setError] = useState('')
  const [attempt, retry] = useState(0)
  useEffect(() => {
    let active = true
    setError('')
    api('/api/playbooks').then(result => {
      if (active) setItems(result.items)
    }).catch(e => { if (active) setError(e.message) })
    return () => { active = false }
  }, [api, attempt])
  const term = normalize(query)
  const matches = term && items ? items.filter(item =>
    normalize([item.title, item.prompt, ...item.steps].join(' ')).includes(term)) : items
  return <div className="playbooks stack">
    <div className="row">
      <strong className="fill">مهارت‌های من</strong>
      <button onClick={create}><Plus size={16}/>مهارت جدید</button>
    </div>
    {error ? <div className="row"><span role="alert" className="danger fill">{error}</span>
      <button onClick={() => retry(attempt + 1)}>تلاش دوباره</button></div>
      : !items ? <small role="status">دارم مهارت‌ها رو می‌خونم…</small>
      : !items.length ? <p className="muted">برای تکرار یک کار، زیر پاسخ دستیار «ذخیره به‌عنوان مهارت» رو بزن یا اینجا یه مهارت بساز. برای نشون دادن مراحل کار، در پنل کامپیوتر دستیار «آموزش با نمایش» رو بزن.</p>
      : <>
        <label className="playbook-search row"><Search size={16} aria-hidden/>
          <input type="search" dir="auto" aria-label="جست‌وجو در مهارت‌های من" placeholder="جست‌وجو در مهارت‌های من"
            value={query} onChange={e => search(e.target.value)} maxLength={160}/>
        </label>
        <div className="playbook-items">
          {!matches.length && <small className="muted" role="status">مهارتی با این عبارت پیدا نشد.</small>}
          {matches.map(item => <button key={item.id} className="line" onClick={() => select(item)}>
            <span className="fill"><bdi>{item.title}</bdi><small className="muted" dir="auto">{item.demonstration && destinations[item.screen] + ' · '}{item.prompt}</small></span>
            <ChevronLeft size={16}/>
          </button>)}
        </div>
      </>}
    {!term && <button className="ghost" onClick={openImport}><FileJson size={16}/>ورود از Grok Bot</button>}
    {!term && children && <div className="playbook-defaults">{children}</div>}
  </div>
}

function Steps({ steps }) {
  if (!steps.length) return null
  return <details className="playbook-steps muted">
    <summary>مراحل ثبت‌شده در گفت‌وگوی اصلی</summary>
    <p>{steps.join('، ')}</p>
    <small>این فهرست فقط برای یادآوریه و به متن دستور اضافه نمی‌شه.</small>
  </details>
}

function Editor({ item, cancel, save, busy }) {
  const [title, setTitle] = useState(item.title)
  const [prompt, setPrompt] = useState(item.prompt)
  function submit(e) {
    e.preventDefault()
    save({ id: item.id, sourceTurn: item.sourceTurn, title, prompt })
  }
  return <form className="playbooks stack" onSubmit={submit}>
    <strong>{item.id ? 'ویرایش مهارت' : item.sourceTurn ? 'ساخت مهارت از پیام' : 'مهارت جدید'}</strong>
    {item.sourceTurn && <small className="muted">متن پیام خودت رو برای دفعات بعد ویرایش کن. اطلاعات خصوصی و متن فایل‌های پیوست رو از دستور بردار. پاسخ دستیار ذخیره نمی‌شه.</small>}
    <label>نام مهارت
      <input autoFocus dir="auto" required maxLength={80} value={title} disabled={busy}
        placeholder="مثلاً جمع‌بندی جلسه" onChange={e => setTitle(e.target.value)}/>
    </label>
    <label>متن دستور
      <textarea dir="auto" rows={6} required maxLength={16000} value={prompt} disabled={busy}
        placeholder="تصمیم‌های جلسه، مسئول هر کار و مهلتش رو در یک جدول بنویس." onChange={e => setPrompt(e.target.value)}/>
    </label>
    <Steps steps={item.steps}/>
    <div className="row">
      <button className="primary fill" disabled={busy || !title.trim() || !prompt.trim()}>ذخیرهٔ مهارت</button>
      <button type="button" disabled={busy} onClick={cancel}>انصراف</button>
    </div>
  </form>
}

function Review({ item, bot, draft, fill, schedule, compileSkill, edit, remove, back, busy }) {
  const [prompt, setPrompt] = useState(item.prompt)
  const [confirm, setConfirm] = useState(false)
  const input = prompt.trim()
  const message = draft ? draft + '\n\n' + input : input
  const limit = item.screen === 'computer' ? 3500 : 16000
  const schedulable = !item.demonstration || item.screen === 'computer'
  if (confirm) return <div className="playbooks stack">
    <strong>مهارت «<bdi>{item.title}</bdi>» حذف بشه؟</strong>
    <p className="muted">برنامه‌های تکراری قبلی همچنان اجرا می‌شن. برای توقف هر برنامه، از پنل کامپیوتر دستیار حذفش کن.</p>
    <div className="row">
      <button className="danger" disabled={busy} onClick={remove}>حذف مهارت</button>
      <button disabled={busy} onClick={() => setConfirm(false)}>انصراف</button>
    </div>
  </div>
  return <div className="playbooks stack">
    <div className="row">
      <strong className="fill"><bdi>{item.title}</bdi></strong>
      <button className="icon" aria-label="ویرایش مهارت" title="ویرایش مهارت" onClick={edit}><PenLine size={17}/></button>
      <button className="icon danger" aria-label="حذف مهارت" title="حذف مهارت" onClick={() => setConfirm(true)}><Trash2 size={17}/></button>
    </div>
    <Steps steps={item.steps}/>
    {item.demonstration ? <small>آموزش با نمایش · {destinations[item.screen]}. متن مراحل و نتیجهٔ مورد انتظار رو بررسی کن. دستیار از این دستور استفاده می‌کنه و کلیک‌ها رو بازپخش نمی‌کنه.</small>
      : item.screen==='computer'&&<small>این مهارت روی کامپیوتر شخصی اجرا می‌شه. نام تازه‌ای برای فایل انتخاب کن.</small>}
    <label>دستور این بار برای «<bdi>{bot.name}</bdi>»
      <textarea dir="auto" rows={6} maxLength={16000} value={prompt} onChange={e => setPrompt(e.target.value)}/>
    </label>
    <small className="muted">تغییر این متن روی مهارت ذخیره‌شده اثر نداره. پیش از ارسال پیام یا ثبت برنامه می‌تونی دوباره مرورش کنی.</small>
    {message.length > limit && <small role="alert">مجموع متن و پیش‌نویس می‌تونه حداکثر {limit.toLocaleString('fa-IR')} نویسه باشه.</small>}
    {schedulable && input.length > 2000 && <small role="alert">برای زمان‌بندی، متن این بار رو به حداکثر ۲۰۰۰ نویسه برسون.</small>}
    <div className="row playbook-actions" style={{flexWrap:'wrap'}}>
      <button className="primary fill" disabled={!input || message.length > limit} onClick={() => fill(message,item.screen)}>
        <ArrowUpLeft size={16}/>{draft ? 'افزودن به پیش‌نویس' : 'انتقال به پیام'}
      </button>
      {schedulable && <button disabled={!input || input.length > 2000} onClick={() => schedule(input,item.screen)}><CalendarClock size={16}/>زمان‌بندی</button>}
      {compileSkill && <button type="button" disabled={!input} onClick={() => compileSkill({ target: item.screen, title: item.title, prompt: input })}>
        <Sparkles size={15}/>نسخهٔ اجرایی صفر‌دلاری
      </button>}
    </div>
    <button className="ghost" onClick={back}>بازگشت به مهارت‌ها</button>
  </div>
}

export function Playbooks({ api, notify, bot, fill, draft = '', schedule, compileSkill, source, refresh, children }) {
  const [query, search] = useState('')
  const [importing, showImport] = useState(false)
  const [selected, select] = useState(() => source?.status === 'done' ? {
    sourceTurn: source.id, title: '', prompt: source.input,
    steps: [...new Set(source.events)].filter(label => label !== 'درخواست نامعتبر اجرا نشد'),
  } : null)
  const [editing, edit] = useState(Boolean(selected))
  const [busy, setBusy] = useState(false)
  async function change(path, body) {
    if (busy) return
    setBusy(true)
    try {
      const saved = await api(path, body)
      const removed = path.endsWith('/remove')
      search('')
      select(removed ? null : saved)
      edit(false)
      notify(removed ? 'مهارت حذف شد.' : 'مهارت ذخیره شد.')
    } catch (e) { notify(e.message) }
    finally { setBusy(false) }
  }
  if (importing) return <GrokImport {...{ api, refresh }} close={() => showImport(false)}/>
  if (editing) return <Editor item={selected} busy={busy} save={data => change('/api/playbooks', data)}
    cancel={() => { if (!selected.id) select(null); edit(false) }}/>
  if (selected) return <Review item={selected} {...{ bot, draft, fill, schedule, compileSkill, busy }} edit={() => edit(true)}
    remove={() => change('/api/playbooks/remove', { id: selected.id })} back={() => select(null)}/>
  return <Library {...{ api, query, search, select }} openImport={() => showImport(true)} create={() => {
    select({ title: '', prompt: '', steps: [] })
    edit(true)
  }}>{children}</Library>
}
