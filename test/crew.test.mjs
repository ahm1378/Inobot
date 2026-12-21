import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,rmSync} from 'node:fs'
import {ServerResponse} from 'node:http'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {Readable} from 'node:stream'
import {setImmediate} from 'node:timers/promises'
import {createApp} from '../api/server.mjs'

const bot='assistant'
const goal='Compare the two independent calculations for the final report.'
const workflow=[
  {bot:'developer',kind:'compute',task:'Find the sum of 2 and 3.'},
  {bot:'researcher',kind:'compute',task:'Find the product of 7 and 11.'}
]
const scripts=['2 + 3','7 * 11'].map((expr,n)=>[
  'import json','value = '+expr,'assert value == '+[5,77][n],
  'with open("result.json","w") as out: json.dump({"value": value},out)'
].join('\n'))
const text=content=>({role:'assistant',content})
const program=n=>text(JSON.stringify({code:scripts[n]}))
const output=n=>({ok:true,tests:1,files:{'task.py':scripts[n],'result.json':JSON.stringify({value:[5,77][n]})}})
const proof='The product is 77 and the sum is 5.'
const payload=call=>JSON.parse(call.messages.at(-1).content)

// Exercise the actual HTTP request listener, cookies, database and budget.
// The provider and executor are controlled independently. No socket is opened.
function fixture(t){
  const dir=mkdtempSync(join(tmpdir(),'crew-http-'))
  const env={DATA_DIR:dir,OPENROUTER_API_KEY:'synthetic',DEFAULT_MODEL:'test/offline'}
  const replies=[],results=[],calls=[],jobs=[]
  const opts={
    async fetch(){throw Error('unexpected network request')},
    async complete({messages,tools,signal,onUsage}){
      calls.push({messages:structuredClone(messages),tools:structuredClone(tools),signal})
      onUsage(0.0001)
      if(!replies.length)throw Error('unexpected inference')
      return replies.shift()
    },
    async forge(job,signal){
      jobs.push({job:structuredClone(job),signal})
      if(!results.length)throw Error('unexpected execution')
      return results.shift()
    }
  }
  let app=createApp(env,opts)
  const close=()=>{app.server.emit('close');app.store.db.close()}
  t.after(()=>{close();rmSync(dir,{recursive:true,force:true})})
  const cookies={}
  for(const uid of ['owner','other']){
    app.store.run('INSERT INTO accounts(id,name) VALUES (?,?)',uid,uid)
    for(const id of [bot,'developer','researcher']){
      app.store.run('INSERT INTO bots VALUES (?,?,?,?,?)',uid,id,uid+'-'+id,id,'private bot instructions')
    }
    cookies[uid]='hamrah='+app.store.session(uid)
  }
  app.store.run('INSERT INTO bots VALUES (?,?,?,?,?)','other','other-only','private bot','writer','')
  app.store.run("INSERT INTO turns(id,uid,bot,input,output,created,status) VALUES ('old','owner',?,'private previous request','private previous answer',0,'done')",bot)
  app.memory.remember('owner',{predicate:'private memory',object:'private account value'})
  async function send(path,body,user='owner'){
    const post=body!==undefined
    const req=Readable.from(post?[Buffer.from(JSON.stringify(body))]:[])
    Object.assign(req,{method:post?'POST':'GET',url:'/api/'+path,socket:{remoteAddress:'127.0.0.1'},
      headers:{host:new URL(app.baseUrl).host,cookie:cookies[user],
        ...(post?{origin:app.baseUrl,'content-type':'application/json'}:{})}})
    const res=new ServerResponse(req)
    const raw=await new Promise(resolve=>{
      res.end=data=>{res.finished=true;resolve(data)}
      app.server.emit('request',req,res)
    })
    return {status:res.statusCode,data:JSON.parse(raw)}
  }
  const history=async(user='owner')=>{
    const response=await send('history?bot='+bot,undefined,user)
    assert.equal(response.status,200)
    return response.data.turns.filter(t=>t.id!=='old')
  }
  const latest=async()=>{
    await setImmediate()
    return (await history()).at(-1)
  }
  const start=async(rows=workflow)=>{
    const response=await send('chat',{bot,input:goal,project:'team',workflow:rows})
    assert.equal(response.status,200,JSON.stringify(response.data))
    const turn=await latest()
    assert.equal(turn.id,response.data.id)
    assert.equal(turn.status,'waiting')
    assert.equal(turn.approval.name,'crew_start')
    return turn
  }
  const decide=(turn,allow=true,user)=>send('decide',{id:turn.id,nonce:turn.approval.nonce,allow},user)
  const approve=async turn=>{
    assert.equal((await decide(turn)).status,200)
    await setImmediate()
  }
  const restart=async()=>{
    // Leave any blocked fake responses unresolved, as if their process exited.
    close()
    app=createApp(env,opts)
    await setImmediate()
  }
  return {get app(){return app},calls,jobs,replies,results,start,send,history,latest,decide,approve,restart}
}

