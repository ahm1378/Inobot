import test from 'node:test'
import assert from 'node:assert/strict'
import {assignment} from '../api/pilot.mjs'
import {collectReport,passage} from '../api/collection.mjs'

const links=['https://example.org/a','https://example.org/b']
const data=['Blue costs $21. On sale.','Red costs $32.'].map(text=>passage({text}))
const reply=entries=>({content:JSON.stringify({entries})})
const fixture=[{source:1,quote:"Blue costs $21.",answer:'Blue costs $21.'},{source:2,quote:"Red costs $32.",answer:'Red costs $32.'}]
test('collection requires an explicit list of distinct URLs and a shared origin',()=>{
  const job=assignment('این دو صفحه را مقایسه کن. در فایل colors.txt بنویس '+links.join('، '))
  assert.deepEqual(job.collection.links,links)
  assert.equal(job.filename,'colors.txt')
  for(const urls of [[...links,links[1]],['https://example.org/','https://a.example.org/'],['1','2','3','4','5'].map(n=>links[0]+n)])
    assert.throws(()=>assignment('compare '+urls.join(' ')),{status:400})
  assert.throws(()=>passage({login:true,text:'hidden'}))
})
test('bind every report section to its own evidence and its original URL',async()=>{
  const calls=[]
  const report=await collectReport('compare',links,data,async (messages,format)=>{
    calls.push({messages,format})
    return calls.length===1?reply(fixture.toReversed()):{content:'{"supported":true}'}
  })
  assert.equal(report.text,'Blue costs $21.\n'+links[0]+'\n\nRed costs $32.\n'+links[1])
  assert.equal(calls.length,2)
  assert.doesNotMatch(JSON.stringify(calls),/example.org/)
})
test('missing pages, invented totals, out-of-range references and rejected answers produce no file',async()=>{
  for(const patch of [{source:2},{quote:"Red costs $32."},{quote:""},{answer:'Blue costs $32.'}]){
    const bad=reply([{...fixture[0],...patch},fixture[1]])
    await assert.rejects(collectReport('compare',links,data,async()=>bad),{status:422})
  }
  await assert.rejects(collectReport('compare',links,data,async()=>reply(fixture.slice(0,1))),{status:422})
  await assert.rejects(collectReport('compare',links,data,async()=>reply(fixture)),{status:422})
})
