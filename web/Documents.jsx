import React,{useEffect,useRef,useState} from 'react'
import {
  ArrowDown,ArrowUp,ArrowRight,BookOpen,CircleCheck,Download,FilePlus2,FileStack,
  FileText,FolderOpen,LoaderCircle,Merge,Monitor,Paperclip,RefreshCw,Search,Trash2,Upload,X,
} from 'lucide-react'
import {sendFile} from './Transfers'
import './documents.css'

const tabs=[['library','فایل‌ها',FolderOpen],['create','ساخت PDF',FilePlus2],['combine','ترکیب',Merge],['rank','مقایسهٔ رزومه',Search]]
const path='/api/documents'
const count=n=>n.toLocaleString('fa-IR',{maximumFractionDigits:1})
const fileURL=(type,id)=>path+'/'+type+'?'+new URLSearchParams({id})
const fileDrop=e=>Array.from(e.dataTransfer?.types||[]).includes('Files')
function meta(file){
  const size=file.bytes<1048576?count(Math.ceil(file.bytes/1024))+' کیلوبایت':count(file.bytes/1048576)+' مگابایت'
  return count(file.pages)+' صفحه · '+size
}
function pageRange(text){
  return text.replace(/[۰-۹٠-٩]/g,d=>String(d.charCodeAt(0)&15)).replace(/،/g,',').replace(/[–—]/g,'-').trim().replace(/\s*([- ,])\s*/g,'$1')
}
function pageCount(text,limit){
  if(!text)return limit
  let sum=0
  for(const block of text.split(',')){
    if(!/^\d+(-\d+)?$/.test(block))return null
    const [start,end=start]=block.split('-').map(Number)
    if(start<1||start>end||end>limit)return null
    sum+=end-start+1
  }
  return sum
}
function Heading({title,children}){
  return <div className="docHeading"><h2>{title}</h2><p>{children}</p></div>
}
function DownloadFile({file}){
  return <a download={file.name} href={fileURL('download',file.id)} data-doc-action="download">
    <Download size={15}/>دانلود
  </a>
}
function OpenText({file,read}){
  return <button type="button" disabled={!file.readable} data-doc-action="text" onClick={()=>read(file)}>
    <BookOpen size={15}/>مشاهدهٔ متن
  </button>
}
function DropZone({pick,upload,busy}){
  const [drag,setDrag]=useState(false)
  return <button type="button" className={'docZone'+(drag?' dragging':'')} onClick={pick}
    onDragOver={e=>{if(!busy&&fileDrop(e)){e.preventDefault();setDrag(true)}}}
    onDragLeave={e=>{if(!e.currentTarget.contains(e.relatedTarget))setDrag(false)}}
    onDrop={e=>{e.preventDefault();setDrag(false);upload([...e.dataTransfer.files])}}>
    <Upload size={23}/><span><strong>افزودن فایل‌های PDF</strong>
    <small>فایل‌ها رو انتخاب کن یا اینجا رها کن. هر فایل حداکثر ۲۰ مگابایت.</small></span>
  </button>
}
function Library({files,parts,choose,toggle,go,read,remove,upload,busy,pick,refresh,failures,transfer}){
  const [deleting,confirm]=useState('')
  return <div className="docStack">
    <DropZone {...{upload,busy,pick}}/>
    {!!failures.length&&<div role="alert" className="docNotice">{failures.map(({name,error},index)=>
      <p key={index}><bdi>{name}</bdi> · {error}</p>)}</div>}
    <div className="docRow">
      <h2>{count(files.length)} فایل</h2>
      <small>{count(files.reduce((sum,file)=>sum+file.bytes,0)/1048576)} از ۳۰۰ مگابایت · سقف ۲۰۰ فایل</small>
      <button type="button" className="icon" aria-label="تازه‌سازی فایل‌ها" onClick={refresh}><RefreshCw size={16}/></button>
      {parts.length>0&&<>
        {choose&&<button type="button" disabled={parts.length>25} onClick={()=>choose(parts.map(p=>files.find(f=>f.id===p.id)))}>
          <Paperclip size={15}/>پیوست به چت ({count(parts.length)})</button>}
        <button type="button" className="primary" onClick={()=>go('combine')}>ترکیب ({count(parts.length)})</button>
        <button type="button" onClick={()=>go('rank')}>مقایسهٔ رزومه‌ها</button>
      </>}
    </div>
    {choose&&parts.length>0&&<small>تا ۲۵ فایل رو به چت پیوست کن. با ارسال پیام، همراه و مدل می‌تونن متن همین فایل‌ها رو برای انجام کار بخونن.</small>}
    {!files.length?<div className="docEmpty">
      <FileStack size={32}/><h3>اولین سندت رو بساز</h3>
      <p>با یک متن ساده، رزومه، نامه یا گزارش آمادهٔ دانلود بساز.</p>
      <button type="button" onClick={()=>go('create')}><FilePlus2 size={16}/>ساخت PDF</button>
    </div>:<div className="docGallery">
      {files.map(file=><article key={file.id} className="docFile">
        <label className="docName">
          <input type="checkbox" checked={parts.some(p=>p.id===file.id)} onChange={()=>toggle(file.id)}/>
          <FileText size={23}/>
          <span><strong><bdi>{file.name}</bdi></strong><small>{meta(file)}</small></span>
        </label>
        {!file.readable&&<small>متن قابل استخراج نیست.</small>}
        {deleting===file.id?<div className="docRow">
          <span>فایل حذف بشه؟</span>
          <button type="button" className="primary" onClick={()=>remove(file)}>تأیید حذف</button>
          <button type="button" onClick={()=>confirm('')}>انصراف</button>
        </div>:<div className="docRow">
          <OpenText {...{file,read}}/><DownloadFile file={file}/>
          <button type="button" className="icon docDelete" aria-label={'حذف '+file.name} data-doc-action="delete" onClick={()=>confirm(file.id)}><Trash2 size={16}/></button>
          {transfer&&<button type="button" className="docTransfer" data-doc-action="computer" onClick={()=>transfer(file)}>
            <Monitor size={15}/>انتقال به کامپیوتر شخصی
          </button>}
        </div>}
      </article>)}
    </div>}
  </div>
}
function TitleField({value,setTitle}){
  return <label>عنوان سند<input name="title" dir="auto" required maxLength={120} value={value}
    onChange={event=>setTitle(event.target.value)} placeholder="مثلاً رزومهٔ پژوهشی"/></label>
}
function Create({draft,update,create}){
  const {title,style,text}=draft
  return <form id="document-create" className="docStack" onSubmit={e=>{e.preventDefault();create()}}>
    <Heading title="ساخت PDF از متن">نوع سند رو انتخاب کن و متن نهایی رو بنویس. برای شروع یک بند تازه، یک خط خالی بذار.</Heading>
    <div className="docPair">
      <TitleField value={title} setTitle={title=>update({...draft,title})}/>
      <label>نوع سند<select name="style" value={style} onChange={e=>update({...draft,style:e.target.value})}>
        <option value="report">گزارش</option><option value="resume">رزومه</option><option value="letter">نامه</option>
      </select></label>
    </div>
    <label>متن سند<textarea rows={12} name="text" required value={text} dir="auto" maxLength={30000}
      placeholder="متن رو بنویس یا اینجا بچسبون…" onChange={e=>update({...draft,text:e.target.value})}/></label>
    <div className="docRow">
      <button type="submit" className="primary" disabled={!text.trim()||!title.trim()||text.length>30000}><FilePlus2 size={16}/>ساخت PDF</button>
      <small>{count(text.length)} از ۳۰٬۰۰۰ نویسه</small>
    </div>
  </form>
}
function Picker({files,parts,toggle,pick,rank=false}){
  return <div className="docPicker">
    <div className="docRow"><strong>انتخاب فایل‌ها ({count(parts.length)})</strong>
      <button type="button" onClick={pick}><Upload size={15}/>افزودن PDF</button>
    </div>
    {!!files.length&&<div className="docOptions">
      {files.map(file=>{
        const unreadable=rank&&!file.readable
        return <label key={file.id}>
          <input type="checkbox" checked={parts.some(p=>p.id===file.id)} onChange={()=>toggle(file.id)}/>
          <bdi>{file.name}</bdi>{unreadable&&<small>بدون متن</small>}
        </label>
      })}
    </div>}
  </div>
}
function Combine({parts,files,setParts,title,setTitle,combine,...picker}){
  const rows=parts.map(part=>{
    const file=files.find(f=>f.id===part.id)
    return {file,...part,total:pageCount(pageRange(part.pages),file.pages)}
  })
  const total=rows.reduce((n,row)=>n+row.total,0)
  const tooBig=rows.reduce((n,row)=>n+row.file.bytes,0)>60*1048576
  const valid=rows.length<=25&&!tooBig&&!!title.trim()&&total>0&&total<=200&&rows.every(row=>row.total!==null)
  function move(i,delta){
    const changed=[...parts]
    changed.splice(i+delta,0,changed.splice(i,1)[0])
    setParts(changed)
  }
  return <form id="document-combine" className="docStack" onSubmit={e=>{
    e.preventDefault()
    if(valid)combine({title,parts:parts.map(({id,pages})=>({id,pages:pageRange(pages)}))})
  }}>
    <Heading title="ترکیب یا جداسازی صفحه‌ها">حداکثر ۲۵ فایل و ۲۰۰ صفحه. مجموع فایل‌ها تا ۶۰ و خروجی تا ۲۰ مگابایت. ترتیب رو با فلش‌ها عوض کن و برای انتخاب همهٔ صفحه‌های یک فایل، کادرش رو خالی بذار.</Heading>
    <Picker {...{files,parts,...picker}}/>
    {rows.length>25&&<small role="alert">برای ترکیب حداکثر ۲۵ فایل انتخاب کن.</small>}
    {rows.map(({file,pages,total,id},i)=><div className="docPart" key={id}>
      <div>
        <strong>{count(i+1)}. <bdi>{file.name}</bdi></strong>
        <small>{count(file.pages)} صفحه</small>
      </div>
      <label>صفحه‌ها<input name="pages" dir="ltr" maxLength={1200} placeholder="1,3-5" value={pages}
        aria-invalid={total===null} onChange={e=>setParts(parts.map(p=>p.id===id?{...p,pages:e.target.value}:p))}/></label>
      <div className="docRow">
        <button type="button" className="icon" data-move="up" aria-label={'بالاتر بردن '+file.name} disabled={!i} onClick={()=>move(i,-1)}><ArrowUp size={17}/></button>
        <button type="button" className="icon" data-move="down" aria-label={'پایین‌تر بردن '+file.name} disabled={i===rows.length-1} onClick={()=>move(i,1)}><ArrowDown size={17}/></button>
      </div>
      {total===null&&<small>شماره‌ها رو در محدودهٔ فایل بنویس. نمونه <bdi dir="ltr">1,3-5</bdi></small>}
    </div>)}
    <TitleField value={title} setTitle={setTitle}/>
    {tooBig&&<small role="alert">مجموع فایل‌ها از ۶۰ مگابایت بیشتره.</small>}
    <div className="docRow">
      <button type="submit" className="primary" disabled={!valid}><Merge size={16}/>ساخت فایل ترکیبی</button>
      <small>{count(total)} صفحه {total>200?'· از حد ۲۰۰ صفحه بیشتره.':''}</small>
    </div>
  </form>
}
function Rank({files,parts,query,setQuery,results,rank,read,...picker}){
  const valid=parts.length>0&&query.trim()&&query.length<=2000
  return <form id="document-rank" className="docStack" onSubmit={e=>{
    e.preventDefault()
    if(valid)rank({ids:parts.map(p=>p.id),query})
  }}>
    <Heading title="مقایسهٔ رزومه‌ها">حداکثر ۸۰ کلیدواژه از شرح موقعیت با متن رزومه‌ها مقایسه می‌شن. این بررسی در همراه و بدون مدل انجام می‌شه و معیاری برای سنجش توانایی افراد نیست.</Heading>
    <Picker {...{files,parts,...picker}} rank/>
    <label>شرح موقعیت یا مهارت‌ها<textarea name="query" rows={5} value={query} required maxLength={2000}
      placeholder="شرح موقعیت، نام ابزارها یا مهارت‌های مورد نیاز…" dir="auto" onChange={event=>setQuery(event.target.value)}/></label>
    <div className="docRow"><button type="submit" className="primary" disabled={!valid}><Search size={16}/>مقایسهٔ رزومه‌ها</button>
      <small>{count(query.length)} از ۲٬۰۰۰ نویسه</small></div>
    {results&&<h3>نتیجهٔ مقایسه ({count(results.length)})</h3>}
    {results?.map(({id,name,matched,missing,readable,truncated})=><article key={id} className="docMatch">
      <div className="docRow"><strong><bdi>{name}</bdi></strong>
        <OpenText file={files.find(f=>f.id===id)} read={read}/></div>
      {readable===false?<p>متنی از این فایل استخراج نشد و مقایسه ممکن نیست.</p>:<>
        {truncated&&<p>فقط بخشی از متن در دسترس بود و مقایسه با همون بخش انجام شد.</p>}
        <p>واژه‌های مشترک ({count(matched.length)})</p>
        <div className="docRow">{matched.length?matched.map(term=><bdi key={term}>{term}</bdi>):'واژهٔ مشترکی پیدا نشد.'}</div>
        {!!missing.length&&<p>در متن پیدا نشد · <bdi>{missing.join('، ')}</bdi></p>}
      </>}
    </article>)}
  </form>
}

