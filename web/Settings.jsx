import {googleClient} from './google-client.mjs'
import React, { useEffect, useRef, useState } from 'react'
import {Slack} from './Slack'
import {Coding,CodingSetup,codingProviders} from './Coding'
import {MacSession} from './Screen'
import { ArrowUpLeft, Bot, BookOpen, Copy, Cpu, Laptop, Mail, Monitor, RefreshCw, Search, Send } from 'lucide-react'

const providers = {
  openrouter: { title: 'OpenRouter', model: 'google/gemini-3.5-flash', url: 'https://openrouter.ai/settings/keys' },
  gemini: { title: 'Gemini', model: 'gemini-3.5-flash', url: 'https://aistudio.google.com/api-keys' },
}
const wrap = { minWidth: 0, overflowWrap: 'anywhere' }
const dollar = amount => Number(amount).toLocaleString('fa-IR', { maximumFractionDigits: Math.abs(amount) < 0.0001 ? 9 : 4 })

function External({ href, children }) {
  if (!/^https?:\/\//i.test(href)) return null
  return <a href={href} target="_blank" rel="noopener noreferrer" style={{ color: 'inherit' }}>
    {children} <ArrowUpLeft size={14} aria-hidden />
  </a>
}

function Line({ icon: Icon, title, description, children }) {
  return <div className="row" style={{ flexWrap: 'wrap' }}>
    <Icon size={20} aria-hidden />
    <div className="fill" style={{ ...wrap, minWidth: 90 }}>
      <strong><bdi>{title}</bdi></strong>
      {description && <div className="muted" style={wrap}>{description}</div>}
    </div>
    {children}
  </div>
}

function Disconnect({ title, busy, onRemove }) {
  const [confirm, setConfirm] = useState(false)
  return confirm ? <div className="row" style={{ flexWrap: 'wrap' }}>
    <button className="danger" disabled={busy} onClick={onRemove}>تأیید قطع اتصال</button>
    <button disabled={busy} onClick={() => setConfirm(false)}>انصراف</button>
  </div> : <button disabled={busy} aria-label={'قطع اتصال ' + title} onClick={() => setConfirm(true)}>
    قطع اتصال
  </button>
}

function CopyLine({ text, title, notify }) {
  async function copy() {
    try {
      await navigator.clipboard.writeText(text)
      notify('کپی شد.')
    } catch { notify('متن را انتخاب کن و کپی بگیر.') }
  }
  return <div className="row" style={wrap}>
    <code dir="ltr" className="fill" style={{ ...wrap, userSelect: 'all', textAlign: 'left', whiteSpace: 'pre-wrap' }}>{text}</code>
    <button type="button" className="icon" aria-label={'کپی ' + title} title={'کپی ' + title} onClick={copy}>
      <Copy size={17} aria-hidden />
    </button>
  </div>
}

function PairCode({ text, expiresAt, refresh, notify, clear }) {
  const refreshRef = useRef(refresh)
  refreshRef.current = refresh
  useEffect(() => {
    let closed = false
    let timer
    async function update() {
      if (closed) return
      try { await refreshRef.current() } catch { /* The next check can recover. */ }
      if (!closed) timer = setTimeout(update, 4500)
    }
    timer = setTimeout(update, 3000)
    const expiry = setTimeout(clear, Math.max(0, expiresAt - Date.now()))
    return () => { closed = true; clearTimeout(timer); clearTimeout(expiry) }
  }, [expiresAt, clear])
  return <div className="stack" role="status">
    <CopyLine text={text} title="کد اتصال" notify={notify} />
    <small className="muted">تا ساعت {new Date(expiresAt).toLocaleTimeString('fa-IR', { hour: '2-digit', minute: '2-digit' })} معتبر است. این کد فقط برای خودت است.</small>
  </div>
}

function AccountForm({ current, rakazoUrl, busy, submit, close }) {
  const [provider, setProvider] = useState(providers[current?.provider] ? current.provider : 'openrouter')
  const [model, setModel] = useState(current?.model || providers[provider].model)
  const [key, setKey] = useState('')
  const source = providers[provider]
  function change(event) {
    const next = event.target.value
    setProvider(next)
    setModel(next === current?.provider ? current.model : providers[next].model)
    setKey('')
  }
  function save(event) {
    event.preventDefault()
    const value = { key: key.trim() }
    if (!rakazoUrl) Object.assign(value, { provider, model: model.trim() || source.model })
    submit(value)
  }
  return <form className="stack" autoComplete="off" onSubmit={save}>
    {!rakazoUrl && <select aria-label="سرویس پاسخ‌گو" value={provider} onChange={change} disabled={busy}>
      {Object.entries(providers).map(([id, item]) => <option key={id} value={id}>{item.title}</option>)}
    </select>}
    <label className="stack">
      <span className="row">
        <span className="fill">کلید دسترسی</span>
        <External href={rakazoUrl || source.url}>{rakazoUrl ? 'باز کردن راکازو' : 'گرفتن کلید'}</External>
      </span>
      <input type="password" dir="ltr" value={key} required onChange={e => setKey(e.target.value)}
        autoComplete="off" spellCheck={false} aria-label="کلید دسترسی" disabled={busy} />
    </label>
    {rakazoUrl
      ? <small className="muted">در تنظیمات راکازو، از بخش API keys یک کلید شخصی بگیر. با آن به دستیارهای حسابت دسترسی می‌دهی.</small>
      : <details>
        <summary style={{ cursor: 'pointer' }}>تغییر مدل</summary>
        <input style={{ width: '100%', marginTop: 8 }} dir="ltr" aria-label="نام مدل" spellCheck={false}
          disabled={busy} placeholder={source.model} value={model} onChange={e => setModel(e.target.value)} />
      </details>}
    <div className="row">
      <button type="submit" className="primary" disabled={!key.trim() || busy}>ذخیره</button>
      <button type="button" disabled={busy} onClick={close}>انصراف</button>
    </div>
  </form>
}

export const serviceNames = new Map([['docs','مستندات OpenAI'],['learn','راهنمای مایکروسافت']])
function Service({ service: { id, connected, tools, publicUrl }, busy, save }) {
  const [edit, toggle] = useState(false)
  const publicDocs = serviceNames.has(id)
  const title = publicUrl ? new URL(publicUrl).host : serviceNames.get(id) || id
  const description = connected ? 'متصل است' : publicDocs ? 'جست‌وجو در منابع رسمی' : tools.length.toLocaleString('fa-IR')+' ابزار در دسترس'
  return <div className="panel stack">
    <Line icon={BookOpen} title={title} description={description}>
      {connected ? <Disconnect title={title} busy={busy} onRemove={()=>save('/api/service',{id,disconnect:true})}/> :
        !edit && <button disabled={busy} onClick={()=>publicDocs?save('/api/service',{id}):toggle(true)}>اتصال</button>}
    </Line>
    {publicUrl&&<details className="cfConnected">
      <summary>{tools.length.toLocaleString('fa-IR')} ابزار متصل</summary>
      <bdi dir="ltr">{publicUrl}</bdi>
      {tools.map(tool=><bdi key={tool} dir="ltr">{tool}</bdi>)}
    </details>}
    {!connected&&edit&&<form className="stack" autoComplete="off" onSubmit={e=>{
      e.preventDefault()
      save('/api/service',{id,token:e.currentTarget.elements.token.value.trim()},()=>toggle(false))
    }}>
      <label>کلید اتصال، در صورت نیاز<input name="token" dir="ltr" type="password" autoComplete="off" disabled={busy}/></label>
      <div className="row"><button className="primary" disabled={busy}>اتصال</button>
        <button type="button" disabled={busy} onClick={()=>toggle(false)}>انصراف</button></div>
    </form>}
  </div>
}

function Setup({ channel, notify, busy, save }) {
  const gmail=channel==='gmail'
  const [reading,wait]=useState(false)
  const [note,setNote]=useState('')
  async function importClient(e){
    const input=e.currentTarget,form=input.form,file=input.files[0]
    input.value=''
    if(!file)return
    wait(true)
    setNote('')
    form.elements.clientId.value=''
    form.elements.clientSecret.value=''
    try{
      if(file.size>20000)throw Error('فایل تنظیمات برنامهٔ وب گوگل رو انتخاب کن.')
      const pair=googleClient(await file.text(),location.origin)
      form.elements.clientId.value=pair.clientId
      form.elements.clientSecret.value=pair.clientSecret
      setNote('آدرس بازگشت تأیید شد. برای ثبت، ذخیره و فعال‌سازی رو بزن.')
    }catch(error){setNote(error.message)}
    finally{wait(false)}
  }
  function submit(e){
    e.preventDefault()
    const data=Object.fromEntries(new FormData(e.currentTarget))
    for (const key of Object.keys(data)) data[key]=data[key].trim()
    save('/api/setup',{channel,...data},()=>notify('آماده‌ست. حالا حساب خودت رو وصل کن.'))
  }
  return <details>
    <summary>راه‌اندازی {gmail?'گوگل':'تلگرام'} برای اعضا</summary>
    <form className="stack" autoComplete="off" onSubmit={submit}>
      {gmail?<><small className="muted">در گوگل کلاد، سرویس‌های موردنیازت مثل <External href="https://console.cloud.google.com/apis/library/gmail.googleapis.com">جیمیل</External>، <External href="https://console.cloud.google.com/apis/library/calendar-json.googleapis.com">تقویم</External> و <External href="https://console.cloud.google.com/apis/library/drive.googleapis.com">درایو</External> رو فعال کن و یک <External href="https://console.cloud.google.com/auth/clients">برنامهٔ وب</External> بساز. این آدرس رو برای بازگشت از گوگل وارد کن.</small>
        <CopyLine text={location.origin+'/api/gmail/callback'} title="آدرس بازگشت" notify={notify}/>
        <label>انتخاب فایل تنظیمات گوگل<input type="file" accept=".json,application/json" disabled={busy||reading} onChange={importClient}/></label>
        <small className="muted" role="status">{note||'فایل برنامهٔ وب گوگل رو انتخاب کن یا دو کادر زیر رو دستی پر کن. فقط این دو مقدار بعد از ذخیره به سرور همراه می‌رن.'}</small>
        <label>شناسهٔ برنامه<input type="text" name="clientId" autoComplete="off" required spellCheck="false" dir="ltr" placeholder="Client ID"/></label>
        <label>کلید خصوصی برنامه<input type="password" name="clientSecret" autoComplete="new-password" required dir="ltr" placeholder="Client secret"/></label>
      </>:<><small className="muted">در <External href="https://t.me/BotFather">BotFather</External> با دستور <bdi dir="ltr">/newbot</bdi> یک ربات مخصوص همراه بساز. کلیدش رو فقط اینجا وارد کن.</small>
        <label>کلید ربات<input type="password" name="token" autoComplete="new-password" required dir="ltr"/></label></>}
      <small className="muted">هر نفر جداگانه حسابش رو وصل می‌کنه. برای تغییر این تنظیمات بعد از ثبت، به سرور نیاز داری.</small>
      <button className="primary" type="submit" disabled={busy||reading}>ذخیره و فعال‌سازی</button>
    </form>
  </details>
}

function Connections({ profile, api, refresh, notify, busy, run, save, findConnection }) {
  const { model, gmail, telegram, rakazo, budget } = profile
  const [google,setGoogle]=useState({read:false,drafts:false,calendar:false,drive:false})
  const access={read:'خواندن و جست‌وجوی ایمیل',drafts:'پیش‌نویس و ارسال با تأیید شما',calendar:'دیدن برنامه‌های تقویم اصلی',drive:'جست‌وجو با ابتدای نام فایل در درایو'}
  const [editing, setEditing] = useState(null)
  const [link, setLink] = useState(null)
  const [balance, setBalance] = useState(null)
  const [checking, setChecking] = useState(false)
  const checkBalance = () => run(async () => {
    setChecking(true)
    setBalance(null)
    try {
      const result = await api('/api/pool/balance', {})
      setBalance(result.balance)
    } finally { setChecking(false) }
  })
  const close = () => setEditing(null)
  useEffect(() => { if (telegram.connected) setLink(null) }, [telegram.connected])
  const disconnect = (channel, title) => <Disconnect title={title} busy={busy}
    onRemove={() => save('/api/disconnect', { channel }, close)} />
  const setup = (kind, label) => editing === kind ? null : <button
    className={kind === 'model' && !model ? 'primary' : undefined}
    disabled={busy} onClick={() => setEditing(kind)}>{label}</button>
  const botName = rakazo.bots?.find(b => b.id === rakazo.bot)?.name
  const inactive = 'هنوز فعال نشده'
  return <div className="stack">
    {findConnection&&<button type="button" className="cfLaunch" disabled={busy} onClick={()=>findConnection()}>
      <Search size={17}/>پیدا کردن راه اتصال
    </button>}
    {profile.services?.filter(service=>service.publicUrl).map(service=><Service key={service.id} service={service} busy={busy} save={save}/>)}
    <div className="panel stack">
      <Line icon={Cpu} title="مدل شخصی" description={model ? providers[model.provider]?.title : 'OpenRouter یا Gemini'}>
        {setup('model', model ? 'تغییر' : 'اتصال مدل')}
      </Line>
      {editing === 'model'
        ? <AccountForm current={model} busy={busy} close={close} submit={args => save('/api/model', args, close)} />
        : model && <div className="row">{disconnect('model', 'مدل شخصی')}</div>}
    </div>
    {(profile.admin||profile.owner)&&<details className="panel" open={!budget&&!model}>
      <summary>اعتبار مشترک دستیارها</summary>
      <form className="stack" autoComplete="off" onSubmit={e=>{e.preventDefault();const el=e.currentTarget;save('/api/pool',{key:el.elements.key.value.trim()},()=>{el.reset();setBalance(null);notify('کلید مشترک ذخیره شد.')})}}>
        <small className="muted">همهٔ اعضایی که مدل شخصی ندارند، با این کلید از OpenRouter استفاده می‌کنند. هزینهٔ کامپیوتر ابری جداست.</small>
        <input required name="key" dir="ltr" type="password" autoComplete="off" placeholder="OpenRouter API key" aria-label="کلید مشترک"/>
        <button className="primary" disabled={busy}>{budget?'جایگزینی کلید مشترک':'فعال کردن برای اعضا'}</button>
      </form>
    </details>}
    {budget?.used != null && budget?.limit != null &&
      <div className="panel stack">
        <strong>مصرف من در همراه · این ماه</strong>
        <div className="row"><span className="fill">هزینهٔ مدل مشترک</span><span>{dollar(budget.used)} دلار</span></div>
        <div className="row"><span className="fill">رزرو تا تعیین هزینهٔ نهایی</span><span>{dollar(budget.reserved ?? 0)} دلار</span></div>
        <div className="row"><span className="fill">سقف ماهانهٔ من</span><span>{dollar(budget.limit)} دلار</span></div>
        {(profile.admin||profile.owner) && <>
          <div className="row" style={{ flexWrap: 'wrap' }}>
            <div className="fill" style={{ minWidth: 140 }}>
              <strong>موجودی حساب OpenRouter</strong>
              <div aria-live="polite">{balance !== null && <b><bdi dir="ltr">{dollar(balance)}</bdi> دلار</b>}</div>
            </div>
            <button type="button" disabled={busy} onClick={checkBalance}>
              {checking ? 'در حال بررسی…' : balance === null ? 'بررسی موجودی' : 'به‌روزرسانی'}
            </button>
          </div>
          <small className="muted">موجودی کل حساب مشترک پس از مصرف همهٔ اعضا و برنامه‌ها، در زمان آخرین بررسی.</small>
        </>}
      </div>}
    <div className="panel stack">
      <Line icon={Mail} title="حساب گوگل" description={gmail.connected
        ? <bdi>{gmail.email || 'اتصال را دوباره برقرار کن'}</bdi>
        : gmail.configured ? 'جیمیل، تقویم و درایو' : inactive}>
        {gmail.connected ? disconnect('gmail', 'حساب گوگل') : gmail.configured &&
          <button disabled={busy||!Object.values(google).some(Boolean)} onClick={() => run(async () => {
            const { url } = await api('/api/gmail/link', google)
            window.location.assign(url)
          })}>اتصال به گوگل</button>}
      </Line>
      {gmail.connected?<><small>{Object.entries(access).filter(([key])=>gmail[key]).map(([,label])=>label).join(' · ')}</small>
        <small className="muted">برای تغییر دسترسی‌ها اتصال رو قطع کن و دوباره وارد شو.</small></>:gmail.configured&&<>
        <small className="muted">فقط دسترسی‌هایی رو که می‌خوای انتخاب کن.</small>
        {Object.entries(access).map(([key,label])=><label key={key} className="row">
          <input type="checkbox" checked={google[key]} onChange={e=>setGoogle({...google,[key]:e.target.checked})}/>{label}</label>)}
      </>}
      {gmail.configured && !gmail.connected && google.drafts && <small className="muted">
        گوگل برای ساخت پیش‌نویس مجوز ارسال هم می‌خواد. ارسال فقط از «اپلای» بعد از بازبینی و تأیید جداگانهٔ خودت انجام می‌شه.
      </small>}
      {!gmail.configured&&(profile.admin||profile.owner)&&<Setup channel="gmail" notify={notify} busy={busy} save={save}/>}
    </div>
    <Slack api={api} notify={notify}/>
    <div className="panel stack">
      <Line icon={Send} title="تلگرام" description={telegram.connected ? 'گفت‌وگوی خصوصی وصل است'
        : telegram.configured ? 'گفت‌وگو با همراه در تلگرام' : inactive}>
        {telegram.connected ? disconnect('telegram', 'تلگرام') : telegram.configured &&
          <button disabled={busy} onClick={() => run(async () => setLink(await api('/api/telegram/link', {})))}>
            {link ? 'کد تازه' : 'اتصال تلگرام'}
          </button>}
      </Line>
      {link && !telegram.connected && <>
        <span>این دستور را در گفت‌وگوی خصوصی با {telegram.username
          ? <External href={'https://t.me/' + telegram.username}>ربات تلگرام</External> : 'ربات تلگرام'} بفرست.</span>
        <PairCode text={link.command} expiresAt={link.expiresAt} refresh={refresh} notify={notify} clear={setLink} />
      </>}
      {!telegram.configured&&(profile.admin||profile.owner)&&<Setup channel="telegram" notify={notify} busy={busy} save={save}/>}
    </div>
    <Coding {...{api,notify,CopyLine,Disconnect}}/>
    <div className="panel stack">
      <Line icon={Monitor} title="راکازو" description={rakazo.connected ? (botName || 'حساب متصل است')
        : rakazo.configured ? 'کمک گرفتن از کامپیوتر ابری' : inactive}>
        {rakazo.connected ? disconnect('rakazo', 'راکازو') : rakazo.configured && setup('rakazo', 'اتصال راکازو')}
      </Line>
      {editing === 'rakazo' && !rakazo.connected && <AccountForm rakazoUrl={rakazo.url} busy={busy}
        submit={args => save('/api/rakazo', args, close)} close={close} />}
      {rakazo.connected && <>
        {rakazo.bots?.length ? <select aria-label="دستیار راکازو" disabled={busy} value={botName ? rakazo.bot : ''}
          onChange={event => save('/api/rakazo', { bot: event.target.value })}>
          <option value="" disabled>انتخاب دستیار</option>
          {rakazo.bots.map(bot => <option value={bot.id} key={bot.id}>{bot.name}</option>)}
        </select> : <span className="muted">ابتدا در راکازو یک دستیار بساز.</span>}
        <div className="row" style={{ flexWrap: 'wrap' }}>
          <External href={rakazo.url}>باز کردن کامپیوتر ابری</External>
          <button disabled={busy} onClick={() => save('/api/rakazo',{})}>به‌روزرسانی</button>
        </div>
      </>}
    </div>
    {profile.services?.filter(service=>!service.publicUrl).map(service=><Service key={service.id} service={service} busy={busy} save={save}/>)}
  </div>
}

function DevicePair({ devices, api, refresh, notify, busy, run, coding=false }) {
  const [pending, setPending] = useState(null)
  useEffect(() => {
    if (pending && devices.some(d => !pending.existing.includes(d.id))) setPending(null)
  }, [pending, devices])
  function pair() {
    run(async () => {
      const code = await api('/api/devices/code', {})
      setPending({ ...code, existing: devices.map(d => d.id) })
    })
  }
  return <>
    <Line icon={coding ? Laptop : Bot} title={coding ? 'کد اتصال مک' : 'افزودن کامپیوتر'} description={coding ? 'اعتبار ۵ دقیقه' : 'مک یا لینوکس'}>
      <button type="button" className="primary" disabled={busy} onClick={pair}>{pending ? 'کد تازه' : 'گرفتن کد'}</button>
    </Line>
    {pending && <PairCode text={pending.code} expiresAt={pending.expiresAt} refresh={refresh} notify={notify} clear={setPending} />}
  </>
}

function Devices({ profile, api, refresh, notify, busy, run, save, openMac }) {
  const devices = profile.devices ?? []
  const pairCommand = 'node devices/client.mjs pair --server ' + window.location.origin + ' --root "$HOME/hamrah-share"'
  return <div className="stack">
    <div className="row">
      <span className="fill muted">نمایش مک، دسترسی به پوشه یا ابزار کدنویسی رو انتخاب کن.</span>
      <button className="icon" title="به‌روزرسانی" aria-label="به‌روزرسانی دستگاه‌ها" disabled={busy} onClick={() => run(refresh)}>
        <RefreshCw size={17} aria-hidden />
      </button>
    </div>
    {profile.macInstaller&&<div className="panel stack">
      <strong>همراه برای مک</strong>
      <a href="/api/install/mac" download="Hamrah.dmg">دانلود برنامهٔ چت مک</a>
      <small>برای مک با macOS 14 یا بالاتر. بعد از نصب با همین حساب وارد شو. این نسخهٔ آزمایشی تأیید اپل رو نداره. اگر باز نشد از نسخهٔ وب استفاده کن.</small>
    </div>}
    {devices.map(d => {
      const session=profile.screens?.sharing?.find(s=>s.id===d.id)
      const labels = [d.online ? 'آنلاین' : 'آفلاین']
      if(d.capabilities.includes('screen'))labels.push('اشتراک صفحه')
      if (d.capabilities?.includes('codex')) labels.push('Codex')
      if (d.capabilities?.includes('antigravity')) labels.push('Antigravity')
      for(const [provider,title] of Object.entries(codingProviders)){
        if(d.capabilities?.includes('coding_'+provider))labels.push('کدنویسی با '+title)
      }
      return <div className="panel" key={d.id}>
        <Line icon={Laptop} title={d.name} description={labels.join(' · ')}>
          {!session&&<Disconnect title={d.name} busy={busy} onRemove={() => save('/api/devices/revoke', { id: d.id })} />}
        </Line>
        {session&&<MacSession {...{session,api,notify,refresh,openMac}}/>}
      </div>
    })}
    <div className="panel stack">
      <DevicePair {...{devices,api,refresh,notify,busy,run}} />
      <details>
        <summary>اتصال ابزار کدنویسی</summary>
        <CodingSetup/>
        <small className="muted">بعد از اتصال، در «اتصال‌ها» بخش «کارهای کدنویسی» رو باز کن و دستگاه رو انتخاب کن.</small>
      </details>
      <a href="/hamrah-device.zip" download>دریافت برنامهٔ اتصال کامپیوتر</a>
      {window.location.origin==='https://app.inobot.example'&&<div className="macSetup">
        <strong>مک من</strong>
        <p>برنامه‌هایی که می‌خوای همراه باهاشون کار کنه رو باز کن. فایل <bdi>Share.command</bdi> رو اجرا کن و کد بالا رو روی مک وارد کن.</p>
        <p>قبل از «شروع اشتراک صفحه» برنامه‌های مجاز رو تیک بزن. تا ۱۵ دقیقه، خواندن متن، پیمایش و تایپ در همین برنامه‌ها تأیید تکراری نمی‌خواد. کارهای حساس تأیید جدا می‌خوان یا مسدود می‌شن.</p>
        <p>برای تأیید هر حرکت، هیچ برنامه‌ای رو انتخاب نکن. وقتی آماده شدی، «کار با مک» رو بزن. برای توقف از «قطع اشتراک» یا <bdi dir="ltr">Ctrl+C</bdi> در ترمینال مک استفاده کن.</p>
        <small className="muted">نمای زنده کل صفحه رو نشون می‌ده. پنجره‌های خصوصی رو ببند. برای اتصال به <bdi>Node.js 24</bdi> یا جدیدتر و ابزارهای توسعهٔ اپل نیاز داری. برای اشتراک پوشه فقط <bdi>Connect.command</bdi> رو اجرا کن.</small>
      </div>}
      <details>
        <summary style={{ cursor: 'pointer' }}>راهنمای نصب دستی</summary>
        <div className="stack" style={{ marginTop: 12 }}>
          <span>۱. پوشهٔ زیر را بساز و فقط فایل‌هایی را که می‌خواهی با همراه و مدل به اشتراک بگذاری در آن بگذار.</span>
          <CopyLine text={'mkdir -p "$HOME/hamrah-share"'} title="دستور ساخت پوشه" notify={notify} />
          <span>۲. با Node.js نسخهٔ ۲۴ یا بالاتر این دستور را در پوشهٔ پروژه اجرا کن و وقتی کد را خواست، کد بالا را وارد کن.</span>
          <CopyLine text={pairCommand} title="دستور اتصال" notify={notify} />
          <small className="muted">برای مشورت با Codex یا Antigravity، پس از ورود به حساب روی همین دستگاه، به انتهای دستور بالا <bdi dir="ltr">--codex</bdi> یا <bdi dir="ltr">--antigravity</bdi> اضافه کن. هر بار از تو اجازه می‌گیرند.</small>
          <span>۳. این دستور را اجرا کن و پنجره را باز نگه دار.</span>
          <CopyLine text="node devices/client.mjs start" title="دستور شروع" notify={notify} />
        </div>
      </details>
    </div>
  </div>
}

export function Settings(props) {
  const [busy, setBusy] = useState(false)
  async function run(action) {
    if (busy) return
    setBusy(true)
    try { await action() }
    catch (error) { props.notify(error.message) }
    finally { setBusy(false) }
  }
  function save(path, body, done) {
    return run(async () => {
      await props.api(path, body)
      done?.()
      await props.refresh()
    })
  }
  if (props.section === 'coding') {
    const {api,notify} = props
    return <Coding {...{api,notify,Disconnect}} pairMac={(devices,refresh) =>
      <DevicePair coding {...{devices,api,refresh,notify,busy,run}} />} />
  }
  const View = props.section === 'devices' ? Devices : Connections
  return <View {...props} busy={busy} run={run} save={save} />
}
