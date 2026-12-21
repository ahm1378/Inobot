import {test} from 'node:test'
import assert from 'node:assert/strict'
import {executeJob} from '../devices/share.mjs'

function setup(){
  const calls=[]
  const delegate={apps:['Example Desk'],clear:async()=>calls.push(['clear']),send:async action=>{
    calls.push(['delegated',action])
    return action.kind==='key'?{manual:true}:{ok:true}
  }}
  const manual=async command=>{calls.push(['manual',command]);return {ok:true}}
  return {calls,delegate,manual}
}

test('both local and per-job consent are required, including for OCR',async()=>{
  const {calls,delegate,manual}=setup()
  const action={kind:'observe'}
  for(const delegation of [false,undefined,'true',1])
    await executeJob({action,delegation},delegate,manual)
  await executeJob({action,delegation:true},null,manual)
  assert.deepEqual(calls,[...Array(4).fill([['clear'],['manual','observe']]).flat(),['manual','observe']])
  await executeJob({action,delegation:true},delegate,manual)
  assert.deepEqual(calls.at(-1),['delegated',action])
})
test('the native gate can return a consequential action to one-shot confirmation',async()=>{
  const {calls,delegate,manual}=setup()
  const action={kind:'key',key:'enter'}
  await executeJob({action,delegation:true},delegate,manual)
  assert.deepEqual(calls,[['delegated',action],['manual','action']])
  delegate.send=async()=>{throw Error('expired')}
  await assert.rejects(executeJob({action,delegation:true},delegate,manual),/expired/)
  assert.equal(calls.length,2)
})
test('focus never falls back to launching an unselected app, a path or a URL',async()=>{
  const {calls,delegate,manual}=setup()
  const action={kind:'focus',app:'eXample Desk'}
  await assert.rejects(executeJob({action},delegate,manual))
  await assert.rejects(executeJob({action,delegation:true},null,manual))
  for(const app of ['foo\nobserve','/bin/sh','https://example.org','some..thing','  Foo'])
    await assert.rejects(executeJob({action:{kind:'focus',app},delegation:true},delegate,manual))
  assert.deepEqual(await executeJob({action:{kind:'focus',app:'Unknown'},delegation:true},delegate,manual),{ok:false})
  assert.deepEqual(calls,[])
  assert.deepEqual(await executeJob({action,delegation:true},delegate,manual),{ok:true})
  assert.deepEqual(calls,[['delegated',action]])
})
