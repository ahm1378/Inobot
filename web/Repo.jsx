import React,{useEffect,useRef,useState} from 'react'
import {GitBranch,Download,FileArchive,Pause,Play,X,LoaderCircle} from 'lucide-react'
import './repo.css'

const num=n=>n.toLocaleString('fa-IR')
const time=new Intl.DateTimeFormat('fa-IR',{month:'short',day:'numeric',hour:'2-digit',minute:'2-digit'})
const states={waiting:'منتظر تأیید',queued:'در صف',working:'در حال انجام',retry:'در انتظار تلاش دوباره',paused:'مکث',failed:'ناتمام',done:'انجام شد',cancelled:'لغو شد'}
export const repoActive=status=>['queued','working','retry'].includes(status)

// Keep the upload reference out of the editable message.
export function RepoDraft({source,setSource,busy,close}){
  const picker=useRef(),upload=useRef()
  const [error,setError]=useState('')
  useEffect(()=>()=>upload.current?.abort(),[])
  async function sendArchive(event){
    const file=event.target.files?.[0]
    event.target.value=''
    if(!file)return
    if(!/\.(?:zip|tgz|tar\.gz)$/i.test(file.name)||!file.size||file.size>16*1024*1024)
      return setError('یک فایل ZIP یا tar.gz تا ۱۶ مگابایت انتخاب کن.')
    setError('')
    const controller=upload.current=new AbortController()
    setSource({loading:true})
    try{
      const r=await fetch('/api/repo/upload',{method:'POST',headers:{'Content-Type':/\.zip$/i.test(file.name)?'application/zip':'application/gzip'},body:file,signal:controller.signal})
      const result=await r.json().catch(()=>({}))
      if(controller.signal.aborted)return
      if(!r.ok||!result.id)throw Error(result.error||'فایل دریافت نشد. دوباره تلاش کن.')
      setSource({ref:'upload:'+result.id,name:file.name})
    }catch(e){
      if(controller.signal.aborted)return
      setError(e.message)
      setSource(source)
    }
  }
  return <section className="repoDraft" aria-label="کار روی مخزن کد">
    <div className="row">
      <GitBranch size={16} aria-hidden/><strong>مخزن کد</strong>
      <span className="fill">Antigravity</span>
      <button className="icon" aria-label="بستن مخزن کد" onClick={close}><X size={17}/></button>
    </div>
    {source.loading?<div role="status">دارم فایل رو می‌فرستم…</div>:source.name?
      <div className="row"><FileArchive size={16}/><bdi className="fill">{source.name}</bdi>
        <button disabled={busy} onClick={()=>setSource({})}>برداشتن فایل</button>
      </div>:
      <div className="row repoSource">
        <input aria-label="نشانی مخزن عمومی گیت‌هاب" type="url" dir="ltr" autoComplete="off" autoFocus
          placeholder="https://github.com/owner/repo" disabled={busy} value={source.ref||''}
          onChange={e=>{setError('');setSource({ref:e.target.value})}}/>
        <input type="file" aria-label="انتخاب بایگانی کد" hidden ref={picker} accept=".zip,.tar.gz,.tgz,application/gzip,application/zip" onChange={sendArchive}/>
        <button disabled={busy} onClick={()=>picker.current.click()}><FileArchive size={15}/>بارگذاری فایل کد</button>
      </div>}
    {error&&<div role="alert" className="danger">{error}</div>}
    <span className="muted" id="repoHint">فقط فایل‌های متنی بررسی می‌شن. قبل از بارگذاری، کلیدها و رمزها رو بردار.</span>
    <details>
      <summary>تعیین آزمون، وابستگی‌ها و مهلت کار</summary>
      در صورت نیاز هر گزینه رو در خط جداگانهٔ پیام بنویس. نصب بسته‌های اینترنتی در محیط ایزوله انجام می‌شه و آزمون‌ها بدون اینترنت اجرا می‌شن.
      <div><bdi dir="ltr">setup: pip install -e ".[test]"</bdi></div>
      <div><bdi dir="ltr">test: python3 -m unittest discover</bdi></div>
      <div><bdi dir="ltr">days: 3</bdi> · مهلت ۱ تا ۷ روز</div>
      <div><bdi dir="ltr">calls: 96</bdi> · سقف ۴ تا ۲۰۰ درخواست</div>
    </details>
  </section>
}

