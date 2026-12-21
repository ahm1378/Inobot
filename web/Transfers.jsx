import React,{useEffect,useRef,useState} from 'react'
import {ArrowRightLeft,Download,File,RefreshCw,Upload,X} from 'lucide-react'
import './transfers.css'

const endpoint='/api/computer/transfers'
const limit=20*1024*1024
const batchLimit=20
const digits=new Intl.NumberFormat('fa-IR',{maximumFractionDigits:1})
function size(n){
  if(n<1024)return digits.format(n)+' بایت'
  if(n<1024*1024)return digits.format(n/1024)+' کیلوبایت'
  return digits.format(n/1024/1024)+' مگابایت'
}
async function hash(data){
  const sha=await crypto.subtle.digest('SHA-256',data)
  return Array.from(new Uint8Array(sha),n=>n.toString(16).padStart(2,'0')).join('')
}
const changed='فایل تغییر کرده. فهرست رو تازه کن و دوباره تلاش کن.'
const failure=e=>e instanceof TypeError?'ارتباط برقرار نشد. دوباره تلاش کن.':e.message
const fileDrag=event=>Array.from(event.dataTransfer?.types||[]).includes('Files')

export async function sendFile(file,request,signal){
  if(file.directory)throw Error('اول پوشه رو فشرده کن.')
  if(file.size>limit)throw Error('حجم هر فایل باید حداکثر ۲۰ مگابایت باشه.')
  const data=await file.arrayBuffer()
  signal.throwIfAborted()
  const checksum=await hash(data)
  signal.throwIfAborted()
  const result=await request('?'+new URLSearchParams({name:file.name}),{
    method:'POST',body:data,signal,headers:{'Content-Type':'application/octet-stream','X-File-Sha256':checksum}
  })
  const saved=await result.json()
  if(!saved.ok||saved.sha256!==checksum||saved.size!==file.size)throw Error(changed)
}

