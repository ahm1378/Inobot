import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {setImmediate} from 'node:timers/promises'
import {createAgent} from '../api/agent.mjs'
import {openStore} from '../api/store.mjs'
import {createBudget} from '../api/budget.mjs'
import {createForge} from '../api/forge.mjs'
import {sha256,executeProgram} from '../api/parallel-jobs.mjs'

const uid='alice',bot='assistant'
const goal='جمع اعداد متمایز در '
const prompt=goal+'[7,4,4]'
const anchor='\nآزمون: [401,82,82] => 483'
const sum=row=>[...new Set(row)].reduce((a,b)=>a+b,0)
const probes=['[0]','[12,12]','[5,7,5]','[0,3,-2]']
const codes={
  direct:'def solve(data):\n    return sum(set(data))',
  alternate:'function solve(data){return [...new Set(data)].reduce((a,b)=>a+b,0)}',
  reference:'def solve(data):\n    return sum(dict.fromkeys(data))'
}
const real=process.env.HAMRAH_PARALLEL_TEST_SOCKET
function setup(t,options={}){
  const dir=mkdtempSync(join(tmpdir(),'world-check-'))
  const env={MASTER_SECRET:'fictional-secret-in-tests-only'.repeat(2),DEFAULT_MODEL:'test/exact',OPENROUTER_API_KEY:'synthetic'}
  const calls=[],jobs=[],stores=[]
  function open(path){
    const store=openStore(path,env)
    const budget=createBudget(store.db,{env})
    stores.push(store)
    const agent=createAgent({env,store,budget,sites:{get(){}},channels:{status:()=>({gmail:{}})},
      async complete({messages,signal,onUsage}){
        const {role}=JSON.parse(messages[1].content)
        calls.push({role,messages,signal})
        onUsage(0.00055)
        const code=await options.plan?.(role,calls.length)??codes[role]
        const verification=options.generate?{generate:options.generate}:{probes:options.probes??probes}
        return {content:JSON.stringify({code,...(role==='reference'?verification:{})})}
      },
      async forge(job,signal){
        assert.deepEqual(job.checks,[])
        assert.equal(job.commands.length,1)
        assert.equal(job.mode,'terminal')
        const inputs=JSON.parse(job.files['inputs.json'])
        const code=job.files['program.py']??job.files['program.cjs']
        if(code.includes('solve = variants')&&!options.forge){
          const cases=probes.map(x=>JSON.parse(x))
          return {ok:true,tests:1,files:{...job.files,'answers.json':JSON.stringify([cases])},log:''}
        }
        const role=code.includes('function solve')?'alternate':code===codes.reference?'reference':'direct'
        jobs.push({role,inputs,job,signal})
        if(options.forge)return options.forge(job,signal)
        const answer=await options.output?.(role,inputs,jobs.length)??inputs.map(sum)
        return {ok:true,tests:1,files:{...job.files,'answers.json':JSON.stringify(answer)},log:'private log'}
      }
    })
    async function start(input=prompt,owner=uid,who=bot,mode='parallel'){
      const job=agent.start(owner,who,input,false,false,null,undefined,mode)
      await job.task
      const read=()=>agent.projects.attach(owner,agent.history(owner,who)).find(t=>t.id===job.id)
      return {id:job.id,read,approve:()=>agent.decide(owner,job.id,read().approval.nonce,true).task}
    }
    async function finish(...args){
      const turn=await start(...args)
      await turn.approve()
      return turn.read()
    }
    function restart(){
      const path=mkdtempSync(join(dir,'next-'))
      store.run('VACUUM INTO ?',join(path,'hamrah.sqlite'))
      const app=open(path)
      app.agent.recover()
      return app
    }
    return {agent,store,start,finish,restart,budget}
  }
  t.after(()=>{for(const s of stores)s.db.close();rmSync(dir,{recursive:true,force:true})})
  const app=open(dir)
  for(const name of [uid,'bob']){
    app.store.run('INSERT INTO accounts(id,name) VALUES (?,?)',name,name)
    for(const id of [bot,'other'])app.store.run('INSERT INTO bots VALUES (?,?,?,?,?)',name,id,id,'assistant','')
  }
  return {...app,jobs,calls,env}
}