function TextView({file,text,truncated,onAttach,back}){
  const [excerpt,change]=useState(text)
  return <div id="document-text" className="docStack">
    <div className="docRow">
      <button type="button" onClick={back}><ArrowRight size={16}/>بازگشت</button>
      <DownloadFile file={file}/>
    </div>
    <Heading title={<bdi>{file.name}</bdi>}>متن استخراج‌شده رو بررسی کن. ویرایش این نسخه روی فایل اصلی اثری نداره.</Heading>
    {truncated&&<p className="docNotice">به‌خاطر طول سند، فقط بخشی از متن در دسترسه.</p>}
    <label>متن استخراج‌شده<textarea dir="auto" rows={12} name="excerpt" value={excerpt} onChange={e=>change(e.target.value)}/></label>
    {excerpt.length>16000&&<p>برای افزودن به گفت‌وگو، متن رو به ۱۶ هزار نویسه یا کمتر کوتاه کن.</p>}
    <p className="docNotice">با افزودن متن، فقط پیش‌نویس پیام آماده می‌شه. اگر پیام رو بفرستی، متن به مدل می‌رسه. اول اطلاعات حساس رو حذف کن.</p>
    <div className="docRow">
      <button type="button" id="document-attach" className="primary" onClick={()=>onAttach(excerpt)}
        disabled={!excerpt.trim()||excerpt.length>16000}><Paperclip size={16}/>افزودن متن به گفت‌وگو</button>
      <small>{count(excerpt.length)} نویسه</small>
    </div>
  </div>
}

