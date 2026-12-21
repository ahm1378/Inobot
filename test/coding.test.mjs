import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,rmSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {openStore} from '../api/store.mjs'
import {createCoding} from '../api/coding.mjs'
import {createDeviceBridge} from '../devices/server.mjs'

const DAY=86400000
const conflict={status:409},invalid={status:400},limit={status:429}
const base={
  'add.mjs':'export const add=(a,b)=>a-b',
  'add.test.mjs':"import {test} from 'node:test';import assert from 'node:assert/strict';import {add} from './add.mjs';test('sum',()=>assert.equal(add(3,2),5))"
}
const fixed={...base,'add.mjs':'export const add=(a,b)=>a+b'}
const failed={ok:false,tests:0,error:'shell',log:'test failed'}
const passed={ok:true,tests:1,log:'# pass 1\n# fail 0\n# skipped 0'}
const report='جمع دو عدد خروجی اشتباه داره.'
const owner='owner',member='member'

function fixture(t){
  const dir=mkdtempSync(join(tmpdir(),'coding-'))
  const store=openStore(dir,{})
  t.after(()=>{store.db.close();rmSync(dir,{recursive:true,force:true})})
  for(const uid of [owner,member])store.run('INSERT INTO accounts(id,name) VALUES (?,?)',uid,uid)
  let time=1700000000000
  const now=()=>time
  const devices=createDeviceBridge(store,now)
  const pair=(uid,capability)=>{
    const {id,token}=devices.pair({name:'Test worker',code:devices.pairCode(uid).code,capabilities:[capability]})
    assert.equal(devices.authenticate(token),id)
    return id
  }
  const device=pair(owner,'coding_codex')
  const jobs=[],results=[]
  const forge=async(job,signal)=>{
    jobs.push({...job,signal})
    assert.ok(results.length,'Unexpected worker invocation')
    return results.shift()
  }
  const coding=createCoding({store,devices,forge},now)
  const configure=(auto=true,rounds=3)=>coding.configure(owner,{device,auto,rounds})
  const receive=(key='one')=>coding.receive(owner,'chat',key,report)
  const claim=()=>coding.claim(device).job
  const step=({id,lease,round},op,files)=>coding.step(device,{id,lease,round,op,files})
  const ticket=(id,action)=>coding.ticket(owner,{id,action})
  const status=id=>coding.status(owner).tickets.find(row=>row.id===id)
  return {store,devices,pair,device,jobs,results,coding,configure,receive,claim,step,ticket,status,tick:n=>time+=n}
}

test('manual approval, single claim, failing baseline, one charged round and verified repair',async t=>{
  const f=fixture(t)
  const {id}=f.receive()
  assert.equal(f.status(id).status,'inbox')
  assert.throws(()=>f.ticket(id,'approve'),conflict)
  f.configure(false,2)
  assert.equal(f.claim(),null)
  f.ticket(id,'approve')
  assert.throws(()=>f.ticket(id,'approve'),conflict)
  const job=f.claim()
  assert.equal(job.id,id)
  assert.equal(job.text,report)
  assert.equal(job.provider,'codex')
  assert.equal(job.rounds,2)
  assert.equal(job.round,0)
  assert.equal(f.claim(),null)
  const stored=f.store.get('SELECT body,lease,external FROM coding_jobs WHERE id=?',id)
  assert.ok(!Buffer.from(stored.body).includes(report))
  assert.notEqual(stored.lease,job.lease)
  assert.notEqual(stored.external,'one')
  assert.equal(f.status(id).lease,undefined)
  await assert.rejects(f.step(job,'begin'),conflict)
  f.results.push(failed,passed)
  const failure=await f.step(job,'test',base)
  assert.equal(failure.status,'running')
  assert.equal(failure.log,failed.log)
  await assert.rejects(f.step(job,'test',fixed),conflict)
  const repair={...job,...await f.step(job,'begin')}
  assert.equal(repair.round,1)
  await assert.rejects(f.step(job,'test',fixed),conflict)
  await assert.rejects(f.step(repair,'begin'),conflict)
  const done=await f.step(repair,'test',fixed)
  assert.equal(done.status,'done')
  assert.equal(f.status(id).round,1)
  assert.equal(f.status(id).status,'done')
  assert.equal(f.jobs.length,2)
  for(const run of f.jobs){
    assert.equal(run.mode,'terminal')
    assert.deepEqual(run.commands,['node --test --test-reporter=tap *.test.mjs'])
    assert.ok(run.signal instanceof AbortSignal)
  }
  assert.deepEqual(f.jobs.map(j=>j.files),[base,fixed])
  assert.equal(f.claim(),null)
  await assert.rejects(f.step(repair,'test',fixed),conflict)
  assert.equal(f.store.get('SELECT lease FROM coding_jobs WHERE id=?',id).lease,null)
})

