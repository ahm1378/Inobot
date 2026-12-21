import {test} from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createAgent} from '../api/agent.mjs'
import {openStore} from '../api/store.mjs'
import {createBudget} from '../api/budget.mjs'
import {researchTools} from '../api/research-tools.mjs'
import {definitions,parseCall} from '../api/tools.mjs'
import {rememberObservation,preparatory} from '../api/workbench.mjs'

const uid='alice',id=randomUUID(),other=randomUUID(),url='https://example.com/doc'
const ids=['abc_1','def-2']
const secret='sk-'+'Z'.repeat(30)
const search=ids.map((id,i)=>({id,subject:'Update '+i,from:'Team',snippet:'opaque'}))
function setup(options={}){
  const events=[],controller=new AbortController()
  const s={uid,id:'turn',observations:[]}
  const gmail={connected:true,read:true,email:'me@example.com'}
  const ctx={
    async readPage(request){
      events.push(request)
      if(options.read)return options.read(request)
      return {...request,title:'Guide',text:'Stock changes today.'}
    },
    channels:{
      status:()=>({gmail}),
      async gmailRead(owner,args){
        events.push({owner,...args})
        if(options.mail)return options.mail(args)
        return {...search.find(m=>m.id===args.id),body:'Inventory confirmed. Next review on Monday.',raw:'opaque'}
      }
    },
    documents:{
      list:owner=>owner===uid?[{id,name:'chosen.pdf'}]:[{id:other,name:'other.pdf'}],
      text(owner,id){
        events.push({owner,id})
        return {text:options.text??'Alpha and beta',truncated:!!options.truncated}
      }
    }
  }
  const tools=researchTools(ctx,s,()=>controller.signal)
  const call=(name,args)=>parseCall(tools,{function:{name,arguments:JSON.stringify(args)}}).args
  const run=(name,args)=>tools[name].run(call(name,args))
  const observe=()=>rememberObservation(s,'gmail_search',JSON.stringify(search))
  return {ctx,gmail,tools,s,run,call,events,controller,observe}
}

test('standard discovery schemas are strict, read-only and name just the intended sources in previews',()=>{
  const f=setup()
  const names=['read_pages','gmail_batch','pdf_find']
  assert.deepEqual(Object.keys(f.tools),names)
  const specs=definitions(f.tools).map(t=>t.function)
  assert.ok(specs.every(t=>!t.parameters.additionalProperties&&!preparatory(t.name)))
  assert.deepEqual(f.tools.read_pages.preview({urls:[url+'#private'],term:'word'}),{details:{sources:[url],query:'word'}})
  assert.deepEqual(f.tools.pdf_find.preview({id,term:'«Alpha»'}),{details:{name:'chosen.pdf',query:'Alpha',offset:0}})
  f.observe()
  const approval=f.tools.gmail_batch.preview({ids:[ids[0]],term:'review'}).details
  assert.ok(approval.scope)
  assert.match(approval.text,/abc_1.*Team.*Update 0/)
  assert.doesNotMatch(approval.text,/def-2|opaque/)
  assert.equal(approval.source,f.gmail.email)
  assert.deepEqual(f.events,[])
  f.gmail.read=false
  assert.deepEqual(Object.keys(researchTools(f.ctx,f.s,()=>f.controller.signal)),['read_pages','pdf_find'])
})

test('public URLs are validated as an entire batch before any page access',async()=>{
  const f=setup()
  for(const urls of [[],[url,url+'#anchor'],[url,'http://example.org/'],[url,'https://127.0.0.1/'],
    [url,'https://alice:pw@example.org'],[url,'https://example.org/?%74oken=value'],[url,'https://example.org/#password=example'],
    [url,'https://example.org/?redirect=https%3A%2F%2Fexample.com%2F%3Fkey%3Ddemo'],
    Array.from({length:5},(_,i)=>url+i)])await assert.rejects(f.tools.read_pages.run({urls}))
  assert.throws(()=>f.call('read_pages',{urls:[url],headers:{Authorization:'none'}}))
  assert.throws(()=>f.call('read_pages',{urls:[url],term:secret}))
  assert.equal(f.events.length,0)
})

