import test from 'node:test'
import assert from 'node:assert/strict'
import {ownerOpinion} from '../api/studio/reason.mjs'

const reply=()=>({content:JSON.stringify({edits:[{name:'reply',text:'consider precedence'}]})})
function fixture(){
  const flags={owner:true,'reasoning-antigravity':true}
  const log=[]
  const ctx={store:{read:(_,key)=>flags[key],get:()=>null},studioOwner:async prompt=>{log.push(prompt);return reply()}}
  const state={uid:'owner-id',id:'this-chat'}
  const run=(input='sample',signal=AbortSignal.timeout(2000))=>ownerOpinion(ctx,state,'check',input,signal)
  return {ctx,state,flags,log,run}
}
test('a private server opinion is opt-in and not an execution route',async()=>{
  const {flags,run,log}=fixture()
  for(const key of ['owner','reasoning-antigravity']){
    flags[key]=false
    assert.equal(await run(),undefined)
    flags[key]=true
  }
  flags.model={provider:'personal'}
  assert.equal(await run(),undefined)
  delete flags.model
  assert.equal(await run('password=synthetic-secret'),undefined)
  assert.equal(log.length,0)
  assert.equal(await run(),'consider precedence')
  assert.equal(await run(),undefined)
  assert.equal(log.length,1)
  assert.ok(log[0].startsWith('Hamrah Studio v1. '))
  assert.ok(!log[0].includes('owner-id'))
})
test('attachments, other accounts, local-only work and busy studios never silently cross over',async()=>{
  for(const data of [{onServer:true},{screen:'computer'},{privateReadSeen:true},{selectedPdfs:['pdf']},{brief:{}},{project:{}}]){
    const f=fixture()
    Object.assign(f.state,data)
    assert.equal(await f.run(),undefined)
    assert.deepEqual(f.log,[])
  }
  const f=fixture()
  f.ctx.cloudCoding={device:()=>({online:true,id:'different'})}
  assert.equal(await f.run(),undefined)
  delete f.ctx.cloudCoding
  f.ctx.store.get=()=>({active:1})
  assert.equal(await f.run(),undefined)
  assert.deepEqual(f.log,[])
})
test('a 503 or malformed reviewer can fall back, cancellation propagates',async()=>{
  for(const response of [async()=>{throw Error('busy')},async()=>({content:'wrong envelope'})]){
    const f=fixture()
    f.ctx.studioOwner=response
    assert.equal(await f.run(),undefined)
  }
  const f=fixture()
  await assert.rejects(f.run('test',AbortSignal.abort()),{name:'AbortError'})
})
