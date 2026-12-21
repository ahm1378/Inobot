import {createConnection} from 'node:net'
import {statSync} from 'node:fs'
import {fail} from '../store.mjs'
const path='/run/hamrah-agy/studio.sock'
const unavailable=()=>fail(409,'برای این پروژه باید Antigravity رو روی کامپیوتر ابری وصل کنی. از اتصال‌ها، کارهای کدنویسی رو باز کن.')
export function studioAccount(ctx,uid){
  const cloud=ctx.cloudCoding?.device(uid)
  if(cloud?.online)return cloud.id
  if(!cloud&&ctx.store.read(uid,'owner')&&(ctx.studioOwner||statSync(path,{throwIfNoEntry:false})?.isSocket()))return 'owner'
  unavailable()
}
async function ownerCall(prompt,signal){
  const client=createConnection({path,allowHalfOpen:true,signal:AbortSignal.any([signal,AbortSignal.timeout(prompt.startsWith('Hamrah Studio v1. Repository ')?605000:303000)])})
  const parts=[]
  let bytes=0
  try{
    client.end(prompt)
    for await(const part of client){
      if((bytes+=part.length)>300000)throw Error()
      parts.push(part)
    }
    return JSON.parse(Buffer.concat(parts).toString('utf8'))
  }finally{client.destroy()}
}
export async function studioCall(ctx,s,prompt,signal){
  if(studioAccount(ctx,s.uid)!==s.project.studio)unavailable()
  if(prompt.length>97000||Buffer.byteLength(prompt)>220000)fail(413,'حجم پروژه از ظرفیت یک مرحله بیشتره. بخش‌های کوچک‌تری برای ویرایش انتخاب کن.')
  try{
    signal.throwIfAborted()
    const result=s.project.studio==='owner'?await (ctx.studioOwner||ownerCall)(prompt,signal):
      await ctx.cloudCoding.studio(s.uid,s.project.studio,prompt)
    signal.throwIfAborted()
    if(!result?.content||typeof result.content!=='string')throw Error()
    return result
  }catch(e){
    signal.throwIfAborted()
    if(e.public)throw e
    fail(503,'پاسخ کامل از Antigravity نگرفتم. پروژه ذخیره شده و از مدل دیگه‌ای استفاده نکردم. می‌تونی ادامه بدی.')
  }
}
