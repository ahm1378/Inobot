import React, { useEffect, useState } from 'react'
import { ChevronDown, Download, FileText, Search } from 'lucide-react'
import { normalize } from '../memory/language.mjs'
import './artifacts.css'

const date = new Intl.DateTimeFormat('fa-IR', {
  year: 'numeric', month: 'long', day: 'numeric', hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Tehran',
})

// Match only the summary format emitted by csv-report.mjs. Quoted labels can
// contain commas, doubled quotes and newlines. Keep exact decimal strings.
function summaryRows(name, text) {
  if (!/^summary-[0-9a-f]{8}\.csv$/.test(name) || text.length > 16000) return
  const header = /^"نوع",(?:"((?:[^"\r\n]|"")+)",)?"تعداد ردیف","(جمع (?:[^"\r\n]|"")+)"\r\n/.exec(text)
  if (!header) return
  const unquote = value => value.replaceAll('""', '"')
  const grouped = header[1] !== undefined
  const row = /"(گروه|جمع کل)",(?:"((?:[^"]|"")*)",)?([1-9]\d*),(-?(?:0|[1-9]\d*)(?:\.\d*[1-9])?)\r\n/y
  row.lastIndex = header[0].length
  const groups = []
  while (row.lastIndex < text.length) {
    const match = row.exec(text)
    if (!match) return
    const [, type, label, count, amount] = match
    if (grouped !== (label !== undefined) || amount === '-0') return
    if (type === 'جمع کل') {
      if (label || grouped !== !!groups.length || row.lastIndex !== text.length) return
      return { heading: unquote(header[1] || 'نوع'), sum: unquote(header[2]), groups, total: { label: type, count, amount } }
    }
    if (!label?.trim()) return
    groups.push({ label: unquote(label), count, amount })
  }
}

function SummaryTable({ report }) {
  const line = ({ label, count, amount }, i) => <tr key={i}>
    <th scope="row"><bdi>{label}</bdi></th>
    <td><bdi dir="ltr">{count}</bdi></td>
    <td><bdi dir="ltr">{amount}</bdi></td>
  </tr>
  return <div className="artifact-summary" dir="rtl" tabIndex={0} role="region" aria-label="پیش‌نمایش گزارش">
    <table aria-label="خلاصهٔ محاسبات">
      <thead><tr>
        <th scope="col"><bdi>{report.heading}</bdi></th>
        <th scope="col">تعداد ردیف</th>
        <th scope="col"><bdi>{report.sum}</bdi></th>
      </tr></thead>
      <tbody>{report.groups.map(line)}</tbody>
      <tfoot>{line(report.total, 'total')}</tfoot>
    </table>
  </div>
}

function Preview({ api, id, name }) {
  const [text, setText] = useState(null)
  const [error, setError] = useState('')
  useEffect(() => {
    let active = true
    api('/api/artifacts/file?id=' + encodeURIComponent(id))
      .then(file => { if (active) setText(file.text) })
      .catch(e => { if (active) setError(e.message) })
    return () => { active = false }
  }, [api, id])
  if (error) return <p className="danger" role="alert">{error}</p>
  if (text === null) return <small className="muted" role="status">دارم فایل رو می‌خونم…</small>
  const report = summaryRows(name, text)
  if (report) return <SummaryTable report={report}/>
  return <pre tabIndex={0}>{text.split('\n').map((line,i)=><span key={i} style={{display:'block',minHeight:'1.4em'}} dir={/[\u0600-\u06ff]{2}/u.test(line)?'rtl':'auto'}>{line}</span>)}</pre>
}

function Artifact({ api, item, details }) {
  const [expanded, setExpanded] = useState(false)
  const { name, bytes, assistant, created, id } = item
  const size = bytes.toLocaleString('fa-IR') + ' بایت'
  return <div className="artifact-card">
    <div className="row">
      <button className="artifact-open fill" onClick={() => setExpanded(!expanded)}
        aria-expanded={expanded} aria-label={'پیش‌نمایش ' + name} title={'پیش‌نمایش ' + name}>
        <FileText size={22} aria-hidden/>
        <span className="fill">
          <bdi>{name}</bdi>
          <small className="muted">{details ? <><bdi>{assistant}</bdi> · {date.format(created)} · </> : null}{size}</small>
        </span>
        <ChevronDown size={16} aria-hidden/>
      </button>
      <a className="artifact-download" href={'/api/artifacts/download?id=' + encodeURIComponent(id)}
        download title={'دانلود ' + name} aria-label={'دانلود ' + name}><Download size={18}/></a>
    </div>
    {expanded && <Preview api={api} id={id} name={name}/>}
  </div>
}

export function TurnArtifacts({ api, items }) {
  if (!items?.length) return null
  return <div className="turn-artifacts stack">
    {items.map(item => <Artifact key={item.id} api={api} item={item}/>)}
  </div>
}

export function Artifacts({ api }) {
  const [items, setItems] = useState(null)
  const [query, search] = useState('')
  const [error, setError] = useState('')
  const [attempt, retry] = useState(0)
  useEffect(() => {
    let active = true
    setError('')
    api('/api/artifacts').then(data => {
      if (active) setItems(data.items)
    }).catch(e => { if (active) setError(e.message) })
    return () => { active = false }
  }, [api, attempt])
  if (error) return <div className="stack">
    <p role="alert" className="danger">{error}</p>
    <button onClick={() => retry(attempt + 1)}>تلاش دوباره</button>
  </div>
  if (!items) return <small className="muted" role="status">دارم فهرست فایل‌ها رو می‌خونم…</small>
  if (!items.length) return <div className="artifact-empty stack">
    <FileText size={28} aria-hidden/>
    <strong>هنوز فایلی اینجا نیست</strong>
    <p className="muted">وقتی دستیار در گفت‌وگو یک فایل متنی روی میزکار ابری می‌سازه، نسخهٔ تأییدشده رو اینجا و کنار همون پیام می‌بینی.</p>
  </div>
  const term = normalize(query)
  const matches = term ? items.filter(item => normalize(item.name + ' ' + (item.assistant || '')).includes(term)) : items
  return <div className="artifacts stack">
    <p className="muted">برای پیش‌نمایش، نام فایل رو بزن. پاک کردن گفت‌وگو، نسخه‌های ذخیره‌شدهٔ اون رو از اینجا هم حذف می‌کنه. فایل‌های روی میزکار باقی می‌مونن.</p>
    {items.length >= 100 && <small role="status" className="danger">ظرفیت ۱۰۰ فایل پر شده. تا وقتی جا باز نشه، نسخهٔ تازه‌ای اینجا ذخیره نمی‌شه.</small>}
    <label className="artifact-search row"><Search size={16} aria-hidden/>
      <input type="search" dir="auto" maxLength={140} placeholder="جست‌وجو در نام فایل یا دستیار"
        aria-label="جست‌وجو در نام فایل یا دستیار" value={query} onChange={e => search(e.target.value)}/>
    </label>
    {!matches.length && <small role="status" className="muted">فایلی با این نام پیدا نشد.</small>}
    {matches.map(item => <Artifact key={item.id} api={api} item={item} details/>)}
  </div>
}
