import {test} from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {mkdir,mkdtemp,realpath,readdir,readFile,writeFile,rm} from 'node:fs/promises'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {openStore} from '../api/store.mjs'
import {createCoding,chatRequest} from '../api/coding.mjs'
import {createDeviceBridge} from '../devices/server.mjs'
import {work,design,editPrompt} from '../devices/coding.mjs'
import {inspectFiles} from '../devices/coding-contract.mjs'
import {workspace} from '../devices/workspace.mjs'

const task='تابعی برای تبدیل سانتی‌گراد به فارنهایت بنویس.'
const source='temperature.mjs'
const suite='temperature.test.mjs'
const acceptance=JSON.stringify({
  module:source,suite,criteria:'Named export fahrenheit(celsius) from temperature.mjs, freezing, boiling and negative inputs.',
  tests:"import {test} from 'node:test';import assert from 'node:assert/strict';import {fahrenheit} from './temperature.mjs';test('freezing',()=>assert.equal(fahrenheit(0),32));test('negative',()=>assert.equal(fahrenheit(-40),-40))"
})
const right='export function fahrenheit(c){ return c * 9/5 + 32 }'
const edit=text=>JSON.stringify({edits:[{name:source,text}]})
const expandedCriteria=n=>JSON.stringify({...JSON.parse(acceptance),criteria:JSON.parse(acceptance).criteria.padEnd(n,' Round to one decimal place only for display. ')})
const red={ok:false,tests:0,error:'shell',log:'Expected 32 but got 0'}
const green={ok:true,tests:1,log:'# pass 2\n# fail 0\n# skipped 0\n# todo 0'}
const uid='a'
async function fixture(t,{cloud=false,files={},auto=true,rounds=3}={}){
  const dir=await realpath(await mkdtemp(join(tmpdir(),'coding-supervised-')))
  const root=join(dir,'root')
  await mkdir(root)
  for(const [name,text] of Object.entries(files))await writeFile(join(root,name),text)
  const store=openStore(dir,{})
  t.after(async()=>{store.db.close();await rm(dir,{recursive:true,force:true})})
  for(const user of [uid,'b'])store.run('INSERT INTO accounts(id,name) VALUES (?,?)',user,user)
  const devices=createDeviceBridge(store)
  const pair=service=>devices.pair({name:'Test',code:devices.pairCode(uid).code,capabilities:['coding_'+service]}).id
  const device=cloud?randomUUID():pair('antigravity')
  const runs=[],replies=[],inputs=[],answers=[]
  const ctx={store,devices,forge:async job=>{
    assert.equal(job.mode,'terminal')
    assert.deepEqual(job.commands,['node --test --test-reporter=tap *.test.mjs'])
    runs.push(job.files)
    const result=replies.shift()
    assert.ok(result,'unexpected test call')
    if(result instanceof Error)throw result
    return result
  }}
  const coding=createCoding(ctx)
  if(cloud)ctx.cloudCoding={device:owner=>owner===uid?{name:'cloud',id:device,provider:'antigravity',cloud:true,online:true}:null}
  const cfg={...workspace(root),provider:'antigravity',results:join(dir,'results'),names:Object.keys(files).sort(),profile:'my-test'}
  coding.configure(uid,{device,auto,rounds})
  const turn={id:randomUUID(),input:'/agy '+task}
  const start=(request=chatRequest(turn.input))=>coding.receive(uid,'chat',turn.id,request.text,request)
  const state=()=>coding.attach(uid,[turn])[0].coding
  const model=async (provider,data)=>{
    assert.equal(provider,'antigravity')
    assert.match(editPrompt(data),/Do not|Do NOT/)
    inputs.push(data)
    const answer=answers.shift()
    assert.ok(answer,'unexpected model call')
    return answer
  }
  const claim=()=>coding.claim(device,{protocol:2}).job
  const run=(job=claim())=>work(cfg,job,b=>coding.step(device,b),model)
  return {cfg,turn,coding,store,device,pair,start,claim,state,run,runs,replies,inputs,answers}
}

