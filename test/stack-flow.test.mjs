import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {setImmediate} from 'node:timers/promises'
import {createAgent} from '../api/agent.mjs'
import {projectIntent} from '../api/projects.mjs'
import {openStore} from '../api/store.mjs'
import {buildGuide,reviewGuide,hashFiles} from '../api/stack/compiler.mjs'
import {archive,createStack} from '../api/stack/service.mjs'

const uid='owner',bot='assistant'
const publish='یک وب‌اپ با ورود کاربر و دیتابیس بساز. عنوان، تعداد و قیمت واحد را بگیرد و جمع هزینه را نشان دهد. بعد منتشر کن.'
const privateApp='Build a web app with login and a database for items, quantities, prices and total cost. Do not publish it.'
const plan={
  package:'zod@4.6.7',title:'فهرست خرید',description:'هزینهٔ خرید',singular:'کالا',plural:'کالاها',
  fields:[
    {key:'title',label:'نام',type:'text',required:true},
    {key:'qty',label:'تعداد',type:'number',required:true,min:1},
    {key:'price',label:'قیمت واحد',type:'number',required:true,min:0}
  ],
  metrics:[{label:'جمع هزینه',unit:'تومان',operation:'sum',expression:'qty * price'}],
  cases:[{data:{title:'دفتر',qty:3,price:7},expected:[21]}]
}
const review={operations:['sum'],missing:[],cases:[{data:{title:'مداد',qty:4,price:5},expected:[20]}]}
const success={ok:true,tests:28,screenshot:'/9j/2Q==',log:'all checks passed'}
const conflict={status:409}
const missing={status:404}

// Exercise the normal chat, sealed approvals, stack compiler and worker response
// validation. Only the model, worker RPC and public deployment are simulated.
function fixture(t){
  const dir=mkdtempSync(join(tmpdir(),'stack-flow-'))
  const env={MASTER_SECRET:'fictional stack flow test secret'.repeat(2)}
  const store=openStore(dir,env)
  t.after(()=>{store.db.close();rmSync(dir,{recursive:true,force:true})})
  store.run('INSERT INTO accounts(id,name) VALUES (?,?)',uid,uid)
  store.run('INSERT INTO bots VALUES (?,?,?,?,?)',uid,bot,bot,bot,'')
  store.put(uid,'model',{model:'test',provider:'fixture',version:1})
  const calls=[],answers=[],jobs=[],results=[],releases=[],stops=[]
  const service=createStack(store,{
    baseUrl:'https://example.test',path:'mock',
    async runner(path,job,signal){
      assert.equal(job.op,'test')
      jobs.push({...job,signal})
      return await (results.shift()??success)
    },
    external:()=>assert.fail('External checks must not reach the network')
  })
  let live
  const stack={
    test:service.test,
    get:(owner,id)=>owner===uid&&live?.turn===id?live:null,
    async publish(owner,id,files,hash,signal){
      releases.push({owner,id,files,hash,signal})
      await stack.pending
      live={turn:id,url:'https://example.test/a/'+'a'.repeat(32)+'/',hash}
      return live
    },
    async stop(owner,id){stops.push({owner,id});live=null;return true}
  }
  const agent=createAgent({
    store,env,stack,channels:{status:()=>({gmail:{}})},preferences:{context:()=>['brief replies']},
    sites:{get:()=>null},forge:()=>assert.fail('Stack jobs must use the stack runner'),
    async complete({messages,tools}){
      calls.push({messages,tools,goal:JSON.parse(messages.at(-1).content)})
      return {role:'assistant',content:JSON.stringify(await answers.shift())}
    }
  })
  const turn=id=>agent.projects.attach(uid,agent.history(uid,bot)).find(t=>t.id===id)
  async function start(input=publish){
    const job=agent.start(uid,bot,input)
    await job.task
    const initial=turn(job.id)
    assert.equal(initial.project.kind,'stack')
    assert.equal(initial.approval.name,'project_start')
    return initial
  }
  const approve=step=>agent.decide(uid,step.id,step.approval.nonce,true)
  async function build(){
    answers.push(plan,review)
    const begin=await start()
    await approve(begin).task
    const ready=turn(begin.id)
    assert.equal(ready.approval.name,'project_publish')
    return ready
  }
  return {agent,store,stack,service,calls,answers,jobs,results,releases,stops,turn,start,approve,build}
}

