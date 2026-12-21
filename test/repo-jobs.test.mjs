import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {Readable} from 'node:stream'
import {openStore} from '../api/store.mjs'
import {createRepoJobs,nonRegressedOmittedSuite,repoRequest} from '../api/repo-jobs.mjs'
import {applyRepoEdits,extractChangedHunks,repoPrompt} from '../api/repo-brain.mjs'
import {packRepo,unpackRepo,safeRepoText} from '../api/repo-source.mjs'
const source='https://github.com/example/library',uid='user',input='/repo '+source+'\nRepair function\ntest: python3 tests/all.py'
const files={'lib/math.py':'def twice(x): return x\n','tests/all.py':'assert True','docs/guide.txt':'sample'}
const qa={plan:'Fix multiplication',testFile:'check.py',testSource:'from lib.math import twice\nassert twice(7)==14',testCommand:'python3 check.py',baseline:'true',read:[{path:'lib/math.py',line:1,search:''}]}
const work=(before,after)=>({note:'changed',read:[],edits:[{path:'lib/math.py',mode:'replace',before,after}],command:'',ready:true})
const audit={pass:true,read:[],reason:'ok'}
function fixture(t,outputs,options={}){
  const dir=mkdtempSync(join(tmpdir(),'repo-tests-')),store=openStore(dir)
  for(const id of [uid,'other']){
    store.run('INSERT INTO accounts(id,name) VALUES (?,?)',id,id)
    store.run("INSERT INTO bots VALUES (?,'assistant','bot','assistant','')",id)
  }
  store.put(uid,'owner',true)
  const calls=[],checks=[]
  let time=Date.now()
  const ctx={store,repoManual:true,repoNow:()=>time,complete:()=>assert.fail('provider fallback'),repoFetch:async()=>({files,commit:'a'.repeat(40),omitted:0}),
    repoRun:async({files,command})=>{
      checks.push(command)
      const ok=command==='python3 tests/all.py'||files['lib/math.py'].includes('2*x')
      return {code:ok?0:1,ok,log:ok?'OK':'AssertionError'}
    },
    studioOwner:async prompt=>{
      calls.push(prompt)
      const next=outputs.shift()
      if(typeof next==='function')return next()
      return {content:JSON.stringify(next)}
    },...options}
  const f={calls,checks,store,ctx,advance:ms=>{time+=ms},jobs:createRepoJobs(ctx),restart(){f.jobs.stop();f.jobs=createRepoJobs(ctx)}}
  t.after(()=>{f.jobs.stop();store.db.close();rmSync(dir,{recursive:true,force:true})})
  f.start=(text=input)=>{
    const {id}=f.jobs.start(uid,'assistant',text)
    const op=op=>f.jobs.control(uid,{turn:id,op})
    const meta=()=>f.jobs.attach(uid,[{id}])[0].repo
    const step=()=>f.jobs.advance(uid,id)
    const until=async predicate=>{
      for(let n=0;n<27&&!predicate(meta());n++)await step()
      assert.ok(predicate(meta()),JSON.stringify(meta()))
    }
    return {id,op,meta,step,until}
  }
  return f
}
test('real controller locks the baseline and new test, repairs, survives two simulated days and delivers only after review',async t=>{
  const f=fixture(t,[qa,work('return x','return 3*x'),work('3*x','2*x'),audit])
  const j=f.start()
  await j.step()
  assert.equal(f.calls.length,0)
  assert.equal(j.meta().status,'waiting')
  assert.throws(()=>f.jobs.control('other',{turn:j.id,op:'approve'}),{status:404})
  assert.throws(()=>f.jobs.start('other','assistant',input),{status:409})
  j.op('approve')
  await j.until(m=>m.steps===1)
  await j.step()
  f.advance(2*86400000)
  f.restart()
  await j.until(m=>m.status==='done')
  assert.equal(j.meta().checks,2)
  assert.equal(f.calls.length,4)
  assert.match(f.calls[1],/def twice/)
  assert.match(f.calls[2],/AssertionError/)
  assert.deepEqual(f.checks,['python3 tests/all.py','python3 check.py','python3 check.py','python3 check.py','python3 tests/all.py'])
  const result=unpackRepo(f.jobs.download(uid,j.id)).files
  assert.match(result['lib/math.py'],/return 2\*x/)
  assert.equal(result['check.py'],qa.testSource)
  assert.throws(()=>f.jobs.download('other',j.id),{status:404})
  assert.equal(f.jobs.attach('other',[{id:j.id}])[0].repo,undefined)
  f.store.run('DELETE FROM turns WHERE id=?',j.id)
  // T006 / FR20, FR26 / A02: deleting chat turns preserves completed & active repo_jobs and artifacts!
  assert.equal(f.store.get('SELECT count(*) n FROM repo_jobs').n,1)
  assert.match(unpackRepo(f.jobs.download(uid,j.id)).files['lib/math.py'],/return 2\*x/)
})
test('overdue jobs need explicit renewal and pause or cancel fences out a late model response',async t=>{
  const {promise,resolve}=Promise.withResolvers()
  const f=fixture(t,[()=>promise,qa])
  const j=f.start()
  j.op('approve')
  f.advance(4*86400000)
  await j.step()
  assert.equal(j.meta().status,'failed')
  assert.equal(f.calls.length,0)
  j.op('resume')
  await j.step();await j.step()
  const pending=j.step()
  j.op('pause')
  resolve({content:JSON.stringify(qa)})
  await pending
  assert.equal(j.meta().status,'paused')
  assert.equal(f.jobs.inspect(uid,j.id).qa,undefined)
  j.op('resume');await j.step()
  assert.deepEqual(f.jobs.inspect(uid,j.id).qa,qa)
  j.op('cancel');await j.step()
  assert.equal(j.meta().status,'cancelled')
  assert.throws(()=>j.op('resume'),{status:409})
})
test('uploaded archives are scoped and one-use, a retry never claims completion for a vacuous test',async t=>{
  const f=fixture(t,[()=>{throw Error('offline')},qa,qa,qa],{repoRun:async()=>({log:'ok',code:0,ok:true})})
  const stream=Readable.from([packRepo(files)]);stream.headers={'content-type':'application/gzip'}
  const {id}=await f.jobs.upload(uid,stream)
  const request='/repo upload:'+id+'\nFix code'
  f.store.put('other','owner',true)
  assert.throws(()=>f.jobs.start('other','assistant',request),{status:404})
  const j=f.start(request)
  assert.throws(()=>f.start(request),{status:404})
  j.op('approve')
  await j.step();await j.step()
  assert.equal(j.meta().status,'retry')
  f.advance(18000)
  await j.until(m=>m.status==='failed')
  assert.equal(j.meta().checks,0)
  assert.deepEqual(unpackRepo(f.jobs.download(uid,j.id)).files,files)
})
test('patches are atomic, prevent overwriting existing tests, and preserve large nested files',()=>{
 const edit=work('return x','return 2*x').edits[0]
 assert.throws(()=>applyRepoEdits(files,[edit,edit],'check.py'))
 assert.throws(()=>applyRepoEdits(files,[{...edit,path:'tests/all.py'}],'check.py'))
 assert.throws(()=>applyRepoEdits(files,[{...edit,path:'../lib/math.py'}],'check.py'))
 const large={'src/long.js':'x'.repeat(450000)+'END'}
 assert.equal(applyRepoEdits(large,[{...edit,path:'src/long.js',before:'END',after:'ok'}],'check.py').files['src/long.js'].length,450002)
 assert.throws(()=>repoRequest(input+'\ndays: 8'))
 assert.throws(()=>repoRequest(input+'\ncalls: 500'))
})
test('long plan commentary cannot trigger another model call or edit test code',async t=>{
  const f=fixture(t,[{...qa,plan:'توضیح '.repeat(1300)}])
  const j=f.start()
  j.op('approve')
  await j.until(m=>m.steps===1)
  const p=f.jobs.inspect(uid,j.id)
  assert.equal(p.stage,'red')
  assert.equal(p.qa.testSource,qa.testSource)
  assert.equal(f.calls.length,1)
  assert.ok(p.qa.plan.length<=3200)
})