test('only paired coding devices of the same account can route, claim or advance a job',async t=>{
  const f=fixture(t),other=f.pair(member,'coding_claude'),reader=f.pair(owner,'list')
  const {coding,device}=f
  assert.deepEqual(coding.status(owner).devices.map(d=>d.id),[device])
  assert.throws(()=>coding.configure(owner,{device:reader,auto:true,rounds:1}),conflict)
  assert.throws(()=>coding.configure(owner,{device:other,auto:true,rounds:1}),conflict)
  assert.throws(()=>f.devices.pair({name:'mixed',code:f.devices.pairCode(owner).code,
    capabilities:['coding_codex','read']}),invalid)
  f.configure()
  coding.configure(member,{device:other,auto:true,rounds:1})
  const first=coding.receive(owner,'telegram','update-1',report)
  const duplicate=coding.receive(owner,'telegram','update-1','متن تازه')
  const next=coding.receive(owner,'whatsapp','update-1','گزارش دوم')
  const separate=coding.receive(member,'telegram','update-1','گزارش عضو دیگر')
  assert.equal(first.status,'queued')
  assert.equal(duplicate.id,first.id)
  assert.notEqual(next.id,first.id)
  assert.notEqual(separate.id,first.id)
  assert.equal(coding.status(owner).tickets.length,2)
  assert.deepEqual(coding.status(member).tickets.map(t=>t.id),[separate.id])
  assert.throws(()=>coding.ticket(member,{id:first.id,action:'cancel'}),conflict)
  assert.equal(coding.claim(reader).job,null)
  const job=f.claim()
  assert.equal(job.id,first.id)
  assert.equal(job.text,report)
  assert.equal(f.claim(),null)
  assert.equal(coding.claim(other).job.id,separate.id)
  await assert.rejects(coding.step(other,{...job,op:'pause'}),conflict)
  await assert.rejects(f.step({...job,lease:next.id},'pause'),conflict)
  assert.equal(f.status(first.id).status,'running')
  f.ticket(first.id,'cancel')
  assert.equal(f.claim().id,next.id)
  assert.equal(coding.receive(owner,'telegram','update-1',report).status,'cancelled')
})

test('lease expiry pauses work and requires explicit resume with a fresh lease and the same round count',async t=>{
  const f=fixture(t)
  f.configure()
  const {id}=f.receive()
  const job=f.claim()
  f.results.push(failed)
  await f.step(job,'test',base)
  const round={...job,...await f.step(job,'begin')}
  f.tick(10*60000)
  assert.equal(f.status(id).status,'paused')
  assert.equal(f.claim(),null)
  await assert.rejects(f.step(round,'test',fixed),conflict)
  f.ticket(id,'resume')
  const resumed=f.claim()
  assert.equal(resumed.round,1)
  assert.notEqual(resumed.lease,job.lease)
  await assert.rejects(f.step(round,'pause'),conflict)
  await assert.rejects(f.step(resumed,'begin'),conflict)
  await assert.rejects(f.step(resumed,'test',{...fixed,'add.test.mjs':'// rewritten test'}),conflict)
  assert.equal(f.jobs.length,1)
  assert.equal((await f.step(resumed,'pause')).status,'paused')
  f.tick(3*DAY)
  assert.equal(f.status(id).status,'failed')
  assert.throws(()=>f.ticket(id,'resume'),conflict)
  assert.equal(f.claim(),null)
  f.tick(14*DAY)
  assert.equal(f.status(id),undefined)
})

