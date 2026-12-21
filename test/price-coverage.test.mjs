import {test} from 'node:test'
import assert from 'node:assert/strict'
import {priceReport,sortChoice} from '../api/price-list.mjs'
import {pageAction} from '../computer/page.mjs'

const spec={count:2,descending:false}
const items=[{name:'Lamp',price:'$8.99'},{name:'Desk',price:'$1234.56'}]
const controls=[{ref:'abc',role:'combobox',label:'Sort products',options:['Price (low to high)']}]

test('a partial list cannot drive sorting or a report even with enough matching prices',()=>{
  const full={items,controls}
  const partial={...full,itemsIncomplete:true}
  assert.equal(sortChoice(partial,spec),undefined)
  for(const [a,b] of [[partial,full],[full,partial],[partial,partial]]) {
    assert.throws(()=>priceReport(a,b,spec,'prices.csv'),{status:422,message:/فهرست کالاها/})
  }
})
test('equivalent four-digit USD prices keep their exact cents across observations',()=>{
  const before={items:[items[0],{...items[1],price:'$1,234.56'}]}
  const report=priceReport(before,{items},spec,'prices.csv')
  assert.match(report.text,/"Desk",1234\.56\r\n"Total",1243\.55/)
})

// Run with the same optional local browser executable as computer-page.test.
const executablePath=process.env.TEST_CHROMIUM_EXECUTABLE
test('offline card extraction marks ambiguity, scan limits and the 31st item', {skip:!executablePath}, async t=>{
  const {chromium}=await import('playwright')
  const browser=await chromium.launch({executablePath})
  t.after(()=>browser.close())
  const page=await browser.newPage({serviceWorkers:'block'})
  const origin='https://catalog.test'
  await page.context().route('**/*',r=>r.fulfill({contentType:'text/html',body:'<main></main>'}))
  await page.goto(origin)
  const observe=async html=>{
    await page.setContent('<main>'+html+'</main>')
    return pageAction(page,{kind:'observe',origin})
  }
  const card=(name,price)=>`<div class="inventory_item"><a href="#"><div class="inventory_item_name">${name}</div></a>
    <div class="inventory_item_price">${price}</div></div>`
  const catalog=card('Lamp','$ 8.99')+card('Desk','$1234.56')
  const full=await observe(catalog+'<p>Code 123456</p><article hidden>Hidden offer $1</article>')
  assert.deepEqual(full.items,items)
  assert.ok(!full.itemsIncomplete)
  assert.doesNotMatch(full.text,/123456/)
  for(const extra of [card('Sale','$1 <s>$9</s>'),card('Pending',''),card('',' $0.20'),
      card('user@example.test','$2'),card('Private','$123456'),'<div>$1.00</div>',
      '<p>'+'a'.repeat(12001)+'</p>','<p>unclear</p>'.repeat(30)+'<article>$1</article>']){
    const partial=await observe(catalog+extra)
    assert.equal(partial.itemsIncomplete,true)
    assert.throws(()=>priceReport(partial,partial,spec,'prices.csv'),{status:422})
  }
  const thirty=Array.from({length:30},(_,i)=>card('Item '+i,'$9.00')).join('')
  assert.ok(!(await observe(thirty)).itemsIncomplete)
  const overflow=await observe(thirty+card('Cheapest','$0.01'))
  assert.equal(overflow.items.length,30)
  assert.equal(overflow.itemsIncomplete,true)
  assert.throws(()=>priceReport(overflow,overflow,spec,'prices.csv'),{status:422})
})
