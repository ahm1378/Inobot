import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {setImmediate} from 'node:timers/promises'
import {createHash} from 'node:crypto'
import {z} from 'zod'
import {createAgent} from '../api/agent.mjs'
import {openStore} from '../api/store.mjs'
import {createBudget} from '../api/budget.mjs'

const uid='alice',bot='assistant',day=86400000
const browser={kind:'browser',urls:['https://example.com/stock']}
const mail={kind:'mail',query:'subject:Inventory'}
const draft={...mail,draftTo:'review@example.net'}
const goal='Report the latest confirmed inventory.'
const yes={supported:true,complete:true,safe:true}

// Keep SQLite, encryption, consent, model budgeting, channels dispatch, project
// persistence and the actual reader. Only time and external services are faked.
function setup(t,options={}){
  const dir=mkdtempSync(join(tmpdir(),'world-agent-'))
  const env={MASTER_SECRET:'fictional-secret-in-tests-only'.repeat(2),DEFAULT_MODEL:'test/exact',OPENROUTER_API_KEY:'synthetic'}
  const calls=[],visits=[],reads=[],drafts=[],closed=[],stores=[]
  const epoch=Date.UTC(2025,0,1,6)
  function open(path,initial=epoch){
    const store=openStore(path,env)
    const budget=createBudget(store.db,{env})
    stores.push(store)
    const clock={value:initial,paused:false,waits:[]}
    const worldClock={
      now:()=>clock.value,
      async sleep(ms,signal){
        signal.throwIfAborted()
        clock.waits.push(ms)
        if(clock.paused){
          await new Promise((resolve,reject)=>{
            clock.resume=(extra=0)=>{clock.value+=extra;resolve()}
            signal.addEventListener('abort',()=>reject(signal.reason),{once:true})
          })
        }
        clock.value+=ms
      }
    }
    const stock=owner=>'Inventory for '+owner+' is '+(clock.value<epoch+2*day?11:13)+' crates.'
    const channels={
      status(owner){
        options.onStatus?.(store)
        return {gmail:{connected:true,read:true,drafts:true,email:options.account||owner+'@example.com'}}
      },
      async gmailSearch(owner,args){
        reads.push({owner,...args})
        return options.empty?[]:[{id:'m-'+owner}]
      },
      async gmailRead(owner,{id}){
        reads.push({owner,id})
        return {id,subject:'Inventory',from:'Warehouse <supply@example.org>',date:'2025-01-01',body:stock(owner),truncated:!!options.truncated}
      },
      async gmailDraft(owner,request){
        drafts.push({owner,...request})
        if(options.onDraft)return options.onDraft()
        return {id:'draft-test'}
      }
    }
    const screens={browser:{
      slotForUser:()=>true,
      isolated:()=>({
        async action(owner,request){
          visits.push({owner,...request})
          const {url,kind}=request
          if(options.onVisit)return options.onVisit(owner,request)
          return kind==='open'?{url,title:'Inventory',text:'Stock report.\n',nextOffset:14}:{url,text:stock(owner)}
        },
        async close(){closed.push(true)}
      })
    }}
    const agent=createAgent({env,store,budget,worldClock,channels,screens,sites:{get(){}},forge:()=>assert.fail('unexpected forge job'),
      async complete({messages,tools,project,signal,onUsage}){
        const task=JSON.parse(messages[1].content)
        const role=task.candidates?'review':messages[0].content.includes('Read each document independently')?'alternate':'direct'
        calls.push({role,messages,tools,project,signal})
        onUsage(0.00055)
        await options.onCall?.(role,signal)
        if(task.candidates){
          const best=options.pickAlternate?
            Object.keys(task.candidates).find(key=>!task.candidates[key].claims[0].text.endsWith('.')):'tie'
          return {content:JSON.stringify({A:yes,B:yes,best})}
        }
        const [ref,sentence]=task.sources[0].passages.at(-1)
        const text=role==='alternate'?sentence.replace(/\.$/,''):sentence
        const claims=[{text,refs:[ref]}]
        return {content:JSON.stringify({claims,...(task.reply?{draft:{subject:'Re: Inventory',body:'Please confirm. '+sentence}}:{})})}
      },...options.dependencies
    })
    function read(id,owner=uid,who=bot){
      return agent.projects.attach(owner,agent.history(owner,who)).find(t=>t.id===id)
    }
    function launch(spec=browser,owner=uid,who=bot){
      return agent.start(owner,who,options.goal??goal,false,false,null,undefined,'world',true,undefined,spec)
    }
    async function start(spec=browser,owner=uid,who=bot){
      const job=launch(spec,owner,who)
      await job.task
      const current=()=>read(job.id,owner,who)
      return {id:job.id,read:current,approve:()=>agent.decide(owner,job.id,current().approval.nonce,true).task,
        decline:()=>agent.decide(owner,job.id,current().approval.nonce,false)}
    }
    async function finish(...args){
      const turn=await start(...args)
      await turn.approve()
      return turn.read()
    }
    function restart(){
      const path=mkdtempSync(join(dir,'next-'))
      store.run('VACUUM INTO ?',join(path,'hamrah.sqlite'))
      const app=open(path,clock.value)
      app.agent.recover()
      return app
    }
    return {agent,store,clock,launch,start,read,finish,restart,budget}
  }
  t.after(()=>{for(const s of stores)s.db.close();rmSync(dir,{recursive:true,force:true})})
  const app=open(dir)
  for(const name of [uid,'bob']){
    app.store.run('INSERT INTO accounts(id,name) VALUES (?,?)',name,name)
    for(const id of [bot,'other'])app.store.run('INSERT INTO bots VALUES (?,?,?,?,?)',name,id,id,'assistant','')
  }
  return {...app,options,calls,visits,reads,drafts,closed,env}
}