test('no work before approval, three concurrent plans, hidden answers, bad candidate rejected and only verified JSON delivered',async t=>{
  const ready=Promise.withResolvers()
  const f=setup(t,{plan:()=>ready.promise,output:(role,inputs)=>role==='direct'?inputs.map(()=>11):undefined})
  const turn=await f.start(prompt+anchor)
  assert.equal(f.calls.length,0)
  assert.equal(turn.read().project.backgroundOffer,undefined)
  assert.throws(()=>f.agent.projects.remember(uid,turn.id,true),{status:404})
  assert.throws(()=>f.agent.decide(uid,turn.id,turn.read().approval.nonce,true,false,true),{status:409})
  const running=turn.approve()
  await setImmediate()
  assert.equal(f.calls.length,3)
  assert.equal(f.jobs.length,0)
  ready.resolve()
  await running
  const result=turn.read()
  assert.equal(result.status,'done')
  assert.deepEqual(result.project.files,['result.json','checks.json'])
  assert.deepEqual(result.project.parallel.lanes.map(x=>x.status),['rejected','selected','passed'])
  assert.equal(result.project.parallel.sha256,sha256('11'))
  assert.equal(f.agent.projects.source(uid,turn.id,'result.json'),'11')
  const receipt=JSON.parse(f.agent.projects.source(uid,turn.id,'checks.json'))
  assert.equal(receipt.distinctAnchors,1)
  assert.equal(receipt.isolatedReplay,true)
  assert.equal(receipt.example.other,11)
  assert.equal(receipt.example.answer,sum(receipt.example.input))
  assert.equal(receipt.comparisons[1].status,'selected')
  assert.equal(receipt.probes.length,probes.length)
  assert.doesNotMatch(JSON.stringify(receipt.example),/401|483/)
  assert.equal(f.budget.summary(uid).reserved,0)
  assert.equal(f.budget.summary(uid).used,0.00165)
  assert.doesNotMatch(JSON.stringify(f.calls),/401|483|private log/)
  assert.doesNotMatch(JSON.stringify(f.jobs),/483/)
  assert.doesNotMatch(JSON.stringify(result),/def solve|function solve|private log/)
  assert.throws(()=>f.agent.projects.source('bob',turn.id,'result.json'),{status:404})
  assert.throws(()=>f.agent.projects.source(uid,turn.id,'program.py'),{status:404})
  assert.throws(()=>f.agent.projects.remember('bob',turn.id,true),{status:404})
})

test('personal opt-in, exact scope, revocation of original code, conflicting evidence and removal',async t=>{
  const f=setup(t)
  const {remember}=f.agent.projects
  const initial=await f.finish(goal+'[987,4,4]')
  remember(uid,initial.id,true)
  assert.throws(()=>f.agent.start(uid,bot,prompt+'\ncheck: [987,4,4] => 11',false,false,null,null,'parallel'),{status:409})
  const next=await f.finish()
  assert.equal(next.status,'done')
  assert.equal(next.project.parallel.history,1)
  assert.equal(next.project.parallel.reused,'direct')
  assert.equal(next.project.steps,2)
  assert.equal(f.calls.length,5)
  assert.doesNotMatch(JSON.stringify(f.calls.slice(3)),/987|991/)
  assert.deepEqual(f.agent.projects.state(uid,next.id).project.winner,{origin:initial.id})
  remember(uid,next.id,true)
  for(const args of [[prompt,'bob'],[prompt,uid,'other'],['sum unique [3,4,3]']]){
    const other=await f.finish(...args)
    assert.equal(other.project.parallel.history,0)
    assert.equal(other.project.steps,3)
  }
  remember(uid,initial.id,false)
  const later=await f.finish(goal+'[6,1,1]')
  assert.equal(later.project.parallel.history,1)
  assert.equal(later.project.steps,3)
  assert.equal(later.project.parallel.reused,undefined)
  f.store.run('DELETE FROM turns WHERE id=?',next.id)
  assert.equal(f.store.get('SELECT COUNT(*) AS n FROM parallel_examples').n,0)
  assert.equal((await f.finish()).project.parallel.history,0)
})