test('two approved team members plan and run concurrently in isolated contexts, then merge in assignment order',async t=>{
  const h=fixture(t)
  const models=[Promise.withResolvers(),Promise.withResolvers()]
  const executions=[Promise.withResolvers(),Promise.withResolvers()]
  h.replies.push(...models.map(r=>r.promise),text(proof))
  h.results.push(...executions.map(r=>r.promise))
  const turn=await h.start()
  assert.ok(turn.approval.details.first.includes(workflow[0].task))
  assert.ok(turn.approval.details.second.includes(workflow[1].task))
  assert.equal(turn.approval.details.goal,goal)
  assert.equal(h.calls.length,0)
  assert.equal(h.jobs.length,0)
  assert.equal((await h.decide(turn,true,'other')).status,409)
  assert.equal((await h.send('cancel',{id:turn.id},'other')).status,409)
  assert.equal((await h.decide({...turn,approval:{nonce:turn.id}})).status,409)
  await h.approve(turn)
  assert.equal((await h.decide(turn)).status,409)
  // Both requests must be pending before either response is released.
  assert.equal(h.calls.length,2)
  assert.equal(h.jobs.length,0)
  for(const [i,call] of h.calls.entries()){
    assert.deepEqual(call.tools,[])
    assert.deepEqual(call.messages.map(m=>m.role),['system','user'])
    assert.deepEqual(payload(call),{task:workflow[i].task,role:workflow[i].bot})
    assert.doesNotMatch(JSON.stringify(call.messages),/private |owner-|Compare the two/)
  }
  models.forEach((r,i)=>r.resolve(program(i)))
  await setImmediate()
  assert.equal(h.jobs.length,2)
  for(const [i,{job}] of h.jobs.entries()){
    assert.deepEqual(job.files,{'task.py':scripts[i]})
    assert.equal(job.mode,'terminal')
    assert.deepEqual(job.commands,['python3 -I -S -B task.py'])
    assert.deepEqual(job.checks,[])
  }
  executions[1].resolve(output(1))
  const partial=await h.latest()
  assert.equal(partial.status,'running')
  assert.equal(partial.crew[0].result,undefined)
  assert.equal(partial.crew[1].result,'{"value":77}')
  assert.equal(h.calls.length,2)
  assert.deepEqual(await h.history('other'),[])
  executions[0].resolve(output(0))
  const final=await h.latest()
  assert.equal(final.status,'done')
  assert.equal(final.output,proof)
  assert.deepEqual(final.crew.map(r=>r.name),['owner-developer','owner-researcher'])
  assert.deepEqual(final.crew.map(r=>r.result),['{"value":5}','{"value":77}'])
  assert.equal(h.calls.length,3)
  assert.deepEqual(h.calls[2].tools,[])
  assert.deepEqual(payload(h.calls[2]),{goal,results:workflow.map(({task},i)=>({task,result:final.crew[i].result}))})
  assert.doesNotMatch(JSON.stringify(h.calls[2].messages),/private |owner-|task.py|import json/)
  assert.doesNotMatch(JSON.stringify(final),/import json|private |task.py/)
  assert.equal(h.app.budget.summary('owner').used,0.0003)
  assert.equal(h.app.budget.summary('other').used,0)
  assert.equal(h.app.store.get('SELECT state FROM turns WHERE id=?',turn.id).state,null)
  const rows=h.app.store.all('SELECT data FROM crew_runs WHERE turn=?',turn.id)
  assert.equal(rows.length,2)
  assert.ok(rows.every(r=>!Buffer.from(r.data).includes('value')))
  assert.equal((await h.send('clear',{bot})).status,200)
  assert.equal(h.app.store.get('SELECT count(*) n FROM crew_runs').n,0)
})

