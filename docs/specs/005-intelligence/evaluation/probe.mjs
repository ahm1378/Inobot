// Diagnostic for the pre-change baseline. Run only on a trusted local checkout.
// No .env file, normal chat body, new local account/database per row, model replaced.
import { mkdtempSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { setTimeout as wait } from 'node:timers/promises'
import { resolve,join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createServer, Socket } from 'node:net'
const localFetch = globalThis.fetch
const deny = async () => { throw Error('diagnostic offline') }
globalThis.fetch = deny
const connect = Socket.prototype.connect
Socket.prototype.connect = function(...args) {
  const x = Array.isArray(args[0]) ? args[0][0] : args[0]
  if (!x || x.host !== '127.0.0.1') throw Error('only the local test client can connect')
  return connect.apply(this,args)
}
const src = p => import(pathToFileURL(resolve(p)).href)
const {createApp} = await src('api/server.mjs')
const {parseDeveloperIntent} = await src('api/dev/intents/parse.mjs')
const {connectionIntent} = await src('api/connections.mjs')
const {compareEvidence} = await src('api/adaptive.mjs')
const cases = readFileSync(new URL('diagnostics.jsonl',import.meta.url),'utf8').trim().split('\n').map(s=>JSON.parse(s))
const marker = 'این فقط پاسخ جایگزین مدل در آزمایش است.'
for (const {id,input} of cases) {
  const temp=mkdtempSync(join(tmpdir(),'inobot-intent-'))
  let app
  try {
    const findPort=createServer().listen(0,'127.0.0.1')
    await once(findPort,'listening')
    const port=findPort.address().port
    await new Promise(done=>findPort.close(done))
    const origin='http://127.0.0.1:'+port
    let cookie='',calls=0
    const req=async (path,body) => {
      const r=await localFetch(origin+path,{method:body?'POST':'GET',headers:{Origin:origin,Cookie:cookie,'Content-Type':'application/json'},body:body?JSON.stringify(body):undefined,redirect:'error',signal:AbortSignal.timeout(8000)})
      if(r.headers.has('set-cookie'))cookie=r.headers.get('set-cookie').split(';')[0]
      if (!r.ok) throw Error(path+' returned '+r.status)
      return r.json()
    }
    app=createApp({BASE_URL:origin,DATA_DIR:temp,DAILY_LIVE_NETWORK:'0',OPENROUTER_API_KEY:'mock'},{
      dailyLiveNetwork:false,fetch:deny,publicFetch:deny,managerFetch:deny,dailyPublicFetch:deny,dailyLiveFetch:deny,
      complete:async ({onUsage})=>{calls++;onUsage?.(0);return {content:marker}}
    })
    app.server.listen(port,'127.0.0.1')
    await once(app.server,'listening')
    await req('/api/register',{name:'probe',password:randomBytes(18).toString('hex')})
    const bot=(await req('/api/me')).bots[0].id
    const started=await req('/api/chat',{input,bot})
    let turn
    for(let i=0;i<60;i++){
      turn=(await req('/api/history?bot='+encodeURIComponent(bot))).turns.find(t=>t.id===started.id)
      if(turn && !['running','remote'].includes(turn.status))break
      await wait(20)
    }
    if(!turn)throw Error('missing turn')
    const x={id,modelCalls:calls,status:turn.status,meta:Object.keys(started).filter(k=>k!=='id'),domain:started.dailyDomain||null,
      sample:turn.output===marker?'[stub]':(turn.output||'').slice(0,136).replaceAll(/[\da-f]{8}-[\da-f-]{27,}/gi,'[id]')}
    if(['P07','P08','P10','P11'].includes(id))x.connection=connectionIntent(input)||null
    if(['P12','P13','P14'].includes(id))x.parserExecutable=parseDeveloperIntent({text:input}).executable
    console.log(JSON.stringify(x))
  } finally {
    if(app?.server.listening)await new Promise(done=>app.server.close(done))
    app?.store.db.close()
    rmSync(temp,{force:true,recursive:true})
  }
}
const rows=new Map([['a',{id:'line-1'}],['b',{id:'line-2'}]])
const cand=(a,b)=>({claims:[{text:'الف '+a,refs:['a']},{text:'ب '+b,refs:['b']}]})
// Isolate the set comparison using an injected numeric extractor for ASCII integers only.
for(const [id,a,b] of [['E01',10,20],['E02',20,10],['E03',10,30]]){
  const conflictDetected=compareEvidence([cand(10,20),cand(a,b)],rows,s=>s.match(/[0-9]+/g)||[],false)
  console.log(JSON.stringify({id,a,b,conflictDetected}))
}
