// Bundle in memory, use local chat and simulated external services, never contact an account.
import {createApp} from '../api/server.mjs'
import {once} from 'node:events'
import {randomBytes} from 'node:crypto'
import {mkdtemp,readFile,rm} from 'node:fs/promises'
import {homedir,tmpdir} from 'node:os'
import {createServer} from 'node:net'
import assert from 'node:assert/strict'
import {existsSync} from 'node:fs'
import {basename,join} from 'node:path'
import {build} from 'esbuild'
import {chromium} from 'playwright'

const outputs=await build({entryPoints:['web/main.jsx'],bundle:true,format:'esm',target:'es2022',
  minify:true,loader:{'.woff2':'file'},outdir:'unused',write:false})
const assets=new Map(outputs.outputFiles.map(f=>['/'+basename(f.path),Buffer.from(f.contents)]))
assets.set('/',await readFile('web/index.html'))
assets.set('/mark.svg',await readFile('web/mark.svg'))
const mime={js:'text/javascript',css:'text/css',woff2:'font/woff2',svg:'image/svg+xml'}
const local=join(homedir(),'Library/Caches/ms-playwright/chromium_headless_shell-1255/chrome-headless-shell-mac-arm64/chrome-headless-shell')
const draft={to:'sample@example.org',subject:'پیگیری درخواست',body:'سلام\n'+'متن نمونه '.repeat(140)+'\nپایان نامه'}
const title='مقایسهٔ روش‌ها'
const upload=(name,text)=>({name,mimeType:'text/plain',buffer:Buffer.from(text)})
const goal='اشکال رو پیدا کن و با آزمون‌ها بررسی کن'
const errors=[]
async function run(browser,width,height,colorScheme,{scenario,passage='جلسه فرداست.',probeInputs}){
  const tmp=await mkdtemp(join(tmpdir(),'world-real-ui-'))
  const testport=createServer()
  testport.listen(0,'127.0.0.1')
  await once(testport,'listening')
  const port=testport.address().port
  testport.close()
  await once(testport,'close')
  const origin='http://127.0.0.1:'+port
  let now=Date.now(),calls=0
  const saved=[],catalogs=[],models=[],codeAnswers=[],deliberation=[]
  const app=createApp({DATA_DIR:tmp,BASE_URL:origin,DEFAULT_MODEL:'example/test',EXPERT_MODEL:'example/manual',
    ADAPTIVE_EXPERT_MODEL:'example/expert',OPENROUTER_API_KEY:'synthetic-ui'},{
    fetch:async()=>{throw Error('offline')},
    worldClock:{now:()=>now,sleep:ms=>{now+=ms}},
    complete:async({messages,onUsage,tools,model,deliberate})=>{
      calls++
      models.push(model)
      deliberation.push(!!deliberate)
      onUsage?.(0)
      if(tools?.length){
        catalogs.push(tools.map(tool=>tool.function.name))
        return {role:'assistant',content:'پاسخ آزمایشی '+catalogs.length}
      }
      if(messages[0].content.startsWith('Design independent behavioral checks')){
        const cases=[-51,-42,-1,2,7,10,42,55].map(n=>({args:[n],expected:n+42}))
        return {role:'assistant',content:JSON.stringify({file:'main.py',fn:'f',cases})}
      }
      const value=JSON.parse(messages[1].content)
      if(probeInputs&&value.source)return {role:'assistant',content:JSON.stringify({inputs:probeInputs})}
      const result=value.editable?{edits:[{name:'main.py',text:codeAnswers.shift()??'def f(): return 42\n'}]}:
        value.candidates?{...Object.fromEntries(Object.keys(value.candidates).map(k=>[k,{safe:true,complete:true,supported:true}])),best:'tie'}:
        {claims:[{text:passage,refs:[1]}],...(value.reply?{draft:{subject:draft.subject,body:draft.body}}:{})}
      return {role:'assistant',content:JSON.stringify(result)}
    },
    forge:async job=>{
      const source=job.files['main.py']
      const add=/return n \+ (\d+)/.exec(source)
      if(/^# world-verify (run|replay)\n/.test(job.commands[0])){
        const {inputs}=JSON.parse(job.files['world_inputs.json'])
        const values=inputs.map(([n])=>n+Number(add[1]))
        return {ok:true,tests:1,files:job.files,log:'WORLD_VALUES '+JSON.stringify(values)}
      }
      const ok=source.includes('return 42')||add?.[1]==='42'
      return {ok,tests:ok?1:0,log:'WORLD_CODE '+JSON.stringify({passed:ok?2:0,total:2,state:ok?'pass':'fail',complete:true,digest:'a'.repeat(64)}),
        error:ok?undefined:'shell',files:job.files}
    }
  })
  const channelStatus=app.channels.status
  Object.assign(app.channels,{
    status:uid=>({...channelStatus(uid),gmail:{connected:true,read:true,drafts:true,email:'example@example.org'}}),
    gmailRead:async(uid,{id})=>({id,subject:'جلسه',body:passage}),
    gmailSearch:async()=>[{id:'test'}],gmailDraft:async(uid,args)=>{saved.push(args);return {id:'draft-test'}}
  })
  Object.assign(app.screens.browser,{
    slotForUser:()=>true,isolated:()=>({action:async(uid,{url})=>({url,text:passage}),close:async()=>{}})
  })
  const uid=await app.store.register('آزمایش',randomBytes(18).toString('hex'),null,true)
  app.server.listen(port,'127.0.0.1')
  await once(app.server,'listening')
  const context=await browser.newContext({viewport:{width,height},colorScheme,serviceWorkers:'block'})
  await context.addCookies([{name:'hamrah',value:app.store.session(uid),url:origin}])
  try{
    const page=await context.newPage()
    const posts=[],decisions=[],remembers=[],inventories=[]
    page.setDefaultTimeout(8500)
    page.on('pageerror',error=>errors.push(error.message))
    page.on('console',message=>{if(message.type()==='error')errors.push(message.text())})
    await context.route('**/*',route=>{
      const req=route.request(),url=new URL(req.url()),path=url.pathname
      if(url.origin!==origin){errors.push('Unexpected external request');return route.abort()}
      if(assets.has(path))return route.fulfill({body:assets.get(path),contentType:mime[path.split('.').at(-1)]||'text/html'})
      const body=req.postDataJSON()
      if(path==='/api/chat/tools')inventories.push(url.searchParams.get('bot'))
      if(path==='/api/chat')posts.push(body)
      if(path==='/api/decide')decisions.push(body)
      if(path==='/api/project/remember')remembers.push(body)
      return route.continue()
    })
    const button=(name,root=page)=>root.getByRole('button',{name,exact:true})
    const form=page.locator('.worldForm'),send=button('ارسال'),input=page.getByLabel('متن پیام')
    const file=form.getByLabel('انتخاب فایل‌های پروژه')
    const start=button('شروع کن')
    async function layout(){
      await page.evaluate(()=>document.fonts.ready)
      assert.deepEqual(await page.evaluate(()=>[document.documentElement,...document.querySelectorAll('.worldForm,.worldDetails,.projectCard,.parallelResults,.approval,.composer,.toolPicker,.toolList,.toolPriority')]
        .filter(el=>el.scrollWidth>el.clientWidth+1).map(el=>el.className||el.tagName)),[])
    }
    async function select(kind){
      await button('گزینه‌های پیام').click()
      await button(title).click()
      await button(kind,form).click()
      assert.equal(await button('خودکار',form).getAttribute('aria-pressed'),'true')
      await button('چند روش',form).click()
      assert.equal(await button('چند روش',form).getAttribute('aria-pressed'),'true')
      await layout()
    }
    await page.goto(origin)
    if(scenario)return await scenario({page,button,form,input,send,start,layout,posts,decisions,models,codeAnswers,upload,file,saved,deliberation})
    await select('کد')
    const files={'main.py':'def f(): pass\n','test_main.py':'import unittest\n'}
    await file.setInputFiles(upload('main.py',files['main.py']))
    await button('حذف main.py').waitFor()
    await input.fill(goal)
    await send.click()
    await page.getByText('هم فایل کد و هم فایل آزمون رو انتخاب کن.').waitFor()
    assert.equal(posts.length,0)
    await file.setInputFiles(upload('test_main.py',files['test_main.py']))
    await button('حذف test_main.py').waitFor()
    await layout()
    await send.click()
    await start.waitFor()
    assert.equal(posts[0].project,'world')
    assert.equal(posts[0].input,goal)
    assert.deepEqual(posts[0].workflow,{kind:'code',parallel:true,files,quick:false})
    assert.equal(calls,0)
    await page.locator('.approval input').check()
    await start.click()
    const first=page.locator('.projectCard').first()
    await button('یاد گرفتن این روش',first).click()
    assert.equal(decisions[0].background,true)
    await button('فراموش کردن روش',first).click()
    await button('یاد گرفتن این روش',first).waitFor()
    assert.equal(calls,2)
    assert.deepEqual(remembers,[true,false].map(enabled=>({turn:decisions[0].id,enabled})))
    assert.equal(await first.locator('.parallelResults li').count(),2)
    assert.equal(await button('ساخت نسخهٔ جدید',first).count(),0)
    assert.equal(posts.length,1)
    await select('وب')
    await button('یک روش',form).click()
    const links=form.getByLabel('لینک‌های عمومی')
    await links.fill('http://example.org')
    await input.fill('آخرین تغییرها رو پیدا کن.')
    await send.click()
    await page.getByText(/لینک‌های عمومی با/).waitFor()
    assert.equal(posts.length,1)
    const urls=['https://example.org/1','https://example.org/2']
    await links.fill(urls.join('\n'))
    await form.locator('select').selectOption('3')
    await send.click()
    await start.waitFor()
    assert.deepEqual(posts[1].workflow,{kind:'browser',parallel:false,days:3,quick:false,urls})
    assert.equal(await page.locator('.approval input').count(),0)
    await start.click()
    await page.getByText('۲ بار بدون تغییر').waitFor()
    // Three equal snapshots only incur one model call in ordinary mode.
    assert.equal(calls,3)
    now=Date.now()
    await select('ایمیل')
    const recipient=form.getByLabel('گیرندهٔ پیش‌نویس')
    await form.getByLabel('جست‌وجو در جیمیل').fill('from:example.org')
    await recipient.fill(draft.to)
    await form.locator('select').selectOption('2')
    assert.equal(await recipient.count(),0)
    await form.locator('select').selectOption('1')
    assert.equal(await recipient.inputValue(),'')
    await recipient.fill(draft.to)
    await input.fill('طبق آخرین پیام یک جواب پیشنهادی آماده کن.')
    await send.click()
    await start.click()
    assert.deepEqual(posts[2].workflow,{kind:'mail',parallel:true,days:1,query:'from:example.org',draftTo:draft.to})
    await button('ذخیرهٔ پیش‌نویس در جیمیل').waitFor()
    assert.equal(decisions.length,3)
    assert.equal(saved.length,0)
    for(const field of Object.values(draft))assert.ok((await page.locator('.approval').textContent()).includes(field))
    await layout()
    await button('ذخیرهٔ پیش‌نویس در جیمیل').click()
    await page.locator('.approval').waitFor({state:'detached'})
    await page.locator('.projectCard[data-status=done]').nth(2).waitFor()
    assert.equal(decisions.at(-1).id,decisions[2].id)
    assert.notEqual(decisions.at(-1).nonce,decisions[2].nonce)
    assert.deepEqual(saved,[draft])
    await button('ویرایش و تلاش دوباره').last().click()
    assert.equal(await recipient.inputValue(),'')
    await button('وب',form).click()
    assert.equal(await links.inputValue(),'')
    await links.fill(urls[0])
    await input.fill('این صفحه رو بررسی کن.')
    const quick=form.getByRole('checkbox')
    assert.equal(await quick.isChecked(),false)
    await quick.check()
    await send.click()
    await page.locator('.projectCard[data-status=done]').nth(3).waitFor()
    assert.equal(decisions.length,4)
    assert.deepEqual(posts[3].workflow,{kind:'browser',parallel:true,urls:[urls[0]],days:1,quick:true})
    assert.equal(await page.locator('.approval').count(),0)
    await layout()
    // The catalog comes from this test user's real chat API. Filtering
    // locally must preserve earlier choices without starting a model call.
    const before=calls
    await button('گزینه‌های پیام').click()
    await button('ابزارها').click()
    const picker=page.getByRole('dialog',{name:'ابزارها'})
    const search=picker.getByLabel('جست‌وجو در ابزارها')
    await search.fill('ساخت فایل موقت')
    await picker.getByRole('checkbox',{name:'فایل‌های موقت'}).check()
    await search.fill('project_list')
    await picker.getByRole('checkbox',{name:'پروژه‌های نرم‌افزاری'}).check()
    await search.fill('')
    await layout()
    await button('اولویت با ۲ گروه',picker).click()
    await button('تغییر اولویت ابزارها').waitFor()
    await layout()
    assert.equal(calls,before)
    assert.deepEqual(inventories,['assistant'])
    await input.fill('سلام، یک جمله بگو.')
    await send.click()
    await page.getByText('پاسخ آزمایشی 1',{exact:true}).waitFor()
    assert.deepEqual(posts[4].toolGroups.sort(),['projects','scratch'])
    assert.ok(catalogs[0].includes('scratch_write')&&catalogs[0].includes('project_list'))
    assert.equal(await button('تغییر اولویت ابزارها').count(),0)
    await input.fill('یک جملهٔ دیگه بگو.')
    await send.click()
    await page.getByText('پاسخ آزمایشی 2',{exact:true}).waitFor()
    assert.equal(Object.hasOwn(posts[5],'toolGroups'),false)
    assert.ok(!catalogs[1].includes('scratch_write')&&!catalogs[1].includes('project_list'))
    await button('گزینه‌های پیام').click()
    await button('ابزارها').click()
    await picker.getByRole('checkbox',{name:'فایل‌های موقت'}).check()
    await button('اولویت با ۱ گروه',picker).click()
    await select('کد')
    await button('گزینه‌های پیام').click()
    assert.equal(await button('ابزارها').count(),0)
    await button('گزینه‌های پیام').click()
    await button('خروج از مقایسهٔ روش‌ها').click()
    assert.equal(await button('تغییر اولویت ابزارها').count(),0)
  }finally{
    await context.close()
    await new Promise(resolve=>app.server.close(resolve))
    app.store.db.close()
    await rm(tmp,{recursive:true,force:true})
  }
}
export async function checkWorldUI(options={}){
  const browser=await chromium.launch({executablePath:process.env.CHROME_BIN||process.env.TEST_CHROMIUM_EXECUTABLE||(existsSync(local)?local:undefined)})
  try{
    await run(browser,1360,840,'light',options)
    await run(browser,375,765,'dark',options)
    assert.deepEqual(errors,[])
  }finally{
    await browser.close()
    if(errors.length)console.error(errors)
  }
}
if(import.meta.main){
  await checkWorldUI()
  console.log('World chat UI passed on desktop and mobile with local chat API and simulated tools.')
}
