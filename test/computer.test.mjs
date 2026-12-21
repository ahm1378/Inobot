import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createComputer} from '../api/computer.mjs'
import {destination} from '../api/egress.mjs'
import {assignment,selectAction,corroboratedNumbers} from '../api/pilot.mjs'
import {openStore} from '../api/store.mjs'
import {createAgent} from '../api/agent.mjs'
import {createArtifacts} from '../api/artifacts.mjs'

const origin='https://example.org'
const keys={COMPUTER_TOKEN_1:'a'.repeat(64),COMPUTER_TOKEN_2:'b'.repeat(64),COMPUTER_TOKEN_3:'c'.repeat(64)}
const ctrl={ref:'a'.repeat(16),label:'Next page',role:'link'}
const first={origin,title:'Catalog',text:'Book store',controls:[ctrl]}
const next={origin,title:'Books',text:'Yellow book $9.90',controls:[]}
const reply=data=>({content:JSON.stringify(data)})
const signal=new AbortController().signal
test('gateway accepts only public HTTPS hostnames, pins resolved IPs and refuses server addresses',async()=>{
  for(const name of ['localhost:443','10.1.1.1:443','169.254.169.254:443','example.org:8080','name.local:443','a.com@host.org:443','example.org:443/?','app.inobot.example:443']){
    await assert.rejects(destination(name,{resolve:async()=>{assert.fail('should not query')}}))
  }
  const resolve=async host=>{assert.equal(host,'example.org');return '93.184.216.34'}
  await assert.rejects(destination('example.org:443',{resolve,denied:['93.184.216.34']}))
  assert.equal(await destination('example.org:443',{resolve}),'93.184.216.34')
})
test('slot credentials, private typing route and agent ownership cannot cross accounts',async()=>{
  const calls=[]
  const pc=createComputer({env:keys,slotFor:u=>({a:1,b:2})[u],fetch:async(url,o)=>{
    calls.push({url,auth:o.headers.authorization,body:JSON.parse(o.body)})
    return Response.json({ok:true,text:'do not echo'})
  }})
  await assert.rejects(pc.control('unknown',{kind:'status'}))
  for(const a of [{kind:'observe'},{kind:'private',text:'a'},{kind:'private',text:'x\n',origin},{kind:'report',name:'test.txt',text:'hello'},{kind:'open',url:'http://example.org'},{kind:'private',text:'a',origin:origin+'/path'}]){
    await assert.rejects(pc.control('a',a))
  }
  assert.equal(calls.length,0)
  assert.deepEqual(await pc.control('a',{kind:'private',text:'an input',origin}),{ok:true})
  await pc.use('a',signal,async send=>{
    assert.equal(pc.status('a').busy,true)
    await assert.rejects(pc.input('a',{kind:'key',key:'enter'}),{status:409})
    await assert.rejects(pc.use('a',signal,async()=>{}),{status:409})
    await pc.input('b',{kind:'key',key:'enter'})
    await send({kind:'observe',origin})
  })
  assert.equal(pc.status('a').busy,false)
  assert.deepEqual(calls.map(c=>c.url),[1,2,1].map(n=>'http://computer'+n+':7920/action'))
  assert.deepEqual(calls.map(c=>c.auth),[1,2,1].map(n=>'Bearer '+keys['COMPUTER_TOKEN_'+n]))
  assert.equal(createComputer({env:{...keys,COMPUTER_TOKEN_3:keys.COMPUTER_TOKEN_2},slotFor:()=>1}).status('a').enabled,false)
})
test('task scope excludes multiple origins, secrets, arbitrary controls and unsupported amounts',()=>{
  assert.equal(assignment('قیمت را در فایل bike.txt بنویس. خرید نکن.').filename,'bike.txt')
  assert.equal(assignment('دربارهٔ bike.txt گزارش بده ولی ذخیره نکن.').filename,undefined)
  for(const input of ['https://example.org https://example.net','open https://user:pass@example.org','open https://127.0.0.1','password: sample'])assert.throws(()=>assignment(input))
  assert.ok(corroboratedNumbers('۹٫۹۰ دلار',next.text))
  assert.ok(!corroboratedNumbers('۱۸٫۹۰ دلار',next.text))
  assert.equal(selectAction(first,{op:'click',number:1,value:''}).approve,false)
  assert.throws(()=>selectAction(first,{op:'click',number:0,value:''}))
  assert.throws(()=>selectAction(first,{op:'fill',number:1,value:'go'}))
  assert.throws(()=>selectAction({...first,controls:[{...ctrl,label:'Checkout'}]},{op:'click',number:1,value:''}))
  assert.equal(selectAction({...first,controls:[{...ctrl,label:'Confirm',unsafe:true}]},{op:'click',number:1,value:''}).approve,true)
})
function setup(t,{view=first,steps=[],proof=true}={}){
  const dir=mkdtempSync(join(tmpdir(),'pilot-tests-'))
  const store=openStore(dir,{})
  t.after(()=>{store.db.close();rmSync(dir,{recursive:true,force:true})})
  const uid='a',bot='assistant',calls=[],messages=[],artifacts=createArtifacts(store)
  store.run('INSERT INTO accounts(id,name) VALUES (?,?)',uid,uid)
  store.run('INSERT INTO bots VALUES (?,?,?,?,?)',uid,bot,'همراه',bot,'')
  store.put(uid,'model',{provider:'openrouter',model:'offline'})
  const worker={view}
  const computer=createComputer({env:keys,slotFor:()=>1,fetch:async(url,{body})=>{
    const action=JSON.parse(body)
    calls.push(action.kind)
    if(action.kind==='status')return Response.json({open:true,origin:worker.view.origin})
    if(action.kind==='interact')worker.view=next
    if(action.kind==='report')return Response.json({ok:true,verified:proof,name:action.name})
    return Response.json(worker.view)
  }})
  const ctx={store,artifacts,env:{},channels:{status:()=>({gmail:{}})},screens:{binding:()=>1,computer},
    async complete(data){messages.push(data.messages);return reply(steps.shift())}}
  let agent=createAgent(ctx)
  const last=()=>agent.history(uid,bot).at(-1)
  const start=async (input='Open https://example.org and write the price in books.txt')=>await agent.start(uid,bot,input,false,false,null,'computer').task
  const confirm=async(allow=true)=>await agent.decide(uid,last().id,last().approval.nonce,allow)?.task
  const restart=()=>{agent=createAgent(ctx);agent.recover()}
  return {worker,calls,messages,last,start,confirm,restart,artifacts:()=>artifacts.list(uid)}
}
test('opening a personal login page checks consent and origin without asking the model or reading the page',async t=>{
  for(const [request,url] of [['واتس اپ عادی رو باز کن','https://web.whatsapp.com/'],['لینکدین رو باز کن','https://www.linkedin.com/login'],['Open WhatsApp Web','https://web.whatsapp.com/']]){
    const s=setup(t,{view:{origin:new URL(url).origin}})
    await s.start(request)
    assert.deepEqual(s.calls,[])
    assert.equal(s.last().approval.name,'computer_signin')
    assert.equal(s.last().approval.details.url,url)
    await s.confirm()
    assert.deepEqual(s.calls,['open','status'])
    assert.equal(s.last().status,'done')
    assert.equal(s.messages.length,0)
  }
  const cancelled=setup(t)
  await cancelled.start('لینکدین رو باز کن')
  await cancelled.confirm(false)
  assert.equal(cancelled.last().status,'declined')
  assert.deepEqual(cancelled.calls,[])
  const changed=setup(t)
  await changed.start('واتساپ وب رو باز کن')
  await changed.confirm()
  assert.equal(changed.last().status,'failed')
  assert.equal(changed.messages.length,0)
})
test('a login is a private handoff; after resume repeated/invalid controls do not execute and only verified bytes reach chat',async t=>{
  const s=setup(t,{view:{origin,login:true,text:'private-page',controls:[]},steps:[
    {op:'click',number:1,value:''},{op:'click',number:0,value:'bad'},{answer:'Yellow book $9.90'},{supported:true}]})
  await s.start()
  assert.equal(s.last().approval.name,'computer_start')
  assert.deepEqual(s.calls,[])
  await s.confirm()
  assert.equal(s.last().approval.name,'computer_login')
  assert.equal(s.messages.length,0)
  s.restart()
  s.worker.view=first
  await s.confirm()
  assert.equal(s.last().status,'done')
  assert.deepEqual(s.calls,['open','status','observe','status','observe','interact','report'])
  assert.doesNotMatch(JSON.stringify(s.messages),/private-page/)
  assert.equal(s.artifacts().length,1)
})
test('changed sites, declined side effects and unverified files cannot finish a task successfully',async t=>{
  const a=setup(t,{view:{...first,origin:'https://other.org'}})
  await a.start();await a.confirm()
  assert.equal(a.last().approval.name,'computer_login')
  assert.equal(a.last().approval.details.url,origin)
  await a.confirm(false)
  assert.equal(a.last().status,'declined')
  assert.equal(a.messages.length,0)
  const b=setup(t,{view:{...first,controls:[{...ctrl,label:'Save changes',unsafe:true}]},steps:[{op:'click',number:1,value:''}]})
  await b.start();await b.confirm()
  assert.equal(b.last().approval.name,'computer_action')
  await b.confirm(false)
  assert.equal(b.last().status,'declined')
  assert.ok(!b.calls.includes('interact'))
  const c=setup(t,{view:next,proof:false,steps:[{op:'answer',number:0,value:'$9.90'},{supported:true}]})
  await c.start();await c.confirm()
  assert.ok(c.calls.includes('report'))
  assert.equal(c.last().status,'failed')
  assert.equal(c.artifacts().length,0)
})

