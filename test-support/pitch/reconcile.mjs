// Synthetic ledger in original order and the two observed chat artifacts.
// The two policies below replay those outcomes without any remote calls.
export const trial = Object.freeze({
  id: "06144dda1dc1-invoices-01",
  firstCost: 0.004652927,
  repeatCost: 0.00768296,
  firstMs: 34004,
  repeatMs: 22701,
  first: {"totals":{"A":754,"B":-817,"C":15660},"bad":[107,113,114],"voided":[103,115]},
  repeat: {"totals":{"A":754,"B":-817,"C":4150},"bad":[107,113,114],"voided":[103,105,115,116]},
  rows: [
    [115,1,"C","void","706"],
    [102,2,"C","pay","4889"],
    [101,1,"C","pay","3394"],
    [112,1,"B","refund","3669"],
    [116,3,"A","void","2734"],
    [109,1,"C","refund","5697"],
    [108,2,"A","pay","2887"],
    [115,1,"C","void","706"],
    [107,1,"A","pay","3766"],
    [116,3,"A","void","2734"],
    [105,2,"A","void","1502"],
    [103,1,"A","void","510"],
    [103,2,"B","void","5149"],
    [104,1,"A","refund","5657"],
    [107,2,"A","pay","3010"],
    [111,1,"A","refund","3858"],
    [103,2,"B","void","5149"],
    [106,1,"A","pay","4228"],
    [104,2,"C","refund","1988"],
    [108,3,"A","pay","384"],
    [105,1,"C","pay","5850"],
    [101,2,"B","pay","2852"],
    [102,1,"B","pay","508"],
    [114,1,"B","pay","?"],
    [109,2,"C","refund","2260"],
    [107,3,"C","pay","?"],
    [101,2,"B","pay","2852"],
    [110,1,"A","pay","2871"],
    [108,1,"A","refund","1643"],
    [116,1,"C","void","5614"],
    [116,2,"C","pay","5660"],
    [110,2,"C","pay","3509"],
    [113,1,"B","pay","?"]
  ]
})
for(const item of trial.rows)Object.freeze(item)
Object.freeze(trial.rows)
for(const result of [trial.first,trial.repeat]){
  Object.freeze(result.totals)
  Object.freeze(result.bad)
  Object.freeze(result.voided)
  Object.freeze(result)
}

const ledgerStores=['A','B','C']
const ascendingLedgerId=(a,b)=>a-b
const compareLedgerRows=(a,b)=>a[0]-b[0]||a[1]-b[1]
function ledgerAmount(value){
  if(!['number','string'].includes(typeof value)||!/^\d+$/.test(String(value))||!Number.isSafeInteger(Number(value)))throw new RangeError('Expected a non-negative integer amount')
  return Number(value)
}
function validateLedger(rows){
  if(!Array.isArray(rows))throw new TypeError('Expected ledger rows')
  const known=new Map()
  for(const row of rows){
    if(!Array.isArray(row)||row.length!==5)throw new TypeError('Expected five fields')
    const [id,v,store,kind,amount]=row
    if(!Number.isSafeInteger(id)||id<1||!Number.isSafeInteger(v)||v<1||!ledgerStores.includes(store)||
       !['void','pay','refund'].includes(kind)||typeof amount!=='string')throw new TypeError('Invalid transaction')
    if(amount!=='?')ledgerAmount(amount)
    const key=id+':'+v
    const repr=JSON.stringify(row)
    if(known.has(key)&&known.get(key)!==repr)throw new Error('Contradictory rows with the same version')
    known.set(key,repr)
  }
}
function ledgerInteger(n){
  if(!Number.isSafeInteger(n))throw new RangeError('Unsafe total')
  return n
}

// Candidate implementation. Each policy chooses a winner in one streaming pass.
// Under "filter" a void only wins if the id never had a non-void row.
export function reconcile(rows,policy='latest'){
  validateLedger(rows)
  if(policy!=='filter'&&policy!=='latest')throw new TypeError('Unknown policy')
  const winners=new Map()
  for(const row of rows){
    const prev=winners.get(row[0])
    if(policy==='filter'&&prev&&(prev[3]==='void')!==(row[3]==='void')){
      if(row[3]!=='void')winners.set(row[0],row)
    }else if(!prev||row[1]>prev[1])winners.set(row[0],row)
  }
  const totals={A:0,B:0,C:0},bad=[],voided=[]
  for(const [id,,store,kind,amount] of winners.values()){
    if(kind==='void')voided.push(id)
    else if(amount==='?')bad.push(id)
    else totals[store]=ledgerInteger(totals[store]+(kind==='pay'?1:-1)*Number(amount))
  }
  return {totals,bad:bad.sort(ascendingLedgerId),voided:voided.sort(ascendingLedgerId)}
}

