// Bundle only the supplied, trusted reconciliation engine. User rows always
// enter through the textarea, never through this template.
export function runnerHTML(rule,amount,engineSource){
  const policy=typeof rule==='string'?rule:rule?.voids
  if(!['latest','filter'].includes(policy)||typeof rule!=='string'&&
     !(rule.deduplicate===true&&rule.subtract===true&&rule.noFallback===true))throw TypeError('Unsupported rule')
  if(!['number','string'].includes(typeof amount)||!/^\d+$/.test(String(amount))||!Number.isSafeInteger(Number(amount)))throw TypeError('Invalid probe amount')
  if(typeof engineSource!=='string'||!engineSource.trim()||/<\/script/i.test(engineSource))throw TypeError('Invalid engine source')
  return String.raw`<!doctype html>
<html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; connect-src 'none'">
<title>Ledger review · Hamrah</title>
<style>
*{box-sizing:border-box}
:root{color:#151515;background:#f7f7f4;font:16px/1.5 system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;--line:#deded9;--lime:#d5f768;--muted:#575954}
body{margin:0 auto;width:min(1140px,93vw);padding-bottom:32px}
header,.bar,.actions,.check{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap}
header{padding:21px 0;border-bottom:1px solid var(--line);font-size:13px;font-weight:600}
.brand{font-size:20px;letter-spacing:-.7px;display:flex;align-items:center;gap:10px}
.mark{background:#121212;color:var(--lime);padding:3px 8px;border-radius:10px;display:inline-block;font-size:19px;line-height:1.4;font-weight:900}
h1,h2,p{margin:0}h1{font-size:clamp(35px,6.2vw,66px);letter-spacing:-.055em;line-height:1.08;margin:32px 0 12px}
h2{font-size:20px;letter-spacing:-.6px}
.lead{max-width:760px;color:var(--muted);font-size:17px}
main{display:grid;grid-template-columns:1.08fr 1fr;gap:18px;margin:26px 0 18px}
section{min-width:0;background:#fff;border:1px solid var(--line);border-radius:22px;padding:clamp(16px,2.4vw,27px)}
small,.muted,footer{font-size:14px;color:var(--muted)}
.bar{margin-bottom:14px}
button{border:1px solid #cccfc6;background:white;color:#181818;font:inherit;font-weight:600;font-size:14px;border-radius:100px;padding:10px 15px;cursor:pointer}
button:enabled:hover{border-color:#111;background:#f0f0eb}button:disabled{opacity:.5;cursor:default}
.primary{color:white;background:#141414;border-color:#141414}
.primary:enabled:hover{background:#343434}
:focus-visible{outline:3px solid #686863;outline-offset:3px}
textarea,code{font:14px/1.6 ui-monospace,Menlo,Consolas,monospace}
textarea{display:block;width:100%;margin:12px 0 14px;min-height:290px;resize:vertical;border-radius:13px;border:1px solid #292929;padding:16px;background:#171817;color:#fafaf7;caret-color:var(--lime)}
textarea[aria-invalid=true]{border:2px solid #141414}
.actions{justify-content:flex-start;gap:9px}
.status{background:#eeefeb;border-radius:14px;padding:16px;margin-bottom:12px;overflow-wrap:anywhere}
.status[data-ok=true]{background:var(--lime)}
.status strong{display:block;font-size:20px;font-weight:650;letter-spacing:-.6px}
.status p{font-size:14px;margin-top:3px}
table{width:100%;border-collapse:collapse;table-layout:fixed;font-variant-numeric:tabular-nums;font-size:15px}
th,td{text-align:right;border-bottom:1px solid var(--line);padding:9px 0;overflow-wrap:anywhere}
th:first-child,td:first-child{text-align:left;width:22%}
thead th{font-weight:500;color:var(--muted);font-size:13px}
tfoot th,tfoot td{font-weight:700}
summary{cursor:pointer;font-size:14px;font-weight:600;padding:13px 0}
.check{font-size:14px;padding:4px 0}
details{margin:10px 0 14px}
footer{padding:14px 0;border-top:1px solid var(--line)}
.caption{margin-top:11px;font-size:13px;color:var(--muted)}
@media(max-width:800px){main{grid-template-columns:1fr}header{font-size:12px}textarea{font-size:14px;min-height:240px;padding:10px}.lead{font-size:16px}}
</style></head>
<body>
<header><span class="brand"><span aria-hidden="true" class="mark">H</span>Hamrah</span><span>Experimental skill · Offline</span></header>
<h1>Review a ledger</h1>
<p class="lead">Paste transaction rows to compare the selected rule with an independent calculation. This file runs locally, with no network calls or saved sessions.</p>
<main>
<section aria-labelledby="inputHeading">
<div class="bar"><h2 id="inputHeading"><label for="ledger">Transaction rows</label></h2><small id="count"></small></div>
<p id="schema" class="muted">Use one JSON array of <code>[id, version, store, kind, amount]</code> rows. IDs and versions are positive integers. Stores are A, B or C. Use pay, refund or void. Quote each amount as digits in the same unit.</p>
<textarea id="ledger" spellcheck="false" autocorrect="off" autocomplete="off" autocapitalize="off" aria-describedby="schema reason" aria-invalid="false" rows="10"></textarea>
<div class="actions"><button id="sample">Load sample</button><button id="conflict">Inject contradiction</button></div>
<p class="caption">An exact duplicate counts once. Two different rows for the same ID and version block the review. Resolve any unknown amounts before exporting.</p>
</section>
<section aria-labelledby="reviewHeading">
<div class="bar"><h2 id="reviewHeading">Live comparison</h2><small id="policy"></small></div>
<div role="status" aria-live="polite" aria-atomic="true" class="status" id="status"><strong id="headline">Review pending</strong><p id="reason">Enable JavaScript to run this file.</p></div>
<table aria-label="Net amounts by store"><thead><tr><th>Store</th><th>Rule</th><th>Reference</th><th>Gap</th></tr></thead><tbody id="lines"></tbody><tfoot id="total"></tfoot></table>
<p class="caption" id="voids"></p>
<details><summary id="score">Regression checks</summary><div id="checks"></div></details>
<div class="actions"><button class="primary" id="result" disabled>Download result</button><button id="receipt" disabled>Download receipt</button></div>
<p class="caption">The receipt includes your input rows, both calculations and the eight checks. Both downloads are JSON files.</p>
</section>
</main>
<footer>The reference uses the highest version per transaction. A final void cancels the transaction. Refunds subtract from the store total. This experiment checks one ledger contract. Review the business rules before relying on any result.</footer>
<script>
${engineSource}

;(()=>{
  'use strict'
  const policy='${policy}',amount=${Number(amount)}
  const byId=id=>document.getElementById(id)
  const editor=byId('ledger')
  const sample=[
    [31,1,'A','pay','1200'],[32,1,'B','pay','620'],[33,1,'C','refund','90'],
    [32,2,'A','void','0'],[31,1,'A','pay','1200'],[34,1,'B','pay','375'],
    [35,1,'C','pay','500'],[35,2,'C','pay','520']
  ]
  const labels={reorder:'Reordered rows',duplicate:'Duplicate rows',void:'No revival after a void',unknown:'Unknown latest amount',refund:'Refund sign',transfer:'Store change',voidUnknown:'Void with an unknown amount',replace:'New payment after a void'}
  const tests=verify(policy,amount)
  byId('policy').textContent=policy==='latest'?'Latest version first':'Filter voids first'
  byId('score').textContent=tests.passed+' of '+tests.total+' regression checks passed'
  for(const check of tests.checks){
    const row=document.createElement('div')
    row.className='check'
    row.append(labels[check.id])
    const badge=document.createElement('strong')
    badge.textContent=check.ok?'Pass':'Fail'
    row.append(badge)
    byId('checks').append(row)
  }
  let approved=null, input=null
  function state(ok,headline,message){
    byId('status').dataset.ok=String(ok)
    byId('headline').textContent=headline
    byId('reason').textContent=message
    byId('result').disabled=byId('receipt').disabled=!ok
  }
  function parseRows(text){
    if(text.length>1000000)throw Error('Use fewer than one million characters in this local review.')
    let data
    try{data=JSON.parse(text)}catch{throw Error('Paste a valid JSON array. Use double quotes around the store, kind and amount.')}
    if(!Array.isArray(data)||!data.length)throw Error('Supply a non-empty array of transaction rows.')
    if(data.length>5000)throw Error('This review supports up to 5,000 rows. Keep all versions of an ID together.')
    const numeric=text.replace(/"(?:\\.|[^"\\])*"/g,'')
    if(/[.eE]/.test(numeric))throw Error('Use whole decimal integers for IDs and versions, without exponent notation.')
    const seen=new Map()
    for(const [index,row] of data.entries()){
      const at='Row '+(index+1)+'. '
      if(!Array.isArray(row)||row.length!==5)throw Error(at+'Use exactly five fields in a row.')
      const [id,v,store,kind,value]=row
      if(!Number.isSafeInteger(id)||id<1||!Number.isSafeInteger(v)||v<1)throw Error(at+'ID and version must be positive safe integers.')
      if(!['A','B','C'].includes(store))throw Error(at+'Unknown store. Use A, B or C.')
      if(!['pay','refund','void'].includes(kind))throw Error(at+'Unknown transaction kind. Use pay, refund or void.')
      if(value==='?')throw Error(at+'Unknown amount. Confirm the value before exporting.')
      if(typeof value!=='string'||!/^\d+$/.test(value)||!Number.isSafeInteger(Number(value)))throw Error(at+'Amount must be a quoted non-negative integer within the safe range.')
      const key=id+':'+v
      if(seen.has(key)&&JSON.stringify(data[seen.get(key)])!==JSON.stringify(row))throw Error('Rows '+(seen.get(key)+1)+' and '+(index+1)+' disagree on ID '+id+', version '+v+'. Resolve the contradiction first.')
      seen.set(key,index)
    }
    return data
  }
  function line(container,title,left,right){
    const tr=document.createElement('tr')
    const heading=document.createElement('th')
    heading.scope='row'
    heading.textContent=title
    tr.append(heading)
    for(const val of [left,right,BigInt(left)-BigInt(right)]){
      const cell=document.createElement('td')
      cell.textContent=val.toLocaleString('en-US')
      tr.append(cell)
    }
    byId(container).append(tr)
  }
  function update(){
    approved=null;input=null
    byId('conflict').disabled=true
    for(const id of ['count','voids','lines','total'])byId(id).replaceChildren()
    const source=editor.value
    try{
      const data=parseRows(source)
      const result=reconcile(data,policy)
      const reference=ledgerOracle(data)
      const match=sameLedger(result,reference)
      for(const shop of ['A','B','C'])line('lines',shop,result.totals[shop],reference.totals[shop])
      const sum=r=>Object.values(r.totals).reduce((a,v)=>a+BigInt(v),0n)
      line('total','Net',sum(result),sum(reference))
      input=data
      byId('count').textContent=data.length+' rows · '+new Set(data.map(row=>row[0])).size+' IDs'
      byId('conflict').disabled=data.length>=5000
      byId('voids').textContent='Voided IDs · Rule '+(result.voided.join(', ')||'none')+' · Reference '+(reference.voided.join(', ')||'none')
      editor.setAttribute('aria-invalid','false')
      if(!match)return state(false,'Results differ','The rule disagrees with the reference. Downloads are locked.')
      if(!tests.ok)return state(false,'Rule check failed','The totals match here, but the selected rule failed a regression check. Downloads are locked.')
      approved={source,result,receipt:{experimental:true,policy,probeAmount:amount,rows:data,result,reference,checks:tests.checks}}
      state(true,'Ready to export','Store totals and transaction statuses agree. All eight rule checks passed.')
    }catch(error){
      editor.setAttribute('aria-invalid','true')
      state(false,'Review stopped',error.message)
    }
  }
  function load(rows){
    editor.value='[\n'+rows.map(row=>'  '+JSON.stringify(row)).join(',\n')+'\n]'
    update()
  }
  function save(key){
    if(!approved||approved.source!==editor.value)return update()
    const url=URL.createObjectURL(new Blob([JSON.stringify(approved[key],null,2)],{type:'application/json'}))
    const link=document.createElement('a')
    link.href=url;link.download='hamrah-'+key+'.json'
    link.click()
    setTimeout(()=>URL.revokeObjectURL(url),2000)
  }
  editor.addEventListener('input',update)
  byId('result').onclick=()=>save('result')
  byId('receipt').onclick=()=>save('receipt')
  byId('sample').onclick=()=>load(sample)
  byId('conflict').onclick=()=>{
    if(!input)return
    const copy=input[0].slice()
    copy[4]=copy[4]==='0'?'1':'0'
    load([...input,copy])
  }
  load(sample)
})()
</scr${'ipt'}></body></html>`
}
