import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {once} from 'node:events'
import {createServer} from 'node:net'
import {randomUUID} from 'node:crypto'
import {openStore} from '../api/store.mjs'
import {createApp} from '../api/server.mjs'
import {createCoding} from '../api/coding.mjs'
import {createDeviceBridge} from '../devices/server.mjs'
import {createRepoJobs} from '../api/repo-jobs.mjs'

async function freePort(){
  const s=createServer()
  s.listen(0,'127.0.0.1');await once(s,'listening')
  const port=s.address().port
  await new Promise(r=>s.close(r))
  return port
}

test('T002/T006 / A02: clearing chat removes chat turns and links without deleting active or completed repo_jobs, projects, or dev_runs',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'g0-fix-t002-'))
  const port=await freePort(),base=`http://127.0.0.1:${port}`
  const app=createApp({DATA_DIR:dir,BASE_URL:base},{
    repoManual:true,
    studioOwner:async()=>({content:JSON.stringify({plan:'p',baseline:'true',testFile:'t.py',testSource:'assert 1==2\n'+'# line\n'.repeat(4),testCommand:'python3 t.py',read:[]})}),
    repoFetch:async()=>({files:{'app.py':'x = 1\n'},commit:'a'.repeat(40),omitted:0}),
    repoRun:async()=>({code:1,ok:false,log:'AssertionError'}),
    complete:async()=>{throw Error('disabled')}
  })
  app.server.listen(port,'127.0.0.1');await once(app.server,'listening')
  try{
    let cookie=''
    const call=async(route,body)=>{
      const res=await fetch(base+'/api/'+route,{
        method:body?'POST':'GET',
        headers:{origin:base,cookie,...(body?{'content-type':'application/json'}:{})},
        body:body&&JSON.stringify(body)
      })
      if(res.headers.get('set-cookie'))cookie=res.headers.get('set-cookie').split(';')[0]
      return {status:res.status,data:await res.json().catch(()=>null)}
    }
    await call('register',{name:'ClearSafeUser',password:randomUUID()})
    const me=(await call('me')).data
    const started=(await call('chat',{bot:'assistant',input:'/repo https://github.com/example/demo\nFix issue\ncalls: 8'})).data
    await call('repo/control',{turn:started.id,op:'approve'})
    await app.repos.advance(me.user.id,started.id)

    const clearRes=await call('clear',{bot:'assistant'})
    assert.equal(clearRes.status,200)

    // Chat turns are cleared:
    const remainingTurns=app.store.all('SELECT id FROM turns WHERE uid=?',me.user.id)
    assert.equal(remainingTurns.length,0)

    // Active repo_job AND its mirrored/canonical dev_run survive intact with owner preserved:
    const repoRow=app.store.get('SELECT id,uid,status FROM repo_jobs WHERE id=?',started.id)
    assert.ok(repoRow,'repo_jobs row must survive chat clear')
    assert.equal(repoRow.uid,me.user.id)
    assert.equal(repoRow.status,'queued')

    const devRun=app.store.get('SELECT id,owner_id,state FROM dev_runs WHERE owner_id=?',me.user.id)
    assert.ok(devRun,'dev_runs row must survive chat clear')
    assert.equal(devRun.owner_id,me.user.id)

    // Turn link is unlinked cleanly rather than dangling:
    const activeTurnLinks=app.store.all('SELECT * FROM dev_run_links WHERE run_id=? AND turn_id IS NOT NULL',devRun.id)
    assert.equal(activeTurnLinks.length,0)
  }finally{
    await new Promise(r=>app.server.close(r))
    app.store.db.close()
    rmSync(dir,{recursive:true,force:true})
  }
})

