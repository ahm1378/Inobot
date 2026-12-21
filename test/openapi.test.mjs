import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {Resolver} from 'node:dns/promises'
import https from 'node:https'
import {Readable} from 'node:stream'
import {EventEmitter} from 'node:events'
import {createOpenApi} from '../api/openapi.mjs'
import {openStore} from '../api/store.mjs'

const origin='https://data.example.org',url=origin+'/openapi.json'
const parameter=(name,type='string')=>({name,in:'query',schema:{type}})
const get={
  operationId:'getItem',summary:'Item details',
  parameters:[{...parameter('id'),in:'path',required:true},parameter('query'),parameter('active','boolean'),
    {$ref:'#/components/parameters/count'},{...parameter('language'),schema:{type:'string',enum:['en','fa']}}]
}
const spec=()=>({openapi:'3.1.0',servers:[{url:'/api'}],paths:{
  '/items/{id}':{get:structuredClone(get)},'/list':{get:{operationId:'list'}},
},components:{
  parameters:{count:{name:'count',in:'query',schema:{$ref:'#/components/schemas/Count'}}},
  schemas:{Count:{type:'integer',minimum:1,maximum:10,description:'never include this prose',example:8}}
}})
const data=(value,type='application/json')=>({headers:{'content-type':type},body:Buffer.from(typeof value==='string'?value:JSON.stringify(value))})
const req=(server,args={id:'x'})=>({server,tool:'getItem',arguments:args})
function setup(t){
  const dir=mkdtempSync(join(tmpdir(),'openapi-'))
  const store=openStore(dir,{})
  t.after(()=>{store.db.close();rmSync(dir,{recursive:true,force:true})})
  const mock={calls:[],spec:spec(),result:{value:42}}
  const env={BASE_URL:'https://chat.example.org',MCP_SERVERS:JSON.stringify({configured:{url:'https://office.example.org/mcp'}})}
  const asset=async (target,kind,signal)=>{
    mock.calls.push(target)
    assert.equal(kind,'document')
    assert.ok(signal instanceof AbortSignal)
    return await mock.override?.(target)??data(target===url?mock.spec:mock.result)
  }
  const create=(options={})=>createOpenApi(store,{env,asset,...options})
  return {store,mock,create,api:create()}
}
async function connect(api){
  const preview=await api.preview('a',url)
  assert.deepEqual(preview.tools.map(t=>t.tool),['getItem','list'])
  return api.addPublic('a',preview.url,['getItem'])
}

test('discovery and explicit encrypted selection expose only the chosen schema to its user',async t=>{
  const {api,mock,store,create}=setup(t)
  const {id}=await connect(api)
  assert.match(id,/^rest-[\w-]{1,35}$/)
  assert.deepEqual(mock.calls,[url,url])
  assert.ok(!store.get('SELECT data FROM vault WHERE uid=?','a').data.includes(url))
  const reboot=create()
  const [info]=reboot.list('a')
  assert.equal(info.id,id)
  assert.equal(info.publicUrl,url)
  assert.ok(info.connected&&info.version)
  assert.deepEqual(info.tools,['getItem'])
  const [item]=reboot.describe('a')
  assert.deepEqual(Object.keys(item).sort(),['description','inputSchema','server','tool'])
  assert.deepEqual(item.inputSchema.properties.count,{type:'integer',minimum:1,maximum:10})
  assert.deepEqual(reboot.describe('b'),[])
  await assert.rejects(reboot.call('b',req(id)),{status:403})
  await assert.rejects(reboot.call('a',{...req(id),tool:'list'}),{status:403})
  assert.throws(()=>reboot.disconnect('b',id),{status:403})
  const result=await reboot.call('a',req(id,{id:'book',active:false,count:2,language:'fa',query:'a & b'}))
  assert.deepEqual(result,{text:'{"value":42}',truncated:false})
  assert.deepEqual(mock.calls,[url,url,origin+'/api/items/book?active=false&count=2&language=fa&query=a+%26+b'])
  reboot.disconnect('a',id)
  assert.deepEqual(api.list('a'),[])
  await assert.rejects(api.call('a',req(id)),{status:403})
})