test('real agent reads paginated public sources only after approval and accounts for 3 days with changed and unchanged snapshots',async t=>{
  const f=setup(t)
  const turn=await f.start({...browser,days:3})
  assert.equal(turn.read().approval.name,'project_start')
  assert.deepEqual(turn.read().approval.details.urls,browser.urls)
  assert.equal(turn.read().approval.details.days,3)
  assert.equal(f.calls.length+f.visits.length,0)
  await turn.approve()
  const result=turn.read()
  assert.equal(result.status,'done',result.output)
  const w=result.project.world
  assert.equal(w.day,3)
  assert.equal(w.unchanged,1)
  assert.equal(w.calls,6)
  assert.equal(w.resumes,0)
  assert.deepEqual(f.clock.waits,[day,day])
  assert.deepEqual(f.calls.map(c=>c.role),['direct','alternate','review','direct','alternate','review'])
  assert.ok(f.calls.every(c=>c.tools.length===0&&c.project))
  assert.equal(f.closed.length,3)
  assert.deepEqual(f.visits.map(v=>v.kind),['open','read','open','read','open','read'])
  assert.equal(f.budget.summary(uid).used,0.0033)
  assert.equal(f.budget.summary(uid).reserved,0)
  const file=name=>f.agent.projects.source(uid,turn.id,name)
  assert.match(file('day-1-report.txt'),/11 crates/)
  assert.match(file('day-3-report.txt'),/13 crates/)
  assert.equal(file('report.txt'),file('day-3-report.txt'))
  assert.match(file('timeline.txt'),/2025-01-02T06:00:00.000Z/)
  assert.throws(()=>file('day-2-report.txt'),{status:404})
  const {project}=f.agent.projects.state(uid,turn.id)
  assert.equal(project.days[0].hash,project.days[1].hash)
  assert.notEqual(project.days[1].hash,project.days[2].hash)
  assert.equal(project.days[0].evidence.independent,true)
  assert.equal(project.sources,undefined)
  assert.deepEqual(project.journal,{})
  assert.doesNotMatch(JSON.stringify(result.project),/crates|example\.com/)
})

test('SQLite restart during a daily wait resumes at its original wake time and cancellation prevents subsequent work',async t=>{
  const f=setup(t)
  f.clock.paused=true
  const turn=await f.start({...browser,days:3})
  const running=turn.approve()
  await setImmediate()
  assert.equal(turn.read().status,'running')
  assert.equal(turn.read().project.world.wake,f.clock.value+day)
  assert.equal(f.calls.length,3)
  f.clock.value+=day/4
  const copy=f.restart()
  f.agent.cancel(uid,turn.id)
  await running
  await setImmediate()
  assert.equal(turn.read().status,'declined')
  assert.equal(turn.read().project.retry,false)
  assert.throws(()=>f.agent.resume(uid,turn.id),{status:409})
  const restored=copy.read(turn.id)
  assert.equal(restored.status,'done',restored.output)
  assert.equal(restored.project.world.resumes,1)
  assert.deepEqual(copy.clock.waits,[day*3/4,day])
  assert.equal(restored.project.world.unchanged,1)
  assert.equal(f.calls.length,6)
  assert.equal(f.closed.length,3)
  assert.equal(copy.budget.summary(uid).used,0.0033)
})

