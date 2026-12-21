import test from 'node:test'
import assert from 'node:assert/strict'
import {codeRun} from '../api/world-code.mjs'
import {collisionProbes} from '../api/world-verify.mjs'

const file='amount.py',fn='triple'
const goal='Implement triple(n). Return three times the integer n. Preserve inputs.'
const original='def triple(n): return -400 # initial_private'
const direct='def triple(n): return n*3 # direct_private'
const alternate='def triple(n): return n*3+int(1000<n<2000) # alternate_private'
const spec={files:{[file]:original,'test_amount.py':`import unittest
from amount import triple
class TestAmount(unittest.TestCase):
    def test_negative(self):
        self.assertEqual(triple(-81311), -243933)
    def test_positive(self):
        self.assertEqual(triple(91822), 275466)
`}}
const controls=[[-81311],[91822]]
const vectors=Array.from({length:16},(_,i)=>[1171+i])
const rejected='def solve(n): return n+79427'
const fallback='def solve(n):\n    fallback_amount=n+n+n\n    return fallback_amount'
const independent='def solve(n): return sum([n]*3)'
const incorrect='def solve(n): return sum([n]*3)+int(n==1185)'
const reply=value=>({content:JSON.stringify(value)})
const flawed=n=>n>1000&&n<2000

// The first judge fails on known public controls. The fallback selects the
// direct proposal, but a second judge must reproduce the entire challenge.
function harness(lastProgram,resolve=false){
  const calls=[],checks=[],judges=[],runs=[],proofs=[]
  async function ask(messages,format,strong=false,deliberate=false){
    const body=JSON.parse(messages[1].content),props=format.properties,system=messages[0].content
    const number=calls.push({body,strong})
    if(props.edits)return reply({edits:[{name:file,text:number===1?direct:alternate}]})
    if(system.includes('def cases()'))return reply({file,fn,program:'def cases():\n    for i in range(1171,1187): yield [i]'})
    if(system.includes('def valid('))return reply({program:'def valid(n): return True'})
    if(props.inputs&&!props.program)return reply({file,fn,inputs:vectors.map(([n])=>[n+100])})
    const program=[rejected,fallback,lastProgram][judges.length]
    judges.push({body,system,number,strong,deliberate})
    return reply(props.file?{file,fn,program}:{program})
  }
  async function forge({commands,files}){
    const label=commands[0].split('\n')[0]
    runs.push(label)
    const emit=(key,data)=>({files,ok:true,tests:1,log:key+' '+JSON.stringify(data)})
    if(label.startsWith('# world-code ')){
      const failed=files[file]===original
      const result=emit('WORLD_CODE',{state:failed?'fail':'pass',total:2,passed:failed?0:2,complete:true,digest:'c'.repeat(64)})
      return failed?{...result,ok:false,error:'shell',log:'baseline_diagnostic\n'+result.log}:result
    }
    if(files['vectors.py'])return emit('WORLD_INPUTS',vectors)
    if(files['draft.json'])return emit('WORLD_DOMAIN',JSON.parse(files['draft.json']).map(()=>true))
    if(files['vectors.json']){
      const rows=JSON.parse(files['vectors.json']),program=files['reference.py']
      proofs.push({label,rows,program})
      return emit('WORLD_CASES',rows.map(([n])=>({args:[n],expected:program===rejected?n+79427:
        n*3+Number(program===incorrect&&n===1185)})))
    }
    const {inputs}=JSON.parse(files['world_inputs.json'])
    return emit('WORLD_VALUES',inputs.map(([n])=>n*3+Number(files[file]===alternate&&flawed(n))))
  }
  const run=()=>codeRun({spec,goal,parallel:true,signal:new AbortController().signal,ask,forge,
    adaptive:{complex:true,expert:true,select(){}},recover(){},verify:data=>checks.push(data),selective(){},
    conflictReserve:true,crosscheck:true,economy:true,calibrate:true,earlyRepair:true,trust:true,resolve})
  return {run,checks,judges,runs,proofs}
}