test('links stay on one origin, one hop, no scripts or implicit probing',async t=>{
  const {api,mock}=setup(t)
  const docs=origin+'/docs'
  mock.override=target=>target===docs?data('<script src="/other"></script><a href="https://else.example.org/openapi.json">other</a><link rel="service-desc" href="/openapi.json">','text/html'):null
  const p=await api.preview('a',docs)
  assert.equal(p.url,url)
  assert.deepEqual(mock.calls,[docs,url])
  mock.override=()=>data('<a href="/openapi.json">Docs</a>','text/html')
  await assert.rejects(api.preview('a',docs))
  assert.deepEqual(mock.calls,[docs,url,docs,url])
})

test('skip foreign, authenticated, unsafe and unsupported operations; ignore external references',async t=>{
  const {api,mock}=setup(t)
  mock.spec.security=[{auth:[]}]
  const valid={security:[],operationId:'publicList'}
  mock.spec.paths={
    '/list':{get:valid},'/private':{get:{}},'/write':{post:valid},'/logout':{get:valid},
    '/body':{get:{...valid,requestBody:{}}},'/unbound/{name}':{get:valid},
    '/spoof':{get:{...valid,servers:[{url:'https://other.example.org'}]}},
    '/params':{get:{...valid,parameters:[{$ref:'https://other.example.org/spec.json'}]}},
    '/cookie':{get:{...valid,parameters:[{...parameter('q'),in:'cookie'}]}},
    '/header':{get:{...valid,parameters:[{...parameter('q'),in:'header'}]}},
    '/secrets':{get:{...valid,parameters:[parameter('apiKey')]}},
    '/bad':{get:{...valid,parameters:[parameter('__proto__')]}},
    '/duplicate':{get:{...valid,parameters:[parameter('q'),parameter('q')]}},
    '/bad/../else':{get:valid},'//other.example.org':{get:valid},'/%2f':{get:valid},
  }
  assert.deepEqual((await api.preview('a',url)).tools.map(t=>t.tool),['publicList'])
  assert.deepEqual(mock.calls,[url])
  mock.spec.servers=[{url:origin+'@example.org/api'}]
  await assert.rejects(api.preview('a',url))
})

test('malformed URLs and arguments never reach the network',async t=>{
  const {api,mock}=setup(t)
  for(const raw of ['http://data.example.org','https://user:pass@data.example.org','https://127.0.0.1/spec',
    'https://app.inobot.example/spec','https://chat.example.org','https://office.example.org/openapi.json',
    origin+'/token/x',origin+'/logout',url+'?key=x',url+'#private',origin+'/../doc',origin+'/%2E%2E/a'])
    await assert.rejects(api.preview('a',raw))
  assert.deepEqual(mock.calls,[])
  const {id}=await connect(api)
  for(const args of [null,{},[],{id:'foo',unknown:1},{id:'x',query:'Bearer private'},
    {id:'x',count:0},{id:'x',count:11},{id:'x',count:2.5},{id:'x',language:'de'},
    {id:'x',active:1},{id:'x',query:'x'.repeat(513)},{id:'x',query:'https://example.org'},
    {id:'..'},{id:'%2e'},{id:'x/y'},{id:'x?admin=1'},{id:'//else.example.org'},{id:'x#y'}]){
    await assert.rejects(api.call('a',req(id,args)),{status:400})
  }
  assert.equal(mock.calls.length,2)
})

test('selection pins the previewed method and schema, rejects changed targets and revoked responses',async t=>{
  const {api,mock}=setup(t)
  await api.preview('a',url)
  await assert.rejects(api.addPublic('b',url,['getItem']),{status:409})
  for(const names of [[],['list','list'],['hidden']])await assert.rejects(api.addPublic('a',url,names))
  mock.spec.servers=[{url:'/changed'}]
  await assert.rejects(api.addPublic('a',url,['getItem']),{status:409})
  assert.equal(api.list('a').length,0)
  const {id}=await connect(api)
  mock.override=()=>{api.disconnect('a',id);return data({value:'private'})}
  await assert.rejects(api.call('a',req(id)),{status:409})
})

test('redirects, unbounded payloads and invalid JSON are rejected; output stays small',async t=>{
  const {api,mock}=setup(t)
  for(const response of [{location:url},data('x'.repeat(2300001)),data('not-json'),data('[]'),data({openapi:'2.0',paths:{}})]){
    mock.override=()=>response
    await assert.rejects(api.preview('a',url))
  }
  mock.override=null
  const {id}=await connect(api)
  mock.result={value:'x'.repeat(8200)}
  const result=await api.call('a',req(id))
  assert.ok(result.truncated)
  assert.equal(result.text.length,8000)
  mock.override=()=>({location:origin+'/other'})
  await assert.rejects(api.call('a',req(id)))
})

