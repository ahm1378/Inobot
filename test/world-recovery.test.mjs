import {test} from 'node:test'
import assert from 'node:assert/strict'
import {codeSpec,codeRun} from '../api/world-code.mjs'
import {interfaces,independentSuite,reconcile,arbitrate,differential,expandChallenge} from '../api/world-verify.mjs'
import {createForge} from '../api/forge.mjs'

const original='def floor0(x): return abs(x) # do_not_share'
const right='def floor0(x): return max(x,0)'
const source='rule.py'
const files={[source]:original,'test_rule.py':'import unittest\nfrom rule import floor0\nclass Test(unittest.TestCase):\n def test_floor(self): self.assertEqual(floor0(2),2)'}
const spec=codeSpec({files})
const goal='Return x if positive, otherwise 0.'
const inputs=[-3,-2,0,1,2,3].map(x=>[x])
const expected=a=>Math.max(0,a)
const answer=x=>({content:JSON.stringify(x)})
const edit=text=>answer({edits:[{name:source,text}]})
const matrix={file:source,fn:'floor0',program:'def solve(x): return max(x,0)',inputs}
const distinctRecount='def solve(x): return x if x>0 else 0'
const plan={file:source,fn:'floor0',preserve:false,cases:inputs.map(([x])=>({args:[x],expected:expected(x)}))}
const active=()=>{}
function fixture({good=false,contested=false,missing=false,malformed=false,flaky=false,retry=false,remembered,abort=false,lostRecount=false,delayed=false,repairReserve=false}={}){
  const calls=[],reports=[],checks=[],controller=new AbortController()
  const run=()=>codeRun({spec:{files:{...files,...(good?{[source]:right}:{})}},goal,signal:controller.signal,remembered,repairReserve,
    recover:v=>reports.push(v),verify:v=>checks.push(v),adaptive:{complex:true,expert:true,select(){}},
    ask:async(messages,format,strong)=>{
      const {original:signatures,source:underTest,round,files:proposal}=JSON.parse(messages[1].content)
      calls.push({strong,round})
      if(delayed&&[2,4].includes(calls.length))return answer({})
      if(underTest)return answer({inputs})
      if(signatures){
        assert.deepEqual(signatures,{[source]:'floor0(x)'})
        if(malformed)return answer({})
        if(format.properties.program&&!format.properties.file)return answer(lostRecount?{}:{program:distinctRecount})
        if(format.properties.program&&!format.properties.inputs)return answer({file:source,fn:'floor0',program:matrix.program})
        return answer({...matrix,inputs:[...inputs,[7]]})
      }
      if(round===1){
        assert.deepEqual(proposal,{[source]:'floor0(x)'})
        if(abort)controller.abort()
        return retry||contested?answer({}):edit(right)
      }
      return round===3&&retry?answer({}):edit(right)
    },
    forge:async job=>{
      const {files}=job
      const cmd=job.commands[0].split('\n')[0]
      const reply=log=>({ok:true,tests:1,files,log})
      if(cmd.startsWith('# world-code'))return reply('WORLD_CODE '+JSON.stringify({state:'pass',passed:1,total:1,complete:true,digest:'c'.repeat(64)}))
      if(files['vectors.json']){
        assert.deepEqual(Object.keys(files).sort(),['entry.json','reference.py','vectors.json'])
        const rows=JSON.parse(files['vectors.json']).map(([x])=>({args:[x],expected:contested&&!cmd.includes('recount')&&x===-3?7:expected(x)}))
        return reply('WORLD_CASES '+JSON.stringify(rows))
      }
      if(missing)return {ok:false,files:{},tests:0,log:'ValueError: input changed',error:'shell'}
      if(flaky&&cmd.endsWith('replay'))return reply('WORLD_VALUES []')
      assert.equal(files['test_rule.py'],undefined)
      const data=JSON.parse(files['world_inputs.json'])
      assert.ok(!('expected' in data))
      return reply('WORLD_VALUES '+JSON.stringify(data.inputs.map(([x])=>files[source]===right?expected(x):Math.abs(x))))
    }})
  return {calls,reports,checks,run}
}

