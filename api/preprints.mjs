import {parseFragment} from 'parse5'
import {publications} from './opportunities.mjs'
import {readPaper} from './papers.mjs'
import {searchSchema} from './source-search.mjs'

// arXiv has one shared request budget across all users, including concurrent
// lookups. Keep the queue bounded so slow requests fall back to Crossref.
let tail=Promise.resolve(),next=0,pausedUntil=0,waiting=0
function schedule(work){
  if(waiting>=4)return Promise.reject(Error('busy'))
  waiting++
  const pending=tail.then(async()=>{
    if(Date.now()<pausedUntil)throw Error('paused')
    const wait=next-Date.now()
    if(wait>0)await new Promise(resolve=>setTimeout(resolve,wait))
    next=Date.now()+3000
    return work()
  }).finally(()=>{waiting--})
  tail=pending.catch(()=>{})
  return pending
}

// Only public author metadata and short reading excerpts, never the PDF,
// position title or the user's local ranking. Coalesce pending lookups too.
const caches=new WeakMap()
function cached(fetch,key,ttl,work){
  if(!caches.has(fetch))caches.set(fetch,new Map())
  const cache=caches.get(fetch)
  const hit=cache.get(key)
  if(hit?.expires>Date.now())return hit.pending
  if(cache.size>=256)cache.delete(cache.keys().next().value)
  const entry={expires:Date.now()+ttl}
  entry.pending=schedule(work).catch(error=>{
    entry.expires=Date.now()+60000
    throw error
  })
  cache.set(key,entry)
  return entry.pending
}

const clean=s=>s.replace(/\s+/gu,' ').trim()
const norm=s=>clean(s.normalize('NFC')).toLowerCase()
const children=(node,tag)=>node?.childNodes?.filter(child=>child.tagName===tag)||[]
function field(node,tag){
  const found=children(node,tag)
  if(found.length!==1||found[0].childNodes.some(child=>child.nodeName!=='#text'))return ''
  const value=clean(found[0].childNodes.map(child=>child.value).join(''))
  return /[\p{Cc}\p{Bidi_Control}\uFFFD]|<\/?[a-z][^>]*>/iu.test(value)?'':value
}

async function arxiv(professor,fetch){
  const url='https://export.arxiv.org/api/query?search_query='+encodeURIComponent('au:"'+professor+'"')+
    '&start=0&max_results=5&sortBy=submittedDate&sortOrder=descending'
  const response=await fetch(url,{
    redirect:'error',credentials:'omit',referrerPolicy:'no-referrer',signal:AbortSignal.timeout(10000),
    headers:{Accept:'application/atom+xml','User-Agent':'HamrahReader/1.0 (+https://app.inobot.example)'},
  })
  const limit=512*1024
  if(response.status!==200||response.redirected||response.url&&response.url!==url||
    !/^(?:application\/(?:atom\+xml|xml)|text\/xml)\s*(?:;|$)/i.test(response.headers.get('content-type')||'')||
    Number(response.headers.get('content-length'))>limit){
    await response.body?.cancel()
    if(response.status===429||response.status===403){
      const after=response.headers.get('retry-after')||''
      const retry=/^\d+$/.test(after)?Date.now()+Number(after)*1000:Date.parse(after)
      pausedUntil=Math.max(Date.now()+60000,Number.isFinite(retry)?retry:0)
    }
    throw Error('unavailable')
  }
  const chunks=[]
  let size=0
  for await(const part of response.body){
    if((size+=part.byteLength)>limit)throw Error('limit')
    chunks.push(part)
  }
  const xml=new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks))
  if(/<!DOCTYPE|<!ENTITY/i.test(xml)||!/<\/feed>\s*$/.test(xml))throw Error('invalid')
  // HTML parsers treat a self-closing XML category as an open parent, which
  // would otherwise hide authors when categories precede the author list.
  const [feed]=children(parseFragment(xml.replace(/<(?:arxiv:primary_category|category)\b[^<>]*\/>/g,'')),'feed')
  if(!feed)throw Error('invalid')
  const rows=[],seen=new Set()
  for(const entry of children(feed,'entry').slice(0,5)){
    if(!children(entry,'author').some(a=>norm(field(a,'name'))===norm(professor)))continue
    // Derive both URLs from the Atom ID. Ignore link tags and redirect targets.
    const id=field(entry,'id').match(/^https?:\/\/arxiv\.org\/abs\/(\d\d(?:0[1-9]|1[0-2])\.\d{4,5}(?:v[1-9]\d{0,3})?)$/)?.[1]
    const title=field(entry,'title').slice(0,290).toWellFormed()
    const base=id?.split('v')[0]
    if(!id||seen.has(base)||!title)continue
    seen.add(base)
    const excerpt=field(entry,'summary').slice(0,900).toWellFormed()
    rows.push({title,url:'https://arxiv.org/abs/'+id,excerpt,
      scope:excerpt?'چکیدهٔ پیش‌چاپ arXiv':'فقط عنوان و شناسهٔ arXiv'})
  }
  return rows
}

