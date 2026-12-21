import {test} from 'node:test'
import assert from 'node:assert/strict'
import {parallelFileDraft,parallelLimit,parallelRange} from '../web/parallel-file.mjs'
import {parseParallelInput} from '../api/parallel-input.mjs'

const load=(text,draft='',name='مدارک.csv')=>parallelFileDraft(new File([text],name),draft)
const json=(text,draft='')=>load(text,draft,'example.JSON')

test('CSV import preserves quoted commas, escaped quotes, whitespace, empty cells and CRLF inside a field',async()=>{
  const file='\ufeffکد,مبلغ,"یاد,داشت",خالی\r\n001,1.20,"  نقل ""قول""\r\n💻 ",\r\n002,-3.0,"",0\r\n'
  const draft=await load(file,'گزارش')
  assert.deepEqual(parseParallelInput(draft).data,[
    {'کد':'001','مبلغ':'1.20','یاد,داشت':'  نقل "قول"\r\n💻 ','خالی':''},
    {'کد':'002','مبلغ':'-3.0','یاد,داشت':'','خالی':'0'}
  ])
  assert(!draft.includes('مدارک.csv'))
  assert.equal(await load('x\r""\r'), '[{"x":""}]')
  assert.equal(await load('__proto__,key\nexample,0003'), '[{"__proto__":"example","key":"0003"}]')
})

test('bad CSV or ambiguous headings fail without truncating, padding or deduplicating',async()=>{
  for(const file of ['', 'head\n', ' ,x\n0,1', 'A, a\n1,2', 'کالا,كالا\n1,2',
    'é,e\u0301\nx,y', 'a,b\n1', 'a,b\n1,2,', 'x\n1\n\n3', 'x\n"abc', 'x\n1"2', 'x\n"1"a', 'x\n1\0']){
    await assert.rejects(load(file))
  }
  await assert.rejects(load(new Uint8Array([0xff,0xff])))
  await assert.rejects(load('a,b\n1,2','','bad.txt'))
})

test('JSON import preserves literals, refuses duplicate keys, unsafe rounding and unsupported shapes',async()=>{
  assert.equal(await json('\ufeff{"v":[1.00e+2,1.500],"a":"\\u0061"}'), '{"v":[1.00e+2,1.500],"a":"\\u0061"}')
  for(const file of ['true','null','"string"','{}','[]','[1e-500]','[9007199254740993]',
    '[3.00000000000000001]','[{"a":1,"\\u0061":2}]','{"k":"\\udfff"}','[1,]','[1] [2]']){
    await assert.rejects(json(file))
  }
})

test('repeat replaces only the data and preserves labels, hidden examples and newlines',async()=>{
  const draft='بررسی [قیمت، نام]\r\nآزمون: [{"k":1}] => [1]\r\n[{"k":"[abc]"}]\r\ncheck: [] => []'
  const updated=await load('k\n003',draft)
  assert.equal(updated,draft.replace('[{"k":"[abc]"}]','[{"k":"003"}]'))
  const range=parallelRange(updated)
  assert.equal(updated.slice(...range),'[{"k":"003"}]')
  assert.equal(parseParallelInput(updated).checks.length,2)
  assert.equal(await json('[3]','جمع\ncheck: [2] => 2'),'جمع\ncheck: [2] => 2\n[3]')
  for(const broken of ['sum [1,]','sum [1] [2]','sum [1] [','sum ][1]','sum {"a":1,"a":2}']){
    await assert.rejects(json('[2]',broken))
  }
})

test('full draft limit is enforced after CSV expansion and replacement, before any send',async()=>{
  assert.equal((await json('[1]','a'.repeat(parallelLimit-4))).length,parallelLimit)
  await assert.rejects(json('[1]','a'.repeat(parallelLimit-3)))
  assert.equal(await json('[1]','sum ["'+'a'.repeat(3490)+'"]'),'sum [1]')
  await assert.rejects(load('long column name\n'+'a\n'.repeat(200)))
  let read=false
  await assert.rejects(parallelFileDraft({name:'x.csv',size:80000,arrayBuffer(){read=true}},''))
  assert.equal(read,false)
})