test('a solver corrects a passing baseline with a blind witness and a clean replay',async()=>{
  const f=fixture(),r=await f.run()
  assert.equal(r.files[source],right)
  assert.equal(r.method,'reference')
  assert.equal(f.reports[0].reason,'disagreement')
  assert.ok(f.reports.at(-1).success)
  assert.equal(r.evidence.verification.attempts.at(-1).replay,true)
  assert.equal(f.calls.filter(c=>c.strong).length,1)
})
test('a second calculation can clear a disputed expectation without changing valid source',async()=>{
  const f=fixture({good:true,contested:true}),r=await f.run()
  assert.equal(r.files[source],right)
  assert.equal(r.evidence.verification.revised,true)
  assert.equal(r.evidence.verification.attempts[0].failed,1)
  assert.equal(r.evidence.verification.attempts.at(-1).failed,0)
  assert.equal(r.method,'direct')
})
test('a failed revision keeps the last passing source for another bounded attempt',async()=>{
  const f=fixture({retry:true}),r=await f.run()
  assert.equal(r.files[source],right)
  assert.deepEqual(f.calls.slice(-2).map(x=>x.round),[3,4])
  assert.equal(f.calls.filter(c=>c.strong).length,1)
  assert.ok(f.calls.length<=7)
})
test('only new approvals reserve two additional repairs after a successful independent recalculation',async()=>{
  const old=fixture({retry:true,delayed:true})
  await assert.rejects(old.run(),{status:422})
  assert.equal(old.calls.length,7)
  const f=fixture({retry:true,delayed:true,repairReserve:true})
  const r=await f.run()
  assert.equal(r.files[source],right)
  assert.ok(r.evidence.verification.recounted)
  assert.ok(f.calls.length>7&&f.calls.length<=9)
  assert.equal(f.calls.filter(c=>c.strong).length,1)
  assert.deepEqual(f.calls.slice(-2).map(c=>c.round),[3,4])
})
test('a failed recalculation cannot invalidate a passing solution or authorize a guess-based edit',async()=>{
  const f=fixture({good:true,contested:true,lostRecount:true})
  await assert.rejects(f.run(),{status:422})
  assert.equal(f.checks.at(-1).status,'conflict')
  assert.equal(f.calls.some(c=>c.round>=3),false)
  assert.equal(f.reports.some(r=>r.success),false)
})
test('a blind second challenge breaks agreement between correlated implementations',async()=>{
  const trace=[],early=Array.from({length:12},(_,i)=>[i-6]),late=Array.from({length:8},(_,i)=>[20+i])
  const result=await codeRun({spec,goal:'Implement floor0(x). Preserve inputs. '+goal,
    signal:AbortSignal.timeout(2000),verify(){},recover(){},repairReserve:true,
    adaptive:{complex:true,expert:true,select(){}},
    ask:async(messages,format,strong)=>{
      trace.push({strong})
      const request=JSON.parse(messages[1].content),props=format.properties
      if(props.edits){
        if(request.round>1)return edit(right)
        const expr=request.files[source]==='floor0(x)'?'max(0,min(12,x))':'min(max(0,x),9)'
        return edit('def floor0(x): return '+expr)
      }
      if(props.inputs){
        const blind=request.source[source]==='floor0(x)'
        if(blind)assert.deepEqual(request.source,{[source]:'floor0(x)'})
        return answer({file:source,fn:'floor0',inputs:blind?late:early})
      }
      return answer({...(props.file?{file:source,fn:'floor0'}:{}),program:props.file?matrix.program:distinctRecount})
    },
    forge:async({files,commands})=>{
      const reply=log=>({ok:true,tests:1,files,log})
      if(files['vectors.json']){
        const args=JSON.parse(files['vectors.json'])
        assert.deepEqual(args,[...early,...late])
        return reply('WORLD_CASES '+JSON.stringify(args.map(([x])=>({args:[x],expected:expected(x)}))))
      }
      if(files['world_inputs.json']){
        const data=JSON.parse(files['world_inputs.json'])
        assert.equal(data.preserve,true)
        return reply('WORLD_VALUES '+JSON.stringify(data.inputs.map(([x])=>files[source]===right?expected(x):Math.min(files[source].includes('12')?12:9,expected(x)))))
      }
      const base=commands[0].startsWith('# world-code base')
      return {...reply('WORLD_CODE '+JSON.stringify({state:base?'fail':'pass',passed:+!base,total:1,complete:true,digest:'c'.repeat(64)})),
        ...(base?{ok:false,error:'shell'}:{})}
    }})
  assert.equal(result.files[source],right)
  assert.equal(result.evidence.verification.stress,8)
  assert.equal(result.evidence.verification.differential,false)
  assert.equal(result.evidence.recovery.reason,'disagreement')
  assert.deepEqual(result.plan.cases.map(c=>c.args),[...early,...late])
  assert.equal(trace.filter(c=>c.strong).length,1)
  assert.ok(trace.length<=9)
})
test('a failed scorer cannot trade a targeted counterexample for unrelated easy tests',async()=>{
  for(const rescue of [false,true]){
    const calls=[]
    const run=()=>codeRun({spec,goal:'floor0 '+goal,signal:AbortSignal.timeout(2000),verify(){},recover(){},
      adaptive:{complex:true,expert:true,select(){}},
      ask:async(messages,format,strong)=>{
        const keys=format.properties
        calls.push({keys,strong})
        if(keys.inputs)return answer({file:source,fn:'floor0',inputs})
        if(keys.edits)return edit(right)
        if(keys.cases)return answer({file:source,fn:'floor0',cases:[0,1,2,3,4].map(x=>({args:[x],expected:x}))})
        if(!keys.file&&rescue)return answer({program:matrix.program})
        return answer({})
      },
      forge:async job=>{
        const files=job.files,reply=log=>({ok:true,tests:1,files,log})
        if(files['vectors.json']){
          assert.deepEqual(JSON.parse(files['vectors.json']),inputs)
          return reply('WORLD_CASES '+JSON.stringify(plan.cases))
        }
        if(files['world_inputs.json']){
          const args=JSON.parse(files['world_inputs.json']).inputs
          return reply('WORLD_VALUES '+JSON.stringify(args.map(([x])=>files[source]===right?expected(x):Math.abs(x))))
        }
        return reply('WORLD_CODE '+JSON.stringify({state:'pass',passed:1,total:1,complete:true,digest:'c'.repeat(64)}))
      }})
    if(rescue)assert.equal((await run()).files[source],right)
    else await assert.rejects(run(),{status:422})
    assert.ok(!calls.some(c=>c.keys.cases))
    assert.equal(calls.filter(c=>c.strong).length,1)
  }
})
test('mutation, missing evidence, unstable output and cancellation never count as recovery',async()=>{
  for(const options of [{missing:true},{malformed:true},{flaky:true},{abort:true}]){
    const f=fixture(options)
    await assert.rejects(f.run(),options.abort?{name:'AbortError'}:{status:422})
    assert.ok(!f.reports.some(r=>r.success))
    assert.ok(f.calls.length<=7)
  }
})
test('memory stays frozen and avoids new requests on the previously accepted tree',async()=>{
  const f=fixture({good:true,remembered:structuredClone(plan)})
  const r=await f.run()
  assert.deepEqual(r.plan,plan)
  assert.equal(f.calls.length,0)
})
test('the referee cannot delete, reorder or flip supported expectations, nor resolve a tie by guessing',()=>{
  const values=plan.cases.map(c=>c.expected)
  const next=structuredClone(plan)
  next.cases[0].expected=5
  const wrong=[5,...values.slice(1)]
  assert.equal(reconcile(plan,next,[values,wrong]),undefined)
  assert.equal(reconcile(plan,next,[[42,...values.slice(1)]]),undefined)
  assert.equal(reconcile(plan,{...plan,cases:plan.cases.slice(0,-1)},[values]),undefined)
  assert.equal(reconcile(plan,{...plan,cases:[...plan.cases].reverse()},[values]),undefined)
  assert.deepEqual(reconcile(plan,next,[wrong]),next)
})
test('one-line and multiline public declarations do not leak implementation details',()=>{
  const js=codeSpec({files:{'rate.mjs':'export function rate(rows, n = 2){ return rows.map(x=>Math.max(x,n)) }','rate.test.mjs':'// sample'}})
  assert.deepEqual(interfaces(js).files,{'rate.mjs':'rate(rows, n)'})
  assert.equal(interfaces(spec).files[source],'floor0(x)')
})
test('a split requires independent computations and corroboration before an expectation can change',()=>{
  const views=[plan.cases.map(c=>c.expected)]
  const next=structuredClone(plan)
  next.cases[0].expected=4
  const voteA={...next,generator:'a'},voteB={...next,generator:'b'}
  assert.equal(arbitrate(plan,voteA,voteA,views),undefined)
  assert.equal(arbitrate(plan,voteA,voteB,views),undefined)
  views.push(next.cases.map(c=>c.expected))
  assert.deepEqual(arbitrate(plan,voteA,voteB,views),next)
})
const socket=process.env.WORLD_CODE_FORGE_SOCKET
test('Forge runs independent reference twice and applies the same frozen checks to the replacement',{skip:!socket},async()=>{
  const signal=AbortSignal.timeout(90000)
  const forge=job=>createForge(socket)(job,signal)
  const computed=await independentSuite({spec:interfaces(spec),goal,active,forge,extra:[[-99]],ask:async()=>answer(matrix)})
  assert.deepEqual(computed.cases[0],{args:[-99],expected:0})
  const withName=name=>independentSuite({spec:interfaces(spec),goal,active,forge,extra:[[-99]],
    ask:async()=>answer({...matrix,program:matrix.program.replace('def solve(', 'def '+name+'(')})})
  assert.deepEqual((await withName('floor0')).cases,computed.cases)
  assert.equal(await withName('other'),undefined)
  const entry=await expandChallenge({spec,files,active,forge,goal,ask:async()=>answer({
    file:source,fn:'floor0',program:'def cases():\n    for i in range(-10,10): yield [i]'})})
  assert.equal(entry.inputs.length,20)
  const opts={spec:interfaces(spec),goal:'floor0 '+goal,active,forge,entry}
  const fixed={...files,[source]:right}
  const other={...files,[source]:'def floor0(x): return x if x>0 else 0'}
  assert.equal((await differential({...opts,trees:[files,fixed]})).reason,'disagreement')
  assert.equal((await differential({...opts,trees:[fixed,other]})).plan.cases.length,20)
  assert.equal(await differential({...opts,trees:[fixed,fixed]}),undefined)
  const run=await codeRun({spec,goal,forge,signal,recover(){},verify(){},adaptive:{complex:true,expert:true,select(){}},
    ask:async (messages,format)=>{
      const options=format.properties
      if(options.edits)return edit(right)
      if(options.program)return answer({file:source,fn:'floor0',program:matrix.program})
      return answer({inputs})
    }})
  assert.equal(run.files[source],right)
  assert.equal(run.evidence.recovery.success,true)
})

