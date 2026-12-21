import React, { useEffect, useRef, useState } from 'react'
import { ArrowLeft, ArrowLeftRight, ChevronDown } from 'lucide-react'
import './handoff.css'

function Editor({ item, choices, api, open, notify, onServer, careful, close }) {
  const [bot, choose] = useState('')
  const [input, edit] = useState(() => {
    const text = item.output.trim()
    const excerpt = text.length <= 2000 ? text : text.slice(0, 1999).replace(/[\uD800-\uDBFF]$/, '') + '…'
    return 'این نتیجه رو بررسی کن و برای قدم بعدی پیشنهاد بده.\n\n' + excerpt
  })
  const [reviewed, review] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const form = useRef(null)
  const destination = choices.find(b => b.id === bot)
  const ready = destination && input.trim() && reviewed && !busy

  useEffect(() => {
    form.current.scrollIntoView({ block: 'nearest' })
    form.current.querySelector('select').focus({ preventScroll: true })
  }, [])

  async function submit(event) {
    event.preventDefault()
    if (!ready) return
    setError('')
    setBusy(true)
    try {
      const result = await api('/api/handoff', { turn: item.id, bot, input, onServer, careful })
      close()
      open(result.bot)
      notify('پیام برای «' + destination.name + '» فرستاده شد.')
    } catch (e) {
      setError(e.message)
      review(false)
      setBusy(false)
    }
  }

  return <form ref={form} className="handoff-editor" onSubmit={submit}>
    <label>دستیار مقصد
      <select value={bot} required disabled={busy} onChange={e => { choose(e.target.value); review(false) }}>
        <option value="">انتخاب کن</option>
        {choices.map(b => <option key={b.id} value={b.id}>{b.name}</option>)}
      </select>
    </label>
    <label>درخواست و خلاصهٔ کار
      <textarea dir="auto" rows={5} required disabled={busy} maxLength={16000}
        value={input} onChange={e => { edit(e.target.value); review(false) }}/>
    </label>
    <small className="muted">{item.output.trim().length > 2000 && 'فقط ابتدای پاسخ در پیش‌نویس اومده. '}
      فقط متن این کادر به‌عنوان پیام عادی در گفت‌وگوی مقصد ثبت می‌شه. اطلاعات خصوصی رو قبل از ارسال بردار.
    </small>
    <label className="handoff-review">
      <input type="checkbox" required disabled={busy || !destination || !input.trim()}
        checked={reviewed} onChange={e => review(e.target.checked)}/>متن و مقصد رو بررسی کردم
    </label>
    {error && <span className="danger" role="alert">{error}</span>}
    <div className="row">
      <button className="primary" type="submit" disabled={!ready}>
        {busy ? 'در حال ارسال…' : 'ارسال و شروع کار'}<ArrowLeft size={15} aria-hidden/>
      </button>
      <button className="ghost" type="button" disabled={busy} onClick={close}>انصراف</button>
    </div>
  </form>
}

export function Handoff({ item, bot, bots, api, open, notify, onServer, careful }) {
  const [expanded, expand] = useState(false)
  const { from, to = [] } = item.handoff || {}
  const choices = bots.filter(b => b.id !== bot.id)
  const canSend = item.status === 'done' && choices.length > 0
  if (!from && !to.length && !canSend) return null
  return <div className="handoff">
    <div className="handoff-links">
      {from && <button type="button" onClick={() => open(from.bot)}>از <bdi>{from.name}</bdi></button>}
      {to.map(target => <button key={target.id} type="button" onClick={() => open(target.bot)}>
        به <bdi>{target.name}</bdi>
      </button>)}
      {canSend && <button type="button" className="ghost" aria-expanded={expanded} disabled={expanded}
        onClick={() => expand(true)}>
        <ArrowLeftRight size={14} aria-hidden/>ادامه با دستیار دیگر<ChevronDown size={13} aria-hidden/>
      </button>}
    </div>
    {canSend && expanded && <Editor item={item} choices={choices} api={api} open={open}
      notify={notify} onServer={onServer} careful={careful} close={() => expand(false)}/>}
  </div>
}
