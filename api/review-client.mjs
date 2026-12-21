import {createConnection} from 'node:net'
import {statSync} from 'node:fs'
import {z} from 'zod'
import {exactJSON} from './parallel-json.mjs'

const socket='/run/hamrah-agy/review.sock'
const response=z.strictObject({
  ok:z.literal(true),
  edits:z.array(z.strictObject({name:z.string().min(1),text:z.string().min(1)})).min(1).max(40),
  elapsedMs:z.int().nonnegative(),
  model:z.string().regex(/^[\w .-]{1,120}$/).optional(),
  usage:z.partialRecord(z.enum(['input_tokens','output_tokens','thinking_tokens','cache_read_tokens','total_tokens']),z.int().nonnegative()).optional()
})
export function installedReview(){
  if(statSync(socket,{throwIfNoEntry:false})?.isSocket())return reviewClient
}

// This private, one-shot socket has no login, model, command or path options.
// Half close: the worker reads to EOF before writing its single JSON reply.
async function reviewClient({goal,files},signal){
  const data=Buffer.from(JSON.stringify({goal,files}))
  if(data.length>78000)throw Error('Request too large')
  const deadline=AbortSignal.any([signal,AbortSignal.timeout(315000)])
  deadline.throwIfAborted()
  const stream=createConnection({path:socket,signal:deadline,allowHalfOpen:true})
  const parts=[]
  let bytes=0
  try{
    stream.end(data)
    for await(const part of stream){
      if((bytes+=part.length)>90000)throw Error('Reply too large')
      parts.push(part)
    }
    return response.parse(exactJSON(Buffer.concat(parts).toString('utf8')))
  }finally{stream.destroy()}
}
