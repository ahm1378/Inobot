import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import http from 'node:http'
import { once } from 'node:events'
import { openStore } from '../api/store.mjs'
import { createMcp } from '../api/mcp.mjs'

const origin='https://hamrah.example.org'
const resource='https://tools.example.org/mcp'
const prm='https://tools.example.org/.well-known/oauth-protected-resource/mcp'
const issuer='https://accounts.example.org'
const redirect=origin+'/api/connections/oauth/callback'
const access='sample-access-value'
const refresh='sample-refresh-value'
const secret='sample-registration-secret'
const code='sample-authorization-code'
const pairFrom=text=>text.match(/\b[A-F0-9]{10}$/)?.[0]
const hash=x=>createHash('sha256').update(x).digest('base64url')
function fake() {
  const mock={
    requests:[],mcp:[],
    info:{resource,authorization_servers:[issuer],scopes_supported:['read','write']},
    meta:{issuer,code_challenge_methods_supported:['S256'],authorization_response_iss_parameter_supported:true,
      grant_types_supported:['authorization_code','refresh_token'],authorization_endpoint:issuer+'/authorize',
      registration_endpoint:issuer+'/register',token_endpoint:issuer+'/token'},
    challenge:'Bearer resource_metadata="'+prm+'", scope="read"',
    tokens:{access_token:access,refresh_token:refresh,token_type:'Bearer',expires_in:3600},
  }
  mock.oauthFetch=async(url,params)=>{
    mock.requests.push({url,...params})
    const response=await mock.intercept?.(url,params)
    if(response)return response
    if(url===prm)return Response.json(mock.info)
    if(url===issuer+'/.well-known/oauth-authorization-server')return Response.json(mock.meta)
    if(url===issuer+'/register')return Response.json({
      client_id:'hamrah-registered',client_secret:secret,token_endpoint_auth_method:'client_secret_post'
    },{status:201})
    if(url===issuer+'/token')return Response.json(mock.tokens)
    return new Response(null,{status:404})
  }
  mock.publicFetch=async(url,params)=>{
    const {id,method}=JSON.parse(params.body)
    mock.mcp.push({url,method,...params})
    if(!params.headers.Authorization)return new Response(null,{status:401,headers:{'WWW-Authenticate':mock.challenge}})
    if(method==='notifications/initialized')return new Response(null,{status:202})
    const result={
      initialize:{protocolVersion:'2025-11-25',capabilities:{tools:{}}},
      'tools/list':{tools:[{name:'read',description:'Read the report',inputSchema:{type:'object',properties:{}}}]},
      'tools/call':{content:[{type:'text',text:'found'}]},
    }[method]
    return Response.json({jsonrpc:'2.0',id,result})
  }
  return mock
}
function fixture(t) {
  const dir=mkdtempSync(join(tmpdir(),'oauth-mcp-'))
  const store=openStore(dir,{})
  t.after(()=>{store.db.close();rmSync(dir,{recursive:true,force:true})})
  const mock=fake()
  const reload=()=>createMcp(store,{env:{},baseUrl:origin,...mock})
  const mcp=reload()
  const begin=async()=>{
    const login=await mcp.oauthStart('a',resource)
    const request=new URL(login.authorizationUrl).searchParams
    const response=new URLSearchParams({code,state:request.get('state'),iss:issuer})
    return {login,request,response}
  }
  return {store,mcp,mock,begin,reload}
}

