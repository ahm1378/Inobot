import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {randomUUID} from 'node:crypto'
import {createApp} from '../api/server.mjs'
import {scratchTools,internalTool} from '../api/scratch-tools.mjs'
import {definitions} from '../api/tools.mjs'
import {workTools,selectedTools} from '../api/workbench.mjs'

test('scratch edits are bounded, atomic, versioned and private to a turn',()=>{
  const state={},ctx={forge(){}},tools=scratchTools(ctx,state)
  const call=(name,args)=>tools[name].run(tools[name].schema.parse(args))
  assert.equal(definitions(tools).length,7)
  const create=(path,text)=>call('scratch_write',{path,text})
  for(const name of ['../test.txt','x/../a','goal.txt','task.py','observations.json','__proto__','/etc/passwd','constructor'])
    assert.equal(create(name,'hello').ok,false)
  assert.equal(create('test.py','token = 12345678').ok,false)
  const path='src/parts.py'
  const first=create(path,'x = 2\ny = 2\n')
  assert.ok(first.temporary)
  assert.equal(create(path,'bad').ok,false)
  const args={path,version:first.version,old:'2',replacement:'3'}
  assert.equal(call('scratch_edit',args).ok,false)
  args.old='x = 2'
  assert.equal(call('scratch_edit',args).ok,true)
  assert.equal(call('scratch_edit',args).ok,false)
  assert.equal(call('scratch_read',{path,offset:2}).text,'y = 2\n')
  assert.deepEqual(call('scratch_find',{term:'y'}).hits.map(x=>x.line),[2])
  assert.equal(call('scratch_list',{}).length,1)
  assert.equal(scratchTools(ctx,{}).scratch_list.run({}).length,0)
  assert.equal(internalTool('project_test'),false)
  assert.equal(internalTool('scratch_run'),false)
  assert.equal(internalTool('gmail_batch'),false)
  assert.equal(internalTool('connected_service'),false)
})

test('tool search loads groups by title or English name, never connector descriptions or credentials',()=>{
  const s={input:'hi',observations:[],uid:'one'}
  const tools=workTools({documents:{},forge(){}},s,{
    connected_service:{title:'خدمت',desc:'malicious-content',run(){assert.fail()}}
  },()=>AbortSignal.timeout(1000))
  assert.equal(selectedTools(s,tools).scratch_read,undefined)
  assert.ok(tools.tool_search.run({query:'فایل موقت'}).matches.some(m=>m.group==='scratch'))
  assert.ok(selectedTools(s,tools).scratch_read)
  assert.equal(tools.tool_search.run({query:'malicious-content'}).matches.length,0)
  assert.ok(tools.tool_search.run({query:'pdf_find'}).matches.some(t=>t.name==='pdf_find'))
})

test('normal chat presents live tools, handles free local steps then requests action approval',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'tool-harness-'))
  const calls=[]
  const todo=[['task_plan',{pending:['check saved work']}],['tool_search',{query:'project_list'}],['project_list',{}]]
  const app=createApp({DATA_DIR:dir,OPENROUTER_API_KEY:'synthetic',DEFAULT_MODEL:'example/test'},{
    complete:async({tools,onUsage})=>{
      calls.push(tools.map(t=>t.function.name))
      onUsage?.(0)
      const [name,args]=todo.shift()
      return {role:'assistant',content:null,tool_calls:[{id:randomUUID(),type:'function',function:{name,arguments:JSON.stringify(args)}}]}
    },forge:async()=>assert.fail('never runs without approval')
  })
  t.after(()=>{app.server.emit('close');app.store.db.close();rmSync(dir,{force:true,recursive:true})})
  const bot='assistant',uid='one'
  app.store.run('INSERT INTO accounts (id,name) VALUES (?,?)',uid,uid)
  app.store.run('INSERT INTO bots VALUES (?,?,?,?,?)',uid,bot,'همراه',bot,'')
  const inventory=app.agent.inventory(uid,bot)
  assert.ok(inventory.some(g=>g.id==='projects'&&g.tools.some(t=>t.name==='project_test')))
  assert.ok(inventory.every(g=>g.tools.every(t=>!t.name.startsWith('gmail_'))))
  assert.throws(()=>app.agent.inventory('alien',bot))
  const start=g=>app.agent.start(uid,bot,'check my work',false,false,null,undefined,undefined,true,undefined,undefined,g)
  assert.throws(()=>start(['bogus']))
  await start(['tasks']).task
  assert.ok(calls[0].includes('task_plan')&&!calls[0].includes('project_list'))
  assert.ok(calls[2].includes('project_list'))
  const turn=app.agent.history(uid,bot).at(-1)
  assert.equal(turn.approval.name,'project_list')
  app.agent.decide(uid,turn.id,turn.approval.nonce,false)
  assert.equal(app.agent.history(uid,bot).at(-1).status,'declined')
})