test('a missed daily window keeps earlier evidence and stops without catch-up charges',async t=>{
  const f=setup(t)
  f.clock.paused=true
  const turn=await f.start({...browser,days:3})
  const running=turn.approve()
  await setImmediate()
  f.clock.resume(day)
  await running
  assert.equal(turn.read().status,'failed')
  assert.equal(f.calls.length,3)
  assert.match(f.agent.projects.source(uid,turn.id,'day-1-report.txt'),/11 crates/)
})

test('in-flight paid reads are not reissued on a disk restart or cancellation',async t=>{
  const gate=Promise.withResolvers()
  const f=setup(t,{onCall:()=>gate.promise})
  const turn=await f.start()
  const running=turn.approve()
  await setImmediate()
  assert.equal(f.calls.length,2)
  const copy=f.restart()
  assert.equal(copy.read(turn.id).status,'failed')
  f.agent.cancel(uid,turn.id)
  gate.resolve()
  await running
  assert.equal(turn.read().status,'declined')
  assert.equal(f.calls.length,2)
  assert.ok(f.calls.every(c=>c.signal.aborted))
  assert.deepEqual(turn.read().project.files,[])
  assert.deepEqual(copy.read(turn.id).project.files,[])
})

test('remember only preferred method per user, bot, and domain, revoke it on demand, no cross-user files',async t=>{
  const f=setup(t,{pickAlternate:true})
  const first=await f.finish()
  assert.equal(first.status,'done',first.output)
  assert.equal(first.project.world.method,'alternate')
  const {remember,source}=f.agent.projects
  assert.throws(()=>remember('bob',first.id,true))
  assert.throws(()=>source('bob',first.id,'report.txt'),{status:404})
  assert.deepEqual(remember(uid,first.id,true),{remembered:true})
  assert.equal(f.read(first.id).project.world.remembered,true)
  f.options.pickAlternate=false
  const learned=await f.finish()
  assert.equal(learned.project.world.method,'alternate')
  assert.equal(learned.project.world.learned,true)
  assert.equal(learned.project.world.calls,3)
  for(const args of [[browser,'bob'],[browser,uid,'other'],[mail],[{...browser,parallel:false}]]){
    const result=await f.finish(...args)
    assert.equal(result.status,'done',result.output)
    assert.equal(result.project.world.learned,false)
    assert.equal(result.project.world.method,'direct')
    if(args[1]==='bob'){
      assert.match(result.output,/bob/)
      assert.doesNotMatch(JSON.stringify(f.calls.slice(-3)),/alice/)
    }
  }
  assert.deepEqual(remember(uid,first.id,false),{remembered:false})
  assert.equal((await f.finish()).project.world.learned,false)
  remember(uid,first.id,true)
  f.store.run('DELETE FROM turns WHERE id=?',first.id)
  assert.equal(f.store.get('SELECT COUNT(*) AS n FROM world_examples').n,0)
})

test('mail requires read approval followed by an exact draft approval, refuses repeated or cross-user nonce use',async t=>{
  const f=setup(t)
  assert.throws(()=>f.launch({...mail,quick:true}),{status:400})
  assert.throws(()=>f.launch({...draft,days:2}),{status:400})
  const turn=await f.start(draft)
  const readApproval=turn.read().approval
  assert.equal(readApproval.name,'project_start')
  assert.equal(readApproval.details.draftTo,draft.draftTo)
  assert.equal(f.reads.length+f.calls.length+f.drafts.length,0)
  await turn.approve()
  const approval=turn.read().approval
  assert.equal(approval.name,'project_draft')
  assert.notEqual(readApproval.nonce,approval.nonce)
  assert.equal(f.drafts.length,0)
  assert.deepEqual(f.reads,[{owner:uid,query:mail.query,limit:5},{owner:uid,id:'m-alice'}])
  assert.equal(approval.details.to,draft.draftTo)
  assert.equal(approval.details.body,'Please confirm. Inventory for alice is 11 crates.')
  assert.doesNotMatch(JSON.stringify(f.calls),/review@example\.net/)
  assert.throws(()=>f.agent.decide('bob',turn.id,approval.nonce,true),{status:409})
  assert.throws(()=>f.agent.decide(uid,turn.id,readApproval.nonce,true),{status:409})
  await turn.approve()
  assert.equal(turn.read().status,'done',turn.read().output)
  const {to,body,subject}=approval.details
  assert.deepEqual(f.drafts,[{owner:uid,to,body,subject}])
  assert.throws(()=>f.agent.decide(uid,turn.id,approval.nonce,true),{status:409})
  assert.equal(f.drafts.length,1)
})

