import test from 'node:test'
import assert from 'node:assert/strict'
import {createForge} from '../api/forge.mjs'
import {codeRun} from '../api/world-code.mjs'

const socket=process.env.WORLD_CODE_FORGE_SOCKET

test('selective Forge resolves a hidden disagreement with a blind Python referee and replays the winning JS project',{skip:!socket},async()=>{
  const signal=AbortSignal.timeout(90000)
  const run=createForge(socket)
  const file='boxes.mjs',fn='bundles'
  const goal='Implement bundles(items, size). Return the minimum number of boxes of capacity size needed for items. Both inputs are integers, items >= 0 and size > 0. Preserve inputs.'
  const signature={[file]:'bundles(items, size)'}
  const source='export function bundles(items, size) { return 0 }'
  const tests=`import test from 'node:test'
import assert from 'node:assert/strict'
import {bundles} from './boxes.mjs'
test('empty',()=>assert.equal(bundles(0, 3),0))
test('partial',()=>assert.equal(bundles(2, 4),1))
test('several',()=>assert.equal(bundles(7, 3),3))
`
  // Both edits pass the original project, but the prior favorite overcounts
  // exact positive multiples. The referee sees just the disputed argument pair.
  const edits=[
    'export function bundles(items, size) { return items ? Math.floor(items / size) + 1 : 0 }',
    'export function bundles(items, size) { return Math.ceil(items / size) }'
  ]
  const probes=[[0,1],[1,2],[5,4],[11,2],[8,3],[6,3],[2,5],[9,4],[4,3],[13,5],[29,7],[32,9]]
  const jobs=[],calls=[],events=[],checks=[]
  const reply=body=>({content:JSON.stringify(body)})
  let proposal=0
  const result=await codeRun({
    spec:{files:{[file]:source,'boxes.test.mjs':tests}},goal,signal,parallel:true,prior:'direct',
    adaptive:{complex:false,expert:true,select(){}},recover(){},
    selective:summary=>events.push(summary),verify:check=>checks.push(check),
    async forge(job){
      jobs.push(job.commands[0].split('\n')[0])
      return run(job,signal)
    },
    async ask(messages,format,strong=false){
      const request=JSON.parse(messages[1].content)
      calls.push(strong)
      if(format.properties.edits){
        assert.deepEqual(request.files,{[file]:source})
        return reply({edits:[{name:file,text:edits[proposal++]}]})
      }
      if(format.properties.inputs){
        assert.deepEqual(request,{goal,source:signature})
        return reply({inputs:probes.map(([items,size])=>({size,items}))})
      }
      assert.equal(strong,true)
      assert.deepEqual(request,{goal,original:signature,disputed:[[6,3]]})
      return reply({file,fn,program:'def solve(items, size): return (items + size - 1) // size'})
    }
  })

  assert.deepEqual(calls,[false,false,false,true])
  assert.equal(result.method,'alternate')
  assert.deepEqual(result.files,{[file]:edits[1],'boxes.test.mjs':tests})
  assert.equal(result.lanes.find(l=>l.id==='direct').status,'conflict')
  assert.deepEqual(result.evidence.runs.filter(r=>r.ok).map(r=>[r.label,r.passed]).sort(),
    [['alternate-1',3],['alternate-replay',3],['direct-1',3]])
  assert.deepEqual(jobs.filter(label=>label.startsWith('# world-verify ')&&!label.endsWith(' run')),
    ['# world-verify independent','# world-verify confirm','# world-verify replay'])
  assert.deepEqual(result.plan.cases,probes.map(args=>({args,expected:Math.ceil(args[0]/args[1])})))
  assert.deepEqual(events.at(-1),{reason:'disagreement',reviewed:true,tested:probes.length,repaired:false})
  assert.deepEqual(checks.at(-1),{status:'verified',tested:probes.length,failed:0})
  const audit=result.evidence.verification
  assert.equal(audit.source,'computed')
  assert.equal(audit.conflicts,1)
  assert.equal(audit.attempts.at(-1).replay,true)
  assert.equal(audit.attempts.at(-1).suite,audit.digest)
  assert.equal(result.evidence.replay,true)
})

test('v8 screens and tops up even an expanded draft, then pays for only a real remaining split',{skip:!socket},async()=>{
  const signal=AbortSignal.timeout(90000),run=createForge(socket)
  const file='counts.py',fn='shift'
  const source='def shift(requests): return -1'
  const bad='def shift(requests): return requests + (0 if requests == 8 else 1)'
  const good='def shift(requests): return requests + 1'
  const spec={files:{[file]:source,'test_counts.py':`import unittest
from counts import shift
class Check(unittest.TestCase):
    def test_one(self): self.assertEqual(shift(1),2)
    def test_two(self): self.assertEqual(shift(2),3)
`}}
  const goal='Implement shift(requests). requests is an integer from 0 to 99 inclusive. Return that number plus one.'
  const decisions=[],jobs=[],bills=[]
  const result=await codeRun({
    spec,goal,parallel:true,prior:'direct',signal,recover(){},verify(){},selective:d=>decisions.push(d),
    conflictReserve:true,crosscheck:true,economy:true,adaptive:{complex:true,expert:true,select(){}},
    async forge(job){jobs.push(job.commands[0].split('\n')[0]);return run(job,signal)},
    async ask(messages,format,strong=false){
      const respond=x=>({content:JSON.stringify(x)})
      const body=JSON.parse(messages[1].content)
      bills.push(strong)
      if(format.properties.edits)return respond({edits:[{name:file,text:bills.length===1?bad:good}]})
      if(!format.properties.file&&!format.properties.inputs){
        assert.deepEqual(body,{goal})
        return respond({program:'def valid(arg0): return 0 <= arg0 <= 99'})
      }
      if(format.properties.inputs){
        assert.equal(strong,false)
        return respond({inputs:Array.from({length:10},(_,i)=>({requests:i+9}))})
      }
      if(body.source)return respond({file,fn,program:'def cases():\n    for i in range(-5,9): yield [i]'})
      assert.deepEqual(body,{goal,original:{[file]:'shift(requests)'},disputed:[[8]]})
      assert.match(messages[0].content,/neutral positional argument names/)
      return respond({file,fn,program:'def solve(arg0): return arg0 + 1'})
    }
  })
  assert.deepEqual(bills,[false,false,false,false,false,true])
  assert.equal(result.method,'alternate')
  const audit=result.evidence.verification
  assert.equal(audit.outsideDomain,5)
  assert.equal(audit.domainChecked,24)
  assert.equal(audit.stress,10)
  assert.equal(audit.split,true)
  assert.match(audit.frozen,/^[a-f0-9]{64}$/)
  assert.deepEqual(result.plan.cases.map(c=>c.args[0]),Array.from({length:19},(_,i)=>i))
  assert.equal(jobs.filter(j=>j.endsWith('domain-repeat')).length,2)
  assert.ok(jobs.lastIndexOf('# world-verify domain-repeat')<jobs.indexOf('# world-verify run'))
  assert.equal(decisions.at(-1).tested,19)
  assert.equal(audit.attempts.at(-1).replay,true)
})