test('public results preserve order, exact contiguous context, explicit misses, truncation and safe failure summaries',async()=>{
  const text='Lead '.repeat(60)+'The API v2.1 decision. '+'After '.repeat(60)
  const f=setup({read:({url})=>{
    if(url.endsWith('2'))throw new Error('confidential')
    return {url,text:url.endsWith('3')?'No API v2x1 here.':url.endsWith('4')?secret:text,truncated:true}
  }})
  const urls=[url+'1',url+'2',url+'3',url+'4']
  const result=await f.run('read_pages',{urls,term:'"api v2.1"'})
  assert.deepEqual(f.events,urls.map(url=>({url})))
  assert.deepEqual(result.results.map(r=>r.status),['ok','unavailable','not_found','withheld'])
  assert.deepEqual(result.results.map(r=>r.url),urls)
  assert.equal(result.results[0].truncated,true)
  const [{start,offset,quote}]=result.results[0].snippets
  assert.equal(offset,text.indexOf('API'))
  assert.equal(quote,text.slice(start,start+quote.length))
  assert.ok(quote.length<text.length)
  assert.doesNotMatch(JSON.stringify(result),/confidential|ZZZZ/)
})

test('even large URL batches fit into one server observation and cannot silently follow a changed URL',async()=>{
  const f=setup({read:({url})=>({url:url.endsWith('0')?'https://example.org/changed':url,text:'"'.repeat(8000),title:'Title'})})
  const urls=Array.from({length:4},(_,i)=>url+'x'.repeat(2000)+i)
  const {results}=await f.run('read_pages',{urls})
  assert.equal(results[0].status,'unavailable')
  assert.ok(results.slice(1).every(r=>r.status==='ok'&&r.more))
  assert.ok(JSON.stringify({results}).length<=12000)
  rememberObservation(f.s,'read_pages',JSON.stringify({results}))
  assert.equal(f.s.observations[0].value.results.length,4)
})

test('only exact ids in successful same-turn Gmail search observations count, validation precedes all reads',async()=>{
  const f=setup()
  f.s.messages=[{role:'tool',name:'gmail_search',content:JSON.stringify(search)}]
  rememberObservation(f.s,'gmail_read',JSON.stringify(search))
  rememberObservation(f.s,'gmail_search',JSON.stringify({error:'failed',ids}))
  await assert.rejects(f.tools.gmail_batch.run({ids}),{status:409})
  f.observe()
  for(const invalid of [[ids[0],'made-up'],['ABC_1'],[ids[0],ids[0]],[],[...ids,'one','two','three','four']]){
    await assert.rejects(f.tools.gmail_batch.run({ids:invalid}))
  }
  assert.throws(()=>f.call('gmail_batch',{ids,to:'other@example.com'}))
  assert.equal(f.events.length,0)
  const result=await f.run('gmail_batch',{ids:ids.toReversed(),term:'review'})
  assert.deepEqual(f.events,ids.toReversed().map(id=>({owner:uid,id})))
  assert.deepEqual(result.results.map(row=>row.id),ids.toReversed())
  assert.ok(result.results.every(row=>row.status==='ok'&&row.snippets[0].quote.includes('Monday')))
  assert.doesNotMatch(JSON.stringify(result),/opaque/)
  const fresh=researchTools(f.ctx,{uid,id:'new-turn',observations:[]},()=>f.controller.signal)
  await assert.rejects(fresh.gmail_batch.run({ids}),{status:409})
})

test('mismatched and sensitive Gmail bodies are withheld, disconnected accounts and cancellation stop follow-up requests',async()=>{
  const f=setup({mail:({id})=>id===ids[0]?{id,body:'The verification code is 512122'}:{id:'other',body:'private text'}})
  f.observe()
  const result=await f.run('gmail_batch',{ids})
  assert.deepEqual(result.results.map(row=>row.status),['withheld','unavailable'])
  assert.doesNotMatch(JSON.stringify(result),/512122|private text/)
  const g=setup({mail:({id})=>{g.gmail.email='changed@example.com';return {id,body:'private text'}}})
  g.observe()
  await assert.rejects(g.run('gmail_batch',{ids}),{status:409})
  assert.equal(g.events.length,1)
  const h=setup({read:({url})=>{h.controller.abort();return {url,text:'private'}}})
  await assert.rejects(h.run('read_pages',{urls:[url,url+'2']}),{name:'AbortError'})
  assert.equal(h.events.length,1)
})

