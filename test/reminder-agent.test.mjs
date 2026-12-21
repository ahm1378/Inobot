import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {openStore} from '../api/store.mjs'
import {createReminders} from '../api/reminders.mjs'
import {createAgent} from '../api/agent.mjs'

test('a chat reminder has a fixed due time, requires a fresh approval, and cannot use a paid model or enter model history',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'reminder-agent-'))
  const store=openStore(dir,{})
  t.after(()=>{store.db.close();rmSync(dir,{recursive:true,force:true})})
  const uid=await store.register('آزمایش','temporary-local-password',store.invite())
  let now=Date.now(),calls=0
  const reminders=createReminders(store,{now:()=>now})
  const make=()=>createAgent({store,env:{OPENROUTER_API_KEY:'synthetic'},reminders,
    budget:{reserve(){calls++;throw Error('unexpected charge')}},
    complete(){calls++;throw Error('unexpected call')},
    memory:{recall(){throw Error('unexpected read')}}})
  let agent=make()
  const run=async()=>await agent.start(uid,'assistant','۲۰ دقیقه دیگه یادم بنداز به سارا زنگ بزنم').task
  const last=()=>agent.history(uid,'assistant').at(-1)
  const pending=()=>reminders.list(uid,'assistant')
  await run()
  const denied=last()
  assert.equal(denied.approval.name,'reminder')
  assert.equal(denied.approval.details.text,'به سارا زنگ بزنم')
  assert.deepEqual(pending(),[])
  agent.decide(uid,denied.id,denied.approval.nonce,false)
  assert.deepEqual(pending(),[])
  await run()
  const row=last()
  agent=make()
  agent.recover()
  assert.throws(()=>agent.decide(uid,row.id,denied.approval.nonce,true),{status:409})
  await agent.decide(uid,row.id,row.approval.nonce,true).task
  assert.throws(()=>agent.decide(uid,row.id,row.approval.nonce,true),{status:409})
  assert.equal(pending().length,1)
  assert.equal(pending()[0].at,row.until)
  now=row.until
  reminders.tick()
  assert.equal(last().input,'به سارا زنگ بزنم')
  assert.deepEqual(pending(),[])
  assert.equal(store.get('SELECT count(*) n FROM turns WHERE brief=0').n,0)
  assert.equal(calls,0)
})
