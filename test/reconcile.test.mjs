import test from 'node:test'
import assert from 'node:assert/strict'
import {trial,analyze,reconcile,shrink,probe,verify} from '../test-support/pitch/reconcile.mjs'

test('the replay reproduces both original chat artifacts, including voided and unknown IDs',()=>{
  const result=analyze()
  assert.equal(trial.rows.length,33)
  assert.equal(new Set(trial.rows.map(row=>row[0])).size,16)
  assert.deepEqual(result.before,trial.first)
  assert.deepEqual(result.after,trial.repeat)
  assert.deepEqual(result.delta,{A:0,B:0,C:11510})
  assert.equal(result.totalBefore,15597)
  assert.equal(result.totalAfter,4087)
  assert.equal(result.difference,11510)
  assert.deepEqual(result.conflicts.map(({id,amount})=>[id,amount]),[[105,5850],[116,5660]])
  assert.equal(result.conflicts.reduce((s,c)=>s+c.amount,0),result.difference)
  assert.deepEqual(result.after.bad,[107,113,114])
  assert.deepEqual(result.after.voided,[103,105,115,116])
})

test('shrink removes unrelated versions and redundant rows until every row is necessary',()=>{
  const report=analyze()
  for(const rows of [report.witness,...report.conflicts.map(c=>c.rows)]){
    assert.equal(rows.length,2)
    assert.notDeepEqual(reconcile(rows,'filter'),reconcile(rows,'latest'))
    for(const entry of rows){
      assert.ok(trial.rows.some(row=>JSON.stringify(row)===JSON.stringify(entry)))
      const rest=rows.filter(r=>r!==entry)
      assert.deepEqual(reconcile(rest,'filter'),reconcile(rest,'latest'))
    }
  }
  assert.deepEqual(shrink(trial.rows.slice().reverse()),report.witness)
  assert.deepEqual(shrink([trial.rows[0]]),[])
  assert.deepEqual(shrink([]),[])
})

test('synthetic refund and unknown with unseen IDs reveal independent failures even when some totals match',()=>{
  const records=[
    [880,3,'A','void','?'],[881,2,'A','pay','?'],[880,1,'C','pay','120'],
    [881,3,'A','void','2'],[880,2,'B','refund','73'],[882,1,'C','pay','45']
  ]
  const report=analyze(records)
  assert.deepEqual(report.delta,{A:0,B:-73,C:0})
  assert.equal(report.difference,-73)
  assert.deepEqual(report.witness,[[880,2,'B','refund','73'],[880,3,'A','void','?']])
  assert.deepEqual(report.conflicts.map(c=>c.amount),[-73,null])
  assert.deepEqual(report.before.bad,[881])
  assert.deepEqual(report.after.voided,[880,881])
  assert.deepEqual(report.after.totals,{A:0,B:0,C:45})
  assert.deepEqual(analyze(records.concat(records)).witness,report.witness)
})

test('sale slider affects generated probes only and duplicate/order checks stay invariant',()=>{
  const history=JSON.stringify(trial)
  for(const amount of [0,1,'5850',95923,150000]){
    const pair=probe(amount)
    assert.ok(!trial.rows.some(r=>r[0]===pair[0][0]))
    assert.equal(analyze(pair).difference,Number(amount))
    const old=verify('filter',amount),current=verify('latest',amount)
    assert.equal(old.ok,false)
    assert.equal(current.ok,true)
    assert.equal(old.passed,6)
    assert.equal(current.passed,8)
    assert.deepEqual(old.checks.filter(t=>!t.ok).map(t=>t.id),['void','voidUnknown'])
    for(const [i,t] of current.checks.entries()){
      assert.deepEqual(t.expected,old.checks[i].expected)
      assert.deepEqual(t.actual,t.expected)
      assert.deepEqual(t.actual,reconcile(t.rows.slice().reverse()))
      assert.deepEqual(t.actual,reconcile(t.rows.concat(t.rows)))
    }
    pair[0][4]='42'
    assert.equal(probe(amount)[0][4],String(amount))
  }
  assert.equal(JSON.stringify(trial),history)
})

test('contradictory inputs and unsafe amounts stop instead of silently choosing a row',()=>{
  for(const value of [-1,1.3,NaN,'','1e9',null,Number.MAX_SAFE_INTEGER+1])assert.throws(()=>probe(value))
  assert.throws(()=>verify('unknown'))
  assert.throws(()=>reconcile([[1,1,'A','pay','1'],[1,1,'A','void','1']]))
  assert.throws(()=>reconcile([[1,1,'D','pay','100']]))
  assert.throws(()=>reconcile([[1,1,'A','pay',String(Number.MAX_SAFE_INTEGER)],[2,1,'A','pay','1']]))
  assert.deepEqual(analyze([]).conflicts,[])
})
