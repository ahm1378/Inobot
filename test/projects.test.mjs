import {test} from 'node:test'
import assert from 'node:assert/strict'
import {EventEmitter} from 'node:events'
import {mkdirSync,mkdtempSync,rmSync} from 'node:fs'
import net from 'node:net'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {setImmediate} from 'node:timers/promises'
import {createAgent} from '../api/agent.mjs'
import {createForge} from '../api/forge.mjs'
import {createSites} from '../api/sites.mjs'
import {openStore} from '../api/store.mjs'

const uid='owner',bot='assistant'
const conflict={status:409},missing={status:404}
const first={files:[{name:'values.txt',text:'6 7'}],commands:['cat values.txt'],finish:false}
const final={files:[{name:'result.txt',text:'42'}],commands:['test "$(cat result.txt)" = 42'],finish:true}
const page={
  html:`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"></head>
    <body><button id="inc">Add</button><output id="count">0</output><script>
    document.getElementById('inc').addEventListener('click',()=>{document.getElementById('count').textContent='1'})
    </script></body></html>`,
  checks:[{op:'click',selector:'#inc'},{op:'expect',selector:'#count',value:'1'}]
}
const build='Build a web app with a button and publish it'
const terminal='در ترمینال حاصل ضرب ۶ و ۷ رو حساب کن'

// Keep the real length-prefixed forge client and its response validation.
// The in-memory peer only returns fixtures. No socket or process is opened.
function mockWorker(t,f){
  t.mock.method(net,'createConnection',({signal})=>{
    const socket=new EventEmitter()
    socket.setTimeout=()=>{}
    socket.destroy=error=>socket.emit('error',error)
    let length
    socket.write=data=>{
      if(length===undefined){length=data.readUInt32BE();return}
      assert.equal(length,data.length)
      const job=JSON.parse(data)
      f.jobs.push(job)
      f.signals.push(signal)
      const tests=job.commands.length+(job.mode==='web'?2*(1+job.checks.length):0)
      Promise.resolve(f.results.shift()).then(overrides=>{
        const reply={ok:true,files:job.files,tests,log:'checked',...overrides}
        const bytes=Buffer.from(JSON.stringify(reply))
        socket.emit('data',bytes.subarray(0,10))
        socket.emit('data',bytes.subarray(10))
        socket.emit('end')
        socket.emit('close')
      })
    }
    queueMicrotask(()=>socket.emit('connect'))
    return socket
  })
}

function publicPage(sites,url){
  const res={headers:{},setHeader(k,v){this.headers[k]=v},end(body){this.body=body}}
  sites.serve({method:'GET'},res,new URL(url).pathname)
  return new Response(res.body,{status:res.statusCode,headers:res.headers})
}

function fixture(t){
  const dir=mkdtempSync(join(tmpdir(),'project-chat-'))
  const env={MASTER_SECRET:'fictional project test key'.repeat(2)}
  const f={calls:[],answers:[],jobs:[],signals:[],results:[],verified:[]}
  mockWorker(t,f)
  const stores=[]
  t.after(()=>{
    for(const store of stores)store.db.close()
    rmSync(dir,{recursive:true,force:true})
  })
  let version=0
  function open(path){
    const store=openStore(path,env)
    stores.push(store)
    const sites=createSites(store,{baseUrl:'https://example.test'})
    const agent=createAgent({
      env,store,sites,forge:createForge('fixture'),channels:{status:()=>({gmail:{}})},
      preferences:{context:id=>['style-'+id]},
      async complete({messages,tools}){
        f.calls.push({messages,tools})
        const value=await f.answers.shift()
        return {role:'assistant',content:typeof value==='string'?value:JSON.stringify(value)}
      },
      async verifySite(url,opts){
        f.verified.push({url,opts})
        return f.verify?.(url)??publicPage(sites,url)
      }
    })
    function turn(id){
      return agent.projects.attach(uid,agent.history(uid,bot)).find(t=>t.id===id)
    }
    async function start(input){
      const job=agent.start(uid,bot,input)
      await job.task
      return turn(job.id)
    }
    const approve=t=>agent.decide(uid,t.id,t.approval.nonce,true)
    // Take an independent disk snapshot, including the last sealed checkpoint.
    // A late answer from the original mock can never reach the recovered DB.
    function restart(){
      const path=join(dir,'restart-'+(++version))
      mkdirSync(path)
      store.run('VACUUM INTO ?',join(path,'hamrah.sqlite'))
      const next=open(path)
      next.agent.recover()
      return next
    }
    return {store,agent,sites,turn,start,approve,restart}
  }
  const app=open(dir)
  for(const id of [uid,'other']){
    app.store.run('INSERT INTO accounts(id,name) VALUES (?,?)',id,id)
    app.store.run('INSERT INTO bots VALUES (?,?,?,?,?)',id,bot,bot,bot,'')
    app.store.put(id,'model',{model:'test',provider:'fixture',version:1})
  }
  return Object.assign(f,app)
}

