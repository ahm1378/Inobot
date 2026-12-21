import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,rmSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {openStore} from '../api/store.mjs'
import {createAlongside} from '../api/alongside.mjs'

function fixture(t,ask){
  const dir=mkdtempSync(join(tmpdir(),'alongside-'))
  const store=openStore(dir,{})
  const {run,get}=store
  t.after(()=>{store.db.close();rmSync(dir,{recursive:true,force:true})})
  for(const uid of ['owner','other']){
    run('INSERT INTO accounts(id,name) VALUES (?,?)',uid,uid)
    for(const bot of ['assistant','writer'])run('INSERT INTO bots VALUES (?,?,?,?,?)',uid,bot,bot,bot,'')
  }
  const add=(id,uid,bot)=>run(`INSERT INTO turns(id,uid,bot,input,created,status,stage,events,state)
    VALUES (?,?,?,'private original request',?,'running','دارم جواب رو آماده می‌کنم','["private action","more details"]',?)`,
    id,uid,bot,Date.now(),Buffer.from('private sealed data'))
  add('parent','owner','assistant')
  add('second','owner','writer')
  add('third','other','assistant')
  const row=id=>get('SELECT * FROM turns WHERE id=?',id)
  const calls=[]
  const start=createAlongside({
    store,signature:uid=>'signature-'+uid,
    preferences:{context:uid=>['preference-'+uid,'password: private']},
    ask(...args){calls.push(args);return ask?.(...args)}
  })
  const reply=(text,onServer)=>start('owner','assistant',text,row('parent'),onServer)
  return {start,calls,run,get,row,reply}
}

test('status, greetings and acknowledgements finish locally with recorded progress',async t=>{
  const {calls,reply,row,run}=fixture(t)
  const parent=row('parent')
  for(const [text,pattern] of [
    ['سلام، تا کجا رسیدی؟',/دارم جواب رو آماده می‌کنم.*۲ مرحله/],['الان داری چیکار می‌کنی؟',/در جریانه/],
    ['چقدر مونده؟',/برآورد دقیقی ندارم/],['Any updates?',/2 steps/],['ETA?',/no reliable estimate/],
    ['مرسی!',/خواهش/],['Thank you',/welcome/],['سلام',/سلام/],['Hello!',/Hi/],['باشه',/باشه/],['OK',/Got it/],
    ['لطفاً متوقفش کن',/توقف/],['Please delete that',/Stop/],['پروژه رو تغییر بده',/توقف/]
  ]){
    const job=reply(text)
    const turn=row(job.id)
    assert.equal(turn.status,'done',text)
    assert.equal(turn.brief,1)
    assert.match(turn.output,pattern)
    assert.doesNotMatch(turn.output,/private/)
    await job.task
  }
  assert.deepEqual(row('parent'),parent)
  run("UPDATE turns SET status='remote',stage='password: private' WHERE id='parent'")
  const remote=row(reply('چه خبر؟').id)
  assert.match(remote.output,/روی کامپیوتر/)
  assert.doesNotMatch(remote.output,/private/)
  assert.equal(calls.length,0)
})

test('a chat message cannot approve, decline, modify or stop an active step',async t=>{
  const {calls,reply,row,run}=fixture(t)
  run("UPDATE turns SET status='waiting',approval=?,until=? WHERE id='parent'",'{"details":"private"}',Date.now()+60000)
  const parent=row('parent')
  for(const text of ['تأیید می‌کنم','ادامه بده','آره','باشه','لغو کن','چی شد؟','approve','yes','go ahead','stop']){
    const job=reply(text)
    await job.task
    assert.match(row(job.id).output,/کارت تأیید|approval card/)
    assert.doesNotMatch(row(job.id).output,/private/)
  }
  assert.deepEqual(row('parent'),parent)
  assert.equal(calls.length,0)
})