test('Forge can restore the first green solution after two flawed calculations and an actual tiebreaker',{skip:!socket},async()=>{
  const signal=AbortSignal.timeout(90000)
  const forge=job=>createForge(socket)(job,signal)
  const args=Array.from({length:12},(_,i)=>[i-6])
  const configs={files:{...files,'test_rule.py':files['test_rule.py']+'\n def test_floor_negative(self): self.assertEqual(floor0(-1),0)'}}
  const requests=[]
  const result=await codeRun({spec:codeSpec(configs),goal:'Implement floor0(x). Preserve inputs. '+goal,
    forge,signal,verify(){},recover(){},repairReserve:true,adaptive:{complex:true,expert:true,select(){}},
    ask:async(messages,format,strong)=>{
      requests.push(strong)
      const request=JSON.parse(messages[1].content),props=format.properties
      if(props.edits)return edit(request.files[source]==='floor0(x)'?'def floor0(x): return min(4,max(0,x))':right)
      if(props.inputs)return answer({file:source,fn:'floor0',inputs:args})
      if(props.answers){
        assert.deepEqual(request.calls,[[5]])
        return answer({answers:[5]})
      }
      if(props.file)return answer({file:source,fn:'floor0',program:'def solve(x): return min(4,abs(x))'})
      if(!request.disputed)return answer({program:'def solve(x): return min(4,max(x,0))'})
      assert.deepEqual(request.disputed,[[5]])
      assert.deepEqual(request.original,{[source]:'floor0(x)'})
      return answer({program:distinctRecount})
    }})
  assert.equal(result.method,'direct')
  assert.equal(result.files[source],right)
  assert.equal(result.evidence.verification.traced,1)
  assert.equal(result.evidence.verification.reselected,true)
  assert.equal(result.evidence.verification.attempts.at(-1).replay,true)
  assert.equal(requests.filter(Boolean).length,1)
  assert.equal(requests.length,7)
})

