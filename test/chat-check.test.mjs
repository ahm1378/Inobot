import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {randomUUID} from 'node:crypto'
import {createApp} from '../api/server.mjs'
import {checkOutputs} from '../api/quality.mjs'

const text=content=>({role:'assistant',content})
const author=code=>({role:'assistant',content:null,tool_calls:[{id:randomUUID(),type:'function',function:{name:'workspace_run',
  arguments:JSON.stringify({language:'python',purpose:'محاسبه',code,outputs:['stats.json']})}}]})
const reference=text('{"python":"independent script"}')
const done=text('فایل کنار پیام آماده است.')
const request='میانه را از 2,7,9 با کد در فایل stats.json با کلید x بنویس.'
function setup(t,attempts,steps){
  const dir=mkdtempSync(join(tmpdir(),'chat-check-')),calls=[],jobs=[]
  const app=createApp({DATA_DIR:dir,OPENROUTER_API_KEY:'synthetic',DEFAULT_MODEL:'test/basic'},{
    complete:async({messages,tools,model,onUsage})=>{
      calls.push({messages:structuredClone(messages),tools,model})
      onUsage(0.0001)
      const reply=attempts.shift()
      if(reply instanceof Error)throw reply
      return reply
    },
    forge:async job=>{
      jobs.push(job)
      const next=steps.shift()
      if(next instanceof Error)throw next
      if(typeof next==='object')return next
      return {ok:true,tests:1,files:{[job.files['solve.py']?'reference.json':'stats.json']:'{"x":'+next+'}'},log:'ok'}
    }
  })
  t.after(()=>{app.server.emit('close');app.store.db.close();rmSync(dir,{force:true,recursive:true})})
  const uid='a',bot='assistant'
  app.store.run('INSERT INTO accounts (id,name) VALUES (?,?)',uid,uid)
  app.store.run('INSERT INTO bots VALUES (?,?,?,?,?)',uid,bot,bot,bot,'')
  app.experience.enable(uid,true)
  const turn=()=>app.agent.history(uid,bot).at(-1)
  const start=async (inside=true)=>{
    await app.agent.start(uid,bot,request).task
    assert.equal(turn().approval.name,'workspace_run')
    await app.agent.decide(uid,turn().id,turn().approval.nonce,true,inside).task
    return turn()
  }
  return {app,calls,jobs,turn,start}
}
test('independent solver sees only original request; one disagreement gets a bounded fresh computation, atomic new download',async t=>{
  const h=setup(t,[author('wrong-marker'),reference,text('{"python":"third pass"}'),done],[54321,7,7])
  const turn=await h.start()
  assert.equal(turn.status,'done')
  assert.match(turn.events.join(' '),/دو جواب متفاوت/)
  assert.match(turn.events.join(' '),/جواب مشترک/)
  assert.doesNotMatch(JSON.stringify(h.calls[2].messages),/wrong-marker|54321|independent script/)
  assert.doesNotMatch(JSON.stringify(h.calls[3].messages),/wrong-marker|54321/)
  assert.equal(h.calls.length,4)
  assert.deepEqual(h.calls[1].tools,[])
  assert.doesNotMatch(JSON.stringify(h.calls[1].messages),/wrong-marker|54321/)
  assert.deepEqual(h.jobs[1].files,{'solve.py':'independent script','goal.txt':request})
  assert.equal(h.jobs.length,3)
  const files=h.app.artifacts.list('a',turn.id)
  assert.equal(files.length,1)
  assert.equal(h.app.artifacts.file('a',files[0].id).text,'{"x":7}')
  assert.equal(h.app.experience.status('a').runs,1)
})
test('unresolved discrepancy cannot be reported as success or learned',async t=>{
  const h=setup(t,[author('x'),reference,text('{"python":"third"}'),done],[4,7,5])
  const turn=await h.start()
  assert.equal(turn.status,'failed')
  assert.match(turn.output,/هنوز تأیید نشده/)
  assert.equal(h.calls.length,3)
  assert.equal(h.app.experience.status('a').runs,0)
})
test('without local grant there is no second program and a correction needs approval',async t=>{
  const h=setup(t,[author('x'),text('FIX: missing element'),author('y')],[4])
  const turn=await h.start(false)
  assert.equal(turn.status,'waiting')
  assert.equal(turn.approval.name,'workspace_run')
  assert.equal(h.jobs.length,1)
})
test('partial provider failure preserves independently matched output and qualifies the summary',async t=>{
  const h=setup(t,[author('x'),reference,Object.assign(Error('unknown'),{status:502,public:true})],[7,7])
  const turn=await h.start()
  assert.equal(turn.status,'done')
  assert.match(turn.output,/توضیح پایانی مدل کامل نشد/)
  assert.equal(h.app.artifacts.list('a',turn.id).length,1)
  assert.equal(h.app.experience.status('a').runs,0)
})
test('interrupted local worker retries before another charge, never a remote effect',async t=>{
  const h=setup(t,[author('x'),done],[Object.assign(Error('offline'),{status:503,public:true}),7])
  const turn=await h.start(false)
  assert.equal(turn.status,'done')
  assert.equal(h.jobs.length,2)
  assert.equal(h.calls.length,2)
  assert.match(turn.events.join('/'),/قطع شد/)
})
test('same failed program is skipped, a different implementation can still repair the file',async t=>{
  const h=setup(t,[author('x'),author('x'),author('y'),reference,done],[{ok:false,tests:0,log:'AssertionError'},7,7])
  const turn=await h.start()
  assert.equal(turn.status,'done')
  assert.equal(h.jobs.length,3)
  assert.match(h.calls[2].messages.at(-1).content,/Unchanged failed/)
})
test('batch validation does not replace a draft with an incomplete revision or change completed artifacts',async t=>{
  const h=setup(t,[author('x'),done],[7])
  const turn=await h.start(false)
  const a=h.app.artifacts,old=a.list('a',turn.id)[0]
  assert.equal(a.publish('a',turn.id,{'stats.json':'{}'},[old.id]),null)
  h.app.store.run("UPDATE turns SET status='running' WHERE id=?",turn.id)
  assert.equal(a.publish('a',turn.id,{'stats.json':'{}','other.json':'sk-or-v1-'+'a'.repeat(35)},[old.id]),null)
  assert.equal(a.file('a',old.id).text,'{"x":7}')
  assert.equal(a.list('a',turn.id).length,1)
})
test('structured outputs are parsed before any batch is delivered',()=>{
  const valid=(key,content)=>checkOutputs({[key]:content},[key]).ok
  assert.ok(valid('x.csv','\uFEFFid,count\r\n1,"a,b"\r\n2,"c\nd"\r\n'))
  assert.ok(valid('x.json','{"x":1}'))
  for(const s of ['{"a":NaN}','[1e999]','{"x":3,}'])assert.equal(valid('x.json',s),false)
  for(const s of ['a,b\n1,2,3','a,b\n1,"no end'])assert.equal(valid('x.csv',s),false)
})
test('a provider-confirmed and billed length stop gets only one smaller step and no partial action is replayed',async t=>{
  const interrupted=Object.assign(new Error('length'),{public:true,truncated:true,priced:true,status:502})
  const h=setup(t,[interrupted,author('x'),done],[7])
  const turn=await h.start(false)
  assert.equal(turn.status,'done')
  assert.equal(h.calls[0].model,'test/basic')
  assert.notEqual(h.calls[1].model,h.calls[0].model)
  assert.match(h.calls[1].messages.at(-1).content,/length limit/)
  assert.equal(h.jobs.length,1)
  assert.equal(h.calls.length,3)
})
test('unpriced truncation is never automatically resubmitted',async t=>{
  const h=setup(t,[Object.assign(new Error('length'),{public:true,truncated:true,priced:false,status:502})],[])
  await h.app.agent.start('a','assistant',request).task
  assert.equal(h.turn().status,'failed')
  assert.equal(h.calls.length,1)
  assert.equal(h.jobs.length,0)
})
test('a missing independent output cannot be marked done, reused as a skill or erased by a convincing summary',async t=>{
  const h=setup(t,[author('x'),reference,done],[7,{ok:true,tests:1,files:{},log:'looks correct'}])
  const turn=await h.start()
  assert.equal(turn.status,'failed')
  assert.match(turn.output,/نتیجه تأیید نشده/)
  assert.equal(h.calls.length,2)
  assert.equal(h.app.experience.status('a').runs,0)
  assert.equal(h.app.artifacts.list('a',turn.id).length,1)
})
test('if the fresh third solution confirms the initial answer the original download survives',async t=>{
  const h=setup(t,[author('x'),reference,text('{"python":"alternate"}'),done],[7,4,7])
  const turn=await h.start()
  assert.equal(turn.status,'done')
  assert.match(turn.events.join(' '),/جواب اصلی رو تأیید کردن/)
  assert.equal(h.calls.length,4)
  assert.equal(h.app.artifacts.list('a',turn.id).length,1)
})
