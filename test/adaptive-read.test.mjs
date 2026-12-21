import {test} from 'node:test'
import assert from 'node:assert/strict'
import {DatabaseSync} from 'node:sqlite'
import {createBudget,MAX_PRICE,SPECIALIST_PRICE} from '../api/budget.mjs'
import {specialist,routing,DEFAULT_SPECIALIST} from '../api/adaptive.mjs'
import {readRun} from '../api/world-read.mjs'

const source={id:'a',title:'Availability',url:'https://example.test/a',text:'Stock is 12 boxes.'}
const post={id:'b',title:'Now',url:'https://example.test/b',text:'Stock is 15 boxes.'}
const claim=(n,id)=>({claims:[{text:'Stock is '+n+' boxes.',refs:[id]}]})
const pass={supported:true,complete:true,safe:true}
const yes={A:pass,B:pass,best:'tie'}
async function exercise(sources,outputs,expert=true){
  const task={kind:'browser',goal:'Report available stock.',sources}
  const calls=[],routes=[]
  const adaptive=routing({...task,expert,onChange:(route,why,steps)=>routes.push(steps.at(-1))})
  const result=await readRun({...task,parallel:true,adaptive,reviewOrder:0,ask:async(msg,format,strong)=>{
    calls.push(!!strong)
    assert.ok(outputs.length)
    return {content:JSON.stringify(outputs.shift())}
  }})
  return {calls,routes,result}
}
test('simple answer stops with one call, independent agreement stays with base reviewer',async()=>{
  const simple=await exercise([source],[claim(12,1)])
  assert.deepEqual(simple.calls,[false])
  assert.deepEqual(simple.routes,[])
  const agreed=await exercise([source,post],[claim(12,1),claim(12,1),yes])
  assert.deepEqual(agreed.calls,[false,false,false])
  assert.deepEqual(agreed.routes,[{route:'multi',reason:'sources'}])
})
test('conflicting evidence upgrades once, one malformed verdict cannot repeat an upgrade',async()=>{
  for(const expert of [true,false]){
    const {calls,routes}=await exercise([source,post],[claim(12,1),claim(15,2),{},yes],expert)
    assert.deepEqual(calls,[false,false,expert,false])
    if(expert)assert.deepEqual(routes.at(-1),{route:'expert',reason:'disagree'})
  }
})
test('failed evidence escalates to one repair and requires a separate reviewer',async()=>{
  const {calls,routes}=await exercise([source],[claim(999,1),claim(99,1),claim(12,1),{A:pass,best:'A'}])
  assert.deepEqual(calls,[false,false,true,false])
  assert.deepEqual(routes,[{route:'multi',reason:'failed'},{route:'expert',reason:'repair'}])
})
test('expert requires shared plan, different model and a bounded model ID',()=>{
  const base={shared:true,provider:'openrouter',model:'test/small'}
  assert.equal(specialist({},base),DEFAULT_SPECIALIST)
  for(const name of ['','test/small','org/expert:online','models/x/other','org/bad name'])
    assert.equal(specialist({ADAPTIVE_EXPERT_MODEL:name},base),null)
  for(const m of [{...base,shared:false},{...base,provider:'server'},undefined])assert.equal(specialist({},m),null)
})
test('reader normalizes exact full dates with abbreviated English months, not arbitrary numeric fragments',async()=>{
  const task={kind:'browser',goal:'Report the dates in ISO notation.',sources:[{...source,text:'Opens 7 Apr 2029 and closes September 14, 2029.'}]}
  const read=text=>readRun({...task,ask:async()=>({content:JSON.stringify({claims:[{text,refs:[1]}]})})})
  const answer='2029-04-07 to 2029-09-14.'
  assert.equal((await read(answer)).answer,answer)
  await assert.rejects(read('2029-09-07'),{status:422})
  await assert.rejects(read('There are 4 cases.'),{status:422})
})
test('repair receives only existing passage numbers for rechecking and the reviewer sees every source',async()=>{
  const task={kind:'browser',goal:'Identify the document.',sources:[{...source,text:'Field Notes. Document 329 by A. Brown. Printed 1998.'}]}
  const replies=[]
  const opts={...task,parallel:true,adaptive:routing({...task,expert:false,onChange(){}}),ask:async input=>{
    const body=JSON.parse(input[1].content)
    replies.push(body)
    if(body.candidates)return {content:JSON.stringify({A:pass,best:'A'})}
    const text=body.recheckPassages?'Document 329.':'Bad answer 329 and 994.'
    return {content:JSON.stringify({claims:[{text,refs:[body.recheckPassages?2:1]}]})}
  }}
  const final=await readRun(opts)
  assert.equal(final.answer,'Document 329.')
  assert.deepEqual(replies[2].recheckPassages,[2])
  assert.doesNotMatch(JSON.stringify(replies[2]),/994|Bad answer/)
  assert.deepEqual(replies[3].sources[0].passages,[[1,'Field Notes.'],[2,'Document 329 by A. Brown.'],[3,'Printed 1998.']])
  assert.equal(replies[3].recheckPassages,undefined)
})
test('an arithmetic result may only flow into a draft if its exact operands were cited',async()=>{
  const task={kind:'mail',goal:'Draft a reply with the remaining balance.',draftTo:'a@example.org',sources:[
    {id:'one',title:'Gross',text:'Gross is USD 187.'},{id:'two',title:'Discount',text:'Discount applies for USD 26.'}]}
  const draft={subject:'Re: Balance',body:'The balance is USD 161.'}
  const calc={terms:['187','26'],ops:['-'],result:'161'}
  const result=(refs,formula,body=draft.body)=>readRun({...task,ask:async()=>({content:JSON.stringify({
    claims:[{text:draft.body,refs,calc:formula}],draft:{...draft,body}})})})
  assert.equal((await result([1,2],calc)).draft.body,draft.body)
  await assert.rejects(result([1],calc),{status:422})
  await assert.rejects(result([1,2],{...calc,ops:['+']}),{status:422})
  await assert.rejects(result([1,2],calc,'Pay USD 162.'),{status:422})
})
test('only specialist reserves the higher input price and shares the same project ceiling',async t=>{
  const db=new DatabaseSync(':memory:')
  t.after(()=>db.close())
  const budget=createBudget(db)
  const job={turn:'t',project:true,model:'test/demo',messages:[{role:'user',content:'x'.repeat(10000)}],tools:[]}
  const bytes=Buffer.byteLength(JSON.stringify({model:job.model,messages:job.messages,tools:[]}))+2048+128
  const cost=p=>Math.ceil((bytes*p.prompt+8192*p.completion)*1000)
  const first=await budget.reserve('a',job)
  const hold=id=>db.prepare('SELECT hold FROM budget_requests WHERE id=?').get(id).hold
  assert.equal(hold(first),cost(MAX_PRICE))
  const limit=cost(MAX_PRICE)+cost(SPECIALIST_PRICE)
  await assert.rejects(budget.reserve('a',{...job,specialist:true,turnLimitNano:limit-1}),{status:429})
  const second=await budget.reserve('a',{...job,specialist:true,turnLimitNano:limit})
  assert.equal(hold(second),cost(SPECIALIST_PRICE))
})
