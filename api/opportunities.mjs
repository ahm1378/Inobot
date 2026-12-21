import {feedName,jobFeed} from './job-feed.mjs'
import {parse,parseFragment} from 'parse5'
import {z} from 'zod'
import {searchSchema} from './source-search.mjs'
import {fail} from './store.mjs'

const sources=[
  ['KTH','kth.varbi.com'],['Lund','lu.varbi.com'],['Uppsala','uu.varbi.com'],
  ['Karolinska','ki.varbi.com'],['Umeå','umu.varbi.com'],['ETH Zürich','jobs.ethz.ch'],[feedName,'www.jobs.cam.ac.uk']
]
const clean=s=>String(s||'').replace(/[\p{Cc}\u202a-\u202e\u2066-\u2069\s]+/gu,' ').trim()
function *nodes(root){
  const stack=[root]
  while(stack.length){
    const node=stack.pop()
    if(['script','style','template','svg','iframe'].includes(node.tagName))continue
    yield node
    for(let i=(node.childNodes?.length||0)-1;i>=0;i--)stack.push(node.childNodes[i])
  }
}
function content(root){
  let value=''
  for(const node of nodes(root))if(node.nodeName==='#text')value+=' '+node.value
  return clean(value)
}
const attr=(node,name)=>node.attrs?.find(a=>a.name===name)?.value||''
export function parseJobs(source,host,html){
  const results=new Map()
  for(const node of nodes(parse(html))){
    if(node.tagName!=='a')continue
    const raw=attr(node,'href')
    const eth=host==='jobs.ethz.ch'
    if(eth?!/^\/job\/view\/JOPG_ethz_[\w-]+$/.test(raw):
      !raw.startsWith('https://'+host+'/en/')||!/^https:\/\/[\w.]+\/en\/what:job\/jobID:\d+\/$/.test(raw))continue
    const url=new URL(raw,'https://'+host).href
    if(eth){
      const title=attr(node,'aria-label').split(/ - \d+%/)[0]||content(node)
      if(title)results.set(url,{url,source,title:clean(title).slice(0,200),deadline:''})
    }else{
      const value=content(node)
      if(!value)continue
      if(/^\d{4}-\d\d-\d\d$/.test(value)){
        if(results.has(url)&&Number.isFinite(Date.parse(value))&&new Date(value).toISOString().slice(0,10)===value)results.get(url).deadline=value
      }else if(!results.has(url)&&attr(node.parentNode,'class').includes('pos-title')){
        results.set(url,{url,source,title:value.slice(0,200),deadline:''})
      }
    }
  }
  return [...results.values()]
}

// Fixed public indexes only. The user's query and profile never go to job boards.
async function request(fetch,url,mime,cap=1200000){
  const r=await fetch(url,{headers:{Accept:mime,'User-Agent':'HamrahReader/1.0 (+https://app.inobot.example)'},redirect:'error',
    credentials:'omit',referrerPolicy:'no-referrer',signal:AbortSignal.timeout(10000)})
  if(!r.ok||r.redirected||r.headers.get('content-type')?.split(';')[0]!==mime||Number(r.headers.get('content-length'))>cap){
    await r.body?.cancel()
    throw Error('unavailable')
  }
  const parts=[]
  let size=0
  for await(const part of r.body){
    if((size+=part.byteLength)>cap)throw Error('limit')
    parts.push(part)
  }
  return Buffer.concat(parts).toString('utf8')
}
const words=value=>clean(value).toLowerCase().replace(/\u200c+/g,' ')
  .replace(/هوش مصنوعی|artificial intelligence|\bai\b/g,' artificialintelligence ')
  .replace(/یادگیری ماشینی?|machine learning/g,' machinelearning ')
  .replace(/یادگیری عمیق|deep learning/g,' deeplearning ')
  .replace(/یادگیری تقویتی|reinforcement learning/g,' reinforcementlearning ')
  .replace(/شبکه (?:های )?عصبی|neural networks?/g,' neuralnetwork ')
  .replace(/بینایی ماشین|computer vision/g,' computervision ')
  .replace(/پسا ?دکتری|post[- ]?doc(?:toral)?s?/g,' postdoc ')
  .replace(/دکترا|دکتری|دکتر[ای]?|ph\.?d\.?s?\b|\bdoctoral\b/g,' phd ')
  .replace(/رباتیک/g,' robotics ').replace(/علوم کامپیوتر/g,' computer science ').replace(/مهندسی/g,' engineering ')
  .replace(/(?:بریتانیا|انگلستان|انگلیس|united kingdom|britain|england)/g,' uk ').replace(/کمبریج/g,' cambridge ')
  .replace(/(?:کانادا|canada)/g,' canada ').replace(/(?:آمریکا|امریکا|united states|usa)/g,' usa ').replace(/(?:آلمان|germany)/g,' germany ')
  .replace(/یادگیری/g,' learning ').replace(/سوئد/g,' sweden ').replace(/سوئیس/g,' switzerland ')
  .split(/[^\p{L}\d]+/u).filter(w=>w.length>1&&!['of','for','and','on','to','the','in','with','at','position','positions','student','opportunities','پوزیشن','موقعیت','اپلای','در','برای','پیدا','کن','یه','برام','های','فاند'].includes(w))