test('www redirect requires a new approval without observing the landing page',async t=>{
  const a=setup(t,{view:{...first,origin:'https://www.example.org'}})
  await a.start();await a.confirm()
  assert.equal(a.last().approval.name,'computer_redirect')
  assert.equal(a.last().approval.details.url,'https://www.example.org')
  assert.deepEqual(a.calls,['open','status'])
  await a.confirm(false)
  assert.equal(a.messages.length,0)
})

test('multi-page pilot keeps progress on a private handoff and binds a single verified file',async t=>{
  const s=setup(t,{view:{...first,text:'Blue costs $21. On sale.'},steps:[
    {entries:[{source:1,quote:'Blue costs $21.',answer:'Blue costs $21.'},{source:2,quote:'Red costs $32.',answer:'Red costs $32.'}]},
    {supported:true}
  ]})
  const links=[origin+'/blue',origin+'/red']
  await s.start('Read '+links.join(' ')+' and write the price of each book in prices.txt')
  assert.deepEqual(s.last().approval.details.sources,links)
  const task=s.confirm()
  for(let attempt=0;attempt<350&&!s.calls.includes('observe');attempt++)await new Promise(r=>setTimeout(r,15))
  s.worker.view={origin,login:true,text:'protected',controls:[]}
  await task
  assert.equal(s.last().approval.name,'computer_login')
  s.restart()
  s.worker.view={origin,text:'Red costs $32.',controls:[]}
  await s.confirm()
  assert.equal(s.last().status,'done')
  assert.ok(s.last().output.includes('Blue costs $21.'))
  assert.ok(s.last().output.includes('Red costs $32.'))
  assert.doesNotMatch(JSON.stringify(s.messages),/protected/)
  assert.equal(s.artifacts().length,1)
  assert.equal(s.calls.filter(v=>v==='open').length,3)
})
