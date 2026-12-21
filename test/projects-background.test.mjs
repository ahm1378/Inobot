import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,rmSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {setImmediate} from 'node:timers/promises'
import {openStore} from '../api/store.mjs'
import {createBudget} from '../api/budget.mjs'
import {createAgent} from '../api/agent.mjs'
import {complete} from '../api/providers.mjs'
import {createSites} from '../api/sites.mjs'

const uid='owner',bot='assistant'
const day=86400000
const task='در ترمینال تست کن'
const final={files:[{name:'result.txt',text:'42'}],commands:['cat result.txt'],finish:true}
const output=(plan=final,cost=0.0001)=>Response.json({usage:{cost},choices:[{message:{role:'assistant',content:JSON.stringify(plan)}}]})
const offline=()=>{throw Object.assign(new Error('offline'),{status:503,public:true})}
const tooBusy=seconds=>new Response('',{status:429,headers:{'Retry-After':seconds}})

function fixture(t,local=false){
  t.mock.timers.enable({apis:['Date','setTimeout'],now:Date.parse('2026-12-30T00:00:00Z')})
  const env={MASTER_SECRET:'fictional worker fixture'.repeat(2),OPENROUTER_API_KEY:'fake'}
  if(local){delete env.OPENROUTER_API_KEY;env.LOCAL_MODEL='test:local'}
  const f={calls:[],jobs:[],env}
  const stores=[]
  t.after(()=>{
    for(const {store,dir} of stores){
      store.db.close()
      rmSync(dir,{recursive:true,force:true})
    }
  })
  function open(source){
    const dir=mkdtempSync(join(tmpdir(),'project-clock-'))
    if(source)source.run('VACUUM INTO ?',join(dir,'hamrah.sqlite'))
    const store=openStore(dir,env)
    stores.push({dir,store})
    const budget=createBudget(store.db,{env})
    const sites=createSites(store,{baseUrl:'https://example.test'})
    const agent=createAgent({
      store,budget,env,sites,channels:{status:()=>({gmail:{}})},
      complete:args=>complete({...args,fetch:async()=>{
        f.calls.push(args.messages)
        return f.respond?.(f.calls.length)??output()
      }}),
      forge:async job=>{
        f.jobs.push(job)
        return f.worker?.(f.jobs.length,job)??{ok:true,tests:1,files:job.files,log:'ok'}
      }
    })
    const turn=id=>agent.projects.attach(uid,agent.history(uid,bot)).find(t=>t.id===id)
    const start=async(input=task)=>{
      const job=agent.start(uid,bot,input)
      await job.task
      const t=turn(job.id)
      assert.equal(t.approval.name,'project_start')
      return t
    }
    const approve=(item,bg=true)=>agent.decide(uid,item.id,item.approval.nonce,true,false,bg)
    const restart=()=>{
      const next=open(store)
      next.agent.recover()
      return next
    }
    return {agent,store,sites,turn,start,approve,restart,budget}
  }
  const first=open()
  first.store.run('INSERT INTO accounts(id,name) VALUES (?,?)',uid,uid)
  first.store.run('INSERT INTO bots VALUES (?,?,?,?,?)',uid,bot,bot,bot,'')
  return Object.assign(f,first)
}

test('backoff and sealed offline job survive restarts across days with a single model charge',async t=>{
  const f=fixture(t)
  f.worker=n=>n<=8?offline():undefined
  const turn=await f.start()
  assert.equal(turn.project.backgroundOffer,'shared')
  const {id}=turn
  const job=f.approve(turn)
  await setImmediate()
  for(const seconds of [15,60,300,1200,3600,14400,43200]){
    const state=f.turn(id)
    assert.equal(state.status,'running')
    assert.equal(state.project.background.wake,Date.now()+seconds*1000)
    t.mock.timers.tick(seconds*1000)
    await setImmediate()
  }
  assert.equal(f.jobs.length,8)
  const target=f.turn(id).project.background.wake
  assert.equal(target,Date.now()+day)
  t.mock.timers.tick(day/2)
  const next=f.restart()
  f.agent.cancel(uid,id)
  await job.task
  await setImmediate()
  const wait=next.turn(id)
  assert.equal(wait.project.background.wake,target)
  assert.equal(wait.project.background.waits,8)
  assert.equal(wait.status,'running')
  t.mock.timers.tick(day/2-1)
  await setImmediate()
  assert.equal(f.jobs.length,8)
  t.mock.timers.tick(1)
  await setImmediate()
  assert.equal(next.turn(id).status,'done')
  assert.equal(next.turn(id).project.background.wake,undefined)
  assert.equal(f.calls.length,1)
  assert.equal(f.jobs.length,9)
  assert.ok(f.jobs.every(job=>JSON.stringify(job)===JSON.stringify(f.jobs[0])))
  assert.equal(next.budget.attach(uid,[turn])[0].spend.used,0.0001)
})

