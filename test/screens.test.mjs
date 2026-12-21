import test from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {mkdtempSync,rmSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {openStore} from '../api/store.mjs'
import {createDeviceBridge} from '../devices/server.mjs'
import {createScreens} from '../api/screens.mjs'
import {screenAction} from '../devices/screen-protocol.mjs'
import {catalog,parseCall} from '../api/tools.mjs'

const jpeg=Buffer.concat([Buffer.from([255,216]),Buffer.alloc(100),Buffer.from([255,217])])
const action={kind:'click',x:0.4,y:0.22}
function setup(t){
  const dir=mkdtempSync(join(tmpdir(),'screens-'))
  let time=100000
  const now=()=>time
  const store=openStore(dir,{})
  const calls=[]
  const env={DESK_TOKEN_1:'a'.repeat(48),DESK_TOKEN_2:'b'.repeat(48),DESK_TOKEN_3:'c'.repeat(48)}
  const devices=createDeviceBridge(store,now)
  const screens=createScreens(store,devices,{now,env,fetch:async(url,options)=>{
    calls.push({url,options})
    return url.endsWith('/frame')?new Response(jpeg):Response.json({ok:true})
  }})
  t.after(()=>{screens.close();store.db.close();rmSync(dir,{recursive:true})})
  for(const uid of ['owner','member','third','fourth'])store.run('INSERT INTO accounts(id,name) VALUES(?,?)',uid,uid)
  const pair=(uid='owner',caps=['screen'])=>devices.pair({name:'Test Mac',code:devices.pairCode(uid).code,capabilities:caps})
  const {token,id}=pair(),session=randomUUID()
  const beat=fields=>screens.heartbeat(token,{session,ttlMs:30000,...fields})
  return {devices,screens,beat,calls,id,pair,store,token,env,session,tick:n=>time+=n}
}

test('three independent desktop allocations are stable and never use a user-supplied host',async t=>{
  const {screens,calls,env}=setup(t)
  for(const [index,uid] of ['third','member','owner','member'].entries()){
    const n=[1,2,3,2][index]
    assert.deepEqual(await screens.frame(uid,'cloud'),jpeg)
    assert.equal(calls.at(-1).url,'http://desk'+n+':7890/frame')
    assert.equal(calls.at(-1).options.headers.Authorization,'Bearer '+env['DESK_TOKEN_'+n])
    assert.equal(calls.at(-1).options.redirect,'error')
  }
  await assert.rejects(screens.frame('fourth','cloud'))
  await assert.rejects(screens.frame('owner','http://other'))
  await assert.rejects(screens.input('owner','cloud',{kind:'write',name:'secret.txt',text:'abc'}))
  assert.equal(calls.length,4)
})

test('sharing is temporary and limited to the paired account; never stores a frame',async t=>{
  const {screens,store,id,beat,pair,tick}=setup(t)
  const generic=pair('member',['list'])
  assert.throws(()=>screens.heartbeat(generic.token,{opening:true,session:randomUUID(),ttlMs:90000}))
  assert.throws(()=>beat({opening:true,ttlMs:900001}))
  assert.equal(beat({opening:true}).viewing,false)
  assert.deepEqual(screens.status('member').sharing,[])
  assert.equal(screens.status('owner').sharing[0].id,id)
  await assert.rejects(screens.frame('member',id))
  await assert.rejects(screens.input('member',id,action))
  assert.equal(await screens.frame('owner',id),null)
  assert.throws(()=>beat({frame:Buffer.alloc(240).toString('base64')}))
  assert.equal(beat({frame:jpeg.toString('base64')}).viewing,true)
  assert.deepEqual(await screens.frame('owner',id),jpeg)
  assert.equal(store.get('SELECT count(*) n FROM device_jobs').n,0)
  tick(9010);assert.equal(await screens.frame('owner',id),null)
  tick(5000);assert.deepEqual(screens.status('owner').sharing,[])
  assert.equal(beat({opening:true}).stop,true)
})

test('native approval receipt is single-use, cannot queue another action, and stop cancels pending input',async t=>{
  const {screens,id,beat}=setup(t)
  beat({opening:true})
  const task=screens.input('owner',id,action)
  await assert.rejects(screens.input('owner',id,action))
  const job=beat({}).job
  assert.deepEqual(job.action,action)
  assert.equal(beat({}).job,undefined)
  beat({outcome:{id:'stale',result:{ok:true}}})
  beat({outcome:{id:job.id,result:{ok:true}}})
  assert.deepEqual(await task,{ok:true})
  const pending=screens.input('owner',id,action)
  screens.stop('member',id)
  assert.ok(beat({}).job)
  screens.stop('owner',id)
  await assert.rejects(pending)
  assert.equal(beat({}).stop,true)
})

test('observe is only offered to a selected Mac and requires an authorized call',async t=>{
  const {screens,id,beat,devices,store}=setup(t)
  const ctx={screens,devices,store,channels:{status:()=>({gmail:{}})}}
  beat({opening:true})
  assert.ok(!catalog(ctx,'owner','assistant').mac_observe)
  assert.ok(!catalog(ctx,'member','assistant',id).mac_action)
  const tools=catalog(ctx,'owner','assistant',id)
  assert.ok(tools.mac_observe)
  assert.throws(()=>parseCall(tools,{function:{name:'mac_action',arguments:'{"kind":"text","key":"v"}'}}))
  await assert.rejects(screens.input('owner',id,{kind:'observe'}))
  const task=tools.mac_observe.run({})
  const {job}=beat({})
  beat({outcome:{id:job.id,result:{ok:true,app:'Editor',extra:'ignored',items:[{text:'hello',x:0,y:0.8}]}}})
  assert.deepEqual(await task,{app:'Editor',items:[{text:'hello',x:0,y:0.8}]})
})

test('screen command language excludes arbitrary commands, paths and malformed keys or coordinates',()=>{
  for(const bad of [{kind:'shell'},{kind:'click',x:-1,y:0},{...action,path:'/tmp'},{kind:'key',key:'$'},{kind:'text',text:'x\ny'},{kind:'scroll',delta:0,x:0,y:1},{kind:'key',key:'n',modifiers:['ctrl','ctl']},{kind:'drag',x:0,y:0}])assert.throws(()=>screenAction(bad))
  for(const allowed of [action,{kind:'text',text:'سلام'},{kind:'key',key:'s',modifiers:['command']},{kind:'scroll',x:1,y:0,delta:200},{kind:'drag',x:1,y:1,endX:0,endY:0}])assert.deepEqual(screenAction(allowed),allowed)
})