const generator='def variants(data):\n    return [[0], [12,12], [5,7,5], data+[10], [0,3,-2]]'
async function rehearse(f){
  const first=await f.finish()
  f.agent.projects.remember(uid,first.id,true)
  const second=await f.finish(goal+'[3,6,6]')
  assert.equal(second.project.steps,2)
  assert.equal(second.status,'done')
  f.agent.projects.remember(uid,second.id,true)
  return {first,second}
}
test('two explicitly accepted examples enable offline evaluation only with an active pair',async t=>{
  const f=setup(t,{generate:generator})
  const {first,second}=await rehearse(f)
  const before=f.budget.summary(uid)
  const cold=await f.start(goal+'[3,4,10,10]')
  assert.match(cold.read().approval.title,/بدون هزینه/)
  await cold.approve()
  const answer=cold.read()
  assert.equal(answer.project.parallel.offline,true)
  assert.equal(answer.project.steps,0)
  assert.equal(f.agent.projects.source(uid,answer.id,'result.json'),'17')
  assert.deepEqual(f.budget.summary(uid),before)
  assert.equal(f.calls.length,5)
  assert.doesNotMatch(JSON.stringify(f.agent.projects.state(uid,answer.id)),/def variants|def solve|function solve/)
  f.agent.projects.remember(uid,answer.id,true)
  const fourth=await f.finish(goal+'[3,4,99]')
  assert.equal(fourth.project.parallel.offline,true)
  assert.equal(f.calls.length,5)
  const pending=await f.start()
  f.agent.projects.remember(uid,second.id,false)
  await pending.approve()
  assert.equal(pending.read().status,'failed')
  assert.equal(f.calls.length,5)
  f.agent.projects.remember(uid,first.id,false)
  assert.equal((await f.finish()).project.steps,3)
})
test('a conflict in offline mode never silently pays for repair or exports an answer',async t=>{
  let drift=false
  const f=setup(t,{generate:generator,output:(role,inputs)=>drift&&role==='alternate'?inputs.map(()=>11):undefined})
  await rehearse(f)
  drift=true
  const bad=await f.finish(goal+'[3,4,99]')
  assert.equal(bad.status,'failed')
  assert.deepEqual(bad.project.files,[])
  assert.equal(f.calls.length,5)
  const fresh=await f.start(goal+'[3,4,99]',uid,bot,'parallelFresh')
  assert.equal(fresh.read().project.parallel.offline,false)
  assert.equal(f.calls.length,5)
  drift=false
  await fresh.approve()
  assert.equal(fresh.read().project.steps,3)
})

test('history change or provider change after consent blocks new requests',async t=>{
  const f=setup(t)
  const initial=await f.finish()
  f.agent.projects.remember(uid,initial.id,true)
  const pending=await f.start(goal+'[3,4,3]')
  f.agent.projects.remember(uid,initial.id,false)
  await pending.approve()
  assert.equal(pending.read().status,'failed')
  const next=await f.start()
  f.env.DEFAULT_MODEL='different/model'
  await next.approve()
  assert.equal(next.read().status,'failed')
  assert.equal(f.calls.length,3)
})

test('an incorrect checker cannot overrule an explicit example even when all methods agree',async t=>{
  const f=setup(t)
  const result=await f.finish(prompt+'\ncheck: [4,4] => 8')
  assert.equal(result.status,'failed')
  assert.equal(result.project.parallel.lanes[2].status,'conflict')
  assert.equal(result.project.retry,false)
  assert.deepEqual(result.project.files,[])
  assert.equal(f.calls.length,3)
  assert.throws(()=>f.agent.projects.remember(uid,result.id,true),{status:404})
})

test('constant programs and late changes are blocked, no loser artifacts',async t=>{
  for(const fn of [
    (_,inputs)=>inputs.map(()=>11),
    (_,inputs)=>inputs.length===1?[42]:undefined,
    (id,inputs)=>id!=='reference'?inputs.map(()=>33):undefined
  ]){
    const f=setup(t,{output:fn})
    const result=await f.finish()
    assert.equal(result.status,'failed')
    assert.deepEqual(result.project.files,[])
    assert.ok(f.calls.length<=4)
    assert.throws(()=>f.agent.projects.source(uid,result.id,'result.json'),{status:404})
  }
})

