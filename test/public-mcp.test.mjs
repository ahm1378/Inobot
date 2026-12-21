import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Resolver } from 'node:dns/promises'
import { EventEmitter } from 'node:events'
import https from 'node:https'
import { Readable } from 'node:stream'
import { createMcp } from '../api/mcp.mjs'
import { openStore } from '../api/store.mjs'

const url = 'https://tools.example.org/mcp'
const env = { MCP_SERVERS: JSON.stringify({ docs: { url: 'https://docs.example.org/mcp', tools: ['search'] } }) }
const schema = { type: 'object', properties: { query: { type: 'string', description: 'untrusted example' } }, required: ['query'] }
const search = { name: 'search', description: 'Find things', inputSchema: schema }
const initialize = { protocolVersion: '2025-11-25', capabilities: { tools: {} } }
const selection = id => ({ server: id, tool: 'search', arguments: { query: 'hello' } })

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'public-mcp-'))
  const store = openStore(dir, {})
  t.after(() => { store.db.close(); rmSync(dir, { recursive: true, force: true }) })
  const mock = { calls: [], tools: [search, { ...search, name:'write' }] }
  const publicFetch = async (target, options) => {
    const body = JSON.parse(options.body)
    mock.calls.push({ target, options, body })
    const response = await mock.override?.(body)
    if (response) return response
    if (body.method === 'notifications/initialized') return new Response(null, { status: 202 })
    const result = {
      initialize, 'tools/list': { tools: mock.tools }, 'tools/call': { content: [{ type: 'text', text: 'found' }] },
    }[body.method]
    return Response.json({ jsonrpc: '2.0', id: body.id, result })
  }
  const create = (override={}) => createMcp(store, { env, fetch: () => assert.fail('operator transport called'), publicFetch, ...override })
  return { store, mock, create, mcp: create() }
}

test('discovery is read-only, chosen tools are rediscovered, encrypted, scoped to one account and revocable', async t => {
  const { mcp, mock, create, store } = setup(t)
  const preview = await mcp.preview('a', url)
  assert.deepEqual(preview, {url, tools: [{tool:'search', description:'Find things'},{tool:'write', description:'Find things'}]})
  assert.deepEqual(mcp.describe('a'), [])
  assert.equal(mcp.list('a').length, 1)
  mock.tools = [search]
  await assert.rejects(mcp.addPublic('a', url, ['write']), { status: 409 })
  const added = await mcp.addPublic('a', url, ['search'])
  assert.deepEqual(added, {id: added.id, url, tools: ['search']})
  assert.ok(added.id.length <= 40)
  assert.equal(mock.calls.filter(c=>c.body.method==='tools/list').length, 3)
  assert.ok(!mock.calls.some(c=>c.body.method==='tools/call'))
  assert.ok(!Buffer.from(store.get('SELECT data FROM vault WHERE uid=?', 'a').data).includes(url))
  const reboot = create()
  const [spec] = reboot.describe('a')
  assert.equal(spec.server, added.id)
  assert.equal(spec.tool, 'search')
  assert.ok(!JSON.stringify(spec).includes('untrusted example'))
  assert.equal(reboot.list('a')[1].publicUrl, url)
  assert.equal(reboot.list('a')[1].connected, true)
  assert.ok(reboot.list('a')[1].version)
  assert.deepEqual(reboot.describe('b'), [])
  const req = selection(added.id)
  await assert.rejects(reboot.call('b',req), {status:403})
  await assert.rejects(reboot.call('a',{...req, tool:'write'}), {status:403})
  await assert.rejects(reboot.connect('a',added.id,'private'), {status:403})
  assert.throws(()=>reboot.disconnect('b',added.id), {status:403})
  for (const args of [{}, {query:7}, {query:'ok',extra:'bad'}]) {
    await assert.rejects(reboot.call('a',{...req,arguments:args}), {status:400})
  }
  assert.deepEqual(await reboot.call('a',req), {text:'found',truncated:false})
  assert.equal(mock.calls.filter(c=>c.body.method==='tools/call').length,1)
  for(const {options,target} of mock.calls) {
    assert.equal(target,url)
    assert.equal(options.headers.Authorization,undefined)
    assert.equal(options.headers.Cookie,undefined)
    assert.equal(options.redirect,'error')
  }
  reboot.disconnect('a',added.id)
  await assert.rejects(mcp.call('a',req), {status:403})
  assert.equal(mcp.list('a').length,1)
})

