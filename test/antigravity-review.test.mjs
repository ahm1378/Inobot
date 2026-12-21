import {test} from 'node:test'
import assert from 'node:assert/strict'
import {readdir,stat} from 'node:fs/promises'
import {reviewProject} from '../devices/antigravity-review.mjs'

const name='src/add.py'
const original='def add(a,b): return 0'
const text='def add(a,b): return a+b'
const files={[name]:original,'tests/test_add.py':'import unittest # withheld','tests/util.py':'# private helper','data.json':'"fixture"'}
const task={goal:'Implement integer addition',files,model:'gemini-4-neon-high'}
const patch={edits:[{name,text}]}
const result=(overrides={})=>JSON.stringify({event:'result',result:{
  status:'SUCCESS',response:JSON.stringify(patch),num_turns:1,...overrides}})
const gone=async cwd=>assert.rejects(stat(cwd),{code:'ENOENT'})

test('one isolated agy turn sees only the goal and original source and returns a validated copy',async()=>{
  let invocation,cwd,timeout
  const usage={input_tokens:25,output_tokens:10,total_tokens:35}
  const answer=await reviewProject(task,async(job,dir,ms)=>{
    invocation=job
    cwd=dir
    timeout=ms
    assert.deepEqual(await readdir(cwd),[])
    return [JSON.stringify({event:'init',init:{model:task.model,tools:['run_command']}}),
      JSON.stringify({event:'step_update',step_update:{step_type:'agent_response',usage:{total_tokens:12}}}),
      result({structured_output:patch,conversation_id:'private-id',usage:{...usage,other:23}})].join('\n')
  })
  await gone(cwd)
  assert.ok(timeout>0&&timeout<=300000)
  const {file,args,stdin}=invocation
  assert.equal(file,'agy')
  assert.ok(args.includes('--sandbox')&&args.includes('--disable-slash-commands'))
  assert.ok(!args.some(a=>['--continue','--conversation','--dangerously-skip-permissions'].includes(a)))
  assert.equal(args[args.indexOf('--model')+1],task.model)
  assert.equal(JSON.parse(args[args.indexOf('--settings')+1]).toolPermission,'strict')
  assert.deepEqual(JSON.parse(args[args.indexOf('--json-schema')+1]).required,['edits'])
  assert.doesNotMatch(args.join(' '),/Implement integer|def add|src\/add/)
  const event=JSON.parse(stdin)
  assert.equal(event.event,'user')
  assert.deepEqual(JSON.parse(event.message.content.split('\n\n').at(-1)),{goal:task.goal,files:{[name]:original}})
  assert.doesNotMatch(stdin,/withheld|private helper|fixture|test_add/)
  assert.ok(answer.elapsedMs>=0)
  assert.deepEqual(answer,{files:{...files,[name]:text},model:task.model,usage,elapsedMs:answer.elapsedMs})
  assert.equal(files[name],original)
})

test('only CLI-reported model and token counts are returned',async()=>{
  const answer=await reviewProject(task,async()=>result({usage:{total_tokens:-1,output_tokens:'2'}}))
  assert.deepEqual(Object.keys(answer).sort(),['elapsedMs','files'])
})

test('invalid input, secrets and CLI options never reach the injected runner',async()=>{
  let calls=0
  for(const options of [{goal:'token=private_value'},{model:'--continue'},{files:{...files,[name]:'password="private_value"'}},
    {files:{[name]:original}}]){
    await assert.rejects(reviewProject({...task,...options},async()=>{calls++}))
  }
  assert.equal(calls,0)
})

test('rejects tools, multiple turns, ambiguous results and edits outside the source allowlist',async()=>{
  const edits=[{name:'tests/test_add.py',text},{name:'tests/util.py',text},{name:'data.json',text},
    {name:'new.py',text},{name,text:original},{name,text:'password="private_value"'}]
  for(const stdout of [
    result({status:'ERROR'}),result({num_turns:2}),result()+'\n'+result(),
    '{"event":"step_update","step_update":{"step_type":"tool"}}\n'+result(),
    result({structured_output:{edits:[]}}),result({response:'{"edits":[],"edits":[]}'}),
    result({response:JSON.stringify({edits:[{name,text},{name,text}]})}),
    ...edits.map(edit=>result({response:JSON.stringify({edits:[edit]})}))
  ])await assert.rejects(reviewProject(task,async()=>stdout),{status:422})
})

test('unknown failures are never retried or echoed, and the empty directory is removed',async()=>{
  let cwd,calls=0
  await assert.rejects(reviewProject(task,async(_,dir)=>{
    cwd=dir
    calls++
    throw new Error('private stderr')
  }),e=>e.status===422&&!e.message.includes('private'))
  assert.equal(calls,1)
  await gone(cwd)
})