test('one bounded repair keeps the verifier frozen and blind',async t=>{
  let count=0
  const f=setup(t,{output:(id,inputs)=>id!=='reference'&&++count<=2?inputs.map(()=>-99):undefined})
  const result=await f.finish(prompt+anchor)
  assert.equal(result.status,'done')
  assert.equal(result.project.parallel.rounds,2)
  assert.equal(f.calls.length,4)
  assert.equal(f.calls.filter(c=>c.role==='reference').length,1)
  assert.doesNotMatch(JSON.stringify(f.calls.at(-1)),/483|401|-99|private log/)
})

test('cancellation and restart during paid plans never resubmit or make selected files available',async t=>{
  const gate=Promise.withResolvers()
  const f=setup(t,{plan:()=>gate.promise})
  const turn=await f.start()
  const running=turn.approve()
  await setImmediate()
  const copy=f.restart()
  assert.equal(copy.agent.history(uid,bot)[0].status,'failed')
  f.agent.cancel(uid,turn.id)
  gate.resolve()
  await running
  assert.ok(f.calls.every(c=>c.signal.aborted))
  assert.equal(f.calls.length,3)
  assert.equal(f.jobs.length,0)
  assert.equal(turn.read().status,'declined')
  assert.deepEqual(turn.read().project.files,[])
})

test('restart during offline checks restores programs without billing again',async t=>{
  const gate=Promise.withResolvers()
  const f=setup(t,{output:()=>gate.promise})
  const turn=await f.start()
  const running=turn.approve()
  await setImmediate()
  assert.equal(f.jobs.length,3)
  const copy=f.restart()
  gate.resolve()
  await running
  await setImmediate()
  assert.equal(copy.agent.history(uid,bot)[0].status,'done')
  assert.equal(f.calls.length,3)
  assert.equal(copy.agent.projects.source(uid,turn.id,'result.json'),'11')
})

test('reject malformed or altered runner output',async()=>{
  for(const bad of [{ok:false},{tests:0},{extra:true},{mutate:true},{answers:'[1,2]'},{answers:'[1e404]'},{answers:'[{"a":1,"a":2}]'}]){
    const forge=async({files})=>({ok:bad.ok??true,tests:bad.tests??1,files:{...files,
      ...(bad.extra?{junk:'x'}:{}),...(bad.mutate?{'program.py':'changed'}:{}),'answers.json':bad.answers||'[11]'}})
    await assert.rejects(executeProgram(forge,{language:'py',code:codes.direct},[[7,4,4]],new AbortController().signal))
  }
})

test('disposable Docker integration catches a plausible constant result and replays previously approved winner', {skip:!real}, async t=>{
  const f=setup(t,{forge:createForge(real),generate:generator,
    plan:role=>role==='direct'?'def solve(data):\n    return 11':codes[role]})
  const item=await f.finish(prompt+anchor)
  assert.equal(item.status,'done')
  assert.deepEqual(item.project.parallel.lanes.map(x=>x.status),['rejected','selected','passed'])
  assert.equal(f.agent.projects.source(uid,item.id,'result.json'),'11')
  f.agent.projects.remember(uid,item.id,true)
  const repeat=await f.finish(goal+'[99,99,-13]'+anchor)
  assert.equal(repeat.status,'done')
  assert.equal(repeat.project.parallel.reused,'alternate')
  assert.equal(repeat.project.steps,2)
  assert.equal(f.agent.projects.source(uid,repeat.id,'result.json'),'86')
})
test('disposable Docker integration executes all three methods again with zero paid calls', {skip:!real}, async t=>{
  const f=setup(t,{forge:createForge(real),generate:generator})
  await rehearse(f)
  const next=await f.finish(goal+'[4,5,17,5]')
  assert.equal(next.status,'done')
  assert.equal(next.project.parallel.offline,true)
  assert.equal(next.project.steps,0)
  assert.equal(f.calls.length,5)
  assert.equal(f.agent.projects.source(uid,next.id,'result.json'),'26')
})
