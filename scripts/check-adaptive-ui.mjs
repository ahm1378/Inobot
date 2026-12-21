// The same isolated chat server and offline browser as the explicit-mode checks.
// Only model completions, web content and sandbox results are synthetic.
import assert from 'node:assert/strict'
import {join} from 'node:path'
import {checkWorldUI} from './check-world-ui.mjs'

async function scenario({page,button,form,input,send,start,layout,posts,decisions,models,codeAnswers,upload,file,saved}){
  const menu=async name=>{
    await button('گزینه‌های پیام').click()
    await button(name).click()
  }
  const quick=form.locator('#worldHint input[type="checkbox"]')
  const review=form.getByRole('checkbox',{name:/حساب شخصی Antigravity/})
  const auto=button('خودکار',form)
  const links=form.getByLabel('لینک‌های عمومی')
  const result=async(index,route)=>{
    const card=page.locator('.projectCard[data-status=done]').nth(index)
    await card.getByText('خودکار · '+route,{exact:true}).waitFor()
    assert.ok((await card.locator('.projectProgress[aria-live] span').innerText()).trim())
    await layout()
    return card
  }
  const preview=async name=>{
    if(process.env.PREVIEW_DIR)await page.screenshot({path:join(process.env.PREVIEW_DIR,'auto-'+page.viewportSize().width+'-'+name+'.png'),animations:'disabled'})
  }
  await menu('بررسی دقیق')
  await menu('مقایسهٔ روش‌ها')
  assert.equal(await auto.getAttribute('aria-pressed'),'true')
  assert.equal(await review.count(),0)
  await form.getByText(/جدا از آزمون‌های تو/).waitFor()
  assert.match(await form.locator('#worldHint').innerText(),/تا ۹ درخواست به مدل.*۰٫۱۵/)
  await button('چند روش',form).click()
  assert.doesNotMatch(await form.innerText(),/جدا از آزمون‌های تو|تا ۹ درخواست به مدل/)
  await auto.click()
  await button('وب',form).click()
  assert.doesNotMatch(await form.innerText(),/جدا از آزمون‌های تو|تا ۹ درخواست به مدل/)
  await form.getByText(/حتی با «بررسی دقیق»، با مدل معمولی/).waitFor()
  await form.getByText(/مدل قوی‌تر/).waitFor()
  await quick.check()
  await button('چند روش',form).click()
  assert.equal(await quick.isChecked(),false)
  assert.equal(await form.getByText(/مدل قوی‌تر/).count(),0)
  await auto.click()
  await layout()
  await preview('form')
  const url='https://example.com/stock'
  await links.fill(url)
  await input.fill('Report the available stock.')
  await send.click()
  await start.waitFor()
  assert.equal(posts[0].careful,true)
  assert.deepEqual(posts[0].workflow,{kind:'browser',strategy:'auto',urls:[url],days:1,quick:false})
  assert.deepEqual(models,[])
  assert.match(await page.locator('.approval').innerText(),/۰٫۱۵/)
  await layout()
  await start.click()
  const single=await result(0,'یک روش')
  assert.equal(await single.locator('.worldVerification').count(),0)
  assert.equal(await single.getByRole('list',{name:'نتیجهٔ روش عادی'}).getByRole('listitem').count(),1)
  assert.deepEqual(models,['example/test'])
  assert.equal(decisions.length,1)
  await button('ویرایش و تلاش دوباره').click()
  assert.equal(await auto.getAttribute('aria-pressed'),'true')
  assert.equal(await links.inputValue(),'')
  assert.equal(await quick.isChecked(),false)

  const files={'main.py':'def f(n): pass\n','test_main.py':'import unittest\nfrom main import f\nclass TestF(unittest.TestCase):\n    def test_zero(self): self.assertEqual(f(0),42)\n    def test_one(self): self.assertEqual(f(1),43)\n'}
  async function repair(index,attempts,route){
    codeAnswers.push(...attempts.map(n=>'def f(n): return n + '+n+'\n'))
    await button('کد',form).click()
    await file.setInputFiles(Object.entries(files).map(([name,text])=>upload(name,text)))
    await button('حذف test_main.py').waitFor()
    await input.fill('Make f(n) return n + 42 for every integer n.')
    await quick.check()
    await send.click()
    const card=await result(index,route)
    assert.deepEqual(posts[index].workflow,{kind:'code',strategy:'auto',files,quick:true})
    assert.equal(await card.locator('.parallelResults li').count(),2)
    assert.match(await card.locator('.worldVerification').innerText(),/۸ آزمون اضافه رو هم گذروند/)
    await card.getByText('۲ آزمون پروژه',{exact:true}).waitFor()
    assert.equal(decisions.length,1)
    return card
  }
  const firstRepair=await repair(1,[0,42],'چند روش')
  assert.deepEqual(models.slice(1),['example/test','example/test','example/test'])
  assert.match(await firstRepair.locator('.parallelActions small').innerText(),/خصوصی.*همین دستیار.*همین درخواست.*فایل‌های یکسان/)
  await button('یاد گرفتن این روش',firstRepair).click()
  await button('فراموش کردن روش',firstRepair).waitFor()
  await firstRepair.getByText(/آزمون‌های اضافه خصوصی ذخیره شدن/).waitFor()
  await button('ویرایش و تلاش دوباره').last().click()
  assert.equal(await auto.getAttribute('aria-pressed'),'true')
  assert.equal(await quick.isChecked(),false)
  const expert=await repair(2,[0,0,42],'مدل قوی‌تر')
  assert.deepEqual(models.slice(4),['example/test','example/test','example/expert'])
  assert.match(await expert.innerText(),/۳ درخواست به مدل .*۱ درخواست به مدل قوی‌تر/)
  await expert.getByText(/از آزمون‌های خصوصی همین درخواست/).waitFor()
  await preview('expert')

  await menu('مقایسهٔ روش‌ها')
  await button('ایمیل',form).click()
  assert.equal(await quick.count(),0)
  const query='from:example.org',draftTo='sample@example.org'
  await form.getByLabel('جست‌وجو در جیمیل').fill(query)
  await form.getByLabel('گیرندهٔ پیش‌نویس').fill(draftTo)
  await input.fill('طبق آخرین پیام یک جواب پیشنهادی آماده کن.')
  await send.click()
  await start.waitFor()
  assert.deepEqual(posts[3].workflow,{kind:'mail',strategy:'auto',query,draftTo,days:1})
  assert.equal(models.length,7)
  await start.click()
  await button('ذخیرهٔ پیش‌نویس در جیمیل').waitFor()
  assert.deepEqual(saved,[])
  assert.equal(decisions.length,2)
  await layout()
  await button('انجام نده').click()
  await page.locator('.approval').waitFor({state:'detached'})
  assert.deepEqual(saved,[])
  assert.equal(decisions.at(-1).allow,false)

  // Change only the displayed profile. No requests are submitted to a personal or local model.
  const apiUrl=path=>new URL('/api/'+path,page.url()).href
  let profile={serverModel:true,model:{provider:'openrouter',model:'example/personal'}}
  await page.route(apiUrl('me'),async route=>{
    const response=await route.fetch()
    await route.fulfill({response,json:{...await response.json(),...profile}})
  })
  await page.reload()
  await menu('مقایسهٔ روش‌ها')
  assert.equal(await auto.getAttribute('aria-pressed'),'true')
  await form.getByText(/فقط با اعتبار مشترک/).waitFor()
  assert.match(await form.locator('#worldHint').innerText(),/تا ۹ درخواست به مدل/)
  assert.equal(await quick.count(),0)
  await menu('مدل روی سرور')
  await quick.waitFor()
  assert.match(await form.locator('#worldHint').innerText(),/تا ۹ درخواست به مدل/)
  await form.getByText(/فقط با اعتبار مشترک/).waitFor()
  assert.equal(await auto.getAttribute('aria-pressed'),'true')
  await layout()
  assert.equal(posts.length,4)

  // Simulate capability discovery and approval entirely inside this browser.
  // Even an inconsistent profile must not offer personal access to a non-owner.
  profile={owner:false,antigravityReview:true}
  await page.reload()
  await menu('مقایسهٔ روش‌ها')
  assert.equal(await review.count(),0)
  profile.owner=true
  await page.reload()
  await menu('مقایسهٔ روش‌ها')
  assert.equal(await review.isChecked(),false)
  assert.match(await form.locator('#antigravityHint').innerText(),/گوگل.*آزمون.*سهمیه/)
  for(const other of ['یک روش','چند روش','وب','ایمیل']){
    await review.check()
    await button(other,form).click()
    assert.equal(await review.count(),0)
    await button('کد',form).click()
    await auto.click()
    assert.equal(await review.isChecked(),false)
  }
  await file.setInputFiles(Object.entries(files).map(([name,text])=>upload(name,text)))
  await button('حذف test_main.py').waitFor()
  await input.fill('آزمون‌های تابع رو بررسی کن.')
  await quick.check()
  await review.check()
  assert.equal(await quick.isChecked(),false)
  assert.equal(await quick.isDisabled(),true)
  await layout()
  await preview('review')

  let submission,approved=false,verification
  await page.route(apiUrl('chat'),route=>{
    submission=route.request().postDataJSON()
    return route.fulfill({json:{id:'fixture'}})
  })
  await page.route(apiUrl('decide'),route=>{
    approved=route.request().postDataJSON().allow
    return route.fulfill({json:{}})
  })
  await page.route(apiUrl('history?bot=assistant'),route=>{
    if(!submission)return route.fallback()
    const world={kind:'code',strategy:'auto',antigravityStatus:approved?'done':'ready',verification}
    if(verification)world.recovery={entered:true,reason:'disagreement',success:verification.status==='repaired'}
    const turn={id:'fixture',input:submission.input,created:Date.now(),until:Date.now()+60000,events:[],project:{kind:'world',world}}
    if(verification?.status==='checking')turn.status='running'
    else if(['conflict','inconclusive'].includes(verification?.status))turn.status='failed'
    else if(approved)Object.assign(turn,{status:'done',output:'بررسی انجام شد.'})
    else Object.assign(turn,{status:'waiting',approval:{name:'project_start',title:'شروع کنم؟',nonce:'one',details:{}}})
    return route.fulfill({json:{turns:[turn]}})
  })
  await send.click()
  await start.waitFor()
  assert.deepEqual(submission.workflow,{kind:'code',strategy:'auto',files,quick:false,antigravity:true})
  assert.equal(approved,false)
  await page.locator('.projectCard').getByText(/در صورت نیاز از حساب شخصی Antigravity/).waitFor()
  await start.click()
  await page.locator('.projectCard').getByText(/Antigravity.*سهمیه.*جدا از هزینه/).waitFor()
  assert.equal(await page.locator('.worldVerification').count(),0)
  await layout()
  // Older history can omit verification. New entries describe only the extra cases on the final version.
  for(const [status,tested,failed,expected] of [
    ['checking',0,0,/دارم حالت‌های خاص/],
    ['inconclusive',0,0,/به نتیجه نرسید.*کدی تحویل ندادم/],
    ['conflict',6,2,/از ۶ آزمون اضافه، ۲ مورد ناموفق بود.*کدی تحویل ندادم/],
    ['repaired',6,0,/اشکال.*نسخهٔ نهایی ۶ آزمون اضافه رو هم گذروند/],
  ]){
    verification={status,tested,failed}
    await page.reload()
    assert.match(await page.locator('.projectProgress[aria-live] .worldVerification').innerText(),expected)
    assert.match(await page.locator('.worldRecovery').innerText(),status==='checking'?/یک راه دیگه/:status==='repaired'?/اجرای دوباره تأیید شد/:/نتیجه قطعی نشد/)
    await layout()
  }
  await button('ویرایش و تلاش دوباره').click()
  assert.equal(await review.isChecked(),false)
  assert.equal(await quick.isEnabled(),true)
  assert.equal(posts.length,4)
}

await checkWorldUI({passage:'Stock is available.',scenario})
console.log('Automatic routing UI passed on desktop and mobile with local chat API and simulated tools.')