test('terminal chat waits for its owner and carries verified workspace and output across steps',async t=>{
  const f=fixture(t)
  f.answers.push(first,final)
  f.results.push({log:'values 6 7',files:{'values.txt':'6 7','generated.txt':'from worker'}})
  const turn=await f.start(terminal)
  const {id,approval}=turn
  assert.equal(turn.status,'waiting')
  assert.equal(approval.name,'project_start')
  assert.equal(turn.project.kind,'terminal')
  assert.equal(f.calls.length,0)
  assert.equal(f.jobs.length,0)
  assert.throws(()=>f.agent.decide('other',id,approval.nonce,true),conflict)
  assert.throws(()=>f.agent.decide(uid,id,'wrong',true),conflict)
  assert.throws(()=>f.agent.cancel('other',id),conflict)
  const job=f.approve(turn)
  assert.throws(()=>f.approve(turn),conflict)
  await job.task
  const done=f.turn(id)
  assert.equal(done.status,'done')
  assert.equal(done.project.steps,2)
  assert.equal(done.project.tests,2)
  assert.match(done.output,/42/)
  assert.match(done.project.log,/values 6 7/)
  assert.equal(f.calls.length,2)
  const second=JSON.parse(f.calls[1].messages.at(-1).content)
  assert.equal(second.request,terminal)
  assert.deepEqual(second.stylePreferences,['style-owner'])
  assert.match(second.terminalOutput,/values 6 7/)
  assert.equal(Object.fromEntries(second.workspace)['generated.txt'],'from worker')
  assert.deepEqual(f.calls.map(c=>c.tools),[[],[]])
  assert.deepEqual(f.jobs[1].files,{'values.txt':'6 7','generated.txt':'from worker','result.txt':'42'})
  assert.equal(f.agent.projects.source(uid,id,'result.txt'),'42')
  assert.throws(()=>f.agent.projects.source('other',id,'result.txt'),missing)
  assert.throws(()=>f.agent.projects.source(uid,id,'result.txt',true),missing)
  assert.throws(()=>f.agent.resume(uid,id),conflict)
  assert.equal(f.agent.projects.attach('other',[{id}])[0].project,undefined)
  assert.equal(f.store.get('SELECT state FROM turns WHERE id=?',id).state,null)
  f.store.run('DELETE FROM turns WHERE uid=? AND id=?',uid,id)
  assert.throws(()=>f.agent.projects.source(uid,id,'result.txt'),missing)
})

test('a failed check is repaired without carrying unverified files into the next job',async t=>{
  const f=fixture(t)
  f.answers.push(first,final,final)
  f.results.push({log:'first check'},{
    ok:false,tests:0,error:'failed',log:'expected 42',files:{'wrong.txt':'unverified'}
  })
  const turn=await f.start(terminal)
  await f.approve(turn).task
  const done=f.turn(turn.id)
  assert.equal(done.status,'done')
  assert.equal(done.project.tests,2)
  assert.equal(done.project.steps,3)
  assert.deepEqual(done.project.files,['values.txt','result.txt'])
  assert.deepEqual(f.jobs[2].files,{'values.txt':'6 7','result.txt':'42'})
  const retry=JSON.parse(f.calls[2].messages.at(-1).content)
  assert.match(retry.issue,/failed/i)
  assert.match(retry.terminalOutput,/expected 42/)
  assert.deepEqual(retry.workspace,[['values.txt','6 7']])
})

test('a terminal result printed only to stdout is included in the final reply',async t=>{
  const f=fixture(t)
  f.answers.push({files:[],commands:['echo $((6 * 7))'],finish:true})
  f.results.push({log:'42\n'})
  const turn=await f.start(terminal)
  await f.approve(turn).task
  const done=f.turn(turn.id)
  assert.equal(done.status,'done')
  assert.match(done.output,/42/)
  assert.deepEqual(done.project.files,[])
})

