import {chromium} from 'playwright'
import {once} from 'node:events'
import os from 'node:os'
import path from 'node:path'
import {mkdtemp,rm} from 'node:fs/promises'
import {existsSync} from 'node:fs'
import {randomBytes} from 'node:crypto'
import assert from 'node:assert/strict'
import {createApp} from '../api/server.mjs'
const tmp=await mkdtemp(path.join(os.tmpdir(),'hamrah-ui-'))
const url='http://127.0.0.1:19871'
let version=0
const html='<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"></head><body><main><input id="x"><button id="press">Do</button><output id="out">…</output><script>document.getElementById("press").addEventListener("click",()=>{document.getElementById("out").textContent="done"})</script></main></body></html>'
const {server,store}=createApp({DATA_DIR:tmp,BASE_URL:url,OPENROUTER_API_KEY:'fake'},{
  complete:async({onUsage})=>{
    onUsage(0)
    return {role:'assistant',content:JSON.stringify({html:html.replace('>Do<','>Do '+(++version)+'<'),checks:[{op:'click',selector:'#press'},{op:'expect',selector:'#out',value:'done'}]})}
  },
  forge:async job=>({ok:true,files:job.files,tests:7,log:'ok'})
})
const localChrome=path.join(os.homedir(),'Library/Caches/ms-playwright/chromium_headless_shell-1255/chrome-headless-shell-mac-arm64/chrome-headless-shell')
let browser
try {
  server.listen(19871,'127.0.0.1')
  await once(server,'listening')
  browser=await chromium.launch({executablePath:process.env.CHROME_BIN || (existsSync(localChrome)?localChrome:undefined)})
  const page=await browser.newPage({viewport:{width:1360,height:840}})
  const errors=[]
  page.on('pageerror',err=>errors.push(err.stack))
  page.on('console',e=>{if(e.type()==='error')errors.push(e.text())})
  page.setDefaultTimeout(7500)
  const click=name=>page.getByRole('button',{name,exact:true}).first().click()
  if(process.env.TEST_FORWARD)await page.route('**/*',async route=>{
    const response=await route.fetch()
    await route.fulfill({response})
  })
  await page.goto(url)
  await page.locator('[name=name]').fill('آزمایش')
  await page.locator('[name=password]').fill(randomBytes(18).toString('hex'))
  await page.locator('[name=learnPreferences]').check()
  await click('ساخت حساب')
  for(let n=0;n<2;n++){
    if(n===1)await click('ساخت نسخهٔ جدید')
    await page.getByLabel('متن پیام').fill(n===0?'یک وب اپ بساز':'دکمه رو تغییر بده')
    await click('ارسال')
    const background=page.getByRole('checkbox',{name:/پس‌زمینه/})
    await background.waitFor()
    assert.equal(await background.isChecked(),false)
    if(n===0)await background.check()
    await click('شروع کن')
    const card=page.locator('.projectCard').nth(n)
    await card.getByRole('button',{name:'پیش‌نمایش برنامه'}).click()
    assert.equal(await card.getByText('سقف ۲۰۰ مرحله و ۰٫۲۵ دلار').count(),n===0?1:0)
    const view=page.frameLocator('iframe[title="پیش‌نمایش برنامه"]')
    await view.locator('#x').fill('135')
    assert.equal(await view.locator('#press').innerText(),'Do '+(n+1))
    await view.locator('#press').click()
    assert.equal(await view.locator('#out').innerText(),'done')
    await click('بستن پیش‌نمایش')
  }
  await click('فایل‌های من')
  await page.locator('.projectLibrary .line').first().click()
  await page.locator('.projectLibrary .projectCard').waitFor()
  await click('بستن')
  await page.setViewportSize({width:365,height:755})
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth),365)
  assert.deepEqual(errors,[])
  console.log('Private project, preview, form interaction, revisions and library passed')
}finally{
  await browser?.close()
  server.close()
  store.db.close()
  await rm(tmp,{recursive:true,force:true})
}
