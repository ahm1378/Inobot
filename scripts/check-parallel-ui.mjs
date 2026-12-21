// npm run build && node scripts/check-parallel-ui.mjs
// Real chat, approval, storage and download routes. Both model and sandbox
// are deterministic fixtures. No generated code is run on the host.
import assert from 'node:assert/strict'
import {randomBytes} from 'node:crypto'
import {once} from 'node:events'
import {existsSync} from 'node:fs'
import {mkdtemp,readFile,readdir,rm} from 'node:fs/promises'
import {Readable} from 'node:stream'
import {transfer} from '../computer/transfers.mjs'
import {homedir,tmpdir} from 'node:os'
import {join} from 'node:path'
import {chromium} from 'playwright'
import {createApp} from '../api/server.mjs'

const tmp=await mkdtemp(join(tmpdir(),'hamrah-parallel-ui-'))
const port=19893,url='http://127.0.0.1:'+port
const local=join(homedir(),'Library/Caches/ms-playwright/chromium_headless_shell-1255/chrome-headless-shell-mac-arm64/chrome-headless-shell')
const errors=[],calls=[],jobs=[]
const code={
  direct:'def solve(data):\n    return sum(set(data))',
  alternate:'function solve(data){return [...new Set(data)].reduce((a,b)=>a+b,0)}',
  reference:'def solve(data):\n    return sum(x for i,x in enumerate(data) if x not in data[:i])'
}
const slots=Object.fromEntries(['DESK','COMPUTER'].flatMap(prefix=>[1,2,3].map(n=>[prefix+'_TOKEN_'+n,randomBytes(32).toString('hex')])))
const app=createApp({DATA_DIR:tmp,BASE_URL:url,DEFAULT_MODEL:'example/test',OPENROUTER_API_KEY:'synthetic-ui',...slots},{
  fetch:async(target,{headers,method,body})=>{
    const u=new URL(target)
    if(u.host!=='computer1:7920'||u.pathname!=='/transfers'||headers.authorization!=='Bearer '+slots.COMPUTER_TOKEN_1){
      errors.push('Unexpected request');throw Error('offline')
    }
    const req=Object.assign(Readable.from(body?[body]:[]),{method,headers,url:u.pathname+u.search})
    const res={headers:new Headers(),setHeader(k,v){this.headers.set(k,v)},end(v){this.data=v}}
    await transfer(req,res,tmp)
    return new Response(res.data,{status:res.statusCode||200,headers:res.headers})
  },
  complete:async({messages,onUsage})=>{
    onUsage?.(0)
    const {role,data}=JSON.parse(messages[1].content)
    calls.push({role,data,messages})
    const proposal={code:code[role]}
    if(role==='reference')proposal.probes=['[1]','[4,4]','[3,5,3]','[0,0,9]','[7,2,7,9]']
    return {role:'assistant',content:JSON.stringify(proposal)}
  },
  forge:async job=>{
    const inputs=JSON.parse(job.files['inputs.json'])
    jobs.push(inputs)
    const answers=inputs.map(row=>[...new Set(row)].reduce((a,b)=>a+b,0))
    return {ok:true,tests:1,log:'',files:{...job.files,'answers.json':JSON.stringify(answers)}}
  }
})