test('OAuth public registration → external callback → signed-in pairing → selected tools only, no credential output',async t=>{
  const {store,mcp,mock,begin,reload}=fixture(t)
  assert.deepEqual(await mcp.preview('a',resource),{url:resource,tools:[],oauth:true})
  assert.equal(mock.requests.length,0)
  const {login,request,response}=await begin()
  assert.equal(login.scope,'read')
  assert.equal(request.get('client_id'),'hamrah-registered')
  assert.equal(request.get('redirect_uri'),redirect)
  assert.equal(request.get('resource'),resource)
  assert.equal(request.get('code_challenge_method'),'S256')
  assert.deepEqual(JSON.parse(mock.requests.at(-1).body).redirect_uris,[redirect])
  assert.equal(mock.requests.filter(q=>q.url.endsWith('/token')).length,0)
  assert.throws(()=>mcp.oauthCallback(response,'b'),{status:409})
  const received=reload().oauthCallback(response)
  const pair=pairFrom(received)
  assert.ok(pair)
  assert.throws(()=>mcp.oauthCallback(response),{status:409})
  await assert.rejects(mcp.oauthFinish('b',resource,pair),{status:409})
  await assert.rejects(mcp.oauthFinish('a',resource+'2',pair),{status:409})
  await assert.rejects(mcp.oauthFinish('a',resource,'0000000000'===pair?'1111111111':'0000000000'),{status:400})
  const preview=await mcp.oauthFinish('a',resource,pair)
  await assert.rejects(mcp.oauthFinish('a',resource,pair),{status:409})
  const exchange=new URLSearchParams(mock.requests.at(-1).body)
  assert.equal(exchange.get('grant_type'),'authorization_code')
  assert.equal(hash(exchange.get('code_verifier')),request.get('code_challenge'))
  for(const [field,value] of Object.entries({resource,code,redirect_uri:redirect,client_secret:secret}))assert.equal(exchange.get(field),value)
  assert.equal(preview.tools[0].tool,'read')
  assert.deepEqual(mcp.describe('a'),[])
  assert.deepEqual(mcp.list('a'),[])
  const added=await mcp.addPublic('a',resource,['read'])
  const args={server:added.id,tool:'read',arguments:{}}
  assert.deepEqual(mcp.list('b'),[])
  await assert.rejects(mcp.call('b',args),{status:403})
  assert.ok(!mock.mcp.some(r=>JSON.parse(r.body).method==='tools/call'))
  const data=await reload().call('a',args)
  assert.equal(data.text,'found')
  for(const req of mock.requests){
    assert.equal(req.redirect,'error')
    assert.equal(req.credentials,'omit')
    assert.equal(req.headers.Authorization,undefined)
  }
  for(const req of mock.mcp){
    assert.equal(req.url,resource)
    if(req.headers.Authorization)assert.equal(req.headers.Authorization,'Bearer '+access)
  }
  for(const item of [access,refresh,secret,code,exchange.get('code_verifier')]){
    assert.ok(!JSON.stringify([mcp.list('a'),mcp.describe('a'),preview,added,login,received]).includes(item))
    assert.ok(!store.all('SELECT data FROM vault').some(row=>Buffer.from(row.data).includes(item)))
  }
  mcp.disconnect('a',added.id)
  await assert.rejects(mcp.call('a',args),{status:403})
  assert.ok(!store.get('SELECT 1 FROM vault WHERE uid=?','a'))
})

test('CIMD, standard metadata fallback and an OpenID issuer with a path',async t=>{
  const {mock,mcp}=fixture(t)
  mock.challenge='Bearer'
  const idp=issuer+'/v2'
  mock.info.authorization_servers=[idp]
  mock.meta.issuer=idp
  mock.meta.client_id_metadata_document_supported=true
  mock.intercept=async url=>{
    if(url===prm)return new Response(null,{status:404})
    if(url===prm.slice(0,-4))return Response.json(mock.info)
    if(url===idp+'/.well-known/openid-configuration')return Response.json(mock.meta)
  }
  const login=await mcp.oauthStart('a',resource)
  const doc=mcp.oauthMetadata()
  assert.equal(doc.client_id,origin+'/api/connections/oauth/client.json')
  assert.equal(new URL(login.authorizationUrl).searchParams.get('client_id'),doc.client_id)
  assert.equal(login.scope,'read write')
  assert.ok(mock.requests.every(r=>r.method==='GET'))
})

test('issuer mismatch, missing PKCE, SSRF, wrong resources and redirected metadata stop before registration',async t=>{
  for(const alter of [
    m=>m.info.resource='https://other.example.org/mcp',
    m=>m.challenge='Bearer resource_metadata="https://elsewhere.example.org/info"',
    m=>m.info.authorization_servers=['http://unsafe.example.org'],
    m=>m.info.authorization_servers=['https://127.0.0.1'],
    m=>m.meta.issuer='https://wrong.example.org',
    m=>delete m.meta.code_challenge_methods_supported,
    m=>m.meta.code_challenge_methods_supported=['plain'],
    m=>m.meta.authorization_endpoint='https://inobot.example/login',
    m=>m.meta.token_endpoint='https://other.example.org/token',
    m=>m.meta.registration_endpoint='https://user:pass@accounts.example.org/new',
    m=>m.intercept=()=>new Response(null,{status:302,headers:{location:issuer}}),
  ]){
    const {mock,begin}=fixture(t)
    alter(mock)
    await assert.rejects(begin,{public:true})
    assert.ok(!mock.requests.some(q=>q.method==='POST'))
  }
})

