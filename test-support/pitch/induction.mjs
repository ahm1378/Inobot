import {reconcile,verify,probe,trial,analyze} from './reconcile.mjs'

// A bounded, explicit space of sixteen policies for the demonstration. These
// examples describe one business's contract, not universal accounting rules.
export const examples=[
  {label:'Count a duplicated row once',rows:[[1,1,'A','pay','12'],[1,1,'A','pay','12']],expected:12},
  {label:'Refunds subtract from the total',rows:[[1,1,'A','refund','12']],expected:-12},
  {label:'Do not reuse a superseded amount',rows:[[1,1,'A','pay','12'],[1,2,'A','pay','?']],expected:0}
]
export const policies=Array.from({length:16},(_,i)=>({deduplicate:!!(i&1),subtract:!!(i&2),noFallback:!!(i&4),voids:i&8?'latest':'filter'}))
const sum=result=>Object.values(result.totals).reduce((a,b)=>a+b,0)
function evaluate(policy,rows){
  let transformed=rows.filter(r=>policy.noFallback||r[4]!=='?').map(r=>r[3]==='refund'&&!policy.subtract?[r[0],r[1],r[2],'pay',r[4]]:r)
  if(!policy.deduplicate)transformed=transformed.map((r,i,all)=>all.findIndex(v=>v[0]===r[0]&&v[1]===r[1])===i?r:[Math.max(...rows.map(x=>x[0]))+1+i,...r.slice(1)])
  return sum(reconcile(transformed,policy.voids))
}
export function infer(observations=examples){
  return policies.filter(policy=>observations.every(s=>evaluate(policy,s.rows)===s.expected))
}
export function choose(value,answer){
  const remaining=infer([...examples,{rows:probe(value),expected:answer}])
  if(remaining.length!==1)return {ok:false,reason:'ambiguous'}
  const rule=remaining[0]
  return {rule,...verify(rule.voids,value)}
}
// Deterministic stress generator. This checker computes known answers by
// construction. It never uses the candidate to set expected values.
export function stress(rule,seed=1,n=1000){
  if(!Number.isSafeInteger(seed)||!Number.isInteger(n)||n>10000||n<1)throw Error('Batch size or seed out of range')
  let state=seed>>>0
  const rand=range=>{state=(Math.imul(state,1664525)+1013904223)>>>0;return Math.floor(state*range/4294967296)}
  let passed=0
  const failures=[]
  for(let i=0;i<n;i++){
    const rows=[],expected={totals:{A:0,B:0,C:0},bad:[],voided:[]}
    for(let id=1;id<=4+rand(8);id++){
      const group=()=>'ABC'[rand(3)]
      const store=group()
      const amount=1+rand(25000)
      const mode=rand(5)
      const prior=1+rand(4)
      for(let v=1;v<=prior;v++)rows.push([id,v,group(),rand(2)?'refund':'pay',String(1+rand(25000))])
      if(mode===0)expected.voided.push(id)
      else if(mode===1)expected.bad.push(id)
      else expected.totals[store]+=mode===2?-amount:amount
      rows.push([id,prior+1,store,mode===0?'void':mode===2?'refund':'pay',mode===1?'?':String(amount)])
      if(rand(2))rows.push([...rows.at(-1)])
    }
    for(let j=rows.length-1;j>0;j--){const k=rand(j+1);[rows[j],rows[k]]=[rows[k],rows[j]]}
    const actual=reconcile(rows,rule.voids)
    if(JSON.stringify(actual)===JSON.stringify(expected))passed++
    else if(failures.length<2)failures.push({rows,expected,actual})
  }
  return {seed,passed,total:n,failures}
}
export function receipt(amount,rule,run){
  const historical=analyze()
  return {demo:true,modelCallsInReplay:0,externalWrites:0,sourceTrial:trial.id,
    historical:{before:historical.before,after:historical.after,difference:historical.difference,affected:historical.conflicts.map(c=>c.id)},
    chosenRule:rule,counterexample:probe(amount),regression:verify(rule.voids,amount),stress:run}
}