test('web publishing needs a second approval on the tested preview, survives restart and can be revoked',async t=>{
  const f=fixture(t)
  f.answers.push(page)
  const turn=await f.start(build)
  const {id}=turn
  assert.throws(()=>f.agent.projects.source(uid,id,'index.html',true),missing)
  await f.approve(turn).task
  const ready=f.turn(id)
  assert.equal(ready.status,'waiting')
  assert.equal(ready.approval.name,'project_publish')
  assert.notEqual(ready.approval.nonce,turn.approval.nonce)
  assert.equal(ready.project.preview,true)
  assert.equal(ready.project.tests,7)
  assert.deepEqual(f.jobs[0].checks,page.checks)
  assert.equal(f.agent.projects.source(uid,id,'index.html',true),page.html)
  assert.equal(f.sites.get(uid,id),null)
  assert.equal(f.verified.length,0)
  const next=f.restart()
  assert.throws(()=>next.approve(turn),conflict)
  assert.throws(()=>next.agent.decide('other',id,ready.approval.nonce,true),conflict)
  await next.approve(ready).task
  const done=next.turn(id)
  const url=done.project.url
  assert.equal(done.status,'done')
  assert.ok(url&&done.output.includes(url))
  assert.equal(f.verified.length,1)
  assert.equal(f.verified[0].url,url)
  assert.equal(f.verified[0].opts.redirect,'error')
  assert.equal(f.calls.length,1)
  assert.equal(f.jobs.length,1)
  assert.equal(await publicPage(next.sites,url).text(),page.html)
  assert.throws(()=>next.agent.projects.unpublish('other',id),missing)
  next.agent.projects.unpublish(uid,id)
  assert.equal(publicPage(next.sites,url).status,404)
  assert.equal(next.turn(id).project.url,undefined)
  assert.ok(!next.turn(id).output.includes(url))
  assert.equal(next.agent.projects.source(uid,id,'index.html',true),page.html)
})

test('invalid web plans and incomplete or altered test results never become previews',async t=>{
  const f=fixture(t)
  f.answers.push({...page,checks:[page.checks[1]]},page,page)
  f.results.push({tests:6},{files:{'index.html':page.html+' '}})
  const turn=await f.start('Build a web app but do not publish it')
  const {id}=turn
  await f.approve(turn).task
  const failed=f.turn(id)
  assert.equal(failed.status,'failed')
  assert.equal(failed.project.preview,false)
  assert.equal(failed.project.tests,0)
  assert.equal(failed.project.retry,true)
  assert.equal(f.calls.length,3)
  assert.equal(f.jobs.length,2)
  assert.throws(()=>f.agent.projects.source(uid,id,'index.html'),missing)
  assert.throws(()=>f.agent.resume('other',id),missing)
  f.answers.push(page)
  await f.agent.resume(uid,id).task
  assert.equal(f.turn(id).status,'done')
  assert.equal(f.turn(id).project.preview,true)
  assert.equal(f.turn(id).project.tests,7)
  assert.equal(f.sites.get(uid,id),null)
  assert.equal(f.verified.length,0)
})

test('failed public content verification rolls back the site and requires fresh publication consent',async t=>{
  const f=fixture(t)
  f.answers.push(page)
  f.verify=()=>new Response('wrong version',{headers:{
    'Content-Type':'text/html','Content-Security-Policy':'sandbox allow-scripts'
  }})
  const turn=await f.start(build)
  const {id}=turn
  await f.approve(turn).task
  const ready=f.turn(id)
  await f.approve(ready).task
  assert.equal(f.turn(id).status,'failed')
  assert.equal(publicPage(f.sites,f.verified[0].url).status,404)
  assert.equal(f.agent.projects.source(uid,id,'index.html',true),page.html)
  await f.agent.resume(uid,id).task
  const consent=f.turn(id).approval
  assert.equal(consent.name,'project_publish')
  assert.notEqual(consent.nonce,ready.approval.nonce)
  f.agent.decide(uid,id,consent.nonce,false)
  assert.equal(f.turn(id).status,'declined')
  assert.equal(f.sites.get(uid,id),null)
  assert.equal(f.verified.length,1)
  assert.equal(f.calls.length,1)
  assert.equal(f.jobs.length,1)
})

