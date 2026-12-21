import {test} from 'node:test'
import assert from 'node:assert/strict'
import {existsSync} from 'node:fs'
import {firefox,chromium} from 'playwright'
import {createForms} from '../computer/form.mjs'

const executablePath=process.env.TEST_CHROMIUM_EXECUTABLE || process.env.CHROME_BIN
const origin='https://forms.test'
test('consented desktop forms in an offline browser', {skip:!executablePath&&!existsSync(firefox.executablePath())},async t=>{
  const browser=executablePath?await chromium.launch({executablePath}):await firefox.launch()
  t.after(()=>browser.close())
  const context=await browser.newContext({serviceWorkers:'block'})
  const page=await context.newPage()
  const requests=[]
  await page.context().route('**/*',route=>{
    requests.push(route.request().url())
    return route.fulfill({contentType:'text/html',body:'<main></main>'})
  })
  let now=Date.now()
  const forms=createForms(()=>now)
  const scan=(p=page)=>forms.action(p,{kind:'form_scan',origin})
  const fill=(ticket,values,p=page)=>forms.action(p,{kind:'form_fill',origin,ticket,values})
  const fixture=async(html,path='/apply')=>{
    await page.goto(origin+path)
    await page.setContent(html)
    requests.length=0
  }
  const input='<label>Full name<input id="candidate"></label>'
  const row=({fields},value='Ali')=>({id:fields[0].id,value})
  await t.test('approved subset, native types, no field values returned, no clicks or submit events',async()=>{
    await fixture(`<form method="post"><label>نام<input required name="firstName"></label>
      <label>Email<input type="email"></label><label>Phone<input type="tel"></label>
      <label>Website<input type="url"></label><label>Summary<textarea></textarea></label>
      <label>City<select><option value="">Choose</option><option value="neverpublish">Qom</option>
      <option disabled>Tehran</option></select></label><label>Years<input type="number" min=0></label>
      <label>Start<input type="date"></label><label>Unapproved<input id="other"></label>
      <label>Occupied<input value="neverpublish"></label><button>Apply</button></form>
      <script>window.events=[];for(const event of ['click','input','change','submit','focus','keydown']){
        document.addEventListener(event,e=>{ events.push(e.type); if(e.type==='change')document.forms[0].submit() },true)
      }</script>`)
    const result=await scan()
    assert.equal(result.origin,origin)
    assert.deepEqual(result.fields.map(f=>f.type),['text','email','tel','url','textarea','select','number','date','text'])
    assert.equal(result.fields[0].required,true)
    assert.equal(result.fields[0].label,'نام')
    assert.deepEqual(result.fields[5].options,['Qom'])
    assert.doesNotMatch(JSON.stringify(result),/neverpublish|firstName|Choose/)
    const data=['سمیرا','demo@example.org','+123456789','https://portfolio.test/','Hi\nthere','Qom','3','2027-01-02']
    const values=data.map((value,i)=>({id:result.fields[i].id,value}))
    assert.deepEqual(await fill(result.ticket,values),{filled:8,skipped:0})
    assert.deepEqual(await page.locator('input,select,textarea').evaluateAll(els=>els.map(e=>e.value)),
      [...data.slice(0,5),'neverpublish','3','2027-01-02','','neverpublish'])
    assert.deepEqual(await page.evaluate(()=>events),[])
    assert.deepEqual(requests,[])
    assert.ok(forms.privateActive(page))
    await assert.rejects(fill(result.ticket,values),{code:'stale'})
    await page.reload()
    assert.equal(forms.privateActive(page),false)
  })
  await t.test('credentials, private forms, uploads, hidden or disabled controls, iframes and existing values omitted',async()=>{
    await fixture(`<form action="/login"><label>Email<input type=email></label><input type=password></form>
      <form><label>OTP<input autocomplete=one-time-code></label><label>Other<input></label></form>
      <form><label>Card<input autocomplete=cc-number></label></form>
      <form><label>کد ملی<input></label><label>CVV<input></label><label>شماره کارت<input></label>
      <input type=file name=proof><input type=hidden name=trap><input type=checkbox name=agreement>
      <input name="display" style="display:none"><input name="stealth" style="opacity:0">
      <input name="clipped" style="position:absolute;left:-1000px"><div inert><input name="inert"></div>
      <input name="locked" readonly><fieldset disabled><input name="locked"></fieldset>
      <input aria-hidden=true name=hidden><input aria-disabled=true name=disabled>
      <textarea aria-label="Current">existing</textarea><select name=prior><option selected>current</option></select>
      <label>demo@example.org<input></label><input aria-label="Account number">
      <iframe srcdoc="<input name=inside>"></iframe>${input}</form>
      <form action="https://elsewhere.test/"><input name="outside"></form>`)
    assert.deepEqual((await scan()).fields.map(f=>f.label),['Full name'])
    await fixture(input,'/login')
    await assert.rejects(scan(),{code:'login'})
    await fixture(input)
    assert.equal((await scan()).fields.length,1)
  })
  await t.test('bad selections, wrong formats, constraints and intervening edits are skipped',async()=>{
    await fixture(input+'<select name="City"><option value=""></option><option value="yes">Qom</option></select>'+
      '<input type=email name="Email"><input maxlength=2 name="Initials"><input name="Other">')
    const s=await scan()
    await page.locator('#candidate').fill('typed by person')
    const rows=['Ali','yes','bad','long','fine'].map((value,i)=>({id:s.fields[i].id,value}))
    assert.deepEqual(await fill(s.ticket,rows),{filled:1,skipped:4})
    assert.deepEqual(await page.locator('input,select').evaluateAll(els=>els.map(e=>e.value)),['typed by person','','','','fine'])
  })
  await t.test('bypasses per-control setters and cannot be tricked into overwriting a populated control',async()=>{
    await fixture(`<form>${input}<input name="occupied" value="manual"></form>
      <script>for(const el of document.querySelectorAll('input')){
        Object.defineProperty(el,'value',{get(){return ''},set(){document.forms[0].submit()}})
      }</script>`)
    const s=await scan()
    assert.equal(s.fields.length,1)
    assert.deepEqual(await fill(s.ticket,[row(s)]),{filled:1,skipped:0})
    assert.deepEqual(await page.locator('input').evaluateAll(inputs=>inputs.map(el=>
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').get.call(el))),['Ali','manual'])
    assert.deepEqual(requests,[])
  })
  await t.test('tampered ids and values consume the ticket before any writes',async()=>{
    await fixture(input)
    for(const bad of [s=>[row(s),row(s)],s=>[row(s),{id:'candidate',value:'unknown'}],
      s=>[row(s,'a'.repeat(4001))],s=>[row(s,'Bearer private')],s=>[{...row(s),selector:'#candidate'}]]){
      const s=await scan()
      await assert.rejects(fill(s.ticket,bad(s)),{code:'invalid'})
      await assert.rejects(fill(s.ticket,[row(s)]),{code:'stale'})
    }
    assert.equal(await page.inputValue('input'),'')
  })
  await t.test('stale label, control identity, field type, location, new scan, clock and tab changes',async()=>{
    for(const change of [
      el=>el.replaceWith(el.cloneNode(true)),el=>el.parentNode.firstChild.data='Different',
      el=>el.type='password',el=>el.style.visibility='hidden',el=>el.readOnly=true,
      ()=>history.pushState({},'','/another')
    ]){
      await fixture(input)
      const s=await scan()
      await page.locator('#candidate').evaluate(change)
      await assert.rejects(fill(s.ticket,[row(s)]),{code:'stale'})
      assert.equal(await page.inputValue('input'),'')
    }
    const a=await scan()
    await scan()
    await assert.rejects(fill(a.ticket,[row(a)]),{code:'stale'})
    const b=await scan()
    now+=300_000
    await assert.rejects(fill(b.ticket,[row(b)]),{code:'stale'})
    const c=await scan()
    const other=await page.context().newPage()
    await other.goto(page.url())
    await other.setContent(input)
    await assert.rejects(fill(c.ticket,[row(c)],other),{code:'stale'})
    await other.close()
    await page.bringToFront()
    const d=await scan()
    await page.goto('https://other.test/')
    await assert.rejects(fill(d.ticket,[row(d)]),{code:'stale'})
    await fixture(input)
    const s=await scan()
    await page.reload()
    await page.setContent(input)
    await assert.rejects(fill(s.ticket,[row(s)]),{code:'stale'})
  })
  await t.test('readback catches scripts immediately resetting a controlled field, limits scans to fifty',async()=>{
    await fixture(input+'<script>setInterval(()=>document.querySelector("input").value="",5)</script>')
    const s=await scan()
    assert.deepEqual(await fill(s.ticket,[row(s)]),{filled:0,skipped:1})
    await fixture('<label>Job title<input></label>'.repeat(58))
    const {fields}=await scan()
    assert.equal(fields.length,50)
    assert.equal(new Set(fields.map(f=>f.id)).size,50)
    await forms.reset()
  })
})