test('v12 reserves one deeper base calculation on executable disagreement, then at most one specialist',async()=>{
  const {run,judges}=harness(independent,true)
  const {evidence,files}=await run()
  assert.equal(files[file],direct)
  assert.equal(evidence.reasonedAt,6)
  assert.equal(evidence.reserveAt,5)
  assert.deepEqual(judges.map(({strong,deliberate})=>[strong,deliberate]),[[false,true],[true,false],[false,false]])
})

test('duplicate drafts are bounded and preserve source arrays, lengths and order',()=>{
  const args=[[[1,2,3],[2,3,4],7],[[4,5,6],[1,2,3],8]]
  const before=structuredClone(args)
  assert.deepEqual(collisionProbes('unique identifiers and ties',args),[])
  assert.deepEqual(collisionProbes('only one choice',args),[])
  const probes=collisionProbes('allow repeated entries and ties',args)
  assert.deepEqual(args,before)
  assert.ok(probes.length>5&&probes.length<=24)
  assert.equal(new Set(probes.map(p=>JSON.stringify(p))).size,probes.length)
  for(const [a,b,n] of probes){
    assert.ok(n===7||n===8)
    for(const xs of [a,b]){
      assert.equal(xs.length,3)
      assert.deepEqual(xs,xs.toSorted())
    }
  }
})

function checkDispute({judges,runs,proofs},lastProgram){
  assert.ok(runs.includes('# world-code direct-1')&&runs.includes('# world-code alternate-1'))
  assert.deepEqual(judges.map(j=>j.strong),[true,false,false])
  assert.ok(judges.at(-1).number<=9)
  const {disputed}=judges[0].body
  assert.equal(disputed.length,4)
  assert.ok(disputed.every(([n])=>flawed(n)&&n!==1185))
  for(const [index,{body,system}] of judges.entries()){
    assert.deepEqual(body,{goal,original:{[file]:'triple(n)'},...(index===2?{fn}:{}),disputed})
    assert.doesNotMatch(system,/initial_private|direct_private|alternate_private|baseline_diagnostic|fallback_amount|79427|81311|91822|243933|275466|1185/)
    if(index===1)assert.match(system,/\bcalibration\b/i)
  }
  const publicRuns=proofs.filter(p=>p.label.endsWith('controls'))
  assert.deepEqual(publicRuns.map(p=>p.program),[rejected,fallback,lastProgram])
  for(const p of publicRuns)assert.deepEqual(p.rows,controls)
  const fresh=proofs.filter(p=>!p.label.endsWith('controls'))
  assert.deepEqual(fresh.map(p=>p.program),[fallback,fallback,lastProgram,lastProgram])
  const batch=fresh[0].rows
  assert.ok(batch.filter(([n])=>flawed(n)).length>6)
  assert.ok(batch.some(([n])=>n===1185))
  assert.deepEqual(disputed,batch.filter(([n])=>flawed(n)).slice(0,4))
  for(const [n] of disputed)for(const {system} of judges){
    assert.ok(!system.includes(String(n*3))&&!system.includes(String(n*3+1)))
  }
  for(const p of fresh)assert.deepEqual(p.rows,batch)
  return batch
}

test('v11 large split with rejected first judge needs a second distinct computation on the full batch',async()=>{
  const trial=harness(independent)
  const {files,evidence,plan}=await trial.run()
  const batch=checkDispute(trial,independent)
  assert.equal(files[file],direct)
  assert.equal(evidence.verification.rejectedJudges,1)
  assert.equal(evidence.verification.traced,batch.filter(([n])=>flawed(n)).length)
  assert.deepEqual(plan.cases,batch.map(([n])=>({args:[n],expected:n*3})))
  assert.equal(evidence.replay,true)
  assert.equal(trial.checks.at(-1).status,'verified')
})

for(const [name,program] of [['one wrong result outside the focused sample',incorrect],['a repeated fallback program',fallback]]){
  test('v11 large split refuses delivery with '+name,async()=>{
    const trial=harness(program)
    await assert.rejects(trial.run,{status:422})
    checkDispute(trial,program)
    assert.equal(trial.checks.at(-1).status,'conflict')
    assert.ok(!trial.runs.some(label=>label.endsWith('replay')))
  })
}
