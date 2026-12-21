// One model-only invocation per private owner socket. No tool use, arbitrary
// options, sessions, shell commands, login messages or project directories.
import {mkdtemp,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {studioFormat,normalizeStudio} from '../deploy/agy-account/studio-format.mjs'
import {textInvocation,invoke} from './advisors.mjs'
const string={type:'string'}
const object=properties=>({type:'object',properties,required:Object.keys(properties),additionalProperties:false})
const schema=object({edits:{type:'array',minItems:1,items:object({name:string,text:string})}})
let cwd
try{
  const chunks=[]
  let size=0
  for await(const part of process.stdin){
    if((size+=part.length)>230000)throw Error()
    chunks.push(part)
  }
  const prompt=Buffer.concat(chunks).toString('utf8')
  if(!prompt.startsWith('Hamrah Studio v1. ')||prompt.length>98000||prompt.includes('\0'))throw Error()
  const format=studioFormat(prompt)
  const request=textInvocation('antigravity',format?.prompt||prompt)
  request.args.push('--json-schema',JSON.stringify(format?.schema||schema),'--model','gemini-4-neon-high')
  cwd=await mkdtemp(join(tmpdir(),'studio-'))
  const raw=await invoke(request,cwd,prompt.startsWith('Hamrah Studio v1. Repository ')?570000:275000)
  const events=raw.trim().split('\n').map(s=>JSON.parse(s))
  const last=events.pop()
  if(last.event!=='result'||last.result?.status!=='SUCCESS'||events.some(e=>!['init','step_update'].includes(e.event)||e.step_update?.step_type==='tool'||e.step_update?.tool_info||e.step_update?.subagent_info))throw Error()
  const {response,model,usage}=last.result
  if(typeof response!=='string'||!response.trim()||response.length>124000)throw Error()
  process.stdout.write(JSON.stringify({content:normalizeStudio(response,format),model,total:usage?.total_tokens}))
}catch{process.stdout.write('{"error":"unavailable"}')}
finally{if(cwd)await rm(cwd,{recursive:true,force:true})}