const readable={phd:'PhD',machinelearning:'machine learning',deeplearning:'deep learning',artificialintelligence:'AI',computervision:'computer vision',reinforcementlearning:'reinforcement learning',neuralnetwork:'neural networks'}
const categories=['uk','cambridge','usa','canada','germany','sweden','switzerland','phd','postdoc','kth','eth','lund','uppsala','karolinska','umeå']
export function rankJobs(rows,query,interests='',today=new Date().toISOString().slice(0,10)){
  const terms=[...new Set(words(query))]
  const focus=terms.filter(t=>!categories.includes(t))
  const profile=new Set(words(interests))
  const hits=[]
  for(const job of rows){
    if(job.deadline&&job.deadline<today)continue
    const tokens=new Set(words(job.title+' '+job.source+' '+(job.source==='ETH Zürich'?'switzerland':job.source===feedName?'uk':'sweden')))
    if([...tokens].some(t=>t.endsWith('learning')))tokens.add('learning')
    const matches=terms.filter(t=>tokens.has(t))
    const relevant=focus.filter(t=>tokens.has(t))
    const close=focus.some(t=>['machinelearning','artificialintelligence','deeplearning'].includes(t))&&
      ['machinelearning','deeplearning','neuralnetwork','artificialintelligence','computervision','reinforcementlearning'].some(t=>tokens.has(t))
    if(!terms.length||(!matches.length&&!close)||focus.length&&!relevant.length&&!close)continue
    if(terms.some(t=>categories.includes(t)&&!tokens.has(t)))continue
    const why=matches.map(t=>readable[t]||t).join(' · ')
    const related=[...profile].filter(t=>tokens.has(t)&&!categories.includes(t))
    const match=[focus.length&&!relevant.length?'حوزهٔ نزدیک':'',why,related.length?'هم‌پوشانی با علایق شما در '+related.map(t=>readable[t]||t).slice(0,3).join('، '):''].filter(Boolean).join(' · ')
    hits.push({job:{...job,match},score:matches.length*10+Math.min(related.length,4)})
  }
  return hits.sort((a,b)=>b.score-a.score||(a.job.deadline||'9999').localeCompare(b.job.deadline||'9999')).slice(0,30).map(x=>x.job)
}
export const jobQuery=z.strictObject({query:z.string().trim().min(2).max(150).refine(q=>searchSchema.safeParse({source:'crossref',query:q}).success)})
export function createJobSearch(fetch=globalThis.fetch){
  const cache=new Map()
  async function board(source,host){
    const cached=cache.get(host)
    if(cached?.until>Date.now())return cached.pending
    const url='https://'+host+(host==='jobs.ethz.ch'?'/':'/en/')
    const pending=(source===feedName?jobFeed(fetch):request(fetch,url,'text/html').then(data=>{
      const jobs=parseJobs(source,host,data)
      if(!jobs.length)throw Error('empty')
      return jobs
    })).catch(e=>{cache.delete(host);throw e})
    cache.set(host,{until:Date.now()+10*60000,pending})
    return pending
  }
  return async(body,interests='')=>{
    const {query}=jobQuery.parse(body)
    const all=await Promise.allSettled(sources.map(pair=>board(...pair)))
    const unavailable=sources.filter((_,i)=>all[i].status==='rejected').map(s=>s[0])
    const rows=all.flatMap(item=>item.value||[])
    return {results:rankJobs(rows,query,interests),unavailable,
      linkedin:'https://www.linkedin.com/jobs/search/?'+new URLSearchParams({keywords:query})}
  }
}

