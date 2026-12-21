import {test} from 'node:test'
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {openStore} from '../api/store.mjs'
import {createSites,validateSite} from '../api/sites.mjs'

const html=`<!doctype html>
<html lang="fa" dir="rtl"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>حساب میز</title><style>
:root {color-scheme:light dark} main {display:grid;gap:1em}
@media (max-width:500px){main{padding:10px}}
</style></head>
<body><header><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M1 1L12 12" /></svg>
<h1>حساب میز</h1></header>
<main><label>مبلغ<input type="number" id="amount" value="120"></label>
<label>درصد<input type="range" id="tip" value="10"></label><output id="result"></output></main>
<script>
const amount=document.querySelector('#amount'), tip=document.getElementById('tip')
function calculate() {
  const total=Number(amount.value)*(1+Number(tip.value)/100)
  document.querySelector('#result').textContent=total.toLocaleString('fa-IR')
}
;[amount,tip].forEach(field=>field.addEventListener('input',calculate))
calculate()
</script></body></html>\n`
const sha=s=>createHash('sha256').update(s).digest('hex')
const baseUrl='https://hamrah.example'
function setup(t) {
  const dir=mkdtempSync(join(tmpdir(),'hamrah-sites-test-'))
  let store
  function start() {
    store=openStore(dir,{})
    return createSites(store,{baseUrl})
  }
  t.after(()=>{store.db.close();rmSync(dir,{recursive:true,force:true})})
  return {sites:start(),database:()=>store,reopen(){store.db.close();return start()}}
}
function response(sites,path,method='GET') {
  const res={headers:{},setHeader(k,v){this.headers[k.toLowerCase()]=v},end(body){this.body=body;this.ended=true}}
  const matched=sites.serve({method},res,path)
  return {...res,matched}
}

test('validates UTF-8 bytes exactly and never executes submitted calculator code',()=>{
  assert.equal(validateSite(html),sha(html))
  assert.notEqual(validateSite(html.trim()),sha(html))
  const script='<h1>Test</h1><script>throw Error("do not run")</script>'
  assert.equal(validateSite(script),sha(script))
  const raster='<main><img alt="local" src="data:image/png;base64,QUJD"></main>'
  assert.equal(validateSite(raster),sha(raster))
  assert.throws(()=>validateSite('<p>'+'س'.repeat(62000)+'</p>'),{status:413})
})
test('rejects external assets, forms, navigation, active markup and secrets',()=>{
  for (const snippet of [
    '<a href="/api/profile">click</a>','<iframe srcdoc="test"></iframe>','<object data="app"></object>',
    '<form><button>Send</button></form>','<input type="password">','<button formaction="/send">Go</button>',
    '<base href="https://else.example/">','<meta http-equiv="refresh" content="0;url=/api">',
    '<link rel="preconnect" href="//other.test">','<script src="/other.js"></script>',
    '<img src="&#x2f;&#x2f;host/x">','<img src="data:image/svg+xml;base64,QUJD">',
    '<svg><use href="/icon"></use></svg>','<svg><foreignObject>bad</foreignObject></svg>',
    '<button onclick="doIt()">Click</button>','<a ping="/api">click</a>',
    '<style>@import "/x.css"</style>','<div style="background:url(/api)"></div>',
    '<style>p{background:u/**/rl(//pic)}</style>','<style>p{background:image-set("a" 1x)}</style>',
    '<p>token=private123</p>','<p>password&#58; value</p>','<p>xoxb-'+'example'.repeat(5)+'</p>',
    ...['location="/api"','fetch("/api")','new WebSocket("wss://evil.test")','new RTCPeerConnection()',
      'document.cookie','document["loc"+"ation"]="/api"','document.write("x")','navigator.sendBeacon("/api")',
      'document.body.innerHTML="..."','import("./abc.js")','window.open("/")','localStorage.getItem("test")',
      'let =','eval("1")'].map(s=>'<script>'+s+'</script>')
  ]) assert.throws(()=>validateSite('<main>Hello</main>'+snippet),{status:400},snippet)
})
test('seals standalone metadata, publishes once per owner and turn, and survives reopen',t=>{
  const {sites,database,reopen}=setup(t)
  const result=sites.publish('_demo','turn-one',html)
  assert.deepEqual(result,{turn:'turn-one',url:result.url,hash:sha(html)})
  assert.match(result.url,/^https:\/\/hamrah\.example\/s\/[a-zA-Z0-9_-]{32}$/)
  assert.deepEqual(sites.publish('_demo','turn-one',html),result)
  assert.throws(()=>sites.publish('_demo','turn-one',html+' '),{status:409})
  assert.equal(sites.get('other','turn-one'),null)
  assert.equal(sites.remove('other','turn-one'),false)
  const db=database()
  assert.deepEqual(db.all('PRAGMA foreign_key_list(sites)'),[])
  const row=db.get('SELECT * FROM sites')
  assert.ok(!JSON.stringify(row).includes(result.url.split('/').pop()))
  assert.ok(!Buffer.from(row.content).includes('calculate'))
  assert.ok(!Buffer.from(row.metadata).includes(result.hash))
  const second=sites.publish('other','turn-one',html)
  assert.notEqual(result.url,second.url)
  assert.deepEqual(sites.list('other'),[second])
  const restored=reopen()
  assert.deepEqual(restored.get('_demo','turn-one'),result)
  assert.deepEqual(restored.list('_demo'),[result])
  assert.equal(response(restored,new URL(result.url).pathname).body,html)
})
test('serves only public GET and HEAD with restrictive headers, and revokes immediately',t=>{
  const {sites}=setup(t)
  const path=new URL(sites.publish('a','1',html).url).pathname
  const get=response(sites,path)
  assert.equal(get.matched,true)
  assert.equal(get.statusCode,200)
  assert.equal(get.body,html)
  assert.equal(get.headers['content-length'],Buffer.byteLength(html))
  assert.equal(get.headers['content-type'],'text/html; charset=utf-8')
  const csp=get.headers['content-security-policy']
  for (const rule of ['sandbox allow-scripts',"default-src 'none'","connect-src 'none'","form-action 'none'",
    "frame-ancestors 'none'","base-uri 'none'","img-src data:","script-src 'unsafe-inline'"]) assert.ok(csp.includes(rule))
  assert.doesNotMatch(csp,/allow-same-origin|allow-popups|allow-forms|unsafe-eval|https:/)
  assert.match(get.headers['cache-control'],/no-store/)
  assert.equal(get.headers['referrer-policy'],'no-referrer')
  const head=response(sites,path,'HEAD')
  assert.equal(head.body,undefined)
  assert.deepEqual(head.headers,get.headers)
  assert.equal(response(sites,path,'POST').matched,false)
  assert.equal(response(sites,'/api/sites').matched,false)
  assert.equal(response(sites,path+'/extra').statusCode,404)
  assert.equal(sites.remove('a','1'),true)
  assert.equal(sites.get('a','1'),null)
  assert.equal(response(sites,path).statusCode,404)
  assert.equal(response(sites,path,'HEAD').statusCode,404)
  assert.notEqual(new URL(sites.publish('a','1',html).url).pathname,path)
  assert.equal(response(sites,path).statusCode,404)
})
