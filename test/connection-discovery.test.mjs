import test from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {mkdtempSync,rmSync} from 'node:fs'
import {createApp} from '../api/server.mjs'
import {connectionIntent as match,inspectConnection} from '../api/connections.mjs'
import {searchConnections} from '../api/registry.mjs'
import {createCloudCoding} from '../api/cloud-coding.mjs'

const question='ببین به آنتی گرویتی من تو ترمینال میتونی وصل بشی'
const appName='sample'+randomUUID().slice(0,7)
const url='https://mcp.'+appName+'.org/mcp'
test('connection requests preserve new product names, not actions, credentials or other tasks',()=>{
  assert.equal(match(question).coding,true)
  assert.equal(match('ببین میتونی با آنتی گرویتی من تو ترمینال مک کار کنی').coding,true)
  for(const name of ['raycast','notion','postman',appName,'فیگما']){
    for(const input of ['میشه به '+name+' وصل بشی؟','به '+name+' دسترسی داری؟','ببین به '+name+' من تو ترمینال میتونی وصل بشی','can you connect to my '+name+'?']){
      assert.equal(match(input)?.query,name,input)
    }
  }
  for(const s of ['به آنتی گرویتی بگو برنامه بساز','به سایت وصل شو و گزارش بگیر','به گیت‌هاب وصل شو سپس پروژه رو بررسی کن','به فلان وصل نشو','کارو به آنتی گرویتی بسپار','به فلان وصل نکن','چرا اتصال به سرور قطع میشه؟','به https://user:pass@github.com وصل شو','connect to https://example.org?token=hello','/repo https://github.com/x/y connect to postgres']){
    assert.equal(match(s),undefined,s)
  }
  assert.equal(match('به '+url+' وصل شو')?.url,url)
})
test('registry lookup sends a standalone name to one fixed origin, deduplicates results and never calls candidates',async()=>{
  let calls=0
  const get=async(raw,options)=>{
    ++calls
    const u=new URL(raw)
    assert.equal(u.origin,'https://registry.modelcontextprotocol.io')
    assert.equal(u.searchParams.get('search'),appName)
    assert.equal(options.redirect,'error')
    const entry=(name,url,type='streamable-http')=>({server:{name,description:'untrusted',remotes:[{type,url,headers:[{name:'Authorization'}]}]}})
    return Response.json({servers:[entry('org.tools/other','https://'+appName+'.other.org/mcp'),entry('org.use/sample',url),entry('io.again/same',url),entry('org.tools/private','https://127.0.0.1/mcp'),entry('io.old/sse',url+'2','sse'),entry('io.bad/param',url+'?token=a')]})
  }
  const {results}=await searchConnections(appName,get)
  assert.deepEqual(results,[{name:'org.use/sample',url},{name:'org.tools/other',url:'https://'+appName+'.other.org/mcp'}])
  for(const bad of ['me@example.org','https://example.org','private query with lots of sentences','x'.repeat(43)])await assert.rejects(searchConnections(bad,get),{status:400})
  assert.equal(calls,1)
  await assert.rejects(searchConnections('notion',async()=>new Response('bad')),{status:503})
})
test('chat status inspection cannot bind, select a worker or ask the model',async()=>{
  let calls=0
  const ctx={store:{read:()=>undefined,put:()=>assert.fail('write during inspection')},screens:{computer:{slotForUser:()=>1}},env:{},forge:()=>assert.fail('forge'),agyRequest:async(slot,{op})=>{
    assert.equal(slot,1);assert.equal(op,'status');calls++
    return {ok:true,connected:true}
  }}
  assert.deepEqual(await createCloudCoding(ctx).inspect('only-user'),{enabled:true,connected:true,selected:false})
  assert.equal(calls,1)
})
test('distinguish granted scopes, per-user MCP host, and capability lookalikes',async()=>{
  const ctx={channels:{status:()=>({gmail:{connected:true,drive:false},telegram:{connected:true}})},mcp:{list:u=>u==='x'?[{publicUrl:url,id:'example',tools:['one'],connected:true}]:[]}}
  const status=async(text,u='x')=>(await inspectConnection(ctx,u,match(text))).state
  assert.equal(await status('به جیمیل وصل شدی؟'),'configured')
  assert.equal(await status('به گوگل درایو دسترسی داری؟'),'needs_setup')
  assert.equal(await status('دسترسی به تلگرام داری؟'),'configured')
  assert.equal(await status('به '+appName+' متصلی؟'),'configured')
  assert.equal(await status('به '+appName+' متصلی؟','y'),'unverified')
  assert.equal(await status('به mcp دسترسی داری؟'),'unverified')
})
function fixture(t){
  const dir=mkdtempSync(join(tmpdir(),'connections-'))
  const requests=[],replies=[],calls=[]
  const app=createApp({DATA_DIR:dir,BASE_URL:'http://127.0.0.1:19899',OPENROUTER_API_KEY:'synthetic',DEFAULT_MODEL:'model/example'},{
    async complete({tools,onUsage}){
      requests.push(tools.map(t=>t.function.name))
      const reply=replies.shift()
      assert(reply,'unexpected inference')
      onUsage(0.001)
      return reply
    },
    publicFetch:async(target,{body})=>{
      const {id,method}=JSON.parse(body)
      assert.equal(target,url)
      calls.push(method)
      if(!id)return new Response(null,{status:202})
      const result=method==='initialize'?{protocolVersion:'2025-11-25',capabilities:{tools:{}}}:method==='tools/list'?
        {tools:[{name:'read_index',inputSchema:{type:'object',properties:{}}}]}:{content:[{type:'text',text:'verified index'}]}
      return Response.json({jsonrpc:'2.0',id,result})
    }
  })
  t.after(()=>{app.server.close();app.store.db.close();rmSync(dir,{recursive:true,force:true})})
  const uid='u',bot='assistant'
  app.store.run('INSERT INTO accounts (id,name) VALUES (?,?)',uid,uid)
  app.store.run('INSERT INTO bots VALUES (?,?,?,?,?)',uid,bot,'همراه',bot,'')
  const last=()=>app.agent.history(uid,bot).at(-1)
  const chat=async input=>{await app.agent.start(uid,bot,input).task;return last()}
  const tool=(name,args)=>({role:'assistant',content:null,tool_calls:[{id:'tc-'+randomUUID(),type:'function',function:{name,arguments:JSON.stringify(args)}}]})
  return {app,uid,bot,chat,last,requests,replies,calls,tool}
}
test('real agent fast path including active parent, no job / approval / inference',async t=>{
  const {app,uid,bot,chat,requests}=fixture(t)
  for(const input of [question,'/agy status','به '+appName+' دسترسی داری؟']){
    const row=await chat(input)
    assert.equal(row.status,'done')
    assert.ok(row.codingAccess||row.connection)
  }
  const parent=randomUUID()
  app.store.run("INSERT INTO turns (id,uid,bot,input,created,status) VALUES (?,?,?,?,?,'running')",parent,uid,bot,'other task',Date.now())
  const id=app.agent.reply(uid,bot,question,parent)
  const reply=()=>app.store.get('select output,status from turns where id=?',id)
  for(let n=0;n<50&&reply().status==='replying';n++)await new Promise(r=>setTimeout(r,5))
  assert.equal(reply().status,'done')
  assert.match(reply().output,/Antigravity/)
  assert.equal(app.store.get('select status from turns where id=?',parent).status,'running')
  assert.equal(app.store.get('select count(*) as n from coding_jobs').n,0)
  assert.equal(requests.length,0)
})
test('new remote is discoverable in chat, approval shows true destination, and only selected tool runs after consent',async t=>{
  const {app,uid,chat,last,requests,replies,calls,tool}=fixture(t)
  const server=await app.mcp.addPublic(uid,url,['read_index'])
  replies.push(tool('connected_service',{server:server.id,tool:'read_index',params:'{}'}))
  const row=await chat('فهرست '+appName+' رو ببین')
  assert.ok(requests[0].includes('connected_service'))
  assert.equal(row.approval?.details.server,url)
  assert.equal(calls.includes('tools/call'),false)
  replies.push({role:'assistant',content:'فهرست برگشت.'},{role:'assistant',content:'فهرست برگشت.'})
  await app.agent.decide(uid,row.id,row.approval.nonce,true).task
  assert.equal(last().status,'done')
  assert.equal(calls.filter(c=>c==='tools/call').length,1)
})
test('empty retrieval leads to real discovery, not a blanket denial',async t=>{
  const {chat,replies,requests,tool}=fixture(t)
  replies.push(tool('tool_search',{query:appName}),tool('connection_status',{app:appName}),{role:'assistant',content:'از قسمت اتصال‌ها بررسی کن.'},{role:'assistant',content:'از قسمت اتصال‌ها بررسی کن.'})
  const row=await chat('بررسی کن کدام راه برای '+appName+' موجوده')
  assert.equal(row.status,'done')
  assert(requests[1].includes('connection_status'))
  assert(row.connection)
})
