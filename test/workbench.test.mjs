import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createApp} from '../api/server.mjs'
import {randomUUID} from 'node:crypto'
import {workTools,selectedTools,preparatory} from '../api/workbench.mjs'

const task=(name,args)=>({role:'assistant',content:null,tool_calls:[{id:randomUUID(),type:'function',function:{name,arguments:JSON.stringify(args)}}]})
const answer={role:'assistant',content:'Done'}
const args={language:'python',purpose:'پردازش نمونه',code:'print("ok")',outputs:['parts.txt']}
const result={ok:true,tests:1,files:{'parts.txt':'three','scratch.json':'[1,2,3]'},log:'PASS'}
function harness(t,...queue){
  const dir=mkdtempSync(join(tmpdir(),'bench-'))
  const jobs=[],calls=[]
  const app=createApp({DATA_DIR:dir,OPENROUTER_API_KEY:'synthetic',DEFAULT_MODEL:'example/test'},{
    complete:async({tools,onUsage})=>{calls.push(tools.map(t=>t.function.name));onUsage?.(0);return queue.shift()||answer},
    forge:async job=>{jobs.push(job);return structuredClone(result)},
    fetch:async()=>{throw Error('offline')},
  })
  t.after(()=>{app.server.emit('close');app.store.db.close();rmSync(dir,{force:true,recursive:true})})
  const bot='assistant',uid='one'
  for(const key of [uid,'two']){
    app.store.run('INSERT INTO accounts (id,name) VALUES (?,?)',key,key)
    app.store.run('INSERT INTO bots VALUES (?,?,?,?,?)',key,bot,'همراه',bot,'')
  }
  const last=()=>app.agent.history(uid,bot).at(-1)
  const decide=(inside=false)=>app.agent.decide(uid,last().id,last().approval.nonce,true,inside).task
  return {...app,last,start:input=>app.agent.start(uid,bot,input).task,decide,jobs,calls}
}
test('an unfamiliar request can discover tools without being tied to a keyword, approve one run and preserve verified results',async t=>{
  const h=harness(t,task('discover_tools',{groups:['workspace']}),task('workspace_run',args))
  await h.start('Which of these numbers is the median? 4,3,2')
  assert.ok(!h.calls[0].includes('workspace_run'))
  assert.ok(h.calls[0].includes('discover_tools'))
  assert.ok(h.calls[1].includes('workspace_run'))
  assert.equal(h.last().approval.name,'workspace_run')
  assert.equal(h.jobs.length,0)
  const a=h.last()
  assert.throws(()=>h.agent.decide('two',a.id,a.approval.nonce,true,true))
  await h.decide()
  assert.equal(h.jobs.length,1)
  assert.deepEqual(h.jobs[0].commands,['python3 -IB task.py'])
  assert.match(h.jobs[0].files['goal.txt'],/median/)
  assert.equal(h.jobs[0].files['task.py'],args.code)
  assert.equal(h.last().status,'done')
  const [file]=h.artifacts.list('one',a.id)
  assert.equal(h.artifacts.file('one',file.id).text,'three')
  assert.deepEqual(h.artifacts.list('two'),[])
  assert.throws(()=>h.agent.decide('one',a.id,a.approval.nonce,true,true))
})
test('bounded local grant passes earlier output and temporary files but never authorizes reading a document or a service',async t=>{
  const h=harness(t,task('workspace_run',args),task('workspace_run',{...args,code:'print("next")'}),task('pdf_list',{}))
  await h.start('CSV test')
  await h.decide(true)
  assert.equal(h.jobs.length,2)
  assert.equal(h.jobs[1].files['scratch.json'],'[1,2,3]')
  const last=JSON.parse(h.jobs[1].files['observations.json']).at(-1)
  assert.equal(last.tool,'workspace_run')
  assert.equal(last.value.files[0].verified,true)
  assert.equal(h.last().approval.name,'pdf_list')
  for(const name of ['pdf_list','pdf_combine','pdf_read','gmail_draft','read_page','mac_action','connected_service','computer_action','project_publish'])
    assert.equal(preparatory(name),false,name)
})
test('no local grant or generated paths can evade approval, repeated use is per turn',async t=>{
  const h=harness(t,task('workspace_run',args),task('workspace_run',args))
  await h.start('CSV test')
  await h.decide()
  assert.equal(h.jobs.length,1)
  assert.equal(h.last().approval.name,'workspace_run')
  await h.decide()
  const s={input:'research',observations:[],events:[],uid:'one',id:h.last().id}
  const tools=workTools(h,s,{},()=>AbortSignal.timeout(2000))
  assert.ok(!selectedTools(s,tools).workspace_run)
  for(const name of ['../foo.txt','/etc/passwd','payload.sh','nested/name.txt'])
    assert.equal(tools.workspace_run.schema.safeParse({...args,outputs:[name]}).success,false)
  assert.equal(tools.workspace_run.schema.safeParse({...args,commands:['other']}).success,false)
})
test('a program claiming output without a file cannot finish with success',async t=>{
  const h=harness(t,task('workspace_run',{...args,outputs:['missing.csv']}))
  await h.start('CSV report')
  await h.decide()
  assert.equal(h.last().status,'failed')
  assert.equal(h.artifacts.list('one').length,0)
})
test('a recurring university query bypasses inference and can be reopened from chat',async t=>{
  const h=harness(t)
  await h.start('/apply PhD robotics')
  assert.equal(h.calls.length,0)
  assert.equal(h.last().applicationQuery,'PhD robotics')
  assert.equal(h.last().status,'done')
})