test('the model gets only the new question and owned preferences without tools',async t=>{
  const pending=Promise.withResolvers()
  const {calls,reply,row}=fixture(t,()=>pending.promise)
  const parent=row('parent')
  const question='سلام، چرا آسمان آبیه؟'
  const job=reply(question,true)
  assert.equal(calls.length,0)
  assert.equal(row(job.id).status,'replying')
  await Promise.resolve()
  assert.equal(calls.length,1)
  const [state,messages,tools,careful]=calls[0]
  assert.deepEqual(state,{uid:'owner',bot:'assistant',id:job.id,onServer:true,signature:'signature-owner'})
  assert.deepEqual(tools,[])
  assert.equal(careful,false)
  assert.deepEqual(messages.at(-1),{role:'user',content:question})
  assert.match(JSON.stringify(messages),/preference-owner/)
  assert.doesNotMatch(JSON.stringify(messages),/private|signature-owner|preference-other|دارم جواب/)
  pending.resolve({content:'به دلیل پراکندگی نور.'})
  await job.task
  const turn=row(job.id)
  assert.equal(turn.status,'done')
  assert.equal(turn.output,'به دلیل پراکندگی نور.')
  assert.equal(turn.stage,'')
  assert.equal(turn.brief,1)
  assert.deepEqual(row('parent'),parent)
})

test('two model slots per owner still allow local replies and other accounts',async t=>{
  const pending=Promise.withResolvers()
  const {start,reply,row,calls}=fixture(t,()=>pending.promise)
  const first=reply('question 1')
  const second=start('owner','writer','question 2',row('second'))
  assert.throws(()=>reply('question 3'),{status:429})
  const third=start('other','assistant','question 3',row('third'))
  assert.equal(row(reply('Status?').id).status,'done')
  await Promise.resolve()
  assert.equal(calls.length,3)
  pending.resolve({content:'A short reply.'})
  await Promise.all([first.task,second.task,third.task])
  await reply('question 4').task
  assert.equal(calls.length,4)
})

test('bad input, credentials and inactive or mismatched parents are rejected before storage',t=>{
  const {start,reply,row,run,get,calls}=fixture(t)
  for(const text of [null,{},' ','\u200d','a\0b','x'.repeat(2001),'رمز عبور من نمونه','password: sample','https://example.org/?token=test']){
    assert.throws(()=>reply(text),{status:400})
  }
  const parent=row('parent')
  assert.throws(()=>start('other','assistant','hi',parent),{status:409})
  assert.throws(()=>start('owner','writer','hi',parent),{status:409})
  run("UPDATE turns SET status='waiting',until=0 WHERE id='parent'")
  assert.throws(()=>start('owner','assistant','hi',parent),{status:409})
  run("UPDATE turns SET status='done' WHERE id='parent'")
  assert.throws(()=>start('owner','assistant','hi',parent),{status:409})
  assert.equal(get('SELECT count(*) n FROM turns').n,3)
  assert.equal(calls.length,0)
})

test('provider failures, unsafe output and unexpected tools do not leak or alter the active turn',async t=>{
  const replies=[null,{content:'password: private'},{content:'private',tool_calls:[{name:'remember'}]},{content:'I just deleted your file.'},{content:'انجام شد.'}]
  const {reply,row}=fixture(t,()=>{
    const answer=replies.shift()
    if(!answer)throw Object.assign(Error('private provider details'),{public:true})
    return answer
  })
  const parent=row('parent')
  while(replies.length){
    const job=reply('What is a comet?')
    await job.task
    const turn=row(job.id)
    assert.equal(turn.status,'failed')
    assert.equal(turn.brief,1)
    assert.equal(turn.output,'I couldn’t answer this message.')
  }
  assert.deepEqual(row('parent'),parent)
})

test('late answers do not overwrite interrupted turns',async t=>{
  const pending=Promise.withResolvers()
  const {reply,row,run}=fixture(t,()=>pending.promise)
  const job=reply('What is a nebula?')
  await Promise.resolve()
  run("UPDATE turns SET status='failed',output='interrupted' WHERE id=?",job.id)
  pending.resolve({content:'Late answer'})
  await job.task
  assert.equal(row(job.id).output,'interrupted')
})
