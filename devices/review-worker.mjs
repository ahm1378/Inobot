import {reviewProject} from './antigravity-review.mjs'
import {invoke} from './advisors.mjs'
import {z} from 'zod'

// One independent software project per connection. Never accept a raw model,
// command, conversation, path on this host, or provider option from the app.
const schema=z.strictObject({goal:z.string().min(1).max(3500),files:z.record(z.string(),z.string())})
async function request(){
  const parts=[]
  let size=0
  for await(const part of process.stdin){
    size+=part.length
    if(size>78000)throw Error()
    parts.push(part)
  }
  return schema.parse(JSON.parse(Buffer.concat(parts).toString('utf8')))
}
async function run(spec,cwd,timeout){
  try{
    const out=await invoke(spec,cwd,timeout)
    // Diagnostics are categories only. No prompts, addresses, CLI logs, code
    // or authentication output are ever written to the system journal.
    const events=out.trim().split('\n').map(l=>JSON.parse(l))
    const result=events.at(-1)?.result
    const tool=events.some(({step_update:s})=>s&&(s.step_type==='tool'||s.tool_info||s.tool_name||s.subagent_info))
    const extra=events.some(e=>!['init','step_update','result'].includes(e.event))
    const category=result?.status!=='SUCCESS'?'incomplete':tool?'tool activity':extra?'extra events':
      result.num_turns!==undefined&&result.num_turns!==1?'multiple turns':'terminal result'
    console.error('review status',category,events.length,'events')
    return out
  }catch(e){
    console.error('review stopped',Number.isInteger(e.code)?e.code:'unavailable',e.killed?'timeout':'exit')
    throw e
  }
}
try{
  const {goal,files}=await request()
  const {files:proposal,model,usage,elapsedMs}=await reviewProject({goal,files,model:'gemini-4-neon-high'},run)
  const edits=Object.keys(proposal).filter(name=>files[name]!==proposal[name]).map(name=>({name,text:proposal[name]}))
  console.error('review accepted',elapsedMs,'ms')
  process.stdout.write(JSON.stringify({ok:true,edits,model,usage,elapsedMs})+'\n')
}catch{
  process.stdout.write('{"ok":false}\n')
}
