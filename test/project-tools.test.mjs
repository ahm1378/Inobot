import {test} from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {mkdtempSync,rmSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {projectTools} from '../api/project-tools.mjs'
import {definitions,parseCall} from '../api/tools.mjs'
import {openStore} from '../api/store.mjs'
import {validateJob} from '../forge/execute.mjs'

const source='src/money.py'
const tests='tests/test_money.py'
const original={[source]:'def total(xs):\n    return 0\n',[tests]:'import unittest\n'}
const updated={...original,[source]:'def total(xs):\n    return sum(xs)\n'}
const unavailable=e=>e.public&&e.status===404
const invalid=e=>e.public&&[400,422].includes(e.status)
function harness(t){
  const dir=mkdtempSync(join(tmpdir(),'project-tools-'))
  const store=openStore(dir,{})
  t.after(()=>{store.db.close();rmSync(dir,{recursive:true,force:true})})
  store.db.exec('CREATE TABLE projects(id TEXT PRIMARY KEY, uid TEXT, data BLOB)')
  const client={uid:'a',observations:[]},controller=new AbortController(),jobs=[]
  const ctx={store,sites:{},forge:async(job,signal)=>{
    validateJob(job)
    assert.equal(signal,controller.signal)
    jobs.push(job)
    const result={complete:true,passed:2,total:2,state:'pass',digest:'a'.repeat(64)}
    return {ok:true,tests:1,files:{...job.files},log:'Command 1\nWORLD_CODE '+JSON.stringify(result)}
  }}
  function add(files=updated,p={},uid='a',status='done',turnUid=uid){
    const id=randomUUID()
    const state={id,uid,project:{kind:'terminal',approved:true,files,...p}}
    store.run('INSERT INTO turns(id,uid,status,created,input) VALUES(?,?,?,?,?)',id,turnUid,status,Date.now(),'PRIVATE_GOAL')
    store.run('INSERT INTO projects VALUES(?,?,?)',id,uid,store.seal('project/'+uid+'/'+id,state))
    return id
  }
  const tools=projectTools(ctx,client,()=>controller.signal)
  const call=(name,args)=>{
    const parsed=parseCall(tools,{function:{name:'project_'+name,arguments:JSON.stringify(args)}})
    const reply=tools[parsed.name].run(parsed.args)
    if(!reply?.then)assert.ok(JSON.stringify(reply).length<=12000)
    return reply
  }
  return {ctx,client,controller,tools,jobs,call,add}
}

test('project tools require a full chat workspace and expose strict schemas',t=>{
  const {ctx,client,tools}=harness(t)
  for(const name of ['store','sites','forge'])assert.deepEqual(projectTools({...ctx,[name]:null},client),{})
  assert.deepEqual(projectTools(ctx,{uid:'a'}),{})
  const defs=definitions(tools)
  assert.equal(defs.length,8)
  assert.ok(defs.every(d=>d.function.parameters.additionalProperties===false))
  for(const payload of [{id:randomUUID(),command:'ls'},{id:'one'},{id:randomUUID(),uid:'b'}])
    assert.equal(tools.project_test.schema.safeParse(payload).success,false)
})

test('only approved completed projects of this account are accessible, including base IDs',async t=>{
  const {call,add,jobs}=harness(t)
  const id=add()
  const denied=[add(updated,{},'b'),add(updated,{},'a','done','b'),add(updated,{},'a','failed'),add(updated,{approved:false}),
    add(updated,{kind:'world',world:{kind:'mail'}}),add(updated,{},'a','running')]
  const list=call('list',{})
  assert.deepEqual(list.projects.map(p=>p.id),[id])
  assert.doesNotMatch(JSON.stringify(list),/PRIVATE_GOAL|return sum/)
  for(const other of denied){
    assert.throws(()=>call('tree',{id:other}),unavailable)
    assert.throws(()=>call('diff',{id,baseId:other}),unavailable)
    assert.throws(()=>call('read',{id:other,path:source}),unavailable)
    await assert.rejects(call('test',{id:other}),unavailable)
    await assert.rejects(call('save_patch',{id:other,edits:[{path:source,old:'1',new:'2'}]}),unavailable)
  }
  assert.equal(jobs.length,0)
})

test('glob semantics, paged literal grep, exact path read and Unicode ranges',t=>{
  const {add,call}=harness(t)
  const file='تست/نمونه.txt'
  const id=add({...updated,'top.py':'x','src/a/b.py':'sub',[file]:'اول\r\nدوم\r\n'+('🙂'.repeat(5000))+'\n'+('a.*B\n'.repeat(13))})
  assert.deepEqual(call('tree',{id,glob:'src/**/?.py'}).map(x=>x.path),['src/a/b.py'])
  assert.deepEqual(call('tree',{id,glob:'*.py'}).map(x=>x.path),['top.py'])
  assert.equal(call('tree',{id,glob:'**/*.py'}).length,4)
  assert.throws(()=>call('tree',{id,glob:'../**'}),invalid)
  assert.throws(()=>call('read',{id,path:'../top.py'}),unavailable)
  assert.throws(()=>call('read',{id,path:'constructor'}),unavailable)
  const first=call('grep',{id,query:'.*b',ignoreCase:true})
  assert.equal(first.total,13)
  assert.equal(first.matches.length,12)
  assert.equal(first.matches[0].line,4)
  assert.equal(call('grep',{id,query:'.*B',offset:first.nextOffset}).matches.length,1)
  assert.equal(call('grep',{id,query:'a.*b'}).total,0)
  assert.deepEqual(call('read',{id,path:file,start:2,end:2}).lines,['دوم'])
  const part=call('read',{id,path:file,start:3,end:3})
  const tail=call('read',{id,path:file,...part.next,end:3})
  assert.equal(part.lines[0]+tail.lines[0],'🙂'.repeat(5000))
})

test('diff uses stored parent or initial upload and preserves disjoint changes and missing newline',t=>{
  const {add,call}=harness(t)
  const baseId=add({'a.txt':'one\ntwo\nthree\n','gone.txt':'removed'})
  const id=add({'a.txt':'zero\ntwo\nthree','new.txt':'created'},{revision:baseId})
  const diff=call('diff',{id})
  assert.equal(diff.changed,3)
  assert.match(diff.diff,/-one\n\+zero/)
  assert.match(diff.diff,/No newline at end of file/)
  assert.doesNotMatch(diff.diff,/two/)
  assert.deepEqual(diff,call('diff',{id,baseId}))
  const world=add(updated,{kind:'world',world:{kind:'code'},spec:{files:original,language:'python'}})
  assert.match(call('diff',{id:world,path:source}).diff,/-    return 0\n\+    return sum/)
  assert.throws(()=>call('diff',{id:baseId}),invalid)
})

test('literal preview and execution use fresh snapshots and never change tests or the store',async t=>{
  const {add,call,jobs,controller}=harness(t)
  const id=add()
  const edits=[{path:source,old:'sum(xs)',new:'sum(xs, 0)'}]
  const preview=call('patch_preview',{id,edits})
  assert.equal(preview.saved,false)
  assert.match(preview.diff,/sum\(xs, 0\)/)
  assert.equal(jobs.length,0)
  const result=await call('test',{id,edits})
  assert.equal(result.ok,true)
  assert.equal(result.passed,2)
  assert.equal(result.saved,false)
  assert.equal(jobs[0].files[tests],original[tests])
  assert.match(jobs[0].files[source],/sum\(xs, 0\)/)
  await call('test',{id})
  assert.deepEqual(jobs[1].files,updated)
  assert.doesNotMatch(jobs[1].commands[0],/sum\(xs, 0\)/)
  for(const [path,old] of [[tests,'import'],[source,'absent'],[source,'xs'],[source,'']]){
    const edits=[{path,old,new:'never'}]
    assert.throws(()=>call('patch_preview',{id,edits}),invalid)
    await assert.rejects(call('test',{id,edits}),invalid)
  }
  controller.abort()
  await assert.rejects(call('test',{id}),{name:'AbortError'})
  assert.equal(jobs.length,2)
})

test('large diffs and long paths remain within chat limits, sensitive content is withheld',t=>{
  const {add,call}=harness(t)
  const files=Object.fromEntries(Array.from({length:40},(_,i)=>['a'.repeat(80)+'/'+'b'.repeat(76)+i+'.txt','"'.repeat(3000)]))
  const id=add(files)
  const baseId=add({'a.txt':'first'})
  const first=call('diff',{id,baseId})
  assert.equal(first.changed,41)
  assert.ok(first.nextOffset)
  assert.ok(call('diff',{id,baseId,offset:first.nextOffset}).diff.length)
  assert.equal(call('tree',{id}).length,40)
  const sensitive=add({'a.txt':'api_key = "private_value"'})
  assert.throws(()=>call('grep',{id:sensitive,query:'value'}),invalid)
  assert.throws(()=>call('read',{id:sensitive,path:'a.txt'}),invalid)
})