test('a green original goes straight to the blind computation, with no second speculative edit',async()=>{
  const domain=Array.from({length:12},(_,i)=>[i-6])
  const more=Array.from({length:7},(_,i)=>[i+10])
  const goal='Implement floor0(x). Return x if positive, otherwise 0.'
  const asked=[]
  await assert.rejects(codeRun({spec,goal,verify(){},recover(){},signal:AbortSignal.timeout(3000),
    adaptive:{complex:true,expert:true,select(){}},
    ask:async(messages,format,strong)=>{
      const request=JSON.parse(messages[1].content)
      asked.push(strong)
      assert.ok(!format.properties.edits)
      if(format.properties.inputs)return answer({file:source,fn:'floor0',inputs:request.source[source]==='floor0(x)'?more:domain})
      // Every separate computation is unusable.
      return answer({})
    },
    forge:async({files})=>{
      const reply=log=>({ok:true,tests:1,files,log})
      if(files['world_inputs.json']){
        const {inputs}=JSON.parse(files['world_inputs.json'])
        return reply('WORLD_VALUES '+JSON.stringify(inputs.map(([x])=>Math.abs(x))))
      }
      return reply('WORLD_CODE '+JSON.stringify({state:'pass',passed:1,total:1,complete:true,digest:'c'.repeat(64)}))
    }}),{status:422})
  assert.ok(asked.filter(Boolean).length<=1)
  assert.ok(asked.length<=7)
})
