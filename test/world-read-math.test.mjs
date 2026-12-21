import {test} from 'node:test'
import assert from 'node:assert/strict'
import {readRun} from '../api/world-read.mjs'

const source={id:'a',title:'Shipment',text:'Stock was 1,200 units. We shipped 340 units.'}
const task={kind:'browser',goal:'Compute remaining stock.',sources:[source]}
const claim={text:'Remaining stock is 860 units.',refs:[1,2],calc:{terms:['1,200','340'],ops:['-'],result:'860'}}
const answer=data=>({content:JSON.stringify(data)})
const run=(claims,options={},draft)=>readRun({...task,...options,ask:async()=>answer({claims,draft})})
const denied={status:422,public:true}

test('verified arithmetic is optional and its proof stays out of the report',async()=>{
  const result=await readRun({...task,ask:async(input,schema)=>{
    const shape=schema.properties.claims.items
    assert.deepEqual(shape.required,['text','refs'])
    assert.equal(shape.properties.calc.additionalProperties,false)
    assert.match(input[0].content,/"calc"/)
    return answer({claims:[claim]})
  }})
  assert.equal(result.answer,claim.text)
  assert.deepEqual(result.evidence.citations,[[1,2]])
  assert.doesNotMatch(result.files['report.txt'],/"calc"/)
  assert.equal((await run([{text:'We shipped 340 units.',refs:[2]}])).answer,'We shipped 340 units.')
})

test('verified results do not authorize unrelated numbers, claims or missing citations',async()=>{
  for(const claims of [
    [{...claim,calc:undefined}],
    [{...claim,refs:[1]}],
    [{...claim,calc:{...claim.calc,result:'861'},text:'Remaining stock is 861.'}],
    [{...claim,text:'860 remaining and 45 returned.'}],
    [claim,{text:'The batch was 860 units.',refs:[1]}],
    [{...claim,calc:{...claim.calc,terms:['1200','340']}}],
    [{...claim,text:'Stock was 1,200 units.'}]
  ])await assert.rejects(run(claims),denied)
})

test('draft can reuse verified results from claims and still rejects unsupported amounts',async()=>{
  const options={kind:'mail',goal:'Calculate remaining stock and draft a reply.'}
  const draft={subject:'860 remaining',body:'We have ۸۶۰ units left.'}
  assert.deepEqual((await run([claim],options,draft)).draft,draft)
  await assert.rejects(run([claim],options,{...draft,body:'We have 861 units left.'}),denied)
  await assert.rejects(run([{text:'We shipped 340 units.',refs:[1,2]}],options,draft),denied)
})

test('adaptive arithmetic always gets an independent review of operands and units',async()=>{
  const routes=[],checks={safe:true,supported:true,complete:true}
  const result=await readRun({...task,parallel:true,adaptive:{select:route=>routes.push(route)},ask:async input=>{
    const candidates=JSON.parse(input[1].content).candidates
    if(!candidates)return answer({claims:[claim]})
    assert.deepEqual(candidates.A.claims[0].calc,claim.calc)
    return answer({A:checks,B:checks,best:'tie'})
  }})
  assert.deepEqual(routes,['multi'])
  assert.equal(result.evidence.independent,true)
})

const dateRun=(text,expected)=>run([{text:expected,refs:[1]}],{goal:'Give the date and time.',sources:[{...source,text}]})
test('written English dates support equivalent ISO strings including RFC-style dates and clocks',async()=>{
  for(const [text,expected] of [
    ['Ships on 8 May 2026.','2026-05-08'],
    ['Ships on February 29, 2024.','2024-02-29'],
    ['Fri, 09 Jan 2026 09:30:00 +0000','2026-01-09 09:30'],
    ['Scheduled for 01 SEP 2026 at 17:00','۲۰۲۶-۰۹-۰۱ ۱۷:۰۰']
  ])assert.equal((await dateRun(text,expected)).answer,expected)
})

test('dates remain whole facts and written months cannot justify standalone quantities',async()=>{
  for(const [text,expected] of [
    ['8 May 2026 and 9 August 2026','2026-08-08'],
    ['8 May 2026','5 boxes'],
    ['8 May 2026','8 June 2026'],
    ['29 February 2025','2025-02-29'],
    ['8 May 2026 at 09:30 or 11:15','2026-05-08 09:15']
  ])await assert.rejects(dateRun(text,expected),denied)
})
