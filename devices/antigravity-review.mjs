import {mkdtemp,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {isDeepStrictEqual} from 'node:util'
import {z} from 'zod'
import {codeSpec} from '../api/world-code.mjs'
import {exactJSON} from '../api/parallel-json.mjs'
import {invoke,textInvocation} from './advisors.mjs'
import {rules,sensitive} from './coding-contract.mjs'
import {reject,validText} from './protocol.mjs'

const patch=z.strictObject({edits:z.array(z.strictObject({name:z.string(),text:z.string().min(1)})).min(1).max(40)})
const schema=z.toJSONSchema(patch,{target:'draft-7'})
delete schema.$schema
const counters=['input_tokens','output_tokens','thinking_tokens','cache_read_tokens','total_tokens']
const invalid=()=>reject('پاسخ بررسی کد قابل تأیید نبود.',422)

// Accept exactly one completed headless turn. Only expose usage reported by
// the terminal event, never per-step estimates, session identifiers or logs.
function candidate(stdout,spec){
  const events=stdout.trim().split('\n').map(line=>JSON.parse(line))
  const last=events.pop()
  if(last?.event!=='result'||last.result?.status!=='SUCCESS')invalid()
  const result=last.result
  if(result.num_turns!==undefined&&result.num_turns!==1)invalid()
  const init=events[0]?.event==='init'?events.shift().init:undefined
  for(const event of events){
    const step=event.step_update
    if(event.event!=='step_update'||!step||step.step_type==='tool'||step.tool_info||step.tool_name||step.subagent_info)invalid()
  }
  const response=exactJSON(result.response)
  if(result.structured_output!==undefined&&!isDeepStrictEqual(result.structured_output,response))invalid()
  const {edits}=patch.parse(response)
  const files={...spec.files},seen=new Set()
  for(const {name,text} of edits){
    if(!spec.editable.includes(name)||seen.has(name)||!text.trim())invalid()
    files[name]=text
    seen.add(name)
  }
  if(isDeepStrictEqual(files,spec.files))invalid()
  const model=init?.model
  const usage=Object.fromEntries(counters.filter(k=>Number.isSafeInteger(result.usage?.[k])&&result.usage[k]>=0)
    .map(k=>[k,result.usage[k]]))
  return {files:codeSpec({files}).files,
    ...(validText(model,120)&&!sensitive(model)&&{model}),...(Object.keys(usage).length&&{usage})}
}

// One independent solution for an approved project. No session continuation,
// project directory access, user tests, diagnostics or past proposals.
export async function reviewProject({goal,files,model},run=invoke){
  if(!validText(goal,6000)||!goal.isWellFormed()||sensitive(goal))reject()
  if(model!==undefined&&(typeof model!=='string'||!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,99}$/.test(model)||sensitive(model)))reject()
  const spec=codeSpec({files})
  const source=Object.fromEntries(spec.editable.map(name=>[name,spec.files[name]]))
  const prompt='As an independent test engineer, implement the complete task using only the supplied source and standard library. '+
    'Consider edge cases privately. Never use private information, conversation history or any tools. '+rules+'\n\n'+
    JSON.stringify({goal,files:source})
  const job=textInvocation('antigravity',prompt)
  job.args.push('--json-schema',JSON.stringify(schema))
  if(model)job.args.push('--model',model)
  const cwd=await mkdtemp(join(tmpdir(),'hamrah-review-'))
  const start=performance.now()
  try{
    const stdout=await run(job,cwd,300_000)
    return {...candidate(stdout,spec),elapsedMs:Math.round(performance.now()-start)}
  }catch{
    // Child process errors can contain private stderr. Never echo or retry.
    invalid()
  }finally{
    await rm(cwd,{force:true,recursive:true})
  }
}
