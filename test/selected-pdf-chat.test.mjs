import test from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {mkdtempSync,rmSync} from 'node:fs'
import {ServerResponse} from 'node:http'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {Readable} from 'node:stream'
import {setImmediate} from 'node:timers/promises'
import {PDFDocument} from 'pdf-lib'
import {createApp} from '../api/server.mjs'
import {workTools} from '../api/workbench.mjs'

const uid='owner',bot='assistant'
const program={language:'python',purpose:'Check rows',code:'import json\nrows=json.load(open("selected-pdfs.json"))\nassert len(rows)==2\nprint(len(rows))',outputs:[]}
const call=(name,args)=>({role:'assistant',content:null,tool_calls:[{id:randomUUID(),type:'function',function:{name,arguments:JSON.stringify(args)}}]})

function fixture(t){
  const dir=mkdtempSync(join(tmpdir(),'selected-pdf-chat-'))
  const jobs=[],calls=[],queue=[]
  const app=createApp({DATA_DIR:dir,OPENROUTER_API_KEY:'synthetic',DEFAULT_MODEL:'example/test'},{
    complete:async({tools,messages,onUsage})=>{
      calls.push({tools:tools.map(t=>t.function.name),messages:structuredClone(messages)})
      onUsage?.(0)
      return queue.shift()||{role:'assistant',content:'Done'}
    },
    forge:async job=>{
      jobs.push(job)
      return {ok:true,tests:1,files:{...job.files},log:'2'}
    },
    fetch:async()=>{throw Error('offline')}
  })
  t.after(()=>{app.server.emit('close');app.store.db.close();rmSync(dir,{force:true,recursive:true})})
  for(const key of [uid,'other']){
    app.store.run('INSERT INTO accounts (id,name) VALUES (?,?)',key,key)
    app.store.run('INSERT INTO bots VALUES (?,?,?,?,?)',key,bot,'همراه',bot,'')
  }
  const cookie='hamrah='+app.store.session(uid)
  async function chat(args){
    const req=Readable.from([Buffer.from(JSON.stringify({bot,input:'Review these records',...args}))])
    Object.assign(req,{method:'POST',url:'/api/chat',socket:{remoteAddress:'127.0.0.1'},
      headers:{host:new URL(app.baseUrl).host,origin:app.baseUrl,cookie,'content-type':'application/json'}})
    const res=new ServerResponse(req)
    const raw=await new Promise(resolve=>{res.end=resolve;app.server.emit('request',req,res)})
    return {status:res.statusCode,data:JSON.parse(raw)}
  }
  return {...app,chat,jobs,calls,queue}
}

async function upload(app,owner,name,rows,emptyPage=false){
  const doc=await PDFDocument.create()
  const page=doc.addPage([420,600])
  rows.forEach((row,i)=>row.forEach((cell,j)=>page.drawText(cell,{size:11,x:20+120*j,y:510-25*i})))
  if(emptyPage)doc.addPage()
  const req=Readable.from([Buffer.from(await doc.save({useObjectStreams:false}))])
  req.headers={'content-type':'application/pdf'}
  return app.documents.upload(owner,req,new URLSearchParams({name}))
}

test('ordinary chat rejects invalid, mixed-owner and incompatible selections before starting a turn',async t=>{
  const app=fixture(t)
  const mine=await upload(app,uid,'mine.pdf',[['Owner']])
  const other=await upload(app,'other','other.pdf',[['Private']])
  for(const documentIds of [[],['broken'],Array(26).fill(mine.id)]){
    assert.equal((await app.chat({documentIds})).status,400)
  }
  for(const extra of [{alongside:randomUUID()},{screen:'computer'},{project:'web'}]){
    assert.equal((await app.chat({documentIds:[mine.id],...extra})).status,400)
  }
  for(const id of [other.id,randomUUID()]){
    const result=await app.chat({documentIds:[mine.id,id]})
    assert.equal(result.status,404)
    assert.doesNotMatch(result.data.error,/other\.pdf/)
  }
  assert.deepEqual(app.agent.history(uid,bot),[])
  assert.equal(app.calls.length+app.jobs.length,0)
})

