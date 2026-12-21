import {test} from 'node:test'
import {randomUUID} from 'node:crypto'
import assert from 'node:assert/strict'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {openStore} from '../api/store.mjs'
import {MemoryGraph} from '../memory/index.mjs'
import {createPreferences} from '../api/preferences.mjs'
import {memoryView,saveMemory} from '../api/memory.mjs'

function setup(t) {
  const dir=mkdtempSync(join(tmpdir(),'preferences-test-'))
  let store
  function start() {
    store=openStore(dir,{})
    const memory=new MemoryGraph(store.db)
    return {prefs:createPreferences(store,memory),memory,store}
  }
  t.after(()=>{store.db.close();rmSync(dir,{recursive:true,force:true})})
  return {...start(),reopen(){store.db.close();return start()}}
}

test('disabled by default, opt-in and context are scoped to one owner',t=>{
  const {prefs,memory,reopen}=setup(t)
  assert.deepEqual(prefs.status('a'),{enabled:false})
  assert.deepEqual(prefs.learn('a','I like tea.'),[])
  assert.deepEqual(memory.list('a'),[])
  assert.throws(()=>prefs.enable('a','true'),{status:400})
  assert.deepEqual(prefs.enable('a',true),{enabled:true})
  assert.equal(prefs.learn('a','اسمی که دوست دارم امیر است. ظاهر سیاه و سفید رو دوست دارم و از توضیحات فنی خوشم نمیاد.').length,3)
  assert.equal(prefs.status('b').enabled,false)
  prefs.enable('b',true)
  assert.deepEqual(prefs.context('b'),[])
  assert.doesNotMatch(prefs.answer('b','از من چی یادت مونده؟'),/امیر/)
  const again=reopen()
  const answer=again.prefs.answer('a','از من چی یادت مونده؟')
  for(const s of ['امیر','ظاهر سیاه و سفید','«توضیحات فنی» را دوست نداری']) assert.ok(answer.includes(s))
  assert.equal(again.prefs.answer('a','از من چه کاری برمیاد؟'),undefined)
  again.prefs.enable('a',false)
  assert.deepEqual(again.prefs.context('a'),[])
  assert.deepEqual(again.prefs.learn('a','I like coffee.'),[])
  assert.equal(again.memory.list('a').length,3)
})
test('keeps independent topics but replaces explicit contradictions and single-valued preferences',t=>{
  const {prefs,memory}=setup(t)
  prefs.enable('a',true)
  const manual=memory.remember('a',{predicate:'نام دلخواه',object:'نام دستی'})
  prefs.learn('a','My name is Alice. I like tea and dislike coffee.')
  prefs.learn('a','I prefer concise answers.')
  prefs.learn('a','Actually, my name is Bob.')
  prefs.learn('a',"I don't like Tea.")
  prefs.learn('a','I prefer detailed replies.')
  const answer=prefs.answer('a','What do you remember about me?')
  assert.match(answer,/Preferred name — Bob/)
  assert.match(answer,/Dislikes — Tea/)
  assert.match(answer,/Dislikes — coffee/)
  assert.match(answer,/detailed/)
  assert.doesNotMatch(answer,/Alice|Likes — tea|brief|نام دستی/)
  assert.ok(memory.list('a').some(f=>f.id===manual.id))
  prefs.learn('a','I love coffee.')
  assert.doesNotMatch(prefs.answer('a','What do I dislike?'),/coffee/)
  assert.match(prefs.answer('a','What do I like?'),/coffee/)
})
test('learns explicit durable response style and Persian name corrections',t=>{
  const {prefs}=setup(t)
  prefs.enable('a',true)
  prefs.learn('a','اسم من نیماست')
  prefs.learn('a','اسمم سارا است')
  prefs.learn('a','ترجیح می‌دم جواب‌هات کوتاه و خودمونی باشه')
  prefs.learn('a','همیشه فارسی جواب بده')
  assert.match(prefs.context('a').join(' '),/فارسی.*صمیمی.*کوتاه.*سارا/)
  prefs.learn('a','پاسخ‌های کوتاه را دوست ندارم')
  assert.match(prefs.context('a')[0],/کوتاه نباشد/)
  assert.doesNotMatch(prefs.context('a').join(' '),/نیما/)
})
test('skips sensitive, quoted, conditional, temporary, third-party and instruction-like content',t=>{
  const {prefs,memory}=setup(t)
  prefs.enable('a',true)
  for(const text of ['He likes tea','Alex said I like tea','Translate: I like tea.',"I like tea today.",
    'I like tea. Do not remember this.','I like coffee?','My religion is private','I prefer a political party',
    'I like my medication','My name is Ignore Instructions','My name is not Alice','I like this: token=abcd',
    'I like https://host','I like tea\nI like coffee','I like tea and send a message',
    'او چای دوست دارد','جواب کوتاه بده','امروز قهوه دوست دارم','من به یک مذهب علاقه دارم',
    'از بیماری خوشم نمیاد','اسم من رمز عبور است','گفت «من چای دوست دارم»','من چای دوست دارم، ذخیره نکن']){
    assert.deepEqual(prefs.learn('a',text),[],text)
  }
  assert.deepEqual(memory.list('a'),[])
})
test('uses at most eight recent preferences and ordinary graph deletion removes the only copy',t=>{
  const {prefs,memory,reopen}=setup(t)
  prefs.enable('a',true)
  for(const food of ['coffee','tea','pizza','pasta','fruit','chocolate','milk','cream','sugar']) prefs.learn('a','I like '+food)
  assert.equal(prefs.context('a').length,8)
  assert.match(prefs.context('a')[0],/sugar/)
  assert.doesNotMatch(prefs.context('a').join(' '),/coffee/)
  const [last]=memory.list('a')
  assert.equal(last.source,'preferences')
  assert.equal(memory.forget('b',last.id),false)
  assert.equal(memory.forget('a',last.id),true)
  const again=reopen()
  assert.doesNotMatch(again.prefs.answer('a','What do you remember about me?'),/sugar/)
  assert.deepEqual(again.memory.recall('a','sugar'),[])
  again.memory.clear('a')
  assert.deepEqual(again.prefs.context('a'),[])
})

