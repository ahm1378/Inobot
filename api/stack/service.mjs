import {randomBytes} from 'node:crypto'
import {request} from 'node:http'
import {connect} from 'node:net'
import {join} from 'node:path'
import {setTimeout as delay} from 'node:timers/promises'
import {gzipSync} from 'node:zlib'
import {fail} from '../store.mjs'
import {contents,hashFiles} from './compiler.mjs'

const nope=()=>fail(404,'این برنامه در دسترس نیست.')
const offline=()=>fail(503,'محیط اجرای برنامه پاسخ نداد. فایل‌های پروژه رو نگه داشتم.')
const uid32=/^[a-f0-9]{32}$/
function send(path,data,signal){
  return new Promise((resolve,reject)=>{
    const client=connect({path,signal}),chunks=[]
    let length=0
    client.setTimeout(95000,()=>client.destroy(Error('timeout')))
    client.once('connect',()=>{
      const frame=Buffer.alloc(4)
      frame.writeUInt32BE(data.length)
      client.write(frame)
      client.write(data)
    })
    client.on('data',part=>{
      if((length+=part.length)>600000)client.destroy(Error('oversize'))
      else chunks.push(part)
    })
    client.once('error',reject)
    client.once('end',()=>{
      try{resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')))}catch(e){reject(e)}
    })
    client.once('close',()=>reject(Error('closed')))
  })
}
async function rpc(path,job,signal){
  const payload=Buffer.from(JSON.stringify(job))
  for(let n=0;n<40;n++){
    signal?.throwIfAborted()
    const result=await send(join(path,'manage.sock'),payload,signal).catch(offline)
    if(result.busy){await delay(1500,undefined,{signal});continue}
    if(result.error==='unavailable')offline()
    return result
  }
  offline()
}
function siteHeaders(res){
  res.setHeader('X-Robots-Tag','noindex, nofollow, noarchive')
  res.setHeader('Cache-Control','private, no-store')
  res.setHeader('Permissions-Policy','camera=(), microphone=(), geolocation=(), display-capture=(), payment=()')
  res.setHeader('Referrer-Policy','no-referrer')
  res.setHeader('Content-Security-Policy',"default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; font-src 'self'; connect-src 'self'; frame-ancestors 'none'; object-src 'none'; form-action 'self'; base-uri 'none'")
}
export function createStack(store,{baseUrl,path,runner=rpc,external=fetch,namespace}){
  if(!path)return null
  const {db,get,run,all}=store
  const origin=new URL(baseUrl).origin
  const account=uid=>namespace||uid
  db.exec('CREATE TABLE IF NOT EXISTS stack_sites(uid TEXT NOT NULL,turn TEXT NOT NULL,id TEXT UNIQUE NOT NULL,build TEXT NOT NULL,title TEXT NOT NULL,live INTEGER NOT NULL,created INTEGER NOT NULL, PRIMARY KEY(uid,turn)) STRICT')
  const rowFor=(uid,turn)=>get('SELECT * FROM stack_sites WHERE uid=? AND turn=?',account(uid),turn)
  const url=id=>origin+'/a/'+id+'/'
  const slot=id=>join(path,id,'http.sock')
  function entry(uid,turn){
    const row=rowFor(uid,turn)
    return row?.live===1?{turn,url:url(row.id),title:row.title,hash:row.build}:null
  }
  const list=uid=>all('SELECT turn,id,title FROM stack_sites WHERE uid=? AND live=1 ORDER BY created DESC',account(uid))
    .map(row=>({turn:row.turn,url:url(row.id),title:row.title}))
  async function test(files,signal){
    const build=hashFiles(files)
    const result=await runner(path,{op:'test',id:randomBytes(16).toString('hex'),files,build},signal)
    if(typeof result.log!=='string'||result.log.length>18000||!Number.isInteger(result.tests))offline()
    if(result.ok&&(result.tests<24||!result.screenshot?.startsWith('/9j/')||result.screenshot.length>350000))offline()
    return {ok:result.ok===true,tests:result.tests,log:result.log,build,screenshot:result.screenshot}
  }
  async function stop(uid,turn){
    const row=rowFor(uid,turn)
    if(!row)return false
    run('UPDATE stack_sites SET live=0 WHERE id=?',row.id)
    const reply=await runner(path,{op:'stop',id:row.id})
    if(!reply.ok)offline()
    run('DELETE FROM stack_sites WHERE id=? AND live=0',row.id)
    return true
  }
  // Revocation disables the URL synchronously. A failed supervisor call can
  // then be retried after reconnect or process restart without reopening it.
  let draining=false
  async function cleanup(){
    if(namespace||draining)return
    draining=true
    try{
      for(const row of all('SELECT uid,turn FROM stack_sites WHERE live=0 LIMIT 8')){
        if(rowFor(row.uid,row.turn)?.live===0)await stop(row.uid,row.turn).catch(()=>{})
      }
    }finally{draining=false}
  }
  async function publish(uid,turn,files,hash,signal){
    if(hashFiles(files)!==hash)fail(409,'نسخهٔ برنامه تغییر کرده. اول باید دوباره آزمایشش کنم.')
    const owner=account(uid)
    const row=rowFor(uid,turn)
    const id=row?.id||randomBytes(16).toString('hex')
    if(row&&(row.build!==hash||row.live===0))nope()
    if(!row){
      const insert=run('INSERT INTO stack_sites SELECT ?,?,?,?,?,2,? WHERE (SELECT COUNT(*) FROM stack_sites WHERE uid=? AND live<>0)<4',
        owner,turn,id,hash,JSON.parse(files['app.json']).title,Date.now(),owner)
      if(!insert.changes)fail(409,'چهار برنامه در حال اجرا داری. اول انتشار یکی رو لغو کن.')
    }
    try{
      const answer=await runner(path,{op:'launch',id,build:hash,origin,files},signal)
      if(!answer.ok)offline()
      for(let n=0;n<30;n++){
        signal.throwIfAborted()
        if(!rowFor(uid,turn)?.live)nope()
        try{
          const ready=await new Promise((resolve,reject)=>{
            const r=request({socketPath:slot(id),path:'/a/'+id+'/health',timeout:1700,agent:false,signal},res=>{
              const chunks=[]
              res.on('data',c=>chunks.push(c)).on('end',()=>{try{resolve(JSON.parse(Buffer.concat(chunks).toString()).build===hash)}catch{resolve(false)}})
            })
            r.on('error',reject).on('timeout',()=>r.destroy(Error('timeout'))).end()
          })
          if(ready)break
        }catch{}
        if(n===29)offline()
        await delay(700,undefined,{signal})
      }
      const response=await external(url(id)+'health',{redirect:'error',cache:'no-store',signal:AbortSignal.any([signal,AbortSignal.timeout(18000)])})
      if(!response.ok||(await response.json()).build!==hash)offline()
      signal.throwIfAborted()
      if(!run('UPDATE stack_sites SET live=1 WHERE uid=? AND turn=? AND id=? AND live<>0',owner,turn,id).changes)nope()
      return entry(uid,turn)
    }catch{
      await stop(uid,turn).catch(()=>{})
      fail(502,'برنامه از بیرون تأیید نشد. لینک رو غیرفعال کردم و نسخهٔ آزموده‌شده رو نگه داشتم.')
    }
  }
  async function serve(req,res,pathname){
    const m=/^\/a\/([a-f0-9]{32})\/(health|client\.js|style\.css|font\.woff2|api\/(?:state|register|login|logout|save|delete|delete-account))?$/.exec(pathname)
    if(!m||!uid32.test(m[1]))nope()
    const id=m[1],route=m[2]||''
    const status=get('SELECT live FROM stack_sites WHERE id=?',id)?.live
    if(status!==1&&!(status===2&&route==='health'))nope()
    if(!['GET','POST'].includes(req.method))nope()
    const post=req.method==='POST',headers={host:new URL(origin).host}
    if(post){
      if(req.headers.origin!==origin||!/^application\/json(?:$|;)/i.test(req.headers['content-type']||'')||
         req.headers['sec-fetch-site']&&req.headers['sec-fetch-site']!=='same-origin')fail(403,'درخواست معتبر نیست.')
      headers.origin=origin
      headers['content-type']='application/json'
    }
    const token='ha_'+id+'='
    const cookies=(req.headers.cookie||'').split(/;\s*/).filter(c=>c.startsWith(token))
    if(cookies.length===1&&/^[\w-]{43}$/.test(cookies[0].slice(token.length)))headers.cookie=cookies[0]
    const bytes=[]
    let size=0
    if(post)for await(const chunk of req){
      if((size+=chunk.length)>24576)fail(413,'حجم درخواست زیاده.')
      bytes.push(chunk)
    }
    const result=await new Promise((resolve,reject)=>{
      const r=request({socketPath:slot(id),path:pathname,method:req.method,headers,agent:false,timeout:14000},response=>{
        const chunks=[]
        let n=0
        response.on('data',chunk=>{
          if((n+=chunk.length)>2*1024*1024)return response.destroy(Error('oversize'))
          chunks.push(chunk)
        }).on('end',()=>resolve({response,data:Buffer.concat(chunks)})).on('error',reject)
      })
      r.on('timeout',()=>r.destroy(Error('timeout'))).on('error',reject)
      r.end(post?Buffer.concat(bytes):undefined)
    }).catch(offline)
    const {response,data}=result
    siteHeaders(res)
    const expected=({'':'text/html','client.js':'text/javascript','style.css':'text/css','font.woff2':'font/woff2'})[route]||'application/json'
    res.setHeader('Content-Type',response.statusCode===200?expected+(expected==='font/woff2'?'':'; charset=utf-8'):'application/json')
    const set=response.headers['set-cookie']
    if(Array.isArray(set)&&set.length===1){
      const value=set[0].split(';',1)[0].slice(token.length)
      const canonical=token+value+'; Path=/a/'+id+'/; HttpOnly; SameSite=Strict; Max-Age='+(value?604800:0)+'; Secure'
      if((!value||/^[\w-]{43}$/.test(value))&&canonical===set[0])
        res.setHeader('Set-Cookie',canonical)
    }
    res.statusCode=response.statusCode
    res.end(data)
  }
  return {test,get:entry,publish,stop,list,serve,cleanup}
}

// A standalone archive of the exact source that passed the gate. No DB or environment.
export function archive(files,expected){
  if(hashFiles(files)!==expected)fail(409,'نسخهٔ ابزار ساخت تغییر کرده. نسخهٔ تازه بساز.')
  const blocks=[]
  const {kit,asset}=contents(files)
  for(const name of [...kit,...Object.keys(files)]){
    const b=Object.hasOwn(files,name)?Buffer.from(files[name]):asset(name)
    const h=Buffer.alloc(512)
    const oct=(offset,width,value)=>h.write(value.toString(8).padStart(width-1,'0')+'\0',offset,width,'ascii')
    h.write(name)
    oct(100,8,0o644);oct(108,8,0);oct(116,8,0);oct(124,12,b.length);oct(136,12,0)
    h.fill(32,148,156);h[156]=48
    h.write('ustar\0',257);h.write('00',263)
    h.write(h.reduce((sum,c)=>sum+c,0).toString(8).padStart(6,'0')+'\0 ',148)
    blocks.push(h,b,Buffer.alloc((512-b.length%512)%512))
  }
  return gzipSync(Buffer.concat([...blocks,Buffer.alloc(1024)]))
}