test('chat API recognizes a private archive, runs while a second message starts and serves the exact reviewed tree',async t=>{
  const {createApp}=await import('../api/server.mjs')
  const {createServer}=await import('node:net')
  const {once}=await import('node:events')
  const {randomUUID}=await import('node:crypto')
  const dir=mkdtempSync(join(tmpdir(),'repo-api-'))
  const probe=createServer()
  probe.listen(0,'127.0.0.1');await once(probe,'listening')
  const port=probe.address().port,base='http://127.0.0.1:'+port
  await new Promise(resolve=>probe.close(resolve))
  const outputs=[qa,work('return x','return 2*x'),audit]
  let verified,readTest=false
  const app=createApp({DATA_DIR:dir,BASE_URL:base},{repoManual:true,
    studioOwner:async prompt=>{
      if(prompt.startsWith('Hamrah Studio v1. Repository audit.'))readTest=prompt.includes('assert twice(7)==14')
      return {content:JSON.stringify(outputs.shift())}
    },
    complete:()=>assert.fail('provider fallback'),
    repoRun:async({files,command})=>{
      const ok=command==='python3 tests/all.py'||files['lib/math.py'].includes('2*x')
      if(ok&&Object.hasOwn(files,qa.testFile))verified=files
      return {code:ok?0:1,ok,log:ok?'OK':'AssertionError'}
    }})
  app.server.listen(port,'127.0.0.1');await once(app.server,'listening')
  t.after(async()=>{await new Promise(r=>app.server.close(r));app.store.db.close();rmSync(dir,{recursive:true,force:true})})
  let cookie=''
  async function api(route,body){
    const raw=Buffer.isBuffer(body)
    const res=await fetch(base+'/api/'+route,{method:body?'POST':'GET',headers:{origin:base,cookie,'content-type':raw?'application/gzip':'application/json'},body:raw?body:body&&JSON.stringify(body)})
    if(res.headers.get('set-cookie'))cookie=res.headers.get('set-cookie').split(';')[0]
    assert.equal(res.status,200,route)
    return route.startsWith('repo/download')?Buffer.from(await res.arrayBuffer()):res.json()
  }
  await api('register',{name:'ArchiveUser',password:randomUUID()})
  const {user,repos}=await api('me')
  assert.ok(repos)
  const upload=await api('repo/upload',packRepo(files))
  const {id}=await api('chat',{bot:'assistant',input:input.replace(source,'upload:'+upload.id)})
  const history=async()=> (await api('history?bot=assistant')).turns.find(t=>t.id===id)
  assert.equal((await history()).repo.status,'waiting')
  await api('repo/control',{turn:id,op:'approve'})
  await app.repos.advance(user.id,id)
  const second=await api('chat',{bot:'assistant',input})
  await api('repo/control',{turn:second.id,op:'cancel'})
  for(let n=0;n<12&&(await history()).repo.status!=='done';n++)await app.repos.advance(user.id,id)
  assert.equal((await history()).repo.status,'done')
  assert.ok(readTest)
  assert.equal(outputs.length,0)
  assert.deepEqual(unpackRepo(await api('repo/download?turn='+id)).files,verified)
})

