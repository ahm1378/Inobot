import {test} from 'node:test'
import assert from 'node:assert/strict'
import {codeSpec,codeRun} from '../api/world-code.mjs'
import {createForge} from '../api/forge.mjs'
import {validateJob} from '../forge/execute.mjs'

const source='src/cart.mjs'
const checks='tests/cart.test.mjs'
const base={
  [source]:'export const total=xs=>0',
  [checks]:`import test from 'node:test'
import assert from 'node:assert/strict'
import {total} from '../src/cart.mjs'
test('empty',()=>assert.equal(total([]),0))
test('signed',()=>assert.equal(total([-2,6]),4))`,
  'tests/cases.json':'{"never_share":true}',
  'docs/usage.md':'See total(xs)'
}
const direct='export const total=xs=>xs.reduce((a,b)=>a+b,0)'
const alternate='export function total(xs){let n=0;for(const x of xs)n+=x;return n}'
const spec=codeSpec({files:base})
const answer=(text,name=source)=>({content:JSON.stringify({edits:[{name,text}]})})
const common={spec,goal:'Calculate the total of signed numbers.',parallel:false}
const label=job=>job.commands[0].split('\n')[0].split(' ').at(-1)
const runs=()=>({calls:[],jobs:[],updates:[]})
function outcome(job,ok=true,extra={},details=''){
  const data={state:ok?'pass':'fail',passed:ok?2:1,total:2,digest:'a'.repeat(64),complete:true,...extra}
  return {ok,tests:ok?1:0,files:ok?{...job.files}:{},log:'Command 1\n'+details+'\nWORLD_CODE '+JSON.stringify(data)+'\n'+(ok?'':'Exit 1\n'),...(!ok&&{error:'shell'})}
}
function setup({model,execute,...args}={}){
  const events=runs()
  return {events,options:{...common,
    async ask(messages,format){
      assert.ok(format.properties.edits||format.properties.text)
      events.calls.push(messages)
      return model?model(messages,events.calls.length):answer(direct)
    },
    async forge(job,signal){
      validateJob(job)
      events.jobs.push(job)
      if(label(job)==='base')return outcome(job,false,{},'signed test failed')
      return execute?execute(job,signal):outcome(job)
    },
    progress(text,lanes){events.updates.push({text,lanes})},...args}}
}
const badInput=e=>e.public&&[400,413].includes(e.status)
const failed=e=>e.public&&e.status===422

test('spec is serializable, detached and preserves blank sources and nested tests',()=>{
  const files={'src/bill.py':'','tests/test_bill.py':'import unittest','src/util.py':'x=0','tests/helper.py':'x=1'}
  const parsed=codeSpec({files})
  assert.deepEqual(parsed,JSON.parse(JSON.stringify(parsed)))
  assert.deepEqual(parsed.editable,['src/bill.py','src/util.py'])
  assert.deepEqual(parsed.tests,['tests/test_bill.py'])
  assert.equal(parsed.language,'python')
  files['src/bill.py']='mutated'
  assert.equal(parsed.files['src/bill.py'],'')
  assert.deepEqual(spec.editable,[source])
  assert.deepEqual(spec.tests,[checks])
})

test('spec rejects unsafe names, secret files, oversized, malformed or ambiguous projects',()=>{
  for(const name of ['../dir/a.js','-x.js','a b.js','src/CART.mjs','src/cart.mjs/b.js','constructor/x.js','test;exit.test.js','node_modules/abc.js','x.py','.a.js','src/x.ts','src/a.JS','src/a.js\n','__proto__/x.js']){
    assert.throws(()=>codeSpec({files:{...base,[name]:'x'}}),badInput,name)
  }
  for(const input of [null,{files:null},{files:base,commands:['test']},{files:{[source]:''}},{files:{[checks]:'test'}},
    {files:{...base,[checks]:' '}},{files:{...base,[source]:'x'.repeat(50000)}},{files:{...base,[source]:'password = "this_is_private"'}},
    {files:{...base,[source]:null}},{files:{...base,[source]:'\0'}},{files:{...base,'data.json':'\u202e'}}]){
    assert.throws(()=>codeSpec(input),badInput)
  }
})

