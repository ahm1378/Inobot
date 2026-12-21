import test from 'node:test'
import assert from 'node:assert/strict'
import {askSkillStep} from '../api/learned.mjs'

test('only explicit uncharged rejections may wait and retry inside the existing cap',async()=>{
  for(const [error,count] of [[{status:429,rejected:true},3],[{status:429},1],[{status:429,rejected:true,priced:true},1],
    [{status:503},1],[{status:429,rejected:true,retryAt:100000},1]]){
    let attempts=0
    await assert.rejects(askSkillStep({send(){attempts++;throw error},pause:async()=>{},now:()=>1,active(){},reserve:()=>true}),x=>x===error)
    assert.equal(attempts,count)
  }
  let attempts=0
  const pauses=[]
  const refused={status:429,rejected:true,retryAt:16000}
  const job={send(){if(++attempts<3)throw refused;return 7},pause:ms=>pauses.push(ms),now:()=>1000,active(){},reserve:()=>true}
  assert.equal(await askSkillStep(job),7)
  assert.deepEqual(pauses,[15000,15000])
  attempts=0
  await assert.rejects(askSkillStep({...job,reserve:()=>false}),x=>x===refused)
  assert.equal(attempts,1)
  let stopped=false
  await assert.rejects(askSkillStep({...job,pause:()=>{stopped=true},active(){if(stopped)throw Error('stop')}}),/stop/)
  assert.equal(attempts,2)
})
