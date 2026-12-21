import test from 'node:test'
import assert from 'node:assert/strict'
import {codeSpec} from '../api/world-code.mjs'
import {calibrationCases,publicCall} from '../api/world-verify.mjs'

function project(language,...tests){
  const py=language==='python',source=py?'units.py':'units.mjs'
  const files={[source]:py?'def convert(value, mode): pass':'export function convert(value, mode) {}'}
  tests.forEach((text,i)=>{files[py?'test_units'+i+'.py':'units'+i+'.test.mjs']=text})
  const spec=codeSpec({files})
  const target=publicCall(spec,'Implement convert(value, mode) using the prescribed units.')
  return {spec,target}
}
function read(...args){
  const {spec,target}=project(...args)
  return calibrationCases(spec,target)
}

test('standalone Python unittest and pytest assertions supply exact positional controls',()=>{
  const text=String.raw`from units import convert
class Example(unittest.TestCase):
    def test_roundtrip(self):
        self.assertEqual(convert(["سلام",2], "up"), [2,"سلام"])
        self.assertEqual(convert("strange ), ( and \" text", "raw"), {"data": ["(","true"]})
def test_scalar():
    assert convert(-3.25, 0) == -1
`
  assert.deepEqual(read('python',text),[
    {args:[['سلام',2],'up'],expected:[2,'سلام']},
    {args:['strange ), ( and " text','raw'],expected:{data:['(','true']}},
    {args:[-3.25,0],expected:-1}
  ])
})

test('Node controls preserve arrays, object keys, booleans, nulls and punctuation in strings',()=>{
  const text=`import assert from 'node:assert/strict'
import {convert} from './units.mjs'
test('example', () => {
  assert.deepEqual(convert([["a,b", 3]], {"mode":"(x)"}), [true, null])
  assert.deepStrictEqual( convert( [1,2], null ), {"ok":false} );
  assert.strictEqual(convert(false, "x"), 0);
})`
  assert.deepEqual(read('node',text),[
    {args:[[['a,b',3]],{mode:'(x)'}],expected:[true,null]},
    {args:[[1,2],null],expected:{ok:false}},
    {args:[false,'x'],expected:0}
  ])
})

test('a different function, unexpected arity, masking and incomplete targets supply no controls',()=>{
  const {spec,target}=project('python','assert convert(2, 1) == 3')
  const before=structuredClone({spec,target})
  for(const unknown of [undefined,{}, {...target,file:'other.py'},{...target,fn:'other'},{...target,args:['only']}])
    assert.deepEqual(calibrationCases(spec,unknown),[])
  assert.deepEqual(calibrationCases({...spec,files:{'units.py':'convert(value, mode)'}},target),[])
  assert.deepEqual(calibrationCases(undefined,target),[])
  assert.deepEqual({spec,target},before)
})

test('duplicates collapse by structural equality and incompatible controls veto the entire batch',()=>{
  const a='assert.deepEqual(convert({"a":1,"b":2}, 3), [1,2])'
  const b='assert.deepEqual(convert({"b":2,"a":1}, 3), [1,2])'
  assert.deepEqual(read('node',a,b),[{args:[{a:1,b:2},3],expected:[1,2]}])
  assert.deepEqual(read('node',a,b.replace('[1,2]','[2,1]')),[])
  assert.deepEqual(read('python','assert convert("a",2) == 4','self.assertEqual(convert("a",2), 3)'),[])
})

test('only exact JSON literals are considered and no test expression is executed',()=>{
  const text=[
    '// assert.deepEqual(convert(1,2), 3)',
    'assert.deepEqual(other(1,2), 3)',
    'assert.deepEqual(convert(1), 3)',
    'assert.deepEqual(convert(1, 2, 3), 4)',
    'assert.deepEqual(convert(1,2), 3, "message")',
    'assert.deepEqual(convert(1,2), 3); run()',
    'assert.deepEqual(convert((globalThis.fakeCalibration = 1),2), 3)',
    'assert.deepEqual(convert(1,2), expected)',
    'assert.deepEqual(convert(1,2), 1+2)',
    'assert.deepEqual(convert(1,2), {"a":1,"a":2})',
    'assert.deepEqual(convert(1,2), {"__proto__":{}})',
    'assert.deepEqual(convert(-0,2), 3)',
    'assert.deepEqual(convert(1,2), 9007199254740993)',
    'assert.deepEqual(convert(1,2), 1e500)',
    'assert.deepEqual(convert(1,2), "\\ud800")',
    'assert.strictEqual(convert(1,2), [1])',
    'assert.deepEqual(convert(1,2), 3)'
  ]
  assert.deepEqual(read('node',text.join('\n')),[{args:[1,2],expected:3}])
  assert.equal(globalThis.fakeCalibration,undefined)
  assert.deepEqual(read('python',[
    '# assert convert(1,2) == 9',
    'assert convert(1,true) == 9',
    'assert convert(null,2) == 9',
    'assert convert(1,2) == False',
    'assert convert(1,2) == "/a\\/b"',
    'assert convert(1,2) == 3 == 3',
    'self.assertEqual(convert(1,2), 3, "message")'
  ].join('\n')),[])
})