test('same frozen tests are withheld and independently replayed, never substituted by the model',async()=>{
  const {events,options}=setup({parallel:true,prior:'alternate',model:(messages,n)=>answer(n===1?direct:alternate)})
  const result=await codeRun(options)
  assert.equal(result.method,'alternate')
  assert.equal(result.checks,2)
  assert.deepEqual(result.files,{...base,[source]:alternate})
  assert.deepEqual(result.lanes.map(l=>l.status),['passed','selected'])
  assert.equal(result.evidence.agreement,true)
  assert.equal(result.evidence.identicalCode,false)
  assert.deepEqual(result.evidence.changed,[source])
  assert.equal(result.evidence.replay,true)
  assert.equal(events.calls.length,2)
  assert.notDeepEqual(events.calls[0][0],events.calls[1][0])
  for(const messages of events.calls){
    const data=JSON.parse(messages[1].content)
    assert.deepEqual(data.files,{[source]:base[source],'docs/usage.md':base['docs/usage.md']})
    assert.match(data.diagnostics,/signed test failed/)
    assert.doesNotMatch(messages[1].content,/never_share|import assert/)
  }
  assert.equal(events.jobs.length,4)
  assert.equal(new Set(events.jobs.map(job=>job.files)).size,4)
  assert.deepEqual(events.jobs.map(label),['base','direct-1','alternate-1','alternate-replay'])
  assert.equal(new Set(events.jobs.map(job=>job.commands[0].split('\n').slice(1).join('\n'))).size,1)
  for(const job of events.jobs)assert.equal(job.files[checks],base[checks])
  assert.equal(events.updates[0].lanes[0].status,'pending')
  assert.equal(events.updates.at(-1).lanes[1].status,'selected')
  assert.deepEqual(spec.files,base)
  assert.doesNotMatch(JSON.stringify(result.evidence),/never_share|import assert|signed test failed/)
})

test('normal mode repairs a failing change once using its own bounded feedback',async()=>{
  const {events,options}=setup({
    model:(m,n)=>answer(n===1?alternate:direct),
    execute:job=>label(job)==='direct-1'?outcome(job,false,{},'z'.repeat(3900)+' actual=5 expected=6'):outcome(job)
  })
  const result=await codeRun(options)
  assert.equal(result.files[source],direct)
  const retry=JSON.parse(events.calls[1][1].content)
  assert.equal(retry.files[source],alternate)
  assert.match(retry.diagnostics,/expected=6/)
  assert.ok(retry.diagnostics.length<=2600)
  assert.deepEqual(events.jobs.map(label),['base','direct-1','direct-2','direct-replay'])
  assert.equal(result.lanes.length,1)
  assert.equal(result.evidence.agreement,false)
})

test('both failing paths have isolated feedback and four total requests',async()=>{
  const {events,options}=setup({parallel:true,
    model:(_,n)=>answer('export const total=()=>'+n),
    execute:job=>outcome(job,false,{},label(job)+' failure')
  })
  await assert.rejects(codeRun(options),failed)
  assert.equal(events.calls.length,4)
  for(let i=0;i<2;i++){
    const retry=JSON.parse(events.calls[2+i][1].content)
    assert.equal(retry.files[source],'export const total=()=>'+(1+i))
    assert.equal(retry.diagnostics,'Command 1\n'+['direct','alternate'][i]+'-1 failure\n\nExit 1')
  }
  assert.equal(events.jobs.length,5)
  assert.deepEqual(events.updates.at(-1).lanes.map(l=>l.status),['failed','failed'])
})

test('invalid edits cannot introduce paths, override tests, duplicate keys, request tools or exploit stale spec',async()=>{
  const tampered={...spec,editable:[checks],tests:[],language:'python'}
  for(const reply of [answer('x',checks),answer('x','tests/cases.json'),answer('x','../other'),answer('x','new.js'),
    answer(base[source]),answer(''),answer('password = "another_private_string"'),{...answer(direct),tool_calls:[{}]},
    {content:'{"edits":[],"edits":[{"name":"src/cart.mjs","text":"x"}]}'},
    {content:JSON.stringify({edits:[{name:source,text:'a'},{name:source,text:'b'}]})}]){
    const {events,options}=setup({spec:tampered,model:()=>reply})
    await assert.rejects(codeRun(options),failed)
    assert.equal(events.calls.length,2)
    assert.equal(events.jobs.length,1)
    assert.deepEqual(events.jobs[0].files,base)
  }
})

test('no charge for a green baseline, zero cases or skipped tests',async()=>{
  for(const data of [{},{state:'empty',total:0,passed:0},{state:'skip'}]){
    const {options,events}=setup({forge:async job=>outcome(job,!data.state,data)})
    await assert.rejects(codeRun(options),failed)
    assert.equal(events.calls.length,0)
  }
  for(const initial of [{ok:true,tests:1,files:base,log:'Command 1\n'},{ok:false,tests:0,files:{},log:'Command 1\n',error:'isolation'}]){
    const {options,events}=setup({forge:async()=>initial})
    await assert.rejects(codeRun(options),failed)
    assert.equal(events.calls.length,0)
  }
})

