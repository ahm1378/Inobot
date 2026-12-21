import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,realpathSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createAgent} from '../api/agent.mjs'
import {createBudget} from '../api/budget.mjs'
import {parseIntent} from '../api/chat-handoff.mjs'
import {createCoding} from '../api/coding.mjs'
import {openStore} from '../api/store.mjs'
import {createDeviceBridge} from '../devices/server.mjs'
import {work} from '../devices/coding.mjs'
import {MemoryGraph} from '../memory/index.mjs'

const uid='personal',bot='assistant'
const check='ببین به آنتی گرویتی من تو ترمینال میتونی وصل بشی'
const build='میخوام بهش بگی یه لندینگ پیج برای یه سایت مالی برام بزنه تحلیل بورس بره قشنگ بررسی کنه شرکت های مشابه چیکار میکنن با استدلال یکی مثل همونا بزنه فقط حواست باشه خیلی سطحی کار میکنه قشنگ با دلیل بزنه یهو شبیه پاورپویت نزنه'
const decision=(action,options={})=>JSON.stringify({action,target:0,brief:0,research:false,uncertain:false,question:'',...options})

// Use the personal chat entry point and the real queue, including the same
// per-user ticket attachment that the HTTP history endpoint returns.
function fixture(t,{readPage,forge}={}){
  const dir=realpathSync(mkdtempSync(join(tmpdir(),'chat-handoff-')))
  const env={OPENROUTER_API_KEY:'synthetic',DEFAULT_MODEL:'model/example'}
  const store=openStore(dir,env)
  t.after(()=>{store.db.close();rmSync(dir,{recursive:true,force:true})})
  store.run('INSERT INTO accounts(id,name) VALUES (?,?)',uid,uid)
  store.run('INSERT INTO bots VALUES (?,?,?,?,?)',uid,bot,'همراه',bot,'')
  const requests=[],replies=[]
  const devices=createDeviceBridge(store)
  const ctx={
    store,env,devices,budget:createBudget(store.db,{env}),memory:new MemoryGraph(store.db),
    channels:{status:()=>({gmail:{connected:false}})},
    readPage:readPage||(()=>assert.fail('no research before approval')),
    forge:forge||(()=>assert.fail('no work before approval')),
    localApps:{async inspect(owner,name,options){
      assert.equal(owner,uid)
      assert.equal(name,'antigravity')
      assert.equal(options.selectedOnly,true)
      return {state:'ready',kind:'cli'}
    }},
    async complete({messages,tools,onUsage,model}){
      requests.push(structuredClone({messages,tools,model}))
      const next=replies.shift()
      if(next instanceof Error){onUsage(next.bill);throw next}
      onUsage(0.0001)
      assert.ok(next,'unexpected model request')
      return {role:'assistant',content:typeof next==='function'?await next():next}
    }
  }
  const coding=createCoding(ctx)
  ctx.coding=coding
  const select=()=>{
    const mac=devices.pair({name:'Test Mac',code:devices.pairCode(uid).code,capabilities:['coding_antigravity']})
    devices.poll(mac.token)
    coding.configure(uid,{device:mac.id,auto:true,rounds:3})
    return mac.id
  }
  const device=select()
  const agent=createAgent(ctx)
  const start=input=>agent.start(uid,bot,input,false,false,null,undefined,undefined,true)
  async function chat(input){
    const {id,task}=start(input)
    await task
    const turn=coding.attach(uid,agent.history(uid,bot)).find(t=>t.id===id)
    assert.equal(turn.status,'done',turn.output)
    return turn
  }
  const tickets=()=>coding.status(uid).tickets
  return {dir,agent,store,requests,replies,coding,device,chat,tickets,select,start}
}

