// Bundle in memory and intercept every request. No server, model or account needed.
import {chromium} from 'playwright'
import {build} from 'esbuild'
import {existsSync} from 'node:fs'
import {homedir} from 'node:os'
import {join} from 'node:path'
import {randomUUID} from 'node:crypto'
import {gzipSync} from 'node:zlib'
import assert from 'node:assert/strict'

const {outputFiles}=await build({
  entryPoints:['web/main.jsx'],bundle:true,minify:true,format:'esm',target:'es2022',write:false,
  outdir:'memory',external:['/hamrah-story.webp'],loader:{'.woff2':'file'},
  define:{'process.env.NODE_ENV':'"production"'}
})
const chrome=join(homedir(),'Library/Caches/ms-playwright/chromium_headless_shell-1255/chrome-headless-shell-mac-arm64/chrome-headless-shell')
const browser=await chromium.launch({executablePath:process.env.CHROME_BIN||(existsSync(chrome)?chrome:undefined)})
try{
  const page=await browser.newPage({offline:true,serviceWorkers:'block',viewport:{width:360,height:740}})
  const errors=[],turns=[],ops=[],uploaded=randomUUID(),archive=gzipSync('fixture')
  page.setDefaultTimeout(5800)
  page.on('pageerror',e=>errors.push(e.message))
  await page.context().route('**/*',route=>{
    const req=route.request(),url=new URL(req.url()),path=url.pathname
    if(url.origin!=='https://hamrah.test'){errors.push('Unexpected request');return route.abort()}
    if(path==='/')return route.fulfill({path:'web/index.html'})
    const file=outputFiles.find(f=>f.path.endsWith(path))
    if(file)return route.fulfill({contentType:path.endsWith('js')?'application/javascript':path.endsWith('.css')?'text/css':'font/woff2',body:Buffer.from(file.contents)})
    if(path==='/api/me')return route.fulfill({json:{user:{name:'آزمایش'},bots:[{id:'assistant',name:'همراه',role:'assistant'}],repos:true,projects:true,active:[],screens:{},skills:[],devices:[],services:[],gmail:{}}})
    if(path==='/api/history')return route.fulfill({json:{turns}})
    if(path==='/api/chat'){
      const {input}=req.postDataJSON()
      const repo={status:'waiting',name:'example/repository',steps:0,limit:64,changed:[],deadline:Date.now()+3*86400000}
      const id=randomUUID()
      turns.push({id,input,status:'done',output:'',created:Date.now(),events:[],repo})
      return route.fulfill({json:{id}})
    }
    if(path==='/api/repo/control'){
      const {turn,op}=req.postDataJSON()
      const {repo}=turns.find(t=>t.id===turn)
      ops.push(op)
      repo.status={approve:'working',pause:'paused',resume:'working',cancel:'cancelled'}[op]
      return route.fulfill({json:{}})
    }
    if(path==='/api/repo/upload'){
      if(req.headers()['content-type']!=='application/gzip'||!archive.equals(req.postDataBuffer()))errors.push('Invalid upload')
      return route.fulfill({json:{id:uploaded}})
    }
    if(path.startsWith('/api/'))errors.push(path)
    return route.fulfill({body:''})
  })
  const button=name=>page.getByRole('button',{name,exact:true})
  const draft=page.getByRole('textbox',{name:'متن پیام'})
  const start=async()=>{
    await button('گزینه‌های پیام').click()
    await button('کار روی مخزن کد').click()
  }
  await page.goto('https://hamrah.test/')
  await start()
  const url='https://github.com/example/repository',goal='ثبت‌نام رو اصلاح کن\ntest: python3 -m unittest discover'
  await page.getByLabel('نشانی مخزن عمومی گیت‌هاب').fill(url)
  await draft.fill(goal)
  await button('ارسال').click()
  await button('تأیید و شروع').waitFor()
  assert.equal(turns[0].input,'/repo '+url+'\n'+goal)
  assert.deepEqual(ops,[])
  assert.ok(await page.locator('.repoCard').evaluate(el=>el.getBoundingClientRect().right<=innerWidth))
  await button('تأیید و شروع').click()
  await button('مکث').click()
  await button('ادامه بده').click()
  await button('مکث').waitFor()
  assert.deepEqual(ops,['approve','pause','resume'])
  Object.assign(turns[0].repo,{status:'done',steps:3,checks:2,canDownload:true,changed:['src/a.py']})
  const link=page.getByRole('link',{name:'دریافت کد'})
  await link.waitFor()
  assert.equal(await link.getAttribute('href'),'/api/repo/download?turn='+turns[0].id)
  await page.setViewportSize({width:1280,height:850})
  await start()
  await page.getByLabel('انتخاب بایگانی کد').setInputFiles({name:'source.tar.gz',mimeType:'application/gzip',buffer:archive})
  await button('برداشتن فایل').waitFor()
  await draft.fill(goal)
  await button('ارسال').click()
  await button('انجام نده').click()
  await page.getByText('لغو شد',{exact:true}).waitFor()
  assert.equal(turns[1].input,'/repo upload:'+uploaded+'\n'+goal)
  assert.equal((await page.locator('.stream').innerText()).includes(uploaded),false)
  assert.deepEqual(ops,['approve','pause','resume','cancel'])
  assert.deepEqual(errors,[])
  console.log('Repository chat UI passed GitHub, approval, pause, resume, polling, download, archive input and cancellation.')
}finally{await browser.close()}