test('PDF phrase search uses literal case folding, original UTF-16 offsets, bounded contexts and lossless pagination',()=>{
  const text='Not shown. '+'x'.repeat(1000)+'🌙\n'+('An A+B field. '+'x'.repeat(200)).repeat(9)
  const f=setup({text,truncated:true})
  const first=f.run('pdf_find',{id,term:'«a+b»'})
  assert.equal(first.status,'ok')
  assert.equal(first.snippets.length,6)
  assert.equal(first.truncated,true)
  assert.ok(first.nextOffset)
  assert.doesNotMatch(JSON.stringify(first),/Not shown/)
  const next=f.run('pdf_find',{id,term:'A+B',offset:first.nextOffset})
  assert.equal(next.nextOffset,undefined)
  const all=[...first.snippets,...next.snippets]
  assert.deepEqual(all.map(s=>s.offset),Array.from(text.matchAll(/A\+B/g),m=>m.index))
  for(const s of all){
    assert.ok(s.quote.length<200)
    assert.equal(s.quote,text.slice(s.start,s.start+s.quote.length))
    assert.ok(s.quote.isWellFormed())
  }
  assert.deepEqual(f.events,[{owner:uid,id},{owner:uid,id}])
  assert.equal(f.run('pdf_find',{id,term:'.*'}).status,'not_found')
  assert.equal(f.run('pdf_find',{id,term:'A+B',offset:text.length}).snippets.length,0)
  const persian=setup({text:'مبلغ يک مورد ۱۲۳ است.'})
  assert.equal(persian.run('pdf_find',{id,term:'یک مورد 123'}).snippets.length,1)
})

test('PDF search refuses foreign documents, blank terms, regex options and secrets, and emits no full text when absent',()=>{
  const f=setup({text:'Access token is not meant to be exposed. A sentence follows.'})
  for(const args of [{id:other,term:'phrase'},{id,term:' '},{id,term:'""'},{id,term:'a+' ,regex:true},{id,term:'word',offset:-1}]){
    assert.throws(()=>f.run('pdf_find',args))
  }
  assert.equal(f.events.length,0)
  const result=f.run('pdf_find',{id,term:'sentence'})
  assert.equal(result.status,'withheld')
  assert.doesNotMatch(JSON.stringify(result),/token|exposed|sentence/)
  const empty=setup({text:''})
  assert.equal(empty.run('pdf_find',{id,term:'phrase'}).status,'unreadable')
})

test('ordinary chat discovers readers but still waits for each approved step before accessing its selected data',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'chat-research-'))
  const env={DEFAULT_MODEL:'test/exact',OPENROUTER_API_KEY:'synthetic'}
  const store=openStore(dir,env)
  t.after(()=>{store.db.close();rmSync(dir,{recursive:true,force:true})})
  const bot='assistant'
  store.run('INSERT INTO accounts(id,name) VALUES (?,?)',uid,uid)
  store.run('INSERT INTO bots VALUES (?,?,?,?,?)',uid,bot,bot,bot,'')
  const {ctx,events}=setup()
  ctx.channels.gmailSearch=async(owner,args)=>{events.push({owner,...args});return search}
  const actions=[
    ['gmail_search',{query:'inventory'}],
    ['gmail_batch',{ids,term:'review'}],
    ['read_pages',{urls:[url],term:'Stock'}],
    ['pdf_find',{id,term:'Alpha'}]
  ]
  const requests=[]
  const agent=createAgent({...ctx,store,env,budget:createBudget(store.db,{env}),memory:{recall:()=>[]},devices:{list:()=>[]},
    async complete({messages,tools,onUsage}){
      onUsage(0)
      requests.push({names:tools.map(t=>t.function.name),latest:messages.at(-1).content})
      const step=actions[requests.length-1]
      if(!step)return {role:'assistant',content:'Done.'}
      return {role:'assistant',content:null,tool_calls:[{id:randomUUID(),type:'function',function:{name:step[0],arguments:JSON.stringify(step[1])}}]}
    }
  })
  const job=agent.start(uid,bot,'Search email, compare with this public web page and find the phrase in a PDF.')
  await job.task
  const last=()=>agent.history(uid,bot).at(-1)
  for(const [index,[name]] of actions.entries()){
    const current=last()
    assert.equal(current.approval?.name,name,current.output)
    assert.ok(requests[index].names.includes(name))
    assert.equal(events.length,[0,1,3,4][index])
    await agent.decide(uid,job.id,current.approval.nonce,true,true).task
  }
  assert.equal(last().status,'done',last().output)
  assert.deepEqual(events,[{owner:uid,query:'inventory'},...ids.map(id=>({owner:uid,id})),{url},{owner:uid,id}])
  assert.match(requests[2].latest,/Monday/)
  assert.match(requests[3].latest,/Stock changes/)
  assert.match(requests[4].latest,/Alpha/)
})
