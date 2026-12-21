import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,rmSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {openStore} from '../api/store.mjs'
test('privileges are bound to tickets even if member registers first',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'seats-')),s=openStore(dir,{MAX_USERS:3})
  t.after(()=>{s.db.close();rmSync(dir,{recursive:true,force:true})})
  const old=s.invite(),[owner,admin,member]=s.reserveSeats()
  const register=(name,code)=>s.register(name,'throwaway-123456',code,true)
  assert.throws(()=>s.reserveSeats())
  await assert.rejects(register('wrong',old))
  await assert.rejects(register('wrong',undefined))
  const m=await register('member',member.code)
  assert.equal(s.manages(m),false)
  assert.throws(()=>s.renewSeat(m,'admin'))
  const a=await register('admin',admin.code)
  assert.equal(s.manages(a),true)
  assert.ok(!s.read(a,'owner'))
  assert.throws(()=>s.renewSeat(a,'owner'))
  const o=await register('owner',owner.code)
  assert.ok(s.read(o,'owner'))
  await assert.rejects(register('extra',owner.code))
  assert.throws(()=>s.renewSeat(o,'admin'))
  assert.ok(s.seats().every(r=>r.active===1&&r.code===undefined))
})
test('unclaimed seats can be renewed without enabling replays',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'seats-')),s=openStore(dir,{MAX_USERS:3})
  t.after(()=>{s.db.close();rmSync(dir,{recursive:true,force:true})})
  const [owner,admin,member]=s.reserveSeats()
  const register=(name,code)=>s.register(name,'throwaway-123456',code)
  const uid=await register('owner',owner.code)
  const renewed=s.renewSeat(uid,'admin')
  await assert.rejects(register('stale',admin.code))
  const a=await register('admin',renewed.code)
  const next=s.renewSeat(a,'member')
  await assert.rejects(register('stale',member.code))
  const claims=await Promise.allSettled(['alice','bob'].map(n=>register(n,next.code)))
  assert.equal(claims.filter(c=>c.status==='fulfilled').length,1)
  assert.equal(s.manages(claims.find(c=>c.status==='fulfilled').value),false)
})
