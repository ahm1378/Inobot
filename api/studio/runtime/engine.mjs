// The application logic runs as QuickJS bytecode in WebAssembly, never as Node
// modules. Each invocation sees only its own account's JSON and bundled sources.
import {Worker, isMainThread, parentPort, workerData} from 'node:worker_threads'
import {readdirSync, readFileSync} from 'node:fs'

const directory=new URL('.',import.meta.url)
const maxOutput=512*1024
const bad=()=>{throw Error('Invalid application result')}
const object=x=>x!==null&&typeof x==='object'&&!Array.isArray(x)
const text=(x,len=256)=>typeof x==='string'&&x.length<=len&&x.isWellFormed()&&!/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\p{Bidi_Control}]/u.test(x)
const primitive=x=>x===null||typeof x==='boolean'||Number.isFinite(x)||text(x,4096)
const label=x=>text(x)&&x.trim().length>0
const key=x=>text(x,64)&&/^[a-zA-Z][a-zA-Z0-9_-]*$/.test(x)&&!Object.hasOwn(Object.prototype,x)&&x!=='prototype'

function validate(result){
  if(!object(result)||!object(result.state)||!object(result.view))bad()
  const {metrics,tables}=result.view
  if(!Array.isArray(metrics)||metrics.length>32||!Array.isArray(tables)||tables.length>32)bad()
  for(const metric of metrics){
    if(!object(metric)||!label(metric.label)||!primitive(metric.value)||metric.unit!=null&&!text(metric.unit))bad()
  }
  const names=new Set()
  for(const table of tables){
    if(!object(table)||!key(table.key)||names.has(table.key)||!label(table.label)||
      !Array.isArray(table.columns)||!table.columns.length||table.columns.length>64||
      !Array.isArray(table.rows)||table.rows.length>3000)bad()
    names.add(table.key)
    const columns=new Set()
    for(const c of table.columns){
      if(!object(c)||!key(c.key)||!label(c.label)||columns.has(c.key))bad()
      columns.add(c.key)
    }
    for(const row of table.rows){
      if(!object(row)||Object.keys(row).length>80||
        !Object.entries(row).every(([k,v])=>key(k)&&primitive(v)))bad()
    }
  }
  // Reject deep data before serialization, including anywhere in state.
  function check(x,n){
    if(n>48)bad()
    if(typeof x==='number'&&!Number.isFinite(x))bad()
    if(x&&typeof x==='object')for(const [k,v] of Object.entries(x)){
      if(['__proto__','prototype','constructor'].includes(k))bad()
      check(v,n+1)
    }
  }
  check(result,0)
  return {state:result.state,view:{metrics,tables}}
}

function modules(){
  const files=new Map()
  let bytes=0
  for(const entry of readdirSync(directory,{withFileTypes:true})){
    if(!entry.isFile()||entry.name==='client.js'||!/^[a-zA-Z][a-zA-Z0-9_-]{0,62}\.js$/.test(entry.name))continue
    const src=readFileSync(new URL(entry.name,directory),'utf8')
    bytes+=Buffer.byteLength(src)
    if(bytes>300*1024||files.size>=16)bad()
    files.set(entry.name,src)
  }
  if(!files.has('logic.js'))bad()
  return files
}
const files=isMainThread?modules():null

export class ActionError extends Error {}
export async function execute(state,action,data){
  const payload=JSON.stringify([state,action,data])
  if(Buffer.byteLength(payload)>maxOutput)bad()
  const job=new Worker(new URL(import.meta.url),{workerData:{files,payload},env:{},execArgv:[],
    resourceLimits:{maxOldGenerationSizeMb:48,maxYoungGenerationSizeMb:12,stackSizeMb:3}})
  try{
    const reply=await new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>reject(Error('Application time limit')),2500)
      job.once('message',msg=>{clearTimeout(timer);resolve(msg)})
      job.once('error',()=>{clearTimeout(timer);reject(Error('Application worker failed'))})
      job.once('exit',()=>{clearTimeout(timer);reject(Error('Application stopped'))})
    })
    if(reply.error)throw new ActionError(reply.error)
    if(typeof reply.output!=='string'||Buffer.byteLength(reply.output)>maxOutput)bad()
    return validate(JSON.parse(reply.output))
  }finally{await job.terminate()}
}

async function evaluate({files,payload}){
  const {getQuickJS}=await import('quickjs-emscripten')
  const runtime=(await getQuickJS()).newRuntime()
  runtime.setMemoryLimit(20*1024*1024)
  runtime.setMaxStackSize(320*1024)
  const deadline=performance.now()+350
  let ticks=0
  runtime.setInterruptHandler(()=>++ticks>2000||performance.now()>deadline)
  runtime.setModuleLoader(name=>{
    if(!files.has(name))throw Error('Unknown application module')
    return files.get(name)
  },(_,name)=>{
    if(!name.startsWith('./')||!files.has(name.slice(2)))throw Error('Unknown application import')
    return name.slice(2)
  })
  const vm=runtime.newContext()
  try{
    // Use JSON.parse instead of a source object literal for every input.
    const src=`import {run} from './logic.js'
      const input=JSON.parse(${JSON.stringify(payload)})
      globalThis.out=JSON.stringify(run(...input),(_,value)=>{
        if(typeof value==='number'&&!Number.isFinite(value))throw Error('Invalid number')
        return value
      })`
    const evaluated=vm.evalCode(src,'entry.mjs',{type:'module'})
    if(evaluated.error){
      const error=evaluated.error.consume(h=>vm.dump(h))
      const reason=typeof error==='string'?error:error?.message
      if(text(reason,300)&&reason.trim()&&!/interrupted|out of memory|stack overflow/i.test(reason))
        return {error:reason}
      return {}
    }
    evaluated.value.dispose()
    return vm.getProp(vm.global,'out').consume(h=>vm.typeof(h)==='string'?{output:vm.getString(h)}:{})
  }finally{vm.dispose();runtime.dispose()}
}
if(!isMainThread&&workerData?.files instanceof Map)parentPort.postMessage(await evaluate(workerData))