test('only explicit HTTP model rejection retries and observes Retry-After',async t=>{
  const f=fixture(t)
  f.respond=n=>n===1?tooBusy(90):undefined
  const turn=await f.start()
  const job=f.approve(turn)
  await setImmediate()
  assert.equal(f.budget.summary(uid).reserved,0)
  t.mock.timers.tick(89999)
  await setImmediate()
  assert.equal(f.calls.length,1)
  t.mock.timers.tick(1)
  await job.task
  assert.equal(f.calls.length,2)
  assert.equal(f.turn(turn.id).status,'done')
  assert.equal(f.budget.summary(uid).used,0.0001)
  assert.equal(f.jobs.length,1)
})

test('ambiguous, potentially billed requests stop without retry, as does a personal budget refusal',async t=>{
  const f=fixture(t)
  for(const respond of [
    ()=>new Response('',{status:503}),
    ()=>Response.json({error:{code:429},usage:{cost:0.0005}}),
    ()=>{throw Error('timeout')}
  ]){
    const before=f.calls.length
    f.respond=respond
    const turn=await f.start()
    await f.approve(turn).task
    assert.equal(f.turn(turn.id).status,'failed')
    assert.equal(f.turn(turn.id).project.background.waits,0)
    assert.equal(f.calls.length,before+1)
  }
  assert.ok(f.budget.summary(uid).reserved>0)
  const turn=await f.start()
  f.budget.settle(await f.budget.reserve(uid,{messages:[],model:'example'}),12)
  await f.approve(turn).task
  assert.equal(f.calls.length,3)
  assert.equal(f.jobs.length,0)
  assert.equal(f.turn(turn.id).status,'failed')
  assert.equal(f.turn(turn.id).project.background.waits,0)
})

test('a project never silently exceeds its own cap or resets the spend at a month boundary',async t=>{
  const f=fixture(t)
  const turn=await f.start()
  f.respond=()=>output({...final,finish:false},0.247)
  f.worker=()=>{t.mock.timers.tick(2*day)}
  await f.approve(turn).task
  const current=f.turn(turn.id)
  assert.equal(f.budget.summary(uid).used,0)
  assert.equal(f.calls.length,1)
  assert.equal(current.status,'failed')
  assert.match(current.output,/اعتبار/)
  assert.equal(current.project.retry,false)
  assert.throws(()=>f.agent.resume(uid,turn.id),{status:409})
  assert.equal(f.agent.projects.source(uid,turn.id,'result.txt'),'42')
  assert.equal(f.budget.attach(uid,[turn])[0].spend.used,0.247)
})

test('a restart after 72 hours asks before resuming the saved job and preserves the approval scope',async t=>{
  const f=fixture(t)
  f.worker=n=>n===1?offline():undefined
  const turn=await f.start()
  const job=f.approve(turn)
  await setImmediate()
  t.mock.timers.setTime(Date.now()+4*day)
  const next=f.restart()
  f.agent.cancel(uid,turn.id)
  await job.task
  await setImmediate()
  const renewal=next.turn(turn.id)
  assert.equal(renewal.status,'waiting')
  assert.equal(renewal.approval.name,'project_continue')
  assert.throws(()=>next.approve(renewal,true),{status:409})
  assert.equal(f.jobs.length,1)
  await next.approve(renewal,false).task
  assert.equal(next.turn(turn.id).project.background.until,Date.now()+3*day)
  assert.equal(f.calls.length,1)
  assert.equal(f.jobs.length,2)
  assert.equal(next.turn(turn.id).status,'done')
})

test('cancellation and changed model identity during a backoff block the next job',async t=>{
  const f=fixture(t)
  f.worker=offline
  const turn=await f.start()
  const job=f.approve(turn)
  await setImmediate()
  f.agent.cancel(uid,turn.id)
  await job.task
  t.mock.timers.tick(day)
  assert.equal(f.turn(turn.id).status,'declined')
  assert.equal(f.jobs.length,1)
  const second=await f.start()
  const another=f.approve(second)
  await setImmediate()
  f.env.DEFAULT_MODEL='different/model'
  t.mock.timers.tick(15000)
  await another.task
  assert.equal(f.turn(second.id).status,'failed')
  assert.equal(f.jobs.length,2)
  assert.equal(f.calls.length,2)
})

