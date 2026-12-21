import {test} from 'node:test'
import assert from 'node:assert/strict'
import {priceSpec,priceReport,sortChoice} from '../api/price-list.mjs'

const requested='سایت https://www.saucedemo.com/ را باز کن. بعد از ورود، محصولات را از ارزان به گران مرتب کن، ۳ کالای ارزان را با قیمت و جمع کل در فایل prices.csv ذخیره کن.'
const spec={count:3,descending:false}
const select={role:'combobox',label:'Sort products',ref:'abcdef0123456789',options:['Name (A to Z)','Price (low to high)','Price (high to low)']}
const items=[{name:'Onesie',price:'$ 7.99'},{name:'Bike Light',price:'$9.99'},{name:'Shirt',price:'$15.99'},{name:'Red Shirt',price:'$15.99'}]
const before={items:[...items].reverse(),controls:[select]}
const after={items,controls:[select]}

test('recognizes explicit product rankings with totals in Persian and English',()=>{
  assert.deepEqual(priceSpec(requested),spec)
  assert.deepEqual(priceSpec('سه تا از ارزان‌ترین محصولات را با مجموع قیمت‌ها بنویس'),spec)
  assert.deepEqual(priceSpec('فهرست ٣ محصول ارزان و جمع کل'),spec)
  assert.deepEqual(priceSpec('Sort products by price from low to high and total the first 3 items.'),spec)
  assert.deepEqual(priceSpec('Save the five most expensive products and their total in list.csv'),{count:5,descending:true})
  assert.deepEqual(priceSpec('گران‌ترین بیست کالا و جمع کل'),undefined)
  assert.deepEqual(priceSpec('گران‌ترین ۲۰ کالا با جمع کل'),{count:20,descending:true})
})
test('leaves other tasks and filtered or contradictory rankings to the planner',()=>{
  for (const input of ['سه کالای ارزان','ارزان ترین کالاها و جمع کل','دو کالای گران و سه کالای ارزان با جمع',
    'جمع کل سه کالای ارزان را به تومان بنویس','جمع کل سه کالای ارزان را نده','جمع کل سه کالای ارزان را بخر',
    '3 cheapest products under $20 with total','3 cheapest items, total and email the file','total the 3 cheapest red products',
    '21 most expensive products and total','0 cheapest products with sum','total 3 cheapest items sorted high to low',
    'total 3 cheapest products and add to cart','order 3 cheapest items and show total',requested+' فایل را برای تیم ارسال کن.']) {
    assert.equal(priceSpec(input),undefined,input)
  }
})
test('chooses a single unambiguous safe option by exact label',()=>{
  assert.deepEqual(sortChoice(before,spec),{op:'select',ref:select.ref,value:select.options[1]})
  assert.equal(sortChoice(before,{...spec,descending:true}).value,select.options[2])
  assert.equal(sortChoice({controls:[{...select,options:['قیمت از کم به زیاد']}]},spec).value,'قیمت از کم به زیاد')
  for (const controls of [[],[select,select],[{...select,unsafe:true}],[{...select,role:'button'}],
      [{...select,options:['Rating (low to high)']}],[{...select,options:['Price ascending and checkout']}]]){
    assert.equal(sortChoice({controls},spec),undefined)
  }
})
test('reports selected products, exact USD total and a tie at the cutoff in observed order',()=>{
  const {answer,text}=priceReport(before,after,spec,'prices.csv')
  assert.equal(text,'"Product","Price (USD)"\r\n"Onesie",7.99\r\n"Bike Light",9.99\r\n"Shirt",15.99\r\n"Total",33.97\r\n')
  for (const part of ['همین صفحه','Onesie','$7.99','Bike Light','$9.99','Shirt','$15.99','$33.97','هم‌قیمت']) assert.ok(answer.includes(part),part)
  assert.doesNotMatch(answer,/Red Shirt/)
})
test('validates the whole comparison, including items outside the selection',()=>{
  for (const bad of [{items:[]},before,{items:items.slice(1)},{items:[...items,items[0]]},
    ...['$20','$9.999','€15.99','15.99','-$15.99','USD 15,99'].map(price=>({items:[...items.slice(0,3),{name:'Red Shirt',price}]})),
    {items:[...items.slice(0,3),{...items[3],name:'Changed'}]}]) {
    assert.throws(()=>priceReport(before,bad,spec,'prices.csv'),{status:422})
  }
  assert.throws(()=>priceReport(after,after,{...spec,count:5},'prices.csv'),{status:422})
})
test('without a sort control ranks locally, quotes CSV cells and neutralizes formulas',()=>{
  const view={items:[{name:'=1+1',price:'$0.10'},{name:'Tea, "blue"',price:'USD 0.20'}]}
  const desc={count:2,descending:true}
  const {text}=priceReport(view,view,desc,'prices.csv')
  assert.match(text,/"Tea, ""blue""",0.20\r\n"'=1\+1",0.10\r\n"Total",0.30/)
  const plain=priceReport(view,view,desc,'prices.txt')
  assert.match(plain.text,/Tea, "blue" — \$0\.20/)
  assert.match(plain.answer,/\$0\.30 USD/)
  assert.doesNotMatch(plain.answer,/هم‌قیمت/)
})
