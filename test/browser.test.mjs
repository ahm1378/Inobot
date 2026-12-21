import {test} from 'node:test'
import assert from 'node:assert/strict'
import {browserURL,browserAsset} from '../api/public-page.mjs'
import {createBrowser} from '../api/browser.mjs'
import {catalog,parseCall} from '../api/tools.mjs'
import {Resolver} from 'node:dns/promises'
import {Readable} from 'node:stream'
import {EventEmitter} from 'node:events'
import https from 'node:https'

const site='https://www.iana.org/help/example-domains'
const second='https://www.iana.org/news'
const keys={BROWSER_TOKEN_1:'a'.repeat(64),BROWSER_TOKEN_2:'b'.repeat(64),BROWSER_TOKEN_3:'c'.repeat(64)}
function setup(t){
  const paths=[],connected=[],closed=[]
  let route
  const w=createBrowser({env:keys,slotFor:uid=>({one:1,two:2})[uid],
    asset:async(url,type)=>{paths.push([url,type]);return {body:Buffer.from('abc'),headers:{'content-type':'text/html'}}},
    connect:async endpoint=>{
      connected.push(endpoint)
      let current='about:blank'
      const f={}
      const page={
        setDefaultTimeout(){},mainFrame:()=>f,url:()=>current,
        screenshot:async()=>Buffer.from('local '+current),
        evaluate:async()=>({text:'report',title:'source',links:[{label:'next',href:second},{label:'no',href:'http://localhost/'}]}),
        goto:async url=>{
          current=url
          const ok=await route(url)
          return {ok:()=>ok}
        }
      }
      const context={on(){},newPage:async()=>page,routeWebSocket:async()=>{},
        route:async(_,handle)=>{route=async(url,method='GET',type='document',frame=f)=>{
          let allowed=false
          await handle({request:()=>({url:()=>url,method:()=>method,frame:()=>frame,resourceType:()=>type}),
            fulfill:async()=>{allowed=true},abort:async()=>{}})
          return allowed
        }}}
      return {on(){},newContext:async opts=>{assert.equal(opts.javaScriptEnabled,false);assert.equal(opts.acceptDownloads,false);return context},
        close:async()=>closed.push(endpoint)}
    }
  })
  t.after(()=>w.close())
  return {w,paths,connected,closed,route:(...args)=>route(...args)}
}

test('reader connects only to the account slot and drops frames after close',async t=>{
  const {w,connected,closed}=setup(t)
  assert.equal(w.status('unknown').enabled,false)
  await assert.rejects(w.action('unknown',{kind:'open',url:site}),{status:409})
  const data=await w.action('one',{kind:'open',url:site})
  assert.equal(data.links.length,1)
  assert.deepEqual(connected,['ws://browse1:7900/'+keys.BROWSER_TOKEN_1])
  assert.equal(await w.frame('two'),null)
  assert.throws(()=>w.preview('two',data.links[0].ref))
  assert.equal((await w.frame('one')).toString(),'local '+site)
  await w.stop('one')
  assert.equal(await w.frame('one'),null)
  assert.equal(closed.length,1)
})
test('links and approval are bound to the current source, not a stale screen',async t=>{
  const {w}=setup(t)
  const {links:[{ref}]}=await w.action('one',{kind:'open',url:site})
  const tools=()=>catalog({devices:{list:()=>[]},screens:{browser:w,status:()=>({cloud:true})},store:{read:()=>null},channels:{status:()=>({gmail:{}})}},'one','assistant','browser')
  const call={function:{name:'browser_follow',arguments:JSON.stringify({ref})}}
  const a=parseCall(tools(),call)
  assert.deepEqual(a.args,{ref,url:second})
  await tools().browser_follow.run(a.args)
  assert.throws(()=>parseCall(tools(),call))
  await assert.rejects(w.action('one',{kind:'read',url:site}),{status:409})
  assert.equal((await w.action('one',{kind:'back'})).url,site)
  await assert.rejects(w.action('one',{kind:'follow',ref,url:site}),{status:409})
})
test('reader blocks unauthorized navigation, scripts, frames, form posts and private URLs',async t=>{
  const {w,paths,route}=setup(t)
  for(const raw of ['http://example.org','https://127.0.0.1/', 'https://app.inobot.example/login','https://site.test/a',
    'https://user:pass@news.org/',site+'?token=abc',site+'?password=abc',site+'?code=x','https://[::1]/'])assert.throws(()=>browserURL(raw))
  await w.action('one',{kind:'open',url:site})
  for(const args of [[site,'POST'],[site,'GET','script'],[site,'GET','image',{}],[second],['https://169.254.169.254/','GET','image']]){
    assert.equal(await route(...args),false)
  }
  assert.equal(paths.length,1)
  assert.equal(await route(second,'GET','stylesheet'),true)
  await assert.rejects(w.action('one',{kind:'text',text:'not a form'}),{status:400})
})
test('redirect revalidation and mixed private DNS answers fail before a second request',async t=>{
  let addresses=['93.184.216.34'],calls=0
  t.mock.method(Resolver.prototype,'resolve4',async()=>addresses)
  t.mock.method(Resolver.prototype,'resolve6',async()=>[])
  t.mock.method(https,'get',(opts,cb)=>{
    assert.equal(opts.headers.Cookie,undefined)
    assert.equal(opts.headers.Authorization,undefined)
    const result=Readable.from([])
    result.headers={location:'https://169.254.169.254/'}
    result.statusCode=302
    calls++;queueMicrotask(()=>cb(result))
    return new EventEmitter()
  })
  await assert.rejects(browserAsset(site,'document',AbortSignal.timeout(1000)),{status:400})
  addresses.push('192.168.1.1')
  await assert.rejects(browserAsset(site,'document',AbortSignal.timeout(1000)),{status:400})
  assert.equal(calls,1)
})