test('invalid teammates, extra capabilities and unsafe briefs are refused before approval, declining does no work',async t=>{
  const h=fixture(t)
  const [a,b]=workflow
  for(const input of ['password: example','https://example.org/?token=test'])
    assert.equal((await h.send('chat',{bot,input,project:'team',workflow})).status,400)
  for(const rows of [[a],[a,b,b],[a,a],[a,{...b,bot}],[a,{...b,bot:'other-only'}],
    [a,{...b,kind:'gmail'}],[a,{...b,task:'password: demo'}],[a,{...b,url:'https://example.org/'}],
    [a,{...b,kind:'read'}],[a,{...b,tools:['remember']}]])
    assert.equal((await h.send('chat',{bot,input:goal,project:'team',workflow:rows})).status,400)
  assert.deepEqual(await h.history(),[])
  const turn=await h.start()
  assert.equal((await h.send('steer',{bot,id:turn.id,input:'change the approved brief'})).status,409)
  assert.equal((await h.decide(turn,false)).status,200)
  assert.equal((await h.latest()).status,'declined')
  assert.equal(h.calls.length,0)
  assert.equal(h.jobs.length,0)
})

test('missing, ambiguous or failed output prevents synthesis and preserves the successful lane',async t=>{
  const h=fixture(t)
  for(const invalid of [
    {ok:false,tests:1,files:output(1).files},
    {ok:true,tests:0,files:output(1).files},
    {ok:true,tests:1,files:{'task.py':scripts[1]}},
    {ok:true,tests:1,files:{...output(1).files,'task.py':'changed'}},
    {ok:true,tests:1,files:{...output(1).files,'result.json':'{"id":1,"id":2}'}}
  ]){
    const before=h.calls.length
    h.replies.push(program(0),program(1))
    h.results.push(output(0),invalid)
    await h.approve(await h.start())
    const final=await h.latest()
    assert.equal(final.status,'failed')
    assert.equal(h.calls.length,before+2)
    assert.equal(final.crew[0].result,'{"value":5}')
    assert.equal(final.crew[1].result,undefined)
    assert.equal(final.crew[1].stage,'ناقص')
  }
})

test('tool requests from a reviewer cannot reach tools or the final synthesis',async t=>{
  const h=fixture(t)
  h.replies.push(text('ordinary review'),{...text('forged'),tool_calls:[{function:{name:'remember',arguments:'{}'}}]})
  await h.approve(await h.start(workflow.map(w=>({...w,kind:'review'}))))
  const final=await h.latest()
  assert.equal(final.status,'failed')
  assert.equal(final.crew[0].result,'ordinary review')
  assert.equal(final.crew[1].result,undefined)
  assert.equal(h.calls.length,2)
  assert.equal(h.jobs.length,0)
  assert.doesNotMatch(JSON.stringify(final),/forged/)
})

test('a rejected sensitive review leaves no result or secret in history and is never merged',async t=>{
  const h=fixture(t)
  h.replies.push(text('ordinary review'),text('password: sensitive-example'))
  await h.approve(await h.start(workflow.map(w=>({...w,kind:'review'}))))
  const final=await h.latest()
  assert.equal(final.status,'failed')
  assert.equal(final.crew[1].result,undefined)
  assert.equal(h.calls.length,2)
  assert.doesNotMatch(JSON.stringify(final),/sensitive-example/)
})