async function request(url,options){
  const response=await fetch(url,{cache:'no-store',redirect:'error',...options})
  if(!response.ok){
    const body=await response.json().catch(()=>({}))
    throw Error(body.error||'انتقال فایل انجام نشد.')
  }
  return response
}

export function Documents({api,notify,close,seed='',onAttach,choose,target='',computer=false}){
  const dialog=useRef(null),pane=useRef(null),input=useRef(null),controller=useRef(null)
  const [page,setPage]=useState(seed?'create':target?'rank':'library')
  const [files,setFiles]=useState([]),[parts,setParts]=useState([])
  const [busy,progress]=useState(''),[error,warn]=useState(''),[message,flash]=useState('')
  const [draft,setDraft]=useState({title:'',style:'report',text:seed})
  const [title,setTitle]=useState(''),[query,setQuery]=useState(target.slice(0,2000))
  const [viewer,setViewer]=useState(null),[results,setResults]=useState(null)
  const [failures,setFailures]=useState([])
  const pick=()=>input.current?.click()
  function top(){if(pane.current)pane.current.scrollTop=0}
  function go(next){
    setPage(next);setViewer(null);warn('');flash('');top()
  }
  async function run(label,action){
    if(controller.current)return
    const control=new AbortController()
    controller.current=control
    warn('');flash('');progress(label)
    try{await action(control.signal)}
    catch(e){if(!control.signal.aborted)warn(e instanceof TypeError?'ارتباط برقرار نشد. دوباره تلاش کن.':e.message)}
    finally{if(controller.current===control){controller.current=null;progress('')}}
  }
  function refresh(){
    run('دریافت فایل‌ها…',async()=>{
      const response=await api(path)
      setFiles(response.files);setParts(current=>current.filter(p=>response.files.some(f=>f.id===p.id)))
      setResults(null)
    })
  }
  useEffect(()=>{
    const modal=dialog.current
    modal.showModal();refresh()
    const block=e=>{if(fileDrop(e))e.preventDefault()}
    window.addEventListener('dragover',block);window.addEventListener('drop',block)
    return ()=>{
      window.removeEventListener('dragover',block);window.removeEventListener('drop',block)
      controller.current?.abort();controller.current=null
      modal.close()
    }
  },[])
  function toggle(id){
    if(page==='combine'&&parts.length>=25&&!parts.some(p=>p.id===id)){warn('حداکثر ۲۵ فایل برای ترکیب انتخاب کن.');return}
    warn('');flash('');setResults(null)
    setParts(parts.some(p=>p.id===id)?parts.filter(p=>p.id!==id):[...parts,{id,pages:''}])
  }
  function upload(list){
    if(!list.length||controller.current)return
    if(list.length>200){warn('هر بار حداکثر ۲۰۰ فایل انتخاب کن.');return}
    run('در حال بارگذاری…',async signal=>{
      const errors=[]
      let saved=0
      setFailures([])
      for(const file of list){
        if(signal.aborted)return
        progress('بارگذاری '+count(1+saved+errors.length)+' از '+count(list.length)+' · '+file.name)
        try{
          if(!/\.pdf$/i.test(file.name)||!file.size)throw Error('یک فایل PDF معتبر انتخاب کن.')
          if(file.size>20*1024*1024)throw Error('حجم این فایل از ۲۰ مگابایت بیشتره.')
          const response=await request(path+'/upload?'+new URLSearchParams({name:file.name}),{
            method:'POST',headers:{'Content-Type':'application/pdf'},body:file,signal
          })
          const item=await response.json()
          setFiles(files=>[item,...files]);saved++
        }catch(e){
          if(signal.aborted)return
          errors.push({name:file.name,error:e instanceof TypeError?'ارتباط قطع شد.':e.message})
        }
      }
      if(errors.length){go('library');setFailures(errors)}
      flash(count(saved)+' از '+count(list.length)+' فایل ذخیره شد.');top()
    })
  }
  function transfer(file){
    run('انتقال به کامپیوتر شخصی…',async signal=>{
      const blob=await (await request(fileURL('download',file.id),{signal})).blob()
      if(blob.size!==file.bytes)throw Error('حجم فایل تغییر کرده. فهرست رو تازه کن.')
      await sendFile(new File([blob],file.name,{type:'application/pdf'}),
        (query,options)=>request('/api/computer/transfers'+query,options),signal)
      flash('فایل در پوشهٔ Transfers کامپیوتر شخصی ذخیره شد.')
    })
  }
  function remove(file){
    run('حذف فایل…',async()=>{
      await api(path+'/delete',{id:file.id})
      setFiles(files.filter(f=>f.id!==file.id));setParts(parts.filter(p=>p.id!==file.id))
      setResults(null);flash('فایل حذف شد.')
    })
  }
  function read(file){
    run('استخراج متن…',async()=>{
      const data=await api(fileURL('text',file.id))
      setViewer({...data,file});top()
    })
  }
  function generate(action,payload){
    run('ساخت فایل PDF…',async()=>{
      const file=await api(path+'/'+action,payload)
      setFiles([file,...files]);setFailures([]);go('library')
      flash('فایل «'+file.name+'» آمادهٔ دانلود شد.')
    })
  }
  function rank(payload){
    run('مقایسهٔ واژه‌ها…',async()=>{
      const {results}=await api(path+'/rank',payload)
      setResults(results)
    })
  }
  const leave=()=>{if(!busy)close()}
  return <dialog ref={dialog} dir="rtl" className="documents" aria-labelledby="documents-heading"
    onCancel={e=>{e.preventDefault();leave()}} onKeyDown={e=>e.stopPropagation()}>
    <div className="docBar">
      <span><FileStack size={20}/></span><h1 id="documents-heading">سندهای PDF</h1>
      <button type="button" disabled={!!busy} className="icon" aria-label="بستن" onClick={leave}><X size={20}/></button>
    </div>
    <div className="docNav" role="navigation" aria-label="ابزارهای PDF">
      {tabs.map(([key,label,Icon])=><button type="button" key={key} data-doc-view={key} aria-pressed={key===page} disabled={!!busy}
        onClick={()=>go(key)}><Icon size={17}/>{label}</button>)}
    </div>
    {(busy||error||message)&&<div className="docStatus" role={error?'alert':'status'}>
      {busy?<LoaderCircle className="docSpin" size={16}/>:!error&&<CircleCheck size={16}/>}
      <span>{busy||error||message}</span>
      {!busy&&<button type="button" className="icon" aria-label="بستن پیام" onClick={()=>{warn('');flash('')}}><X size={15}/></button>}
    </div>}
    <div className="docPane" ref={pane}>
      <input hidden ref={input} id="document-upload" type="file" accept=".pdf,application/pdf" multiple
        onChange={e=>{const list=[...e.target.files];e.target.value='';upload(list)}}/>
      <fieldset disabled={!!busy} aria-busy={!!busy}>
        {viewer?<TextView {...viewer} onAttach={onAttach} back={()=>go(page)}/>:<>
          {page==='library'&&<Library {...{files,parts,choose,toggle,go,read,remove,upload,busy,pick,refresh,failures}}
            transfer={computer?transfer:null}/>}
          {page==='create'&&<Create draft={draft} update={setDraft} create={()=>generate('create',draft)}/>}
          {page==='combine'&&<Combine {...{files,parts,setParts,toggle,title,setTitle,pick}} combine={data=>generate('combine',data)}/>}
          {page==='rank'&&<Rank {...{files,parts,query,results,rank,read,toggle,pick}} setQuery={text=>{setQuery(text);setResults(null)}}/>}
        </>}
      </fieldset>
    </div>
  </dialog>
}
