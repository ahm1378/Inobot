import test from 'node:test'
import assert from 'node:assert/strict'
import {codeRun} from '../api/world-code.mjs'
import {draftProbes,publicCall,reorderProbes} from '../api/world-verify.mjs'

const file='amount.py', fn='clamp'
const start='def clamp(n): return -200 # private_original'
const direct='def clamp(n): return max(0,n)'
const alternate='def clamp(n): return n if n>0 else 0'
const defect='def clamp(n): return max(0,n) if n != -1 else 1'
const broken='def clamp(n): return -100'
const spec={files:{[file]:start,'test_amount.py':'import unittest\nfrom amount import clamp\n# private_examples'}}
const goal='Implement clamp(n). For an integer return its maximum with zero. Preserve inputs.'
const signature={[file]:'clamp(n)'}
const inputs=Array.from({length:12},(_,i)=>[i-5])
const reply=v=>({content:JSON.stringify(v)})
const edit=text=>reply({edits:[{name:file,text}]})

function setup({pair=[direct,alternate],retry,reference=alternate,proof,replay,abort,unchanged=false}={}){
  const events=[],checks=[],requests=[],jobs=[],routes=[]
  const controller=new AbortController()
  let launched=0
  async function ask(messages,format,strong=false){
    const body=JSON.parse(messages[1].content),props=format.properties
    requests.push({strong,body})
    if(props.edits){
      if(body.files[file]===signature[file]||body.round>=3)return edit(reference)
      const idx=launched++%2
      // A sequential launch cannot satisfy this barrier, even on a fast model.
      await Promise.resolve()
      assert.equal(launched,2*body.round)
      if(abort==='pair'&&idx===0)controller.abort()
      return edit((body.round===2&&retry||pair)[idx])
    }
    if(props.inputs&&!props.program){
      assert.deepEqual(body.source,signature)
      const stress=messages[0].content.includes('stress')
      return reply({file,fn,inputs:stress?inputs.map(([n])=>[n+100]):inputs})
    }
    assert.deepEqual(body.original,signature)
    if(abort==='judge')controller.abort()
    if(proof==='malformed')return reply({file,fn,expected:[]})
    const program=proof==='recount'&&!props.file?'def solve(n): return n if n>0 else 0':'def solve(n): return max(0,n)'
    return reply(props.file?{file,fn,program}:{program})
  }
  async function forge({commands,files}){
    const label=commands[0].split('\n')[0]
    jobs.push(label)
    const clean=log=>({ok:true,tests:1,files,log})
    if(label.startsWith('# world-code ')){
      const failed=files[file]===start||files[file]===broken
      const summary={state:failed?'fail':'pass',total:3,passed:failed?1:3,complete:true,digest:'c'.repeat(64)}
      return {...clean('WORLD_CODE '+JSON.stringify(summary)),...(failed?{ok:false,error:'shell'}:{})}
    }
    if(files['vectors.json']){
      const rows=JSON.parse(files['vectors.json']).map(([n])=>({args:[n],expected:Math.max(n,0)}))
      if(proof==='unstable'&&label.endsWith('confirm'))rows.at(-1).expected++
      return clean('WORLD_CASES '+JSON.stringify(rows))
    }
    const data=JSON.parse(files['world_inputs.json'])
    assert.equal('test_amount.py' in files,false)
    assert.equal('expected' in data,false)
    const values=data.inputs.map(([n])=>files[file]===defect&&n===-1?1:Math.max(n,0))
    if(label.endsWith('replay')){
      if(abort==='replay')controller.abort()
      if(replay==='both'||replay==='first'&&files[file]===direct)values[0]++
    }
    return clean('WORLD_VALUES '+JSON.stringify(values))
  }
  const project=unchanged?{files:{...spec.files,[file]:direct}}:spec
  const opts={spec:project,goal,parallel:true,signal:controller.signal,ask,forge,prior:'direct',
    adaptive:{complex:false,expert:true,select:route=>routes.push(route)},
    recover(){},verify:data=>checks.push(data),selective:data=>events.push(data)}
  return {run:extra=>codeRun({...opts,...extra}),events,checks,requests,jobs,routes,
    experts:()=>requests.filter(r=>r.strong)}
}

