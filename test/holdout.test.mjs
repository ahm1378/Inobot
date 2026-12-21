import {test} from 'node:test'
import assert from 'node:assert/strict'
import {cases} from '../scripts/holdout.mjs'

// This fixture seed is reserved for tests. An independent Python pass over
// the prompt data generated these answers, not the JavaScript checker.
const suite=cases('tests-only')
const reference={
  studio:{revenue:64,ways:2,order:'IOFCQ'},
  invoices:{totals:{A:19295,B:11931,C:-11939},voided:[103,115],bad:[114]},
  rescue:{steps:22,paths:120},
  roster:{cost:20,count:2,workers:[3,7,8,2,6,5,1,4]},
  outage:{affected:199,multi:138,longest:63},
  mosaic:{pieces:22,largest:9,border:180},
  factory:{lots:[3,3,28,43,176,3033,10946,9099,0],left:[5,5,1,1,6,0,1,0,2]},
  fragments:{text:'CBADCBDAABBBDBBDCADADCDBCDD',size:27},
  shuttle:{price:27,arrive:111,ways:1},
  sensor:{alerts:[8,17,26,30,32,33,34,35,42,44],p90:29},
  launch:{finish:66,start:[0,11,22,32,38,47,24,40,23,58,46,23,61],critical:[0,1,2,3,4,5,9]},
  journal:{reads:[3,3,0,0,3,0,5,-5,0,-5,5,0,0,0],state:{a:0,b:5,c:0,d:0}},
}

test('the same seed replays a balanced holdout without any answer in the exported data',()=>{
  assert.equal(suite.length,240)
  assert.equal(new Set(suite.map(t=>t.id)).size,240)
  const topics=Object.keys(reference)
  for(let i=0;i<suite.length;i+=topics.length){
    assert.deepEqual(suite.slice(i,i+topics.length).map(t=>t.group),topics)
  }
  assert.equal(new Set(suite.map(t=>t.prompt)).size,240)
  for(const t of suite){
    assert.deepEqual(Object.keys(t).sort(),['check','group','id','prompt'])
    assert.ok(t.prompt.length<2000,t.id)
    assert.match(t.prompt,/result\.json/)
    assert.doesNotThrow(()=>JSON.parse(t.prompt.split('\n').at(-1)))
  }
  assert.equal(JSON.stringify(cases('tests-only')),JSON.stringify(suite))
  for(const [i,t] of cases(1908).entries()){
    assert.notEqual(t.id,suite[i].id)
    assert.notEqual(t.prompt,suite[i].prompt)
  }
})

test('only the downloaded UTF-8 result.json can earn credit, never text claims or partial files',()=>{
  const {check}=suite[0]
  for(const files of [undefined,{},Object.create({'result.json':'{}'}),{text:'success'},{'answer.json':JSON.stringify(reference.studio)}]){
    assert.deepEqual(check(files),{ok:false,reason:'missing_file'})
  }
  for(const raw of [null,reference.studio,' '.repeat(16001)]){
    assert.deepEqual(check({'result.json':raw}),{ok:false,reason:'invalid_file'})
  }
  for(const raw of ['', '{', 'NaN', 'output\n{}', JSON.stringify(reference.studio)+'\n{}']){
    assert.deepEqual(check({'result.json':raw}),{ok:false,reason:'invalid_json'})
  }
  for(const json of [null,0,{},[],true,{...reference.studio,explanation:'ok'},{order:'IOFCQ'}]){
    assert.deepEqual(check({'result.json':JSON.stringify(json)}),{ok:false,reason:'wrong_fields'})
  }
})

for(const [i,group] of Object.keys(reference).entries()){
  test('holdout '+group+' accepts the independent answer and rejects each altered field',()=>{
    const {check}=suite[i],expected=reference[group]
    const flipped=Object.fromEntries(Object.entries(expected).reverse())
    assert.deepEqual(check({'result.json':'\uFEFF'+JSON.stringify(flipped,null,2)+'\n'}),{ok:true,reason:'matched'})
    for(const [key,value] of Object.entries(expected)){
      const incorrect=structuredClone(expected)
      if(Array.isArray(value))incorrect[key][0]++
      else if(typeof value==='object')incorrect[key][Object.keys(value)[0]]++
      else if(typeof value==='string')incorrect[key]=value.slice(1)
      else incorrect[key]++
      assert.deepEqual(check({'result.json':JSON.stringify(incorrect)}),{ok:false,reason:'wrong_value:'+key})
    }
  })
}