function assertBlind(call,request,spec=plan){
  assert.deepEqual(call.messages.map(m=>m.role),['system','user'])
  assert.equal(call.messages[0].content,reviewGuide)
  assert.deepEqual(call.tools,[])
  assert.deepEqual(call.goal,{
    request,fields:spec.fields,metrics:spec.metrics.map(({label,unit})=>({label,unit}))
  })
}

test('Persian and English project intent distinguish database apps, static pages, terminals and questions',()=>{
  for(const input of [publish,privateApp,'یک برنامهٔ فول‌استک طراحی کن','Create a full-stack budget tracker',
    'یک سایت با ثبت‌نام بساز','Develop a website with a backend'])assert.equal(projectIntent(input),'stack',input)
  assert.equal(projectIntent('می‌خوام هزینه‌هام رو ببینم','stack'),'stack')
  assert.equal(projectIntent('یه وب‌اپ برای محاسبه هزینه بساز'),'web')
  assert.equal(projectIntent('Build a single-page website'),'web')
  assert.equal(projectIntent('Run the tests in a terminal'),'terminal')
  assert.equal(projectIntent('فقط توضیح بده چطور یک وب‌اپ با دیتابیس بسازم'),undefined)
  assert.equal(projectIntent('How to build an app with login?'),undefined)
  assert.equal(projectIntent('نرخ ارز را از صفحهٔ وب عمومی https://example.org/fx.txt بخوان و فایل گزارش را روی میزکار بساز'),undefined)
})

test('database and sign-in requirements can appear before or after the app name',()=>{
  for(const request of [
    'یک وب‌اپ با ورود بساز',
    'برای ورود کاربران یک وب‌اپ بساز',
    'برای ثبت‌نام و ورود اعضا یک وب‌سایت طراحی کن',
    'با پایگاه‌داده یک وب‌اپ طراحی کن',
    'Build a login web app',
    'Create a database-backed web application',
    'Build a web app with sign-in',
    'Develop a sign-up website'
  ])assert.equal(projectIntent(request),'stack',request)
})

test('negated feature lists and Persian data entry do not imply account or database access',()=>{
  for(const request of [
    'یک وب‌اپ بدون دیتابیس بساز',
    'یک وب‌اپ بدون بک‌اند، دیتابیس یا ورود کاربر بساز',
    'یک وب‌سایت بدون نیاز به ثبت‌نام یا ورود بساز',
    'یک وب‌اپ بساز، دیتابیس لازم نیست.',
    'یک وب‌اپ با ورودی عددی بساز',
    'برای ورود اطلاعات یک وب‌اپ طراحی کن',
    'Build a web app without a backend, database or login',
    'Build a static website. No database.',
    'Create a login-free web app',
    'Build a web app with no sign-in, signup, or backend'
  ])assert.equal(projectIntent(request),'web',request)
  assert.equal(projectIntent('بدون لاگین یک وب‌اپ با دیتابیس بساز'),'stack')
  assert.equal(projectIntent('Build a website with a database but no login'),'stack')
  assert.equal(projectIntent('Build a web app without login, with a database'),'stack')
  assert.equal(projectIntent('Build a database-backed web app','web'),'web')
  assert.equal(projectIntent('یک وب‌اپ بدون دیتابیس بساز','stack'),'stack')
})

