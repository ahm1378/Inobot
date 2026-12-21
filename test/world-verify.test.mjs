import {test} from 'node:test'
import assert from 'node:assert/strict'
import {createForge} from '../api/forge.mjs'
import {codeRun,codeSpec} from '../api/world-code.mjs'
import {makeSuite,observe,adjudicate,corroborate} from '../api/world-verify.mjs'
const source='price.py',goal='Return the positive part of x, including fractional numbers.'
const python={[source]:'def price(x):return 0','test_price.py':'import unittest\nfrom price import price\nclass Test(unittest.TestCase):\n def test_positive(self): self.assertEqual(price(3),3)\n'}
const spec=codeSpec({files:python})
const answer=o=>({content:JSON.stringify(o)})
const edit=text=>answer({edits:[{name:source,text}]})
const wrong='def price(x): return abs(x)',right='def price(x): return max(x,0)'
const plan={file:source,fn:'price',cases:[-5,-2,0,1,7,0.5].map(x=>({args:[x],expected:Math.max(x,0)}))}
const program='def solve(x): return max(x,0)\ndef cases():\n    for i in range(-9,10): yield sample(i)'
const generated={file:source,fn:'price',program}
const active=()=>{}
function runFixture({base=false,correct=false,replayBad=false,malformed=false,contest=false,complex=false,other=false,repeat=false,shrunk=false}={}){
  const events=[],checks=[],requests=[]
  const files={...python,...(base?{[source]:wrong}:{})}
  const run=()=>codeRun({spec:{files},goal,verify:v=>checks.push(v),adaptive:{complex,expert:true,select(){}},
    ask:async(messages,format,strong)=>{
      const input=JSON.parse(messages[1].content)
      requests.push({input,strong})
      if(input.original){
        assert.deepEqual(input.original,{[source]:files[source]})
        assert.ok(!input.diagnostics&&!input.candidates)
        if(input.calls)return answer({answers:input.calls.map(([x])=>Math.max(0,x))})
        return malformed?answer({...plan,cases:Array(8).fill(plan.cases[0])}):answer(contest?{...plan,cases:plan.cases.map((c,i)=>!i?{...c,expected:5}:c)}:plan)
      }
      if(input.round===3)return edit(repeat?wrong:right)
      return edit(correct||other&&requests.length===3?right:wrong)
    },
    forge:async job=>{
      const cmd=job.commands[0].split('\n')[0]
      events.push(cmd)
      const {files}=job
      if(cmd.startsWith('# world-verify')){
        const {inputs}=JSON.parse(files['world_inputs.json'])
        assert.equal(files['test_price.py'],undefined)
        assert.ok(!job.commands[0].includes('expected'))
        assert.ok(!files['world_inputs.json'].includes('expected'))
        const values=inputs.map(([x])=>files[source]===wrong?Math.abs(x):Math.max(0,x))
        if(replayBad&&cmd.endsWith('replay'))values[0]=23
        return {ok:true,tests:1,files,log:'WORLD_VALUES '+JSON.stringify(values)}
      }
      const ok=files[source]!==python[source]
      const summary={state:ok?'pass':'fail',passed:ok?1:0,total:1,complete:true,digest:'a'.repeat(64)}
      if(shrunk&&!ok)return {ok:false,tests:0,files:{},error:'shell',log:'SyntaxError'}
      if(shrunk&&files[source]===wrong)Object.assign(summary,{total:8,passed:8,digest:'b'.repeat(64)})
      return {ok,tests:ok?1:0,files:ok?files:{},error:ok?undefined:'shell',log:'WORLD_CODE '+JSON.stringify(summary)}
    }})
  return {run,events,checks,requests}
}

