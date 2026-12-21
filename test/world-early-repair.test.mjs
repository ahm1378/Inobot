import test from 'node:test'
import assert from 'node:assert/strict'
import {codeRun} from '../api/world-code.mjs'

const file='amount.py',fn='clamp'
const start='def clamp(n): return -200'
const green='def clamp(n): return max(0,n) # confidential_green'
const partial='def clamp(n): return n # partial_only'
const fixed='def clamp(n): return n if n>0 else 0'
const spec={files:{[file]:start,'test_amount.py':`import unittest
from amount import clamp
class TestClamp(unittest.TestCase):
    def test_negative(self):
        self.assertEqual(clamp(-43), 0)
    def test_positive(self):
        self.assertEqual(clamp(22), 22)
`}}
const goal='Implement clamp(n). For an integer return its maximum with zero. Preserve inputs.'
const inputs=Array.from({length:16},(_,i)=>[i-8])
const reply=v=>({content:JSON.stringify(v)})
const edit=text=>reply({edits:[{name:file,text}]})

function harness({split=false,contradiction=false,malformed=false}={}){
  const calls=[],checks=[]
  let judges=0
  async function ask(messages,format,strong=false){
    const body=JSON.parse(messages[1].content),props=format.properties
    calls.push({body,strong})
    if(props.edits){
      if(calls.length===1)return edit(green)
      if(calls.length===2)return split?edit(partial):reply({edits:[]})
      // An identical replacement cannot independently validate the first solution.
      return edit(split?fixed:green)
    }
    if(messages[0].content.includes('def cases()'))return reply({file,fn,program:'def cases():\n    for i in range(-8,8): yield [i]'})
    if(messages[0].content.includes('def valid('))return reply({program:'def valid(n): return True'})
    if(props.inputs&&!props.program)return reply({file,fn,inputs:inputs.map(([n])=>[n+100])})
    judges++
    if(malformed)return reply({})
    const program=contradiction&&judges<=2?'def solve(n): return n':'def solve(n): return max(n,0)'
    return reply(props.file?{file,fn,program}:{program})
  }
  async function forge({commands,files}){
    const label=commands[0].split('\n')[0]
    const emit=(key,data)=>({files,ok:true,tests:1,log:key+' '+JSON.stringify(data)})
    if(label.startsWith('# world-code ')){
      const passed=files[file]===start?0:files[file]===partial?1:2
      const result=emit('WORLD_CODE',{state:passed===2?'pass':'fail',total:2,passed,complete:true,digest:'c'.repeat(64)})
      if(passed===2)return result
      return {...result,ok:false,error:'shell',log:(passed?'negative assertion failed':'base diagnostics')+'\n'+result.log}
    }
    if(files['vectors.py'])return emit('WORLD_INPUTS',inputs)
    if(files['draft.json'])return emit('WORLD_DOMAIN',JSON.parse(files['draft.json']).map(()=>true))
    if(files['vectors.json']){
      const wrong=Object.values(files).includes('def solve(n): return n')
      return emit('WORLD_CASES',JSON.parse(files['vectors.json']).map(([n])=>({args:[n],expected:wrong?n:Math.max(n,0)})))
    }
    return emit('WORLD_VALUES',JSON.parse(files['world_inputs.json']).inputs.map(([n])=>Math.max(0,n)))
  }
  const run=()=>codeRun({spec,goal,parallel:true,signal:new AbortController().signal,ask,forge,
    adaptive:{complex:true,expert:true,select(){}},recover(){},verify:data=>checks.push(data),selective(){},
    conflictReserve:true,crosscheck:true,economy:true,calibrate:true,earlyRepair:true})
  return {run,calls,checks}
}

test('a registered partial gets a single specialist repair with only its own source and diagnostics',async()=>{
  const {run,calls}=harness({split:true})
  const {evidence}=await run()
  assert.equal(evidence.publicSplit,true)
  assert.equal(evidence.reserveAt,2)
  assert.equal(evidence.replay,true)
  assert.deepEqual(calls.flatMap((c,i)=>c.strong?[i+1]:[]),[3])
  const {body}=calls[2]
  assert.equal(body.round,2)
  assert.deepEqual(body.files,{[file]:partial})
  assert.match(body.diagnostics,/negative assertion failed/)
  assert.doesNotMatch(JSON.stringify(body),/confidential_green|base diagnostics|test_negative/)
  assert.ok(calls.length<=9)
})

test('malformed output alone gets a cheap blinded replacement and cannot expand the seven-call limit',async()=>{
  const {run,calls,checks}=harness({malformed:true})
  await assert.rejects(run,{status:422})
  assert.deepEqual(calls[2].body.files,{[file]:'clamp(n)'})
  assert.equal(calls[2].body.diagnostics,'')
  assert.equal(calls.length,7)
  assert.ok(calls.every(c=>!c.strong))
  assert.equal(checks.at(-1).status,'inconclusive')
})

test('a public contradiction unlocks bounded recalculation, with no expert for calls eight or nine',async()=>{
  const {run,calls}=harness({contradiction:true})
  const {evidence,plan}=await run()
  assert.equal(evidence.publicSplit,undefined)
  assert.equal(evidence.reserveAt,7)
  assert.equal(evidence.verification.rejectedJudges,2)
  assert.equal(calls.length,9)
  assert.ok(calls.filter(c=>c.strong).length<=1)
  assert.ok(calls.slice(7).every(c=>!c.strong))
  assert.ok(plan.cases.every(c=>![-43,22].includes(c.args[0])))
  assert.equal(evidence.replay,true)
})