test('anonymous GET pins public DNS on every request and never sends cookies or authorization',async t=>{
  const {create}=setup(t)
  const api=create({asset:undefined})
  let mixed=false,lookups=0,calls=0
  t.mock.method(Resolver.prototype,'resolve4',async host=>{
    assert.equal(host,'data.example.org.')
    lookups++
    return mixed?['8.8.8.8','127.0.0.1']:['8.8.8.8']
  })
  t.mock.method(Resolver.prototype,'resolve6',async()=>[])
  t.mock.method(https,'get',(opts,send)=>{
    calls++
    assert.equal(opts.agent,false)
    assert.equal(opts.servername,'data.example.org')
    assert.equal(opts.rejectUnauthorized,true)
    assert.equal(opts.port,443)
    assert.deepEqual(Object.keys(opts.headers).sort(),['Accept','Accept-Encoding','User-Agent'])
    opts.lookup(opts.hostname,{all:false},(err,ip,family)=>assert.deepEqual([err,ip,family],[null,'8.8.8.8',4]))
    const response=Readable.from([Buffer.from(JSON.stringify(calls<3?spec():{ok:true}))])
    response.statusCode=200
    response.headers={'content-type':'application/json','set-cookie':'session=ignore'}
    send(response)
    return new EventEmitter()
  })
  const {id}=await connect(api)
  assert.equal((await api.call('a',req(id))).text,'{"ok":true}')
  mixed=true
  await assert.rejects(api.call('a',req(id)))
  assert.equal(lookups,4)
  assert.equal(calls,3)
})

test('HTTP setup → chat shows the public destination → only an approved call reaches the selected API',async t=>{
  const {createApp}=await import('../api/server.mjs')
  const {request}=await import('node:http')
  const {once}=await import('node:events')
  const dir=mkdtempSync(join(tmpdir(),'openapi-chat-'))
  const base='http://127.0.0.1:19896'
  const calls=[],replies=[]
  const app=createApp({DATA_DIR:dir,BASE_URL:base,OPENROUTER_API_KEY:'synthetic',DEFAULT_MODEL:'model/example'},{
    async openApiAsset(target){
      calls.push(target)
      return data(target===url?spec():{value:42})
    },
    async complete({onUsage}){
      onUsage(0.001)
      return replies.shift()??{role:'assistant',content:'مقدار ۴۲ بود.'}
    },
  })
  t.after(async()=>{
    await new Promise(resolve=>app.server.close(resolve))
    app.store.db.close()
    rmSync(dir,{recursive:true,force:true})
  })
  app.server.listen(0,'127.0.0.1')
  await once(app.server,'listening')
  const uid=await app.store.register('localtest','synthetic-password',undefined,true)
  const headers={'content-type':'application/json',host:new URL(base).host,origin:base,cookie:'hamrah='+app.store.session(uid)}
  const post=(path,input)=>new Promise((resolve,reject)=>{
    const req=request({hostname:'127.0.0.1',port:app.server.address().port,path,headers,method:'POST'},async res=>{
      try{
        let text=''
        for await(const part of res)text+=part
        assert.equal(res.statusCode,200,text)
        resolve(JSON.parse(text))
      }catch(e){reject(e)}
    })
    req.on('error',reject)
    req.end(JSON.stringify(input))
  })
  await post('/api/openapi/preview',{url})
  const {id}=await post('/api/openapi/add',{url,tools:['getItem']})
  assert.equal(app.mcp.describe(uid)[0].server,id)
  const requestCall={server:id,tool:'getItem',params:'{"id":"book"}'}
  replies.push({role:'assistant',content:null,tool_calls:[{id:'one',type:'function',function:{name:'connected_service',arguments:JSON.stringify(requestCall)}}]})
  await app.agent.start(uid,'assistant','از سرویس داده اطلاعات کتاب رو بخون').task
  const turn=app.agent.history(uid,'assistant').at(-1)
  assert.equal(turn.approval?.details.server,url)
  assert.deepEqual(calls,[url,url])
  await app.agent.decide(uid,turn.id,turn.approval.nonce,true).task
  assert.deepEqual(calls,[url,url,origin+'/api/items/book'])
  assert.equal(app.agent.history(uid,'assistant').at(-1).status,'done')
  await post('/api/service',{id,disconnect:true})
  assert.equal(app.mcp.describe(uid).length,0)
})
