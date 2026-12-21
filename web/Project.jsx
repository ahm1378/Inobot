import React, { useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import {
  Bookmark, BookmarkMinus, ChevronDown, CircleCheck, CircleX, Clock3, Copy, Download, ExternalLink, Eye,
  Globe2, LoaderCircle, Mail, MonitorDown, Pause, Play, RefreshCw, Split, SquareTerminal, TriangleAlert, Unlink, X,
} from 'lucide-react'
import { sendFile } from './Transfers'
import './project.css'

const states = {
  running: [LoaderCircle, 'در حال اجرا'],
  waiting: [Clock3, 'منتظر تأیید'],
  done: [CircleCheck, 'انجام شد'],
  failed: [CircleX, 'ناموفق'],
  declined: [Pause, 'متوقف شد'],
}
const number = new Intl.NumberFormat('fa-IR')
const tehran = new Intl.DateTimeFormat('fa-IR',{month:'short',day:'numeric',hour:'2-digit',minute:'2-digit',timeZone:'Asia/Tehran'})

export const parallelTitle = 'چند راه‌حل موازی'
const laneNames = {direct:'روش اول', alternate:'روش دوم', reference:'بررسی مستقل'}
const routeNames = {single:'یک روش', multi:'چند روش', expert:'مدل قوی‌تر'}
const reviewStates = {
  ready:'در صورت نیاز از حساب شخصی Antigravity کمک می‌گیرم.',
  running:'Antigravity داره یک راه‌حل مستقل آماده می‌کنه.',
  done:'Antigravity یک راه‌حل مستقل داد. مصرف سهمیهٔ حساب شخصی جدا از هزینهٔ مدل‌هاست.',
  failed:'بررسی با Antigravity کامل نشد.',
  unused:'از Antigravity استفاده نشد.'
}
const laneStates = {
  pending: [Clock3, 'در انتظار'],
  planning: [LoaderCircle, 'در حال آماده‌سازی'],
  running: [LoaderCircle, 'در حال اجرا'],
  passed: [CircleCheck, 'بررسی شد'],
  rejected: [CircleX, 'رد شد'],
  failed: [CircleX, 'ناموفق'],
  selected: [CircleCheck, 'انتخاب شد'],
  conflict: [TriangleAlert, 'نتیجه متفاوت بود'],
  stopped: [Pause, 'ناتمام'],
}

function CodeVerification({ verification, status }) {
  if (!verification) return null
  const { status: result, tested, failed } = verification
  const checking = result === 'checking' && status === 'running'
  const passed = ['verified','repaired'].includes(result) && tested > 0 && failed === 0
  const Icon = checking ? LoaderCircle : passed ? CircleCheck : TriangleAlert
  let message
  if (checking && failed > 0) message = 'از '+number.format(tested)+' آزمون اضافه، '+number.format(failed)+' مورد ناموفق بود. دارم علتش رو بررسی می‌کنم.'
  else if (checking) message = tested > 0 ? 'دارم نتیجهٔ '+number.format(tested)+' آزمون اضافه رو دوباره بررسی می‌کنم.' : 'دارم حالت‌های خاص رو جدا از آزمون‌های تو بررسی می‌کنم.'
  else if (passed) {
    message = (result === 'repaired' ? 'یک اشکال رو رفع کردم. نسخهٔ نهایی ' : 'کد ')+number.format(tested)+' آزمون اضافه رو هم گذروند.'
  } else {
    message = tested > 0 && failed > 0 ? 'از '+number.format(tested)+' آزمون اضافه، '+number.format(failed)+' مورد ناموفق بود.' :
      result === 'conflict' ? 'نتیجه‌های بررسی جداگانه با هم فرق داشتن.' :
      tested > 0 ? 'با '+number.format(tested)+' آزمون اضافه هم نتونستم نتیجه رو تأیید کنم.' : 'بررسی جداگانه به نتیجه نرسید.'
    if (status === 'failed') message += ' کدی تحویل ندادم.'
  }
  return <small className="worldVerification"><Icon size={15} aria-hidden/>{message}</small>
}

function ParallelResults({ lanes, status, reused, world }) {
  if (!lanes?.length || (status==='waiting' && !world) || (status!=='running' && lanes.every(l=>l.status==='pending'))) return null
  const single = world?.strategy==='auto' ? world.route==='single' : world?.parallel===false
  return <ul className="parallelResults" aria-label={single?'نتیجهٔ روش عادی':'مقایسهٔ روش‌ها'} aria-live="polite">
    {lanes.map(lane=>{
      const state = status!=='running' && ['pending','planning','running'].includes(lane.status) ? 'stopped' : lane.status
      const [Icon, label] = laneStates[state] || laneStates.pending
      return <li key={lane.id} data-state={state}>
        <div className="parallelLine">
          <span>{reused===lane.id?'روش ذخیره‌شده':single && lane.id==='direct'?'روش عادی':laneNames[lane.id]}</span>
          {lane.total>0 && Number.isInteger(lane.passed) && <small>
            {!world && lane.id==='reference'?number.format(lane.total)+' محاسبه':number.format(lane.passed)+' از '+number.format(lane.total)+' آزمون'}
          </small>}
          <span className="parallelStatus"><Icon size={14} aria-hidden/>{label}</span>
        </div>
        {lane.reason && <small dir="auto">{lane.reason}</small>}
      </li>
    })}
  </ul>
}

function Example({sample}) {
  if (!sample) return null
  const differs=Object.hasOwn(sample,'other')
  return <details className="parallelExample">
    <summary>{differs?'چرا یک روش رد شد؟':'یک نمونه از بررسی‌ها'}</summary>
    <div>ورودی آزمایشی</div><pre dir="ltr">{JSON.stringify(sample.input)}</pre>
    <div>جواب روش منتخب و محاسبهٔ جداگانه</div><pre dir="ltr">{JSON.stringify(sample.answer)}</pre>
    {differs&&<><div>جواب روش دیگر</div><pre dir="ltr">{JSON.stringify(sample.other)}</pre></>}
  </details>
}

async function copyResult(turn, sha256, signal) {
  const options = {signal, cache:'no-store', redirect:'error'}
  const response = await fetch('/api/project/file?'+new URLSearchParams({turn,name:'result.json'}), options)
  if (!response.ok) throw Error('نتیجه دریافت نشد. دوباره تلاش کن.')
  const file = new File([await response.blob()], 'result-'+turn+'.json')
  // sendFile hashes the bytes before it calls us and checks the destination
  // receipt. Also pin that digest to the selected result before uploading.
  await sendFile(file, async (query, upload) => {
    if (upload.headers['X-File-Sha256']!==sha256) throw Error('محتوای نتیجه تغییر کرده. فایلی نفرستادم.')
    const saved = await fetch('/api/computer/transfers'+query, {...options,...upload})
    if (!saved.ok) {
      const {error} = await saved.json().catch(()=>({}))
      throw Error(error || 'ذخیره در کامپیوتر انجام نشد.')
    }
    return saved
  }, signal)
}

function MethodActions({ item, api, notify, sync, revise }) {
  const {id, project:{parallel, world}} = item
  const [busy, setBusy] = useState('')
  const [copied, setCopied] = useState(false)
  const transfer = useRef()
  useEffect(()=>()=>transfer.current?.abort(),[])
  const remembered = (world || parallel).remembered===true
  const learned = world?.skill==='ready'
  const rememberChecks = !!world?.strategy && world.kind==='code' && ['verified','repaired'].includes(world.verification?.status)
  const Save = remembered ? BookmarkMinus : Bookmark
  const description = useId()
  async function remember() {
    if (busy) return
    setBusy('remember')
    try {
      await api('/api/project/remember', {turn:id, enabled:!remembered})
      notify(world ? (remembered?'روش ذخیره‌شده حذف شد.':'روش منتخب ذخیره شد.') :
        (remembered?'از نمونه‌های خصوصی حذف شد.':'به نمونه‌های خصوصی اضافه شد.'))
      try { await sync() }
      catch { notify('تغییر ثبت شد. نمایش وضعیت به‌روز نشد.') }
    } catch (e) { notify(e.message) }
    finally { setBusy('') }
  }
  async function copy() {
    if (busy || copied) return
    setBusy('copy')
    const controller = transfer.current = new AbortController()
    try {
      await copyResult(id, parallel.sha256, AbortSignal.any([controller.signal,AbortSignal.timeout(45000)]))
      setCopied(true)
      notify('نتیجه در پوشهٔ Transfers کامپیوتر همراه ذخیره شد.')
    } catch (e) {
      if (!controller.signal.aborted) notify(e instanceof TypeError || e.name==='TimeoutError' || e.name==='SyntaxError'
        ? 'ذخیره تأیید نشد. پوشهٔ Transfers رو بررسی کن.' : e.message)
    } finally { setBusy('') }
  }
  return <div className="parallelActions">
    <div className="projectActions row">
      {revise && item.input && (!learned||remembered) && <button type="button" onClick={()=>revise(item)} disabled={!!busy}>
        <RefreshCw size={14} aria-hidden/>تکرار با دادهٔ جدید
      </button>}
      {parallel?.transfer===true && <button type="button" onClick={copy} disabled={!!busy||copied}>
        <MonitorDown size={14} aria-hidden/>{copied?'در کامپیوتر ذخیره شد':busy==='copy'?'در حال ذخیره…':'ذخیره در کامپیوتر همراه'}
      </button>}
      <button type="button" onClick={remember} disabled={!!busy} aria-describedby={description}>
        <Save size={14} aria-hidden/>{learned?(remembered?'حذف از مهارت‌های اجرایی':'ذخیرهٔ مهارت اجرایی'):world ? (remembered?'فراموش کردن روش':'یاد گرفتن این روش') : (remembered?'حذف از نمونه‌ها':'برای دفعات بعد نگه دار')}
      </button>
    </div>
    <small id={description}>{learned ? (remembered?'برای اجرای دوباره، فقط فایل دادهٔ جدید رو انتخاب کن.':'بعد از بررسی نتیجه، کد و آزمون‌ها رو برای استفادهٔ دوباره در همین دستیار نگه دار.') : rememberChecks ?
      <>{remembered?'آزمون‌های اضافه خصوصی ذخیره شدن.':'با ذخیرهٔ این روش، آزمون‌های اضافه هم خصوصی ذخیره می‌شن.'} فقط همین دستیار برای همین درخواست و فایل‌های یکسان دوباره ازشون استفاده می‌کنه.</> :
      world ? 'اگر چند روش به یک اندازه موفق باشن، روش ذخیره‌شده رو ترجیح می‌دم. کار تازه‌ای شروع نمی‌شه.' :
      <>{remembered?'این نمونه خصوصی‌ه.':'اگر این جواب درسته، نمونه رو خصوصی نگه دار.'} این دستیار از روش، داده‌ها و جواب فقط برای بررسی دوبارهٔ همین درخواست استفاده می‌کنه.</>}</small>
  </div>
}

function publicLink(value) {
  if (!value) return null
  try {
    const url = new URL(value)
    if (url.username || url.password) return null
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
    if (url.protocol === 'https:' || (local && url.protocol === 'http:')) return url.href
  } catch {}
  return null
}

function Terminal({ log, notify }) {
  const [expanded, setExpanded] = useState(false)
  const output = useRef(null), follow = useRef(true)
  const id = useId()
  // Only follow the latest output while the reader is already at the bottom.
  useLayoutEffect(() => {
    const el = output.current
    if (expanded && follow.current) el.scrollTop = el.scrollHeight
  }, [log, expanded])
  async function copy() {
    try {
      await navigator.clipboard.writeText(log)
      notify('خروجی ترمینال کپی شد.')
    } catch { notify('متن ترمینال رو انتخاب و کپی کن.') }
  }
  return <div className="projectLog">
    <div className="row">
      <button type="button" className="fill" aria-controls={id} aria-expanded={expanded}
        onClick={() => setExpanded(!expanded)}>
        <SquareTerminal size={15} aria-hidden/>خروجی ترمینال<ChevronDown size={14} aria-hidden/>
      </button>
      <button type="button" className="icon" aria-label="کپی خروجی ترمینال" title="کپی خروجی ترمینال" onClick={copy}>
        <Copy size={14} aria-hidden/>
      </button>
    </div>
    <pre id={id} ref={output} tabIndex={0} dir="ltr" hidden={!expanded} aria-label="خروجی ترمینال"
      onScroll={({currentTarget: el}) => { follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 16 }}>
      {log}
    </pre>
  </div>
}

function Preview({ turn, close, stack }) {
  const dialog = useRef(null)
  const [revision, reload] = useState(0)
  useEffect(() => {
    const el = dialog.current
    el.showModal()
    return () => el.close()
  }, [])
  return <dialog className="projectPreview" aria-label="پیش‌نمایش برنامه" ref={dialog} onCancel={close}
    onKeyDown={e => { if (e.key === 'Escape') e.stopPropagation() }}
    onClick={e => { if (e.target === e.currentTarget) close() }}>
    <header className="row">
      <Eye size={18} aria-hidden/><strong className="fill">{stack?'تصویر اجرای آزمایشی':'پیش‌نمایش برنامه'}</strong>
      <button type="button" className="icon" title="بارگذاری دوباره" aria-label="بارگذاری دوباره"
        onClick={() => reload(n => n + 1)}><RefreshCw size={16} aria-hidden/></button>
      <button type="button" className="icon" title="بستن پیش‌نمایش" aria-label="بستن پیش‌نمایش"
        onClick={close}><X size={18} aria-hidden/></button>
    </header>
    {stack?<img key={revision} alt="تصویر اجرای آزمایشی" src={'/api/project/image?turn='+encodeURIComponent(turn)}/>:
      <iframe key={revision} title="پیش‌نمایش برنامه" sandbox="allow-scripts" referrerPolicy="no-referrer"
        src={'/api/project/preview?turn=' + encodeURIComponent(turn)}/>}
  </dialog>
}

export function Project({ item, api, notify, sync, revise }) {
  const [preview, showPreview] = useState(false)
  const [confirm, setConfirm] = useState(null)
  const [pending, setPending] = useState('')
  const [revoked, setRevoked] = useState(null)
  const { project, status, id } = item
  if (!project) return null
  const { kind, phase, steps, tests, files = [], log, background } = project
  const [State, label] = states[status] || states.running
  const canResume = project.retry === true && (status === 'declined' || status === 'failed')
  const stack=kind==='stack'
  const canPreview = (kind === 'web'||stack) && project.preview === true
  const parallel = kind === 'parallel'
  const world = kind === 'world' ? project.world : null
  const automatic = !!world?.strategy
  const canEdit = !parallel && kind!=='world' && revise && status==='done' && files.length>0
  const url = project.url === revoked ? null : publicLink(project.url)
  const title = world ? {code:'پروژهٔ نرم‌افزاری',browser:'بررسی وب',mail:'بررسی ایمیل'}[world.kind] :
    parallel ? parallelTitle : stack?'برنامه با حساب کاربری':kind === 'web' ? 'برنامهٔ وب' : 'اجرای ترمینال'
  const Mark = world?.kind==='mail' ? Mail : parallel ? Split : kind === 'terminal' || world?.kind==='code' ? SquareTerminal : Globe2

  async function change(action) {
    if (pending) return
    setPending(action)
    try {
      await api('/api/project/' + action, {turn: id})
      if (action === 'unpublish') {
        setRevoked(project.url)
        setConfirm(null)
        notify('لینک عمومی غیرفعال شد.')
      } else notify('درخواست ادامهٔ کار ثبت شد.')
      try { await sync() }
      catch { notify('درخواست ثبت شد. نمایش وضعیت به‌روز نشد.') }
    } catch (e) { notify(e.message) }
    finally { setPending('') }
  }
  async function copyLink() {
    try {
      await navigator.clipboard.writeText(url)
      notify('لینک عمومی کپی شد.')
    } catch { notify('لینک رو انتخاب و کپی کن.') }
  }

  return <section className="projectCard" aria-label={title} data-status={status}>
    <div className="row projectHeading">
      <span className="projectMark"><Mark size={18} aria-hidden/></span>
      <strong className="fill">{title}</strong>
      <span className="projectState" role="status"><State size={15} aria-hidden/>{label}</span>
    </div>
    <div className="projectProgress" role="status" aria-atomic="true">
      {phase && phase !== label && !['failed','declined'].includes(status) && <span className="fill" dir="auto">{phase}</span>}
      {world ? <>
        <small>{world.strategy==='selective'?'بازبین انتخابی':automatic ? <>خودکار{routeNames[world.route] && ' · '+routeNames[world.route]}</> : world.parallel?'چند روش':'یک روش'}</small>
        {world.checks>0 && <small>{number.format(world.checks)} {automatic && world.kind==='code'?'آزمون پروژه':'بررسی'}</small>}
        {world.calls>0 && <small>{number.format(world.calls)} درخواست به مدل{automatic && world.expertCalls>0 &&
          <> (از این تعداد، {number.format(world.expertCalls)} درخواست به مدل قوی‌تر)</>}</small>}
        {Number.isFinite(item.spend?.used) && <small>{item.spend.used.toLocaleString('fa-IR',{maximumFractionDigits:9})} دلار از اعتبار مشترک</small>}
        {world.resumes>0 && <small>{number.format(world.resumes)} بار ادامهٔ کار</small>}
        {world.learned && <small>با توجه به روش ذخیره‌شده</small>}
      </> : parallel ? <>
        {project.parallel?.offline && <small>بدون درخواست به مدل</small>}
        {project.parallel?.rounds > 1 && <small>{number.format(project.parallel.rounds)} دور</small>}
        {project.parallel?.checks > 0 && <small>{number.format(project.parallel.checks)} آزمون مشترک{status==='done'?' و یک اجرای نهایی':''}</small>}
      </> : <>
        {steps > 0 && <small>{number.format(steps)} مرحله</small>}
        {tests > 0 && <small>{number.format(tests)} {kind!=='terminal'?'بررسی':'دستور موفق'}</small>}
      </>}
    </div>
    {automatic && <div className="projectProgress" aria-live="polite">
      {world.kind==='code'&&world.recovery?.entered ?
        <span dir="auto" className="worldRecovery">{status==='done'&&world.recovery.success?
          (world.recovery.reason==='disagreement'?'اختلاف رو بررسی کردم و نتیجه در اجرای دوباره تأیید شد.':'با یک روش دیگه بررسی رو کامل کردم.') :
          status==='running'?'دارم از یک راه دیگه بررسی می‌کنم.':'بعد از تلاش دوباره هم نتیجه قطعی نشد.'}</span> :
        world.reason && <span dir="auto">{world.reason}</span>}
      {world.kind==='code' && <CodeVerification verification={world.verification} status={status}/>}
      {world.kind==='code' && world.reusedChecks===true && <small>از آزمون‌های خصوصی همین درخواست استفاده کردم.</small>}
      {world.kind==='code' && reviewStates[world.antigravityStatus] && <small>{reviewStates[world.antigravityStatus]}</small>}
      {status==='waiting' && item.approval?.name==='project_start' && world.expertAvailable===false &&
        <small>برای این کار فقط از مدل فعلی استفاده می‌کنم.</small>}
    </div>}
    {parallel && <ParallelResults lanes={project.parallel?.lanes} reused={project.parallel?.reused} status={status}/>}
    {world && <ParallelResults lanes={world.lanes} status={status} world={world}/>}
    {world?.days>1 && <div className="projectProgress">
      <small>{world.day>0?'روز '+number.format(world.day)+' از '+number.format(world.days):'بررسی روزانه برای '+number.format(world.days)+' روز'}</small>
      {world.unchanged>0 && <small>{number.format(world.unchanged)} بار بدون تغییر</small>}
      {status==='running'&&world.wake>0&&<small>بررسی بعدی {tehran.format(world.wake)} به وقت تهران</small>}
    </div>}
    {parallel && status==='done' && <Example sample={project.parallel?.example}/>}
    {parallel && status==='done' && project.parallel?.history>0 && <div className="projectProgress">
      <small>{number.format(project.parallel.history)} نمونه از کارهای قبلی هم بررسی شد.</small>
    </div>}
    {background && <div className="projectProgress">
      {status==='running'&&!world?.wake&&<small>{background.wake?'تلاش بعدی '+tehran.format(background.wake):'در پس‌زمینه تا '+tehran.format(background.until)} به وقت تهران</small>}
      {world?<small>{project.backgroundOffer==='shared'?'سقف ۰٫۱۵ دلار':'مدل روی سرور'}</small>:<small>سقف ۲۰۰ مرحله{project.backgroundOffer==='shared'?' و ۰٫۲۵ دلار':''}</small>}
      {background.waits>0&&!(world?.days>1)&&<small>{number.format(background.waits)} وقفه برای تلاش دوباره</small>}
    </div>}
    {log && <Terminal log={log} notify={notify}/>}
    {files.length > 0 && <div className="projectFiles" role="group" aria-label="دانلود فایل‌های پروژه">
      {stack?(canPreview&&<a download href={'/api/project/bundle?turn='+encodeURIComponent(id)}><Download size={14}/>دانلود کد کامل</a>):files.map(name => <a key={name} download href={'/api/project/file?turn=' + encodeURIComponent(id) + '&name=' + encodeURIComponent(name)}
        title={'دانلود ' + name} aria-label={'دانلود ' + name}>
        <Download size={14} aria-hidden/><bdi>{name}</bdi>
      </a>)}
    </div>}
    {parallel && status==='done' && project.parallel?.lanes?.some(l=>l.status==='selected') &&
      <MethodActions key={id} {...{item,api,notify,sync,revise}}/>}
    {world && status==='done' && world.method && world.checks>0 && world.skill!=='replayed' &&
      <MethodActions key={id} {...{item,api,notify,sync,revise:world.skill==='ready'?revise:null}}/>}
    {parallel && project.parallel?.offline && ['failed','declined'].includes(status) && revise && item.input &&
      <button type="button" onClick={()=>revise(item,true)}><RefreshCw size={14}/>امتحان با روش‌های تازه</button>}
    {(canPreview || canResume || canEdit) && <div className="projectActions row">
      {canPreview && <button type="button" className="primary" aria-haspopup="dialog" onClick={() => showPreview(true)}>
        <Eye size={15} aria-hidden/>پیش‌نمایش برنامه
      </button>}
      {canResume && <button type="button" className={canPreview ? '' : 'primary'} disabled={!!pending}
        onClick={() => change('resume')}><Play size={14} aria-hidden/>{pending === 'resume' ? 'در حال ادامه…' : 'ادامهٔ کار'}</button>}
      {canEdit && <button type="button" onClick={()=>revise(item)}><RefreshCw size={14}/>ساخت نسخهٔ جدید</button>}
    </div>}
    {url && <div className="projectShared">
      <div className="row">
        <strong className="fill">لینک عمومی</strong>
        <button type="button" className="icon" aria-label="کپی لینک عمومی" title="کپی لینک عمومی" onClick={copyLink}><Copy size={15} aria-hidden/></button>
        {confirm !== url && <button type="button" className="danger ghost" onClick={() => setConfirm(url)}>
          <Unlink size={14} aria-hidden/>لغو انتشار
        </button>}
      </div>
      <a href={url} target="_blank" rel="noopener noreferrer" dir="ltr" title="باز کردن نسخهٔ عمومی">
        <ExternalLink size={14} aria-hidden/>{url}
      </a>
      {confirm === url && <div className="projectActions row">
        <span>لینک عمومی غیرفعال بشه؟</span>
        <button type="button" className="danger" disabled={!!pending} onClick={() => change('unpublish')}>
          {pending === 'unpublish' ? 'در حال لغو…' : 'بله، لغو انتشار'}
        </button>
        <button type="button" disabled={!!pending} onClick={() => setConfirm(null)}>انصراف</button>
      </div>}
    </div>}
    {preview && canPreview && <Preview turn={id} stack={stack} close={() => showPreview(false)}/>}
  </section>
}

// The stream is intentionally limited to recent turns. Keep older builds
// manageable without decrypting every file on each poll.
export function ProjectLibrary({api,sync,notify,revise}){
  const [library,setLibrary]=useState(null), [expanded,setExpanded]=useState('')
  const [item,setItem]=useState(null),[removing,setRemoving]=useState('')
  const [version,refresh]=useState(0),[error,setError]=useState('')
  useEffect(()=>{
    let current=true
    setError('')
    api('/api/projects').then(result=>{if(current)setLibrary(result)}).catch(e=>{if(current)setError(e.message)})
    return ()=>{current=false}
  },[api,version])
  useEffect(()=>{
    let current=true,timer
    setItem(null)
    if(!expanded)return
    async function read(){
      try{
        const data=await api('/api/project?turn='+encodeURIComponent(expanded))
        if(current){
          setItem(data)
          if(data.status==='running'||data.status==='waiting')timer=setTimeout(read,3000)
        }
      }catch(e){if(current)setError(e.message)}
    }
    read()
    return ()=>{current=false;clearTimeout(timer)}
  },[api,expanded,version])
  async function revoke(turn) {
    try{
      await api('/api/project/remove-demo',{turn})
      setRemoving('')
      refresh(n=>n+1)
      notify('انتشار نمونه لغو شد.')
    }catch(e){notify(e.message)}
  }
  if(error)return <button onClick={()=>refresh(n=>n+1)}>نمایش دوبارهٔ پروژه‌ها</button>
  if(!library||(!library.projects.length&&!library.demos.length))return null
  return <section className="projectLibrary stack" aria-label="پروژه‌ها">
    <strong>پروژه‌ها</strong>
    {library.demos.map(({turn,url,title})=><div key={turn} className="row panel">
      <a className="fill" href={publicLink(url)} target="_blank" rel="noopener noreferrer">{title||'نمونهٔ تقسیم صورت‌حساب'} <ExternalLink size={14}/></a>
      {removing===turn?<><button className="danger" onClick={()=>revoke(turn)}>بله، لغو انتشار</button><button onClick={()=>setRemoving('')}>انصراف</button></>:
        <button onClick={()=>setRemoving(turn)}>لغو انتشار</button>}
    </div>)}
    {library.projects.map(p=><div key={p.id}>
      <button className="line" aria-expanded={expanded===p.id} onClick={()=>setExpanded(expanded===p.id?'':p.id)}>
        <span className="fill"><small className="muted">{p.bot} · {new Date(p.created).toLocaleDateString('fa-IR')}</small>
          <bdi dir="auto">{p.request}</bdi></span><ChevronDown size={16}/>
      </button>
      {expanded===p.id&&(item?.id===p.id?<Project item={{input:p.request,...item}} api={api} notify={notify} revise={revise}
        sync={async()=>{refresh(n=>n+1);await sync()}}/>:<small role="status">دارم بازش می‌کنم…</small>)}
    </div>)}
    <strong>اسناد متنی</strong>
  </section>
}