test('multi-line strings, continuations and comments cannot create fake controls',()=>{
  for(const text of ['"""\nassert convert(1,2) == 3\n"""',"'''\nassert convert(1,2) == 3\n'''",
    'assert convert(1,\n2) == 3','x = "a\\\nassert convert(1,2) == 3\\\n"'])
    assert.deepEqual(read('python',text),[])
  for(const text of ['/*\nassert.deepEqual(convert(1,2), 3)\n*/','const msg = \x60\nassert.deepEqual(convert(1,2), 3)\n\x60'])
    assert.deepEqual(read('node',text),[])
})

test('oversized and excessively nested control batches are bounded',()=>{
  const examples=Array.from({length:13},(_,i)=>'assert convert('+i+', 1) == '+(i+1))
  assert.equal(read('python',examples.slice(0,12).join('\n')).length,12)
  assert.deepEqual(read('python',examples.join('\n')),[])
  assert.deepEqual(read('python','assert convert(1, 2) == "'+'a'.repeat(4100)+'"'),[])
  assert.deepEqual(read('python',examples.slice(0,5).map((_,i)=>'assert convert('+i+', 2) == "'+'آ'.repeat(900)+'"').join('\n')),[])
  assert.deepEqual(read('python','assert convert(1,2) == '+'['.repeat(30)+'0'+']'.repeat(30)),[])
})

import {independentSuite,makeSuite,spatialProbes,novel} from '../api/world-verify.mjs'
import {createForge} from '../api/forge.mjs'
const argsList=Array.from({length:12},(_,i)=>[i])
const controls=[{args:[111],expected:222},{args:[710],expected:1420}]
const calibrationOptions=forge=>({
  active(){},goal:'Implement twice(k) as two times k.',spec:{editable:['a.py'],files:{'a.py':'twice(k)'},language:'python'},
  target:{file:'a.py',fn:'twice',args:['k']},calibration:{rows:structuredClone(controls),rejected:0},forge,extra:argsList,
  ask:async messages=>{
    assert.doesNotMatch(JSON.stringify(messages),/111|222|710|1420|expected":/)
    return {content:JSON.stringify({file:'a.py',fn:'twice',program:'def solve(arg0): return arg0*2'})}
  }
})
test('a blind verifier failing known controls cannot decide, vote or repair, and a fresh verifier must retain the probes',async()=>{
  const keys=[]
  const opt=calibrationOptions(async job=>{
    assert.doesNotMatch(JSON.stringify(job.files),/222|1420/)
    const label=job.commands[0].split('\n')[0]
    keys.push(label)
    const cases=JSON.parse(job.files['vectors.json']).map(args=>({args,expected:args[0]*2}))
    if(keys.length===1)cases[1].expected++
    return {tests:1,ok:true,files:job.files,log:'WORLD_CASES '+JSON.stringify(cases)}
  })
  assert.equal(await independentSuite(opt),undefined)
  assert.deepEqual(keys,['# world-verify controls'])
  assert.equal(opt.calibration.rejected,1)
  const plan=await independentSuite(opt)
  assert.equal(plan.cases.length,argsList.length)
  assert.deepEqual(plan.cases.map(c=>c.args),argsList)
  assert.deepEqual(keys.slice(-2),['# world-verify independent','# world-verify confirm'])
  assert.equal(novel([111],opt.calibration),false)
  assert.equal(novel([112],opt.calibration),true)
  const literal=await makeSuite({...opt,retry:true,ask:async()=>({content:JSON.stringify({...opt.target,args:undefined,cases:controls.concat(plan.cases)})})})
  assert.deepEqual(literal.cases,plan.cases)
})
test('coordinate diversity preserves dimensions and symbol counts with no equality assumptions',()=>{
  const grids=[[['ab..','.c.d','.#..']],[['#####','..b.a','c.#..']]],copy=structuredClone(grids)
  const variants=spatialProbes('a rectangular grid',grids)
  assert.ok(variants.length>=4&&variants.length<=32)
  assert.deepEqual(grids,copy)
  for(const [g] of variants){
    const src=grids.find(([r])=>r[0].length===g[0].length)[0]
    assert.equal(g.length,src.length)
    assert.deepEqual(g.join('').split('').sort(),src.join('').split('').sort())
  }
  assert.deepEqual(spatialProbes('sorted grid',grids),[])
  assert.deepEqual(spatialProbes('letters',grids),[])
  assert.deepEqual(spatialProbes('board',[[['aa','aa']]]),[])
})
const socket=process.env.WORLD_CODE_FORGE_SOCKET
test('calibration works in an isolated sandbox, independently of the novel suite',{skip:!socket},async()=>{
  const run=createForge(socket),signal=AbortSignal.timeout(60000)
  const opts=calibrationOptions(job=>run(job,signal))
  const plan=await independentSuite(opts)
  assert.equal(plan.cases.length,12)
  const wrong=await independentSuite({...opts,prior:plan,ask:async()=>({content:JSON.stringify({program:'def solve(arg0): return min(arg0, 100)*2'})})})
  assert.equal(wrong,undefined)
  assert.equal(opts.calibration.rejected,1)
})