test('verification resumes on the same URL after restart and a delayed response cannot undo revocation',async t=>{
  const f=fixture(t)
  const pending=Promise.withResolvers()
  f.answers.push(page)
  f.verify=()=>pending.promise
  const turn=await f.start(build)
  const {id}=turn
  await f.approve(turn).task
  const checking=f.approve(f.turn(id))
  await setImmediate()
  const url=f.sites.get(uid,id).url
  f.verify=undefined
  const next=f.restart()
  // On the original snapshot the owner revokes the URL after the verifier
  // fetched its contents. The restarted copy finishes verification normally.
  const delayed=publicPage(f.sites,url)
  f.agent.projects.unpublish(uid,id)
  pending.resolve(delayed)
  await checking.task
  await setImmediate()
  assert.equal(f.sites.get(uid,id),null)
  assert.equal(f.turn(id).status,'failed')
  assert.ok(!f.turn(id).output.includes(url))
  assert.equal(next.turn(id).status,'done')
  assert.equal(next.turn(id).approval,null)
  assert.deepEqual(f.verified.map(v=>v.url),[url,url])
  assert.equal(next.turn(id).project.url,url)
  assert.equal(next.sites.list(uid).length,1)
  assert.equal(f.calls.length,1)
  assert.equal(f.jobs.length,1)
})

test('a project waiting for approval or running a test remains isolated from parallel replies',async t=>{
  const f=fixture(t)
  const pending=Promise.withResolvers()
  f.answers.push(final,'A triangle has three sides.')
  f.results.push(pending.promise)
  const turn=await f.start(terminal)
  const {id}=turn
  const local=f.agent.reply(uid,bot,'ادامه بده',id)
  assert.equal(f.turn(local).status,'done')
  assert.deepEqual(f.turn(id).approval,turn.approval)
  assert.equal(f.calls.length,0)
  const job=f.approve(turn)
  await setImmediate()
  assert.equal(f.jobs.length,1)
  assert.throws(()=>f.agent.reply('other',bot,'hi',id),conflict)
  const status=f.agent.reply(uid,bot,'تا کجا رسیدی؟',id)
  assert.ok(f.turn(status).output.includes(f.turn(id).stage))
  const question=f.agent.reply(uid,bot,'How many sides does a triangle have?',id)
  await setImmediate()
  assert.equal(f.turn(question).output,'A triangle has three sides.')
  assert.equal(f.turn(id).status,'running')
  assert.deepEqual(f.calls[1].tools,[])
  assert.ok(!JSON.stringify(f.calls[1].messages).includes(terminal))
  f.agent.cancel(uid,id)
  assert.equal(f.signals[0].aborted,true)
  pending.resolve({})
  await job.task
  assert.equal(f.turn(id).status,'declined')
  assert.deepEqual(f.turn(id).project.files,[])
  assert.equal(f.turn(question).status,'done')
  assert.throws(()=>f.agent.reply(uid,bot,'status',id),conflict)
})

test('a restart during inference never repeats a potentially billed call without explicit resume',async t=>{
  const f=fixture(t)
  const pending=Promise.withResolvers()
  f.answers.push(pending.promise,final)
  const turn=await f.start(terminal)
  const {id}=turn
  const job=f.approve(turn)
  await setImmediate()
  assert.equal(f.calls.length,1)
  const next=f.restart()
  f.agent.cancel(uid,id)
  pending.resolve(final)
  await job.task
  assert.equal(next.turn(id).status,'failed')
  assert.equal(next.turn(id).project.retry,true)
  assert.equal(f.calls.length,1)
  assert.equal(f.jobs.length,0)
  await next.agent.resume(uid,id).task
  assert.equal(next.turn(id).status,'done')
  assert.equal(f.calls.length,2)
  assert.equal(f.jobs.length,1)
})

test('a restart while the offline worker is busy replays the saved job without another model call',async t=>{
  const f=fixture(t)
  const pending=Promise.withResolvers()
  f.answers.push(final)
  f.results.push(pending.promise)
  const turn=await f.start(terminal)
  const job=f.approve(turn)
  await setImmediate()
  assert.equal(f.jobs.length,1)
  const next=f.restart()
  f.agent.cancel(uid,turn.id)
  pending.resolve({})
  await job.task
  await setImmediate()
  assert.equal(next.turn(turn.id).status,'done')
  assert.equal(next.turn(turn.id).project.tests,1)
  assert.deepEqual(f.jobs,[f.jobs[0],f.jobs[0]])
  assert.equal(f.calls.length,1)
})

