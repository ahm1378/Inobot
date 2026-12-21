// Run after npm run build. A disposable local app with simulated model and
// execution results. No credentials, real documents or external HTTP required.
import assert from 'node:assert/strict'
import {randomBytes,randomUUID} from 'node:crypto'
import {once} from 'node:events'
import {existsSync} from 'node:fs'
import {mkdtemp,rm} from 'node:fs/promises'
import {homedir,tmpdir} from 'node:os'
import {join} from 'node:path'
import {chromium} from 'playwright'
import {createApp} from '../api/server.mjs'

const tmp=await mkdtemp(join(tmpdir(),'hamrah-experience-ui-'))
const url='http://127.0.0.1:19881'
const local=join(homedir(),'Library/Caches/ms-playwright/chromium_headless_shell-1255/chrome-headless-shell-mac-arm64/chrome-headless-shell')
const errors=[],queue=[]
let browser,jobs=0
const app=createApp({DATA_DIR:tmp,BASE_URL:url,DEFAULT_MODEL:'example/test',OPENROUTER_API_KEY:'synthetic-ui'},{
  fetch:async()=>{errors.push('Unexpected request');throw Error('offline')},
  complete:async({onUsage})=>{
    onUsage?.(0)
    return queue.shift()||{role:'assistant',content:'ستون‌ها بررسی شدند.'}
  },
  forge:async()=>({ok:true,tests:1,files:{'temporary.csv':++jobs%2?'item,units\ninvalid\n':'item,units\npaper,4\n'},log:'PASS'})
})
try{
  const uid=await app.store.register('آزمایش',randomBytes(18).toString('hex'),null,true)
  app.server.listen(19881,'127.0.0.1')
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
  page.setDefaultTimeout(7500)
  const button=name=>page.getByRole('button',{name,exact:true}).first()
  const toggle=page.getByRole('checkbox',{name:'از روش‌های موفقم یاد بگیر',exact:true})
  const preferences=page.getByRole('checkbox',{name:'سلیقه‌ام رو بین گفت‌وگوها به خاطر بسپار',exact:true})
  const clear=button('پاک کردن تجربه‌ها')
  const stat=n=>page.getByText(n===1?'۱ اجرای موفق · ۱ بار رفع خطا':'۰ اجرای موفق · ۰ بار رفع خطا',{exact:true})
  async function memory(enabled,n){
    await page.getByLabel('متن پیام').waitFor()
    if(!await page.locator('aside').isVisible())await button('فهرست').click()
    await page.locator('aside').getByRole('button',{name:'حافظه',exact:true}).click()
    await toggle.waitFor()
    assert.equal(await toggle.isChecked(),enabled)
    assert.equal(await preferences.isChecked(),false)
    if(enabled)await stat(n).waitFor()
    if(n===1){
      await clear.waitFor()
      await page.getByText(/بررسی قالب خروجی/).waitFor()
      assert.doesNotMatch(await page.locator('.memory-view').innerText(),/temporary\.csv|item,units|invalid/)
    }else assert.equal(await clear.count(),0)
    assert.ok(await page.locator('dialog[open]').evaluate(el=>el.scrollWidth<=el.clientWidth+1))
  }
  async function train(){
    await button('بستن').click()
    await page.locator('dialog[open]').waitFor({state:'detached'})
    const previous=jobs/2
    for(const code of ['print("bad")','print("fixed")']){
      const args={language:'python',purpose:'محاسبهٔ آزمایشی',code,outputs:['temporary.csv']}
      queue.push({role:'assistant',content:null,tool_calls:[{id:randomUUID(),type:'function',function:{name:'workspace_run',arguments:JSON.stringify(args)}}]})
    }
    await page.getByLabel('متن پیام').fill('جمع بزن و خروجی CSV بده')
    await button('ارسال').click()
    await page.locator('.approval input[type=checkbox]').check()
    await button('تأیید همین مرحله').click()
    await page.locator('.answer').getByText('ستون‌ها بررسی شدند.',{exact:true}).nth(previous).waitFor()
    assert.equal(jobs,2*(previous+1))
    assert.equal(app.experience.status(uid).recoveries,1)
  }

  await page.goto(url)
  await memory(false,0)
  await toggle.click()
  await stat(0).waitFor()
  await page.reload()
  await memory(true,0)
  await train()
  await page.reload()
  await memory(true,1)
  await clear.click()
  await stat(0).waitFor()
  assert.equal(await toggle.isChecked(),true)
  assert.equal(await clear.count(),0)
  assert.equal(app.experience.status(uid).count,0)
  await page.reload()
  await memory(true,0)
  await train()
  await page.setViewportSize({width:375,height:720})
  await page.reload()
  await memory(true,1)
  await toggle.click()
  await stat(1).waitFor({state:'detached'})
  assert.equal(app.experience.status(uid).count,0)
  await page.reload()
  await memory(false,0)
  await toggle.click()
  await stat(0).waitFor()
  assert.equal(await clear.count(),0)
  assert.deepEqual(errors,[])
  console.log('Experience UI passed: opt-in, chat repair, persisted hint, clear, mobile disable, re-enable without restoring erased lessons.')
}finally{
  await browser?.close()
  app.server.close()
  app.store.db.close()
  await rm(tmp,{recursive:true,force:true})
}