test('selective compares two concurrent cheap proposals on common blind probes without a reviewer',async()=>{
  const f=setup(),result=await f.run()
  assert.deepEqual(f.requests.map(r=>r.strong),[false,false,false])
  assert.deepEqual(f.requests.slice(0,2).map(r=>r.body.files[file]),[start,start])
  assert.equal(f.routes.includes('expert'),false)
  assert.deepEqual(f.events.at(-1),{reason:'agreement',reviewed:false,tested:12,repaired:false})
  assert.deepEqual(result.evidence.selective,f.events.at(-1))
  assert.equal(f.events[0].reason,'pending')
  assert.equal(result.evidence.verification.source,'agreement')
  assert.equal(result.evidence.replay,true)
  assert.deepEqual(result.plan.cases.map(row=>row.args),inputs)
  assert.equal(f.checks.at(-1).status,'verified')
})

test('one passing proposal triggers a blind expert implementation, even for simple tasks',async()=>{
  const f=setup({pair:[direct,broken]}),result=await f.run()
  assert.equal(f.experts().length,1)
  assert.deepEqual(f.experts()[0].body.files,signature)
  assert.equal(f.experts()[0].body.diagnostics,'')
  assert.deepEqual(f.events.at(-1),{reason:'single',reviewed:true,tested:12,repaired:false})
  assert.equal(result.files[file],direct)
  assert.equal(f.requests.length,4)
})

test('the referee sees disputed inputs only and rejects the preferred but wrong solution',async()=>{
  const f=setup({pair:[defect,alternate]}),result=await f.run()
  assert.equal(f.experts().length,1)
  const {body}=f.experts()[0]
  assert.deepEqual(body,{goal,original:signature,disputed:[[-1]]})
  assert.equal(f.events.at(-1).reason,'disagreement')
  assert.equal(f.events.at(-1).reviewed,true)
  assert.equal(result.method,'alternate')
  assert.equal(result.lanes.find(l=>l.id==='direct').status,'conflict')
  assert.equal(result.evidence.verification.source,'computed')
  assert.deepEqual(result.plan.cases.map(row=>row.args),inputs)
  assert.equal(result.files[file],alternate)
  assert.equal(f.jobs.filter(l=>l.endsWith('confirm')).length,1)
})

test('identical edits cannot supply two votes',async()=>{
  const f=setup({pair:[direct,direct]}),r=await f.run()
  assert.equal(f.events.at(-1).reason,'identical')
  assert.equal(f.experts().length,1)
  assert.equal(r.evidence.verification.source,'computed')
})

test('a clean baseline gets an independent check without receiving speculative edits',async()=>{
  const f=setup({unchanged:true}),r=await f.run()
  assert.equal(f.events.at(-1).reason,'green')
  assert.equal(f.experts().length,1)
  assert.equal(f.requests.length,2)
  assert.deepEqual(r.evidence.changed,[])
  assert.equal(r.evidence.verification.source,'computed')
  assert.equal(r.files[file],direct)
})

test('after two first-round failures, simultaneous fixes can succeed without an expert',async()=>{
  const f=setup({pair:[broken,broken],retry:[direct,alternate]}),r=await f.run()
  assert.deepEqual(f.requests.slice(0,4).map(q=>q.body.round),[1,1,2,2])
  assert.equal(f.requests.length,5)
  assert.equal(f.experts().length,0)
  assert.equal(r.evidence.selective.repaired,true)
  assert.equal(r.evidence.verification.source,'agreement')
})

test('two failed rounds recover using the best actual partial and a separate proof',async()=>{
  const f=setup({pair:[broken,broken]}),r=await f.run()
  assert.equal(f.experts().length,1)
  assert.equal(f.requests.length,7)
  assert.equal(f.experts()[0].body.files[file],broken)
  assert.match(f.experts()[0].body.diagnostics,/passed 1 of 3/)
  assert.equal(r.method,'reference')
  assert.equal(r.evidence.recovery.success,true)
  assert.equal(r.evidence.selective.reason,'initial')
  assert.equal(r.evidence.verification.source,'computed')
})