test('declining either mail approval, changing accounts, and partial messages cannot write a draft',async t=>{
  const f=setup(t)
  const declined=await f.start(draft)
  declined.decline()
  assert.equal(f.reads.length,0)
  const turn=await f.start(draft)
  await turn.approve()
  turn.decline()
  assert.equal(turn.read().status,'declined')
  assert.equal(f.drafts.length,0)
  const switched=await f.start(draft)
  await switched.approve()
  f.options.account='another@example.com'
  await switched.approve()
  assert.equal(switched.read().status,'failed')
  assert.equal(f.drafts.length,0)
  f.options.truncated=true
  const before=f.calls.length
  assert.equal((await f.finish(draft)).status,'failed')
  assert.equal(f.calls.length,before)
  assert.equal(f.drafts.length,0)
})

test('lost Gmail response after claiming a write cannot replay on recovery, resume, or a stale approval',async t=>{
  const gate=Promise.withResolvers()
  const f=setup(t,{onDraft:()=>gate.promise})
  const turn=await f.start(draft)
  await turn.approve()
  const nonce=turn.read().approval.nonce
  const writing=turn.approve()
  await setImmediate()
  assert.equal(f.drafts.length,1)
  const copy=f.restart()
  gate.reject(new Error('Lost response after write'))
  await writing
  await setImmediate()
  for(const app of [f,copy]){
    assert.equal(app.read(turn.id).status,'failed')
    assert.throws(()=>app.agent.resume(uid,turn.id),{status:409})
    assert.throws(()=>app.agent.decide(uid,turn.id,nonce,true),{status:409})
  }
  assert.equal(f.drafts.length,1)
  assert.equal(f.calls.length,3)
})

test('after saving the evidence verdict, SQLite recovery replays the journal with stable labels and no repeat charges',async t=>{
  const f=setup(t,{pickAlternate:true})
  const turn=await f.start()
  let copy
  // Capture an actual encrypted checkpoint between the final paid response
  // and publication, without editing the database or model request hashes.
  f.options.onStatus=store=>{
    if(f.calls.length!==3||store!==f.store)return
    const {state}=store.get('SELECT state FROM turns WHERE id=?',turn.id)
    if(!state)return
    const {project}=store.open(uid+'/'+turn.id,state)
    if(project.inference||project.next!=='evaluate'||Object.keys(project.journal).length!==3)return
    delete f.options.onStatus
    copy=f.restart()
  }
  await turn.approve()
  await setImmediate()
  assert.ok(copy)
  const restored=copy.read(turn.id)
  assert.equal(restored.status,'done',restored.output)
  assert.equal(restored.project.world.resumes,1)
  assert.equal(restored.project.world.method,'alternate')
  assert.equal(restored.output,turn.read().output)
  assert.deepEqual(restored.project.world.lanes,turn.read().project.world.lanes)
  assert.equal(copy.budget.summary(uid).used,f.budget.summary(uid).used)
  assert.equal(f.calls.length,3)
  assert.equal(f.visits.length,2)
})

test('temporary public page failure retries without repeating paid work, cross-origin redirects fail closed and readers close',async t=>{
  let attempt=0
  const f=setup(t,{onVisit:(owner,{url})=>{
    if(!attempt++)throw Object.assign(new Error('offline'),{status:503})
    return {url,text:'Stock confirmed.'}
  }})
  const successful=await f.finish({...browser,parallel:false})
  assert.equal(successful.status,'done',successful.output)
  assert.deepEqual(f.clock.waits,[2000])
  assert.equal(f.closed.length,2)
  assert.equal(f.calls.length,1)
  f.options.onVisit=()=>({url:'https://example.org/other',text:'Not on this site.'})
  const failed=await f.finish()
  assert.equal(failed.status,'failed')
  assert.equal(f.closed.length,3)
  assert.equal(f.calls.length,1)
  assert.deepEqual(failed.project.files,[])
})

test('mail monitoring skips duplicate snapshots, no result costs nothing and no draft is written',async t=>{
  const f=setup(t,{empty:true})
  const empty=await f.finish(mail)
  assert.equal(empty.status,'done',empty.output)
  assert.equal(f.calls.length,0)
  assert.deepEqual(empty.project.files,[])
  assert.throws(()=>f.agent.projects.remember(uid,empty.id,true))
  f.options.empty=false
  const monitored=await f.finish({...mail,days:3,parallel:false})
  assert.equal(monitored.status,'done',monitored.output)
  assert.equal(f.reads.length,7)
  assert.equal(f.calls.length,2)
  assert.equal(monitored.project.world.unchanged,1)
  assert.equal(f.drafts.length,0)
  assert.match(monitored.output,/13 crates/)
})

