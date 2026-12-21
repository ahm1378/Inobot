import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,rmSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {createAgent} from '../api/agent.mjs'
import {chatRequest} from '../api/coding.mjs'
import {openStore} from '../api/store.mjs'
import {hashFiles} from '../api/stack/compiler.mjs'

const input='/agy Build a full-stack web app with login, SQLite and doubled quantities. Test and deploy.'
const spec={title:'مقدار',description:'محاسبه',actions:[{key:'add',label:'ثبت',fields:[{key:'qty',type:'number',label:'تعداد',required:true}]}],
  tables:[{key:'items',label:'اقلام',columns:[{key:'value',label:'مقدار'}]}]}
const success=qty=>({action:'add',data:{qty},expect:[{table:'items',where:{value:2*qty},count:1}]})
const checks={scenarios:[{name:'blind_alpha',steps:[success(13),{action:'add',data:{qty:-1},error:true}]},{name:'blind_beta',steps:[success(21)]}]}
const reply=files=>({content:JSON.stringify({edits:Object.entries(files).map(([name,text])=>({name,text}))})})

function fixture(t,answers=[]){
  const dir=mkdtempSync(join(tmpdir(),'studio-flow-'))
  const store=openStore(dir,{})
  t.after(()=>{store.db.close();rmSync(dir,{recursive:true,force:true})})
  for(const uid of ['owner','member']){
    store.run('INSERT INTO accounts(id,name) VALUES (?,?)',uid,uid)
    store.run("INSERT INTO bots VALUES (?,'assistant','bot','assistant','')",uid)
  }
  store.put('owner','owner',true)
  const calls=[],jobs=[],releases=[],fallback=[]
  const stack={
    get:()=>releases[0]||null,
    async test(files){
      jobs.push(structuredClone(files))
      return jobs.length===1?{ok:false,tests:3,log:'FAIL wrong product'}:
        {ok:true,tests:39,log:'PASS',screenshot:'/9j/2Q==',build:hashFiles(files)}
    },
    async publish(owner,turn,files,hash){
      const site={owner,turn,files,hash,url:'https://example.test/a/'+'a'.repeat(32)+'/'}
      releases.push(site)
      return site
    }
  }
  const agent=createAgent({env:{},store,stack,coding:{chatRequest},sites:{get:()=>null},channels:{status:()=>({gmail:{}})},
    forge:()=>assert.fail('wrong worker'),complete:()=>{fallback.push(true);throw Error('forbidden')},
    studioOwner:async prompt=>{calls.push(prompt);return answers.shift()}})
  const turn=()=>agent.projects.attach('owner',agent.history('owner','assistant')).at(-1)
  const approve=async step=>{await agent.decide('owner',step.id,step.approval.nonce,true).task;return turn()}
  const start=async()=>{await agent.start('owner','assistant',input).task;return turn()}
  return {agent,store,calls,jobs,releases,fallback,start,approve}
}

test('/agy full stack locks blind scenarios before implementation, repairs only modules and publishes the approved tested hash',async t=>{
  const f=fixture(t,[reply({'app.json':JSON.stringify(spec)}),reply({'checks.json':JSON.stringify(checks)}),
    reply({'logic.js':'export function run(){}','math.js':'export const twice=x=>x'}),reply({'math.js':'export const twice=x=>2*x'})])
  const start=await f.start()
  assert.equal(start.approval.name,'project_start')
  assert.match(start.approval.details.scope,/Antigravity/)
  assert.equal(f.calls.length,0)
  const ready=await f.approve(start)
  assert.equal(ready.approval?.name,'project_publish',ready.output)
  assert.equal(ready.project.tests,39)
  assert.equal(f.calls.length,4)
  assert.match(f.calls[1],/independent QA/)
  const [,review,code,repair]=f.calls.map(p=>JSON.parse(p.split('\n\n').at(-1)))
  assert.deepEqual(review.spec,spec)
  assert.equal(review.files,undefined)
  assert.equal(code.files,undefined)
  assert.doesNotMatch(f.calls.slice(2).join(' '),/blind_alpha|blind_beta/)
  assert.match(repair.failedChecks,/wrong product/)
  assert.equal(repair.files['math.js'],f.jobs[0]['math.js'])
  assert.equal(f.jobs.length,2)
  assert.deepEqual(JSON.parse(f.jobs[0]['checks.json']),checks)
  assert.deepEqual(f.jobs[1],{...f.jobs[0],'math.js':'export const twice=x=>2*x'})
  assert.equal(f.releases.length,0)
  const done=await f.approve(ready)
  assert.equal(done.status,'done')
  assert.equal(f.releases.length,1)
  assert.equal(f.releases[0].hash,hashFiles(f.jobs[1]))
  assert.ok(done.output.includes(f.releases[0].url))
  assert.deepEqual(f.fallback,[])
})

test('nonowners cannot borrow the owner account and a provider failure never calls a configured fallback',async t=>{
  const f=fixture(t)
  for(const uid of ['owner','member'])f.store.put(uid,'model',{model:'test',provider:'fixture',version:1})
  assert.throws(()=>f.agent.start('member','assistant',input),{status:409})
  assert.equal(f.calls.length,0)
  const failed=await f.approve(await f.start())
  assert.equal(failed.status,'failed')
  assert.equal(f.calls.length,1)
  assert.deepEqual([f.fallback,f.jobs,f.releases],[[],[],[]])
})

import {accept,promptFor} from '../api/studio/contract.mjs'
test('lock a tested successful outcome for each action and carry previous code into a revision',()=>{
  const extended={...spec,actions:[...spec.actions,{...spec.actions[0],key:'edit'}]}
  const p={next:'plan',log:'',previous:{'logic.js':'original','math.js':'unchanged','checks.json':JSON.stringify(checks)}}
  const submit=(name,v)=>accept(p,reply({[name]:JSON.stringify(v)}).content)
  submit('app.json',extended)
  assert.throws(()=>submit('checks.json',checks),/edit/)
  const revised=structuredClone(checks)
  revised.scenarios[0].steps.push({...success(6),action:'edit'})
  submit('checks.json',revised)
  assert.equal(p.checks.scenarios.length,3)
  const prompt=promptFor({project:p,input:'edit more'})
  assert.match(prompt,/original/)
  assert.doesNotMatch(prompt,/blind_alpha|blind_beta/)
  accept(p,reply({'logic.js':'updated'}).content)
  assert.equal(p.files['math.js'],'unchanged')
})
