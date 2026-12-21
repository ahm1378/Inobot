import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {setImmediate} from 'node:timers/promises'
import {openStore} from '../api/store.mjs'
import {createAgent} from '../api/agent.mjs'

const uid='owner',bot='assistant'
const revised='از اینجا به بعد فقط کانادا و فول‌فاند'
const conflict={status:409}
const answer=content=>({role:'assistant',content})
const command=(...steps)=>({...answer(null),tool_calls:steps.map(([name,args],i)=>({
  id:'call_'+i,type:'function',function:{name,arguments:JSON.stringify(args)}
}))})
const fact=['remember',{predicate:'شهر',object:'تهران'}]
const pdf=title=>['pdf_create',{title,text:title,style:'report'}]
function setup(t,extra={}){
  const dir=mkdtempSync(join(tmpdir(),'steering-'))
  const store=openStore(dir,{})
  t.after(()=>{store.db.close();rmSync(dir,{recursive:true,force:true})})
  store.run('INSERT INTO accounts(id,name) VALUES (?,?)',uid,uid)
  store.run('INSERT INTO bots VALUES (?,?,?,?,?)',uid,bot,bot,bot,'')
  store.put(uid,'model',{provider:'openrouter',model:'offline'})
  const replies=[],requests=[],saved=[]
  const ctx={store,env:{},devices:{list:()=>[]},channels:{status:()=>({gmail:{}})},
    memory:{recall:()=>[],remember:(_,value)=>saved.push(value)},
    async complete({messages}){
      requests.push(structuredClone(messages))
      assert.ok(replies.length,'unexpected model call')
      return replies.shift()
    },...extra}
  let agent=createAgent(ctx)
  const turn=()=>agent.history(uid,bot).find(t=>t.status!=='replying'&&t.input!=='باشه')
  const approve=(inside=false)=>agent.decide(uid,turn().id,turn().approval.nonce,true,inside).task
  const steer=(input=revised)=>agent.steer(uid,bot,turn().id,input)
  const restart=()=>{agent=createAgent(ctx);agent.recover()}
  return {get agent(){return agent},store,replies,requests,saved,turn,approve,steer,restart}
}

test('mid-inference changes discard a stale action, stay user-scoped and leave side questions independent',async t=>{
  const h=setup(t)
  const blocked=Promise.withResolvers()
  h.replies.push(blocked.promise,answer('نتیجهٔ جدید'),answer('نتیجهٔ بررسی‌شده'))
  const {id,task}=h.agent.start(uid,bot,'برای درخواست اپلای چند گزینه پیدا کن')
  await setImmediate()
  assert.equal(h.turn().canSteer,true)
  assert.throws(()=>h.agent.steer('other',bot,id,revised),conflict)
  assert.throws(()=>h.agent.steer(uid,'writer',id,revised),conflict)
  for(const input of [null,'','\u200d','a\0b','x'.repeat(2001),'password: test','https://example.org/?token=test','رمز عبور من نمونه']){
    assert.throws(()=>h.steer(input),{status:400})
  }
  h.agent.reply(uid,bot,'باشه',id)
  assert.equal(h.turn().steering,undefined)
  h.steer()
  h.steer('فقط سه گزینه')
  assert.deepEqual(h.turn().steering.map(x=>x.status),['queued','queued'])
  const row=h.store.get('SELECT input,steering FROM turns WHERE id=?',id)
  assert.equal(row.input,'برای درخواست اپلای چند گزینه پیدا کن')
  assert.ok(!Buffer.from(row.steering).includes(revised))
  assert.equal(h.turn().state,undefined)
  blocked.resolve(command(fact))
  await task
  assert.equal(h.turn().status,'done')
  assert.equal(h.turn().id,id)
  assert.deepEqual(h.saved,[])
  assert.equal(h.requests.length,3)
  assert.doesNotMatch(JSON.stringify(h.requests[0]),/کانادا/)
  assert.match(h.requests[1].at(-2).content,/کانادا/)
  assert.match(h.requests[1].at(-1).content,/سه گزینه/)
  assert.doesNotMatch(JSON.stringify(h.requests[1].filter(m=>m.role==='system')),/کانادا|سه گزینه/)
  assert.doesNotMatch(JSON.stringify(h.requests[1]),/باشه|تهران/)
  assert.match(JSON.parse(h.requests[2].at(-1).content).request,/کانادا/)
  assert.deepEqual(h.turn().steering.map(x=>x.status),['applied','applied'])
  assert.throws(()=>h.steer(),conflict)
})

test('steering an approval retires its nonce and resolves only unrun calls, preserving completed evidence after restart',async t=>{
  const h=setup(t)
  h.replies.push(command(fact,['remember',{predicate:'شهر',object:'شیراز'}],fact),command(fact))
  await h.agent.start(uid,bot,'این شهرها را ذخیره کن').task
  await h.approve()
  assert.equal(h.saved.length,1)
  const old=h.turn()
  h.steer()
  const changed=h.turn()
  assert.equal(changed.approval.name,'continue_work')
  assert.notEqual(changed.approval.nonce,old.approval.nonce)
  assert.throws(()=>h.agent.decide(uid,old.id,old.approval.nonce,true),conflict)
  h.restart()
  assert.deepEqual(h.turn(),changed)
  await h.approve()
  assert.equal(h.saved.length,1)
  assert.equal(h.turn().approval.name,'remember')
  assert.notEqual(h.turn().approval.nonce,old.approval.nonce)
  assert.match(h.requests[1].at(-1).content,/کانادا/)
  const results=h.requests[1].filter(m=>m.role==='tool')
  assert.deepEqual(results.map(r=>r.tool_call_id),['call_0','call_1','call_2'])
  assert.equal(JSON.parse(results[0].content).saved,true)
  assert.ok(results.slice(1).every(r=>JSON.parse(r.content).error.includes('Not executed')))
  assert.ok(h.turn().events.includes('اضافه کردن به حافظه'))
})