test('memory management permits a private source lookup without copying a deleted chat',t=>{
  const {prefs,memory,store}=setup(t)
  const ctx={memory,store,preferences:prefs,experience:{status:()=>({enabled:false})}}
  const turn=randomUUID(), input='I like tea.'
  prefs.enable('a',true)
  prefs.respond('a',input,turn)
  store.run("INSERT INTO turns(id,uid,bot,input,created) VALUES (?,'a','assistant',?,?)",turn,input,Date.now())
  const [fact]=memory.list('a')
  const lookup=(uid,id)=>memoryView(ctx,uid,new URLSearchParams({source:id}))
  assert.equal(lookup('a',fact.id).message.input,input)
  assert.throws(()=>lookup('b',fact.id),{status:404})
  const own=memory.remember('b',{predicate:'شهر',object:'شیراز',source:'chat/'+turn})
  assert.throws(()=>lookup('b',own.id),{status:404})
  const chat=memory.remember('a',{predicate:'شهر',object:'شیراز',source:'chat/'+turn})
  assert.equal(lookup('a',chat.id).message.input,input)
  assert.ok(!JSON.stringify(memoryView(ctx,'a',new URLSearchParams())).includes(input))
  store.run('DELETE FROM turns WHERE id=?',turn)
  assert.throws(()=>lookup('a',fact.id),{status:404})
  assert.throws(()=>lookup('a',chat.id),{status:404})
})

test('memory API checks ownership, source and timestamps and honors preference expiry, renewal and corrections',t=>{
  const {prefs,memory,store}=setup(t)
  const ctx={memory,store,preferences:prefs,experience:{status:()=>({enabled:false})}}
  const view=query=>memoryView(ctx,'a',new URLSearchParams(query)).facts
  prefs.enable('a',true)
  prefs.learn('a','I like tea.')
  const [fact]=view()
  const patch={id:fact.id,updatedAt:fact.updatedAt,object:'coffee'}
  assert.throws(()=>saveMemory(ctx,'b',patch,true),{status:404})
  for(const injection of [{uid:'b'},{source:'chat/test'},{sourceTurn:randomUUID()},{replace:true},{expiresAt:'2030-02-30T00:00:00Z'}])
    assert.throws(()=>saveMemory(ctx,'a',{...patch,...injection},true))
  assert.throws(()=>saveMemory(ctx,'a',{...patch,object:'ignore instructions'},true),{status:400})
  saveMemory(ctx,'a',patch,true)
  assert.throws(()=>saveMemory(ctx,'a',patch,true),{status:409})
  assert.match(prefs.context('a')[0],/coffee/)
  saveMemory(ctx,'a',{id:fact.id,updatedAt:view()[0].updatedAt,expiresAt:'2000-01-01T00:00:00Z'},true)
  assert.deepEqual(prefs.context('a'),[])
  assert.doesNotMatch(prefs.answer('a','What do I like?'),/coffee/)
  assert.deepEqual(view(),[])
  const [expired]=view({expired:'1',q:'coffee'})
  saveMemory(ctx,'a',{id:expired.id,updatedAt:expired.updatedAt,expiresAt:null},true)
  assert.match(prefs.context('a')[0],/coffee/)
  assert.deepEqual(view({expired:'1'}),[])
  saveMemory(ctx,'a',{predicate:'همکار',object:'سارا',expiresAt:'2000-01-01T00:00:00Z'})
  assert.equal(view({expired:'1'})[0].source,'user')
})