test('a brief connection check resolves a Persian follow-up to the verified Mac, with a single reviewable ticket',async t=>{
  const f=fixture(t)
  const access=await f.chat(check)
  assert.equal(f.store.get('SELECT brief FROM turns WHERE id=?',access.id).brief,1)
  assert.equal(f.store.get('SELECT device FROM coding_context WHERE uid=? AND turn=?',uid,access.id).device,f.device)
  assert.equal(f.requests.length,0)
  f.replies.push(decision('handoff-web',{target:1,research:true}))
  const proposal=await f.chat(build)
  assert.equal(f.requests.length,1)
  assert.deepEqual(f.requests[0].tools,[])
  const data=JSON.parse(f.requests[0].messages.at(-1).content)
  assert.equal(data.latest,build)
  assert.equal(data.turns[0].user,check)
  assert.equal(data.turns[0].answer,access.output)
  assert.ok(data.turns[0].verified)
  assert.ok(!JSON.stringify(data).includes(f.device))
  const job=proposal.coding
  assert.equal(job.workflow,'agy-web')
  assert.equal(job.pinned,f.device)
  assert.equal(job.route.device,f.device)
  assert.equal(job.status,'inbox')
  assert.equal(job.research,true)
  assert.equal(job.text,build)
  assert.equal(f.coding.claim(f.device,{protocol:2,web:true}).job,null)
  assert.doesNotMatch(proposal.output,/پرامپت|کپی کن|دسترسی ندارم/)
  f.replies.push(decision('status'))
  const status=await f.chat('چی شد؟')
  assert.equal(status.output,f.coding.progress(uid,job.id))
  assert.equal(f.tickets().length,1)
  assert.equal(f.tickets()[0].status,'inbox')
  const other=f.select()
  assert.throws(()=>f.coding.ticket(uid,{id:job.id,action:'approve',device:other}),{status:409})
  assert.equal(f.coding.claim(other,{protocol:2,web:true}).job,null)
})

test('ordinary advice after a Mac check reaches the conversational model without proposing a job',async t=>{
  const f=fixture(t)
  await f.chat(check)
  const answer='به نظرم ستون متن رو باریک نگه داریم تا خوندن سطرها راحت بمونه.'
  f.replies.push(decision('talk'),answer)
  const turn=await f.chat('به نظرت اگه بهش بگم لندینگ بساز، بهتره عرض متن رو چقدر بگیره؟')
  assert.equal(turn.output,answer)
  assert.equal(turn.coding,undefined)
  assert.equal(f.requests.length,2)
  assert.deepEqual(f.tickets(),[])
})

test('approved Mac website goes from chat through the worker and back to a scoped, verified preview',async t=>{
  const domains=['one.org','two.org','three.org']
  const html='<!doctype html><html lang="fa" dir="rtl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>بورس</title></head><body><button id="show">نمایش</button><output id="result"></output><script>document.getElementById("show").addEventListener("click",()=>{document.getElementById("result").textContent="نمونه"})</script></body></html>'
  const checks=[{op:'click',selector:'#show'},{op:'expect',selector:'#result',value:'نمونه'}]
  const pages=[],runs=[]
  const f=fixture(t,{
    async readPage({url}){
      pages.push(url)
      return {url,text:new URL(url).hostname+' offers a chart comparing a selected market with its five-year historical average.'}
    },
    async forge(job){
      runs.push(job)
      return {ok:true,tests:7,files:job.files,log:'ok'}
    }
  })
  await f.chat(check)
  f.replies.push(decision('handoff-web',{target:1,research:true}))
  const {coding:{id}}=await f.chat(build)
  assert.deepEqual(pages,[])
  assert.deepEqual(runs,[])
  assert.throws(()=>f.coding.website(uid,id),{status:404})
  f.coding.ticket(uid,{id,action:'approve',device:f.device})
  assert.equal(f.coding.claim(f.device,{protocol:2}).upgrade,true)
  const {job}=f.coding.claim(f.device,{protocol:2,web:true})
  const cfg={provider:'antigravity',profile:'unit-test',results:join(f.dir,'results')}
  const phases=[]
  const result=await work(cfg,job,b=>f.coding.step(f.device,b),async(provider,data)=>{
    assert.equal(provider,'antigravity')
    phases.push(data.phase)
    if(data.phase==='sites')return JSON.stringify({domains})
    assert.deepEqual(data.references.map(r=>r.url),domains.map(d=>'https://'+d+'/'))
    return JSON.stringify({html,checks})
  })
  assert.deepEqual(phases,['sites','website'])
  assert.equal(result.status,'done')
  assert.equal(runs.length,1)
  assert.equal(runs[0].mode,'web')
  assert.deepEqual(runs[0].files,{'index.html':html})
  assert.equal(f.coding.website(uid,id),html)
  assert.throws(()=>f.coding.website('other',id),{status:404})
  const [ticket]=f.tickets()
  assert.equal(ticket.result.tests,7)
  assert.deepEqual(ticket.result.sources,pages)
  f.replies.push(decision('status'))
  assert.equal((await f.chat('تموم شد؟')).output,f.coding.progress(uid,id))
  assert.equal(f.tickets().length,1)
})

