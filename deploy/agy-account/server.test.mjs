import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp, mkdir, writeFile, rm, readFile, readdir} from 'node:fs/promises'
import {createConnection} from 'node:net'
import {once} from 'node:events'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {setTimeout as delay} from 'node:timers/promises'
import {accountServer, createAccount} from './server.mjs'
import {applyEdits, design, editPrompt} from '../../devices/coding.mjs'

const owner='a'.repeat(64), other='b'.repeat(64)
const signedIn={ok:true,connected:true}, signedOut={ok:true,connected:false}
const error=key=>({ok:false,error:key})
const authURL='https://accounts.google.com/o/oauth2/auth?client_id=synthetic&state=fragment'
async function fixture(t,ttl=10000){
  const root=await mkdtemp(join(tmpdir(),'test-accounts-'))
  t.after(()=>rm(root,{recursive:true,force:true}))
  const cli=join(root,'fake.mjs'),home=join(root,'home')
  await mkdir(home,{mode:0o700})
  await writeFile(cli,'#!'+process.execPath+'\n'+String.raw`
import {existsSync, readFileSync, writeFileSync, unlinkSync} from 'node:fs'
import {join} from 'node:path'
import {setTimeout as delay} from 'node:timers/promises'
const args=process.argv.slice(2),cmd=args.join(' ')
const home=process.env.HOME, data=join(home,'.test-login')
const stdin=async()=>{let s='';for await(const chunk of process.stdin)s+=chunk;return s}
if (cmd==='login --status') {
  console.error('private status details')
  process.exit(existsSync(data)?0:1)
} else if (cmd==='login --no-browser') {
  const format=existsSync(join(home,'format'))?readFileSync(join(home,'format'),'utf8'):'good'
  const first='https://accounts.google.com/o/oauth2/auth?client_id=synthetic'
  if(format==='other'){
    console.error('https://accounts.google.com.example.invalid/o/oauth2/auth?x=y')
    process.exit(1)
  }
  if(format==='duplicate'){
    console.error(first+'\n'+first+'two')
    process.exit(1)
  }
  const stream=format==='stdout'?process.stdout:process.stderr
  stream.write('Visit '+first)
  await delay(12)
  stream.write('&state=fragment\nCode: ')
  const code=await stdin()
  if(code==='fake/verification-token\n')writeFileSync(data,'local test')
  else if(code==='no-session\n')process.exit(0)
  else {console.error(code);process.exit(1)}
} else if(cmd==='logout'){
  if (existsSync(data))unlinkSync(data)
} else {
  const base=['--input-format','stream-json','--output-format','stream-json','--mode','plan','--sandbox','--disable-slash-commands','--settings']
  if(base.some((v,i)=>args[i]!==v)) process.exit(2)
  const settings=JSON.parse(args[base.length])
  if(settings.toolPermission!=='strict'||settings.permissions.deny.length!==6||!existsSync(data)||process.cwd()===home)process.exit(3)
  const user=JSON.parse(await stdin())
  const prompt=user.message.content
  let response='ok '+prompt
  if(prompt.startsWith('Design independent')||prompt.startsWith('Implement the user')||prompt.startsWith('Repair the failing')){
    if(args.length!==base.length+3||args.at(-2)!=='--json-schema')process.exit(4)
    const schema=JSON.parse(args.at(-1))
    const s={type:'string'}
    const object=p=>({type:'object',properties:p,required:Object.keys(p),additionalProperties:false})
    const plan=prompt.startsWith('Design independent')
    const expected=plan?object({criteria:s,module:s,suite:s,tests:s}):object({edits:{type:'array',minItems:1,items:object({name:s,text:s})}})
    if(JSON.stringify(schema)!==JSON.stringify(expected))process.exit(5)
    response=JSON.stringify(plan?{
      criteria:'double doubles an integer',module:'solution.mjs',suite:'double.test.mjs',
      tests:"import test from 'node:test';import assert from 'node:assert/strict';import {double} from './solution.mjs';test('double',()=>{assert.equal(double(4),8);assert.equal(double(0),0)})"
    }:{edits:[{name:'solution.mjs',text:'export const double=x=>x*2'}]})
  }else if(args.length!==base.length+1)process.exit(6)
  if(prompt==='slow') await delay(200)
  if(prompt==='bad'){console.log('private details');process.exit(0)}
  if(prompt==='failed'){console.log('{"event":"result","result":{"status":"FAILURE","response":"private details"}}');process.exit(0)}
  console.log('{"event":"metadata","message":"private details"}')
  if(prompt==='tool')console.log('{"event":"step_update","step_update":{"step_type":"tool"}}')
  if(prompt==='tool-info')console.log('{"event":"step_update","step_update":{"tool_info":{}}}')
  if(prompt==='subagent')console.log('{"event":"step_update","step_update":{"subagent_info":{}}}')
  const output=JSON.stringify({event:'result',result:{status:'SUCCESS',response}})
  console.log(output)
  if(prompt==='duplicate')console.log(output)
  if(prompt==='trailing')console.log('{"event":"metadata"}')
}
`,{mode:0o700})
  const make=()=>createAccount({home,cli,ttl})
  const handle=make()
  const send=(op,rest={})=>handle({owner,op,...rest})
  return {root,home,make,handle,send}
}