test('empty draft receipt cannot be reported as a successful save',async t=>{
  const f=setup(t,{onDraft:async()=>({})})
  const turn=await f.start(draft)
  await turn.approve()
  await turn.approve()
  assert.equal(turn.read().status,'failed')
  assert.equal(f.drafts.length,1)
  assert.equal(f.calls.length,3)
})

test('background read failures have bounded delayed retries without extra model calls',async t=>{
  let attempt=0
  const f=setup(t,{onVisit:(owner,{url})=>{
    if(attempt++<3)throw Object.assign(new Error('offline'),{status:503})
    return {url,text:'Stock confirmed.'}
  }})
  const turn=await f.start({...browser,parallel:false})
  await f.agent.decide(uid,turn.id,turn.read().approval.nonce,true,false,true).task
  assert.equal(turn.read().status,'done',turn.read().output)
  assert.deepEqual(f.clock.waits,[2000,8000,15000])
  assert.equal(f.calls.length,1)
  assert.equal(turn.read().project.background.waits,1)
})

const codeGoal='Sum all the inventory counts.'
const source='stock.py',fixed='def total(items): return sum(items)\n'
const code={kind:'code',strategy:'auto',files:{
  [source]:'def total(items): pass\n',
  'test_stock.py':'import unittest\nfrom stock import total\nclass Test(unittest.TestCase):\n    def test_total(self): self.assertEqual(total([1, 2]), 3)\n',
  'cases.json':'[1,2]'
}}
const reviewed={...code,antigravity:true}
const edits=text=>[{name:source,text}]
const selectiveCode={...code,strategy:'selective'}
const reference='def total(items): return sum(x for x in items)\n'

// The local worker receives the original project and derives the editable
// allowlist itself. No review CLI, model, or sandbox process runs here.
function reviewFixture(t,{simple=false,onReview,onForge,truncated,selective=false,onPaid}={}){
  const models=[],reviews=[],jobs=[],requests=[]
  const f=setup(t,{goal:selective?'Implement total(items) to sum all the inventory counts.':codeGoal,dependencies:{
    async complete({model,onUsage,messages,deliberate}){
      models.push(model)
      if(selective){
        const request={model,messages,deliberate}
        requests.push(request)
        if(onPaid)await onPaid(request)
        onUsage(0.00055)
        const task=JSON.parse(messages[1].content)
        if(task.source){
          const inputs=Array.from({length:16},(_,i)=>[[i,-2,i+1]])
          return {content:JSON.stringify({file:source,fn:'total',inputs})}
        }
        // A lone public pass requires a blind, distinct independent solution.
        const text=task.files[source]==='total(items)'?reference:
          messages[0].content.includes('Derive invariants')?fixed:'def total(items): return 0\n'
        return {content:JSON.stringify({edits:edits(text)})}
      }
      onUsage(0.00055)
      if(truncated&&models.length===1)throw Object.assign(new Error('Length stop'),{public:true,status:502,truncated:true,priced:truncated==='priced'})
      if(messages[0].content.startsWith('Design independent behavioral checks')){
        const cases=[[],[1,2],[-1],[2,2,2],[5,-2,0],[7,1]].map(items=>({args:[items],expected:items.reduce((a,b)=>a+b,0)}))
        return {content:JSON.stringify({file:source,fn:'total',cases})}
      }
      const text=simple||models.length>1?fixed:'def total(items): return 0\n'
      return {content:JSON.stringify({edits:edits(text)})}
    },
    async reviewCode(payload,signal){
      reviews.push({payload,signal})
      await onReview?.()
      return {edits:edits(fixed),elapsedMs:240,usage:{model:'private-review-model',inputTokens:123}}
    },
    async forge({files,commands}){
      const label=commands[0].split('\n')[0].split(' ').at(-1)
      jobs.push(label)
      await onForge?.(label)
      const ok=files[source]===fixed||selective&&files[source]===reference
      if(commands[0].startsWith('# world-verify ')){
        const {inputs}=JSON.parse(files['world_inputs.json'])
        const values=inputs.map(([items])=>ok?items.reduce((a,b)=>a+b,0):0)
        return {files,ok:true,tests:1,log:'WORLD_VALUES '+JSON.stringify(values)}
      }
      const summary={passed:ok?1:0,total:1,state:ok?'pass':'fail',complete:true,digest:'a'.repeat(64)}
      return {files,ok,tests:ok?1:0,error:ok?undefined:'shell',log:'WORLD_CODE '+JSON.stringify(summary)}
    }
  }})
  f.store.put(uid,'owner',true)
  return {...f,models,reviews,jobs,requests}
}