test('even a lone green candidate or already green original is challenged and repaired',async()=>{
  for(const base of [false,true]){
    const f=runFixture({base}),result=await f.run()
    assert.equal(result.files[source],right)
    assert.equal(result.checks,1)
    assert.deepEqual(f.checks.at(-1),{status:'repaired',tested:6,failed:0})
    assert.equal(result.evidence.verification.attempts[0].failed,2)
    assert.equal(f.requests.at(-1).strong,true)
    assert.ok(!f.requests.at(-1).input.diagnostics.includes('0.5'))
    assert.ok(f.events.includes('# world-verify replay'))
  }
})
test('converging wrong candidates still require a real repair after the blind check',async()=>{
  const f=runFixture({complex:true})
  const result=await f.run()
  assert.equal(result.files[source],right)
  assert.equal(f.requests.length,4)
  assert.equal(f.requests.filter(r=>r.strong).length,1)
  const bad=runFixture({complex:true,repeat:true})
  await assert.rejects(bad.run(),{status:422})
  assert.equal(bad.checks.at(-1).status,'conflict')
})
test('a disputed solution cannot shrink the passing test set after an incomplete baseline',async()=>{
  const f=runFixture({shrunk:true})
  await assert.rejects(f.run(),{status:422})
  assert.equal(f.checks.at(-1).status,'inconclusive')
})
test('a complex job with independent agreement skips the extra solution',async()=>{
  const f=runFixture({complex:true,correct:true})
  const r=await f.run()
  assert.equal(r.files[source],right)
  assert.equal(f.requests.length,2)
  assert.equal(f.requests.filter(t=>t.strong).length,0)
})
test('independent agreement overturns one bad proposed result without editing correct code',async()=>{
  const f=runFixture({correct:true,contest:true}),result=await f.run()
  assert.equal(result.evidence.verification.revised,true)
  const {attempts,initial,digest}=result.evidence.verification
  assert.notEqual(initial,digest)
  assert.equal(attempts[0].suite,initial)
  assert.equal(attempts.at(-1).suite,digest)
  assert.equal(attempts.at(-1).replay,true)
  assert.equal(attempts.at(-1).failed,0)
  assert.equal(result.files[source],right)
  assert.equal(f.checks.at(-1).status,'verified')
  assert.equal(f.requests.length,3)
})
test('a different passing answer wins over a hidden failure, not by preference',async()=>{
  const f=runFixture({complex:true,other:true}),result=await f.run()
  assert.equal(result.method,'reference')
  assert.equal(f.checks.at(-1).status,'verified')
  assert.equal(result.evidence.verification.conflicts,1)
  assert.equal(f.requests.length,3)
})
test('empty diversity, lost evidence and flaky replays cannot claim success',async()=>{
  for(const o of [{malformed:true},{correct:true,replayBad:true}]){
    const f=runFixture(o)
    await assert.rejects(f.run(),{status:422})
    assert.equal(f.checks.at(-1).status,'inconclusive')
  }
})
test('rejects unauthorized targets, conflicting expectations, tampering and malformed validation',async()=>{
  const task={goal,spec,active,forge:()=>assert.fail('never execute')}
  for(const value of [{...plan,file:'test_price.py'},{...plan,fn:'__dict__'},{...plan,cases:[...plan.cases,{args:[-5],expected:4}]},
    {...plan,program},{...generated,program:'import os'}]){
    assert.equal(await makeSuite({...task,ask:async()=>answer(value)}),undefined)
  }
  for(const log of ['WORLD_VALUES [1]','WORLD_VALUES [1,2,3,4,5,6]\nWORLD_VALUES [1,2,3,4,5,6]']){
    assert.equal(await observe({...task,plan,files:python,forge:async job=>({ok:true,files:job.files,tests:1,log})}),undefined)
  }
  assert.equal(await adjudicate({...task,plan,observations:[[1,2,0,1,7,0.5]],ask:async()=>answer({answers:[42,42]})}),undefined)
})

test('a disputed expectation is revised only with support from a separate implementation and an independent witness',()=>{
  const expected=plan.cases.map(c=>c.expected)
  const changed=[32,...expected.slice(1)]
  assert.deepEqual(corroborate(plan,[changed],changed).cases[0].expected,32)
  assert.deepEqual(corroborate(plan,[expected,changed],changed),plan)
  assert.deepEqual(corroborate(plan,[changed],[91,...changed.slice(1)]),plan)
  assert.equal(corroborate(plan,[changed],[]),undefined)
})

test('an unusable blind program triggers a literal-only request, with no transfer of the earlier response',async()=>{
  const {run,requests}=runFixture({malformed:true})
  await assert.rejects(run(),{status:422})
  assert.equal(requests.length,3)
  assert.deepEqual(requests[1].input,requests[2].input)
})

const path=process.env.WORLD_CODE_FORGE_SOCKET
test('Forge runs independent reference, checks both languages, then repairs a green-but-wrong solution',{skip:!path},async()=>{
  const signal=AbortSignal.timeout(90000)
  const forge=job=>createForge(path)(job,signal)
  const checks=[]
  const result=await codeRun({spec,goal,forge,signal,verify:s=>checks.push(s),adaptive:{complex:false,select(){}},
    ask:async messages=>{
      const input=JSON.parse(messages[1].content)
      return input.original?answer(generated):edit(input.round===3?right:wrong)
    }})
  assert.equal(result.files[source],right)
  assert.deepEqual(checks.at(-1),{status:'repaired',tested:19,failed:0})
  const files={'rate.mjs':'export function rate(x) {return Math.max(x,0)}','rate.test.mjs':'// sample'}
  const values=await observe({spec:codeSpec({files}),files,plan:{...plan,file:'rate.mjs',fn:'rate'},forge,active})
  assert.deepEqual(values,plan.cases.map(c=>c.expected))
  for(const body of ['export default function total(x){return x}', 'export default Object.create({rate:x=>x})']){
    const changed={...files,'rate.mjs':body}
    assert.equal(await observe({spec:codeSpec({files:changed}),files:changed,plan:{...plan,file:'rate.mjs',fn:'rate'},forge,active}),undefined)
  }
  const wrapped=await makeSuite({spec,goal,forge,active,ask:async()=>answer({...generated,program:
    'def solve(rows): return rows.pop()[0]\ndef cases():\n    for i in range(10): yield sample([[i]])'})})
  assert.deepEqual(wrapped.cases[2],{args:[[[2]]],expected:2})
  for(const [name,text] of [['rate.mjs','export function rate(xs) { const result=xs[0];xs.push(0);return result }'],
    ['rate.py','def rate(xs):\n  xs.append(0)\n  return xs[0]']]){
    const source={[name]:text,[name.endsWith('.py')?'test_rate.py':'rate.test.mjs']:'pass'}
    const task={file:name,fn:'rate',preserve:true,cases:plan.cases.map(c=>({...c,args:[c.args]}))}
    assert.equal(await observe({spec:codeSpec({files:source}),files:source,plan:task,forge,active}),undefined)
  }
})
