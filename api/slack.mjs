import {randomUUID} from 'node:crypto'
import {z} from 'zod'
import {fail} from './store.mjs'

const channelID=z.string().regex(/^[CG][A-Z0-9]{8,30}$/)
const setup=z.union([
  z.strictObject({channel:channelID,token:z.string().max(512).regex(/^xox[bp]-[A-Za-z0-9_-]{16,}$/)}),
  z.strictObject({disconnect:z.literal(true),binding:z.uuid()})
])
const request=z.strictObject({binding:z.uuid(),limit:z.number().int().min(1).max(15).default(8)})
const changed=()=>fail(409,'اتصال اسلک تغییر کرده. اتصال‌ها رو دوباره بررسی کن.')
const unavailable=()=>fail(502,'پاسخ معتبر از اسلک نرسید. کمی بعد دوباره امتحان کن.')
const denied=()=>fail(403,'کلید، شناسهٔ کانال و دسترسی خواندن کانال در اسلک رو بررسی کن.')
const limited=()=>fail(429,'اسلک موقتاً تعداد درخواست‌ها رو محدود کرده. کمی بعد دوباره امتحان کن.')

function clean(value,token,limit) {
  return value.replaceAll(token,'…')
    .replace(/[\p{Cc}\u202a-\u202e\u2066-\u2069]/gu,' ')
    .replace(/<[^<>]{1,2048}>|https?:\/\/\S+|(?:^|\s)\S+@\S+/giu,' … ')
    .replace(/(?:xox[abepors]-|xapp-|sk-|Bearer\s+)\S+|(?:password|token|secret|api[_ -]?key|رمز عبور)\s*[:=]\s*\S+/giu,'…')
    .replace(/\s+/gu,' ').trim().slice(0,limit)
}

export function createSlack({store,fetch=globalThis.fetch}) {
  const connecting=new Set()
  const read=uid=>store.read(uid,'slack')
  function status(uid) {
    const saved=read(uid)
    if (!saved) return {connected:false}
    const {workspace,channel,binding}=saved
    return {connected:true,workspace,channel,binding}
  }
  async function call(method,token,params) {
    const url=new URL('https://slack.com/api/'+method)
    if (params) url.search=new URLSearchParams(params)
    let response,data
    try {
      response=await fetch(url.href,{method:method==='auth.test'?'POST':'GET',redirect:'error',
        signal:AbortSignal.timeout(8000),headers:{authorization:'Bearer '+token,accept:'application/json'}})
    } catch { unavailable() }
    if (!response.ok || !response.body) {
      await response.body?.cancel().catch(()=>{})
      if (response.status===429) limited()
      if (response.status===401 || response.status===403) denied()
      unavailable()
    }
    try {
      const chunks=[]
      let size=0
      for await (const chunk of response.body) {
        if ((size+=chunk.length)>512*1024) throw Error()
        chunks.push(chunk)
      }
      data=JSON.parse(Buffer.concat(chunks).toString('utf8'))
    } catch { unavailable() }
    if (data?.ok!==true) {
      if (data?.error==='ratelimited') limited()
      if (['invalid_auth','account_inactive','token_revoked','token_expired','missing_scope','channel_not_found','not_in_channel','no_permission'].includes(data?.error)) denied()
      unavailable()
    }
    return data
  }

  async function save(uid,body) {
    const parsed=setup.safeParse(body)
    if (!parsed.success) fail(400,'شناسهٔ کانال و کلید اسلک رو بررسی کن.')
    const entry=parsed.data
    if (entry.disconnect) {
      if (read(uid)?.binding!==entry.binding) changed()
      store.put(uid,'slack',null)
      return status(uid)
    }
    if (read(uid) || connecting.has(uid)) changed()
    connecting.add(uid)
    try {
      const {token,channel}=entry
      const auth=await call('auth.test',token)
      if (!/^T[A-Z0-9]+$/.test(auth.team_id) || !/^[UW][A-Z0-9]+$/.test(auth.user_id) || typeof auth.team!=='string') denied()
      const workspace=clean(auth.team,token,90)
      if (!workspace) denied()
      // Verify a channel, never a DM or group DM. Setup reads no messages.
      const info=await call('conversations.info',token,{channel})
      const c=info.channel
      if (c?.id!==channel || c.is_im!==false || c.is_mpim!==false || !(c.is_channel===true || c.is_group===true)) denied()
      if (read(uid)) changed()
      store.put(uid,'slack',{workspace,channel,token,binding:randomUUID(),team:auth.team_id,user:auth.user_id})
      return status(uid)
    } finally { connecting.delete(uid) }
  }

  async function history(uid,input) {
    const args=request.safeParse(input)
    if (!args.success) fail(400,'برای اسلک بین ۱ تا ۱۵ پیام درخواست کن.')
    const {limit,binding}=args.data
    const saved=read(uid)
    if (saved?.binding!==binding) changed()
    const {token,channel,workspace}=saved
    const auth=await call('auth.test',token)
    if (auth.team_id!==saved.team || auth.user_id!==saved.user || read(uid)?.binding!==binding) changed()
    const result=await call('conversations.history',token,{channel,limit})
    // Never return a result from a disconnected or replaced account.
    if (read(uid)?.binding!==binding) changed()
    if (!Array.isArray(result.messages)) unavailable()
    const messages=[]
    let more=result.has_more===true || !!result.response_metadata?.next_cursor || result.messages.length>limit
    for (const message of result.messages.slice(0,limit)) {
      if (message?.channel && message.channel!==channel) changed()
      if (message?.type!=='message' || message.hidden || message.subtype && message.subtype!=='bot_message' ||
          typeof message.text!=='string' || typeof message.ts!=='string' || !/^\d{1,12}\.\d{1,9}$/.test(message.ts)) continue
      const text=clean(message.text,token,601)
      if (!text) continue
      if (text.length>600) more=true
      messages.push({ts:message.ts,text:text.length>600?text.slice(0,599)+'…':text})
    }
    return {workspace,channel,messages,more}
  }
  return {status,save,history}
}