test('200 distinct background steps are bounded, whereas a stale loop stops after three identical observations',async t=>{
  const f=fixture(t)
  f.respond=()=>output({...final,finish:false})
  const turn=await f.start()
  await f.approve(turn).task
  assert.equal(f.turn(turn.id).status,'failed')
  assert.equal(f.calls.length,3)
  const prompt=JSON.parse(f.calls[2].at(-1).content)
  assert.match(prompt.issue,/Repeated output/)
  assert.equal(prompt.recentProgress.length,2)
  f.worker=(n,job)=>({ok:true,tests:1,files:job.files,log:String(n)})
  const second=await f.start()
  await f.approve(second).task
  const result=f.turn(second.id)
  assert.equal(result.project.steps,200)
  assert.equal(result.project.tests,200)
  assert.equal(result.project.retry,false)
  assert.equal(result.status,'failed')
  assert.match(result.output,/۲۰۰/)
  assert.equal(f.calls.length,203)
})

test('web background still requires a separate publish consent and personal keys are ineligible',async t=>{
  const f=fixture(t)
  f.respond=()=>output({
    html:'<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"></head><body><button id="x">Show</button><span id="y">0</span><script>document.getElementById("x").addEventListener("click",()=>{document.getElementById("y").textContent="1"})</script></body></html>',
    checks:[{op:'click',selector:'#x'},{op:'expect',selector:'#y',value:'1'}]
  })
  f.worker=(n,job)=>({ok:true,tests:7,files:job.files,log:'passed'})
  const start=await f.start('Build a web app and publish it')
  await f.approve(start).task
  const publish=f.turn(start.id)
  assert.equal(publish.approval.name,'project_publish')
  assert.equal(f.sites.get(uid,start.id),null)
  assert.throws(()=>f.approve(publish,true),{status:409})
  f.agent.decide(uid,start.id,publish.approval.nonce,false)
  f.store.put(uid,'model',{model:'test',provider:'openrouter',version:1})
  const privateJob=await f.start()
  assert.equal(privateJob.project.backgroundOffer,undefined)
  assert.throws(()=>f.approve(privateJob,true),{status:409})
  assert.equal(f.calls.length,1)
})

test('approval is durable even if the process exits before the worker gets its first tick',async t=>{
  const f=fixture(t)
  const turn=await f.start()
  const job=f.approve(turn)
  // decide() must commit the selected scope together with the nonce claim.
  const snapshot=f.restart()
  f.agent.cancel(uid,turn.id)
  await job.task
  await setImmediate()
  assert.equal(f.calls.length,1)
  assert.equal(f.jobs.length,1)
  assert.equal(snapshot.turn(turn.id).status,'done')
  assert.equal(snapshot.turn(turn.id).project.background.until,Date.now()+3*day)
  assert.throws(()=>snapshot.approve(turn),{status:409})
})

test('interrupted local-only generation is recovered after a wait with no provider call',async t=>{
  const f=fixture(t,true)
  const pending=Promise.withResolvers()
  let calls=0
  const body=()=>Response.json({message:{role:'assistant',content:JSON.stringify(final)}})
  t.mock.method(globalThis,'fetch',async url=>{
    assert.equal(url,'http://ollama:11434/api/chat')
    return ++calls===1?pending.promise:body()
  })
  const turn=await f.start()
  assert.equal(turn.project.backgroundOffer,'local')
  const job=f.approve(turn)
  await setImmediate()
  const snapshot=f.restart()
  f.agent.cancel(uid,turn.id)
  pending.resolve(body())
  await job.task
  await setImmediate()
  assert.equal(calls,1)
  assert.equal(snapshot.turn(turn.id).project.background.wake,Date.now()+15000)
  t.mock.timers.tick(15000)
  await setImmediate()
  assert.equal(calls,2)
  assert.equal(f.calls.length,0)
  assert.equal(snapshot.turn(turn.id).status,'done')
  assert.equal(f.jobs.length,1)
})

