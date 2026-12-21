import {test} from 'node:test'
import assert from 'node:assert/strict'
import {existsSync} from 'node:fs'
import {firefox,chromium} from 'playwright'
import {pageAction} from '../computer/page.mjs'

const executablePath=process.env.TEST_CHROMIUM_EXECUTABLE
const origin='https://catalog.test'
test('desktop page actions in an offline fixture', {skip:!executablePath&&!existsSync(firefox.executablePath())}, async t=>{
  let browser
  try {
    browser=executablePath?await chromium.launch({executablePath}):await firefox.launch()
  } catch (e) {
    if (e.message.includes('Could not find profile folder')) return t.skip('Firefox temporary profiles unavailable')
    throw e
  }
  t.after(()=>browser.close())
  const page=await browser.newPage({serviceWorkers:'block'})
  await page.context().route('**/*',route=>route.fulfill({contentType:'text/html',body:'<main></main>'}))
  await page.goto(origin)
  const observe=()=>pageAction(page,{kind:'observe',origin})
  const act=(ref,op='click',value)=>pageAction(page,{kind:'interact',origin,ref,op,value})
  const find=(view,label)=>view.controls.find(c=>c.label===label)
  await t.test('WhatsApp pairing and logout are private before or after lazy loading the QR',async()=>{
    const site='https://web.whatsapp.com'
    await page.goto(site)
    const inspect=()=>pageAction(page,{kind:'observe',origin:site})
    for(const html of ['<p>loading</p>','<div id="pane-side"></div><div data-ref="secret"><canvas></canvas></div>']){
      await page.setContent(html+'<main>PRIVATE DATA</main>')
      const current=await inspect()
      assert.equal(current.login,true)
      assert.equal(current.text,'')
      assert.equal(current.controls.length,0)
    }
    await page.setContent('<div id="pane-side"></div><main>Demo</main>')
    assert.equal((await inspect()).login,false)
    await page.goto(origin)
  })
  await t.test('reads a catalog and acts by displayed names without leaking field values',async()=>{
    await page.setContent(`<main><h1>Products</h1>
      <select data-test="product-sort-container" onchange="document.querySelector('h1').innerText='Sorted'">
      <option value="hiddenvalue">Price (low to high)</option><option value="desc">Price (high to low)</option></select>
      <a href="#" id="item_4_title_link" onclick="event.preventDefault();document.querySelector('h1').innerText='Details'">Sauce Labs Backpack</a>
      $29.99 <input aria-label="Search" value="neverpublish"><textarea aria-label="Notes">neverpublish</textarea>
      <button>Add to cart</button><input type="checkbox" aria-label="Filter">
      <p>token=neverpublish https://example.test/secret user@example.test</p></main>`)
    let view=await observe()
    assert.match(view.text,/Sauce Labs Backpack \$29.99/)
    assert.doesNotMatch(JSON.stringify(view),/neverpublish|hiddenvalue|example.test/)
    assert.ok(find(view,'Add to cart').unsafe)
    const sort=find(view,'product-sort-container')
    assert.deepEqual(sort.options,['Price (low to high)','Price (high to low)'])
    assert.ok(!sort.unsafe)
    view=await act(sort.ref,'select',sort.options[1])
    assert.match(view.text,/Sorted/)
    view=await act(find(view,'Search').ref,'fill','shoes')
    assert.equal(await page.locator('input').first().inputValue(),'shoes')
    view=await act(find(view,'Filter').ref,'check')
    assert.equal(await page.locator('[type=checkbox]').isChecked(),true)
    view=await act(find(view,'Sauce Labs Backpack').ref)
    assert.match(view.text,/Details/)
    await assert.rejects(act(sort.ref,'select',sort.options[0]),{code:'stale'})
  })
  await t.test('keeps visible, unambiguous product and price pairs in page order',async()=>{
    await page.setContent(`<main>
      <article><div class="inventory_item"><a href="#"><div class="inventory_item_name">Blue shirt</div></a>
        <div class="inventory_item_price">$ 9.99</div></div></article>
      <ul><li><a href="/shoes">Shoes</a> €12.30 <span hidden>€20</span></li>
      <li><h3>Ambiguous</h3>$8 <s>$15</s></li><li hidden><h3>Hidden</h3>$3</li>
      <li><h3>First</h3><h3>Second</h3>$9</li>
      <li><h3>user@example.test</h3>$4</li></ul></main>`)
    assert.deepEqual((await observe()).items,[{name:'Blue shirt',price:'$9.99'},{name:'Shoes',price:'€12.30'}])
  })
  await t.test('blocks hidden, disabled, file, external, download and private targets',async()=>{
    await page.setContent(`<main><button hidden>Hidden</button><button disabled>Disabled</button><input type=file>
      <a href="/redirect?url=https://evil.test/">Ref</a><a href="https://evil.test/">Other</a>
      <a target="_blank" href="/about">Popup</a><a href="/signin">Enter</a>
      <a href="/doc" download>Download</a><button>View</button></main>`)
    const view=await observe()
    assert.deepEqual(view.controls.map(c=>c.label),['View'])
    await page.evaluate(()=>document.querySelector('button:last-child').outerHTML='<button>View</button>')
    await assert.rejects(act(view.controls[0].ref),{code:'stale'})
    await assert.rejects(pageAction(page,{kind:'observe',origin:'https://other.test'}),{code:'blocked'})
  })
  await t.test('Persian label variants preserve sensitive fields and approval boundaries',async()=>{
    await page.setContent('<main><button>جستجو و ذخيره</button><button>خريد</button></main>')
    const first=await observe()
    assert.deepEqual(first.controls.map(c=>c.label),['جستجو و ذخيره'])
    assert.equal(first.controls[0].unsafe,true)
    await page.setContent('<main><input aria-label="كد‌ تاييد"><p>private text</p></main>')
    assert.deepEqual(await observe(),{origin,title:'',text:'',controls:[],login:true})
  })
  await t.test('approved actions expire when the record changes under the same mounted button',async()=>{
    await page.setContent('<main><p>First record</p><button>Save</button></main>')
    const {controls:[{ref}]}=await observe()
    await page.locator('p').evaluate(p=>p.textContent='Other record')
    await assert.rejects(pageAction(page,{kind:'interact',origin,op:'click',ref,approved:true}),{code:'stale'})
  })
  await t.test('withholds login, challenge and payment pages even if they appear after approval',async()=>{
    for (const field of ['type=password','autocomplete=one-time-code','autocomplete=cc-number']) {
      await page.setContent('<button>Next</button>')
      const {controls:[{ref}]}=await observe()
      await page.setContent('<title>private</title><p>private</p><input '+field+'><button>Next</button>')
      await assert.rejects(act(ref),{code:'login'})
      assert.deepEqual(await observe(),{origin,title:'',text:'',controls:[],login:true})
    }
  })
  await t.test('temporary navigation guard releases the browser for the user',async()=>{
    await page.setContent('<button>Go</button>')
    await page.evaluate(()=>document.querySelector('button').onclick=()=>{location.href='https://else.test/'})
    const {controls:[{ref}]}=await observe()
    await assert.rejects(act(ref),{code:'blocked'})
    await page.goto('https://else.test/')
    assert.equal(page.url(),'https://else.test/')
  })
  await t.test('unconfirmed changes and a mismatched report URL are refused before extraction',async()=>{
    await page.goto(origin)
    await page.setContent('<button>Search</button>')
    await page.evaluate(()=>document.querySelector('button').onclick=()=>{
      void fetch('/form',{method:'POST',body:'test'}).then(()=>document.title='submitted').catch(()=>{})
    })
    const view=await observe()
    await assert.rejects(act(view.controls[0].ref),{code:'blocked'})
    assert.notEqual(await page.title(),'submitted')
    await assert.rejects(pageAction(page,{kind:'observe',origin,expected:origin+'/other'}),{code:'stale'})
    const updated=await pageAction(page,{kind:'observe',origin,expected:origin+'/'})
    await pageAction(page,{kind:'interact',origin,op:'click',ref:updated.controls[0].ref,approved:true})
    assert.equal(await page.title(),'submitted')
  })
})