test('repeated exploration keeps both ends of a large file and requires a concrete patch only on the stalled work call',async()=>{
  const {studioFormat}=await import('../deploy/agy-account/studio-format.mjs')
  const {repoPrompt}=await import('../api/repo-brain.mjs')
  const files={'big.py':'first_symbol = 1\n'+'# x\n'.repeat(7000)+'last_symbol = 2\n'}
  const p={stage:'work',goal:'add a function',qa,read:[{path:'big.py',line:7000}],recent:[{path:'big.py',line:1}],changed:[],notes:['inspect imports','inspect end']}
  const f=studioFormat(repoPrompt(p,files))
  assert.match(f.prompt,/first_symbol/)
  assert.match(f.prompt,/last_symbol/)
  assert.equal(f.schema.properties.edits.minItems,1)
  p.changed=['big.py']
  assert.equal(studioFormat(repoPrompt(p,files)).schema.properties.edits.minItems,undefined)
  p.stalls=2
  assert.equal(studioFormat(repoPrompt(p,files)).schema.properties.edits.minItems,1)
  const twelve=Object.fromEntries(Array.from({length:12},(_,i)=>['src/mod'+i+'.py','line = '+i+'\n'+'x = 1\n'.repeat(400)]))
  const multiRead=JSON.parse(repoPrompt({stage:'work',goal:'wire modules',qa,read:Object.keys(twelve).map(path=>({path,line:1,search:''})),changed:['src/mod0.py'],notes:['a'],limit:64,steps:3},twelve).split('\n\n')[1])
  assert.equal(multiRead.source.length,12)
})
test('the call limit is hard and extending an exhausted run preserves the verified revision',async t=>{
  const reread={note:'fetch context',read:qa.read,edits:[],ready:false,command:''}
  const f=fixture(t,[qa,reread,reread,work('return x','return 2*x'),audit])
  const j=f.start(input+'\ncalls: 4')
  assert.throws(()=>j.op('extend'),{status:409})
  j.op('approve')
  await j.until(m=>m.status==='failed')
  assert.equal(j.meta().steps,4)
  assert.equal(j.meta().checks,2)
  assert.equal(f.calls.length,4)
  const before=unpackRepo(f.jobs.download(uid,j.id)).files
  assert.throws(()=>j.op('resume'),{status:409})
  j.op('extend')
  assert.equal(j.meta().limit,8)
  await j.until(m=>m.status==='done')
  assert.equal(f.calls.length,5)
  assert.equal(unpackRepo(f.jobs.download(uid,j.id)).files['lib/math.py'],before['lib/math.py'])
})

