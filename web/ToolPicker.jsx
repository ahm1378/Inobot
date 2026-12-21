import React,{useEffect,useState} from 'react'
import {Search,Wrench,X} from 'lucide-react'
import './tool-picker.css'

const normalize=text=>text.normalize('NFKC').toLowerCase().replace(/ك/g,'ک').replace(/[ىي]/g,'ی')
  .replace(/[\s\u200c\u064b-\u065f]/g,'')

export function ToolPicker({bot,api,selected,apply}){
  const [groups,setGroups]=useState(null),[error,setError]=useState('')
  const [version,reload]=useState(0),[search,filter]=useState('')
  const [chosen,select]=useState(()=>selected.map(group=>group.id))
  useEffect(()=>{
    let current=true
    setError('');setGroups(null)
    api('/api/chat/tools?bot='+encodeURIComponent(bot)).then(({groups})=>{
      if(current)setGroups(groups.filter(group=>group.tools.length))
    }).catch(e=>{if(current)setError(e.message)})
    return ()=>{current=false}
  },[api,bot,version])
  if(error)return <div className="stack"><p role="alert">{error}</p><button onClick={()=>reload(v=>v+1)}>تلاش دوباره</button></div>
  if(!groups)return <p role="status">دارم ابزارهای این دستیار رو پیدا می‌کنم…</p>
  if(!groups.length)return <p role="status">فعلاً ابزاری برای این دستیار در دسترس نیست.</p>
  const query=normalize(search)
  const visible=groups.filter(group=>!query||normalize(group.title).includes(query)
    ||group.tools.some(tool=>normalize(tool.title).includes(query)||normalize(tool.name).includes(query)))
  // Keep the earlier choices in view when reopening the editor. Do not
  // reorder options underneath the pointer while toggling checkboxes.
  const pinned=new Set(selected.map(group=>group.id))
  visible.sort((a,b)=>Number(pinned.has(b.id))-Number(pinned.has(a.id)))
  const selection=groups.filter(group=>chosen.includes(group.id)).map(({id,title})=>({id,title}))
  return <div className="stack toolPicker">
    <p className="muted">همراه خودش ابزارها رو انتخاب می‌کنه. برای همین پیام می‌تونی چند گروه رو در اولویت بذاری. بقیهٔ ابزارها هم در دسترس می‌مونن و مجوزها تغییری نمی‌کنن.</p>
    <label className="toolSearch row"><Search size={17} aria-hidden/>
      <input type="search" dir={search?'auto':'rtl'} className="fill" placeholder="جست‌وجو در ابزارها" aria-label="جست‌وجو در ابزارها"
        value={search} onChange={event=>filter(event.target.value)}/>
    </label>
    <div role="group" aria-label="گروه‌های ابزار" className="toolList fill">
      {!visible.length&&<p role="status" className="muted">ابزاری با این نام پیدا نشد.</p>}
      {visible.map(({id,title,tools})=><label key={id} className="toolOption">
        <input type="checkbox" aria-label={title} checked={chosen.includes(id)} onChange={event=>{
          const checked=event.target.checked
          select(ids=>checked?[...ids,id]:ids.filter(value=>value!==id))
        }}/>
        <span className="row"><strong className="fill">{title}</strong><small>{tools.length.toLocaleString('fa-IR')} ابزار</small></span>
        <span className="toolNames">{tools.map(tool=><bdi key={tool.name}>{tool.title}</bdi>)}</span>
      </label>)}
    </div>
    <div className="row">
      <button className="primary fill" onClick={()=>apply(selection)}>
        {selection.length?'اولویت با '+selection.length.toLocaleString('fa-IR')+' گروه':'انتخاب خودکار'}
      </button>
      {selection.length>0&&<button onClick={()=>apply([])}>انتخاب خودکار</button>}
    </div>
  </div>
}

export function ToolPriority({selected,edit,clear,busy}){
  const names=selected.map(group=>group.title).join('، ')
  return <div className="row toolPriority">
    <button className="ghost" title={names} aria-label="تغییر اولویت ابزارها" disabled={busy} onClick={edit}>
      <Wrench size={15} aria-hidden/><span>اولویت با {names}</span>
    </button>
    <button className="icon" aria-label="بازگشت به انتخاب خودکار ابزارها" disabled={busy} onClick={clear}><X size={15}/></button>
  </div>
}
