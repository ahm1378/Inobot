import {test} from 'node:test'
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createAgent} from '../api/agent.mjs'
import {createComputer} from '../api/computer.mjs'
import {createArtifacts} from '../api/artifacts.mjs'
import {openStore} from '../api/store.mjs'

const uid='owner',other='other',bot='assistant'
const command='جمع ستون «مبلغ» از فایل «فروش آزمایشی.csv» به تفکیک «شهر»'
const source='شهر,مبلغ,یادداشت\nتهران,۰٫۱,عبارت خصوصی اول\nتهران,0.2,عبارت خصوصی دوم'
const sha=data=>createHash('sha256').update(data).digest('hex')
const conflict={status:409}

function fixture(t){
  const dir=mkdtempSync(join(tmpdir(),'csv-workflow-'))
  const env={COMPUTER_TOKEN_1:'a'.repeat(64),COMPUTER_TOKEN_2:'b'.repeat(64),COMPUTER_TOKEN_3:'c'.repeat(64)}
  const store=openStore(dir,env)
  t.after(()=>{store.db.close();rmSync(dir,{recursive:true,force:true})})
  for(const id of [uid,other]){
    store.run('INSERT INTO accounts(id,name) VALUES (?,?)',id,id)
    store.run('INSERT INTO bots VALUES (?,?,?,?,?)',id,bot,bot,bot,'')
  }
  const f={calls:[],modelCalls:0,slot:1,data:Buffer.from(source)}
  const artifacts=createArtifacts(store)
  const slotFor=id=>id===uid?f.slot:2
  // Only the worker response is simulated. The actual computer client must
  // select the correct desktop and verify the returned bytes before parsing.
  const computer=createComputer({env,slotFor,fetch:async(url,options)=>{
    f.calls.push({url:new URL(url),options})
    await f.onRead?.()
    return new Response(f.data,{headers:{
      'content-type':'application/octet-stream','x-file-sha256':f.digest??sha(f.data)
    }})
  }})
  const screens={computer,binding:(id,target)=>{assert.equal(target,'computer');return slotFor(id)}}
  const agent=createAgent({env,store,screens,artifacts,complete:async()=>{f.modelCalls++;throw Error('offline')}})
  const turn=()=>agent.history(uid,bot).at(-1)
  async function start(){
    await agent.start(uid,bot,command).task
    const pending=turn()
    assert.equal(pending.status,'waiting')
    assert.equal(pending.approval.name,'csv_report')
    assert.equal(pending.approval.details.name,'فروش آزمایشی.csv')
    assert.match(pending.approval.details.scope,/مبلغ.*شهر.*Transfers/)
    assert.equal(f.calls.length,0)
    return pending
  }
  const decide=(pending,allow=true)=>agent.decide(uid,pending.id,pending.approval.nonce,allow)
  t.after(()=>assert.equal(f.modelCalls,0))
  return Object.assign(f,{agent,artifacts,store,turn,start,decide})
}

test('the owner approves one scoped CSV read and receives a private aggregate artifact only',async t=>{
  const f=fixture(t)
  const pending=await f.start()
  assert.throws(()=>f.agent.decide(other,pending.id,pending.approval.nonce,true),conflict)
  assert.throws(()=>f.agent.decide(uid,pending.id,'wrong',true),conflict)
  assert.equal(f.calls.length,0)
  assert.deepEqual(f.artifacts.list(uid),[])
  const job=f.decide(pending)
  assert.throws(()=>f.decide(pending),conflict)
  await job.task
  const done=f.turn()
  assert.equal(done.status,'done')
  assert.match(done.output,/0\.3/)
  assert.equal(f.calls.length,1)
  const {url,options}=f.calls[0]
  assert.equal(url.origin,'http://computer1:7920')
  assert.equal(url.pathname,'/transfers')
  assert.deepEqual([...url.searchParams],[['folder','Transfers'],['name','فروش آزمایشی.csv']])
  assert.equal(options.method,'GET')
  assert.equal(options.redirect,'error')
  assert.equal(options.headers.authorization,'Bearer '+'a'.repeat(64))
  assert.equal(options.body,undefined)
  const files=f.artifacts.list(uid)
  assert.equal(files.length,1)
  assert.equal(files[0].turn,done.id)
  assert.match(files[0].name,/\.csv$/)
  const report=f.artifacts.file(uid,files[0].id)
  assert.match(report.text,/"تهران",2,0\.3/)
  assert.doesNotMatch(report.text,/یادداشت|عبارت خصوصی|۰٫۱|0\.2/)
  assert.doesNotMatch(JSON.stringify(f.artifacts.attach(uid,[done])),/تهران|عبارت خصوصی|۰٫۱|0\.2/)
  assert.deepEqual(f.artifacts.list(other),[])
  assert.throws(()=>f.artifacts.file(other,files[0].id),{status:404})
  assert.deepEqual(f.agent.history(other,bot),[])
  const row=f.store.get('SELECT brief,state FROM turns WHERE id=?',done.id)
  assert.equal(row.brief,1) // excluded from ordinary future model history
  assert.equal(row.state,null)
})

test('refusal is final for this nonce and never reads the file',async t=>{
  const f=fixture(t)
  const pending=await f.start()
  f.decide(pending,false)
  assert.equal(f.turn().status,'declined')
  assert.throws(()=>f.decide(pending),conflict)
  assert.equal(f.calls.length,0)
  assert.deepEqual(f.artifacts.list(uid),[])
})

test('a different computer before or during a read invalidates approval',async t=>{
  for(const during of [false,true]){
    const f=fixture(t)
    const pending=await f.start()
    if(during)f.onRead=()=>{f.slot=3}
    else f.slot=3
    await f.decide(pending).task
    assert.equal(f.calls.length,during?1:0)
    assert.equal(f.turn().status,'failed')
    assert.deepEqual(f.artifacts.list(uid),[])
  }
})

test('corrupted transfers and invalid records never produce a partial report or leak a raw cell',async t=>{
  for(const damaged of [true,false]){
    const f=fixture(t)
    const pending=await f.start()
    if(damaged)f.digest='0'.repeat(64)
    else f.data=Buffer.from(source+'\nشیراز,خطای ساختگی,عبارت خصوصی سوم')
    await f.decide(pending).task
    assert.equal(f.calls.length,1)
    assert.equal(f.turn().status,'failed')
    assert.doesNotMatch(JSON.stringify(f.turn()),/تهران|شیراز|خطای ساختگی|عبارت خصوصی/)
    assert.deepEqual(f.artifacts.list(uid),[])
  }
})
