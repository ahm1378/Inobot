import test from 'node:test'
import assert from 'node:assert/strict'
import {codeSpec} from '../api/world-code.mjs'
import {publicCall,interfaces,challenge,observe,independentSuite,reconcile,makeSuite,confirmSplit} from '../api/world-verify.mjs'
import {createForge} from '../api/forge.mjs'

const file='ledger.py',fn='total'
const project=(decl='def total(xs, n): return sum(xs)+n')=>codeSpec({files:{
  [file]:decl+'\ndef helper(xs,n): return n',
  'test_ledger.py':'import unittest\nfrom ledger import total'
}})
const goal='Implement total(xs, n). Preserve inputs.'
const spec=project(),active=()=>{},target=publicCall(spec,goal)
const options={goal,target,spec:interfaces(spec),active}
const reply=o=>({content:JSON.stringify(o)})
const inputs=Array.from({length:12},(_,i)=>[[i,1],i+1])
const values=inputs.map(([[x,y],n])=>x+y+n)
const cases=inputs.map((args,i)=>({args,expected:values[i]}))
const plan={file,fn,cases,preserve:true}
const program='def solve(xs,n): return sum(xs)+n'
const observation={spec,files:spec.files,plan,active}

test('positional validation is applied only for an unambiguous exact declaration and written contract',()=>{
  assert.deepEqual(target,{file,fn,args:['xs','n']})
  for(const decl of ['def total(xs,n=1): pass','def total(xs,*n): pass','def total(xs,n): pass\ndef total(xs,n): pass'])
    assert.equal(publicCall(project(decl),goal),undefined)
  assert.equal(publicCall(spec,'total(xs)'),undefined)
  assert.equal(publicCall(spec,'subtotal(xs, n)'),undefined)
  assert.equal(publicCall(spec,'total(xs,n) and helper(xs,n)'),undefined)
  for(const decl of ['export function total(xs,n){return n}','const total=(xs,n)=>n']){
    const js=codeSpec({files:{'ledger.mjs':decl,'ledger.test.mjs':'// sample'}})
    assert.equal(publicCall(js,goal).args.length,2)
  }
})
test('wrong arity is rejected prior to nomination, with all valid proposals retained',async()=>{
  const mixed=[...inputs.slice(0,3),[[]],...inputs.slice(3),[[1],2,3]]
  const answer=await challenge({...options,files:spec.files,ask:async messages=>{
    assert.match(messages[0].content,/exactly 2 positional/)
    return reply({inputs:mixed})
  }})
  assert.equal(answer.malformed,2)
  assert.deepEqual(answer.inputs,inputs)
  assert.equal(answer.fn,fn)
  assert.equal((await challenge({...options,compact:true,ask:async()=>reply({file,fn:'helper',inputs})})).inputs.length,0)
})
test('type hints share neither literal test data nor expected outputs and never discard a same-arity probe',async()=>{
  const project=codeSpec({files:{
    'vector.mjs':'export function push(rows,keys) { return 0 }',
    'vector.test.mjs':'expect(push(["SECRET_VALUE"],[11,22,33,44,55,66,77,88,99,10,9,8])).toBe("hidden")\nexpect(push(["aa"],[1,2])).toBe(45)'
  }})
  const goal='Implement push(rows,keys)'
  const target=publicCall(project,goal)
  assert.deepEqual(target.types,['array of (string)','array of (number)'])
  assert.deepEqual(target.relationships,['each element of rows has length equal to the length of keys'])
  const answer=await challenge({goal,spec:interfaces(project),target,compact:true,active,ask:async messages=>{
    const raw=JSON.stringify(messages)
    assert.doesNotMatch(raw,/SECRET_VALUE|hidden|toBe|11,22/)
    assert.match(raw,/array of \(number\)/)
    return reply({inputs})
  }})
  assert.deepEqual(answer.inputs,inputs)
})
test('a blind judge cannot silently change the target or endorse its own computation twice',async()=>{
  let ran=false
  const forge=async()=>{ran=true}
  assert.equal(await independentSuite({...options,forge,extra:inputs,ask:async()=>reply({file,fn:'helper',program})}),undefined)
  assert.equal(await makeSuite({...options,forge,ask:async()=>reply({file,fn:'helper',cases})}),undefined)
  assert.equal(ran,false)
  assert.equal(reconcile({...plan,generator:'same'},{...plan,generator:'same'},[values]),undefined)
})
test('named probes are bound by key, never object order, with missing or extra keys rejected before evaluation',async()=>{
  const typed={...target,types:['array of (number)','number']}
  const response=await challenge({...options,target:typed,files:spec.files,ask:async(messages,format)=>{
    assert.deepEqual(format.properties.inputs.items.required,['xs','n'])
    const calls=inputs.map(([xs,n])=>({n,xs}))
    return reply({inputs:[...calls,{xs:[2]},{xs:[3],n:5,expected:8}]})
  }})
  assert.deepEqual(response.inputs,inputs)
  assert.equal(response.malformed,2)
  assert.equal(response.fn,fn)
})
test('a late valid proposal cannot be silently lost behind malformed ones',async()=>{
  const proposed=Array.from({length:48},(_,i)=>[[i],i])
  const result=await challenge({...options,target:{...target,types:['array','number']},files:spec.files,
    ask:async()=>reply({inputs:proposed.map(([xs,n],i)=>i<20?{xs}:{xs,n})})})
  assert.equal(result.malformed,20)
  assert.deepEqual(result.inputs,proposed.slice(20))
})
const clean=(files,log)=>({files,ok:true,tests:1,log})
test('a disputed winner can only change after a blind trace and a fresh executable proof across every row',async()=>{
  const wrong=values.with(3,-100)
  const unstable={...plan,cases:cases.map((row,i)=>({...row,expected:wrong[i]}))}
  const observations=[values,wrong]
  const run=async(answers,rows=cases,used=new Set())=>{
    let calls=0,runs=0
    const ask=async messages=>{
      calls++
      const body=JSON.parse(messages[1].content)
      assert.deepEqual(body.original,{[file]:'total(xs, n)\nhelper(xs, n)'})
      assert.doesNotMatch(messages[1].content,/-100|expected|test_ledger|return sum/)
      if(calls===1){
        assert.deepEqual(body.calls,[inputs[3]])
        return reply({answers})
      }
      assert.equal(body.calls,undefined)
      assert.deepEqual(body.disputed,[inputs[3]])
      return reply({program})
    }
    const forge=async({files})=>{
      runs++
      assert.deepEqual(JSON.parse(files['vectors.json']),inputs)
      return clean(files,'WORLD_CASES '+JSON.stringify(rows))
    }
    const result=await confirmSplit({...options,ask,forge},unstable,observations,used)
    return {result,calls,runs}
  }
  const good=await run([values[3]])
  assert.deepEqual(good.result.cases,cases)
  assert.equal(good.runs,2)
  assert.equal((await run([values[3]],cases,new Set([good.result.generator]))).result,undefined)
  assert.equal((await run([values[3]],cases.with(-1,{...cases.at(-1),expected:999}))).result,undefined)
  assert.equal((await run([-100])).result,unstable)
  assert.deepEqual(await run([999]),{result:undefined,calls:2,runs:2})
  assert.deepEqual(await run([]),{result:undefined,calls:2,runs:2})
  assert.deepEqual((await run([],unstable.cases)).result.cases,unstable.cases)
  assert.equal(unstable.cases[3].expected,-100)
})
test('a large reference and candidate keep the final counterexample even when the response is split',async()=>{
  const seen=[]
  const forge=async({files})=>{
    const ref=!!files['vectors.json']
    const args=ref?JSON.parse(files['vectors.json']):JSON.parse(files['world_inputs.json']).inputs
    const tag=ref?'WORLD_CASES':'WORLD_VALUES'
    if(args.length>3)return clean(files,tag+'_OVERSIZE')
    seen.push(...args.map(a=>a[1]))
    const answers=args.map(a=>ref?cases[a[1]-1]:a[1]===12?-1:values[a[1]-1])
    return clean(files,tag+' '+JSON.stringify(answers))
  }
  const p=await independentSuite({...options,forge,extra:inputs,ask:async()=>reply({file,fn,program})})
  assert.deepEqual(p.cases,cases)
  const observed=await observe({...observation,forge})
  assert.equal(observed.length,12)
  assert.equal(observed.at(-1),-1)
  assert.deepEqual(seen,[...inputs,...inputs,...inputs].map(a=>a[1]))
})
test('missing tail, error, altered inputs, ambiguous split and non-terminating size claims never pass',async()=>{
  for(const kind of ['short','err','mutate','ambiguous','endless']){
    let calls=0
    const forge=async({files})=>{
      calls++
      if(calls===1||kind==='endless')return clean(files,'WORLD_VALUES_OVERSIZE')
      if(kind==='short')return clean(files,'WORLD_VALUES '+JSON.stringify(values.slice(0,5)))
      if(kind==='err')return {ok:false,files,tests:0,error:'shell',log:'WORLD_VALUES_OVERSIZE'}
      if(kind==='mutate')return clean({...files,'tamper.txt':'x'},'WORLD_VALUES_OVERSIZE')
      return clean(files,'WORLD_VALUES_OVERSIZE\nWORLD_VALUES_OVERSIZE')
    }
    assert.equal(await observe({...observation,forge}),undefined)
    assert.ok(calls<=4)
  }
})
test('a cancelled large verification stops at the current partition',async()=>{
  const signal=new AbortController()
  let calls=0
  await assert.rejects(observe({...observation,active:()=>signal.signal.throwIfAborted(),forge:async({files})=>{
    calls++
    signal.abort()
    return clean(files,'WORLD_VALUES_OVERSIZE')
  }}),{name:'AbortError'})
  assert.equal(calls,1)
})
const socket=process.env.WORLD_CODE_FORGE_SOCKET
test('offline Forge confirms long Python outputs twice and sees last-row changes in Python and JavaScript',{skip:!socket},async()=>{
  const signal=AbortSignal.timeout(60000)
  const forge=job=>createForge(socket)(job,signal)
  const wide=Array.from({length:25},(_,i)=>[[i],i+1])
  const p=await independentSuite({...options,forge,extra:wide,ask:async()=>reply({file,fn,program:"def solve(xs,n): return 'a'*600+str(n)"})})
  assert.equal(p.cases.length,wide.length)
  assert.equal(p.cases.at(-1).expected,'a'.repeat(600)+'25')
  const js=codeSpec({files:{'ledger.mjs':"export function total(xs,n){return 'a'.repeat(600)+(n===25?0:n)}",'ledger.test.mjs':'// sample'}})
  const py=project("def total(xs,n): return 'a'*600+str(0 if n==25 else n)")
  for(const spec of [py,js]){
    const results=await observe({spec,files:spec.files,plan:{...p,file:spec.editable[0]},forge,active})
    assert.equal(results.length,25)
    assert.equal(results.at(-1),'a'.repeat(600)+'0')
    assert.deepEqual(results.slice(0,-1),p.cases.slice(0,-1).map(r=>r.expected))
  }
})
