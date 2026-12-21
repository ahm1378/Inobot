import {z} from 'zod'
import {searchSchema} from './source-search.mjs'
import {fail} from './store.mjs'

// Only a short public research subject can leave the app.
export const researcherQuery=z.strictObject({
  query:z.string().trim().min(2).max(150).refine(q=>
    searchSchema.safeParse({source:'crossref',query:q}).success&&
    /\p{L}/u.test(q)&&!/[^\p{L}\p{M}\p{N} ‌+#().,&-]|\p{N}{6}|[\w-]{30,}|(?:\p{N}[ .-]?){8}/u.test(q))
})
const cap=768*1024
async function works(query,from,to,fetcher){
  const url=new URL('https://api.openalex.org/works')
  url.search=new URLSearchParams({
    search:query,filter:'type:article,is_retracted:false,has_doi:true,from_publication_date:'+from+',to_publication_date:'+to,
    select:'title,publication_year,publication_date,doi,type,is_retracted,authorships','per_page':'12'
  })
  const signal=AbortSignal.timeout(10000)
  const r=await fetcher(url.href,{headers:{Accept:'application/json','User-Agent':'HamrahReader/1.0 (+https://app.inobot.example)'},
    signal,credentials:'omit',referrerPolicy:'no-referrer',redirect:'error'})
  if(!r.ok||r.redirected||r.headers.get('content-type')?.split(';')[0].trim().toLowerCase()!=='application/json'||
    Number(r.headers.get('content-length'))>cap){
    await r.body?.cancel()
    throw Error('unavailable')
  }
  const chunks=[]
  let bytes=0
  for await(const part of r.body){
    signal.throwIfAborted()
    if((bytes+=part.byteLength)>cap)throw Error('limit')
    chunks.push(part)
  }
  const data=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks)))
  if(!Array.isArray(data?.results))throw Error('invalid')
  return data.results.slice(0,12)
}

function label(value,limit){
  if(typeof value!=='string'||value.length>limit||!value.isWellFormed()||
    !/\p{L}/u.test(value)||/[\p{Cc}\p{Bidi_Control}<>@]|https?:|www\.|javascript:|mailto:/iu.test(value))return ''
  return value.replace(/\s+/gu,' ').trim()
}
function paperFor(work,from,to){
  if(work?.type!=='article'||work.is_retracted!==false||!Array.isArray(work.authorships))return
  const year=work.publication_year,date=work.publication_date
  if(!Number.isInteger(year)||year<Number(from.slice(0,4))||year>Number(to.slice(0,4)))return
  if(date!=null&&(typeof date!=='string'||!/^\d{4}-\d\d-\d\d$/.test(date)||date<from||date>to||
    Number(date.slice(0,4))!==year||!Number.isFinite(Date.parse(date))||new Date(date).toISOString().slice(0,10)!==date))return
  const title=label(work.title,350)
  if(!title||typeof work.doi!=='string'||work.doi.length>256)return
  const doi=work.doi.replace(/^https:\/\/doi\.org\//i,'')
  if(!/^10\.\d{4,9}\/[-._;()/:a-z\d]+$/i.test(doi)||doi.split('/').some(s=>!s||s==='.'||s==='..'))return
  return {title,year,doi,url:'https://doi.org/'+doi}
}

// Authorship is evidence for a paper only. It does not establish a faculty
// position, a current affiliation, a vacancy, or a contact address.
export async function searchResearchers(query,fetcher=globalThis.fetch){
  const parsed=researcherQuery.safeParse({query})
  if(!parsed.success)fail(400,'فقط موضوع عمومی پژوهش رو بدون نشانی یا اطلاعات شخصی بنویس.')
  const now=new Date(),to=now.toISOString().slice(0,10)
  now.setUTCFullYear(now.getUTCFullYear()-5)
  const from=now.toISOString().slice(0,10)
  let rows
  try{rows=await works(parsed.data.query,from,to,fetcher)}
  catch{fail(503,'جست‌وجوی نویسنده‌ها فعلاً در دسترس نیست.')}
  const results=[],seen=new Set()
  for(const work of rows){
    const paper=paperFor(work,from,to)
    if(!paper)continue
    const authors=work.authorships.slice(0,100)
    const corresponding=authors.filter(a=>a?.is_corresponding===true)
    const selected=corresponding.length?corresponding:authors.filter(a=>a?.author_position==='last')
    for(const a of selected){
      const authorUrl=a.author?.id,name=label(a.author?.display_name,120)
      if(!name||typeof authorUrl!=='string'||!/^https:\/\/openalex\.org\/A[1-9]\d{0,18}$/.test(authorUrl)||seen.has(authorUrl))continue
      const institution=Array.isArray(a.institutions)?label(a.institutions[0]?.display_name,160):''
      results.push({name,authorUrl,institution,authorship:corresponding.length?'corresponding':'last',paper})
      seen.add(authorUrl)
      break
    }
    if(results.length===6)break
  }
  return {source:'OpenAlex',results}
}