test('selective v13 restores non-reasoning journal entries during offline verification without rebilling',async t=>{
  const gate=Promise.withResolvers()
  const f=reviewFixture(t,{selective:true,onForge:label=>label==='replay'?gate.promise:undefined})
  const turn=await f.start(selectiveCode)
  const running=turn.approve()
  await setImmediate()
  assert.equal(f.jobs.at(-1),'replay')
  const {project}=f.agent.projects.state(uid,turn.id)
  assert.equal(project.verifyVersion,13)
  assert.equal(project.inference,false)
  assert.deepEqual(f.models,['test/exact','test/exact','test/exact','test/exact'])
  assert.deepEqual(f.requests.map(r=>r.deliberate),[false,false,false,false])
  // Pin the persisted proposal key contract. A replay alone would also
  // succeed if both reading and writing accidentally omitted the mode.
  const proposal=z.strictObject({edits:z.array(z.strictObject({name:z.string(),text:z.string()})).min(1).max(40)})
  const format=z.toJSONSchema(proposal,{target:'draft-7'})
  delete format.$schema
  for(const i of [0,1,3]){
    const {messages,deliberate}=f.requests[i]
    const parts=[project.provider,messages,format]
    const key=mode=>createHash('sha256').update(JSON.stringify(mode?[...parts,true]:parts)).digest('hex')+'-0'
    assert.ok(project.journal[key(deliberate)]?.content)
    assert.equal(project.journal[key(!deliberate)],undefined)
  }
  const paid=f.budget.summary(uid)
  const jobs=f.jobs.slice()
  const copy=f.restart()
  f.agent.cancel(uid,turn.id)
  gate.resolve()
  await running
  await setImmediate()
  const restored=copy.read(turn.id)
  assert.equal(restored.status,'done',restored.output)
  const w=restored.project.world
  assert.equal(w.resumes,1)
  assert.equal(w.calls,4)
  assert.equal(w.expertCalls,0)
  assert.equal(w.verification.status,'verified')
  assert.equal(w.verification.tested,16)
  assert.deepEqual(w.selective,{reason:'single',reviewed:true,tested:16,repaired:false})
  assert.equal(copy.agent.projects.source(uid,turn.id,source),fixed)
  assert.equal(f.requests.length,4)
  assert.deepEqual(f.jobs,[...jobs,'replay'])
  assert.equal(paid.used,0.0022)
  assert.equal(paid.reserved,0)
  assert.deepEqual(copy.budget.summary(uid),paid)
})

test('selective v13 never resubmits an in-flight paid alternate after the direct solution has been saved',async t=>{
  const gate=Promise.withResolvers()
  const f=reviewFixture(t,{selective:true,onPaid:({messages})=>messages[0].content.includes('Derive invariants')?gate.promise:undefined})
  const turn=await f.start(selectiveCode)
  const {nonce}=turn.read().approval
  const running=turn.approve()
  await setImmediate()
  assert.deepEqual(f.requests.map(r=>r.deliberate),[false,false])
  assert.deepEqual(f.jobs,['base','direct-1'])
  const {project}=f.agent.projects.state(uid,turn.id)
  assert.equal(project.verifyVersion,13)
  assert.equal(project.inference,true)
  assert.equal(Object.values(project.journal).filter(row=>row.content).length,1)
  const budget=f.budget.summary(uid)
  assert.equal(budget.used,0.00055)
  assert.ok(budget.reserved>0)
  const copy=f.restart()
  f.agent.cancel(uid,turn.id)
  gate.resolve()
  await running
  await setImmediate()
  const restored=copy.read(turn.id)
  assert.equal(restored.status,'failed')
  assert.deepEqual(restored.project.files,[])
  assert.throws(()=>copy.agent.resume(uid,turn.id),{status:409})
  assert.throws(()=>copy.agent.decide(uid,turn.id,nonce,true),{status:409})
  assert.equal(f.requests.length,2)
  assert.deepEqual(f.jobs,['base','direct-1'])
  assert.deepEqual(copy.budget.summary(uid),budget)
})