test('slash requests are explicit and natural delegation requires an imperative',()=>{
  assert.equal(chatRequest('/agy '+task).text,task)
  assert.equal(chatRequest(' /BUG bad input').workflow,'bug')
  for(const s of ['به آنتی‌گراویتی بگو بنویسه','بسپار به Antigravity این کار رو','بده آنتی گرویتی خودش انجام بده','این تسک رو به آنتی گراویتی بده']){
    assert.deepEqual(chatRequest(s),{workflow:'agy',natural:true,text:s})
  }
  for(const s of ['چطور به آنتی‌گراویتی بگم', 'Antigravity چیست؟','به Antigravity نده','نمی‌خوام به Antigravity بده','/agyyy','برو به سایت Antigravity','how to delegate to Antigravity'])assert.equal(chatRequest(s),null)
})

test('inbox approval pinned to Antigravity, v2 worker protocol and owner-scoped hash join',async t=>{
  const f=await fixture(t)
  const other=f.pair('codex')
  f.coding.configure(uid,{auto:true,rounds:2,device:other})
  const job=f.start()
  assert.equal(job.status,'inbox')
  assert.equal(f.state().route,undefined)
  assert.equal(f.coding.attach('b',[f.turn])[0].coding,undefined)
  assert.throws(()=>f.coding.ticket(uid,{id:job.id,action:'approve'}),{status:409})
  f.coding.configure(uid,{auto:false,rounds:2,device:f.device})
  assert.equal(f.state().route.provider,'antigravity')
  assert.throws(()=>f.coding.ticket(uid,{id:job.id,action:'approve',rounds:3,device:f.device}),{status:409})
  f.coding.ticket(uid,{id:job.id,action:'approve',rounds:2,device:f.device})
  assert.throws(()=>f.coding.configure(uid,{expectedDevice:null,auto:false,rounds:2,device:other}),{status:409})
  // T008 / FR07 / A03: switching default route with matching expectedDevice succeeds while keeping job queued on f.device:
  assert.deepEqual(f.coding.configure(uid,{expectedDevice:f.device,auto:false,rounds:2,device:other}),{ok:true})
  assert.equal(f.coding.claim(f.device,{}).upgrade,true)
  assert.equal(f.state().status,'queued')
  assert.equal(f.claim().workflow,'agy')
  assert.equal(f.state().status,'running')
  assert.equal(f.state().lease,undefined)
  assert.equal(f.state().text,undefined)
  f.coding.ticket(uid,{id:job.id,action:'cancel'})
  assert.equal(f.state().status,'cancelled')
})

test('blank project has frozen acceptance, retries only a failed implementation, verifies the final on-device snapshot',async t=>{
  const f=await fixture(t)
  const job=f.start()
  f.replies.push(red,red,green)
  f.answers.push(acceptance,edit('export function fahrenheit(c){ return c }'),edit(right))
  const result=await f.run()
  assert.equal(result.status,'done')
  assert.equal(f.inputs.length,3)
  assert.equal(f.inputs[0].phase,'acceptance')
  assert.deepEqual(f.inputs[0].files,{})
  assert.equal(f.inputs[1].phase,'implement')
  assert.equal(f.inputs[1].files[suite],undefined)
  assert.equal(f.inputs[1].files[source],'')
  assert.equal(f.inputs[2].failedTest,red.log)
  assert.equal(f.inputs[1].criteria,JSON.parse(acceptance).criteria)
  assert.deepEqual(await readdir(f.cfg.root),[])
  const ticket=f.state()
  assert.equal(ticket.id,job.id)
  assert.equal(ticket.status,'done')
  assert.deepEqual(ticket.result,{round:3,tests:2,profile:f.cfg.profile,files:[source],snapshot:inspectFiles(f.runs[2]).snapshot})
  assert.equal(await readFile(join(result.dir,'round-03',source),'utf8'),right)
  for(const files of f.runs)assert.equal(files[suite],JSON.parse(acceptance).tests)
  assert.equal(Buffer.from(f.store.get('SELECT evidence FROM coding_jobs WHERE id=?',job.id).evidence).includes(source),false)
})

