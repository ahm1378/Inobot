import test from 'node:test'
import assert from 'node:assert/strict'
import {codeRun} from '../api/world-code.mjs'

const file='amount.py',fn='twice'
const start='def twice(n): return -200 # initial_source'
const green='def twice(n): return 2*n # confidential_candidate'
const spec={files:{[file]:start,'test_amount.py':`import unittest
from amount import twice
class TestAmount(unittest.TestCase):
    def test_negative(self):
        self.assertEqual(twice(-81311), -162622)
    def test_positive(self):
        self.assertEqual(twice(91822), 183644)
`}}
const goal='Implement twice(n). Return twice the input integer. Preserve inputs.'
const controls=[[-81311],[91822]]
const vectors=Array.from({length:16},(_,i)=>[i+20634])
const reply=v=>({content:JSON.stringify(v)})

// Repeat the first implementation verbatim so agreement cannot prove the result.
// The judge gets the contract and signature. Only Forge sees numeric examples.
function harness(mode){
  const quorum=mode.startsWith('quorum')
  const calls=[],checks=[],judges=[],calibrations=[],runs=[]
  async function ask(messages,format,strong=false,deliberate=false){
    const body=JSON.parse(messages[1].content),props=format.properties,system=messages[0].content
    const number=calls.push({body,strong,deliberate,system})
    if(quorum&&props.edits&&number>=8){
      const a='def twice(n): return n+n'
      const b='def twice(n): return sum([n,n])'
      return reply({edits:[{name:file,text:number===8?a:mode==='quorum-clone'?a+' # renamed':b}]})
    }
    if(props.edits)return reply({edits:number===2?[]:[{name:file,text:green}]})
    if(system.includes('def cases()'))return reply({file,fn,program:'def cases():\n    for i in range(16): yield [i+20634]'})
    if(system.includes('def valid('))return reply({program:'def valid(n): return True'})
    if(props.inputs&&!props.program)return reply({file,fn,inputs:vectors.map(([n])=>[n+100])})
    judges.push({number,system,body,strong})
    if(mode==='malformed'||quorum)return reply({})
    const program=(mode==='recover'&&number===9)||mode==='deferred'?'def solve(n): return n+n':
      'def solve(n):\n    prior_guess=n+'+(700000+number)+'\n    return prior_guess'
    return reply(props.file?{file,fn,program}:{program})
  }
  async function forge({commands,files}){
    const label=commands[0].split('\n')[0]
    runs.push(label)
    const emit=(key,data)=>({files,ok:true,tests:1,log:key+' '+JSON.stringify(data)})
    if(label.startsWith('# world-code ')){
      const failed=files[file]===start
      const result=emit('WORLD_CODE',{state:failed?'fail':'pass',total:2,passed:failed?0:2,complete:true,digest:'c'.repeat(64)})
      return failed?{...result,ok:false,error:'shell',log:'baseline_diagnostic\n'+result.log}:result
    }
    if(files['vectors.py'])return emit('WORLD_INPUTS',vectors)
    if(files['draft.json'])return emit('WORLD_DOMAIN',JSON.parse(files['draft.json']).map(()=>true))
    if(files['vectors.json']){
      const rows=JSON.parse(files['vectors.json'])
      if(label.endsWith('controls'))calibrations.push(rows)
      const guess=Object.values(files).join('\n').match(/prior_guess=n\+(\d+)/)
      return emit('WORLD_CASES',rows.map(([n])=>({args:[n],expected:guess?n+Number(guess[1]):n+n})))
    }
    const wrong=mode==='quorum-split'&&files[file].includes('sum(')
    return emit('WORLD_VALUES',JSON.parse(files['world_inputs.json']).inputs.map(([n],i)=>n*2+Number(wrong&&i===12)))
  }
  const run=()=>codeRun({spec,goal,parallel:true,signal:new AbortController().signal,ask,forge,
    adaptive:{complex:true,expert:true,select(){}},recover(){},verify:data=>checks.push(data),selective(){},
    conflictReserve:true,crosscheck:true,economy:true,calibrate:true,earlyRepair:true,trust:true,resolve:quorum||mode==='deferred',quorum})
  return {run,calls,checks,judges,calibrations,runs}
}
test('v13 missing checker can be replaced only by two distinct full independent runs',async()=>{
  const {run,calls}=harness('quorum')
  const {files,evidence,plan}=await run()
  assert.equal(files[file],green)
  assert.equal(evidence.verification.witnesses,2)
  assert.equal(evidence.replay,true)
  assert.equal(plan.cases.length,32)
  assert.equal(calls.length,9)
  for(const [i,{body,strong,deliberate,system}] of calls.slice(7).entries()){
    assert.equal(strong||deliberate,false)
    assert.ok(system.includes('Independent corroboration '+(i?'B':'A')+'.'))
    assert.deepEqual(body.files,{[file]:'twice(n)'})
    assert.equal(body.diagnostics,'')
    assert.doesNotMatch(JSON.stringify({body,system}),/confidential_candidate|baseline_diagnostic|prior_guess|81311|91822|20634/)
  }
})
for(const mode of ['quorum-clone','quorum-split'])test('v13 rejects '+mode+' without replacing or editing the original',async()=>{
  const {run,calls,runs}=harness(mode)
  await assert.rejects(run,{status:422})
  assert.equal(calls.length,9)
  assert.ok(!runs.some(x=>x.endsWith('replay')))
})

