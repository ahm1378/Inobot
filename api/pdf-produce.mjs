import {execFile} from 'node:child_process'
import {mkdtemp,readFile,readdir,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {chromium} from 'playwright-core'
import {fail} from './store.mjs'

const dist=fileURLToPath(new URL('../dist/',import.meta.url))
const combineScript=fileURLToPath(new URL('./pdf-combine.mjs',import.meta.url))
const modules=fileURLToPath(new URL('../node_modules',import.meta.url))
const outputLimit=20*1024*1024
let active=false
async function exclusive(work){
  if(active)fail(429,'ساخت یک PDF در جریانه. کمی بعد دوباره امتحان کن.')
  active=true
  try{return await work()}
  finally{active=false}
}

async function fonts(){
  const files=await readdir(dist)
  const faces=[]
  for(const [subset,range] of [
    ['arabic','U+0600-06FF,U+0750-077F,U+0870-08FF,U+200C-200D,U+FB50-FDFF,U+FE70-FEFC'],
    ['latin-ext','U+0100-024F,U+1E00-1EFF'],
    ['latin','U+0000-00FF,U+2000-200B,U+2010-206F,U+20AC,U+2122,U+2190-2199,U+2212']
  ]){
    const file=files.find(f=>f.startsWith('vazirmatn-'+subset+'-wght-normal-')&&f.endsWith('.woff2'))
    const data=await readFile(join(dist,file))
    faces.push(`@font-face{font-family:Vazir;font-style:normal;font-weight:100 900;src:url(data:font/woff2;base64,${data.toString('base64')}) format('woff2');unicode-range:${range}}`)
  }
  return faces.join('\n')
}

function plain(value,limit){
  if(typeof value!=='string'||value.length>limit||!value.isWellFormed())return ''
  return value.replace(/\r\n?/g,'\n').replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f\p{Bidi_Control}]/gu,' ').trim()
}
const escape=s=>s.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;')
const rtl=s=>/[\p{Script=Arabic}\p{Script=Hebrew}]/u.test(s.match(/\p{L}/u)?.[0]||'')
function inline(value){
  return escape(value).replace(/[\p{Nd}]+(?:[.,٫][\p{Nd}]+)?(?:\s*[-−+×÷=]\s*[\p{Nd}]+(?:[.,٫][\p{Nd}]+)?)+/gu,m=>'<bdi dir="ltr">'+m+'</bdi>').replace(/\*\*([^*\n]{1,160})\*\*/g,'<strong>$1</strong>')
}
function tableCells(raw){
  const line=raw?.trim()
  if(!line?.startsWith('|')||!line.endsWith('|'))return
  const cells=line.slice(1,-1).split('|').map(v=>v.trim())
  if(cells.length>=2&&cells.length<=12)return cells
}
function markup(text){
  const blocks=[]
  let list='',space=false
  const lines=text.split('\n')
  for(let i=0;i<lines.length;i++){
    const line=lines[i].trim()
    const headers=tableCells(line)
    const dividers=headers&&tableCells(lines[i+1])
    if(headers&&dividers?.length===headers.length&&dividers.every(cell=>/^:?-{2,}:?$/.test(cell))){
      if(list){blocks.push('</ul>');list=''}
      const direction=rtl(headers.join(' '))?'rtl':'ltr'
      const row=(cells,tag)=>'<tr>'+cells.map(c=>'<'+tag+' dir="auto">'+inline(c)+'</'+tag+'>').join('')+'</tr>'
      blocks.push('<table dir="'+direction+'"><thead>'+row(headers,'th')+'</thead><tbody>')
      i++
      while(i+1<lines.length){
        const cells=tableCells(lines[i+1])
        if(cells?.length!==headers.length)break
        blocks.push(row(cells,'td'))
        i++
      }
      blocks.push('</tbody></table>');space=false;continue
    }
    const item=/^[-*•]\s+(.+)$/.exec(line)
    const dir=rtl(line)?'rtl':'ltr'
    if(list&&(!item||list!==dir)){blocks.push('</ul>');list=''}
    if(!line){space=true;continue}
    const gap=space?' class="gap"':''
    space=false
    if(item){
      if(!list){blocks.push(`<ul dir="${dir}"${gap}>`);list=dir}
      blocks.push('<li>'+inline(item[1])+'</li>')
      continue
    }
    const heading=/^(#{1,3})\s+(.+)$/.exec(line)
    const tag=heading?'h'+(heading[1].length+1):'p'
    blocks.push(`<${tag} dir="${dir}"${gap}>${inline(heading?heading[2]:line)}</${tag}>`)
  }
  if(list)blocks.push('</ul>')
  return blocks.join('')
}

// User content is exclusively escaped text nodes. The only embedded assets
// are trusted fonts from our own build. No user HTML, Markdown links or URLs.
async function layout(title,text,style){
  const persian=rtl(title)
  const heading=text.match(/^#{1,3}\s+([^\n]+)(?:\n+|$)/u)
  if(heading&&heading[1].trim()===title)text=text.slice(heading[0].length)
  return `<!doctype html><html dir="${persian?'rtl':'ltr'}" lang="${persian?'fa':'en'}">
  <meta charset="utf-8">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; font-src data:; base-uri 'none'; form-action 'none'; object-src 'none'">
  <title>${escape(title)}</title>
  <style>
    ${await fonts()}
    @page{
      size:A4;margin:22mm 23mm 23mm;
      @bottom-center{content:counter(page) "  /  " counter(pages);direction:ltr;font:500 9pt Vazir,sans-serif;color:#667785}
    }
    *{box-sizing:border-box}
    body{margin:0;color:#213245;font:400 11pt/1.77 Vazir,sans-serif;overflow-wrap:anywhere;print-color-adjust:exact}
    h1,h2,h3,h4{break-after:avoid;line-height:1.43;text-align:start}
    h1{font-size:24pt;font-weight:770;margin:0 0 7mm;padding-block:0 5mm;border-bottom:1pt solid #ccdadc;color:#112c3d}
    h1::before{content:"";display:block;width:15mm;height:1.4mm;background:#13776e;margin-bottom:5mm}
    h2,h3,h4{font-weight:690;margin:6mm 0 1.8mm}
    h2{color:#10685f;font-size:15pt}
    h3{font-size:13pt} h4{font-size:11.5pt}
    table{width:100%;border-collapse:collapse;table-layout:fixed;margin:5mm 0;font-size:10pt;font-variant-numeric:tabular-nums}
    th,td{padding:2.5mm 2mm;border-bottom:1px solid #d5e0e3;text-align:center;overflow-wrap:anywhere}
    th{font-weight:680;background:#e4f2ee;color:#16524e}
    tbody tr:nth-child(even){background:#f5f8fa} tr{break-inside:avoid}
    p,li{orphans:2;widows:2;text-align:start}
    p,ul{margin:0 0 1.5mm}
    p.gap,ul.gap{margin-top:4mm}
    ul{padding-inline-start:6mm}
    li{padding-inline-start:1.5mm;margin-bottom:1.2mm}
    li::marker{color:#13776e}
    [dir=rtl] p:not([dir=ltr]),p[dir=rtl],ul[dir=rtl]{line-height:1.95}
    .letter{font-size:11.5pt;line-height:1.76;color:#253644}
    .letter h1{font-size:19pt;font-weight:690;padding-bottom:4mm;margin-bottom:9mm}
    .letter h1::before{display:none}
    .letter p{margin-bottom:0}
    .resume{font-size:10.5pt;line-height:1.57}
    .resume h1{font-size:26pt;border:0;padding:0;margin-bottom:3mm}
    .resume h1::before{display:none}
    .resume h2{font-size:13pt;margin-top:5mm;border-bottom:.7pt solid #c4d6d6;padding-bottom:1.4mm}
    .resume h3{font-size:11.5pt;margin-top:3mm}
    .resume li{margin-bottom:.6mm}
  </style><body class="${style}"><h1>${escape(title)}</h1>${markup(text)}</body></html>`
}

async function print(browser,html){
  const page=await browser.newPage({offline:true,javaScriptEnabled:false,serviceWorkers:'block',acceptDownloads:false})
  await page.context().route('**/*',r=>r.abort('blockedbyclient'))
  await page.emulateMedia({media:'print'})
  await page.setContent(html,{waitUntil:'load',timeout:6500})
  const ready=await page.evaluate(async()=>{
    await Promise.all(['Aa','سلام'].map(sample=>document.fonts.load('400 11pt Vazir',sample)))
    await document.fonts.ready
    return [...document.fonts].every(font=>font.status!=='error')
  })
  if(!ready)throw Error('font')
  return page.pdf({format:'A4',preferCSSPageSize:true,printBackground:true,tagged:true,outline:true})
}

export async function producePDF({title,text,style='report'}={}){
  title=plain(title,200).replace(/\s+/gu,' ')
  text=plain(text,30000)
  if(!title||!text||!['letter','resume','report'].includes(style))
    fail(400,'عنوان، قالب و متن PDF رو بررسی کن. سقف متن ۳۰ هزار نویسه است.')
  return exclusive(async()=>{
    let browser,home,timer,bytes
    try{
      const html=await layout(title,text,style)
      home=await mkdtemp(join(tmpdir(),'hamrah-print-'))
      browser=await chromium.launch({
        executablePath:process.env.TEST_CHROMIUM_EXECUTABLE||process.env.CHROMIUM_EXECUTABLE||undefined,
        headless:true,timeout:8500,handleSIGINT:false,handleSIGTERM:false,handleSIGHUP:false,
        env:{HOME:home,TMPDIR:home,XDG_CACHE_HOME:home,XDG_CONFIG_HOME:home,LANG:'C.UTF-8',PATH:'/usr/bin:/bin'},
        args:['--disable-background-networking','--disable-extensions','--disable-sync','--disable-dev-shm-usage',
          '--host-resolver-rules=MAP * ~NOTFOUND']
      })
      bytes=await Promise.race([print(browser,html),new Promise((_,reject)=>{
        timer=setTimeout(()=>reject(Error('timeout')),13000)
      })])
    }catch{fail(422,'ساخت PDF کامل نشد. متن یا دسترسی به ابزار ساخت PDF رو بررسی کن.')}
    finally{
      clearTimeout(timer)
      await browser?.close().catch(()=>{})
      if(home)await rm(home,{recursive:true,force:true,maxRetries:2})
    }
    if(bytes.length>outputLimit)fail(413,'حجم PDF خروجی بیشتر از ۲۰ مِبی‌بایته.')
    return bytes
  })
}

export async function combinePDF(parts){
  if(!Array.isArray(parts)||!parts.length||parts.length>25)fail(400,'بین یک تا ۲۵ فایل PDF انتخاب کن.')
  let count=0,size=0
  const manifest=[]
  for(const part of parts){
    const {pages,bytes}=part||{}
    if(!Array.isArray(pages)||!pages.length||(count+=pages.length)>200||
       pages.some(page=>!Number.isSafeInteger(page)||page<1))fail(400,'تا ۲۰۰ صفحه با شماره‌های صحیح از یک به بعد انتخاب کن.')
    if(!Buffer.isBuffer(bytes)||bytes.length<8||!bytes.subarray(0,5).equals(Buffer.from('%PDF-')))
      fail(400,'فایل PDF معتبر انتخاب کن.')
    if((size+=bytes.length)>60*1024*1024)fail(413,'مجموع فایل‌ها باید حداکثر ۶۰ مِبی‌بایت باشه.')
    manifest.push({size:bytes.length,pages})
  }
  return exclusive(()=>new Promise((resolve,reject)=>{
    const args=['--max-old-space-size=192','--permission','--allow-fs-read='+combineScript,
      '--allow-fs-read='+modules,'--disallow-code-generation-from-strings',combineScript]
    const child=execFile(process.execPath,args,{env:{},timeout:20000,killSignal:'SIGKILL',
      maxBuffer:outputLimit+1024,encoding:'buffer'},(error,out)=>{
      try{
        if(error?.code===2)fail(422,'فایل رمزگذاری‌شده رو نمی‌شه ترکیب کرد.')
        if(error?.code===3)fail(400,'یکی از شماره‌ها از تعداد صفحه‌های فایل بیشتره.')
        if(error?.code===4||out?.length>outputLimit)fail(413,'حجم PDF خروجی بیشتر از ۲۰ مِبی‌بایته.')
        if(error||out?.subarray(0,5).toString()!=='%PDF-')fail(422,'ترکیب PDF کامل نشد. فایل‌ها و شمارهٔ صفحه‌ها رو بررسی کن.')
        resolve(out)
      }catch(e){reject(e)}
    })
    child.stdin.on('error',()=>{})
    child.stdin.write(JSON.stringify(manifest)+'\n')
    for(const {bytes} of parts)child.stdin.write(bytes)
    child.stdin.end()
  }))
}
