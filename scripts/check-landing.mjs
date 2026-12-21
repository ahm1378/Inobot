import { chromium, webkit, firefox } from 'playwright'
import { once } from 'node:events'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { mkdtemp, rm, readFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import assert from 'node:assert/strict'
import { createApp } from '../api/server.mjs'

// Real guest routes, isolated state, no account logins or calls to remote services.
const engine = { chromium, webkit, firefox }[process.argv[2] || 'chromium']
const localChrome=join(homedir(),'Library/Caches/ms-playwright/chromium_headless_shell-1255/chrome-headless-shell-mac-arm64/chrome-headless-shell')
const browser=await engine.launch({executablePath:engine===chromium?(process.env.CHROME_BIN || (existsSync(localChrome)?localChrome:undefined)):undefined})
const dir=await mkdtemp(join(tmpdir(),'check-landing-'))
const url='http://127.0.0.1:19874'
const app=createApp({DATA_DIR:dir,MAX_USERS:'3',BASE_URL:url})
try {
  const [seat]=app.store.reserveSeats()
  app.server.listen(19874,'127.0.0.1')
  await once(app.server,'listening')
  const errors=[]
  const page=await browser.newPage({viewport:{width:1360,height:845},reducedMotion:'reduce'})
  page.setDefaultTimeout(7500)
  page.on('pageerror',e=>errors.push(e.message))
  page.on('response',r=>{if(r.status()>=400)errors.push([r.status(),r.url()])})
  await page.route('**/*',route=>route.request().url().startsWith(url+'/')?route.continue():route.abort())
  const button = name=>page.getByRole('button',{name,exact:true})
  const link = name=>page.getByRole('link',{name,exact:true})
  async function getFile(handle) {
    const [download]=await Promise.all([page.waitForEvent('download'),handle.click()])
    return readFile(await download.path())
  }
  async function checkLayout(){
    await page.evaluate(()=>document.fonts.ready)
    // The full-bleed illustration is cropped at the hero edge. Verify its copy and buttons separately.
    const overflow=await page.evaluate(()=>Array.from(document.querySelectorAll('main,main section:not(.hm-hero),main header,main footer,.hm-platforms>div,.hm-result,.hm-buttons,.hm-bound,.hm-copy,.hm-copy h1,.hm-logotypes,.hm-choices,summary'))
      .filter(el=>el.scrollWidth>el.clientWidth+1).map(el=>el.className || el.id))
    assert.deepEqual(overflow,[])
  }
  await page.goto(url+'/')
  await page.locator('#hm-title').waitFor()
  await page.locator('.hm-art img').evaluate(img=>img.decode())
  await checkLayout()
  await button('ورود به حساب').click()
  await page.locator('dialog input[name=name]').waitFor()
  await page.keyboard.press('Escape')
  await page.locator('dialog').waitFor({state:'detached'})
  await link('تماشای دمو').click()
  await button('مکث').click()
  await button('ادامه').click()
  await button('دیدن نتیجه').click()
  const csv=await getFile(link('دانلود فایل نمونه'))
  assert.match(csv.toString(),/شیراز,80,100,25%/)
  await button('پیگیری ایمیل').click()
  await page.getByText('پاسخ به نازنین').waitFor()
  await button('بررسی وب‌سایت').click()
  await page.getByText('نتیجهٔ تست فرم').waitFor()
  await link('دانلود همراه').click()
  for (const file of ['Hamrah-macOS.zip','Hamrah-Windows.zip','Hamrah-Mobile.zip']) {
    const bytes=await getFile(page.locator('#downloads a[href="/'+file+'"]'))
    assert.deepEqual(bytes,await readFile('dist/'+file))
  }
  await button('نصب وب‌اپ روی مک').click()
  await page.getByText('Add to Dock',{exact:true}).waitFor()
  await link('ورود به نسخهٔ وب').click()
  await page.locator('dialog input[name=name]').waitFor()
  await button('بستن').click()
  await button('راهنمای نصب').click()
  await page.locator('dialog svg[role=img]').waitFor()
  const bounds=await page.locator('dialog svg[role=img] path').evaluate(path=>{
    const {width,height}=path.getBBox()
    return [width,height]
  })
  assert.deepEqual(bounds,[25,25])
  assert.equal(await page.locator('dialog a[dir=ltr]').getAttribute('href'),'https://app.inobot.example/')
  await button('بستن').click()
  await page.locator('summary').first().click()
  await page.locator('details[open] p').waitFor()
  await link('بازگشت به بالا').click()
  for (const width of [1920,1280,1024,926,768,760,500,425,390,360,320]) {
    await page.setViewportSize({width,height:820})
    await checkLayout()
  }
  await button('فهرست').click()
  await page.locator('nav a[href="#downloads"]').click()
  await page.waitForFunction(()=>location.hash==='#downloads'&&document.querySelector('#downloads').getBoundingClientRect().top<5)
  await page.reload()
  await page.waitForFunction(()=>document.querySelector('#downloads')?.getBoundingClientRect().top<5)
  await button('ورود از مرورگر، بدون نصب').click()
  await page.locator('dialog input[name=password]').waitFor()
  await button('بستن').click()
  await page.setViewportSize({width:1120,height:780})
  const client=url+'/?app=1'
  const checkSignIn=async()=>{
    await page.locator('.hm-app-login input[autocomplete=current-password]').waitFor()
    assert.equal(page.url(),client)
    assert.equal(await page.locator('#hm-title,dialog,.hm-header,#downloads').count(),0)
  }
  await page.goto(client)
  await checkSignIn()
  const credentials={name:'desktop-test',password:'isolated-test-account'}
  const register=await page.request.post(url+'/api/register',{
    headers:{origin:url},data:{...credentials,code:seat.code}
  })
  assert.ok(register.ok())
  await page.context().clearCookies()
  await page.locator('input[name=name]').fill(credentials.name)
  await page.locator('input[name=password]').fill(credentials.password)
  await button('ورود').click()
  await page.getByLabel('متن پیام').waitFor()
  await page.reload()
  await page.getByLabel('متن پیام').waitFor()
  await button('حساب من').click()
  await button('خروج').click()
  await checkSignIn()
  await page.reload()
  await checkSignIn()
  await page.goto(url+'/')
  await page.locator('#hm-title').waitFor()
  assert.deepEqual(errors,[])
  console.log(engine.name(),'passed: layout, login, sample tasks, CSV, three ZIPs, install dialog, FAQ, mobile menu, deep link, app sign-in, session reload and logout')
}finally{
  await browser.close()
  app.server.close()
  app.store.db.close()
  await rm(dir,{recursive:true,force:true})
}
