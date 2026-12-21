import React, { useState } from 'react'
import { Avatar } from './Avatar'
import './botform.css'

export const roles = {
  assistant: 'دستیار شخصی',
  researcher: 'تحقیق و مقایسه',
  developer: 'برنامه‌نویسی',
  writer: 'نوشتن و ویرایش',
}

const presets = [
  {
    name: 'برنامه‌ریز', role: 'assistant', hint: 'اولویت و زمان‌بندی',
    instructions: 'کارها رو بر اساس مهلت و اهمیت مرتب کن. برای هر کار، اولین قدم و زمان تقریبی رو بگو. اگر دو کار با هم تداخل دارن، یک راه جایگزین پیشنهاد بده.',
  },
  {
    name: 'پژوهشگر', role: 'researcher', hint: 'مقایسهٔ منابع',
    instructions: 'اول نتیجه رو در دو جمله بگو. بعد گزینه‌ها رو با معیارهای یکسان مقایسه کن. برای هر ادعا، تاریخ و لینک منبعی رو که بررسی کردی بیار. جاهایی که مدرک کافی نداری مشخص کن.',
  },
  {
    name: 'ویراستار', role: 'writer', hint: 'بازنویسی متن',
    instructions: 'متن رو با حفظ لحن و منظورم روان‌تر کن. اسم‌ها، عددها و نقل‌قول‌ها رو تغییر نده. اول نسخهٔ آمادهٔ استفاده رو بده، بعد فقط تغییرهای مهم رو توضیح بده.',
  },
  {
    name: 'بازبین کد', role: 'developer', hint: 'خطا و آزمون',
    instructions: 'بررسی کد رو از خطاهای مهم شروع کن. برای هر ایراد، محل، اثر و کوچک‌ترین اصلاح ممکن رو بگو. یک آزمون پیشنهاد بده و بگو کدوم آزمون‌ها واقعاً اجرا شدن.',
  },
]

export function BotForm({ bot, save }) {
  const [selected, select] = useState('')
  // Keep the text entered for each template when the user compares examples.
  const [drafts, setDrafts] = useState(() => Object.fromEntries([
    ['', { name: bot?.name ?? '', role: bot?.role ?? 'assistant', instructions: bot?.instructions ?? '' }],
    ...presets.map(({ name, role, instructions }) => [role, { name, role, instructions }]),
  ]))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const draft = drafts[selected]
  const active = ['running', 'waiting', 'remote'].includes(bot?.status)
  const unchanged = bot && bot.name === draft.name.trim() && bot.role === draft.role && bot.instructions === draft.instructions
  const disabled = active || busy || unchanged || !draft.name.trim()

  function change(e) {
    const { name, value } = e.target
    setDrafts(prev => ({ ...prev, [selected]: { ...prev[selected], [name]: value } }))
    setError('')
  }
  function choose(role) {
    select(role)
    setError('')
  }
  async function submit(e) {
    e.preventDefault()
    if (disabled) return
    setBusy(true)
    setError('')
    try {
      await save(bot ? { ...draft, id: bot.id } : draft)
    } catch (e) {
      setError(e.message)
    } finally {
      setBusy(false)
    }
  }

  return <form className="bot-form stack" onSubmit={submit}>
    {bot ? <div className="bot-preview row">
      <Avatar role={draft.role} name={draft.name} big/>
      <div className="fill"><strong><bdi>{draft.name.trim() || bot.name}</bdi></strong>
        <div className="muted">{roles[draft.role]}</div>
      </div>
    </div> : <div role="group" aria-label="الگوی دستیار">
      <div className="bot-choices row">
        <span className="muted fill">شروع با الگو</span>
        <button type="button" className="ghost" aria-pressed={!selected} disabled={busy} onClick={() => choose('')}>بدون الگو</button>
      </div>
      <div className="bot-presets">
        {presets.map(preset => <button key={preset.role} type="button" aria-pressed={selected === preset.role}
          disabled={busy} onClick={() => choose(preset.role)}>
          <Avatar {...preset}/>
          <span>{preset.name}<small className="muted">{preset.hint}</small></span>
        </button>)}
      </div>
    </div>}
    <div className="bot-fields">
      <label>اسم<input autoFocus name="name" dir="auto" value={draft.name} onChange={change}
        maxLength={40} required disabled={active || busy} autoComplete="off"/></label>
      <label>نقش<select name="role" value={draft.role} onChange={change} disabled={active || busy}>
        {Object.entries(roles).map(([value, name]) => <option key={value} value={value}>{name}</option>)}
      </select></label>
    </div>
    <div>
      <label>چطور کمکت کنه؟
        <textarea name="instructions" dir="auto" rows={4} maxLength={2000} value={draft.instructions}
          disabled={active || busy} onChange={change} placeholder="مثلاً گزارش‌ها رو با یک خلاصهٔ کوتاه شروع کن."/>
      </label>
      <div className="bot-help row muted">
        <small className="fill">رمز و کلید دسترسی رو اینجا ننویس.</small>
        <small>{draft.instructions.length.toLocaleString('fa-IR')} از ۲٬۰۰۰</small>
      </div>
    </div>
    {bot && <p className="muted" role="status">{active
      ? 'برای ویرایش، صبر کن کار جاری تموم بشه یا متوقفش کن.'
      : 'تغییرات برای پیام‌ها و اجرای بعدی برنامه‌های تکراری اعمال می‌شه. تاریخچهٔ گفت‌وگو حفظ می‌شه.'}</p>}
    {error && <div role="alert" className="danger">{error}</div>}
    <button className="primary" type="submit" disabled={disabled}>
      {busy ? 'در حال ذخیره…' : bot ? 'ذخیرهٔ تغییرات' : 'ساخت دستیار'}
    </button>
  </form>
}
