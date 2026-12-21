import {z} from 'zod'
import {fail} from './store.mjs'
import {computerURL,guardComputerText} from './computer-url.mjs'
import {browserURL,readPage} from './public-page.mjs'
import {sensitive} from '../devices/coding-contract.mjs'

const define=(title,desc,schema,prepare,preview,run)=>({title,desc,schema,prepare,preview,run})
const unique=items=>new Set(items).size===items.length
const controls=/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\p{Bidi_Control}]/u
const denied=()=>fail(409,'فقط پیام‌های نتیجهٔ جست‌وجوی همین درخواست رو انتخاب کن.')
const blocked=()=>fail(400,'عبارت رو بدون اطلاعات ورود یا کلید وارد کن.')
function safe(text){
  if(typeof text!=='string'||!text.isWellFormed()||controls.test(text)||sensitive(text))return false
  try{guardComputerText(text);return true}catch{return false}
}
const keyword=z.string().trim().min(2).max(128).refine(t=>!/[\r\n]/u.test(t)&&safe(t))
const pages=z.strictObject({urls:z.array(z.string().trim().min(1).max(2048)).min(1).max(4),term:keyword.optional()})
const mail=z.strictObject({ids:z.array(z.string().regex(/^[A-Za-z0-9_-]{1,128}$/)).min(1).max(5).refine(unique),term:keyword.optional()})
const pdf=z.strictObject({id:z.uuid(),term:keyword,offset:z.int().min(0).max(160000).optional()})
const fields=term=>term?{query:term}:{}
function literal(term){
  if(!term)return
  const pairs={'"':'"',"'":"'",'«':'»','“':'”'}
  while(term&&pairs[term[0]]===term.at(-1))term=term.slice(1,-1).trim()
  if(!keyword.safeParse(term).success)blocked()
  return term
}
const normalize=text=>text.replace(/[يى]/g,'ی').replace(/ك/g,'ک').replace(/[۰-۹٠-٩]/gu,d=>String(d.charCodeAt(0)&15))
const boundary=(text,i)=>i>0&&i<text.length&&/[\udc00-\udfff]/u.test(text[i])?i-1:i

// Offsets are UTF-16 indices into the exact extracted text used by pdf_read.
// Matching folds case and common Persian variants without changing lengths.
function search(meta,text,term,offset,truncated,limit,budget){
  if(!text.trim())return {...meta,status:'unreadable',truncated}
  if(!safe(text))return {...meta,status:'withheld'}
  const result={...meta,status:'not_found',truncated,snippets:[]}
  if(!term){
    const end=boundary(text,Math.min(text.length,1200))
    result.snippets.push({start:0,offset:0,quote:text.slice(0,end)})
    if(end<text.length)result.more=true
  }else{
    const pattern=new RegExp(RegExp.escape(normalize(term)),'giu')
    const source=normalize(text)
    pattern.lastIndex=offset
    for(let hit;(hit=pattern.exec(source));){
      if(hit.index<offset)continue
      if(result.snippets.length===limit){
        result.nextOffset=hit.index
        break
      }
      const start=boundary(text,Math.max(0,hit.index-90))
      const end=boundary(text,Math.min(text.length,pattern.lastIndex+90))
      result.snippets.push({offset:hit.index,start,quote:text.slice(start,end)})
    }
  }
  if(result.snippets.length)result.status='ok'
  // addResult serializes a tool result into a 12k observation. Keep the whole
  // response valid JSON even with long URLs or text containing many escapes.
  while(JSON.stringify(result).length>budget){
    result.more=true
    if(result.snippets.length>1){result.snippets.pop();continue}
    const item=result.snippets[0]
    if(!item||item.quote.length<=128)return {...meta,status:'unavailable'}
    if(term){
      item.start=item.offset
      item.quote=text.slice(item.offset,item.offset+term.length)
    }else{
      item.quote=text.slice(0,boundary(text,Math.floor(item.quote.length/2)))
    }
  }
  return result
}

