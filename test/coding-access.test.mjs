import test from 'node:test'
import assert from 'node:assert/strict'
import {codingAccess,isCodingAccess} from '../api/coding-access.mjs'
import {chatRequest} from '../api/coding.mjs'

test('Antigravity access checks include the Mac chat wording, Persian variants and English',()=>{
  for(const text of [
    'ببین به آنتی گرویتی من تو ترمینال میتونی وصل بشی',
    'به آنتی‌گراویتی دسترسی داری؟','آنتی‌گرویتی روی مکم وصله؟',
    'وضعیت اتصال آنتی‌گراویتی رو بگو','به حساب انتي گراويتي من وصل شو',
    'آنتی گرویتی من رو تو ترمینال بررسی کن','میتونی از آنتی گرویتی من استفاده کنی؟',
    'آیا Antigravity لاگین شده؟','اتصال Antigravity','آنتی گرویتیم وصله؟',
    'می تونی Antigravity رو روی سیستم من ببینی؟','می‌تونی به آنتی گراویتی من کانکت بشی؟',
    'Can you access my Antigravity CLI?', 'is Anti-Gravity connected on my Mac?',
    'How do I connect Antigravity?', 'Is agy logged in?', 'Antigravity status',
    'Can you use Antigravity?', 'Is Antigravity running?', 'Check Antigravity on my laptop',
    '  /AGY status  ','/agy وضعیت اتصال؟'
  ])assert.equal(isCodingAccess(text),true,text)
})

test('provider mentions do not swallow work, prices or separate commands',()=>{
  for(const text of [
    '',null,'AGY','آنتی گراویتی چیست؟','به ترمینال من وصل شو','آیا Codex وصله؟',
    'قیمت اتصال به آنتی گراویتی چنده؟','Antigravity access pricing',
    'Antigravity login costs how much?', 'check my account status on another service',
    'به آنتی‌گراویتی بگو وضعیت اتصال سرور رو چک کنه',
    'وضعیت اتصال رو بده به آنتی گرویتی','بسپار به آنتی‌گراویتی فرم ورود رو بسازه',
    'assign login status to Antigravity', 'delegate to Antigravity: check connection',
    'به آنتی گراویتی وصل شو و یه برنامه بنویس','اتصال آنتی گراویتی رو قطع کن',
    'آنتی‌گرویتی رو به گیت‌هاب وصل کن','وضعیت اتصال به سرور رو به آنتی گرویتی بگو',
    'Can you hand this login task to Antigravity?', 'connect my app to antigravity',
    '/repo https://github.com/x/y inspect Antigravity status','/agy status page with login',
    '/agy build a login page','/bug antigravity login','/agyyy status','agyless status',
  ])assert.equal(isCodingAccess(text),false,text)
  assert.equal(chatRequest('به آنتی گرویتی بگو وضعیت اتصال سرور رو چک کنه').workflow,'agy')
})

const worker={name:'private-name',id:'local-id',capabilities:['coding_antigravity'],online:true}
const advisor={name:'private-advisor',id:'advisor-id',capabilities:['antigravity','info'],online:true}
const selected={enabled:true,connected:true,selected:true}
const disconnected={enabled:true,connected:false}
function fixture({list=[],route,cloud=disconnected,owner=false,studio=false}={}){
  const reads=[]
  const ctx={
    devices:{list(uid){reads.push([uid,'devices']);return list}},
    store:{read(uid,key){
      reads.push([uid,key])
      if(key==='coding-route')return route
      if(key==='owner')return owner
      throw Error('unexpected read')
    }},
    studioOwner:studio?()=>assert.fail('never invoke studio'):undefined,
    cloudCoding:{
      async inspect(uid){reads.push([uid,'inspect']);return cloud},
      device(uid){reads.push([uid,'device']);return cloud?.connected?{id:'cloud-id',online:true}:undefined},
    }
  }
  return {ctx,reads}
}

test('only account-specific connection metadata is inspected or reported',async()=>{
  const {ctx,reads}=fixture()
  const result=await codingAccess(ctx,'user')
  assert.deepEqual(Object.keys(result).sort(),['answer','cloud','local','ownerStudio'])
  assert.equal(result.local,'unpaired')
  assert.equal(result.cloud,'disconnected')
  assert.equal(result.ownerStudio,false)
  assert.match(result.answer,/«اتصال Antigravity»/)
  assert.deepEqual(reads.map(r=>r[1]).sort(),['coding-route','device','devices','inspect','owner'])
  assert.ok(reads.every(r=>r[0]==='user'))
})

test('distinguish advice, offline pairing, online worker and selected worker',async()=>{
  const offline={...worker,online:false}
  const other={...worker,id:'other-id',capabilities:['coding_codex']}
  for(const [list,expected] of [
    [[other],'unpaired'],[[advisor],'advisor'],[[offline],'offline'],
    [[advisor,offline],'advisor'],[[{...worker,id:'second-id'},offline],'online'],
    [[advisor,worker],'selected']
  ]){
    const {ctx}=fixture({list,route:{device:worker.id,auto:true}})
    const result=await codingAccess(ctx,'user')
    assert.equal(result.local,expected)
    assert.doesNotMatch(JSON.stringify(result),/local-id|private-|second-id|other-id|advisor-id|auto|coding_/)
    if(expected==='advisor')assert.match(result.answer,/مشورت/)
    if(expected==='selected')assert.match(result.answer,/بسپار به/)
    assert.doesNotMatch(result.answer,/وارد حساب|لاگین شد|اجرا کردم/)
  }
})

test('the owner studio is separate from personal cloud selection and a local pairing',async()=>{
  for(const [cloud,owner,status,ownerStudio] of [
    [disconnected,true,'disconnected',true],[disconnected,false,'disconnected',false],
    [selected,true,'selected',false],[{...selected,selected:false},false,'connected',false],
    [{enabled:false,connected:false},false,'disabled',false],[{},false,'unknown',false]
  ]){
    const {ctx}=fixture({cloud,owner,studio:true})
    const result=await codingAccess(ctx,'user')
    assert.equal(result.local,'unpaired')
    assert.equal(result.cloud,status)
    assert.equal(result.ownerStudio,ownerStudio)
    assert.equal(result.answer.includes('جداگانه'),ownerStudio)
    assert.doesNotMatch(JSON.stringify(result),/cloud-id|studio\.sock/)
  }
})

test('failed or unavailable probes report unknown independently without leaking details',async()=>{
  const {ctx}=fixture({cloud:selected})
  const failed=()=>{throw Error('private-error')}
  ctx.devices.list=failed
  assert.equal((await codingAccess(ctx,'user')).cloud,'selected')
  ctx.cloudCoding.inspect=failed
  const result=await codingAccess(ctx,'user')
  assert.equal(result.local,'unknown')
  assert.equal(result.cloud,'unknown')
  assert.doesNotMatch(result.answer,/private-error|وصل نشده|آنلاین|آفلاین/)
})
