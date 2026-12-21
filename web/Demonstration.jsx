import React, { useEffect, useRef, useState } from 'react'
import { CircleDot, GraduationCap, Pause, Play, Sparkles, Undo2, X } from 'lucide-react'
import { addStep, destinations, instructions, maxSteps } from './demonstration.mjs'
import './demonstration.css'

export function useDemonstration(target, enabled) {
  const [draft, setDraft] = useState(null)
  useEffect(() => { setDraft(null) }, [target, enabled])
  function accepted(action) {
    if (draft?.phase !== 'recording' || draft.target !== target) return
    const steps = addStep(draft.steps, target, action)
    if (steps === draft.steps) return
    // A delayed response must not revive a discarded draft or cross sessions.
    setDraft(current => current === draft ? { ...draft, steps } : current)
  }
  return { draft: enabled && draft?.target === target ? draft : null, setDraft, accepted }
}

function Review({ draft, cancel, saved, compileSkill, api }) {
  const dialog = useRef()
  const [title, setTitle] = useState('')
  const [text, setText] = useState(() => draft.steps.join('\n'))
  const [result, setResult] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const prompt = instructions(text, result)
  const limit = draft.target === 'computer' ? 3500 : 16000
  const unfinished = /\[[^\]\n]+\]/u.test(text)
  const ready = title.trim() && text.trim() && result.trim() && !unfinished && prompt.length <= limit
  useEffect(() => {
    const el = dialog.current
    el.showModal()
    return () => el.close()
  }, [])
  async function submit(event) {
    event.preventDefault()
    if (!ready || busy) return
    setBusy(true)
    setError('')
    try {
      await api('/api/playbooks', { title, prompt, demonstration: draft.target })
      saved()
    } catch (e) { setError(e.message); setBusy(false) }
  }
  return <dialog ref={dialog} aria-label="بازبینی آموزش" onCancel={e => { if (busy) e.preventDefault(); else cancel() }}>
    <header className="row"><strong className="fill">بازبینی آموزش · {destinations[draft.target]}</strong>
      <button className="icon" aria-label="لغو آموزش" disabled={busy} onClick={cancel}><X size={18}/></button>
    </header>
    <form className="modalBody playbooks stack" onSubmit={submit} autoComplete="off">
      <label>نام مهارت
        <input autoFocus required maxLength={80} disabled={busy} dir="auto" value={title} onChange={e => setTitle(e.target.value)}/>
      </label>
      <label>مراحل کار، هر مرحله در یک خط
        <textarea rows={6} required maxLength={limit} disabled={busy} dir="auto" value={text} onChange={e => setText(e.target.value)}/>
      </label>
      <small className="muted">{unfinished && 'جای عبارت‌های داخل کروشه، جزئیات کار رو بنویس و کروشه‌ها رو بردار. '}مرحله‌های اضافی رو پاک کن. رمز، کد و نشانی خصوصی ننویس.</small>
      <label>از کجا بفهمیم کار انجام شده؟
        <input required maxLength={400} disabled={busy} dir="auto" value={result} placeholder="مثلاً نام و قیمت سه کالا در گزارش دیده بشه" onChange={e => setResult(e.target.value)}/>
      </label>
      <details className="teachingPreview"><summary>مرور متن نهایی مهارت</summary><p dir="auto">{prompt}</p></details>
      {prompt.length > limit && <small role="alert">متن نهایی حداکثر {limit.toLocaleString('fa-IR')} نویسه جا داره.</small>}
      {error && <small className="danger" role="alert">{error}</small>}
      <div className="row" style={{flexWrap:'wrap'}}>
        <button className="primary fill" disabled={!ready || busy}>ذخیرهٔ مهارت</button>
        {compileSkill && <button type="button" disabled={!ready || busy} onClick={() => compileSkill({ target: draft.target, title: title.trim(), prompt })}>
          <Sparkles size={15}/>ساخت برنامهٔ اجرایی صفر‌دلاری
        </button>}
        <button type="button" disabled={busy} onClick={cancel}>انصراف</button>
      </div>
    </form>
  </dialog>
}

export function Demonstration({ draft, setDraft, target, busy, api, saved, compileSkill }) {
  const cancel = () => setDraft(null)
  if (!draft) return <button className="ghost teachStart" onClick={() => setDraft({ phase: 'intro', target, steps: [] })}>
    <GraduationCap size={16}/>آموزش با نمایش
  </button>
  const { phase, steps } = draft
  const change = phase => setDraft({ ...draft, phase })
  if (phase === 'intro') return <div className="teaching stack">
    <strong>آموزش با نمایش در {destinations[target]}</strong>
    <small>فقط نوع حرکت‌هایی که از این پنل انجام می‌دی ثبت می‌شه. تصویر، متن تایپ، نشانی و محل کلیک وارد مهارت نمی‌شن. بعد از بازبینی می‌تونی دستور رو ذخیره کنی.</small>
    <div className="row">
      <button className="primary" disabled={busy} onClick={() => change('recording')}>شروع ثبت مراحل</button>
      <button className="ghost" onClick={cancel}>انصراف</button>
    </div>
  </div>
  if (phase === 'review') return <Review draft={draft} cancel={cancel} api={api} saved={() => { cancel(); saved() }}
    compileSkill={compileSkill ? info => { cancel(); compileSkill(info) } : undefined}/>
  const full = steps.length >= maxSteps
  const paused = phase === 'paused'
  return <div className="teaching stack">
    <div className="row">
      <strong className="fill" role="status"><CircleDot size={13}/>
        {full ? 'ظرفیت تکمیل شد' : paused ? 'ثبت متوقف شد' : 'در حال ثبت'} · {steps.length.toLocaleString('fa-IR')} مرحله
      </strong>
      {!full && <button className="icon" disabled={busy} aria-label={paused ? 'ادامهٔ ثبت' : 'توقف موقت'} onClick={() => change(paused ? 'recording' : 'paused')}>{paused ? <Play size={15}/> : <Pause size={15}/>}</button>}
      <button className="icon" disabled={busy || !steps.length} aria-label="حذف آخرین مرحله" onClick={() => setDraft({ ...draft, steps: steps.slice(0, -1) })}><Undo2 size={15}/></button>
      <button className="icon" aria-label="لغو آموزش" onClick={cancel}><X size={16}/></button>
    </div>
    <div className="row">
      <small className="muted fill">{steps.at(-1) || (target === 'browser' ? 'یک صفحه یا پیوند باز کن.' : 'برای کلیک و تایپ، کنترل دستی رو بزن.')}</small>
      <button className="primary" disabled={busy || !steps.length} onClick={() => change('review')}>پایان و بازبینی</button>
    </div>
  </div>
}