export function RepoProgress({item,api,sync}){
  const r=item.repo
  const [pending,setPending]=useState(false),[error,setError]=useState(''),[cancelling,confirm]=useState(false)
  const active=repoActive(r.status),waiting=r.status==='waiting'
  const resumable=r.status==='paused'||r.status==='failed'&&r.steps<r.limit
  async function change(op){
    if(pending)return
    setPending(true)
    setError('')
    try{
      await api('/api/repo/control',{turn:item.id,op})
      confirm(false)
      await sync()
    }catch(e){setError(e.message)}
    finally{setPending(false)}
  }
  return <section className="projectCard repoCard" data-status={active?'running':r.status}>
    <div className="row projectHeading">
      <span className="projectMark"><GitBranch size={18}/></span>
      <strong className="fill"><bdi>{r.name||'مخزن کد'}</bdi></strong>
      <span className="projectState" role="status">{active&&<LoaderCircle size={14} aria-hidden/>}{states[r.status]}</span>
    </div>
    {waiting?<div>
      درخواستت و بخش‌های لازم از کد رو به حساب شخصی Antigravity می‌فرستم. وابستگی‌ها در محیط ایزوله نصب می‌شن و آزمون‌ها بدون اینترنت اجرا می‌شن. چیزی به مخزن اصلی فرستاده نمی‌شه.
      <div className="muted">مهلت کار {num(r.days||3)} روزه. فقط فایل‌های متنی وارد کار می‌شن.</div>
    </div>:r.phase&&<div role="status">{r.phase}</div>}
    <div className="projectProgress">
      {r.limit>0&&<small>{waiting?'تا '+num(r.limit):num(r.steps||0)+' از '+num(r.limit)} درخواست</small>}
      {r.checks>0&&<small>{num(r.checks)} مجموعه آزمون موفق</small>}
      {r.deadline>0&&(waiting||active||resumable)&&<small>تا {time.format(r.deadline)}</small>}
      {r.commit&&<small>نسخهٔ اولیه <bdi dir="ltr">{r.commit.slice(0,10)}</bdi></small>}
    </div>
    {!!r.changed?.length&&<details>
      <summary>{num(r.changed.length)} فایل تغییر کرده</summary>
      <div className="repoPaths" dir="ltr">{r.changed.map(path=><div key={path}>{path}</div>)}</div>
    </details>}
    {r.omitted>0&&<small>{num(r.omitted)} فایل کنار گذاشته شد. خروجی رو با نسخهٔ اصلی مقایسه کن.</small>}
    {(error||r.error)&&<div className="danger" role="alert">{error||r.error}</div>}
    <div className="row repoActions">
      {r.canDownload&&<a download href={'/api/repo/download?turn='+encodeURIComponent(item.id)}>
        <Download size={16}/>{r.status==='done'?'دریافت کد':'دریافت نسخهٔ فعلی'}</a>}
      {waiting&&<>
        <button className="primary" disabled={pending} onClick={()=>change('approve')}>تأیید و شروع</button>
        <button disabled={pending} onClick={()=>change('cancel')}>انجام نده</button>
      </>}
      {r.status==='failed'&&r.steps===r.limit&&r.limit<200&&
        <button className="primary" disabled={pending} onClick={()=>change('extend')}>ادامه با {num(Math.min(4,200-r.limit))} درخواست بیشتر</button>}
      {(active||resumable)&&(cancelling?<><button disabled={pending} className="danger" onClick={()=>change('cancel')}>تأیید لغو کار</button>
        <button disabled={pending} onClick={()=>confirm(false)}>برگشت</button></>:<>
        {active&&<button disabled={pending} onClick={()=>change('pause')}><Pause size={14}/>مکث</button>}
        {resumable&&<button disabled={pending} onClick={()=>change('resume')}><Play size={14}/>ادامه بده</button>}
        <button className="ghost" disabled={pending} onClick={()=>confirm(true)}>لغو کار</button>
      </>)}
    </div>
  </section>
}