export function Transfers({close}){
  const dialog=useRef(),picker=useRef(),controller=useRef(),queue=useRef()
  const [list,setList]=useState(null),[progress,setProgress]=useState('')
  const [message,setMessage]=useState(''),[error,setError]=useState('')
  const [dragging,setDragging]=useState(false),[batch,setBatch]=useState(null)
  const [failures,setFailures]=useState([])
  const busy=!!progress
  async function run(label,action){
    if(controller.current)return
    const control=new AbortController()
    controller.current=control
    setProgress(label);setMessage('');setError('');setDragging(false)
    async function request(query='',options={}){
      const response=await fetch(endpoint+query,{signal:control.signal,...options,cache:'no-store',redirect:'error'})
      if(!response.ok){
        const result=await response.json().catch(()=>({}))
        throw Error(result.error||'انتقال انجام نشد. دوباره تلاش کن.')
      }
      return response
    }
    try{await action(request,control.signal)}
    catch(e){
      if(!control.signal.aborted)setError(failure(e))
    }finally{
      if(controller.current===control){controller.current=null;setProgress('')}
    }
  }
  async function load(request){setList(await (await request()).json())}
  const refresh=()=>run('در حال دریافت فهرست…',load)
  useEffect(()=>{
    const el=dialog.current
    el.showModal()
    refresh()
    // Dropping elsewhere in this modal must not navigate away from the chat.
    const prevent=event=>{if(fileDrag(event))event.preventDefault()}
    window.addEventListener('dragover',prevent)
    window.addEventListener('drop',prevent)
    return ()=>{
      window.removeEventListener('dragover',prevent)
      window.removeEventListener('drop',prevent)
      queue.current?.abort();controller.current?.abort();controller.current=null
      el.close()
    }
  },[])

  function upload(files){
    if(controller.current||!files.length)return
    setFailures([])
    if(files.length>batchLimit){
      setMessage('');setError('هر بار حداکثر ۲۰ فایل انتخاب کن. فایلی ارسال نشد.')
      return
    }
    run('در حال ارسال فایل…',async(request,dialogSignal)=>{
      // Cancel the upload separately so the server list can still be refreshed.
      const transfer=new AbortController()
      queue.current=transfer
      const saved=new Set(),issues=[]
      for(const file of files){
        if(transfer.signal.aborted)break
        setBatch({name:file.name,completed:saved.size+issues.length,total:files.length})
        try{
          if(saved.has(file.name))throw Error('فایل هم‌نام قبلاً در همین نوبت ذخیره شد.')
          await sendFile(file,request,transfer.signal)
          saved.add(file.name)
        }catch(e){
          if(transfer.signal.aborted)break
          issues.push({name:file.name,reason:failure(e)})
        }
      }
      if(dialogSignal.aborted)return
      queue.current=null
      setBatch(null)
      setFailures(issues)
      const summary=digits.format(saved.size)+' از '+digits.format(files.length)+' فایل ذخیره شد.'
      if(transfer.signal.aborted){
        setMessage('ارسال متوقف شد. '+summary+' وضعیت فایل آخر رو در فهرست بررسی کن.')
      }else if(files.length===1&&saved.size===1)setMessage('فایل در پوشهٔ Transfers ذخیره شد.')
      else setMessage(summary)
      setProgress('در حال تازه کردن فهرست…')
      await load(request)
    })
  }
  function drop(event){
    event.preventDefault()
    setDragging(false)
    if(busy||!fileDrag(event))return
    const data=event.dataTransfer
    const items=Array.from(data.items||[]).filter(item=>item.kind==='file')
    if(!items.length)return upload(Array.from(data.files))
    upload(items.map(item=>{
      const entry=item.webkitGetAsEntry?.()
      return entry?.isDirectory?{name:entry.name,directory:true}:item.getAsFile()
    }).filter(Boolean))
  }
  function download({folder,name,size}){
    run('در حال دریافت و بررسی فایل…',async(request,signal)=>{
      const result=await request('?'+new URLSearchParams({folder,name}))
      const data=await result.arrayBuffer()
      if(data.byteLength!==size||await hash(data)!==result.headers.get('X-File-Sha256'))throw Error(changed)
      if(signal.aborted)return
      const link=document.createElement('a')
      link.href=URL.createObjectURL(new Blob([data],{type:'application/octet-stream'}))
      link.download=name
      document.body.append(link)
      link.click()
      link.remove()
      setTimeout(()=>URL.revokeObjectURL(link.href),30000)
      setMessage('فایل برای ذخیره به مرورگر فرستاده شد.')
    })
  }

  return <dialog className="transferDialog" ref={dialog} aria-label="انتقال فایل" onCancel={close}
    onKeyDown={e=>{if(e.key==='Escape')e.stopPropagation()}}
    onClick={e=>{if(e.target===e.currentTarget)close()}}>
    <header className="row">
      <ArrowRightLeft size={18}/><strong className="fill">انتقال فایل</strong>
      <button className="icon" aria-label="بستن انتقال فایل" onClick={close}><X size={18}/></button>
    </header>
    <div className="modalBody stack">
      <div className="transferUpload" data-dragging={dragging}
        onDragOver={event=>{
          if(!fileDrag(event))return
          event.preventDefault()
          event.dataTransfer.dropEffect=busy?'none':'copy'
          setDragging(!busy)
        }}
        onDragLeave={event=>{if(!event.currentTarget.contains(event.relatedTarget))setDragging(false)}}
        onDrop={drop}>
        <input hidden ref={picker} type="file" multiple id="transfer-upload" aria-label="انتخاب فایل برای انتقال"
          disabled={busy} onChange={event=>{
            const files=Array.from(event.target.files)
            event.target.value=''
            upload(files)
          }}/>
        <button className="primary" disabled={busy} onClick={()=>picker.current.click()}><Upload size={16}/>ارسال به کامپیوتر</button>
        <span className="transferDropHint">{dragging?'برای ارسال، همین‌جا رها کن':'یا فایل‌ها رو اینجا بکش و رها کن'}</span>
        <small>تا ۲۰ فایل، هر کدوم حداکثر ۲۰ مگابایت. فایل‌ها در <bdi dir="ltr">/work/Transfers</bdi> ذخیره می‌شن و به چت نمی‌رن.</small>
      </div>
      {batch?<div className="transferProgress">
        <div className="row">
          <div className="fill" role="status" aria-atomic="true">
            ارسال فایل {digits.format(batch.completed+1)} از {digits.format(batch.total)}
            <bdi title={batch.name}>{batch.name}</bdi>
          </div>
          <button type="button" onClick={()=>queue.current?.abort()}>توقف ارسال</button>
        </div>
        <progress value={batch.completed} max={batch.total} aria-label="تعداد فایل‌های بررسی‌شده"/>
      </div>:(progress||message)&&<p role="status">{progress||message}</p>}
      {failures.length>0&&<div className="transferFailures" role="alert">
        <strong>ارسال ناموفق ({digits.format(failures.length)})</strong>
        <ul>{failures.map(({name,reason},i)=><li key={i}><bdi>{name}</bdi> · {reason}</li>)}</ul>
      </div>}
      {error&&<p role="alert" className="danger">{error}</p>}
      <div className="transferList">
        <div className="row">
          <strong className="fill">دریافت از کامپیوتر</strong>
          <button className="icon" title="تازه کردن فهرست" aria-label="تازه کردن فهرست" onClick={refresh} disabled={busy}><RefreshCw size={16}/></button>
        </div>
        {list&&!list.files.length&&<p className="muted">فعلاً فایلی برای دریافت نیست. فایل رو در پوشهٔ Transfers، Downloads یا Reports بذار و فهرست رو تازه کن.</p>}
        {list?.files.map(item=><div className="transferFile row" key={item.folder+'/'+item.name}>
          <File size={18} aria-hidden/>
          <div className="fill">
            <bdi>{item.name}</bdi>
            <small><bdi>{item.folder}</bdi> · {size(item.size)}</small>
          </div>
          <button className="transfer-download" title={'دریافت '+item.name} aria-label={'دریافت '+item.name} disabled={busy}
            onClick={()=>download(item)}><Download size={15}/>دریافت</button>
        </div>)}
        {list?.truncated&&<small>فهرست کوتاه شده. برای دیدن فایل‌های بیشتر، پوشه‌ها رو روی کامپیوتر باز کن.</small>}
      </div>
    </div>
  </dialog>
}