test('a change during approved work keeps the completed file and revokes remaining automatic grants',async t=>{
  const blocked=Promise.withResolvers(),saved=[]
  const h=setup(t,{documents:{async create(_,args){saved.push(args.title);return blocked.promise}}})
  h.replies.push(command(pdf('first'),pdf('stale')),command(pdf('new')))
  await h.agent.start(uid,bot,'گزارش pdf بساز').task
  const work=h.approve(true)
  await setImmediate()
  assert.deepEqual(saved,['first'])
  h.steer()
  blocked.resolve({name:'first.pdf',verified:true})
  await work
  assert.deepEqual(saved,['first'])
  assert.equal(h.turn().approval.name,'pdf_create')
  assert.equal(h.turn().approval.details.title,'new')
  assert.ok(h.requests[1].some(m=>m.role==='tool'&&m.content.includes('first.pdf')))
  assert.match(h.requests[1].at(-1).content,/کانادا/)
})

test('a pending change survives inference interruption and is delivered after explicit continuation',async t=>{
  const h=setup(t)
  const blocked=Promise.withResolvers()
  h.replies.push(blocked.promise,answer('خلاصه'),answer('نتیجه'))
  h.agent.start(uid,bot,'موقعیت‌ها را مقایسه کن')
  await setImmediate()
  h.steer()
  h.restart()
  assert.equal(h.requests.length,1)
  assert.equal(h.turn().approval.name,'continue_work')
  assert.equal(h.turn().steering[0].status,'queued')
  await h.approve()
  assert.equal(h.turn().status,'done')
  assert.match(h.requests[1].at(-1).content,/کانادا/)
  assert.equal(h.turn().steering[0].status,'applied')
})

test('rejected, expired and unsupported work cannot silently accept changes',async t=>{
  const h=setup(t)
  h.replies.push(command(fact),command(fact))
  await h.agent.start(uid,bot,'شهر را ثبت کن').task
  h.steer()
  h.agent.decide(uid,h.turn().id,h.turn().approval.nonce,false)
  assert.equal(h.turn().steering[0].status,'missed')
  assert.throws(()=>h.steer(),conflict)
  const expired=h.agent.start(uid,bot,'دوباره درخواست می‌دم')
  await expired.task
  h.store.run('UPDATE turns SET until=0 WHERE id=?',expired.id)
  assert.throws(()=>h.agent.steer(uid,bot,expired.id,revised),conflict)
  h.store.put(uid,'model',null)
  const local=h.agent.start(uid,bot,'یادت باشه من تهرانم')
  await local.task
  assert.throws(()=>h.agent.steer(uid,bot,local.id,revised),conflict)
  assert.deepEqual(h.saved,[])
})

test('the private computer re-observes the approved site, ignores stale clicks and requires fresh approval to save',async t=>{
  const origin='https://example.org'
  const view={origin,title:'Catalog',text:'Book store',controls:[{ref:'a'.repeat(16),label:'Next',role:'link'}]}
  const actions=[]
  const computer={
    control:async()=>({origin}),
    use:async(_,signal,fn)=>fn(async action=>{
      actions.push(action.kind)
      if(action.kind==='report')return {ok:true,verified:true,name:action.name}
      return view
    })
  }
  const h=setup(t,{screens:{binding:()=>1,computer}})
  const blocked=Promise.withResolvers()
  h.replies.push(blocked.promise,answer('{"op":"answer","number":0,"value":"Book store"}'),answer('{"supported":true}'))
  await h.agent.start(uid,bot,'Read the catalog and save report.txt',false,false,null,'computer').task
  const startNonce=h.turn().approval.nonce
  h.steer('نام فروشگاه رو هم بگو')
  assert.equal(h.turn().approval.name,'computer_start')
  assert.notEqual(h.turn().approval.nonce,startNonce)
  assert.throws(()=>h.steer('visit https://example.net'),{status:400})
  assert.throws(()=>h.steer('write other.txt'),{status:400})
  const work=h.approve()
  await setImmediate()
  assert.deepEqual(actions,['focus','status','observe'])
  h.steer('فقط نام فروشگاه')
  blocked.resolve(answer('{"op":"click","number":1,"value":""}'))
  await work
  assert.deepEqual(actions,['focus','status','observe','status','observe'])
  assert.match(JSON.parse(h.requests[1].at(-1).content).goal,/فقط نام فروشگاه/)
  assert.equal(h.turn().approval.name,'computer_save')
  assert.equal(h.turn().canSteer,undefined)
  assert.throws(()=>h.steer(),conflict)
  h.restart()
  await h.approve()
  assert.equal(h.turn().status,'done')
  assert.deepEqual(actions.slice(-2),['status','report'])
})
