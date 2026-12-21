import {test} from 'node:test'
import assert from 'node:assert/strict'
import {exactJSON,parseParallelInput} from '../api/parallel-input.mjs'
import {cases} from '../scripts/holdout.mjs'

const bad=request=>assert.throws(()=>parseParallelInput(request),{status:400,public:true})

test('exact JSON preserves scalar values, exponent notation, escaped strings and scoped keys',()=>{
  assert.equal(exactJSON('null'),null)
  assert.equal(exactJSON('false'),false)
  assert.equal(exactJSON('1.50e+1'),15)
  assert.equal(exactJSON('-10e-8'),-1e-7)
  assert.equal(exactJSON('0.01000'),0.01)
  assert.equal(exactJSON('9007199254740991'),Number.MAX_SAFE_INTEGER)
  const obj=[{k:'"] => \\"',n:12},{k:'💻',n:{n:2}}]
  assert.deepEqual(exactJSON(JSON.stringify(obj)),obj)
  assert.equal(exactJSON(' '.repeat(63999)+'2'),2)
  assert.doesNotThrow(()=>exactJSON('['.repeat(24)+'0'+']'.repeat(24)))
})

test('exact JSON rejects silent changes, malformed input, deep nesting and duplicate decoded keys',()=>{
  for(const raw of [null,2,{},'[}', '', 'true true','0.10000000000000001','9007199254740992','1e-500','-1e999',
    '{"a":1,"a":2}','[{"a":1,"\\u0061"\n:3}]','"\\ud801"','{"\\udfff":1}',
    '{"k":"\udfff"}','['.repeat(25)+'0'+']'.repeat(25),' '.repeat(64000)+'0']){
    assert.throws(()=>exactJSON(raw),SyntaxError)
  }
})

test('separates input and hidden examples, including quoted arrows, braces and escaped quotes',()=>{
  const data={a:['"\\] => [','💻','}{']}
  const checks=[{input:{a:['=>']},expected:'" =>'},
    {input:{},expected:null},{input:{a:['x']},expected:[true,2]}]
  const lines=checks.map(({input,expected},i)=>
    (i===0?' check: ':i===1?'آزمون:':'CHECK : ')+JSON.stringify(input)+' => '+JSON.stringify(expected))
  const text=['شمارش [نام، تعداد]',lines[0],JSON.stringify(data,null,2),'پایان',...lines.slice(1)].join('\r\n')
  assert.deepEqual(parseParallelInput(text),{request:'شمارش [نام، تعداد]\n<DATA>\nپایان',data,checks})
  assert.deepEqual(parseParallelInput('مجموع [8,3,8] رو حساب کن\nآزمون: [] => 0'),{
    data:[8,3,8],request:'مجموع <DATA> رو حساب کن',checks:[{input:[],expected:0}]})
})

test('realistic problem descriptions with explanatory brackets preserve the original input',()=>{
  for(const {prompt} of cases('parallel-input-test').slice(0,12)){
    const {request,data,checks}=parseParallelInput(prompt)
    assert.equal(request.replace('<DATA>',JSON.stringify(data)),prompt)
    assert.deepEqual(checks,[])
  }
})

test('never silently accepts ambiguous inputs, malformed envelopes or data alone',()=>{
  for(const text of ['hello','sum [1,2] [3]','sum {"a":1} [2]','sum []','sum {}','sum [[1]','sum [1]]',
    'sum [1,] [2]','sum [0.10000000000000001] [1]','sum [a,[1]]','sum [[1]}','sum {a:[1]}',
    'sum {"k":[2],"k":[3]}', '[1,2]', '  ... [1] ... ', '<DATA> sum [1]','sum [2]\udfff',
    'sum [1]\ncheck: [2] => 2\n[3]','sum [NaN] [2]','a'.repeat(3498)+'[1]','\x60\x60\x60json\n[1]\n\x60\x60\x60'])bad(text)
  assert.equal(parseParallelInput('a'.repeat(3497)+'[1]').data[0],1)
})

test('rejects malformed, duplicate or excessive checks and wrong top-level container types',()=>{
  for(const line of ['check:','check: [1]','آزمون: {} => 0','check: [1] => 3.00000000000000001',
    'check: [1] => 3 => 4','check: [2,] => 0','check: [1] => {"a":1,"a":1}',
    'check: [1] => 3\nآزمون: [1] => 4','check: 4 => 5'])bad('sum [8,2]\n'+line)
  const max='sum [8,2]\n'+[1,2,3,4].map(n=>'check: ['+n+'] => '+n).join('\n')
  assert.equal(parseParallelInput(max).checks.length,4)
  bad(max+'\ncheck: [5] => 5')
  bad('sum {"x":3}\ncheck: [] => 0')
})