test('POST /api/chat forwards only the explicit PDFs once, preserving order, table rows and unreadable pages in Forge',async t=>{
  const app=fixture(t)
  const record=await upload(app,uid,'grades.pdf',[['Signals','3','17.50'],['Control','2','18.00']],true)
  const excluded=await upload(app,uid,'off-list.pdf',[['Unrelated secret']])
  const resume=await upload(app,uid,'resume.pdf',[['Selected resume']])
  app.trust.configure(uid,{sandbox:true})
  app.queue.push(call('workspace_run',program))
  const result=await app.chat({documentIds:[record.id,resume.id,record.id]})
  assert.equal(result.status,200)
  const last=()=>app.agent.history(uid,bot).at(-1)
  for(let i=0;i<100&&last()?.status==='running';i++)await setImmediate()
  assert.equal(last().id,result.data.id)
  assert.equal(last().status,'done',JSON.stringify(last()))
  for(const name of ['pdf_list','pdf_batch','workspace_run'])assert.ok(app.calls[0].tools.includes(name),name)
  assert.match(JSON.stringify(app.calls[0].messages),/selected-pdfs\.json/)
  assert.equal(app.jobs.length,1)
  const docs=JSON.parse(app.jobs[0].files['selected-pdfs.json'])
  assert.deepEqual(docs.map(({id,name})=>[id,name]),[[record.id,record.name],[resume.id,resume.name]])
  assert.match(docs[0].text,/Signals +3 +17\.50\nControl +2 +18\.00/)
  assert.deepEqual(docs[0].unreadablePages,[2])
  assert.equal(docs[1].text,'Selected resume')
  const seen=JSON.stringify([app.calls,app.jobs])
  for(const value of [excluded.id,excluded.name,'Unrelated secret'])assert.ok(!seen.includes(value))
})

test('selected PDFs constrain list, rank, previews, search and direct tool execution before decryption',async t=>{
  const app=fixture(t)
  const record=await upload(app,uid,'grades.pdf',[['Signals']],true)
  const hidden=await upload(app,uid,'excluded.pdf',[['Signals']])
  const state={uid,id:randomUUID(),input:'Review',observations:[],selectedPdfs:[record.id]}
  const access=[]
  const documents={...app.documents,
    text:(user,id)=>{access.push(id);return app.documents.text(user,id)},
    combine:()=>assert.fail('Unselected content must not reach combine')}
  const tools=workTools({...app,documents},state,{},()=>new AbortController().signal)
  assert.deepEqual(tools.pdf_list.run({}).map(d=>d.id),[record.id])
  assert.deepEqual(tools.pdf_rank.run({query:'Signals'}).results.map(d=>d.id),[record.id])
  assert.equal(tools.pdf_read.preview({id:record.id}).details.name,record.name)
  assert.deepEqual(tools.pdf_read.run({id:record.id}).unreadablePages,[2])
  assert.deepEqual(tools.pdf_batch.run({ids:[record.id]})[0].unreadablePages,[2])
  assert.equal(tools.pdf_find.preview({id:record.id,term:'Signals'}).details.name,record.name)
  for(const [name,args] of [
    ['pdf_read',{id:hidden.id}],
    ['pdf_batch',{ids:[record.id,hidden.id]}],
    ['pdf_combine',{title:'Merge',parts:[{id:record.id,pages:'1'},{id:hidden.id,pages:'1'}]}],
    ['pdf_find',{id:hidden.id,term:'Signals'}]
  ]){
    for(const fn of ['prepare','preview','run']){
      if(tools[name][fn])await assert.rejects(async()=>tools[name][fn](args),{status:404},name+' '+fn)
    }
  }
  assert.ok(!access.includes(hidden.id))
})

test('workspace refuses oversized selected text instead of running with partial rows or publishing the input file',async t=>{
  const app=fixture(t)
  const id=randomUUID()
  const state={uid,id:randomUUID(),input:'Review',observations:[],events:[],selectedPdfs:[id]}
  let text='Data'
  const documents={list:()=>[{id,name:'records.pdf'}],text:()=>({text,truncated:false})}
  const tools=workTools({...app,documents},state,{},()=>new AbortController().signal)
  assert.equal(tools.scratch_write.run({path:'selected-pdfs.json',text:'[]'}).ok,false)
  await assert.rejects(tools.workspace_run.run({...program,outputs:['selected-pdfs.json']}),{status:400})
  text='ن'.repeat(80000)
  const result=await tools.workspace_run.run(program)
  assert.equal(result.ok,false)
  assert.match(result.error,/split|smaller|large/i)
  assert.equal(app.jobs.length,0)
})