test('v12 spends a missing second proposal on a blind calculation and stress inputs',async()=>{
  const {run,calls,judges,calibrations,runs}=harness('deferred')
  const {evidence,files,plan}=await run()
  assert.equal(files[file],green)
  assert.equal(evidence.replay,true)
  assert.equal(plan.cases.length,32)
  assert.equal(calls.length,6)
  assert.deepEqual(calls.map(c=>c.deliberate),[false,false,false,false,false,true])
  assert.ok(calls.every(c=>!c.strong))
  assert.deepEqual(calibrations,[controls])
  assert.equal(judges.length,1)
  assert.deepEqual(judges[0].body,{goal,original:{[file]:'twice(n)'}})
  assert.ok(!runs.some(x=>x.includes('reference-')))
})

function assertBlind(judges){
  assert.deepEqual(judges.map(j=>j.number),[7,8,9])
  for(const {number,body,system,strong} of judges){
    if(number===7)assert.doesNotMatch(system,/\bcalibration\b/i)
    else{
      assert.match(system,/\bcalibration\b/i)
      assert.equal(strong,false)
    }
    assert.deepEqual(body,{goal,original:{[file]:'twice(n)'},...('fn' in body?{fn}:{})})
    assert.doesNotMatch(system,/initial_source|confidential_candidate|baseline_diagnostic|prior_guess|twice\(n\):|70000[78]|81311|91822|162622|183644|20[67]\d\d/)
  }
}

test('v11 recovers only after a ninth cheap call independently passes the withheld controls',async()=>{
  const {run,calls,checks,judges,calibrations}=harness('recover')
  const {evidence,plan,files}=await run()
  assert.equal(calls.length,9)
  assert.equal(evidence.reserveAt,7)
  assert.equal(evidence.verification.rejectedJudges,2)
  assert.deepEqual(calibrations,[controls,controls,controls])
  assertBlind(judges)
  assert.equal(evidence.replay,true)
  assert.equal(files[file],green)
  assert.equal(checks.at(-1).status,'verified')
  assert.ok(plan.cases.length>=10)
  assert.ok(plan.cases.every(({args:[n],expected})=>n!==-81311&&n!==91822&&expected===2*n))
})

test('v11 stops before delivery when all three judges fail public calibration',async()=>{
  const {run,calls,checks,judges,calibrations,runs}=harness('wrong')
  await assert.rejects(run,{status:422})
  assert.equal(calls.length,9)
  assert.deepEqual(calibrations,[controls,controls,controls])
  assertBlind(judges)
  assert.equal(checks.at(-1).status,'inconclusive')
  assert.ok(!checks.some(c=>['verified','repaired'].includes(c.status)))
  assert.ok(!runs.some(label=>label.endsWith('replay')))
})

test('v11 malformed proof alone cannot activate paid recalculation or deliver a result',async()=>{
  const {run,calls,checks,judges,calibrations,runs}=harness('malformed')
  await assert.rejects(run,{status:422})
  assert.equal(calls.length,7)
  assert.deepEqual(judges.map(j=>j.number),[7])
  assert.deepEqual(calibrations,[])
  assert.equal(checks.at(-1).status,'inconclusive')
  assert.ok(!checks.some(c=>['verified','repaired'].includes(c.status)))
  assert.ok(!runs.some(label=>label.endsWith('replay')))
})
