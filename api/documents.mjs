import {randomUUID,createHash} from 'node:crypto'
import {z} from 'zod'
import {fail} from './store.mjs'
import {extractPdf} from './papers.mjs'
import {producePDF,combinePDF} from './pdf-produce.mjs'

const MB=1024**2
const cap=20*MB
const invalid=()=>fail(422,'پی‌دی‌اف معتبر و بدون رمز انتخاب کن.')
const safe=s=>s.isWellFormed()&&!/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\p{Bidi_Control}]/u.test(s)
const title=z.string().trim().min(1).max(120).refine(t=>safe(t)&&!/[\r\n]/.test(t))
export const makeSpec=z.strictObject({title,text:z.string().trim().min(1).max(30000).refine(safe),style:z.enum(['resume','letter','report'])})
const part=z.strictObject({id:z.uuid(),pages:z.string().trim().max(1200)})
export const combineSpec=z.strictObject({title,parts:z.array(part).min(1).max(25)})
const rankSpec=z.strictObject({ids:z.array(z.uuid()).min(1).max(200),query:z.string().trim().min(1).max(2000).refine(safe)})
const nameFor=title=>Array.from(title.replace(/[\\/]/g,'-').replace(/^\.+|\.pdf$/ig,'').trim()||'document').slice(0,58).join('')+'.pdf'
const clean=s=>s.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\p{Bidi_Control}]/gu,'').trim().toWellFormed()
const tooBig=()=>fail(413,'حجم هر فایل باید حداکثر ۲۰ مگابایت باشه.')
const noFile=()=>fail(404,'این فایل در حساب تو پیدا نشد.')
const hash=b=>createHash('sha256').update(b).digest('hex')