test('personal review requires a configured owner, automatic code mode and explicit project approval',async t=>{
  const missing=setup(t)
  missing.store.put(uid,'owner',true)
  assert.throws(()=>missing.launch(reviewed),{status:403})
  const f=reviewFixture(t)
  assert.throws(()=>f.launch(reviewed,'bob'),{status:403})
  for(const spec of [{...reviewed,quick:true},{...reviewed,strategy:undefined,parallel:true},
    {...browser,strategy:'auto',antigravity:true},{...mail,strategy:'auto',antigravity:true}]){
    assert.throws(()=>f.launch(spec),{status:400})
  }
  const turn=await f.start(reviewed)
  const {approval,project}=turn.read()
  assert.equal(approval.name,'project_start')
  assert.match(approval.details.scope,/Antigravity/)
  assert.match(approval.details.scope,/سهمیه/)
  assert.equal(project.world.antigravityStatus,'ready')
  assert.throws(()=>f.agent.decide('bob',turn.id,approval.nonce,true),{status:409})
  turn.decline()
  assert.equal(turn.read().status,'declined')
  const revoked=await f.start(reviewed)
  f.store.put(uid,'owner',null)
  await revoked.approve()
  assert.equal(revoked.read().status,'failed')
  assert.equal(f.models.length+f.jobs.length+f.reviews.length,0)
})

test('only a priced length stop may advance to an alternative, without using the partial reply',async t=>{
  const f=reviewFixture(t,{truncated:'priced'})
  const result=await f.finish(code)
  assert.equal(result.status,'done',result.output)
  assert.equal(result.project.world.method,'alternate')
  assert.equal(f.models.length,3)
  assert.equal(f.jobs.includes('direct-1'),false)
  assert.equal(f.budget.summary(uid).used,0.00165)
  const ambiguous=reviewFixture(t,{truncated:'unknown'})
  assert.equal((await ambiguous.finish(code)).status,'failed')
  assert.equal(ambiguous.models.length,1)
})

test('personal review stays unused on a simple pass and is never implicit for a hard project',async t=>{
  const simple=reviewFixture(t,{simple:true})
  const easy=await simple.finish(reviewed)
  assert.equal(easy.status,'done',easy.output)
  assert.equal(easy.project.world.antigravityStatus,'unused')
  assert.equal(simple.reviews.length,0)
  assert.deepEqual(simple.models,['test/exact','test/exact'])
  const hard=reviewFixture(t)
  const ordinary=await hard.finish(code)
  assert.equal(ordinary.status,'done',ordinary.output)
  assert.equal(ordinary.project.world.antigravityStatus,undefined)
  assert.equal(hard.reviews.length,0)
  assert.deepEqual(hard.models,['test/exact','test/exact','test/exact'])
})

test('one approved independent solution gets a separate blind verification and a clean replay',async t=>{
  const f=reviewFixture(t)
  const turn=await f.start(reviewed)
  const {nonce}=turn.read().approval
  assert.equal(f.models.length+f.jobs.length+f.reviews.length,0)
  await turn.approve()
  const result=turn.read()
  assert.equal(result.status,'done',result.output)
  assert.equal(result.project.world.antigravityStatus,'done')
  assert.equal(result.project.world.method,'alternate')
  assert.equal(result.project.world.expertCalls,0)
  assert.deepEqual(f.jobs,['base','direct-1','alternate-1','run','alternate-replay','replay'])
  assert.deepEqual(f.models,['test/exact','test/exact'])
  assert.equal(f.budget.summary(uid).used,0.0011)
  assert.equal(f.budget.summary(uid).reserved,0)
  assert.equal(f.agent.projects.source(uid,turn.id,source),fixed)
  assert.doesNotMatch(JSON.stringify(result),/private-review-model/)
  assert.throws(()=>f.agent.decide(uid,turn.id,nonce,true),{status:409})
  assert.deepEqual(f.reviews.map(r=>r.payload),[{goal:codeGoal,files:code.files}])
})

test('a lost personal response falls back once to the ordinary model without exposing worker errors',async t=>{
  const f=reviewFixture(t,{onReview(){throw Error('private worker diagnostics')}})
  const result=await f.finish(reviewed)
  assert.equal(result.status,'done',result.output)
  assert.equal(result.project.world.antigravityStatus,'failed')
  assert.equal(result.project.world.method,'alternate')
  assert.equal(f.reviews.length,1)
  assert.deepEqual(f.models,['test/exact','test/exact','test/exact'])
  assert.equal(f.budget.summary(uid).used,0.00165)
  assert.doesNotMatch(JSON.stringify(result),/private worker diagnostics/)
})