test('T003/T008 / A03: changing future default device (with or without expectedDevice) preserves active bound jobs, while explicit revoke blocks next step',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'g0-fix-t003-'))
  const store=openStore(dir)
  try{
    const uid='u1'
    store.run('INSERT INTO accounts(id,name) VALUES(?,?)',uid,'u1')
    store.run("INSERT INTO bots VALUES(?,'assistant','همراه','assistant','')",uid)
    store.put(uid,'owner',true)
    const devices=createDeviceBridge(store)
    const pairDevice=name=>{
      const {code}=devices.pairCode(uid)
      const paired=devices.pair({code,name,capabilities:['coding_antigravity']})
      devices.authenticate(paired.token)
      return paired
    }
    const devA=pairDevice('Mac-A')
    const devB=pairDevice('Mac-B')
    const coding=createCoding({store,devices,forge:async()=>({ok:true,tests:1,log:'Ran 1 test in 0.01s\n\nOK'})})

    coding.configure(uid,{device:devA.id,auto:true,rounds:4})
    const job1=coding.receive(uid,'chat','msg-1','Fix bug 1 on devA',{workflow:'agy'})
    const job2=coding.receive(uid,'chat','msg-2','Queued bug 2 on devA',{workflow:'agy'})
    const claimed1=coding.claim(devA.id,{protocol:2})
    assert.ok(claimed1.job)
    assert.equal(claimed1.job.id,job1.id)

    // Modern client WITH expectedDevice changes default for future jobs to devB:
    const modernSwitch=coding.configure(uid,{expectedDevice:devA.id,device:devB.id,auto:true,rounds:4})
    assert.equal(modernSwitch.ok,true)

    // Legacy client WITHOUT expectedDevice changes default back and forth:
    const legacySwitch=coding.configure(uid,{device:devB.id,auto:false,rounds:4})
    assert.equal(legacySwitch.ok,true)

    // Both job1 (running) and job2 (queued, already bound to devA) remain active on devA!
    const row1=store.get('SELECT status,device FROM coding_jobs WHERE id=?',job1.id)
    const row2=store.get('SELECT status,device FROM coding_jobs WHERE id=?',job2.id)
    assert.equal(row1.status,'running')
    assert.equal(row1.device,devA.id)
    assert.equal(row2.status,'queued')
    assert.equal(row2.device,devA.id)

    // Explicit detach / revoke of devA immediately blocks/cancels dependent jobs on devA before next step:
    coding.detach(uid,devA.id)
    const row1AfterDetach=store.get('SELECT status FROM coding_jobs WHERE id=?',job1.id)
    const row2AfterDetach=store.get('SELECT status FROM coding_jobs WHERE id=?',job2.id)
    assert.notEqual(row1AfterDetach.status,'running')
    assert.notEqual(row2AfterDetach.status,'queued')
  }finally{
    store.db.close()
    rmSync(dir,{recursive:true,force:true})
  }
})

test('T004/T009 / A04: omittedBaselineMatch with omitted files and pre-existing failure produces qualified_pass verdict and conditional copy with releaseEligible=false',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'g0-fix-t004-'))
  const store=openStore(dir)
  try{
    const uid='u1'
    store.run('INSERT INTO accounts(id,name) VALUES(?,?)',uid,'u1')
    store.run("INSERT INTO bots VALUES(?,'assistant','همراه','assistant','')",uid)
    store.put(uid,'owner',true)
    const qa={
      plan:'Add helper',
      baseline:'pytest',
      testFile:'test_new_helper.py',
      testSource:'from pkg import helper\nassert helper()==42\n'+'# line\n'.repeat(4),
      testCommand:'pytest test_new_helper.py',
      read:[]
    }
    const patch={
      note:'implemented helper',
      read:[],
      edits:[{path:'pkg.py',mode:'replace',before:'x = 1',after:'x = 1\ndef helper():\n    return 42'}],
      command:'',
      ready:true
    }
    const audit={pass:true,reason:'تغییر بررسی شد',read:[]}
    const outputs=[qa,patch,audit]
    const repos=createRepoJobs({
      store,
      repoManual:true,
      studioOwner:async()=>({content:JSON.stringify(outputs.shift())}),
      repoFetch:async()=>({files:{'pkg.py':'x = 1\n'},commit:'c'.repeat(40),omitted:5}),
      repoRun:async({files,command})=>{
        if(command==='pytest'){
          const count=files['pkg.py'].includes('def helper')?21:20
          return {
            code:1,
            ok:false,
            log:`FAILED tests/test_env.py::test_dotenv - AssertionError\n1 failed, ${count} passed in 0.40s\n`
          }
        }
        const ok=files['pkg.py'].includes('def helper')
        return {code:ok?0:1,ok,log:ok?'1 passed in 0.02s\n':'FAILED test_new_helper.py::test_it\n1 failed in 0.02s\n'}
      }
    })
    const {id}=repos.start(uid,'assistant','/repo https://github.com/example/pkg\nAdd helper function\ntest: pytest')
    repos.control(uid,{turn:id,op:'approve'})
    for(let i=0;i<15;i++){
      const m=repos.attach(uid,[{id}])[0].repo
      if(m.status==='done'||m.status==='failed')break
      await repos.advance(uid,id)
    }
    const turnRow=store.get('SELECT output FROM turns WHERE id=?',id)
    const view=repos.attach(uid,[{id}])[0].repo
    assert.equal(view.status,'done')
    assert.ok(view.verdict,'structured verdict must be attached to repo view')
    assert.equal(view.verdict.outcome,'qualified_pass')
    assert.equal(view.verdict.releaseEligible,false)
    assert.equal(view.verdict.omittedFiles,5)
    assert.ok(view.verdict.counts.known_failure>=1)
    assert.ok(turnRow.output.includes('مشروط'),'chat summary must explicitly declare conditional pass (مشروط)')
    assert.ok(!turnRow.output.includes('آزمون تازه و آزمون‌های اصلی قبول شدن.'),'chat summary must NOT claim unconditional full pass')
    repos.stop()
  }finally{
    store.db.close()
    rmSync(dir,{recursive:true,force:true})
  }
})