test('green baseline gets new criteria. A disconnect resumes a locked plan, without another design charge',async t=>{
  const files={'fixture.test.mjs':'import {test} from "node:test"', 'fixture.mjs':'export const x=1'}
  const f=await fixture(t,{files})
  const job=f.start()
  f.replies.push(green,Error('offline'),red,green)
  f.answers.push(acceptance,edit(right))
  await assert.rejects(f.run(),/offline/)
  assert.equal(f.state().status,'paused')
  f.coding.ticket(uid,{id:job.id,action:'resume'})
  assert.equal((await f.run()).status,'done')
  assert.equal(f.inputs.length,2)
  assert.equal(f.state().result.round,2)
  for(const candidate of f.runs)assert.equal(candidate['fixture.test.mjs'],files['fixture.test.mjs'])
})

test('cloud device can only claim a dedicated task. Verified result has digest, no local path',async t=>{
  const f=await fixture(t,{cloud:true})
  const other=f.coding.receive(uid,'telegram','one','broken')
  assert.equal(other.status,'inbox')
  assert.throws(()=>f.coding.ticket(uid,{id:other.id,action:'approve'}),{status:409})
  f.start()
  f.replies.push(red,green)
  f.answers.push(acceptance,edit(right))
  assert.equal((await f.run()).status,'done')
  assert.equal(f.state().cloud,true)
  assert.equal(f.state().result.profile,undefined)
  assert.equal(f.state().result.snapshot,inspectFiles(f.runs.at(-1)).snapshot)
  assert.equal(f.coding.status('b').devices.length,0)
})

test('a task that already has failing tests needs one call, while a non-discriminating generated suite cannot prove success',async t=>{
  const f=await fixture(t,{files:{[source]:'export const fahrenheit = x => x',[suite]:JSON.parse(acceptance).tests},rounds:1})
  f.start()
  f.replies.push(red,green)
  f.answers.push(edit(right))
  assert.equal((await f.run()).status,'done')
  assert.equal(f.inputs.length,1)
  const g=await fixture(t)
  g.start()
  g.replies.push(green)
  g.answers.push(acceptance)
  assert.equal((await g.run()).status,'failed')
  assert.equal(g.state().result,undefined)
  const h=await fixture(t,{rounds:1})
  h.start()
  assert.equal((await h.run()).status,'failed')
  assert.equal(h.inputs.length,0)
})

test('malformed designs and attempts to overwrite tests, source, paths or secret material fail closed',async t=>{
  const good=JSON.parse(acceptance)
  for(const override of [{module:'../evil.py'},{module:'already.mjs'},{suite:'old.test.mjs'},{suite:'code.mjs'},{criteria:'token=synthetic-secret-example'},{tests:'// No test'},{changed:true}]){
    assert.throws(()=>design({'already.mjs':'ok','old.test.mjs':'ok'},JSON.stringify({...good,...override})),{status:400})
  }
  const f=await fixture(t)
  f.start()
  const job=f.claim()
  const step=(op,round,extra={})=>f.coding.step(f.device,{op,id:job.id,round,lease:job.lease,...extra})
  await step('test',0,{files:{}})
  await step('begin',0)
  const built=design({},acceptance)
  await assert.rejects(step('test',1,{...built,files:{...built.files,[source]:right}}),{status:409})
  f.replies.push(red)
  await step('test',1,built)
  await step('begin',1)
  await assert.rejects(step('test',2,{...built,files:{...built.files,[suite]:'// rewrite'}}),{status:409})
  assert.equal(f.state().result,undefined)
})

