import { createHash, randomBytes } from 'node:crypto'
import { fail, token } from './store.mjs'
import { oauthEndpoint, oauthTransport } from './public-mcp.mjs'

const key='public-mcp-login-v1'
const digest=value=>createHash('sha256').update(value).digest('base64url')
const unsupported=()=>fail(422,'روش ورود این سرویس در همراه پشتیبانی نمی‌شه. می‌تونی نسخهٔ وبش رو باز کنی.')
const expired=()=>fail(409,'این درخواست ورود معتبر نیست یا زمانش تموم شده. دوباره شروع کن.')
const denied=()=>fail(403,'دسترسی تأیید نشد. دوباره از صفحهٔ خود سرویس وارد شو.')
const simple=x=>typeof x==='string' && /^[\x21-\x7e]{1,2048}$/.test(x)
const opaque=x=>typeof x==='string' && /^[\x21-\x7e]{1,8192}$/.test(x)
const record=x=>x!==null&&typeof x==='object'&&!Array.isArray(x)
const metadataPath='/api/connections/oauth/client.json'
const callbackPath='/api/connections/oauth/callback'
const ttl=10*60*1000

// Only fixed JSON protocol requests are permitted. Browser redirects are for
// the user to follow. Metadata, registration and token requests never do.
function requests(fetch, reserved) {
  const signal=AbortSignal.timeout(20000)
  return async function request(target, data, form=false, optional=false) {
    const url=oauthEndpoint(target)
    if(reserved.has(new URL(url).hostname))unsupported()
    const headers={Accept:'application/json'}
    if(data)headers['Content-Type']=form?'application/x-www-form-urlencoded':'application/json'
    let r
    try {
      signal.throwIfAborted()
      r=await (fetch||oauthTransport())(url,{
        method:data?'POST':'GET',headers,signal,redirect:'error',credentials:'omit',
        body:data?(form?new URLSearchParams(data).toString():JSON.stringify(data)):undefined,
      })
      if(optional&&[404,405].includes(r.status))return
      if(![200,201].includes(r.status)){
        if(form)denied()
        unsupported()
      }
      if(!/^application\/(?:[\w.+-]+\+)?json(?:;|$)/i.test(r.headers.get('content-type')||''))unsupported()
      const chunks=[]
      let size=0
      for await(const chunk of r.body){
        if((size+=chunk.byteLength)>131072)unsupported()
        chunks.push(chunk)
      }
      const result=JSON.parse(Buffer.concat(chunks).toString('utf8'))
      if(!record(result))unsupported()
      return result
    } catch(e) {
      if(e.public)throw e
      fail(502,'بررسی ورود سرویس کامل نشد. دوباره امتحان کن.')
    } finally {
      if(r&&!r.bodyUsed)await r.body?.cancel().catch(()=>{})
    }
  }
}

