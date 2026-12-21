import {test} from 'node:test'
import assert from 'node:assert/strict'
import {numericJSON,referenceTarget,matchingResult} from '../api/result-check.mjs'

test('only explicitly named numeric outputs are eligible and a primary result wins',()=>{
  const files={'data.json':'[1,2,3]','result.txt':'42','result.json':'{"sum":6}'}
  assert.equal(referenceTarget('a result.json and data.json',files),'result.json')
  assert.equal(referenceTarget('a result.txt and result.json',files),'result.json')
  assert.equal(referenceTarget('an undecided data.json and score.json',{...files,'score.json':'5'}),undefined)
  assert.equal(referenceTarget('otherdata.json',files),undefined)
  assert.equal(referenceTarget('output result.txt',{'result.txt':'42 items'}),undefined)
  assert.equal(referenceTarget('در خروجی result.txt بنویس',files),'result.txt')
  assert.equal(referenceTarget('نتیجه.json',{'نتیجه.json':'[0]'}),'نتیجه.json')
})

test('numerical comparison preserves array ordering, rejects lossy parsing, accepts equivalent decimals',()=>{
  for(const s of ['1e309','1e-9999','9007199254740993','0.100000000000000000008','"42"','false','{}','[1,]',' '.repeat(16000)+'1']){
    assert.equal(numericJSON(s),undefined)
    assert.equal(matchingResult(s,s),false)
  }
  assert.equal(matchingResult('0','0.00'),true)
  assert.equal(matchingResult('{"a":1.230,"b":[2,1]}','{"b":[2,1],"a":123e-2}'),true)
  assert.equal(matchingResult('[1,2]','[2,1]'),false)
  assert.equal(matchingResult('{"a":"1","b":1}','{"a":1,"b":1}'),false)
})
