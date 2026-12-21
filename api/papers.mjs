import {execFile} from 'node:child_process'
import {fileURLToPath} from 'node:url'
import {fail} from './store.mjs'
import {paperBytes,readPage} from './public-page.mjs'
import {publications} from './opportunities.mjs'
const script=fileURLToPath(new URL('./paper-text.mjs',import.meta.url))
const modules=fileURLToPath(new URL('../node_modules',import.meta.url))
let active=0
export async function extractPdf(bytes){
  if(active>=2)fail(429,'دو مقاله در حال بررسیه. چند لحظه بعد دوباره تلاش کن.')
  active++
  try{
    return await new Promise((resolve,reject)=>{
      const args=['--max-old-space-size=150','--permission','--allow-fs-read='+script,'--allow-fs-read='+modules,script]
      const child=execFile(process.execPath,args,{env:{},timeout:18000,killSignal:'SIGKILL',maxBuffer:2500000},(e,out)=>{
        if(e)return reject(e)
        try{resolve(JSON.parse(out))}catch(err){reject(err)}
      })
      child.stdin.on('error',()=>{})
      child.stdin.end(bytes)
    })
  }catch{fail(422,'متن این فایل قابل استخراج نبود. لینک چکیده یا یک پی‌دی‌اف متنی بده.')}
  finally{active--}
}
const plain=t=>String(t||'').replace(/[\p{Cc}\p{Bidi_Control}\s]+/gu,' ').trim()
const clip=(t,n)=>t.length>n?t.slice(0,n).replace(/\s\S*$/,'')+'…':t
const abs=t=>plain(t).match(/(?:\babstract\b|چکیده)\s*[:.]?\s*(.{50,2300}?)(?=\b(?:keywords|subjects:|comments:|introduction)\b|$)/i)?.[1]||plain(t).match(/\babstract\b\s*:?\s*(.{30,1600})/i)?.[1]
export async function readPaper(raw,{page=readPage,download=paperBytes,fetch=globalThis.fetch}={}){
  const u=new URL(raw)
  if(/^(?:dx\.)?doi\.org$/.test(u.hostname)){
    const [paper]=await publications({doi:decodeURIComponent(u.pathname.slice(1))},fetch)
    if(!paper)fail(422,'برای این شناسه مقاله‌ای پیدا نشد.')
    return {...paper,scope:paper.excerpt?'چکیدهٔ منتشرشده':'فقط عنوان و شناسه'}
  }
  const arxiv=u.hostname==='arxiv.org'&&u.pathname.match(/^\/(?:abs|pdf)\/(\d{4}\.\d{4,5}(?:v\d+)?)(?:\.pdf)?\/?$/)?.[1]
  let fallback
  if(arxiv||/\.pdf$/i.test(u.pathname)){
    const url=arxiv?'https://arxiv.org/pdf/'+arxiv:raw
    const metadata=arxiv?page({url:'https://arxiv.org/abs/'+arxiv}).catch(()=>null):null
    try{
      const data=await extractPdf(await download(url))
      const pages=data.pages.map(plain)
      if(!pages.some(t=>t.length>120))fail(422,'این فایل متن قابل خواندن نداره.')
      const title=plain((await metadata)?.title||data.title||'').replace(/^\[[\d.v]+\]\s*/,'')||u.pathname.split('/').pop()
      const abstract=abs(pages.slice(0,2).join(' '))
      const section=/(?:^|\s)(?:\d{1,2}\.?\s*)?(?:Conclusions?(?: and [Ff]uture [Ww]ork)?|CONCLUSIONS?|نتیجه‌گیری)\s+(?=[A-Zآ-ی])/
      const i=pages.findLastIndex(t=>section.test(t))
      const discussion=i<0?'':pages[i].split(section)[1]?.trim()
      const scope='متن '+pages.filter(Boolean).length+' از '+data.count+' صفحه'+(discussion?' · نتیجه‌گیری در صفحهٔ '+(i+1):'')
      return {url,title,scope,excerpt:[clip(abstract||pages.find(t=>t.length>120),480),discussion&&clip(discussion,470)].filter(Boolean).join('\n\n')}
    }catch(error){fallback=await metadata;if(!arxiv||!fallback)throw error}
  }
  const url=arxiv?'https://arxiv.org/abs/'+arxiv:raw
  const p=fallback||await page({url})
  const abstract=abs(p.text)
  return {url,title:p.title,scope:abstract?'چکیدهٔ مقاله':'بخشی از صفحهٔ عمومی',excerpt:clip(abstract||plain(p.text),840)}
}