const norm=s=>clean(s).normalize('NFD').replace(/\p{M}/gu,'').toLowerCase().replace(/[^\p{L}]+/gu,' ').trim()
const plain=s=>typeof s==='string'?content(parseFragment(s.slice(0,9000))):''
export async function publications({professor,topic,doi},fetch=globalThis.fetch){
  const endpoint='https://api.crossref.org/works'
  const params=new URLSearchParams({rows:12,select:'DOI,title,abstract,author'})
  if(doi){
    if(!/^10\.\d{4,9}\/[-._;()/:a-z\d]{1,200}$/i.test(doi))fail(400,'شناسهٔ مقاله رو بررسی کن.')
  }else{
    for(const [key,value] of [['author',professor],['bibliographic',topic]])if(value){
      searchSchema.parse({source:'crossref',query:value})
      params.set('query.'+key,value)
    }
    if(!topic&&!professor)return []
  }
  const path=doi?'/'+encodeURIComponent(doi):'?'+params
  const {message}=JSON.parse(await request(fetch,endpoint+path,'application/json'))
  const results=[]
  for(const item of doi?[message]:message.items){
    const id=item.DOI,title=plain(item.title?.[0])
    if(!title||!/^10\.\d{4,9}\/[-._;()/:a-z\d]{1,200}$/i.test(id)||id.split('/').some(s=>s==='.'||s==='..'||!s))continue
    if(doi&&id.toLowerCase()!==doi.toLowerCase())continue
    if(!doi&&professor&&!item.author?.some(a=>norm((a.given||'')+' '+(a.family||''))===norm(professor)))continue
    const url='https://doi.org/'+id
    if(!results.some(x=>x.url===url))results.push({title:title.slice(0,290),url,excerpt:plain(item.abstract).replace(/^abstract\s*/i,'').slice(0,900)})
  }
  return results.sort((a,b)=>Number(!!b.excerpt)-Number(!!a.excerpt)).slice(0,5)
}

export function applicationQuery(input){
  const text=input.trim()
  const explicit=text.match(/^(?:\/apply|اپلای(?: برای)?)\s*[:：]?\s+([^\n]{2,150})$/i)
  const natural=text.match(/^(?:لطفا[ً]? )?(?:برام )?(?:چند تا |چندتا |چند |یه )?(?:موقعیت|پوزیشن|فرصت)(?:[ ‌]?های?)? (.{2,125}?) (?:رو |را )?(?:برام )?(?:پیدا کن|بگرد|جست[ ‌]?وجو کن|بهم نشون بده)[.؟!]?$/u)
  const query=(explicit||natural)?.[1]?.trim()
  if(!query||!jobQuery.safeParse({query}).success)return
  if(/^\/apply /i.test(text))return query
  if(/(?:ایمیل|بفرست|ارسال|ثبت کن|پر کن|linkedin|لینکدین|از طریق|اپلای کن|انجام بده|چطور|چیست|چیه|[؟?])/i.test(query))return
  if(natural&&!/(?:دکترا|دکتری|تحصیلی|پژوهشی|phd|postdoc|دانشگاه)/i.test(query))return
  return query
}
export function applicationDigest({results,unavailable},saved=[]){
  const seen=new Set(saved.map(s=>s.url))
  const fresh=results.filter(item=>!seen.has(item.url))
  const items=fresh.slice(0,8).map(({title,source,url,deadline})=>{
    const label=title.replace(/[\x60\\*_[\]()<>!~|]/g,' ').replace(/\s+/g,' ').trim()
    return '- ['+label+']('+url+') · '+source+(deadline?' · مهلت '+deadline:' · مهلت رو در آگهی بررسی کن')
  })
  const note=results.length?'از '+results.length.toLocaleString('fa-IR')+' موقعیت مرتبط، '+fresh.length.toLocaleString('fa-IR')+' مورد هنوز در فهرست پیگیریت نیست.':
    'در فهرست‌هایی که بررسی کردم مورد منطبقی پیدا نشد.'
  return [note,items.join('\n'),unavailable.length?'این منابع در دسترس نبودن — '+unavailable.join('، '):'',
    'از بخش «اپلای» می‌تونی آگهی‌ها رو بررسی کنی و برای استاد نامه آماده کنی.'].filter(Boolean).join('\n\n')
}
