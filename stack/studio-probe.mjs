// The trusted runner owns all assertions. Neither application modules nor
// generated tests are imported into this process. Scenarios are data only.
import {firefox} from 'playwright-core'
import {once} from 'node:events'
import {randomBytes} from 'node:crypto'
import {join,resolve} from 'node:path'
import {pathToFileURL} from 'node:url'
import {readFileSync,mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {isDeepStrictEqual as same} from 'node:util'

const identity=()=>({name:'demo_'+randomBytes(8).toString('hex'),password:randomBytes(24).toString('base64url')})
const short=x=>String(x).replace(/[\p{Cc}\p{Bidi_Control}]/gu,' ').slice(0,200)
const record=x=>!!x&&typeof x==='object'&&!Array.isArray(x)

export async function probe(work){
  const origin='http://127.0.0.1:3013',base='/verify/',url=origin+base
  const dir=mkdtempSync(join(tmpdir(),'studio-test-'))
  const db=join(dir,'test.sqlite')
  let tests=0,server,browser,phase='source files',screenshot,log=''
  function check(ok,label){
    if(!ok)throw Error('Assertion failed: '+label)
    tests++
    if(log.length<9600)log+='PASS '+label+'\n'
  }
  async function stop(){
    if(!server?.listening)return
    const closed=once(server,'close')
    server.close()
    server.closeAllConnections()
    await closed
  }
  async function api(route,cookie,body,from=origin){
    const headers=cookie?{cookie}:{}
    if(body)Object.assign(headers,{origin:from,'content-type':'application/json'})
    const response=await fetch(url+'api/'+route,{
      headers,method:body?'POST':'GET',body:body&&JSON.stringify(body),
      redirect:'error',signal:AbortSignal.timeout(8000)
    })
    return {status:response.status,data:await response.json(),cookie:response.headers.get('set-cookie')?.split(';')[0]}
  }
  async function read(cookie){
    const {status,data}=await api('state',cookie)
    if(status!==200)throw Error('Assertion failed: state returned '+status+' '+short(data.error))
    return data
  }
  async function register(){
    const auth=identity(),res=await api('register',null,auth)
    check(res.data.ok===true&&!!res.cookie,'account created with session')
    return {auth,cookie:res.cookie}
  }
  function verifyRows(view,expected=[]){
    for(const {table,where,count} of expected){
      const t=view.tables.find(v=>v.key===table)
      check(t&&record(where)&&Number.isSafeInteger(count)&&count>=0,'check table '+short(table))
      const hits=t.rows.filter(row=>Object.entries(where).every(([k,v])=>Object.hasOwn(row,k)&&same(row[k],v)))
      check(hits.length===count,short(table)+' where '+short(JSON.stringify(where))+' expected '+count+', found '+hits.length+
        (hits.length===count?'':' sample '+short(JSON.stringify(t.rows.slice(0,2)))))
    }
  }
  try{
    const {createApp}=await import(pathToFileURL(resolve(work,'server.mjs')))
    const {scenarios}=JSON.parse(readFileSync(join(work,'checks.json'),'utf8'))
    check(Array.isArray(scenarios)&&scenarios.length>0&&scenarios.length<=8,'scenario suite supplied')
    const start=()=>{
      server=createApp({BASE_PATH:base,APP_ORIGIN:origin,DB_PATH:db}).server
      server.listen(3013,'127.0.0.1')
      return once(server,'listening')
    }
    await start()
    phase='session isolation'
    const guest=await read()
    check(guest.user===null&&guest.view==null,'guest has no account data')
    const observer=await register()
    const clean=await read(observer.cookie)
    check(clean.version===0&&clean.user?.name===observer.auth.name,'new account state')
    const dup=await api('register',null,observer.auth)
    check(dup.status===409&&!dup.cookie,'duplicate registration denied')
    let example,assertions=0
    for(const [i,{name,steps}] of scenarios.entries()){
      phase='scenario '+(i+1)+' '+short(name)
      check(Array.isArray(steps)&&steps.length>0&&steps.length<=24,'scenario steps supplied')
      const owner=await register()
      let current=await read(owner.cookie)
      check(current.version===0&&same(current.view,clean.view),'separate initial state')
      for(const [n,step] of steps.entries()){
        const {action,data,error,expect}=step
        phase='scenario '+(i+1)+' step '+(n+1)+' '+short(action)
        const form=guest.spec.actions.find(a=>a.key===action)
        check(form&&record(data),'declared action and structured input')
        const input={workspace:current.user.id,version:current.version,action,data}
        const result=await api('save',owner.cookie,input)
        const after=await read(owner.cookie)
        if(error===true){
          check([400,422].includes(result.status),'invalid action rejected, status '+result.status)
          check(same(current,after),'rejected mutation did not change data')
        }else{
          check(result.status===200&&result.data.ok===true,'save status '+result.status+
            (result.status===200?'':' '+short(result.data.error)+' input '+short(JSON.stringify(data))))
          check(after.version===current.version+1,'exactly one committed mutation')
          if(!example){
            example={form,step}
            check((await api('save',observer.cookie,input)).status===409,'other tab switched accounts')
            check((await api('save',null,input)).status===401,'anonymous write denied')
            check((await api('save',owner.cookie,input,'https://foreign.invalid')).status===403,'foreign origin denied')
            check((await api('save',owner.cookie,input)).status===409,'stale version rejected')
            check(same(after,await read(owner.cookie)),'stale mutation did not change data')
          }
        }
        verifyRows(after.view,expect)
        assertions+=expect?.length||0
        current=after
      }
      check(same(clean,await read(observer.cookie)),'observer data remains separate')
      if(i===0){
        phase='login durability'
        check((await api('logout',owner.cookie,{workspace:current.user.id})).data.ok===true,'logout completed')
        check((await read(owner.cookie)).user===null,'session revoked')
        const login=await api('login',null,owner.auth)
        check(login.data.ok===true&&login.cookie&&login.cookie!==owner.cookie,'new login session')
        check(same(current,await read(login.cookie)),'saved data survived login')
      }
    }
    check(!!example&&assertions>0,'successful action and expected rows exercised')
    phase='browser startup'
    browser=await firefox.launch({headless:true,timeout:9000,firefoxUserPrefs:{'browser.chrome.site_icons':false,'browser.chrome.favicons':false}})
    for(const width of [1280,390]){
      const context=await browser.newContext({viewport:{width,height:840},hasTouch:width<600,serviceWorkers:'block'})
      await context.route('**/*',route=>route.request().url().startsWith(url)?route.continue():route.abort())
      const page=await context.newPage()
      page.setDefaultTimeout(4600)
      let errors=0
      page.on('pageerror',()=>errors++)
      phase='signup '+width
      await page.goto(url,{waitUntil:'domcontentloaded'})
      await page.click('#register')
      const auth=identity()
      await page.fill('#name',auth.name)
      await page.fill('#password',auth.password)
      await page.click('#auth-submit')
      await page.locator('#workspace').waitFor()
      const {form,step}=example
      phase='browser action '+short(form.key)+' '+width
      await page.click('[data-action='+JSON.stringify(form.key)+']')
      const dialog=page.locator('#action-form')
      await dialog.waitFor()
      for(const field of form.fields){
        const value=step.data[field.key]
        if(value==null)continue
        const input=dialog.locator('[name='+JSON.stringify(field.key)+']')
        phase='input '+short(field.key)+' '+width
        if(field.ref||field.type==='select')await input.selectOption(String(value))
        else if(field.type==='checkbox')await input.setChecked(value)
        else await input.fill(String(value))
      }
      phase='browser commit '+width
      const [saved]=await Promise.all([
        page.waitForResponse(url+'api/save'),dialog.locator('[type=submit]').click()
      ])
      check(saved.status()===200&&(await saved.json()).ok===true,'browser submission '+width)
      const posted=saved.request().postDataJSON()
      check(posted.action===step.action&&Object.keys(step.data).every(k=>same(posted.data[k],step.data[k])),'form submitted requested values')
      await dialog.waitFor({state:'hidden'})
      const cookie=(await context.cookies(url)).find(c=>c.name.startsWith('ha_'))
      check(cookie?.httpOnly&&cookie.path===base,'scoped browser session')
      const session=cookie.name+'='+cookie.value
      const before=await read(session)
      check(before.version===1&&before.user?.name===auth.name,'browser action persisted')
      verifyRows(before.view,step.expect)
      phase='reload '+width
      if(width===1280){
        await stop()
        await start()
      }
      await page.reload({waitUntil:'domcontentloaded'})
      await page.locator('#workspace').waitFor()
      check(same(before,await read(session)),width===1280?'data and login survived backend restart':'data survived mobile reload')
      const expected=step.expect?.find(e=>e.count>0)?.table
      const target=before.view.tables.find(t=>t.key===expected)??before.view.tables.find(t=>t.rows.length)
      if(target){
        const key=JSON.stringify(target.key)
        const table=page.locator('[data-table='+key+']')
        if(!await table.isVisible())await page.click('[data-tab='+key+']')
        await table.waitFor()
        check(await table.locator('tbody tr').count()===target.rows.length,'saved table rows rendered')
      }
      await page.evaluate(()=>document.fonts.ready)
      check(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),'responsive layout '+width)
      if(width===1280){
        screenshot=(await page.screenshot({type:'jpeg',quality:68,animations:'disabled'})).toString('base64')
        check(screenshot.length<300000,'bounded preview')
      }
      phase='logout '+width
      await page.click('#logout')
      await page.waitForSelector('#auth-submit')
      check((await read(session)).user===null,'browser logout revoked session')
      check(!errors,'browser free of uncaught errors '+width)
      await context.close()
    }
    return {ok:true,tests,log,screenshot}
  }catch(e){
    const why=e.message?.startsWith('Assertion failed:')?e.message.slice(0,700):
      e.name+' '+short((e.message||'').split('\n')[0])
    return {ok:false,tests,log:log+'FAIL '+phase+' '+why,error:'test'}
  }finally{
    await browser?.close().catch(()=>{})
    await stop().catch(()=>{})
    rmSync(dir,{recursive:true,force:true})
  }
}