test('screen only draft probes for incompatible types and stated dimensions without altering existing inputs',()=>{
  const project={language:'python',editable:[file],tests:['test_amount.py'],files:{
    [file]:'def batch(tags, events): pass',
    'test_amount.py':'assert batch(["AB","CD"],[["EF",1]]) == 4\nassert batch(["GH","AB"],[["XY",4]]) == 1'
  }}
  const prompt='Implement batch(tags, events) with strings of equal length.'
  const target=publicCall(project,prompt)
  const entry={file,fn:'batch',inputs:[
    [['AAA','BBB'],[['XYZ',2]]],[['XX','YYY'],[]],[['XY'],[[['DX'],1]]],[['AB'],[['CD','7']]],
    [['Q','Z'],[['T',0]]],[['Q','Z'],[['T',0]]]
  ]}
  const original=structuredClone(entry)
  const result=draftProbes({spec:project,goal:prompt,target,entry})
  assert.equal(result.malformed,3)
  assert.deepEqual(result.inputs,[entry.inputs[0],entry.inputs[4]])
  assert.deepEqual(entry,original)
  assert.equal(draftProbes({spec:project,goal:'Allow variable widths',target,entry}).inputs.length,3)
  assert.equal(draftProbes({spec:{...project,tests:[]},goal:prompt,target,entry}),entry)
})

test('a scalar format or mode is independent of the width of text columns',()=>{
  const project={language:'python',editable:[file],tests:['test_amount.py'],files:{
    [file]:'def align(rows, mode): pass',
    'test_amount.py':'assert align(["ABCD","EFGH"],"fast") == 4\nassert align(["IJKL","MNOP"],"slow") == 4'
  }}
  const goal='Implement align(rows, mode) with rows of equal length.'
  const target=publicCall(project,goal)
  const inputs=Array.from({length:16},(_,i)=>[['x'.repeat(i+1),'y'.repeat(i+1)],'fast'])
  const entry={file,fn:'align',inputs:[...inputs,[['AB','ABC'],'fast']]}
  assert.deepEqual(draftProbes({spec:project,goal,target,entry}).inputs,inputs)
})

test('a malformed or nonrepeatable proof never clears disagreement or buys an eighth call',async()=>{
  for(const proof of ['malformed','unstable']){
    const f=setup({pair:[defect,broken],proof})
    await assert.rejects(f.run(),{status:422})
    assert.equal(f.requests.length,7)
    assert.equal(f.experts().length,1)
    assert.equal(f.jobs.some(label=>label.endsWith('replay')),false)
    assert.equal(f.checks.at(-1).status,'inconclusive')
  }
})

test('only a reproducible conflict can unlock extra base-model calls, preserving the old approval',async()=>{
  const pair=[broken,broken],retry=[defect,broken]
  for(const reserved of [false,true]){
    const f=setup({pair,retry,reference:direct,proof:'recount'})
    if(!reserved)await assert.rejects(f.run())
    else {
      const r=await f.run({conflictReserve:true})
      assert.equal(r.files[file],direct)
      assert.equal(r.evidence.reserveAt,6)
      assert.equal(r.evidence.verification.recounted,true)
      assert.equal(r.evidence.replay,true)
      assert.equal(f.requests.length,8)
      assert.equal(f.requests[7].strong,false)
    }
    assert.equal(f.experts().length,1)
  }
  const malformed=setup({pair:[defect,broken],proof:'unstable'})
  await assert.rejects(malformed.run({conflictReserve:true}))
  assert.equal(malformed.requests.length,7)
})

test('a sole survivor that agrees with its replacement also faces fresh stress calls',async()=>{
  const f=setup({pair:[direct,broken]})
  const result=await f.run({conflictReserve:true,adaptive:{complex:true,expert:true,select(){}}})
  assert.equal(result.evidence.verification.stress,12)
  assert.equal(result.plan.cases.length,24)
  assert.deepEqual(result.plan.cases.slice(0,12).map(row=>row.args),inputs)
  assert.equal(f.experts().length,1)
  assert.equal(f.requests.length,5)
})