test('public endpoints never accept credentialed URLs, operator hosts, unsupported tools or implicit selections',async t=>{
  const {mcp,mock}=setup(t)
  for(const raw of ['http://example.org','https://user:pass@example.org','https://127.0.0.1/mcp',
    'https://localhost/mcp','https://box.local/mcp','https://app.inobot.example/mcp','https://docs.example.org/other',
    'https://example.org:8080/mcp',url+'?token=bad',url+'#x',url+'/token/private',url+'%3Fkey','file:///tmp/x']){
    await assert.rejects(mcp.preview('a',raw), {public:true})
    await assert.rejects(mcp.addPublic('a',raw,['search']), {public:true})
  }
  for(const names of [null,[],['*'],['search','search'],Array.from({length:9},(_,i)=>String(i))]) {
    await assert.rejects(mcp.addPublic('a',url,names),{status:400})
  }
  assert.equal(mock.calls.length,0)
  mock.tools=[{...search,name:'bogus',inputSchema:{type:'string'}},
    {...search,name:'__proto__'}, {...search,name:'bad',inputSchema:{type:'object',required:['missing']}}, search]
  assert.deepEqual((await mcp.preview('a',url)).tools,[{tool:'search',description:'Find things'}])
  mock.tools.push(search)
  await assert.rejects(mcp.preview('a',url), {status:502})
  mock.override=()=>new Response(null,{status:302,headers:{Location:'https://other.example.org/'}})
  await assert.rejects(mcp.preview('a',url),{status:502})
  assert.ok(mock.calls.every(c=>c.target===url))
})

test('public add and call honor in-flight disconnects and replacement without replay', async t=>{
  const {mcp,mock}=setup(t)
  const {id}=await mcp.addPublic('a',url,['search'])
  const prev=mcp.list('a')[1].version
  await mcp.addPublic('a',url,['search'])
  assert.notEqual(mcp.list('a')[1].version,prev)
  mock.override=async ({method})=>{if(method==='tools/list')mcp.disconnect('a',id)}
  await assert.rejects(mcp.addPublic('a',url,['write']),{status:409})
  assert.deepEqual(mcp.describe('a'),[])
  mock.override=null
  await mcp.addPublic('a',url,['search'])
  mock.override=async ({method})=>{if(method==='initialize')mcp.disconnect('a',id)}
  await assert.rejects(mcp.call('a',selection(id)),{status:409})
  assert.equal(mock.calls.filter(c=>c.body.method==='tools/call').length,0)
})

test('concurrent adds enforce the six-server limit and cannot shadow a configured service', async t=>{
  const {mcp,create}=setup(t)
  const results=await Promise.allSettled(Array.from({length:7},(_,i)=>mcp.addPublic('a',url+i,['search'])))
  assert.equal(results.filter(r=>r.status==='fulfilled').length,6)
  assert.equal(mcp.describe('a').length,6)
  const {id}=results.find(r=>r.status==='fulfilled').value
  const restricted=create({env:{MCP_SERVERS:JSON.stringify({[id]:{url:'https://internal.example.org/mcp',tools:['search']}})}})
  assert.equal(restricted.list('a').filter(s=>s.id===id).length,1)
  assert.equal(restricted.list('a').find(s=>s.id===id).connected,false)
  await assert.rejects(restricted.call('a',selection(id)),{status:403})
})

test('anonymous transport pins one public DNS address per session, rechecks new sessions and rejects mixed DNS',async t=>{
  const {create}=setup(t)
  const client=create({publicFetch:undefined})
  let mixed=false,lookups=0,requests=0
  t.mock.method(Resolver.prototype,'resolve4',async host=>{
    assert.equal(host,'tools.example.org.')
    lookups++
    return mixed?['8.8.8.8','127.0.0.1']:['8.8.8.8']
  })
  t.mock.method(Resolver.prototype,'resolve6',async()=>[])
  t.mock.method(https,'request',(options,send)=>{
    requests++
    assert.equal(options.hostname,'tools.example.org')
    assert.equal(options.servername,options.hostname)
    assert.equal(options.port,443)
    assert.equal(options.path,'/mcp')
    assert.equal(options.agent,false)
    assert.equal(options.rejectUnauthorized,true)
    options.lookup(options.hostname,{all:false},(err,ip,family)=>assert.deepEqual([err,ip,family],[null,'8.8.8.8',4]))
    const req=new EventEmitter()
    req.end=text=>{
      const {id,method}=JSON.parse(text)
      const result=method==='initialize'?initialize:{tools:[search]}
      const response=Readable.from([Buffer.from(JSON.stringify({id,jsonrpc:'2.0',result}))])
      response.statusCode=method==='notifications/initialized'?202:200
      response.headers={'content-type':'application/json'}
      send(response)
    }
    return req
  })
  const {id}=await client.addPublic('a',url,['search'])
  assert.equal(lookups,1)
  assert.equal(requests,3)
  mixed=true
  await assert.rejects(client.call('a',selection(id)),{status:400})
  assert.equal(lookups,2)
  assert.equal(requests,3)
})