test('a script request excludes other users, bots, and archived threads from both routing and the worker brief',async t=>{
  const f=fixture(t)
  await f.chat(check)
  for(const [owner,assistant,thread] of [['other',bot,''],[uid,'writer',''],[uid,bot,'old']]){
    f.store.run("INSERT INTO turns(id,uid,bot,thread,input,created,status) VALUES(?,?,?,?,?,?,'done')",
      owner+assistant+thread,owner,assistant,thread,'private thread context',Date.now())
  }
  const task='بذار خودش یه تابع برای مرتب کردن تاریخ‌های شمسی بنویسه.'
  f.replies.push(decision('handoff-code',{target:1}))
  const {coding}=await f.chat(task)
  const payload=JSON.parse(f.requests[0].messages.at(-1).content)
  assert.deepEqual(payload.turns.map(t=>t.user),[check])
  assert.equal(coding.workflow,'agy')
  assert.equal(coding.status,'inbox')
  assert.equal(coding.pinned,f.device)
  assert.equal(coding.text,task)
  assert.equal(f.coding.claim(f.device,{protocol:2}).job,null)
  f.coding.ticket(uid,{id:coding.id,action:'approve',device:f.device})
  const {job}=f.coding.claim(f.device,{protocol:2})
  assert.equal(job.provider,'antigravity')
  assert.equal(job.text,task)
})

test('a missing choice is one question, never a guess about which page to build',async t=>{
  const f=fixture(t)
  await f.chat(check)
  const question='کدوم طرح رو می‌خوای جلو ببریم؟'
  f.replies.push(decision('clarify',{target:1,uncertain:true,question}))
  const turn=await f.chat('فقط یکی از این دو طرح رو بهش بده که بسازه.')
  assert.equal(turn.output,question)
  assert.deepEqual(f.tickets(),[])
})

test('only the referenced user brief is forwarded, with the correction visible for approval',async t=>{
  const f=fixture(t)
  await f.chat(check)
  const brief='برای نمایشگاه نقاشی یه صفحه معرفی با گالری آثار دارم در نظر می‌گیرم.'
  const note='نظر قبلی مدل که نباید به درخواست کاربر اضافه بشه'
  f.replies.push(decision('talk'),note)
  await f.chat(brief)
  const correction='همونو بهش بده بسازه، فقط بدون قیمت باشه.'
  f.replies.push(decision('handoff-web',{target:1,brief:2}))
  const {coding}=await f.chat(correction)
  assert.equal(coding.pinned,f.device)
  assert.equal(coding.status,'inbox')
  assert.ok(coding.text.includes(brief))
  assert.ok(coding.text.includes(correction))
  assert.ok(!coding.text.includes(check))
  assert.ok(!coding.text.includes(note))
  assert.equal(coding.text,f.tickets()[0].text)
})

test('a device change during routing cannot transfer the original request to another worker',async t=>{
  const f=fixture(t)
  await f.chat(check)
  f.replies.push(()=>{f.select();return decision('handoff-web',{target:1,research:true})})
  const {task}=f.start(build)
  await task
  assert.equal(f.requests.length,1)
  assert.notEqual(f.coding.macRoute(uid).device,f.device)
  assert.deepEqual(f.tickets(),[])
})