test('long acceptance criteria survive worker handoff intact, bounded separately from the chat request',async t=>{
  const f=await fixture(t,{rounds:2})
  const long=expandedCriteria(8000)
  f.start()
  f.answers.push(long,edit(right))
  f.replies.push(red,green)
  assert.equal((await f.run()).status,'done')
  assert.equal(f.inputs[1].criteria,JSON.parse(long).criteria)
  assert.throws(()=>design({},expandedCriteria(8001)),{status:400})
  assert.throws(()=>f.coding.receive(uid,'chat',randomUUID(),'x'.repeat(2001),{workflow:'agy'}),{status:400})
})

test('chat → explicit approval → cloud supervisor → only the verified project can be downloaded by its owner',async t=>{
  const {createCloudCoding}=await import('../api/cloud-coding.mjs')
  const {createAgent}=await import('../api/agent.mjs')
  const root=await realpath(await mkdtemp(join(tmpdir(),'coding-chat-')))
  const store=openStore(root,{})
  t.after(async()=>{store.db.close();await rm(root,{recursive:true,force:true})})
  const bot='assistant'
  for(const owner of [uid,'b']){
    store.run('INSERT INTO accounts(id,name) VALUES (?,?)',owner,owner)
    store.run('INSERT INTO bots VALUES (?,?,?,?,?)',owner,bot,'همراه',bot,'')
  }
  // A real first-phase response was valid but failed at the old 2,000-character limit.
  const long=expandedCriteria(2075)
  const models=[],answers=[long,edit(right)],runs=[red,green]
  const ctx={
    store,env:{DATA_DIR:root},devices:createDeviceBridge(store),
    screens:{computer:{slotForUser:owner=>owner===uid?1:2}},
    complete(){assert.fail('never defer a dedicated ticket to a different model')},
    forge:async()=>runs.shift(),
    agyRequest:async(slot,req)=>{
      assert.equal(slot,1)
      if(req.op==='start')return {ok:true,connected:true}
      assert.equal(req.op,'model')
      models.push(req.prompt)
      return {ok:true,content:answers.shift()}
    }
  }
  const cloud=ctx.cloudCoding=createCloudCoding(ctx)
  const coding=ctx.coding=createCoding(ctx)
  const agent=createAgent(ctx)
  assert.equal((await cloud.connect(uid,{op:'start'})).selected,true)
  const taskTurn=agent.start(uid,bot,'بسپار به آنتی‌گرویتی '+task)
  await taskTurn.task
  const get=()=>coding.attach(uid,agent.history(uid,bot)).find(t=>t.id===taskTurn.id).coding
  const request=get()
  assert.equal(request.status,'inbox')
  assert.equal(request.route.cloud,true)
  await cloud.processUser(uid)
  assert.equal(models.length,0)
  coding.ticket(uid,{id:request.id,action:'approve',device:request.route.device,rounds:request.route.rounds})
  await cloud.processUser(uid)
  assert.equal(get().status,'done')
  assert.equal(models.length,2)
  assert.ok(models[0].includes(task))
  assert.ok(models[1].includes(JSON.parse(long).criteria))
  let bytes
  const res={setHeader(){},end(data){bytes=data}}
  await assert.rejects(cloud.download('b',request.id,res),{status:404})
  await cloud.download(uid,request.id,res)
  assert.ok(bytes.includes(right))
  assert.ok(bytes.includes(suite))
  assert.ok(!bytes.includes('PLAN.json'))
  const {hash}=await import('../devices/coding-contract.mjs')
  const modified=join(root,'agy-jobs',hash('hamrah/agy/account/'+uid),'results',request.id,'round-02',source)
  await writeFile(modified,'// changed after verification')
  await assert.rejects(cloud.download(uid,request.id,res),{status:409})
  const bug=agent.start(uid,bot,'/bug unexpected rounding')
  await bug.task
  const track=coding.attach(uid,agent.history(uid,bot)).find(t=>t.id===bug.id).coding
  assert.equal(track.workflow,'bug')
  assert.equal(track.route,undefined)
  assert.equal(track.status,'inbox')
})
