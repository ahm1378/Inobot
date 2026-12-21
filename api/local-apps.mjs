import {randomUUID} from 'node:crypto'
import {z} from 'zod'
import {fail} from './store.mjs'

// A capability probe is a single product name, never a command, argument
// string, pathname, environment variable, URL, or file transfer.
const product=/^[a-zA-Z0-9][a-zA-Z0-9+._-]*(?: [a-zA-Z0-9][a-zA-Z0-9+._-]*){0,4}$/
export const validProduct=s=>typeof s==='string'&&s.length>=2&&s.length<=60&&product.test(s)&&!s.includes('..')
const result=z.strictObject({
  id:z.uuid(),state:z.enum(['ready','installed','signed_out','not_found','unknown']),
  kind:z.enum(['app','cli']).optional(),
  version:z.string().max(64).regex(/^[A-Za-z0-9.+() _-]+$/).optional(),
  versionVerified:z.boolean().optional(),manual:z.boolean().optional(),
  usages:z.array(z.strictObject({flag:z.string().regex(/^-{0,2}[a-z0-9][a-z0-9_.-]{0,40}$/i),summary:z.string().regex(/^[ -~]{1,90}$/)})).max(5).optional(),
  commands:z.array(z.string().regex(/^-{0,2}[a-z0-9][a-z0-9_.-]{0,40}$/i)).max(24).optional(),
  learned:z.boolean().optional(),cached:z.boolean().optional()
})
const poll=z.strictObject({reply:result.optional()})
export function createLocalApps(ctx,{now=Date.now,wait=16000,timeout=12500}={}){
  const workers=new Map()
  function owner(device){
    const row=ctx.store.get('SELECT owner,capabilities FROM paired_devices WHERE id=?',device)
    return row&&JSON.parse(row.capabilities).some(c=>c.startsWith('coding_'))?row.owner:null
  }
  function stop(device){
    const w=workers.get(device)
    if(!w)return
    w.waiting?.({probe:null})
    w.request?.finish({state:'unknown'})
    clearTimeout(w.expire)
    workers.delete(device)
  }
  function close(){for(const id of workers.keys())stop(id)}
  function receive(device,body){
    const {reply}=poll.parse(body)
    const uid=owner(device)
    if(!uid)fail(403,'دستگاه مجاز نیست.')
    const w=workers.get(device)||{uid,guides:new Map()}
    workers.set(device,w)
    w.seen=now()
    clearTimeout(w.expire)
    w.expire=setTimeout(()=>stop(device),45000)
    w.expire.unref?.()
    if(reply&&w.request?.sent&&w.request.id===reply.id)w.request.finish(reply)
    w.waiting?.({probe:null})
    return new Promise(resolve=>{
      const timer=setTimeout(()=>w.waiting?.({probe:null}),wait)
      w.waiting=data=>{clearTimeout(timer);delete w.waiting;resolve(data)}
      deliver(w,device)
    })
  }
  function deliver(w,device){
    const r=w.request
    if(!r||!w.waiting||r.sent)return
    if(owner(device)!==w.uid)return stop(device)
    r.sent=true
    w.waiting({probe:{id:r.id,name:r.name,learn:r.learn}})
  }
  function inspect(uid,name,{learn=false,selectedOnly=false}={}){
    if(!validProduct(name))return
    const selected=ctx.store.read(uid,'coding-route')?.device
    const ready=[...workers.entries()].filter(([id,w])=>w.uid===uid&&now()-w.seen<28000&&owner(id)===uid)
    const entry=ready.find(([id])=>id===selected)||(!selectedOnly&&ready.length===1&&ready[0])
    if(!entry)return
    const [device,w]=entry
    if(w.request)return w.request.name===name&&w.request.learn===learn?w.request.promise:Promise.resolve({state:'unknown'})
    const {promise,resolve}=Promise.withResolvers()
    const timer=setTimeout(()=>w.request?.finish({state:'unknown'}),timeout)
    w.request={name,learn,promise,id:randomUUID(),finish:output=>{
      clearTimeout(timer)
      delete w.request
      const {id,...safe}=output
      if(owner(device)!==uid||selectedOnly&&ctx.store.read(uid,'coding-route')?.device!==device)return resolve({state:'unknown'})
      if(!learn){delete safe.commands;delete safe.learned;delete safe.cached;delete safe.usages;delete safe.versionVerified;delete safe.manual}
      else if(safe.learned&&safe.kind==='cli'&&safe.state==='installed'&&safe.commands?.length){
        if(w.guides.size>=40)w.guides.delete(w.guides.keys().next().value)
        w.guides.set(name.toLowerCase(),{at:now(),commands:safe.commands,version:safe.version,
          usages:safe.usages?.filter(row=>safe.commands.includes(row.flag))})
      }
      resolve(safe)
    }}
    deliver(w,device)
    return promise
  }
  function guide(uid,name){
    const selected=ctx.store.read(uid,'coding-route')?.device
    const w=workers.get(selected)
    const learned=w?.guides.get(name.toLowerCase())
    if(w?.uid!==uid||!learned||now()-w.seen>=28000||now()-learned.at>=900000||owner(selected)!==uid)return
    return {commands:learned.commands,usages:learned.usages,version:learned.version}
  }
  function online(uid){
    return [...workers].some(([device,w])=>w.uid===uid&&now()-w.seen<28000&&owner(device)===uid)
  }
  return {receive,inspect,guide,stop,close,online}
}
