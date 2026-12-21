import test from 'node:test'
import assert from 'node:assert/strict'
import {createForge} from '../api/forge.mjs'
import {codeSpec} from '../api/world-code.mjs'
import {domainGate,publicCall} from '../api/world-verify.mjs'

const goal='Implement label(words, index). Return the uppercased word at the zero-based integer index. The index must be in range.'
const spec=codeSpec({files:{
  'label.mjs':'export function label(words, index) { const privateWord = words[index]; return privateWord.toUpperCase() }',
  'label.test.mjs':`import assert from 'node:assert/strict'
import {label} from './label.mjs'
assert.equal(label(["amber","citrus"],1),"CITRUS")
assert.equal(label(["orchid"],0),"ORCHID")`
}})
const target=publicCall(spec,goal)
const controls=[[['amber','citrus'],1],[['orchid'],0]]
const drafts=[[['rose'],0],[['lily'],1],[['oak','ivy'],1]]
const program='def valid(arg0, arg1): return type(arg1) is int and 0 <= arg1 < len(arg0)'
const mask=[true,true,true,false,true]
const answer=body=>({content:JSON.stringify(body)})
const options={goal,spec,target,active(){},ask:async()=>answer({program})}
const result=(job,values)=>({ok:true,tests:1,files:job.files,log:'WORLD_DOMAIN '+JSON.stringify(values)})

test('domain check sees only the contract and signature, then returns only the stable draft mask',async()=>{
  const jobs=[],requests=[]
  const check=await domainGate({...options,
    async ask(...args){requests.push(args);return answer({program})},
    async forge(job){jobs.push(job);return result(job,mask)}
  })
  assert.equal(jobs.length,0)
  assert.deepEqual(await check(drafts),[true,false,true])
  assert.equal(requests.length,1)
  const [messages,format]=requests[0]
  assert.deepEqual(messages.map(m=>m.role),['system','user'])
  assert.deepEqual(JSON.parse(messages[1].content),{goal})
  assert.deepEqual(Object.keys(format.properties),['program'])
  assert.doesNotMatch(JSON.stringify(requests),/privateWord|toUpperCase|label\.test|amber|citrus|orchid|rose|lily|oak|ivy/i)
  assert.deepEqual(jobs.map(j=>j.commands[0].split('\n')[0]),['# world-verify domain','# world-verify domain-repeat'])
  for(const job of jobs){
    assert.equal(job.mode,'terminal')
    assert.deepEqual(job.checks,[])
    assert.deepEqual(job.files,{'domain.py':program,'draft.json':JSON.stringify([...controls,...drafts])})
    assert.doesNotMatch(JSON.stringify(job),/CITRUS|ORCHID|privateWord|toUpperCase|label\.test/)
  }
})

test('missing target and malformed or inappropriate model replies cannot produce a gate',async()=>{
  let calls=0
  for(const missing of [undefined,{file:'label.mjs',fn:'label'}]){
    assert.equal(await domainGate({...options,target:missing,ask:async()=>{calls++;return answer({program})}}),undefined)
  }
  assert.equal(calls,0)
  for(const reply of [
    {content:'{bad'},answer({program:1}),answer({program,answers:[true]}),
    answer({program:'def solve(arg0, arg1): return True'}),
    answer({program:'def valid(arg0, arg1): return globals()'}),
    {...answer({program}),tool_calls:[{}]}
  ])assert.equal(await domainGate({...options,ask:async()=>reply}),undefined)
})

test('empty and oversized batches skip Forge without invalidating the next batch',async()=>{
  let calls=0
  const check=await domainGate({...options,forge:async job=>{calls++;return result(job,mask)}})
  assert.equal(await check([]),undefined)
  assert.equal(await check([[['ژ'.repeat(17000)],0]]),undefined)
  assert.equal(calls,0)
  assert.deepEqual(await check(drafts),mask.slice(2))
  assert.equal(calls,2)
})

test('unusable masks cannot veto drafts, even if a later evaluation would succeed',async()=>{
  for(const [reason,values] of [
    ['public control rejected',[true,false,true,false,true]],
    ['all drafts rejected',[true,true,false,false,false]],
    ['missing control slots',mask.slice(2)],
    ['extra verdict',[...mask,true]],
    ['structured result',{mask}],
    ['non-Boolean control',[1,...mask.slice(1)]],
    ['non-Boolean verdict',[true,true,true,'false',true]],
    ['nested verdict',[true,true,[true],false,true]]
  ]){
    let runs=0
    const check=await domainGate({...options,forge:async job=>result(job,runs++?mask:values)})
    assert.equal(await check(drafts),undefined,reason)
    assert.equal(runs,1,reason)
  }
})

test('repeat must match and both workers must return clean, unmodified evidence',async()=>{
  for(const change of [
    r=>({...r,log:'WORLD_DOMAIN [true,true,true,true,true]'}),
    r=>({...r,log:r.log+'\n'+r.log}),
    r=>({...r,log:'WORLD_DOMAIN [true,true,true,false,null]'}),
    r=>({...r,log:r.log+'\n[truncated]'}),
    r=>({...r,files:{...r.files,'domain.py':'changed'}}),
    r=>({...r,ok:false}),r=>({...r,tests:0}),
    ()=>{throw Error('invalid predicate')}
  ]){
    let runs=0
    const check=await domainGate({...options,forge:async job=>{
      const r=result(job,mask)
      return ++runs===1?r:change(r)
    }})
    assert.equal(await check(drafts),undefined)
    assert.equal(runs,2)
  }
})

test('cancellation, conflicts and offline jobs propagate through either Forge pass',async()=>{
  for(const props of [{name:'AbortError'},{status:409},{offlineJob:true}]){
    const failure=Object.assign(Error('interrupted'),props)
    for(const failAt of [1,2]){
      let runs=0
      const check=await domainGate({...options,forge:async job=>{
        if(++runs===failAt)throw failure
        return result(job,mask)
      }})
      await assert.rejects(check(drafts),e=>e===failure)
      assert.equal(runs,failAt)
    }
    await assert.rejects(domainGate({...options,ask:async()=>{throw failure}}),e=>e===failure)
  }
})

test('cancellation during a worker run prevents replay of its answer',async()=>{
  const controller=new AbortController()
  let runs=0
  const check=await domainGate({...options,active:()=>controller.signal.throwIfAborted(),
    async forge(job){runs++;controller.abort();return result(job,mask)}
  })
  await assert.rejects(check(drafts),{name:'AbortError'})
  assert.equal(runs,1)
})

const socket=process.env.WORLD_CODE_FORGE_SOCKET
test('Forge validates an index predicate and rejects integer verdicts and input mutation',{skip:!socket},async()=>{
  const signal=AbortSignal.timeout(90000),run=createForge(socket)
  const evaluate=async source=>{
    const check=await domainGate({...options,ask:async()=>answer({program:source}),
      active:()=>signal.throwIfAborted(),forge:job=>run(job,signal)})
    return check(drafts)
  }
  assert.deepEqual(await evaluate(program),[true,false,true])
  assert.equal(await evaluate('def valid(arg0, arg1): return 1'),undefined)
  assert.equal(await evaluate('def valid(arg0, arg1):\n    arg0.clear()\n    return True'),undefined)
})
