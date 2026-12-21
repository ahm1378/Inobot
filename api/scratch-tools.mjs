import {createHash} from 'node:crypto'
import {z} from 'zod'
import {validFiles} from './forge.mjs'
import {sensitive} from '../devices/coding-contract.mjs'

// These operations cannot access a host directory, past turns or a connector.
// A scratch file is just a string in the current encrypted turn, used as an
// input to the existing, separately authorized network-free workspace_run.
const tool=(title,desc,fields,run)=>({title,desc,schema:z.strictObject(fields),run})
const path=z.string().min(1).max(180)
const text=z.string().max(8000)
const revision=value=>createHash('sha256').update(value).digest('hex').slice(0,20)
const version=z.string().regex(/^[0-9a-f]{20}$/)
const reserved=new Set(['task.py','task.mjs','goal.txt','observations.json','selected-pdfs.json'])
const error=message=>({ok:false,error:message})
const meta=(path,value)=>({path,version:revision(value),chars:value.length})
export const internalTool=name=>['discover_tools','tool_search','task_status','task_plan','scratch_list','scratch_read','scratch_write','scratch_edit','scratch_find'].includes(name)
export function scratchTools(ctx,s){
  const tools={
    task_plan:tool('تنظیم برنامهٔ همین کار','Replace the short working checklist for this turn. Only pending work, no actions or completion claims.',{
      pending:z.array(z.string().trim().min(1).max(170)).max(8)
    },({pending})=>{
      if(pending.some(sensitive))return error('Do not include credentials.')
      s.todo=pending
      return {pending}
    }),
    task_status:tool('مرور مراحل و فایل‌های این کار','Inspect pending checklist, names of attempted steps and current temporary files. Calls are not proof of success.',{},()=>({
      pending:s.todo,attempted:(s.receipts||[]).filter(r=>!internalTool(r.tool)).slice(-10).map(r=>r.tool),
      files:Object.keys(s.workFiles||{})
    }))
  }
  if(!ctx.forge)return tools
  function save(path,value){
    if(reserved.has(path)||sensitive(value)||sensitive(path))return error('Reserved name or sensitive content.')
    const next={...s.workFiles,[path]:value}
    try{validFiles(next)}catch{return error('Invalid workspace file or size.')}
    if(Buffer.byteLength(JSON.stringify(next))>80000)return error('Too large for temporary workspace.')
    s.workFiles=next
    return {ok:true,temporary:true,...meta(path,value)}
  }
  const lookup=path=>{
    if(!Object.hasOwn(s.workFiles||{},path)||reserved.has(path))return
    const text=s.workFiles[path]
    if(!sensitive(text)&&!sensitive(path))return text
  }
  const listing=()=>Object.keys(s.workFiles||{}).filter(name=>lookup(name)!==undefined)
  return {...tools,
    scratch_list:tool('فهرست فایل‌های موقت','List this turn’s scratch files and versions.',{},()=>listing().map(p=>meta(p,lookup(p)))),
    scratch_read:tool('خواندن بخشی از فایل موقت','Read a temporary file by exact path and zero-based character offset.',{path,offset:z.int().min(0).max(80000).optional()},({path,offset=0})=>{
      const value=lookup(path)
      if(value===undefined)return error('Unknown temporary path.')
      const end=offset+4500
      return {...meta(path,value),text:value.slice(offset,end).toWellFormed(),...(end<value.length?{nextOffset:end}:{})}
    }),
    scratch_find:tool('جست‌وجو در فایل‌های موقت','Find literal text in this turn’s private scratch files. Lines start at one.',{term:z.string().min(1).max(120)},({term})=>{
      const hits=[]
      for(const path of listing()){
        const rows=lookup(path).split('\n')
        for(const [index,line] of rows.entries()){
          const at=line.indexOf(term)
          if(at<0)continue
          if(hits.length===16)return {hits,more:true}
          hits.push({path,line:index+1,excerpt:line.slice(Math.max(at-80,0),at+160).toWellFormed()})
        }
      }
      return {hits}
    }),
    scratch_write:tool('ساخت فایل موقت','Create a new text input for workspace_run, only for this turn. No download or overwrite.',{path,text},({path,text})=>
      Object.hasOwn(s.workFiles||{},path)?error('Already exists. Use scratch_edit.'):save(path,text)),
    scratch_edit:tool('اصلاح دقیق فایل موقت','Replace a unique literal in a scratch file with matching version. Does not publish changes.',{path,version,old:text.min(1),replacement:text},({path,version,old,replacement})=>{
      const value=lookup(path)
      if(value===undefined||revision(value)!==version)return error('Missing or stale file. Read it again.')
      const start=value.indexOf(old)
      if(start<0||start!==value.lastIndexOf(old))return error('Expected exactly one match.')
      return save(path,value.slice(0,start)+replacement+value.slice(start+old.length))
    })
  }
}