test('autonomous dependency setup installs via net:true once, runs tests offline, refunds transient 503 retries, and shows all changed hunks in audit',async t=>{
  let installed=false,purged=''
  const bigFile='__all__ = ["twice"]\n'+'# filler\n'.repeat(4200)+'def twice(x):\n    return x\n'
  const repoFiles={'lib/math.py':bigFile,'tests/all.py':'import anyio\nassert True','pyproject.toml':'[project]\ndependencies=["anyio"]\n'}
  const runner=async({files:f,command,envId,net})=>{
    assert.match(envId,/^[a-f0-9]{32}$/)
    if(net){
      assert.equal(command,'pip install anyio')
      installed=true
      return {code:0,ok:true,log:'Successfully installed anyio'}
    }
    if(!installed)return {code:1,ok:false,log:"ModuleNotFoundError: No module named 'anyio'"}
    const ok=command==='python3 tests/all.py'||f['lib/math.py'].includes('return 2*x')
    return {code:ok?0:1,ok,log:ok?'Ran 4 tests\nOK':'AssertionError'}
  }
  runner.purge=async id=>{purged=id}
  let transientOnce=true
  let auditSawBothHunks=false
  const planWithSetup={...qa,setup:'pip install anyio',baseline:'python3 tests/all.py'}
  const badPatch={note:'try patch',read:[],edits:[{path:'lib/math.py',mode:'replace',before:'def twice(x):\n    return 999\n',after:'def twice(x):\n    return 2*x\n'}],command:'',ready:false}
  const goodPatch={note:'update export and impl',read:[],edits:[
    {path:'lib/math.py',mode:'replace',before:'__all__ = ["twice"]',after:'__all__ = ["twice", "extra"]'},
    {path:'lib/math.py',mode:'replace',before:'def twice(x):\n    return x\n',after:'def twice(x):\n    return 2*x\n\ndef extra():\n    return 1\n'}
  ],command:'',ready:true}
  const f=fixture(t,[
    planWithSetup,
    ()=>{if(transientOnce){transientOnce=false;throw Error('offline')}},
    badPatch,
    goodPatch,
    audit
  ],{
    repoFetch:async()=>({files:repoFiles,commit:'b'.repeat(40),omitted:0}),
    repoRun:runner,
    studioOwner:async prompt=>{
      f.calls.push(prompt)
      if(prompt.startsWith('Hamrah Studio v1. Repository audit.')){
        const payload=JSON.parse(prompt.slice(prompt.indexOf('\n\n')+2))
        const allHunkText=JSON.stringify(payload.changedHunks)
        auditSawBothHunks=allHunkText.includes('extra')&&allHunkText.includes('return 2*x')&&payload.changedHunks[0]?.hunks?.length===2
      }
      if(transientOnce&&f.calls.length===2){transientOnce=false;throw Error('offline')}
      const items=[planWithSetup,badPatch,goodPatch,audit]
      const idx=f.calls.length<=1?0:f.calls.length-2
      return {content:JSON.stringify(items[idx])}
    }
  })
  // Baseline fails with ModuleNotFoundError -> routes to plan -> runs setup (net:true) -> baseline -> red -> work (503 retry does not burn budget) -> badPatch auto-preloads context -> goodPatch -> verify -> suite -> audit (sees both distant hunks!) -> done
  const j=f.start(input+'\ncalls: 4')
  j.op('approve')
  await j.step() // fetch
  await j.step() // baseline (fails missing anyio -> routes to plan)
  await j.step() // plan (steps = 1)
  await j.step() // setup (net:true, installs anyio)
  await j.step() // baseline (offline, passes!)
  await j.step() // red (offline, fails meaningfully)
  await j.step() // work -> throws offline -> status='retry', steps refunded back to 1!
  assert.equal(j.meta().status,'retry')
  assert.equal(j.meta().steps,1)
  f.advance(20000)
  await j.step() // work -> badPatch rejected, auto-populates p.read with lib/math.py! (steps = 2)
  assert.equal(f.jobs.inspect(uid,j.id).read[0].path,'lib/math.py')
  await j.until(m=>m.status==='done')
  assert.equal(j.meta().steps,4) // transient 503 did NOT consume any of the 4 calls!
  assert.ok(installed)
  assert.ok(auditSawBothHunks,'audit prompt must include both distant changed hunks')
  assert.match(purged,/^[a-f0-9]{32}$/)
  assert.equal(safeRepoText('password = self.default_password\napi_key = config.default_api_key\n'),true)
  assert.equal(safeRepoText('const apiKey = "12345678901234567890"'),false)
  const hunks=extractChangedHunks({'big.py':bigFile},{'big.py':bigFile.replace('__all__ = ["twice"]','__all__ = ["twice","x"]').replace('return x','return 2*x')},['big.py'])
  assert.equal(hunks[0].hunks.length,2)
  const baseLog='FAILED tests/test_cli.py::test_load_dotenv - AssertionError\n1 failed, 493 passed in 1.85s\n'
  const suiteOk='FAILED tests/test_cli.py::test_load_dotenv - AssertionError\n1 failed, 521 passed in 1.97s\n'
  const suiteRegressed='FAILED tests/test_cli.py::test_load_dotenv - AssertionError\nFAILED tests/test_app.py::test_route - AssertionError\n2 failed, 520 passed in 1.97s\n'
  assert.equal(nonRegressedOmittedSuite({omitted:8,goal:'Add rate limiting',initial:{code:1,log:baseLog}},suiteOk),true)
  assert.equal(nonRegressedOmittedSuite({omitted:0,goal:'Add rate limiting',initial:{code:1,log:baseLog}},suiteOk),false)
  assert.equal(nonRegressedOmittedSuite({omitted:8,goal:'Fix test_load_dotenv bug',initial:{code:1,log:baseLog}},suiteOk),false)
  assert.equal(nonRegressedOmittedSuite({omitted:8,goal:'Add rate limiting',initial:{code:1,log:baseLog}},suiteRegressed),false)
})