let browser
try{
  const uid=await app.store.register('آزمایش',randomBytes(18).toString('hex'),null,true)
  app.server.listen(port,'127.0.0.1')
  await once(app.server,'listening')
  browser=await chromium.launch({executablePath:process.env.CHROME_BIN||process.env.TEST_CHROMIUM_EXECUTABLE||(existsSync(local)?local:undefined)})
  const context=await browser.newContext({viewport:{width:1360,height:840},serviceWorkers:'block'})
  await context.route('**/*',route=>{
    if(new URL(route.request().url()).origin===url)return route.continue()
    errors.push('Unexpected external request')
    return route.abort()
  })
  await context.addCookies([{name:'hamrah',value:app.store.session(uid),url}])
  const page=await context.newPage()
  page.on('pageerror',error=>errors.push(error.message))
  page.on('console',message=>{if(message.type()==='error')errors.push(message.text())})
  page.setDefaultTimeout(9000)
  const button=(name,root=page)=>root.getByRole('button',{name,exact:true})
  const input=page.getByLabel('متن پیام')
  const cards=page.locator('.projectCard[aria-label="چند راه‌حل موازی"]')
  const remember='برای دفعات بعد نگه دار',forget='حذف از نمونه‌ها'
  const first=[8,3,8,12,3,6]
  async function checkLayout(){
    await page.evaluate(()=>document.fonts.ready)
    assert.deepEqual(await page.evaluate(()=>[document.documentElement,...document.querySelectorAll('.projectCard,.parallelResults,.parallelHint,.parallelActions')]
      .filter(el=>el.scrollWidth>el.clientWidth+1).map(el=>el.className||el.tagName)),[])
  }
  async function run(index,data,answer,history=false){
    const before=calls.length,offset=jobs.length
    await button('ارسال').click()
    const start=button('شروع کن')
    await start.waitFor()
    assert.equal(calls.length,before)
    assert.equal(jobs.length,offset)
    assert.equal(await page.locator('.approval input[type=checkbox]').count(),0)
    await start.click()
    const card=cards.nth(index)
    await button(remember,card).waitFor()
    assert.equal(await card.getAttribute('data-status'),'done')
    assert.equal(await card.locator('.parallelResults li').count(),3)
    assert.equal(await card.locator('.parallelResults [data-state=selected]').count(),1)
    const sample=card.locator('.parallelExample')
    await sample.locator('summary').click()
    const [arg,value]=await sample.locator('pre').allTextContents()
    assert.equal(JSON.parse(value),[...new Set(JSON.parse(arg))].reduce((a,b)=>a+b,0))
    await sample.locator('summary').click()
    assert.equal(await card.getByText(/نمونه از کارهای قبلی/).count(),Number(history))
    const round=calls.slice(before)
    assert.deepEqual(round.map(c=>c.role).sort(),history?['alternate','reference']:['alternate','direct','reference'])
    for(const c of round){
      assert.deepEqual(c.data,data)
      if(index>0)assert.ok(!JSON.stringify(c.messages).replace(/\s/g,'').includes(JSON.stringify(first)))
    }
    // History is a hidden test in the sandbox, never an example for the model.
    const datasets=jobs.slice(offset).flat().map(x=>JSON.stringify(x))
    assert.ok(datasets.includes(JSON.stringify(data)))
    if(index>0)assert.equal(datasets.includes(JSON.stringify(first)),history)
    const [download]=await Promise.all([
      page.waitForEvent('download'),
      card.getByRole('link',{name:'دانلود result.json',exact:true}).click()
    ])
    assert.equal(JSON.parse(await readFile(await download.path(),'utf8')),answer)
    await download.delete()
    await checkLayout()
    return card
  }
  await page.goto(url)
  await button('گزینه‌های پیام').click()
  await button('چند راه‌حل موازی').click()
  await button('درج نمونه').click()
  const sample=await input.inputValue()
  assert.deepEqual(JSON.parse(sample.slice(sample.indexOf('[')).split('\n')[0]),first)
  await checkLayout()
  const original=await run(0,first,29)
  if(process.env.PREVIEW_DIR)await page.screenshot({path:join(process.env.PREVIEW_DIR,'parallel-desktop.png'),animations:'disabled'})
  assert.equal(existsSync(join(tmp,'Transfers')),false)
  await button('ذخیره در کامپیوتر همراه',original).click()
  await button('در کامپیوتر ذخیره شد',original).waitFor()
  const saved=await readdir(join(tmp,'Transfers'))
  assert.equal(saved.length,1)
  assert.match(saved[0],/^result-[\da-f-]+\.json$/)
  assert.equal(await readFile(join(tmp,'Transfers',saved[0]),'utf8'),'29')
  await button(remember,original).click()
  await button(forget,original).waitFor()

  await page.setViewportSize({width:365,height:755})
  await page.reload()
  await button(forget,original).waitFor()
  await checkLayout()
  async function edit(data){
    await button('تکرار با دادهٔ جدید',original).click()
    await page.locator('.parallelHint').waitFor()
    assert.equal(await input.inputValue(),sample)
    await input.fill(sample.replace(/\[[^\]]+\]/,JSON.stringify(data)))
    await checkLayout()
  }
  const next=[2,5,7,5,2,2]
  await edit(first)
  await page.getByLabel('انتخاب فایل داده').setInputFiles({name:'second.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify(next))})
  await page.waitForFunction(value=>document.querySelector('textarea[aria-label="متن پیام"]').value.includes(value),JSON.stringify(next))
  assert.equal(calls.length,3)
  await run(1,next,14,true)
  if(process.env.PREVIEW_DIR)await page.screenshot({path:join(process.env.PREVIEW_DIR,'parallel-mobile.png'),animations:'disabled'})
  await button(forget,original).click()
  await button(remember,original).waitFor()
  await page.reload()
  await button(remember,original).waitFor()
  const last=[12,10,3,3]
  await edit(last)
  await run(2,last,25)
  assert.deepEqual(errors,[])
  console.log('Parallel UI passed on desktop and mobile with mocked compute. Saw approval, selection, JSON downloads, remembered check, repeat and removal.')
}finally{
  await browser?.close()
  app.server.close()
  app.store.db.close()
  await rm(tmp,{recursive:true,force:true})
}
