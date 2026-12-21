import test from 'node:test'
import assert from 'node:assert/strict'
import {independentSuite} from '../api/world-verify.mjs'
import {createForge} from '../api/forge.mjs'

const file='sort.py',fn='select'
const spec={editable:[file],files:{[file]:'select(n)'},language:'python'}
const options={active(){},spec,goal:'Implement select(n) with lexicographic ties.',
  target:{file,fn,args:['n']},extra:[[1],[2],[3],[4],[5]]}
const answer=program=>({content:JSON.stringify({file,fn,program})})

test('only the crashing judge can supply repair source, and exception text is withheld',async()=>{
  const rows=[{args:[49261],expected:98522}]
  const broken='def solve(n): return wrong_name+n'
  const good='def solve(n): return 2*n'
  const views=[]
  const opt={...options,calibration:{rows,rejected:0,diagnose:true,repairRuntime:true},
    ask:async messages=>{
      views.push(JSON.parse(messages[1].content))
      assert.doesNotMatch(JSON.stringify(messages),/49261|98522|private_exception_data/)
      return answer(views.length===1?broken:good)
    },
    forge:async({files})=>{
      if(files['reference.py']===broken)return {files,ok:false,error:'shell',tests:0,log:'NameError: private_exception_data 49261'}
      const cases=JSON.parse(files['vectors.json']).map(args=>({args,expected:args[0]*2}))
      return {files,tests:1,ok:true,log:'WORLD_CASES '+JSON.stringify(cases)}
    }}
  assert.equal(await independentSuite(opt),undefined)
  assert.equal(opt.calibration.rejected,0)
  assert.equal((await independentSuite(opt)).cases.length,5)
  assert.equal((await independentSuite(opt)).cases.length,5)
  assert.deepEqual(views.map(v=>v.failedCheck),[undefined,{program:broken,fault:'NameError'},undefined])
})

test('only fixed mismatch categories can cross the calibration boundary',async()=>{
  const rows=[{args:[47861],expected:['hidden marker',96011]}]
  let prompt
  const opt={...options,calibration:{rows,rejected:0,diagnose:true},
    ask:async messages=>{prompt=JSON.stringify(messages);return answer('def solve(n): return [n,n]')},
    forge:async({files})=>{
      const actual=[{args:[47861],expected:['hidden marker',96012]}]
      return {files,tests:1,ok:true,log:'WORLD_CASES '+JSON.stringify(actual)}
    }}
  assert.equal(await independentSuite(opt),undefined)
  assert.doesNotMatch(prompt,/failed calibration/)
  assert.equal(await independentSuite(opt),undefined)
  assert.match(prompt,/failed calibration .*slot 1 .*too large/)
  assert.doesNotMatch(prompt,/47861|9601|hidden marker|return \[n,n\]/)
  rows[0].expected=[{privateField:92381},92382]
  for(let i=0;i<2;i++)assert.equal(await independentSuite(opt),undefined)
  assert.match(prompt,/slot 0 .*wrong type/)
  assert.doesNotMatch(prompt,/privateField|9238|hidden marker/)
})

const socket=process.env.WORLD_CODE_FORGE_SOCKET
test('sandbox reduction counts unique best outputs only and preserves empty witnesses',{skip:!socket},async()=>{
  const runner=createForge(socket),signal=AbortSignal.timeout(60000)
  const program=`def solve(n):
    a = optimum([((8, 0), [0]), ((1, 2), [[9]]), ((1, 2), [[n]]), ((1, 2), [[n]]), ((1, 3), [[0]])])
    return [a, optimum([((0,), []), ((0,), [])]), optimum([])]`
  const expected=n=>[[[1,2],2,[[n]]],[[0],1,[]],null]
  const opt={...options,forge:job=>runner(job,signal),ask:async()=>answer(program),
    calibration:{diagnose:true,rejected:0,rows:[{args:[6],expected:expected(6)}]}}
  const plan=await independentSuite(opt)
  assert.deepEqual(plan?.cases,options.extra.map(args=>({args,expected:expected(args[0])})))
  opt.calibration.diagnose=false
  assert.equal(await independentSuite(opt),undefined)
})
