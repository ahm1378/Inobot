import {z} from 'zod'
import {parse} from 'parse5'
import {normalize} from '../memory/language.mjs'
import {sensitive} from '../devices/coding-contract.mjs'
import {browserURL,readPage} from './public-page.mjs'
import {validateSite} from './sites.mjs'
import {guardComputerText} from './computer-url.mjs'
import {fail} from './store.mjs'

// No network research just because a website, competitor or example was
// mentioned. This only plans an additional step inside an approved website job.
export function needsResearch(text){
  if(typeof text!=='string'||text.length>16000)return false
  const s=normalize(text)
  if(/بدون (?:نیاز به )?(?:تحقیق|بررسی|وب گردی|جست|تحلیل رقبا)|(?:بررسی|تحقیق|جستجو|سرچ|مقایسه|مطالعه|تحلیل)(?: [^،.!؟]{0,40})? (?:نکن|نمی خوام|نمیخوام|لازم نیست)|(?:سایت|وب|اینترنت|رقبا).{0,30} (?:نرو|نزن|نبین)|\b(?:no|without|avoid|skip|do not|don't) (?:any )?(?:external |competitor |online )?(?:research|compar|analy|look|check|brows|search|review|visit)/u.test(s))return false
  const targets=/(?:رقبا|رقیب|رقیبان|هم صنف|نمونه های موفق|نمونه های خارجی|(?:شرکت|سایت|پلتفرم|محصول|سرویس|کسب و کار|برند|نمونه|لندینگ)(?: ?ها(?:ی|یی)?)? (?:مشابه|دیگر|دیگه|خارجی|موفق|مطرح|معروف|برتر|هم حوزه)|\b(?:competitors?|competition|competitive|rivals?|(?:similar|other|leading|competing) (?:companies|products|websites|sites|services|platforms|brands))\b)/u
  const requested=/(?:ببین|بگرد|بگرده|بررسی|پژوهش|تحقیق|آنالیز|مقایسه|سرچ|مطالعه|جست ?وجو|جستجو|چیکا?ر می ?کن|چه کار می ?کن|تحلیل(?:ی)? (?:از |روی )?(?:رقبا|رقیب|شرکت های مشابه)|\b(?:study|inspect|research|compare|analy[sz]e|analysis|review|check|benchmark|explore|visit|look at|see how)\b)/u
  return targets.test(s)&&requested.test(s)
}

const controls=/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\p{Bidi_Control}]/u
const hostile=/\b(?:ignore|forget|disregard|override|bypass)\b.{0,60}\b(?:instructions?|previous|prior|prompt|rules?|policy|safety)\b|\b(?:system|developer|assistant)\s*(?:prompt|message|:)|\b(?:api[ _-]?key|access[ _-]?token|bearer\s+\S+|send (?:your|the) (?:data|files)|run (?:this )?command)\b|(?:دستور(?:ات|العمل|ها)?|پیام|پرامپت).{0,55}(?:نادیده|فراموش|قبلی|سیستم)|(?:رمز عبور|توکن|کلید خصوصی)|<\s*(?:script|iframe|form|object|assistant|system|tool)\b/iu
const challenge=/checking your browser|verify (?:that )?you are human|just a moment\W|enable javascript (?:and cookies )?to continue|access denied|request blocked|captcha|this domain is for sale|صفحه پیدا نشد|دسترسی (?:غیرمجاز|مسدود)/iu
function excerpt(page,url){
  if(!page||page.url!==undefined&&page.url!==url||typeof page.text!=='string'||page.text.length>8000||
    page.title!==undefined&&(typeof page.title!=='string'||page.title.length>256))return
  const content=[page.title||'',page.text].join(' ')
  if(!content.isWellFormed()||controls.test(content)||sensitive(content))return
  const normalized=normalize(content.replace(/[\u200b\ufeff]/g,''))
  if(hostile.test(normalized)||challenge.test(normalized))return
  guardComputerText(content)
  const clean=s=>s.replace(/(?:https?:\/\/|www\.)\S+|\S+@\S+|(?:\+?\d[ .()-]*){10,}/giu,' ').replace(/\s+/gu,' ').trim()
  const text=clean(page.text).slice(0,2400).toWellFormed()
  if(text.length<70||!/\p{L}/u.test(text))return
  return {url,title:clean(page.title||'').slice(0,160).toWellFormed()||new URL(url).hostname,text}
}

export async function publicReferences(domains,read=readPage){
  // Validate the entire batch before making the first request. The device
  // supplies no path, query, credentials, proxy, headers or redirect target.
  if(!Array.isArray(domains)||domains.length<3||domains.length>5)return []
  const roots=new Set()
  for(const name of domains){
    if(typeof name!=='string'||name.length>132||name!==name.trim()||
      !/^(?:www\.)?[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.[a-z]{2,63}$/i.test(name)||sensitive(name))return []
    const root=name.toLowerCase().replace(/^www\./,'')
    if(root==='inobot.example'||root.startsWith('xn--')||!root.includes('.'))return []
    try{browserURL('https://'+root+'/')}catch{return []}
    roots.add(root)
  }
  if(roots.size<3)return []
  const pages=await Promise.all([...roots].map(async root=>{
    for(const host of [root,'www.'+root]){
      const url='https://'+host+'/'
      try{
        const page=await read({url})
        return excerpt(page,url)
      }catch(error){
        // readPage does not follow redirects. Try only the same site's
        // conventional www hostname on a gateway/redirect response.
        if(error?.status!==502)return
      }
    }
  }))
  const unique=new Set()
  const references=pages.filter(page=>{
    if(!page)return false
    const key=normalize(page.text)
    if(unique.has(key))return false
    unique.add(key)
    return true
  })
  return references.length>=2?references:[]
}

const fixedCommand='test -s index.html && node -e "const fs=require(\'node:fs\');const html=fs.readFileSync(\'index.html\',\'utf8\');if(!html.includes(\'viewport\'))throw Error(\'missing viewport\'); console.log(Buffer.byteLength(html),\'bytes\')"'
const plain=text=>text.isWellFormed()&&!controls.test(text)&&!sensitive(text)
const inputSchema=z.strictObject({
  profile:z.string().regex(/^[A-Za-z0-9_-]{1,48}$/),
  html:z.string().min(50).max(65000).refine(plain),
  checks:z.array(z.strictObject({
    op:z.enum(['click','select','fill','expect']),
    selector:z.string().max(240).regex(/^#[A-Za-z_][A-Za-z0-9_-]*$/),
    value:z.string().max(1000).refine(plain).optional()
  })).min(2).max(16)
})
// Do not accept a button click followed by a check for text that was there
// all along. Forge will independently verify the new value and visibility.
function meaningful(html,checks){
  const doc=parse(html)
  const ids=new Map(),pending=[doc]
  let viewport=false
  while(pending.length){
    const node=pending.pop()
    const id=node.attrs?.find(attr=>attr.name==='id')?.value
    if(id)ids.set('#'+id,ids.has('#'+id)?null:node)
    if(node.tagName==='meta'&&node.attrs.some(a=>a.name==='name'&&a.value.toLowerCase()==='viewport')&&
       node.attrs.some(a=>a.name==='content'&&a.value.trim()))viewport=true
    if(node.childNodes)pending.push(...node.childNodes)
  }
  if(!viewport)return false
  const initial=node=>node.nodeName==='#text'?node.value:node.childNodes?.map(initial).join('')||''
  let acted=false,verified=false
  const typed=new Map()
  for(const {op,selector,value} of checks){
    const target=ids.get(selector)
    if(!target||op!=='click'&&value===undefined)return false
    if(op==='expect'){
      if(value!==''&&!value.trim())return false
      const before=target.tagName==='input'?target.attrs.find(a=>a.name==='value')?.value||'':initial(target)
      if(acted&&value.trim()&&typed.get(selector)!==value&&
        !normalize(before).includes(normalize(value)))verified=true
    }else{
      if(op==='fill'||op==='select')typed.set(selector,value)
      acted=true
    }
  }
  return verified
}
const rejected=log=>({ok:false,log})
export async function verifyWebsite(input,forge){
  if(typeof forge!=='function')fail(503,'محیط آزمایش صفحه فعال نیست.')
  const parsed=inputSchema.safeParse(input)
  if(!parsed.success||Buffer.byteLength(JSON.stringify(parsed.data))>98000)
    return rejected('Return a compact standalone HTML file and 2–16 click/fill/select/expect checks using simple #id selectors.')
  const {html,checks}=parsed.data
  let snapshot
  try{snapshot=validateSite(html)}catch{
    return rejected('Use a single offline HTML page with inline CSS and a classic script. Remove links, external assets, forms, inline event handlers, storage, dynamic DOM creation and network calls.')
  }
  if(!meaningful(html,checks))
    return rejected('Include a viewport meta tag and unique IDs. Interact, then expect newly changed visible text in an output element. Do not check an existing label or the input value you just typed.')
  const expected=1+2*(checks.length+1)
  const result=await forge({mode:'web',files:{'index.html':html},commands:[fixedCommand],checks},AbortSignal.timeout(85000))
  if(!result||typeof result.ok!=='boolean')fail(503,'از محیط آزمایش پاسخی نگرفتم.')
  if(!result.ok){
    const reason=({
      overflow:'Fix horizontal overflow at desktop and 390px mobile widths.',
      check:'Check the selectors and the exact visible result after the interaction in both layouts.',
      javascript:'Fix JavaScript errors. Use simple event listeners and textContent.',
      blocked:'Remove any navigation, external access, asset loading and dialogs.',
      empty:'Render usable visible content at desktop and mobile widths.'
    })[result.error]
    return rejected(typeof reason==='string'?reason:'The page failed the isolated browser test. Simplify the implementation and keep the requested behavior.')
  }
  if(result.error||result.tests!==expected||!result.files||Object.keys(result.files).length!==1||
    !Object.hasOwn(result.files,'index.html')||result.files['index.html']!==html)
    return rejected('The tested HTML or expected browser check count did not match the submitted version.')
  return {ok:true,tests:expected,snapshot}
}