test('a process crash in paid background generation never silently repeats the call',async t=>{
  const f=fixture(t)
  const pending=Promise.withResolvers()
  f.respond=()=>pending.promise
  const turn=await f.start()
  const job=f.approve(turn)
  await setImmediate()
  const snapshot=f.restart()
  f.agent.cancel(uid,turn.id)
  pending.resolve(output())
  await job.task
  await setImmediate()
  assert.equal(f.calls.length,1)
  assert.equal(snapshot.turn(turn.id).status,'failed')
  assert.ok(snapshot.budget.summary(uid).reserved>0)
  t.mock.timers.tick(day)
  assert.equal(f.calls.length,1)
  assert.equal(f.jobs.length,0)
})

const numeric='در ترمینال تست کن و جمع دو عدد ۱۴ و ۲۸ را فقط در فیلد sum در result.json بنویس'
const planFor=(sum)=>({files:[{name:'result.json',text:JSON.stringify({sum})}],commands:['cat result.json'],finish:true})
const verifier={python:'import json\njson.dump(dict(sum=14+28),open("reference.json","w"))'}
const isolated={ok:true,tests:1,files:{'reference.json':'{"sum":42}'},log:'reference-only'}
test('the blinded check sees no candidate, corrects one mismatch and keeps the reference out of the repair prompt',async t=>{
  const f=fixture(t)
  f.respond=n=>output(n===1?planFor(9437):n===2?verifier:planFor(42))
  f.worker=(n,job)=>n===2?isolated:{ok:true,tests:1,files:job.files,log:'candidate-only'}
  const turn=await f.start(numeric)
  await f.approve(turn).task
  const result=f.turn(turn.id)
  assert.equal(result.status,'done')
  assert.equal(f.calls.length,3)
  assert.equal(f.jobs.length,3)
  assert.deepEqual(f.jobs[1].files,{'solve.py':verifier.python,'goal.txt':numeric})
  const {task,...data}=JSON.parse(f.calls[1][1].content)
  assert.match(task,/goal\.txt/)
  assert.deepEqual(data,{request:numeric,requestedOutput:'result.json'})
  assert.doesNotMatch(JSON.stringify(f.calls[1]),/9437|candidate-only/)
  assert.match(JSON.stringify(f.calls[2]),/disagreed/)
  assert.doesNotMatch(JSON.stringify(f.calls[2]),/reference-only|"sum":42/)
  assert.deepEqual(result.project.files,['result.json'])
  assert.match(result.output,/دو محاسبه/)
  assert.equal(f.agent.projects.source(uid,turn.id,'result.json'),'{"sum":42}')
})
test('unresolved differences fail without rerolling the reference or replacing the user file',async t=>{
  const f=fixture(t)
  f.respond=n=>output(n===2?verifier:planFor(404))
  f.worker=n=>n===2?isolated:undefined
  const turn=await f.start(numeric)
  await f.approve(turn).task
  assert.equal(f.calls.length,3)
  assert.equal(f.turn(turn.id).status,'failed')
  assert.match(f.turn(turn.id).output,/یکی نشد/)
  assert.equal(f.agent.projects.source(uid,turn.id,'result.json'),'{"sum":404}')
})
test('an offline outage during independent verification repeats just the saved isolated job',async t=>{
  const f=fixture(t)
  f.respond=n=>output(n===1?planFor(42):verifier)
  f.worker=n=>n===1?undefined:n===2?offline():isolated
  const turn=await f.start(numeric)
  const job=f.approve(turn)
  await setImmediate()
  const snapshot=f.restart()
  f.agent.cancel(uid,turn.id)
  await job.task
  await setImmediate()
  assert.equal(f.calls.length,2)
  t.mock.timers.tick(15000)
  await setImmediate()
  assert.equal(snapshot.turn(turn.id).status,'done')
  assert.deepEqual(f.jobs[1],f.jobs[2])
  assert.equal(f.calls.length,2)
  assert.equal(snapshot.budget.attach(uid,[turn])[0].spend.used,0.0002)
})
test('no verifier is billed for plain text, an unnamed result, or unapproved mode',async t=>{
  const f=fixture(t)
  f.respond=n=>output(n===1?{...final,files:[{name:'result.txt',text:'a summary'}]}:final)
  for(const [request,bg] of [[task+' result.txt',true],[task,true],[task+' result.txt',false]]){
    const turn=await f.start(request)
    await f.approve(turn,bg).task
    assert.equal(f.turn(turn.id).status,'done')
    assert.doesNotMatch(f.turn(turn.id).output,/دو محاسبه/)
  }
  assert.equal(f.calls.length,3)
})