test('the initial file set and tests are immutable even if a replacement would pass',async t=>{
  const f=fixture(t)
  f.configure()
  f.receive()
  const job=f.claim()
  f.results.push(failed,passed)
  await f.step(job,'test',base)
  const round={...job,...await f.step(job,'begin')}
  for(const files of [
    {...fixed,'add.test.mjs':'// no assertions'},
    {...fixed,'extra.test.mjs':base['add.test.mjs']},
    {...fixed,'new.mjs':'export const x=1'},
    {'renamed.mjs':base['add.mjs'],'add.test.mjs':base['add.test.mjs']}
  ])await assert.rejects(f.step(round,'test',files),conflict)
  assert.equal(f.jobs.length,1)
  assert.equal((await f.step(round,'test',fixed)).status,'done')
})

test('a late successful test cannot undo cancellation or count as a second concurrent run',async t=>{
  const f=fixture(t),late=Promise.withResolvers()
  f.configure()
  const {id}=f.receive()
  const job=f.claim()
  f.results.push(failed,late.promise)
  await f.step(job,'test',base)
  const round={...job,...await f.step(job,'begin')}
  const pending=f.step(round,'test',fixed)
  await assert.rejects(f.step(round,'test',fixed),conflict)
  f.ticket(id,'cancel')
  late.resolve(passed)
  await assert.rejects(pending,conflict)
  assert.equal(f.status(id).status,'cancelled')
  assert.equal(f.jobs.length,2)
  assert.throws(()=>f.ticket(id,'resume'),conflict)
})

test('changing default route preserves bound active work while explicit detach cancels unfinished work and invalidates outstanding claims',async t=>{
  const f=fixture(t)
  f.configure()
  const running=f.receive('a'),queued=f.receive('b'),job=f.claim()
  const replacement=f.pair(owner,'coding_antigravity')
  f.coding.configure(owner,{device:replacement,auto:true,rounds:2})
  // T008 / FR07 / A03: changing future default route does NOT cancel bound active/queued jobs on f.device:
  assert.equal(f.status(running.id).status,'running')
  assert.equal(f.status(queued.id).status,'queued')
  assert.equal(f.coding.claim(replacement).job,null)
  // Explicit detach of f.device cancels unfinished work on f.device and invalidates outstanding claims:
  f.coding.detach(owner,f.device)
  assert.equal(f.status(running.id).status,'cancelled')
  assert.equal(f.status(queued.id).status,'cancelled')
  await assert.rejects(f.step(job,'test',base),conflict)
  f.receive('c')
  assert.equal(f.coding.claim(replacement).job.provider,'antigravity')
  f.coding.detach(owner,replacement)
  assert.equal(f.coding.status(owner).route,null)
  assert.equal(f.receive('d').status,'inbox')
})

test('initially green, unchanged, empty, skipped and incomplete suites never count as a fix',async t=>{
  const f=fixture(t)
  f.configure()
  const cases=[
    [false,base,passed],
    [true,base,passed],
    [true,fixed,{...passed,log:'# pass 0\n# fail 0\n# skipped 0'}],
    [true,fixed,{...passed,log:'# pass 1\n# fail 0\n# skipped 1'}],
    [true,fixed,{...passed,log:'# pass 1\n# fail 1\n# skipped 0'}],
    [true,fixed,{...passed,tests:0}],
    [true,fixed,{...failed,error:'timeout'}]
  ]
  for(const [i,[repair,files,result]] of cases.entries()){
    const {id}=f.receive('case-'+i)
    let job=f.claim()
    if(repair){
      f.results.push(failed)
      await f.step(job,'test',base)
      job={...job,...await f.step(job,'begin')}
    }
    f.results.push(result)
    assert.equal((await f.step(job,'test',files)).status,'failed')
    assert.equal(f.status(id).status,'failed')
    assert.equal(f.status(id).round,repair?1:0)
  }
})