test('forged, expired, missing issuer, grant rejection and duplicate responses never reach token endpoint',async t=>{
  const {begin,mcp,mock}=fixture(t)
  for(const change of [q=>q.delete('iss'),q=>q.set('iss',issuer+'/unexpected'),q=>q.set('error','access_denied'),
    q=>q.append('state','another'),q=>q.set('state','invalid'),q=>q.append('code','second')]){
    const {response}=await begin()
    change(response)
    assert.throws(()=>mcp.oauthCallback(response),{public:true})
  }
  const {response}=await begin()
  const future=Date.now()+720000
  t.mock.method(Date,'now',()=>future)
  assert.throws(()=>mcp.oauthCallback(response),{status:409})
  assert.ok(!mock.requests.some(q=>q.url.endsWith('/token')))
})

test('rotated access is refreshed once across parallel requests, no automatic task replay',async t=>{
  const {begin,mcp,mock}=fixture(t)
  const {response}=await begin()
  const pair=pairFrom(mcp.oauthCallback(response))
  mock.tokens.expires_in=1
  await mcp.oauthFinish('a',resource,pair)
  const {id}=await mcp.addPublic('a',resource,['read'])
  mock.tokens.expires_in=3600
  mock.tokens.access_token='updated-access'
  const action={server:id,tool:'read',arguments:{}}
  await Promise.all([mcp.call('a',action),mcp.call('a',action)])
  const renew=mock.requests.filter(q=>q.body?.includes('grant_type=refresh_token'))
  assert.equal(renew.length,1)
  assert.equal(new URLSearchParams(renew[0].body).get('resource'),resource)
  const calls=mock.mcp.filter(r=>JSON.parse(r.body).method==='tools/call')
  assert.equal(calls.length,2)
  assert.ok(calls.every(r=>r.headers.Authorization==='Bearer updated-access'))
})

test('HTTP callback accepts an external browser, only the initiating signed-in account can complete',async t=>{
  const {createApp}=await import('../api/server.mjs')
  const dir=mkdtempSync(join(tmpdir(),'oauth-routes-'))
  const {publicFetch,oauthFetch}=fake()
  const app=createApp({BASE_URL:origin,DATA_DIR:dir},{publicFetch,oauthFetch})
  t.after(async()=>{await new Promise(r=>app.server.close(r));app.store.db.close();rmSync(dir,{recursive:true,force:true})})
  app.store.run("INSERT INTO accounts(id,name) VALUES ('a','a')")
  const cookie='__Host-hamrah='+app.store.session('a')
  app.server.listen(0,'127.0.0.1')
  await once(app.server,'listening')
  async function send(path,data,session=true){
    return new Promise((resolve,reject)=>{
      const req=http.request({hostname:'127.0.0.1',port:app.server.address().port,path:'/api/connections/oauth/'+path,
        method:data?'POST':'GET',headers:{host:new URL(origin).host,origin,'content-type':'application/json',...(session?{cookie}:{})}},async res=>{
        let body=''
        for await(const part of res)body+=part
        resolve({status:res.statusCode,body,headers:res.headers})
      })
      req.on('error',reject)
      req.end(data&&JSON.stringify(data))
    })
  }
  const meta=await send('client.json',null,false)
  assert.equal(meta.status,200)
  assert.equal(JSON.parse(meta.body).redirect_uris[0],redirect)
  const start=await send('start',{url:resource})
  assert.equal(start.status,200)
  const state=new URL(JSON.parse(start.body).authorizationUrl).searchParams.get('state')
  const callback=await send('callback?'+new URLSearchParams({state,code,iss:issuer}),null,false)
  assert.equal(callback.status,200)
  assert.equal(callback.headers['referrer-policy'],'no-referrer')
  assert.match(callback.headers['cache-control'],/no-store/)
  const pair=pairFrom(callback.body)
  assert.ok(pair)
  assert.equal((await send('finish',{url:resource,pair},false)).status,401)
  const finish=await send('finish',{url:resource,pair})
  assert.equal(finish.status,200)
  assert.equal(JSON.parse(finish.body).tools[0].tool,'read')
  assert.equal(app.mcp.list('a').length,0)
})