async function discovery(request, url, challenge){
  const resource=new URL(url)
  const hint=challenge.match(/\bresource_metadata\s*=\s*"([^"]+)"/i)?.[1]
  const root=resource.origin+'/.well-known/oauth-protected-resource'
  const candidates=hint?[hint]:[root+(resource.pathname==='/'?'':resource.pathname),root]
  let info
  for(const candidate of new Set(candidates)){
    if(new URL(oauthEndpoint(candidate)).origin!==resource.origin)unsupported()
    info=await request(candidate,null,false,true)
    if(info)break
  }
  if(!info||!Array.isArray(info.authorization_servers)||!info.authorization_servers.length)unsupported()
  const canonical=new URL(oauthEndpoint(info.resource))
  if(canonical.origin!==resource.origin || (canonical.pathname!=='/' &&
    canonical.pathname.replace(/\/$/,'')!==resource.pathname.replace(/\/$/,'')))unsupported()
  const issuer=info.authorization_servers[0]
  const auth=new URL(oauthEndpoint(issuer))
  const prefix=auth.origin, path=auth.pathname.replace(/\/$/,'')
  const locations=[prefix+'/.well-known/oauth-authorization-server'+path,
    prefix+'/.well-known/openid-configuration'+path,prefix+path+'/.well-known/openid-configuration']
  let meta
  for(const endpoint of new Set(locations)){
    meta=await request(endpoint,null,false,true)
    if(meta)break
  }
  if(!meta || meta.issuer!==issuer || !Array.isArray(meta.code_challenge_methods_supported)||
    !meta.code_challenge_methods_supported.includes('S256') ||
    (meta.response_types_supported!==undefined && (!Array.isArray(meta.response_types_supported)||
      !meta.response_types_supported.includes('code'))))unsupported()
  function endpoint(raw){
    const value=oauthEndpoint(raw)
    if(new URL(value).origin!==auth.origin)unsupported()
    return value
  }
  if(info.scopes_supported!==undefined&&(!Array.isArray(info.scopes_supported)||
    info.scopes_supported.some(s=>!simple(s))))unsupported()
  const scope=challenge.match(/\bscope\s*=\s*"([^"]+)"/i)?.[1] ||
    (Array.isArray(info.scopes_supported)?info.scopes_supported.join(' '):'')
  if(scope.length>1024 || /[^\x20-\x21\x23-\x5b\x5d-\x7e]/.test(scope))unsupported()
  return {
    issuer,scope,requiresIssuer:meta.authorization_response_iss_parameter_supported===true,
    authorize:endpoint(meta.authorization_endpoint),tokenEndpoint:endpoint(meta.token_endpoint),
    registration:meta.client_id_metadata_document_supported===true?null:endpoint(meta.registration_endpoint),
    refresh:Array.isArray(meta.grant_types_supported)&&meta.grant_types_supported.includes('refresh_token'),
  }
}

async function redeem(request,binding,params,previous) {
  const {url,tokenEndpoint,clientId,clientSecret}=binding
  const body={...params,client_id:clientId,resource:url}
  if(clientSecret)body.client_secret=clientSecret
  const result=await request(tokenEndpoint,body,true)
  if(typeof result.token_type!=='string'||result.token_type.toLowerCase()!=='bearer' ||
     !opaque(result.access_token)||!/^[a-zA-Z0-9._~+\/-]+=*$/.test(result.access_token))denied()
  const seconds=Number(result.expires_in??3600)
  const refresh=result.refresh_token??previous
  if(!Number.isSafeInteger(seconds)||seconds<=0 || (refresh!==undefined&&!opaque(refresh)))denied()
  return {url,tokenEndpoint,clientId,clientSecret,access:result.access_token,refresh,
    expires:Date.now()+Math.min(seconds,31536000)*1000}
}

