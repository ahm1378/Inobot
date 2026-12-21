import test from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {createLocalApps} from '../api/local-apps.mjs'
import {makeInspector} from '../devices/mac-presence.mjs'
import {connectionIntent,inspectConnection} from '../api/connections.mjs'

const product='k'+randomUUID().slice(0,7)
function worker(t){
 let revoked=false
 const ctx={store:{
   read:uid=>({device:uid+'-mac'}),
   get:(_sql,device)=>revoked?undefined:{owner:device.split('-')[0],capabilities:'["coding_antigravity"]'}
 },forge:true,devices:{list:uid=>[{id:uid+'-mac',capabilities:['coding_antigravity'],online:true}]}}
 const bridge=ctx.localApps=createLocalApps(ctx,{timeout:350,wait:2000})
 t.after(()=>bridge.close())
 return {bridge,ctx,revoke:()=>{revoked=true}}
}

test('live chat confirms a fresh login for the selected owner only',async t=>{
 const {bridge,ctx}=worker(t)
 const req=connectionIntent('به آنتی گرویتی مک من وصل شو')
 assert.equal(req.coding,true)
 const poll=bridge.receive('a-mac',{})
 assert.equal(bridge.inspect('b','antigravity'),undefined)
 const answer=inspectConnection(ctx,'a',req,{live:true})
 const {probe}=await poll
 assert.deepEqual(Object.keys(probe).sort(),['id','learn','name'])
 assert.equal(probe.name,'antigravity')
 assert.throws(()=>bridge.receive('a-mac',{reply:{id:probe.id,state:'ready',access_token:'never'}}))
 const wrong=bridge.receive('b-mac',{reply:{id:probe.id,kind:'cli',state:'ready'}})
 const repoll=bridge.receive('a-mac',{reply:{id:probe.id,kind:'cli',state:'signed_out'}})
 assert.match((await answer).answer,/ورود فعال گزارش نکرد/)
 const next=inspectConnection(ctx,'a',req,{live:true})
 const second=(await repoll).probe
 assert.notEqual(probe.id,second.id)
 bridge.receive('a-mac',{reply:{id:second.id,kind:'cli',state:'ready'}})
 assert.equal((await next).verified,true)
 bridge.close()
 assert.equal((await wrong).probe,null)
})
test('anonymous discovery accepts fixed names only, local proof can be reused without sending raw help',async t=>{
 const {bridge,ctx}=worker(t)
 let help=0
 const inspect=makeInspector([product],async (name,options)=>{
   if(options?.help)help++
   return {name,kind:'cli',state:'installed',help:'private path',...(options?.help&&{commands:['--one','--two'],versionVerified:true,version:'1.2',usages:[{flag:'--one',summary:'Option 1'}]})}
 })
 for(const name of ['bad/name','bad;name','--help','run()','a && b','a\nb'])await assert.rejects(inspect({name,learn:true,id:randomUUID()}))
 assert.equal((await inspect({name:'other',learn:true,id:randomUUID()})).learned,undefined)
 let poll=bridge.receive('a-mac',{})
 for(let n=0;n<2;n++){
  const req=connectionIntent('راهنمای '+product+' رو روی مک بررسی کن')
  const answer=inspectConnection(ctx,'a',req,{live:true})
  const reply=await inspect((await poll).probe)
  assert.equal(reply.cached,n===1)
  assert.ok(!JSON.stringify(reply).includes('private'))
  poll=bridge.receive('a-mac',{reply})
  assert.match((await answer).answer,/--one/)
 }
 assert.equal(help,1)
 assert.equal(bridge.guide('b',product),undefined)
 assert.deepEqual(bridge.guide('a',product).commands,['--one','--two'])
 bridge.stop('a-mac')
 assert.equal((await poll).probe,null)
 assert.equal(bridge.guide('a',product),undefined)
})
test('pending probes do not carry over after revocation or a route change',async t=>{
 const {bridge,ctx,revoke}=worker(t)
 const poll=bridge.receive('a-mac',{})
 const check=bridge.inspect('a',product,{selectedOnly:true})
 const {probe}=await poll
 ctx.store.read=()=>({device:'other'})
 bridge.receive('a-mac',{reply:{id:probe.id,state:'ready'}})
 assert.equal((await check).state,'unknown')
 revoke()
 assert.throws(()=>bridge.receive('a-mac',{}),{status:403})
 assert.equal(bridge.inspect('a',product),undefined)
})
test('read requests never capture explicit delegation or chains of actions',()=>{
 assert.equal(connectionIntent('کار با '+product+' رو یاد بگیر').learn,true)
 assert.equal(connectionIntent('روی مک VLC نصبه؟').query,'vlc')
 for(const s of ['به آنتی گراویتی بگو تست بنویسه','روی مک VLC نصبه و یه فایل بفرست','/agy یک ابزار بساز'])assert.equal(connectionIntent(s),undefined)
})

test('permission to read a manual is not authority to execute an unknown tool',async()=>{
 const inspect=makeInspector([],async (name,options)=>{
   if(options)assert.deepEqual(options,{help:false,readManual:true})
   return {name,kind:'cli',state:'installed',...(options&&{manual:true,commands:['-h','--count']})}
 })
 const reply=await inspect({id:randomUUID(),name:product,learn:true})
 assert.equal(reply.manual,true)
 assert.deepEqual(reply.commands,['-h','--count'])
 assert.equal(reply.versionVerified,undefined)
})

test('natural requests distinguish Mac software, logged-in CLI, desktop delegation and pending work',async()=>{
 for(const text of ['ببین میتونی از آنتی گراویتی که تو ترمینال مکم لاگینه استفاده کنی؟','به Antigravity مک وصل شو ببین لاگینم','آنتی گرویتی من تو ترمینال الان لاگینه وصلی؟','تو به آنتی گراویتی من که روی ترمینال مکم لاگین کردم دسترسی داری؟'])
   assert.equal(connectionIntent(text)?.coding,true,text)
 for(const text of ['میتونی به '+product+' مک من وصل بشی؟','بررسی کن '+product+' روی مک من نصبه؟'])
   assert.equal(connectionIntent(text)?.query,product,text)
 for(const text of ['کنترل مک من رو بگیر','به مکم دسترسی داری؟','الان میتونی مک منو کنترل کنی؟','can you control my mac?']){
   const req=connectionIntent(text)
   assert.equal(req?.query,'mac',text)
   const sharing=[]
   const ctx={screens:{status:uid=>{assert.equal(uid,'a');return {sharing}}},localApps:{online:()=>true}}
   const check=async()=> (await inspectConnection(ctx,'a',req,{live:true})).state
   assert.equal(await check(),'offline')
   sharing.push({id:'mine'})
   assert.equal(await check(),'online')
   sharing[0].delegation=true
   assert.equal(await check(),'delegated')
 }
 for(const text of ['راهنمای '+product+' رو روی مک ترجمه کن','روی مک برنامه رو باز کن','کنترل مک رو بگیر و پروژه رو تست کن','send my mac screen to support','connect to my mac and close the window'])
    assert.equal(connectionIntent(text),undefined,text)
})
