import test from 'node:test'
import assert from 'node:assert/strict'
import {existsSync} from 'node:fs'
import {firefox,chromium} from 'playwright'
import {catalog,parseCall} from '../api/tools.mjs'
import {pageAction} from '../computer/page.mjs'

const uid='alice'
const query='PhD machine learning'
const search='https://www.linkedin.com/jobs/search/?keywords=PhD+machine+learning'
const title='Machine learning PhD'
const state={uid,id:'turn',input:'در لینکدین دنبال '+query+' بگرد'}
const call=args=>({function:{name:'search_linkedin_jobs',arguments:JSON.stringify(args)}})
const context=computer=>({channels:{status:()=>({gmail:{}})},store:{read:()=>null},devices:{list:()=>[]},
  screens:{computer,status:()=>({cloud:false})}})

test('LinkedIn search is explicitly requested, one-user only, and uses literal public terms',async()=>{
  const actions=[]
  let view={login:false,jobs:[{title,id:'4538',tracking:'PRIVATE'},{title:'Duplicate',id:'4538'},{id:'12/evil',title:'Bad'},
    {title:'me@example.org',id:'343'},{title:'otp 123456',id:'45'}],profile:'PRIVATE'}
  const computer={
    slotForUser:id=>id===uid?1:null,
    use:async(owner,signal,fn)=>{
      assert.equal(owner,uid)
      signal.throwIfAborted()
      return fn(action=>{actions.push(action);return action.kind==='open'?{ok:true}:view})
    }
  }
  const known=(s=state,target,owner=uid)=>catalog(context(computer),owner,'assistant',target,s)
  for(const tools of [known({...state,input:'اپلای'}),known(state,'browser'),known(state,'cloud'),known(state,undefined,'bob')])
    assert.equal(tools.search_linkedin_jobs,undefined)
  const tools=known()
  for(const args of [{query:'taken from my CV'},{query:'machine learn'},{query:'john@example.edu'},{query,url:'https://example.org'}])
    assert.throws(()=>parseCall(tools,call(args)))
  assert.equal(actions.length,0)
  const {args}=parseCall(tools,call({query}))
  assert.equal(args.url,search)
  const run=()=>tools.search_linkedin_jobs.run(args)
  assert.deepEqual(await run(),{status:'found',results:[{title,url:'https://www.linkedin.com/jobs/view/4538/'}]})
  assert.deepEqual(actions,[{kind:'open',url:search},{kind:'linkedin_jobs',query}])
  for(const [sample,status] of [[{login:true,jobs:view.jobs},'login_required'],[{login:false,jobs:[]},'no_visible_jobs'],[{title:'PRIVATE'},'unavailable']]){
    view=sample
    assert.deepEqual(await run(),{status,results:[]})
  }
  assert.equal(known({...state,input:'لنکدین برای یادگیری ماشین'}).search_linkedin_jobs.prepare({query:'یادگیری ماشین'}).query,'یادگیری ماشین')
  assert.throws(()=>known({...state,input:'LinkedIn password=secret'}).search_linkedin_jobs.prepare({query:'password=secret'}))
})

const executablePath=process.env.TEST_CHROMIUM_EXECUTABLE
test('visible LinkedIn cards only, with private login handoff and canonical public job IDs',
  {skip:!executablePath&&!existsSync(firefox.executablePath())},async t=>{
  let browser
  try{browser=executablePath?await chromium.launch({executablePath}):await firefox.launch()}
  catch(error){
    if(error.message.includes('Could not find profile folder'))return t.skip('Firefox temporary profiles unavailable')
    throw error
  }
  t.after(()=>browser.close())
  const page=await browser.newPage({serviceWorkers:'block'})
  await page.context().route('**/*',route=>route.fulfill({contentType:'text/html',body:'<main></main>'}))
  await page.goto(search)
  const inspect=()=>pageAction(page,{kind:'linkedin_jobs',query})
  const html=`<aside><a href="/jobs/view/444">PRIVATE</a></aside>
    <main>
      <p>My private inbox</p><input value="PRIVATE"><nav><a href="/jobs/view/445">PRIVATE</a></nav>
      <ul class="jobs-search__results-list">
        <li><a href="/jobs/view/456/?trackingId=PRIVATE"><span aria-hidden="true"><strong>${title}</strong></span></a></li>
        <li class="base-card"><a href="https://www.linkedin.com/jobs/view/research-fellow-789?trk=PRIVATE" class="base-card__full-link">View job</a><h3 class="base-search-card__title">Research fellow</h3></li>
        <li><a href="/jobs/view/456/">Duplicate</a></li>
        <li hidden><a href="/jobs/view/111/">Not visible</a></li>
        <li><a href="https://www.linkedin.com.other.example.org/jobs/view/222/">Wrong host</a></li>
        <li><a href="/jobs/view/112/">me@example.org</a></li>
        <li><a href="/jobs/view/333/extra">Unexpected path</a></li>
        <li><a href="/jobs/view/33/">CODE 123456</a></li>
        <li style="margin-top:1400px"><a href="/jobs/view/116">Offscreen</a></li>
      </ul>
    </main>`
  await page.setContent(html)
  assert.deepEqual(await inspect(),{login:false,jobs:[{title,id:'456'},{title:'Research fellow',id:'789'}]})
  await assert.rejects(pageAction(page,{kind:'linkedin_jobs',query:'another request'}),{code:'stale'})
  await page.setContent('<input type="password" value="PRIVATE">'+html)
  assert.deepEqual(await inspect(),{login:true,jobs:[]})
  await page.goto('https://www.linkedin.com/authwall')
  assert.deepEqual(await inspect(),{login:true,jobs:[]})
  await page.goto('https://unrelated.example.org/jobs/search/?keywords=PhD+machine+learning')
  await assert.rejects(inspect(),{code:'blocked'})
})
