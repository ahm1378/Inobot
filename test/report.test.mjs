import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {openStore} from '../api/store.mjs'
import {createAgent} from '../api/agent.mjs'
import {createArtifacts} from '../api/artifacts.mjs'
import {reportSpec,reportMessages,selectEvidence,reportFile,editReport,editedEvidence} from '../api/report.mjs'

const url='https://example.org/news'
const input='صفحهٔ '+url+' رو باز کن. در فایل گزارش.md بنویس کتابخانه چه روزی باز می‌شه.'
const spec={url,name:'گزارش.md'}
const result={url,text:'Title\nOpening day is Monday. Doors open at 8.\nOther details.'}
const message=data=>({role:'assistant',content:JSON.stringify(data)})
const draft={answer:'کتابخانه دوشنبه ساعت ۸ باز می‌شود.',refs:[3,2,2]}
const body=message(draft),review=message({supported:true})
test('only explicit single-page, single-document requests can take the shortcut',()=>{
  assert.deepEqual(reportSpec(input),spec)
  assert.deepEqual(reportSpec('Open '+url+' and write a report in summary.txt'),{url,name:'summary.txt'})
  for(const s of [input+' و '+url,input+' با تیم مشورت کن',input+' و دوم.txt',input+' ایمیل کن',
    input.replace('باز کن',''),input.replace('گزارش.md','../../secret.txt'),input.replace(url,'https://127.0.0.1/'),
    input.replace('بنویس','ننویس'),input.replace(url,'http://example.org'),input+' و کل متن رو بیار'])assert.equal(reportSpec(s),undefined,s)
  for(const page of [{}, {...result,nextOffset:4800}, {...result,text:'a'.repeat(2500)}])assert.equal(reportMessages(input,page),null)
})
test('quotes are exact, sorted, deduplicated and come from the page, never from the model',()=>{
  const {numberedPage}=JSON.parse(reportMessages(input,result)[1].content)
  assert.deepEqual(numberedPage[1],[2,'Opening day is Monday.'])
  const evidence=selectEvidence(result,body)
  assert.deepEqual(evidence.quotes,['Opening day is Monday.','Doors open at 8.'])
  assert.deepEqual(JSON.parse(evidence.review[1].content),{quotes:evidence.quotes,answer:draft.answer})
  const file=reportFile(spec,result,evidence,review)
  assert.equal(file.name,spec.name)
  assert.equal(file.text.split(url).length,2)
  assert.ok(file.text.endsWith(url))
  assert.ok(file.text.includes('«Opening day is Monday.»'))
  assert.ok(!file.text.includes('Other details'))
})
test('invalid citations, foreign links, new numbers and failing or ambiguous reviews fail closed',()=>{
  for(const entry of [{refs:[0]},{refs:[5]},{refs:['2']},{refs:[]},{refs:[1,2,3,4]},
    {answer:'ساعت ۱۲'},{answer:'https://unknown.org/'},{answer:''}]){
    assert.throws(()=>selectEvidence(result,message({...draft,...entry})),{status:422})
  }
  for(const entry of [message({supported:false}),message({supported:'true'}),{content:'true'},null,{...review,tool_calls:[{}]}]){
    assert.throws(()=>reportFile(spec,result,selectEvidence(result,body),entry),{status:422})
  }
})
test('a short Persian revision cannot change the approved evidence or add numbers',()=>{
  const evidence=selectEvidence(result,body)
  assert.equal(editReport(input,evidence),undefined)
  const long={...evidence,answer:'گزارش '.repeat(39)}
  assert.ok(editReport(input,long))
  assert.deepEqual(editedEvidence(result,long,body),evidence)
  assert.throws(()=>editedEvidence(result,long,message({answer:'ساعت ۱۲',refs:[1]})),{status:422})
})
test('report path requires two scoped approvals and an independent check before any file can be written',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'grounded-report-'))
  const store=openStore(dir,{})
  t.after(()=>{store.db.close();rmSync(dir,{recursive:true,force:true})})
  const uid=await store.register('آزمایش','my-local-test-password',store.invite())
  store.put(uid,'model',{provider:'openrouter',model:'offline'})
  const actions=[],shelf=createArtifacts(store)
  let current,pass=false
  const agent=createAgent({env:{},store,artifacts:shelf,memory:{recall:()=>[]},
    devices:{list:()=>[]},channels:{status:()=>({gmail:{}})},
    screens:{status:()=>({cloud:true}),binding:()=>1,
      browser:{slotForUser:()=>1,status:()=>({}),action(u,a){assert.equal(u,uid);assert.equal(a.url,url);actions.push(a.kind);return result}},
      cloud(u,a){actions.push(a.kind);if(a.kind==='write')current={title:a.name,files:[a.name],text:a.text};return current}},
    async complete({messages,tools}){
      assert.deepEqual(tools,[])
      if(JSON.parse(messages[1].content).numberedPage){actions.push('draft');return body}
      actions.push('review');return message({supported:pass})
    }})
  const start=async()=>await agent.start(uid,'assistant',input).task
  const last=()=>agent.history(uid,'assistant').at(-1)
  const accept=async()=>await agent.decide(uid,last().id,last().approval.nonce,true).task
  await start()
  assert.equal(last().approval.screen,'browser')
  assert.deepEqual(actions,[])
  await accept()
  assert.equal(last().status,'failed')
  assert.deepEqual(actions,['open','draft','review'])
  pass=true
  await start()
  const pending=last()
  await accept()
  assert.equal(last().approval.screen,'cloud')
  assert.equal(last().approval.details.name,spec.name)
  assert.equal(shelf.list(uid).length,0)
  assert.throws(()=>agent.decide(uid,pending.id,pending.approval.nonce,true),{status:409})
  await accept()
  assert.deepEqual(actions.slice(-5),['open','draft','review','write','inspect'])
  assert.equal(last().status,'done')
  assert.equal(shelf.file(uid,shelf.list(uid)[0].id).text,current.text)
})