test('only the owner can start and separately publish the independently reviewed and tested build',async t=>{
  const f=fixture(t)
  f.answers.push(plan,review)
  const begin=await f.start()
  const {id}=begin
  assert.equal(begin.status,'waiting')
  assert.equal(f.calls.length,0)
  assert.equal(f.jobs.length,0)
  assert.throws(()=>f.agent.decide('other',id,begin.approval.nonce,true),conflict)
  await f.approve(begin).task
  const ready=f.turn(id)
  assert.equal(ready.status,'waiting')
  assert.equal(ready.approval.name,'project_publish')
  assert.notEqual(ready.approval.nonce,begin.approval.nonce)
  assert.equal(ready.project.preview,true)
  assert.equal(ready.project.steps,2)
  assert.equal(ready.project.tests,success.tests)
  assert.equal(ready.project.url,undefined)
  assert.equal(f.releases.length,0)
  assert.equal(f.calls.length,2)
  assert.equal(f.calls[0].messages[0].content,buildGuide)
  assert.deepEqual(f.calls[0].goal,{request:publish,preferences:['brief replies']})
  assertBlind(f.calls[1],publish)
  assert.equal(f.jobs.length,1)
  const {files,build}=f.jobs[0]
  assert.equal(build,hashFiles(files))
  assert.deepEqual(JSON.parse(files['checks.json']).cases,[...plan.cases,...review.cases])
  assert.match(files['domain.mjs'],/Number\(d\["qty"\]/)
  assert.equal(f.agent.projects.source(uid,id,'domain.mjs',true),files['domain.mjs'])
  assert.throws(()=>f.agent.projects.source('other',id,'domain.mjs'),missing)
  assert.throws(()=>f.approve(begin),conflict)
  assert.throws(()=>f.agent.decide('other',id,ready.approval.nonce,true),conflict)
  assert.equal(f.releases.length,0)
  const release=f.approve(ready)
  assert.throws(()=>f.approve(ready),conflict)
  await release.task
  const done=f.turn(id)
  assert.equal(done.status,'done')
  assert.equal(f.releases.length,1)
  assert.equal(f.releases[0].owner,uid)
  assert.equal(f.releases[0].id,id)
  assert.equal(f.releases[0].hash,build)
  assert.deepEqual(f.releases[0].files,files)
  assert.equal(done.project.url,f.stack.get(uid,id).url)
  assert.ok(done.output.includes(done.project.url))
  assert.equal(f.calls.length,2)
  assert.equal(f.jobs.length,1)
  await f.agent.projects.unpublish(uid,id)
  assert.deepEqual(f.stops,[{owner:uid,id}])
  assert.equal(f.turn(id).project.url,undefined)
  assert.doesNotMatch(f.turn(id).output,/https:/)
  assert.equal(f.agent.projects.source(uid,id,'app.json',true),files['app.json'])
})

test('review omissions and failed runtime checks trigger repairs preserving the independent test when the contract stays unchanged',async t=>{
  const f=fixture(t)
  const incomplete={...plan,fields:[plan.fields[0],plan.fields[2]],
    metrics:[{...plan.metrics[0],expression:'price'}],cases:[{data:{title:'دفتر',price:7},expected:[7]}]}
  const incorrect={...plan,metrics:[{...plan.metrics[0],expression:'qty + price'}],
    cases:[{...plan.cases[0],expected:[10]}]}
  f.answers.push(incomplete,{missing:['Quantity is required'],cases:[]},incorrect,review,plan)
  f.results.push({ok:false,tests:3,log:'example mismatch, expected 20 received 9'})
  const start=await f.start(privateApp)
  await f.approve(start).task
  const done=f.turn(start.id)
  assert.equal(done.status,'done')
  assert.equal(done.approval,null)
  assert.equal(done.project.steps,5)
  assert.equal(done.project.tests,success.tests)
  assert.equal(done.project.preview,true)
  assert.equal(done.project.url,undefined)
  assert.equal(f.releases.length,0)
  assert.equal(f.calls.length,5)
  assertBlind(f.calls[1],privateApp,incomplete)
  assert.match(f.calls[2].goal.feedback,/Quantity is required/)
  assert.deepEqual(f.calls[2].goal.lastAttempt,incomplete)
  assertBlind(f.calls[3],privateApp,incorrect)
  assert.match(f.calls[4].goal.feedback,/expected 20 received 9/)
  assert.deepEqual(f.calls[4].goal.lastAttempt,incorrect)
  assert.equal(f.jobs.length,2)
  const [failed,passed]=f.jobs
  assert.notEqual(failed.build,passed.build)
  assert.deepEqual(JSON.parse(failed.files['checks.json']).cases,[...incorrect.cases,...review.cases])
  assert.deepEqual(JSON.parse(passed.files['checks.json']).cases,[...plan.cases,...review.cases])
  const project=f.agent.projects.state(uid,start.id).project
  assert.equal(project.build,passed.build)
  assert.deepEqual(Buffer.from(project.bundle,'base64'),archive(passed.files,passed.build))
  assert.match(done.project.log,/example mismatch/)
})

test('the blind check catches average versus sum even when all single-row examples agree',async t=>{
  const f=fixture(t)
  const wrong={...plan,metrics:[{...plan.metrics[0],operation:'average'}]}
  f.answers.push(wrong,review,plan,review)
  const begin=await f.start(privateApp)
  await f.approve(begin).task
  assert.equal(f.turn(begin.id).status,'done')
  assert.match(f.calls[2].goal.feedback,/aggregation check disagrees/)
  assert.equal(f.jobs.length,1)
  assert.equal(JSON.parse(f.jobs[0].files['app.json']).metrics[0].operation,'sum')
})
test('a different approval hash or changed files cannot release the preview',async t=>{
  const f=fixture(t)
  const ready=await f.build()
  const {id}=ready
  // Simulate resuming from the wrong approval checkpoint with a valid nonce.
  const key=uid+'/'+id
  const state=f.store.open(key,f.store.get('SELECT state FROM turns WHERE id=?',id).state)
  assert.equal(state.pending.args.hash,f.jobs[0].build)
  state.pending.args.hash='0'.repeat(64)
  f.store.run('UPDATE turns SET state=? WHERE id=?',f.store.seal(key,state),id)
  await f.approve(ready).task
  assert.equal(f.turn(id).status,'failed')
  assert.equal(f.releases.length,0)
  const {build,files}=f.jobs[0]
  const changed={...files,'domain.mjs':files['domain.mjs']+'\n'}
  await assert.rejects(f.service.publish(uid,id,changed,build,new AbortController().signal),conflict)
  assert.throws(()=>archive(changed,build),conflict)
  assert.equal(f.service.get(uid,id),null)
  await f.agent.resume(uid,id).task
  const again=f.turn(id)
  assert.equal(again.approval.name,'project_publish')
  assert.notEqual(again.approval.nonce,ready.approval.nonce)
  f.agent.decide(uid,id,again.approval.nonce,false)
  assert.equal(f.turn(id).status,'declined')
  assert.equal(f.releases.length,0)
  assert.equal(f.calls.length,2)
})

test('incomplete worker evidence never becomes a preview and resume reruns only the saved checks',async t=>{
  const f=fixture(t)
  f.answers.push(plan,review)
  f.results.push({...success,tests:1})
  const start=await f.start(privateApp)
  await f.approve(start).task
  const failed=f.turn(start.id)
  assert.equal(failed.status,'failed')
  assert.equal(failed.project.preview,false)
  assert.deepEqual(failed.project.files,[])
  assert.throws(()=>f.agent.projects.source(uid,start.id,'app.json',true),missing)
  await f.agent.resume(uid,start.id).task
  assert.equal(f.turn(start.id).status,'done')
  assert.equal(f.jobs.length,2)
  assert.equal(f.jobs[1].build,f.jobs[0].build)
  assert.equal(f.calls.length,2)
  assert.equal(f.releases.length,0)
})

test('three empty reviews stop the project before any worker run or publication',async t=>{
  const f=fixture(t)
  for(let n=0;n<3;n++)f.answers.push(plan,{missing:[],cases:[]})
  const start=await f.start()
  await f.approve(start).task
  const failure=f.turn(start.id)
  assert.equal(failure.status,'failed')
  assert.equal(failure.approval,null)
  assert.equal(failure.project.retry,true)
  assert.equal(failure.project.preview,false)
  assert.equal(f.calls.length,6)
  for(const n of [1,3,5])assertBlind(f.calls[n],publish)
  assert.equal(f.jobs.length,0)
  assert.equal(f.releases.length,0)
})

test('cancellation during review prevents late model output from starting a test',async t=>{
  const f=fixture(t),late=Promise.withResolvers()
  f.answers.push(plan,late.promise)
  const start=await f.start()
  const work=f.approve(start)
  await setImmediate()
  assert.equal(f.calls.length,2)
  f.agent.cancel(uid,start.id)
  late.resolve(review)
  await work.task
  assert.equal(f.turn(start.id).status,'declined')
  assert.equal(f.turn(start.id).project.preview,false)
  assert.equal(f.jobs.length,0)
  assert.equal(f.releases.length,0)
})

test('cancellation during release revokes even a late successful launch',async t=>{
  const f=fixture(t),late=Promise.withResolvers()
  const ready=await f.build()
  f.stack.pending=late.promise
  const work=f.approve(ready)
  await setImmediate()
  assert.equal(f.releases.length,1)
  f.agent.cancel(uid,ready.id)
  assert.equal(f.releases[0].signal.aborted,true)
  late.resolve()
  await work.task
  assert.equal(f.turn(ready.id).status,'declined')
  assert.equal(f.turn(ready.id).project.url,undefined)
  assert.equal(f.stack.get(uid,ready.id),null)
  assert.deepEqual(f.stops,[{owner:uid,id:ready.id}])
})