// Independent acceptance rule: group by ID, rank by version, then sum by store.
// No policy parameter, candidate functions, captured totals or answer lookup.
function ledgerOracle(rows){
  const finalRows=Array.from(new Set(rows.map(r=>r[0]))).sort(ascendingLedgerId)
    .map(id=>rows.filter(r=>r[0]===id).sort((a,b)=>b[1]-a[1])[0])
  const active=finalRows.filter(r=>r[3]!=='void')
  const known=active.filter(r=>r[4]!=='?')
  const totals=Object.fromEntries(ledgerStores.map(store=>{
    const sum=known.filter(r=>r[2]===store)
      .reduce((acc,r)=>acc+(r[3]==='refund'?-BigInt(r[4]):BigInt(r[4])),0n)
    return [store,ledgerInteger(Number(sum))]
  }))
  return {totals,bad:active.filter(r=>r[4]==='?').map(r=>r[0]),voided:finalRows.filter(r=>r[3]==='void').map(r=>r[0])}
}
const sameLedger=(a,b)=>JSON.stringify(a)===JSON.stringify(b)
const ledgerDisagrees=rows=>!sameLedger(reconcile(rows,'filter'),reconcile(rows,'latest'))

// Delete irrelevant rows to a fixed point. Prefer retaining the latest versions
// of one ID. A single row cannot distinguish the two policies, so a pair is minimal.
export function shrink(rows){
  if(!ledgerDisagrees(rows))return []
  let active=rows.slice().sort((a,b)=>b[0]-a[0]||a[1]-b[1])
  let i=0
  while(i<active.length){
    const rest=active.slice(0,i).concat(active.slice(i+1))
    if(ledgerDisagrees(rest)){active=rest;i=0}
    else i++
  }
  return active.sort(compareLedgerRows).map(row=>row.slice())
}

export function analyze(rows=trial.rows){
  const before=reconcile(rows,'filter')
  const after=reconcile(rows,'latest')
  const delta=Object.fromEntries(ledgerStores.map(k=>[k,ledgerInteger(before.totals[k]-after.totals[k])]))
  const totalBefore=ledgerInteger(Object.values(before.totals).reduce((a,b)=>a+b,0))
  const totalAfter=ledgerInteger(Object.values(after.totals).reduce((a,b)=>a+b,0))
  const conflicts=[]
  for(const id of [...new Set(rows.map(r=>r[0]))].sort(ascendingLedgerId)){
    const pair=shrink(rows.filter(r=>r[0]===id))
    if(!pair.length)continue
    const [, ,store,kind,value]=pair[0]
    const amount=value==='?'?null:(kind==='refund'?-1:1)*Number(value)
    conflicts.push({id,store,amount,rows:pair})
  }
  return {before,after,delta,totalBefore,totalAfter,difference:ledgerInteger(totalBefore-totalAfter),conflicts,witness:shrink(rows)}
}

// Derive a new transaction from the historical witness. Slider changes only
// the hypothetical sale amount, never the source ledger or observed totals.
const exampleLedgerRows=shrink(trial.rows)
const exampleSale=Number(exampleLedgerRows[0][4])
const freshLedgerId=Math.max(...trial.rows.map(r=>r[0]))+1
export function probe(amount=exampleSale){
  const [sale,cancel]=exampleLedgerRows
  return [[freshLedgerId,1,sale[2],'pay',String(ledgerAmount(amount))],
          [freshLedgerId,2,cancel[2],'void',cancel[4]]]
}

export function verify(policy='latest',amount=exampleSale){
  const [sale,cancel]=probe(amount)
  const [id,,store,,value]=sale
  const alternate=ledgerStores.find(s=>s!==store)
  const offset=[id+1,1,store,'refund','17']
  const baseline=[sale,offset]
  const original=reconcile(baseline,policy)
  const variants=[
    ['reorder',[offset,sale],true],
    ['duplicate',[sale,offset,sale,offset],true],
    ['void',[sale,cancel]],
    ['unknown',[sale,[id,2,store,'pay','?']]],
    ['refund',[sale,[id,2,store,'refund',value]]],
    ['transfer',[[id,2,alternate,'pay',value],sale]],
    ['voidUnknown',[sale,[id,2,store,'void','?']]],
    ['replace',[sale,cancel,[id,3,store,'pay',value]]]
  ]
  const checks=variants.map(([id,rows,invariant])=>{
    const actual=reconcile(rows,policy)
    const expected=ledgerOracle(rows)
    const ok=sameLedger(actual,expected)&&(!invariant||sameLedger(actual,original))
    return {id,ok,rows:rows.map(r=>r.slice()),actual,expected}
  })
  const passed=checks.filter(check=>check.ok).length
  return {passed,total:checks.length,checks,ok:passed===checks.length}
}