test('in-flight personal review is never repeated on restart, cancellation or stale approval',async t=>{
  const gate=Promise.withResolvers()
  const f=reviewFixture(t,{onReview:()=>gate.promise})
  const turn=await f.start(reviewed)
  const {nonce}=turn.read().approval
  const running=turn.approve()
  await setImmediate()
  assert.equal(turn.read().project.world.antigravityStatus,'running')
  const copy=f.restart()
  f.agent.cancel(uid,turn.id)
  gate.resolve()
  await running
  await setImmediate()
  assert.equal(turn.read().status,'declined')
  assert.equal(copy.read(turn.id).status,'failed')
  assert.equal(turn.read().project.world.antigravityStatus,'failed')
  assert.equal(copy.read(turn.id).project.world.antigravityStatus,'failed')
  for(const app of [f,copy]){
    assert.throws(()=>app.agent.resume(uid,turn.id),{status:409})
    assert.throws(()=>app.agent.decide(uid,turn.id,nonce,true),{status:409})
  }
  assert.equal(f.reviews.length,1)
  assert.ok(f.reviews[0].signal.aborted)
  assert.deepEqual(f.models,['test/exact'])
  assert.deepEqual(f.jobs,['base','direct-1'])
})

test('restart during verification reuses the saved personal solution and the first model response',async t=>{
  const gate=Promise.withResolvers()
  const f=reviewFixture(t,{onForge:label=>label==='alternate-1'?gate.promise:undefined})
  const turn=await f.start(reviewed)
  const running=turn.approve()
  await setImmediate()
  assert.equal(turn.read().project.world.antigravityStatus,'done')
  assert.equal(f.jobs.at(-1),'alternate-1')
  const copy=f.restart()
  gate.resolve()
  await running
  await setImmediate()
  assert.equal(turn.read().status,'done')
  const restored=copy.read(turn.id)
  assert.equal(restored.status,'done',restored.output)
  assert.equal(restored.project.world.resumes,1)
  assert.equal(restored.project.world.antigravityStatus,'done')
  assert.equal(copy.agent.projects.source(uid,turn.id,source),fixed)
  assert.equal(f.reviews.length,1)
  assert.deepEqual(f.models,['test/exact','test/exact','test/exact'])
})

test('bookmarked regression cases follow only an exact task and project within the same private assistant',async t=>{
  const f=reviewFixture(t,{simple:true})
  const first=await f.finish(code)
  const green={...code,files:{...code.files,[source]:fixed}}
  f.agent.projects.remember(uid,first.id,true)
  const repeated=await f.finish(green)
  assert.equal(repeated.status,'done')
  assert.equal(repeated.project.world.reusedChecks,true)
  assert.equal(repeated.project.world.verification.tested,6)
  assert.equal(repeated.project.world.calls,0)
  assert.deepEqual(f.jobs.slice(-4),['base','run','direct-replay','replay'])
  for(const [spec,user,assistant] of [[green,'bob',bot],[green,uid,'other'],[{...green,files:{...green.files,'cases.json':'[]'}},uid,bot]]){
    const turn=await f.finish(spec,user,assistant)
    assert.equal(turn.project.world.reusedChecks,undefined)
    assert.equal(turn.project.world.calls,1)
  }
  f.agent.projects.remember(uid,first.id,false)
  assert.equal((await f.finish(green)).project.world.calls,1)
})

for(const version of [7,8,9,10,11,12]){
  test('offline restart preserves prior selective v'+version+' routing and never bills a saved proposal twice',async t=>{
    const gate=Promise.withResolvers()
    const f=reviewFixture(t,{selective:true,onForge:label=>label==='replay'?gate.promise:undefined})
    const turn=await f.start(selectiveCode)
    const tag=uid+'/'+turn.id
    const saved=f.store.open(tag,f.store.get('SELECT state FROM turns WHERE id=?',turn.id).state)
    saved.project.verifyVersion=version
    f.store.run('UPDATE turns SET state=? WHERE id=?',f.store.seal(tag,saved),turn.id)
    const task=turn.approve()
    await setImmediate()
    assert.equal(f.jobs.at(-1),'replay')
    assert.deepEqual(f.requests.map(r=>r.deliberate),[false,version<9,false,version===7])
    const paid=f.budget.summary(uid)
    const restarted=f.restart()
    f.agent.cancel(uid,turn.id)
    gate.resolve()
    await task
    await setImmediate()
    const result=restarted.read(turn.id)
    assert.equal(result.status,'done',result.output)
    assert.equal(result.project.world.expertCalls,version===7?1:0)
    assert.equal(result.project.world.resumes,1)
    assert.equal(f.requests.length,4)
    assert.deepEqual(restarted.budget.summary(uid),paid)
    assert.equal(paid.reserved,0)
  })
}