test('blank modules may fail to import initially, but disagreement on case identities stops selection',async()=>{
  const {events,options}=setup({parallel:true,spec:codeSpec({files:{...base,[source]:''}}),
    model:(_,n)=>answer(n===1?direct:alternate),
    forge:async job=>label(job)==='base'?{ok:false,error:'shell',tests:0,files:{},log:'ImportError: missing total\nExit 1'}:
      outcome(job,true,{digest:(label(job)==='direct-1'?'a':'b').repeat(64)})})
  await assert.rejects(codeRun(options),failed)
  assert.equal(events.calls.length,2)
  assert.deepEqual(events.updates.at(-1).lanes.map(l=>l.status),['conflict','conflict'])
})

test('a passing alternative avoids another paid round after invalid output',async()=>{
  const {events,options}=setup({parallel:true,prior:'direct',model:(_,n)=>n===1?{content:'bad'}:answer(alternate)})
  const result=await codeRun(options)
  assert.equal(events.calls.length,2)
  assert.equal(result.method,'alternate')
  assert.deepEqual(result.lanes.map(l=>l.status),['rejected','selected'])
  assert.equal(result.evidence.agreement,false)
})

test('missing, duplicate, inconsistent or empty attestations fail even on zero exit',async()=>{
  for(const mutate of [
    r=>r.log='Command 1\n',
    r=>r.log+=r.log,
    r=>r.tests=0,
    r=>r.files[checks]='',
    r=>r.files[source]='something else',
    r=>r.files['residue.txt']='x',
    r=>r.log=r.log.replace('"pass"','"skip"'),
    r=>r.log=r.log.replace('"passed":2','"passed":1'),
    r=>r.log=r.log.replaceAll(':2',':0'),
    r=>r.log=r.log.replace('a'.repeat(64),'b'.repeat(64))
  ]){
    const {options}=setup({model:(_,n)=>answer(n===1?direct:alternate),execute:job=>{
      const r=outcome(job)
      mutate(r)
      return r
    }})
    await assert.rejects(codeRun(options),failed)
  }
})

test('failed replay blocks delivery and can fall back to another clean solution',async()=>{
  for(const parallel of [true,false]){
    const {options,events}=setup({parallel,model:(_,n)=>answer(n===1?direct:alternate),
      execute:job=>outcome(job,label(job)!=='direct-replay')})
    if(parallel){
      const result=await codeRun(options)
      assert.equal(result.method,'alternate')
      assert.equal(result.files[source],alternate)
      assert.equal(result.evidence.agreement,false)
      assert.deepEqual(result.lanes.map(l=>l.status),['failed','selected'])
      assert.deepEqual(events.jobs.slice(-2).map(label),['direct-replay','alternate-replay'])
    }else await assert.rejects(codeRun(options),failed)
  }
})

test('cancellation, model errors, stale state and missing isolation stop the run',async()=>{
  const controller=new AbortController()
  const {options,events}=setup({signal:controller.signal,model:()=>{controller.abort();return answer(direct)}})
  await assert.rejects(codeRun(options),{name:'AbortError'})
  assert.equal(events.jobs.length,1)
  await assert.rejects(codeRun(setup({guard(){throw new Error('stale')}}).options),/stale/)
  await assert.rejects(codeRun(setup({model(){throw new Error('budget')}}).options),/budget/)
  await assert.rejects(codeRun(setup({forge:null}).options),{status:503})
})

const socket=process.env.WORLD_CODE_FORGE_SOCKET
const extra='world_extra.test.mjs'
const supplemental={content:JSON.stringify({text:`import test from 'node:test'
import assert from 'node:assert/strict'
import {total} from './src/cart.mjs'
test('one negative',()=>assert.equal(total([-3]),-3))`})}
const writer=(_,n)=>n===3?supplemental:answer(n===1?direct:alternate)