test('unordered table probes preserve references, require unambiguous acyclic links and leave original inputs alone',()=>{
  const text='Rows are in arbitrary order. A parent references another row by index.'
  const examples=[[[[-1,'A'],[0,'B'],[1,'C']]],[[[2,'D'],[0,'E'],[-1,'F']]]]
  const original=structuredClone(examples)
  const extra=reorderProbes(text,examples)
  assert.deepEqual(extra[0],[[[1,'C'],[2,'B'],[-1,'A']]])
  assert.deepEqual(examples,original)
  assert.equal(extra.length,4)
  assert.deepEqual(reorderProbes('Rows are chronological',examples),[])
  assert.deepEqual(reorderProbes('Rows are in arbitrary order; item index is significant',examples),[])
  assert.deepEqual(reorderProbes(text,[...examples,[[[1,'B'],[0,'A'],[-1,'C']]]]),[])
  assert.deepEqual(reorderProbes(text,examples.map(([t])=>[t.map(([x])=>[x,x])])),[])
  assert.deepEqual(reorderProbes(text,examples.map(x=>[...x,1])),[])
  assert.deepEqual(reorderProbes('ترتیب ردیف‌ها دلخواه و هر والد با شناسه ارجاع داده می‌شود',examples),extra)
})

test('a failed verification replay can only fall back to another independently replayed solution',async()=>{
  const f=setup({replay:'first'}),result=await f.run()
  assert.equal(result.method,'alternate')
  assert.equal(f.jobs.filter(l=>l==='# world-verify replay').length,2)
  assert.equal(f.requests.length,3)
  const neither=setup({replay:'both'})
  await assert.rejects(neither.run(),{status:422})
  assert.equal(neither.checks.at(-1).status,'inconclusive')
})

test('cancellation during the parallel launch, arbitration, or replay cannot finish the project',async()=>{
  for(const abort of ['pair','judge','replay']){
    const f=setup({pair:[defect,alternate],abort})
    await assert.rejects(f.run(),{name:'AbortError'})
    assert.equal(f.checks.some(c=>['verified','repaired'].includes(c.status)),false)
    assert.equal(f.requests.length,abort==='pair'?2:4)
    if(abort!=='replay')assert.equal(f.jobs.some(l=>l.endsWith('replay')),false)
  }
})

test('selective mode rejects incompatible paths before charging or opening a runner',async()=>{
  for(const extra of [{parallel:false},{repairReserve:true},{verify:null},{recover:null},{adaptive:{delegate(){}}}]){
    const f=setup()
    await assert.rejects(f.run(extra))
    assert.equal(f.requests.length+f.jobs.length,0)
  }
})

const v8={economy:true,conflictReserve:true,crosscheck:true}
test('v8 compares a lone passing solution with a blind base-model replacement and does not request an expert on agreement',async()=>{
  const f=setup({pair:[direct,broken]})
  const result=await f.run(v8)
  assert.equal(f.experts().length,0)
  assert.equal(f.requests.length,4)
  assert.deepEqual(f.requests.at(-1).body.files,signature)
  assert.equal(f.requests.at(-1).body.diagnostics,'')
  assert.equal(result.evidence.verification.source,'agreement')
  assert.equal(result.evidence.replay,true)
})
test('v8 uses a single blind specialist for a split and never ignores a conflict or a failed replay',async()=>{
  const f=setup({pair:[defect,alternate]})
  const result=await f.run(v8)
  assert.equal(result.method,'alternate')
  assert.deepEqual(f.experts().map(r=>r.body.disputed),[[[-1]]])
  assert.equal(result.plan.cases.length,inputs.length)
  const blocked=setup({pair:[defect,alternate],proof:'malformed'})
  await assert.rejects(blocked.run(v8))
  assert.equal(blocked.experts().length,1)
  await assert.rejects(setup({pair:[direct,broken],replay:'both'}).run(v8))
})
test('v8 preserves user preferences and otherwise prefers the deliberate alternative on a verified tie',async()=>{
  assert.equal((await setup().run(v8)).method,'direct')
  assert.equal((await setup().run({...v8,prior:undefined})).method,'alternate')
  const identical=setup({pair:[direct,direct]})
  const result=await identical.run(v8)
  assert.equal(result.evidence.verification.source,'computed')
  assert.equal(identical.experts().length,0)
})