// One outstanding login per account. The browser may have no desktop cookie.
// A separate one-use code returned only by the callback binds that browser to
// the signed-in desktop. PKCE and access/refresh tokens never leave the vault.
export function createOAuth(store,{baseUrl,oauthFetch,reserved}) {
  const write=(uid,row)=>store.put(uid,key,row)
  function read(uid){
    const item=store.read(uid,key)
    if(item&&Date.now()>=item.deadline){write(uid,null);return}
    return item
  }
  const request=()=>requests(oauthFetch,reserved)
  function metadata(){
    if(!baseUrl?.startsWith('https://')||new URL(baseUrl).origin!==baseUrl)unsupported()
    return {client_id:baseUrl+metadataPath,client_name:'Hamrah',client_uri:baseUrl,
      redirect_uris:[baseUrl+callbackPath],response_types:['code'],grant_types:['authorization_code','refresh_token'],
      token_endpoint_auth_method:'none'}
  }
  async function start(uid,server,challenge){
    const client=metadata(), fetch=request()
    const {url,id}=server
    const discoveryResult=await discovery(fetch,url,challenge)
    const {issuer,scope,requiresIssuer,authorize,tokenEndpoint,registration,refresh}=discoveryResult
    let {client_id:clientId}=client, clientSecret
    if(registration){
      const {client_id:unused,...spec}=client
      const registered=await fetch(registration,{...spec,grant_types:refresh?spec.grant_types:['authorization_code']})
      clientId=registered.client_id
      if(!simple(clientId))unsupported()
      if(registered.token_endpoint_auth_method==='client_secret_post'&&opaque(registered.client_secret))
        clientSecret=registered.client_secret
      else if(registered.token_endpoint_auth_method && registered.token_endpoint_auth_method!=='none')unsupported()
    }
    const verifier=token()
    const state=store.seal(key,{uid,nonce:token()}).toString('base64url')
    const deadline=Date.now()+ttl
    write(uid,{phase:'waiting',id,url,issuer,requiresIssuer,clientId,clientSecret,tokenEndpoint,verifier,state,deadline})
    const link=new URL(authorize)
    link.search=new URLSearchParams({response_type:'code',client_id:clientId,redirect_uri:baseUrl+callbackPath,
      resource:url,state,code_challenge:digest(verifier),code_challenge_method:'S256',...(scope?{scope}:{})})
    return {url,issuer,scope,authorizationUrl:link.href,expires:deadline}
  }
  function callback(q, user) {
    const state=q.get('state')
    if(!state||!/^[a-zA-Z0-9_-]{48,640}$/.test(state)||q.getAll('state').length!==1)expired()
    let uid
    try{uid=store.open(key,Buffer.from(state,'base64url')).uid}catch{expired()}
    if(user&&user!==uid)expired()
    const item=read(uid)
    if(item?.phase!=='waiting'||item.state!==state||Date.now()>=item.deadline)expired()
    write(uid,null)
    if(q.has('error')||q.getAll('code').length!==1||!opaque(q.get('code')) ||
       ((item.requiresIssuer||q.has('iss'))&&(q.getAll('iss').length!==1||q.get('iss')!==item.issuer)))denied()
    const pair=randomBytes(5).toString('hex').toUpperCase()
    write(uid,{...item,phase:'pair',code:q.get('code'),proof:digest(pair),tries:0})
    return 'کد زیر رو فقط در پنجرهٔ اتصال همراه برای '+new URL(item.url).hostname+' وارد کن. کد رو در چت نفرست.\n\n'+pair
  }
  async function finish(uid,server,pair,scan){
    const item=read(uid)
    if(item?.phase!=='pair'||item.url!==server.url||Date.now()>=item.deadline)expired()
    if(!/^[A-F0-9]{10}$/.test(pair)||digest(pair)!==item.proof){
      write(uid,++item.tries>=5?null:item)
      fail(400,'کد اتصال درست نیست.')
    }
    const pending={id:server.id,url:server.url,state:item.state,phase:'exchanging',deadline:item.deadline}
    write(uid,pending)
    try{
      const grant=await redeem(request(),item,{grant_type:'authorization_code',code:item.code,
        code_verifier:item.verifier,redirect_uri:baseUrl+callbackPath})
      if(read(uid)?.state!==item.state)expired()
      const tools=await scan(server,grant)
      if(read(uid)?.state!==item.state||Date.now()>=item.deadline)expired()
      write(uid,{...pending,phase:'staged',grant})
      return tools
    }catch(e){
      if(read(uid)?.state===item.state)write(uid,null)
      throw e
    }
  }
  function staged(uid,id){
    const item=read(uid)
    if(item?.phase==='staged' && item.id===id && Date.now()<item.deadline)return item
  }
  function clear(uid,id){if(read(uid)?.id===id)write(uid,null)}
  async function renew(grant){
    if(!grant.refresh)denied()
    return redeem(request(),grant,{grant_type:'refresh_token',refresh_token:grant.refresh},grant.refresh)
  }
  return {metadata,start,callback,finish,staged,clear,renew}
}