test('mixed Node and Python projects require independent evidence for both suites',async t=>{
  const f=fixture(t)
  f.configure()
  const python={'utils.py':'def run(): return 1','test_utils.py':'import unittest\nclass Test(unittest.TestCase):\n def test_run(self): self.assertTrue(True)'}
  for(const complete of [false,true]){
    f.receive(String(complete))
    const job=f.claim()
    f.results.push(failed,{...passed,tests:2,log:passed.log+(complete?'\nRan 1 test in 0.01s\n\nOK':'')})
    await f.step(job,'test',{...base,...python})
    const round={...job,...await f.step(job,'begin')}
    const result=await f.step(round,'test',{...fixed,...python})
    assert.equal(result.status,complete?'done':'failed')
    assert.deepEqual(f.jobs.at(-1).commands,['node --test --test-reporter=tap *.test.mjs','python3 -B -m unittest discover -p "test_*.py"'])
  }
})

test('bounded rounds, active reservations across days, and inbox capacity are enforced',async t=>{
  const f=fixture(t)
  for(const rounds of [0,25,1.5])assert.throws(()=>f.configure(true,rounds))
  f.configure(true,24)
  const a=f.receive('a'),b=f.receive('b'),c=f.receive('c')
  assert.deepEqual([a.status,b.status,c.status],['queued','queued','inbox'])
  assert.throws(()=>f.ticket(c.id,'approve'),limit)
  f.tick(DAY+1)
  assert.throws(()=>f.ticket(c.id,'approve'),limit)
  f.ticket(a.id,'cancel')
  f.ticket(c.id,'approve')
  assert.equal(f.status(c.id).status,'queued')
  f.configure(false)
  for(let n=0;n<58;n++)f.receive('inbox-'+n)
  assert.throws(()=>f.receive('overflow'),limit)
  assert.equal(f.receive('inbox-0').status,'inbox')
})

test('invalid submissions and projects never reach the worker, and the final failed round cannot restart',async t=>{
  const f=fixture(t)
  f.configure(true,1)
  for(const text of ['','x'.repeat(2001),'API_KEY=not-a-real-secret'])assert.throws(()=>f.coding.receive(owner,'chat','invalid',text),invalid)
  assert.throws(()=>f.coding.receive(owner,'unconfigured','k',report),invalid)
  assert.throws(()=>f.receive('a'.repeat(257)),invalid)
  const {id}=f.receive()
  const job=f.claim()
  for(const files of [
    {'add.mjs':'code'},{'add.test.mjs':'test'},
    {...base,'../add.mjs':'x'},{...base,'ADD.mjs':'x'},
    {...base,'value.mjs':'token="synthetic-key"'},
    {...base,'big.py':'x'.repeat(50001)},
    {...base,'a.py':'x'.repeat(31000),'b.py':'x'.repeat(31000)},
    {...base,...Object.fromEntries(Array.from({length:23},(_,n)=>[n+'.js','x']))}
  ])await assert.rejects(f.step(job,'test',files),invalid)
  assert.equal(f.jobs.length,0)
  f.results.push({...failed,log:'x'.repeat(7000)},failed)
  assert.equal((await f.step(job,'test',base)).log.length,2600)
  const round={...job,...await f.step(job,'begin')}
  assert.equal((await f.step(round,'test',fixed)).status,'failed')
  assert.equal(f.status(id).round,1)
  assert.throws(()=>f.ticket(id,'resume'),conflict)
  await assert.rejects(f.step(round,'begin'),conflict)
})