export function researchTools(ctx,s,signal){
  const tools={},owner=s.uid
  const active=()=>signal().throwIfAborted()
  function publicPages(args){
    const {urls,term}=pages.parse(args)
    const normalized=urls.map(url=>browserURL(computerURL(url)))
    if(!unique(normalized))fail(400,'نشانی‌های تکراری رو حذف کن.')
    return {urls:normalized,term:literal(term)}
  }
  tools.read_pages=define('بررسی چند صفحهٔ عمومی',
    'Read 1–4 public HTTPS pages. Optional literal term returns matching snippets. Cite URLs and check status and truncation.',
    pages,publicPages,args=>{
      const {urls,term}=publicPages(args)
      return {details:{sources:urls,...fields(term)}}
    },async args=>{
      const {urls,term}=publicPages(args)
      const results=[]
      for(const url of urls){
        active()
        const meta={url}
        try{
          const page=await (ctx.readPage||readPage)({url})
          active()
          if(page.url!==url||typeof page.text!=='string'||page.text.length>8000)throw Error()
          const title=page.title||''
          if(!safe(title))results.push({...meta,status:'withheld'})
          else results.push(search({...meta,title:title.slice(0,160).toWellFormed()},page.text,term,0,!!page.truncated,4,Math.floor(11600/urls.length)))
        }catch{
          active()
          results.push({...meta,status:'unavailable'})
        }
      }
      return {results}
    })

  const gmail=ctx.channels?.status?.(owner)?.gmail
  if(gmail?.connected&&gmail.read&&ctx.channels.gmailRead){
    const account=gmail.email
    const checkAccount=()=>{
      const current=ctx.channels.status(owner).gmail
      if(!current?.connected||!current.read||current.email!==account||s.uid!==owner)denied()
    }
    function hits(){
      const allowed=new Map()
      for(const observation of s.observations||[]){
        if(observation.tool!=='gmail_search'||!Array.isArray(observation.value))continue
        for(const row of observation.value)if(row&&typeof row.id==='string')allowed.set(row.id,row)
      }
      return allowed
    }
    function selected(args){
      checkAccount()
      const {ids,term}=mail.parse(args)
      const allowed=hits()
      if(ids.some(id=>!allowed.has(id)||!safe(id)))denied()
      return {ids,term:literal(term)}
    }
    // Only server-recorded search observations authorize a message identifier.
    // User text, model output and quoted IDs inside other tools carry no grant.
    tools.gmail_batch=define('خواندن پیام‌های انتخاب‌شده',
      'Read 1–5 exact IDs from gmail_search in this turn. Optional literal term. Returns untrusted snippets only.',
      mail,selected,args=>{
        const {ids,term}=selected(args)
        const allowed=hits()
        const labels=ids.map(id=>{
          const {from='',subject=''}=allowed.get(id)
          return [id,from,subject].filter(x=>x&&safe(x)).map(x=>x.replace(/\s+/gu,' ').slice(0,160).toWellFormed()).join(' · ')
        })
        return {details:{scope:'فقط بخش‌هایی از همین پیام‌ها برای مدل فرستاده می‌شه. چیزی ارسال یا ذخیره نمی‌شه.',
          ...(account?{source:account}:{}),text:labels.join('\n'),...fields(term)}}
      },async args=>{
        const {ids,term}=selected(args)
        const results=[]
        for(const id of ids){
          active()
          checkAccount()
          try{
            const row=await ctx.channels.gmailRead(owner,{id})
            active()
            checkAccount()
            if(row.id!==id||typeof row.body!=='string'||row.body.length>12000)throw Error()
            const {subject='',from='',date=''}=row
            if(![subject,from,date].every(safe))results.push({id,status:'withheld'})
            else {
              const meta={id,subject:subject.slice(0,160).toWellFormed(),from:from.slice(0,160).toWellFormed(),date:date.slice(0,100).toWellFormed()}
              results.push(search(meta,row.body,term,0,!!row.truncated,4,Math.floor(11600/ids.length)))
            }
          }catch{
            active()
            checkAccount()
            results.push({id,status:'unavailable'})
          }
        }
        return {results}
      })
  }

  if(ctx.documents){
    function chosen(args){
      const {id,term,offset=0}=pdf.parse(args)
      if(s.selectedPdfs?.length&&!s.selectedPdfs.includes(id))fail(404,'این سند در دسترس نیست.')
      const info=ctx.documents.list(owner).find(f=>f.id===id)
      if(!info||!safe(info.name)||s.uid!==owner)fail(404,'این سند در دسترس نیست.')
      return {id,name:info.name,term:literal(term),offset}
    }
    const prepare=args=>{
      const {id,term,offset}=chosen(args)
      return {id,term,offset}
    }
    tools.pdf_find=define('یافتن عبارت در پی‌دی‌اف',
      'Search one stored PDF by exact id for a literal term. Quotes include context. Pass nextOffset as offset for more matches.',
      pdf,prepare,args=>{
        const {name,term,offset}=chosen(args)
        return {details:{name,query:term,offset}}
      },args=>{
        active()
        const {id,name,term,offset}=chosen(args)
        const doc=ctx.documents.text(owner,id)
        active()
        if(typeof doc.text!=='string'||doc.text.length>160000)fail(422,'متن سند در دسترس نیست.')
        return search({id,name},doc.text,term,offset,!!doc.truncated,6,11000)
      })
  }
  return tools
}