export function pageSelection(raw,count){
  const value=raw.replace(/[۰-۹٠-٩]/g,d=>String(d.charCodeAt(0)&15)).replace(/،/g,',').replace(/[–—]/g,'-').trim()
  const bad=()=>fail(400,'شمارهٔ صفحه‌ها رو بررسی کن. برای نمونه ۱،۳-۵')
  const pages=[]
  for(const item of (value||('1-'+count)).split(',')){
    const match=item.trim().match(/^([1-9]\d{0,5})(?:\s*-\s*([1-9]\d{0,5}))?$/)
    if(!match)bad()
    const first=Number(match[1]),last=Number(match[2]||match[1])
    if(first>count||last>count||first>last)bad()
    if(pages.length+last-first+1>200)fail(400,'خروجی ترکیب حداکثر ۲۰۰ صفحه است.')
    for(let i=first;i<=last;i++)pages.push(i)
  }
  return pages
}
const stop=new Set('the for from one will with this that and are any use all your their our have you has about can work into experience research position wanted applying applicant candidates candidate skills must should need please برای های این یک کار مورد نیاز دارای توانایی است یا در رشته مهارت آشنایی دانش سابقه'.split(' '))
const terms=text=>[...new Set(text.normalize('NFKC').toLowerCase().replace(/ك/g,'ک').replace(/ي/g,'ی')
  .match(/[\p{L}\d][\p{L}\d+#.‌-]*/gu)?.map(w=>w.replace(/[.-]+$/g,'')).filter(w=>w.length>=2&&w.length<=50&&!stop.has(w)&&!/^(\d+|http.*)$/.test(w))||[])]
export function createDocuments(store){
  const {db,run,get,all,seal,open}=store
  db.exec('CREATE TABLE IF NOT EXISTS documents(id TEXT PRIMARY KEY,uid TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,turn TEXT REFERENCES turns(id) ON DELETE SET NULL,created INTEGER NOT NULL,bytes INTEGER NOT NULL,metadata BLOB NOT NULL,extracted BLOB NOT NULL,content BLOB NOT NULL) STRICT; CREATE INDEX IF NOT EXISTS doc_owner ON documents(uid,created)')
  const tag=(uid,id)=>'pdf/'+uid+'/'+id+'/'
  const summary=(uid,{id,metadata,bytes,created})=>({id,created,bytes,...open(tag(uid,id)+'meta',metadata)})
  function list(uid){return all('SELECT id,metadata,bytes,created FROM documents WHERE uid=? ORDER BY created DESC',uid).map(r=>summary(uid,r))}
  function attach(uid,turns){
    if(!turns.length)return turns
    const index=new Map()
    for(const row of all('SELECT id,turn,metadata,bytes,created FROM documents WHERE uid=? AND turn IS NOT NULL',uid)){
      if(!index.has(row.turn))index.set(row.turn,[])
      index.get(row.turn).push(summary(uid,row))
    }
    return turns.map(t=>index.has(t.id)?{...t,documents:index.get(t.id)}:t)
  }
  function file(uid,id){
    const row=get('SELECT id,metadata,created,bytes,content FROM documents WHERE uid=? AND id=?',uid,z.uuid().parse(id))
    if(!row)noFile()
    const bytes=Buffer.from(open(tag(uid,id)+'content',row.content),'base64')
    return {info:summary(uid,row),bytes}
  }
  function text(uid,id){
    const row=get('SELECT extracted FROM documents WHERE uid=? AND id=?',uid,z.uuid().parse(id))
    if(!row)noFile()
    return open(tag(uid,id)+'text',row.extracted)
  }
  function budget(uid,size){
    const row=get('SELECT count(*) n,coalesce(sum(bytes),0) total FROM documents WHERE uid=?',uid)
    if(row.n>=200||size+row.total>300*MB)fail(409,'سقف ۲۰۰ فایل یا ۳۰۰ مگابایت پر شده. چند فایل رو حذف کن.')
    if(size>cap)tooBig()
  }
  async function save(uid,name,bytes,turn=null,expected=null,original=''){
    if(!Buffer.isBuffer(bytes)||bytes.subarray(0,5).toString()!=='%PDF-')invalid()
    if(!name||!name.isWellFormed()||Buffer.byteLength(name)>255||!/^.+\.pdf$/i.test(name)||/^[. ]|[\\/\p{Cc}\p{Bidi_Control}]/u.test(name))fail(400,'یک نام ساده با پسوند pdf انتخاب کن.')
    budget(uid,bytes.length)
    const result=await extractPdf(bytes)
    if(!Number.isSafeInteger(result.count)||result.count<1||expected&&result.count!==expected)invalid()
    const id=randomUUID(),key=tag(uid,id)
    const source=clean(original||result.pages.join('\n\n'))
    const details={text:source.slice(0,160000).toWellFormed(),truncated:source.length>160000||!original&&(result.pages.length!==result.count||result.pages.some(s=>s.length>=20000))}
    if(!original){
      const empty=result.pages.flatMap((page,i)=>page.trim()?[]:[i+1])
      if(empty.length)details.unreadablePages=empty
    }
    const metadata={name,pages:result.count,readable:!!source}
    const created=Date.now()
    const blob=seal(key+'content',bytes.toString('base64'))
    budget(uid,bytes.length)
    if(turn&&!get("SELECT 1 FROM turns WHERE uid=? AND id=? AND status='running'",uid,turn))fail(409,'کار متوقف شده.')
    run('INSERT INTO documents(id,uid,turn,created,bytes,metadata,extracted,content) VALUES (?,?,?,?,?,?,?,?)',id,uid,turn,created,bytes.length,seal(key+'meta',metadata),seal(key+'text',details),blob)
    if(hash(file(uid,id).bytes)!==hash(bytes)){run('DELETE FROM documents WHERE uid=? AND id=?',uid,id);invalid()}
    return {id,...metadata,created,bytes:bytes.length}
  }
  const busy=new Set()
  async function single(uid,fn){
    if(busy.has(uid))fail(409,'منتظر تکمیل پردازش فایل قبلی بمون.')
    busy.add(uid)
    try{return await fn()}finally{busy.delete(uid)}
  }
  async function upload(uid,req,q){
    if(req.headers['content-type']!=='application/pdf')invalid()
    if(Number(req.headers['content-length'])>cap)tooBig()
    return single(uid,async()=>{
      const parts=[]
      let size=0
      for await(const part of req){
        if((size+=part.length)>cap)tooBig()
        parts.push(part)
      }
      return save(uid,q.get('name'),Buffer.concat(parts,size))
    })
  }
  async function create(uid,body,turn){
    const args=makeSpec.parse(body)
    return single(uid,async()=>save(uid,nameFor(args.title),await producePDF(args),turn,null,args.title+'\n\n'+args.text))
  }
  async function combine(uid,body,turn){
    const {parts,title}=combineSpec.parse(body)
    return single(uid,async()=>{
      const selections=parts.map(part=>{
        const row=get('SELECT id,bytes,metadata,created FROM documents WHERE uid=? AND id=?',uid,part.id)
        if(!row)noFile()
        return {id:part.id,bytes:row.bytes,pages:pageSelection(part.pages,summary(uid,row).pages)}
      })
      const count=selections.reduce((n,x)=>n+x.pages.length,0)
      if(count>200||selections.reduce((n,x)=>n+x.bytes,0)>60*MB)fail(413,'حداکثر ۲۰۰ صفحه و ۶۰ مگابایت ورودی رو انتخاب کن.')
      const output=await combinePDF(selections.map(({id,pages})=>({bytes:file(uid,id).bytes,pages})))
      return save(uid,nameFor(title),output,turn,count)
    })
  }
  function rank(uid,body){
    const {ids,query}=rankSpec.parse(body)
    const keys=terms(query).slice(0,80)
    if(!keys.length)fail(400,'چند کلیدواژهٔ متمایز برای مقایسه بنویس.')
    const index=new Map(list(uid).map(f=>[f.id,f]))
    const results=[...new Set(ids)].map(id=>{
      const info=index.get(id)
      if(!info)noFile()
      const doc=text(uid,id)
      const words=new Set(terms(doc.text))
      return {id,name:info.name,readable:info.readable,truncated:doc.truncated,
        matched:keys.filter(k=>words.has(k)),missing:keys.filter(k=>!words.has(k))}
    })
    return {results:results.sort((a,b)=>b.matched.length-a.matched.length)}
  }
  function download(uid,id,res){
    const {info,bytes}=file(uid,id)
    res.setHeader('Content-Security-Policy',"sandbox; default-src 'none'")
    res.setHeader('Content-Disposition',"attachment; filename=document.pdf; filename*=UTF-8''"+encodeURIComponent(info.name).replace(/'/g,'%27'))
    res.setHeader('Content-Type','application/pdf')
    res.setHeader('Content-Length',bytes.length)
    res.end(bytes)
  }
  function remove(uid,body){
    const {id}=z.strictObject({id:z.uuid()}).parse(body)
    if(!run('DELETE FROM documents WHERE uid=? AND id=?',uid,id).changes)noFile()
    return {ok:true}
  }
  return {list,text,rank,upload,combine,create,download,remove,attach,file}
}
