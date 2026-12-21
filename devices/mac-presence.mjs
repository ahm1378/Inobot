import {setTimeout as delay} from 'node:timers/promises'
import {post} from './client.mjs'
import {probe} from './mac-discovery.mjs'

const validName=/^[a-zA-Z0-9][a-zA-Z0-9+._-]*(?: [a-zA-Z0-9][a-zA-Z0-9+._-]*){0,4}$/
const flag=/^-{0,2}[a-z0-9][a-z0-9_.-]{0,40}$/i
// The local user controls --help access. Remote requests cannot supply any
// additional command, flags, directories, input, or environment variables.
export function makeInspector(helpFor=[],discover=probe){
  const approved=new Set(helpFor.map(n=>n.toLowerCase()))
  const learned=new Map()
  return async request=>{
    const {id,name,learn}=request||{}
    if(!/^[a-f\d-]{36}$/i.test(id)||typeof name!=='string'||name.length>60||name.includes('..')||
       !validName.test(name)||typeof learn!=='boolean'||Object.keys(request).length!==3)throw Error('Invalid app query')
    const key=name.toLowerCase()
    const auth=['antigravity','agy','antigravity cli'].includes(key)
    const result=await discover(name)
    const out={id,state:result.state}
    if(result.kind)out.kind=result.kind
    if(result.version)out.version=result.version
    if(!learn||auth||result.state!=='installed')return out
    const saved=learned.get(key)
    if(saved&&saved.kind===out.kind&&saved.metadata===out.version&&Date.now()-saved.at<900000)
      return {...out,...saved.report,learned:true,cached:true}
    const mayRun=result.kind==='app'||approved.has(key)
    const scanned=await discover(name,{help:mayRun,readManual:result.kind==='cli'})
    if(!mayRun&&scanned.manual!==true)return out
    if((!scanned.versionVerified&&scanned.version!==result.version)||scanned.kind!==result.kind||scanned.state!=='installed')return out
    const list=result.kind==='app'?(scanned.help||'').match(/open-documents|open-links|AppleScript/g):scanned.commands
    const commands=(list||[]).filter(n=>flag.test(n)).slice(0,24)
    const report={commands}
    if(scanned.manual===true)report.manual=true
    if(mayRun&&scanned.versionVerified&&scanned.version){
      report.version=scanned.version
      report.versionVerified=true
    }
    if(!commands.length&&!report.versionVerified)return out
    report.usages=(scanned.usages||[]).filter(row=>commands.includes(row.flag)&&/^[ -~]{1,90}$/.test(row.summary))
      .slice(0,5).map(({flag,summary})=>({flag,summary}))
    if(learned.size>=64)learned.delete(learned.keys().next().value)
    learned.set(key,{at:Date.now(),metadata:out.version,kind:out.kind,report})
    return {...out,...report,learned:true,cached:false}
  }
}
export async function maintainPresence(cfg){
  const inspect=makeInspector(cfg.helpFor)
  let reply
  for(;;){
    try{
      const data=await post(cfg.server,'coding/presence',reply?{reply}:{},cfg.token,28000)
      reply=undefined
      if(data?.probe)reply=await inspect(data.probe).catch(()=>({id:data.probe.id,state:'unknown'}))
    }catch(error){
      reply=undefined
      if(error.status===401||error.status===403)return
      await delay(3500)
    }
  }
}