test('declining the initial request or replacing the model cannot authorize execution',async t=>{
  const f=fixture(t)
  const first=await f.start(terminal)
  f.agent.decide(uid,first.id,first.approval.nonce,false)
  assert.equal(f.turn(first.id).status,'declined')
  assert.throws(()=>f.agent.resume(uid,first.id),conflict)
  const next=await f.start(terminal)
  f.store.put(uid,'model',{model:'different',provider:'fixture',version:2})
  await f.approve(next).task
  assert.equal(f.turn(next.id).status,'failed')
  assert.throws(()=>f.agent.resume(uid,next.id),conflict)
  assert.equal(f.calls.length,0)
  assert.equal(f.jobs.length,0)
})

test('unsafe file names from the model and the worker cannot enter the saved workspace',async t=>{
  const f=fixture(t)
  f.answers.push({...first,files:[{name:'../note.txt',text:'invalid'}]},final)
  f.results.push({files:{'../note.txt':'invalid'}})
  const turn=await f.start(terminal)
  await f.approve(turn).task
  assert.equal(f.calls.length,2)
  assert.equal(f.jobs.length,1)
  assert.deepEqual(f.jobs[0].files,{'result.txt':'42'})
  assert.equal(f.turn(turn.id).status,'failed')
  assert.deepEqual(f.turn(turn.id).project.files,[])
  assert.throws(()=>f.agent.projects.source(uid,turn.id,'../note.txt'),missing)
})

test('explicit two-stage jobs cannot finish before seeing the first real command output',async t=>{
  const f=fixture(t)
  f.answers.push({...first,finish:true},final)
  f.results.push({log:'first execution succeeded'})
  const start=await f.start('با ترمینال در دو مرحله حساب کن')
  await f.approve(start).task
  assert.equal(f.turn(start.id).status,'done')
  assert.equal(f.jobs.length,2)
  assert.match(JSON.stringify(f.calls[1]),/first execution succeeded/)
  assert.equal(f.jobs[1].files['values.txt'],'6 7')
})

test('revision reuses only a completed project of the same owner and never overwrites it',async t=>{
  const f=fixture(t)
  const html=page.html.replace('Add','Increment')
  f.answers.push(page,{...page,html})
  const original=await f.start('Build a web app without publishing')
  const revise=(account,kind)=>f.agent.start(account,bot,'Change the title',false,false,null,undefined,kind,true,original.id)
  assert.throws(()=>revise(uid,'web'),conflict)
  await f.approve(original).task
  assert.equal(f.turn(original.id).status,'done')
  assert.throws(()=>revise('other','web'),missing)
  assert.throws(()=>revise(uid,'terminal'),missing)
  const next=revise(uid,'web')
  await next.task
  const turn=f.turn(next.id)
  assert.equal(turn.approval.name,'project_start')
  await f.approve(turn).task
  assert.equal(JSON.parse(f.calls[1].messages.at(-1).content).workspace[0][1],page.html)
  assert.equal(f.agent.projects.source(uid,original.id,'index.html'),page.html)
  assert.equal(f.agent.projects.source(uid,next.id,'index.html'),html)
  assert.deepEqual(f.sites.list(uid),[])
})

test('long tasks keep their files and cross the eighth step only with approval or explicit extended scope',async t=>{
  const f=fixture(t)
  for(const extended of [false,true]){
    f.answers.push(...Array(8).fill(first),final)
    const start=await f.start('با ترمینال تست کن'+(extended?' و تا آخر ادامه بده':''))
    assert.match(start.approval.details.scope,extended?/۶۴/:/۸/)
    await f.approve(start).task
    const turn=f.turn(start.id)
    if(!extended){
      assert.equal(turn.approval.name,'project_continue')
      assert.equal(f.jobs.length,8)
      await f.approve(turn).task
    }
    const done=f.turn(start.id)
    assert.equal(done.status,'done')
    assert.equal(done.project.steps,9)
    assert.match(done.output,/42/)
  }
})