const ignore=new Set(('the a an on and in for by to of as or with using from via into towards new based methods approach '+
  'phd doctoral student students postdoc postdoctoral position research researcher associate assistant professor '+
  'fellow fellowship university department project funded opportunity study studies applications science engineering '+
  'دکتری دانشجو پژوهش دانشگاه برای فرصت موقعیت رشته مهندسی').split(' '))
const terms=text=>new Set((norm(text).match(/[\p{L}\d]+/gu)||[]).filter(t=>t.length>=2&&!ignore.has(t)&&/\p{L}/u.test(t)))
const overlap=(wanted,words)=>[...wanted].filter(word=>words.has(word)).length
function relevance(paper,wanted){
  const inTitle=overlap(wanted,terms(paper.title))
  const inAbstract=overlap(wanted,terms(paper.excerpt))
  // Abstract hits help sort, but never authorize a PDF read by themselves.
  return {paper,score:inTitle*10+Math.min(inAbstract,8)+Number(!!paper.excerpt),
    strong:inTitle>=2&&(inTitle*2>=wanted.size||inTitle>=3)}
}

export async function relatedPapers({professor='',topic='',title=''},{fetch=globalThis.fetch,page,download}={}){
  professor=professor.trim().replace(/^(?:Dr|Prof(?:essor)?)\.?\s+/i,'')
  topic=topic.trim()
  const inputs=[professor,topic].filter(Boolean)
  if(!inputs.length||inputs.some(query=>!searchSchema.safeParse({source:'crossref',query}).success))return []
  const fullName=/^[\p{L}\p{M}.'’ -]+$/u.test(professor)&&professor.split(/\s+/).filter(s=>/\p{L}\p{L}/u.test(s)).length>=2
  const [published,preprints]=await Promise.all([
    publications({professor,topic},fetch).catch(()=>[]),
    fullName?cached(fetch,'author:'+norm(professor),86400000,()=>arxiv(professor,fetch)).catch(()=>[]):[],
  ])
  const wanted=terms(title.slice(0,300)+' '+topic)
  const all=[...preprints,...published.map(p=>({...p,scope:p.excerpt?'چکیدهٔ منتشرشده':'فقط عنوان و شناسه'}))]
    .map(p=>relevance(p,wanted)).sort((a,b)=>b.score-a.score)
  const rows=[],seen=new Set()
  for(const {paper} of all){
    const key=norm(paper.title).replace(/[^\p{L}\d]/gu,'')
    if(!key||seen.has(key))continue
    seen.add(key)
    rows.push({...paper})
    if(rows.length===5)break
  }
  const best=all.find(hit=>hit.strong&&preprints.includes(hit.paper)&&rows.some(r=>r.url===hit.paper.url))
  if(best){
    const {paper}=best
    const read=await cached(fetch,paper.url,600000,async()=>{
      // readPaper normally also requests the abstract page. Atom has already
      // supplied these fields, so no additional page request is needed.
      const metadata=async({url})=>url===paper.url?{...paper,text:paper.excerpt}:page?.({url})
      const result=await readPaper(paper.url,{page:metadata,fetch,download})
      if(result.url!==paper.url.replace('/abs/','/pdf/')||!result.excerpt)throw Error('unreadable')
      return {excerpt:result.excerpt,scope:'پیش‌چاپ arXiv · '+result.scope}
    }).catch(()=>null)
    if(read)Object.assign(rows.find(r=>r.url===paper.url),read)
  }
  return rows
}
