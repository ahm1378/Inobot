// Exercise the real composer, approval, planner, history and saved checks
// against the same local-only services used by the other world UI tests.
import assert from 'node:assert/strict'
import {checkWorldUI} from './check-world-ui.mjs'

const label='بازبین انتخابی'
const base='example/test'
const files={
  'main.py':'def f(n): pass\n',
  'test_main.py':'import unittest\nfrom main import f\nclass TestF(unittest.TestCase):\n    def test_zero(self): self.assertEqual(f(0),42)\n    def test_one(self): self.assertEqual(f(1),43)\n'
}
const good='def f(n): return n + 42\n'
const other='def f(n): return n + 42 + 0\n'
const bad='def f(n): return n + 3\n'
const goal='Make f(n) return n + 42 for every integer n.'
const probeInputs=Array.from({length:16},(_,i)=>({n:i*9-60}))

async function scenario({page,button,form,input,send,start,layout,posts,decisions,models,codeAnswers,upload,file,deliberation}){
  const selective=button(label,form)
  const auto=button('خودکار',form)
  const quick=form.locator('#worldHint input[type="checkbox"]')
  const remove=button('حذف test_main.py',form)
  const cards=page.locator('.projectCard[data-status=done]')
  const checked=async choice=>assert.equal(await choice.getAttribute('aria-pressed'),'true')
  const attach=async project=>{
    await file.setInputFiles(Object.entries(project).map(([name,text])=>upload(name,text)))
    await remove.waitFor()
  }
  async function submit(project,text,quickStart){
    await attach(project)
    await input.fill(text)
    if(quickStart)await quick.check()
    await layout()
    const before=models.length,index=posts.length
    await send.click()
    if(!quickStart){
      await start.waitFor()
      assert.equal(models.length,before)
      const details=await page.locator('.approval').innerText()
      assert.match(details,/حداکثر ۹ درخواست/)
      assert.match(details,/حداکثر یک بار از مدل قوی‌تر/)
      assert.match(details,/۰٫۱۵ دلار/)
      assert.doesNotMatch(details,/۷ درخواست|Antigravity/)
      await layout()
      await start.click()
    }
    const card=cards.nth(index)
    await card.getByText(label,{exact:true}).waitFor()
    assert.deepEqual(posts[index].workflow,{kind:'code',strategy:'selective',files:project,quick:quickStart})
    assert.equal(posts[index].input,text)
    assert.equal(codeAnswers.length,0)
    assert.match(await card.locator('.worldVerification').innerText(),/۱۶ آزمون اضافه/)
    await card.getByText('۲ آزمون پروژه',{exact:true}).waitFor()
    assert.equal(await card.locator('.parallelResults li[data-state="selected"]').count(),1)
    await layout()
    return card
  }
  const retry=async()=>{
    await button('ویرایش و تلاش دوباره').last().click()
    await checked(selective)
    assert.equal(await quick.isChecked(),false)
    assert.equal(await remove.count(),0)
  }

  await button('گزینه‌های پیام').click()
  await button('مقایسهٔ روش‌ها').click()
  await checked(auto)
  for(const name of ['وب','ایمیل']){
    await selective.click()
    await checked(selective)
    await attach(files)
    await quick.check()
    await button(name,form).click()
    assert.equal(await selective.count(),0)
    await checked(auto)
    await button('کد',form).click()
    await checked(auto)
    assert.equal(await quick.isChecked(),false)
    assert.equal(await remove.count(),0)
  }
  await quick.check()
  await selective.click()
  await checked(selective)
  assert.equal(await quick.isChecked(),false)
  assert.match(await form.innerText(),/۹ درخواست به مدل/)
  assert.match(await form.locator('#worldHint').innerText(),/۰٫۱۵/)
  assert.doesNotMatch(await form.innerText(),/۷ درخواست|Antigravity/)
  assert.deepEqual(posts,[])
  assert.deepEqual(models,[])

  codeAnswers.push(good,other)
  const agreed=await submit(files,goal,false)
  assert.deepEqual(models,[base,base,base])
  assert.deepEqual(deliberation,[false,false,false])
  assert.equal(decisions.length,1)
  assert.equal(await agreed.locator('.parallelResults li').count(),2)
  assert.match(await agreed.innerText(),/هر دو راه روی ورودی‌های تازه/)
  assert.match(await agreed.innerText(),/۳ درخواست به مدل/)
  assert.doesNotMatch(await agreed.innerText(),/درخواست به مدل قوی‌تر/)
  await button('یاد گرفتن این روش',agreed).click()
  await button('فراموش کردن روش',agreed).waitFor()
  await agreed.getByText(/آزمون‌های اضافه خصوصی ذخیره شدن/).waitFor()

  // Test the delivered tree, so the baseline already passes. Reuse must
  // be scoped to this exact task, even across a page reload.
  await page.reload()
  await retry()
  const reused=await submit({...files,'main.py':good},goal,true)
  await reused.getByText(/از آزمون‌های خصوصی همین درخواست/).waitFor()
  assert.match(await reused.innerText(),/بدون هزینهٔ مدل/)
  assert.deepEqual(models,[base,base,base])
  assert.equal(decisions.length,1)

  // With the original buggy tree, the saved tests can accept just one fix.
  await retry()
  codeAnswers.push(good,bad)
  const fixed=await submit(files,goal,true)
  assert.match(await fixed.innerText(),/نسخهٔ اصلاح‌شده آزمون‌های ذخیره‌شده/)
  assert.doesNotMatch(await fixed.innerText(),/هر دو راه روی ورودی‌های تازه|بدون هزینهٔ مدل/)
  assert.deepEqual(models.slice(3),[base,base])

  // A different goal and a single passing solution require a fresh reviewer.
  await retry()
  codeAnswers.push(bad,good,other)
  const reviewed=await submit(files,goal+' Preserve inputs.',false)
  assert.deepEqual(models.slice(5),[base,base,base,base])
  assert.deepEqual(deliberation.slice(5),[false,false,false,false])
  assert.equal(decisions.length,2)
  assert.equal(await reviewed.locator('.parallelResults li').count(),3)
  assert.match(await reviewed.innerText(),/۴ درخواست به مدل/)
  assert.doesNotMatch(await reviewed.innerText(),/درخواست به مدل قوی‌تر/)
  assert.doesNotMatch(await reviewed.innerText(),/آزمون‌های خصوصی همین درخواست/)
  await layout()
}

await checkWorldUI({scenario,probeInputs})
console.log('Selective UI passed on desktop and mobile with local approvals, simulated models, and private replay.')
