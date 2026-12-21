import test from 'node:test'
import assert from 'node:assert/strict'
import {copyFileSync, existsSync, mkdtempSync, rmSync, symlinkSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join, resolve} from 'node:path'
import {createServer} from 'node:net'
import {once} from 'node:events'
import {fileURLToPath,pathToFileURL} from 'node:url'
import {randomUUID} from 'node:crypto'

// The embedded app has its own lockfile and dependencies, distinct from the host.
const source=fileURLToPath(new URL('../api/studio/runtime/',import.meta.url))
const deps=resolve(process.env.STUDIO_MODULES || join(source,'node_modules'))
const skip=existsSync(join(deps,'quickjs-emscripten/package.json'))?false:'Use npm ci in the studio runtime or set STUDIO_MODULES'
const spec={title:'Test',description:'Counter',actions:[
  {key:'add',label:'Add',fields:[{key:'amount',label:'Amount',type:'number',required:true,min:1,max:4}]},
  {key:'remove',label:'Remove',fields:[{key:'id',label:'Record',type:'select',required:true,ref:'entries'}]},
]}
const logic=`
import {total} from './math.js'
export function run(state,action,data) {
 if (typeof process!=='undefined'||typeof fetch!=='undefined'||typeof require!=='undefined') throw Error('unexpected host')
 state.entries??=[]
 if(action==='add'){
   state.entries.push({id:'m'+state.entries.length,amount:data.amount})
   if(data.amount===3)throw Error('rejected')
 }
 if(action==='remove')state.entries=state.entries.filter(x=>x.id!==data.id)
 if(action==='spin')for(;;){}
 if(action==='wrong')return {state}
 return {state,view:{metrics:[{label:'Total',value:total(state.entries)}],
   tables:[{key:'entries',label:'Entries',columns:[{key:'amount',label:'Amount'}],rows:state.entries}]}}
}
`
function setup(t){
  const dir=mkdtempSync(join(tmpdir(),'studio-test-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  symlinkSync(deps,join(dir,'node_modules'),'dir')
  for(const name of ['engine.mjs','server.mjs'])copyFileSync(join(source,name),join(dir,name))
  writeFileSync(join(dir,'app.json'),JSON.stringify(spec))
  writeFileSync(join(dir,'logic.js'),logic)
  writeFileSync(join(dir,'math.js'),'export const total=rows=>rows.reduce((n,r)=>n+r.amount,0)')
  return dir
}
test('isolated studio modules have bounded execution, reject bad results, and recover independently',{skip},async t=>{
  const dir=setup(t)
  const {execute}=await import(pathToFileURL(join(dir,'engine.mjs')))
  await assert.rejects(execute({},'spin',{}))
  await assert.rejects(execute({},'wrong',{}))
  await assert.rejects(execute({},'add',{amount:3}),/rejected/)
  const state={}
  const result=await execute(state,'add',{amount:2})
  assert.deepEqual(state,{})
  assert.equal(result.view.metrics[0].value,2)
  assert.equal((await execute({},null,{})).view.metrics[0].value,0)
})
test('studio API keeps state scoped, atomic, versioned and persistent across a restart',{skip},async t=>{
  const dir=setup(t)
  const {createApp}=await import(pathToFileURL(join(dir,'server.mjs')))
  const probe=createServer()
  probe.listen(0,'127.0.0.1')
  await once(probe,'listening')
  const port=probe.address().port
  const origin='http://127.0.0.1:'+port
  probe.close()
  await once(probe,'close')
  let server,base
  async function start(port){
    const env={DB_PATH:join(dir,'app.sqlite'),BASE_PATH:'/demo/',APP_ORIGIN:origin}
    server=createApp(env).server
    server.listen(port,'127.0.0.1')
    await once(server,'listening')
    base='http://127.0.0.1:'+server.address().port+'/demo/api/'
  }
  async function stop(){
    if(!server?.listening)return
    server.close()
    server.closeAllConnections()
    await once(server,'close')
  }
  t.after(stop)
  await start(port)
  function client(){
    let cookie='',workspace
    return async (op,body,status=200,from=origin)=>{
      if(body&&['save','delete-account','logout'].includes(op))body={workspace,...body}
      const res=await fetch(base+op,{method:body?'POST':'GET',headers:{connection:'close',cookie,origin:from,'content-type':'application/json'},body:body&&JSON.stringify(body)})
      const data=await res.json()
      if(op==='state')workspace=data.user?.id
      if(res.headers.get('set-cookie'))cookie=res.headers.get('set-cookie').split(';')[0]
      if(status)assert.equal(res.status,status,op+' '+data.error)
      return status?data:res.status
    }
  }
  const a=client(),b=client(),guest=client()
  const save=(amount,version=0)=>({version,action:'add',data:{amount}})
  assert.equal((await guest('state')).user,null)
  await guest('save',save(2),401)
  const password=randomUUID()
  await a('register',{name:'alice',password})
  await b('register',{name:'bravo',password})
  const first=(await a('state')).user.id
  await b('state')
  await b('save',{...save(2),workspace:first},409)
  await b('delete-account',{password,workspace:first},409)
  await b('logout',{workspace:first},409)
  await a('save',save(2),403,'https://example.test')
  await a('save',save(7),400)
  await a('save',save(3),400)
  assert.equal((await a('state')).version,0)
  const race=await Promise.all([a('save',save(2),0),a('save',save(2),0)])
  assert.deepEqual(race.sort(),[200,409])
  await a('save',save(2),409)
  assert.equal((await b('state')).view.metrics[0].value,0)
  const remove={version:1,action:'remove',data:{id:'m0'}}
  await b('save',{...remove,version:0},400)
  const current=await a('state')
  assert.equal(current.view.metrics[0].value,2)
  await stop()
  await start(port)
  assert.deepEqual(await a('state'),current)
  await a('save',remove)
  assert.equal((await a('state')).view.metrics[0].value,0)
  await a('delete-account',{password})
  assert.equal((await a('state')).user,null)
})