test('blind supplemental tests may break a tie but never ship or inflate verified user checks',async()=>{
  const {events,options}=setup({parallel:true,prior:'direct',probe:true,model:writer,
    execute:job=>label(job).startsWith('probe-')?outcome(job,label(job)==='probe-alternate',
      {total:1,passed:label(job)==='probe-direct'?0:1,digest:'c'.repeat(64)}):outcome(job)})
  const result=await codeRun(options)
  assert.equal(events.calls.length,3)
  const blind=JSON.parse(events.calls[2][1].content)
  assert.deepEqual(blind,{goal:common.goal,name:extra,original:{[source]:base[source]}})
  assert.equal(result.method,'alternate')
  assert.equal(result.evidence.probe.status,'tiebreak')
  assert.equal(result.evidence.probe.preferred,'alternate')
  assert.equal(result.evidence.probe.generated,true)
  assert.equal(result.evidence.probe.runs.length,2)
  assert.equal(result.checks,2)
  assert.deepEqual(result.files,{...base,[source]:alternate})
  const probes=events.jobs.filter(j=>label(j).startsWith('probe-'))
  assert.equal(probes.length,2)
  assert.equal(probes[0].files[extra],probes[1].files[extra])
  assert.equal(probes[0].files[checks],base[checks])
  assert.notEqual(probes[0].files[source],probes[1].files[source])
  assert.deepEqual(events.jobs.at(-1).files,result.files)
  assert.doesNotMatch(JSON.stringify(result),/one negative/)
})

test('inconclusive, interrupted, mismatched and malformed blind probes preserve normal ranking',async()=>{
  for(const [response,probeResult,status] of [
    [{content:'invalid'},null,'invalid'],
    [{content:JSON.stringify({text:'process.exit(0) // node:test assert'})},null,'invalid'],
    [supplemental,j=>outcome(j),'inconclusive'],
    [supplemental,j=>outcome(j,false,{state:'skip'}),'inconclusive'],
    [supplemental,j=>outcome(j,false,{digest:'b'.repeat(64)}),'inconclusive'],
    [supplemental,()=>{throw new Error('offline')},'inconclusive'],
    [null,null,'unavailable']
  ]){
    const {events,options}=setup({parallel:true,prior:'direct',probe:true,model:(m,n)=>{
      if(n!==3)return writer(m,n)
      if(!response)throw Object.assign(new Error('budget'),{status:429})
      return response
    },execute:job=>label(job)==='probe-direct'?probeResult(job):outcome(job)})
    const result=await codeRun(options)
    assert.equal(result.method,'direct')
    assert.equal(result.evidence.probe.status,status)
    assert.equal(events.calls.length,3)
    assert.deepEqual(result.files,{...base,[source]:direct})
  }
})

test('no probe for one method, identical solutions or a four-call repair',async()=>{
  for(const scenario of [
    {parallel:false,calls:1},
    {parallel:true,calls:2},
    {parallel:true,calls:4,model:(_,n)=>n<=2?{content:'bad'}:answer(n===3?direct:alternate)}
  ]){
    const {events,options}=setup({probe:true,...scenario})
    const result=await codeRun(options)
    assert.equal(result.evidence.probe,undefined)
    assert.equal(events.calls.length,scenario.calls)
  }
})

test('Forge runs independent Node and Python projects and rejects skipped/empty test files',{skip:!socket},async()=>{
  const forge=createForge(socket)
  const signal=AbortSignal.timeout(150000)
  const node=await codeRun({...common,forge,signal,parallel:true,ask:async m=>answer(m[0].content.includes('control flow')?direct:alternate)})
  assert.equal(node.checks,2)
  assert.equal(node.evidence.agreement,true)
  const tiebreak=await codeRun({...common,forge,signal,parallel:true,probe:true,ask:async(m,f)=>f.properties.text?
    supplemental:answer(m[0].content.includes('control flow')?'export const total=xs=>Math.max(0,xs.reduce((a,b)=>a+b,0))':alternate)})
  assert.equal(tiebreak.evidence.probe.status,'tiebreak')
  assert.equal(tiebreak.method,'alternate')
  assert.equal(tiebreak.checks,2)
  const files={'src/cart.py':'','tests/test_cart.py':`import unittest
from src.cart import total
class Cart(unittest.TestCase):
    def test_empty(self):
        self.assertEqual(total([]),0)
    def test_signed(self):
        self.assertEqual(total([-2,6]),4)`}
  const python=await codeRun({...common,spec:codeSpec({files}),forge,signal,ask:async()=>answer('def total(xs): return sum(xs)','src/cart.py')})
  assert.equal(python.checks,2)
  assert.ok(python.evidence.replay)
  for(const code of ["import test from 'node:test';test.skip('skipped',()=>{})","void 0"]){
    await assert.rejects(codeRun({...common,spec:codeSpec({files:{...base,[checks]:code}}),forge,signal,ask:async()=>answer(direct)}),failed)
  }
})