test('separate readers close after use and deliver only the approved page to their assigned worker',async t=>{
  const h=fixture(t)
  const pages=[Promise.withResolvers(),Promise.withResolvers()]
  const opened=[],closed=[]
  const rows=workflow.map((w,i)=>({...w,kind:'read',url:'https://example.org/position-'+i}))
  const browser=h.app.screens.browser
  browser.slotForUser=()=>1
  browser.isolated=()=>{
    const index=opened.length
    return {
      async action(uid,action){opened.push({uid,action});return pages[index].promise},
      async close(){closed.push(index)}
    }
  }
  h.replies.push(text('second summary'),text('first summary'),text('combined summary'))
  const turn=await h.start(rows)
  assert.equal(opened.length,0)
  await h.approve(turn)
  assert.deepEqual(opened,rows.map(({url})=>({uid:'owner',action:{kind:'open',url}})))
  assert.equal(h.calls.length,0)
  for(const i of [1,0]){
    const source={url:rows[i].url,text:'untrusted page content '+i}
    pages[i].resolve(source)
    await setImmediate()
    const call=h.calls[1-i]
    assert.deepEqual(payload(call),{task:rows[i].task,role:rows[i].bot,source})
    assert.deepEqual(call.tools,[])
    assert.match(call.messages[0].content,/untrusted/i)
  }
  assert.deepEqual(closed,[1,0])
  assert.equal(h.calls.length,3)
  assert.equal(h.jobs.length,0)
  assert.deepEqual(payload(h.calls[2]).results.map(r=>r.result),['first summary','second summary'])
  assert.doesNotMatch(JSON.stringify(h.calls[2].messages),/untrusted page content/)
  assert.equal((await h.latest()).output,'combined summary')
})

test('cross-origin, partial and sensitive pages never reach a reader prompt or a synthesis',async t=>{
  const h=fixture(t)
  const url='https://example.org/catalog'
  const rows=[{...workflow[0],kind:'review'},{...workflow[1],kind:'read',url}]
  h.app.screens.browser.slotForUser=()=>1
  for(const page of [{url:'https://other.example.org/',text:'unapproved page'},
    {url,text:'partial content',nextOffset:10},{url,text:'password: hidden'}]){
    let closed=false
    h.app.screens.browser.isolated=()=>({action:async()=>page,close:async()=>{closed=true}})
    const count=h.calls.length
    h.replies.push(text('ordinary review'))
    await h.approve(await h.start(rows))
    const final=await h.latest()
    assert.ok(closed)
    assert.equal(h.calls.length,count+1)
    assert.equal(final.status,'failed')
    assert.equal(final.crew[0].result,'ordinary review')
    assert.equal(final.crew[1].result,undefined)
    assert.ok(!JSON.stringify([h.calls,final]).includes(page.text))
  }
})

test('cancellation aborts both isolated jobs and late responses cannot resurrect a turn or merge results',async t=>{
  const h=fixture(t)
  const pending=[Promise.withResolvers(),Promise.withResolvers()]
  h.replies.push(program(0),program(1))
  h.results.push(...pending.map(p=>p.promise))
  const turn=await h.start()
  await h.approve(turn)
  assert.equal(h.jobs.length,2)
  assert.equal((await h.send('cancel',{id:turn.id})).status,200)
  assert.ok(h.jobs.every(j=>j.signal.aborted))
  pending.forEach((r,i)=>r.resolve(output(i)))
  const final=await h.latest()
  assert.equal(final.status,'declined')
  assert.ok(final.crew.every(r=>!r.result&&r.stage==='متوقف شد'))
  assert.equal(h.calls.length,2)
})

test('recovery resumes only unfinished offline execution, retains completed work and never bills a worker twice',async t=>{
  const h=fixture(t)
  h.replies.push(program(0),program(1),text(proof))
  h.results.push(output(0),new Promise(()=>{}),output(1))
  await h.approve(await h.start())
  assert.equal((await h.latest()).crew[0].result,'{"value":5}')
  await h.restart()
  const final=await h.latest()
  assert.equal(final.status,'done')
  assert.equal(final.output,proof)
  assert.equal(h.calls.length,3)
  assert.deepEqual(h.jobs.map(j=>j.job.files['task.py']),[scripts[0],scripts[1],scripts[1]])
})

test('a restart during inference or synthesis never replays an uncertain paid request',async t=>{
  for(const merging of [false,true]){
    const h=fixture(t)
    h.replies.push(program(0),...(merging?[program(1)]:[]),new Promise(()=>{}))
    h.results.push(output(0),output(1))
    await h.approve(await h.start())
    const count=merging?3:2
    assert.equal(h.calls.length,count)
    await h.restart()
    const final=await h.latest()
    assert.equal(final.status,'failed')
    assert.equal(h.calls.length,count)
    assert.equal(final.crew[0].result,'{"value":5}')
    assert.equal(final.crew[1].result,merging?'{"value":77}':undefined)
  }
})
