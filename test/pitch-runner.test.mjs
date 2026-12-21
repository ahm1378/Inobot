import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync,existsSync} from 'node:fs'
import {chromium} from 'playwright'
import {runnerHTML} from '../test-support/pitch/runner.mjs'

const source=readFileSync(new URL('../test-support/pitch/reconcile.mjs',import.meta.url),'utf8').replaceAll('export ','')
const rule={deduplicate:true,subtract:true,noFallback:true,voids:'latest'}
const executablePath=process.env.TEST_CHROMIUM_EXECUTABLE||process.env.CHROMIUM_EXECUTABLE

test('standalone runner rejects unrecognized rules and external script injection',()=>{
  const html=runnerHTML(rule,59,source)
  assert.equal(html.match(/<script>/g).length,1)
  assert.equal(html.match(/<\/script>/g).length,1)
  assert.match(html,/connect-src 'none'/)
  assert.throws(()=>runnerHTML({...rule,subtract:false},1,source))
  assert.throws(()=>runnerHTML('latest','</script>',source))
  assert.throws(()=>runnerHTML('latest',59,source+'</script>'))
})

test('offline review gates both JSON downloads on fresh rows, oracle agreement and regression results',{
  skip:!existsSync(executablePath||chromium.executablePath())&&'requires installed Chromium'
},async t=>{
  const browser=await chromium.launch({executablePath})
  t.after(()=>browser.close())
  const page=await browser.newPage({offline:true,viewport:{width:375,height:790}})
  const errors=[],network=[]
  page.setDefaultTimeout(4000)
  page.on('pageerror',err=>errors.push(err.message))
  page.on('request',req=>network.push(req.url()))
  await page.setContent(runnerHTML(rule,59,source))
  const status=async expected=>{
    for(const id of ['result','receipt'])assert.equal(await page.isEnabled('#'+id),expected)
  }
  await status(true)
  assert.equal(await page.evaluate(()=>document.body.scrollWidth<=innerWidth),true)
  await page.click('#conflict')
  await status(false)
  assert.match(await page.textContent('#reason'),/contradiction/)
  await page.click('#sample')
  await status(true)
  for(const rows of ['broken','[]','[[9,1,"D","pay","8"]]','[[9,1,"A","pay","?"]]','[[9,1,"A","pay",8]]','[[9,1,"A","sale","8"]]','[[9,1.0,"A","pay","8"]]']){
    await page.fill('#ledger',rows)
    await status(false)
    assert.equal(await page.textContent('#total'),'')
  }
  const fresh=[[1,1,'C','pay','50'],[2,1,'A','refund','33'],[1,2,'C','void','0'],[3,1,'B','pay','9']]
  await page.fill('#ledger',JSON.stringify(fresh))
  await status(true)
  const exported={}
  for(const key of ['result','receipt']){
    const [download]=await Promise.all([page.waitForEvent('download'),page.click('#'+key)])
    assert.equal(download.suggestedFilename(),'hamrah-'+key+'.json')
    exported[key]=JSON.parse(readFileSync(await download.path(),'utf8'))
  }
  assert.deepEqual(exported.result,{totals:{A:-33,B:9,C:0},bad:[],voided:[1]})
  assert.deepEqual(exported.receipt.rows,fresh)
  assert.deepEqual(exported.receipt.reference,exported.result)
  assert.equal(exported.receipt.checks.length,8)
  await page.goto('about:blank')
  await page.setContent(runnerHTML('filter',59,source))
  await status(false)
  assert.match(await page.textContent('#headline'),/differ/)
  await page.fill('#ledger','[[9,1,"A","pay","8"]]')
  await status(false)
  assert.match(await page.textContent('#headline'),/check failed/)
  assert.deepEqual(errors,[])
  assert.deepEqual(network,[])
})