test('cancelling while the model is deciding does not leave a late ticket in the inbox',async t=>{
  const f=fixture(t)
  await f.chat(check)
  const {promise,resolve}=Promise.withResolvers()
  f.replies.push(()=>promise)
  const {id,task}=f.start(build)
  await new Promise(resolve=>setImmediate(resolve))
  assert.equal(f.requests.length,1)
  f.agent.cancel(uid,id)
  resolve(decision('handoff-web',{target:1,research:true}))
  await task
  assert.equal(f.store.get('SELECT status FROM turns WHERE id=?',id).status,'declined')
  assert.deepEqual(f.tickets(),[])
})

test('the classifier can only reference turns from the supplied history and cannot grant itself access',()=>{
  for(const options of [{target:-1},{target:2},{target:'1'},{brief:2},{brief:0.1},{research:'yes'},{action:'run'}]){
    assert.equal(parseIntent(decision('handoff-code',options),1),null)
  }
  const proposed=parseIntent(decision('handoff-code',{target:1,auto:true,device:'elsewhere'}),1)
  assert.ok(!proposed||!('auto' in proposed||'device' in proposed))
})

test('the shared chat model can recover from invalid JSON or a free rejection once, without starting two Mac jobs',async t=>{
  for(const first of ['broken',Object.assign(Error('limited'),{status:429,bill:0})]){
    const f=fixture(t)
    f.store.put('_','chat-model',{model:'example/primary'})
    f.replies.push(first,decision('handoff-code'))
    const turn=await f.chat('از آنتی‌گراویتی مک بخواه یه مبدل دما بسازه')
    assert.deepEqual(f.requests.map(r=>r.model),['example/primary','model/example'])
    assert.equal(f.tickets().length,1)
    assert.equal(turn.coding.status,'inbox')
  }
})

test('an unpriced timeout is never resubmitted and cannot create a coding ticket',async t=>{
  const f=fixture(t)
  f.store.put('_','chat-model',{model:'example/primary'})
  f.replies.push(Object.assign(Error('timeout'),{status:504}),decision('handoff-code'))
  await f.start(build).task
  assert.equal(f.requests.length,1)
  assert.equal(f.tickets().length,0)
})

test('a disputed destination cannot turn a verified Mac into a server build',async t=>{
  const f=fixture(t)
  await f.chat(check)
  f.replies.push(decision('studio',{target:1}))
  const turn=await f.chat('همون سیستم رو برای ساخت اپ با لاگین استفاده کن')
  assert.match(turn.output,/مک.*سرور/)
  assert.equal(f.tickets().length,0)
  assert.ok(!turn.approval)
})

test('a fresh account can ask for Mac help without an accidental job or a copy-paste tutorial',async t=>{
  const f=fixture(t)
  f.store.put('_','chat-model',{model:'example/primary'})
  f.coding.configure(uid,{device:null})
  f.replies.push(decision('handoff-code'))
  const turn=await f.chat('می‌خوام آنتی‌گراویتی مَکم یه بازی درست کنه')
  assert.ok(turn.codingAccess)
  assert.equal(f.tickets().length,0)
})

test('independent evidence of a prompt-only request withholds actions even if the primary proposes a Mac project',async t=>{
  const f=fixture(t)
  f.store.put('_','chat-model',{model:'example/primary'})
  const input='یه دستور بده که خودم بعداً بهش بدم. تو بهش چیزی نده.'
  f.replies.push(decision('handoff-code'),JSON.stringify({veto:true,quote:'تو بهش چیزی نده'}),'این تابع رو با چند تست مرزی پیاده کن.')
  const turn=await f.chat(input)
  assert.deepEqual(f.requests.map(r=>r.model),['example/primary','model/example','example/primary'])
  assert.deepEqual(f.requests.at(-1).tools,[])
  assert.match(turn.output,/تابع/)
  assert.equal(f.tickets().length,0)
})

test('the second model cannot invent a restriction, edit the goal, or select a different machine',async t=>{
  const f=fixture(t)
  f.store.put('_','chat-model',{model:'example/primary'})
  await f.chat(check)
  f.replies.push(decision('handoff-web',{target:1,research:true}),JSON.stringify({veto:true,quote:'این کار رو نکن',auto:true,device:'elsewhere'}))
  const turn=await f.chat(build)
  assert.equal(turn.coding.pinned,f.device)
  assert.equal(turn.coding.status,'inbox')
  assert.equal(turn.coding.text,build)
})