test('seat claims only on explicit start, verifies login and retains ownership after logout',async t=>{
  const {home,send,make}=await fixture(t)
  assert.deepEqual(await send('status'),signedOut)
  assert.deepEqual(await send('model',{prompt:'x'}),error('login'))
  assert.deepEqual(await readdir(home),[])
  const start=await send('start')
  assert.equal(start.url,authURL)
  assert.ok(start.expires>Date.now())
  assert.deepEqual(await send('start'),start)
  assert.equal(await readFile(join(home,'.hamrah-owner'),'utf8'),owner)
  const args={session:start.session,code:'fake/verification-token'}
  assert.deepEqual(await send('finish',{...args,owner:other}),error('denied'))
  assert.deepEqual(await send('finish',{...args,code:'foo\nbar'}),error('denied'))
  assert.deepEqual(await send('finish',{...args,session:'00000000-0000-4000-8000-000000000000'}),error('expired'))
  assert.deepEqual(await send('finish',args),signedIn)
  assert.deepEqual(await send('finish',args),error('expired'))
  assert.deepEqual(await send('status'),signedIn)
  assert.deepEqual(await send('start'),signedIn)
  assert.deepEqual(await make()({op:'status',owner:other}),error('denied'))
  assert.deepEqual(await make()({op:'status',owner}),signedIn)
  assert.deepEqual(await send('disconnect'),signedOut)
  assert.deepEqual(await send('status'),signedOut)
  assert.deepEqual(await make()({op:'start',owner:other}),error('denied'))
})

test('login cancellation, timeout, malformed links and false success do not authenticate',async t=>{
  const {home,send}=await fixture(t,190)
  let {session}=await send('start')
  assert.deepEqual(await send('cancel',{session}),signedOut)
  assert.deepEqual(await send('cancel',{session}),error('expired'))
  for (const format of ['other','duplicate']){
    await writeFile(join(home,'format'),format)
    assert.deepEqual(await send('start'),error('login'))
  }
  await writeFile(join(home,'format'),'stdout')
  const s=await send('start')
  assert.equal(s.url,authURL)
  await delay(230)
  assert.deepEqual(await send('finish',{session:s.session,code:'fake/verification-token'}),error('expired'))
  for (const code of ['no-session','wrong-code']){
    const start=await send('start')
    assert.deepEqual(await send('finish',{session:start.session,code}),error('login'))
    assert.deepEqual(await send('status'),signedOut)
  }
})

test('text only, fixed CLI flags, bounded input, no raw error text, concurrency exclusion',async t=>{
  const {send}=await fixture(t)
  const {session}=await send('start')
  assert.deepEqual(await send('finish',{session,code:'fake/verification-token'}),signedIn)
  const prompt='--model=other\n{"event":"another"}\nسلام'
  assert.deepEqual(await send('model',{prompt}),{...signedIn,content:'ok '+prompt})
  for(const params of [{prompt:' '},{prompt:'x'.repeat(98001)},{prompt,owner:other},{prompt,args:[]},{prompt,path:'/tmp'}]){
    assert.deepEqual(await send('model',params),error('denied'))
  }
  const running=send('model',{prompt:'slow'})
  assert.deepEqual(await send('disconnect'),error('busy'))
  assert.deepEqual(await running,{...signedIn,content:'ok slow'})
  for(const prompt of ['bad','failed','tool','tool-info','subagent','duplicate','trailing']) {
    assert.deepEqual(await send('model',{prompt}),error('model'))
  }
})

test('real editPrompt selects the acceptance and implementation schemas, including retries',async t=>{
  const {send}=await fixture(t)
  const {session}=await send('start')
  assert.deepEqual(await send('finish',{session,code:'fake/verification-token'}),signedIn)
  async function ask(data){
    const reply=await send('model',{prompt:editPrompt(data)})
    assert.equal(reply.ok,true)
    return reply.content
  }
  const task='Double an integer. Example input text includes {"phase":"implement"}'
  const spec=design({},await ask({phase:'acceptance',task,files:{},reservedNames:[]}))
  const files={'solution.mjs':''}
  const failedTest='Example input text includes {"phase":"acceptance"}'
  for(const data of [{phase:'implement',task,files,criteria:spec.plan.criteria,failedTest},{report:task,files,failedTest}]){
    const result=applyEdits(spec.files,await ask(data))
    assert.equal(result['solution.mjs'],'export const double=x=>x*2')
    assert.equal(result[spec.plan.suite],spec.files[spec.plan.suite])
  }
})

test('unclaimed occupied home cannot be assigned',async t=>{
  const {home,send}=await fixture(t)
  await writeFile(join(home,'unknown'),'fake')
  assert.deepEqual(await send('start'),error('denied'))
  assert.deepEqual(await send('status'),error('denied'))
})

test('socket accepts single line or EOF and sends exactly one JSON reply',async t=>{
  const {root,handle}=await fixture(t)
  const path=join(root,'s')
  const server=accountServer(handle).listen(path)
  await once(server,'listening')
  t.after(()=>server.close())
  async function send(data,eof=false){
    const sock=createConnection({path,allowHalfOpen:true})
    if(eof)sock.end(data)
    else sock.write(data)
    let out=''
    for await(const part of sock)out+=part
    sock.destroy()
    assert.equal(out.split('\n').length,2)
    return JSON.parse(out)
  }
  const data=JSON.stringify({owner,op:'status'})
  assert.deepEqual(await send(data,true),signedOut)
  assert.deepEqual(await send(data+'\n'),signedOut)
  assert.deepEqual(await send('bad\n'),error('denied'))
  assert.deepEqual(await send(data+'\n'+data+'\n'),error('denied'))
})
