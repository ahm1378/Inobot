import {firefox} from 'playwright-core'
import {once} from 'node:events'
import {randomBytes} from 'node:crypto'
import {join} from 'node:path'
import {readFileSync} from 'node:fs'

export async function probe(work){
  const origin='http://127.0.0.1:3013',base='/verify/',log=[]
  let tests=0,server,browser,phase='source files',screenshot
  const check=(ok,message)=>{
    if(!ok)throw Error('Assertion failed: '+message)
    tests++
    log.push('PASS '+message)
  }
  async function stop(){
    if(server?.listening){
      server.close()
      server.closeAllConnections()
      await once(server,'close')
    }
  }
  try{
    const {createApp}=await import(join(work,'server.mjs'))
    const {verify}=await import(join(work,'verify.mjs'))
    const {fields}=JSON.parse(readFileSync('app.json','utf8'))
    const {cases}=JSON.parse(readFileSync('checks.json','utf8'))
    const {validate,summarize}=await import(join(work,'domain.mjs'))
    for(const [i,{data,expected}] of cases.entries()){
      phase='example '+(i+1)
      const actual=summarize([{data:validate(data)}]).map(m=>m.value)
      check(actual.every((n,j)=>n===Number(expected[j].toFixed(8))),phase+' expected '+JSON.stringify(expected)+' measured '+JSON.stringify(actual))
    }
    function start(){
      server=createApp({BASE_PATH:base,APP_ORIGIN:origin,DB_PATH:'/tmp/test.sqlite'}).server
      server.listen(3013,'127.0.0.1')
      return once(server,'listening')
    }
    phase='real API and session tests'
    await start()
    await verify({origin,base,check})
    phase='browser startup'
    browser=await firefox.launch({headless:true,timeout:8500,firefoxUserPrefs:{'browser.chrome.site_icons':false,'browser.chrome.favicons':false}})
    for(const width of [1280,390]){
      const context=await browser.newContext({viewport:{width,height:840},hasTouch:width<600,serviceWorkers:'block'})
      const page=await context.newPage()
      page.setDefaultTimeout(4500)
      const errors=[]
      page.on('pageerror',()=>errors.push('client'))
      phase='signup '+width
      await page.goto(origin+base,{waitUntil:'domcontentloaded'})
      await page.click('#register')
      const name='demo_'+randomBytes(8).toString('hex'),password=randomBytes(22).toString('base64url')
      await page.fill('#name',name)
      await page.fill('#password',password)
      await page.click('#auth-submit')
      await page.click('#add-item')
      phase='editor '+width
      const data=cases[0].data
      for(const field of fields){
        const value=data[field.key],input=page.locator('#field-'+field.key)
        if(field.type==='checkbox')await input.setChecked(value)
        else if(field.type==='select')await input.selectOption(value)
        else await input.fill(String(value??''))
      }
      await page.click('#save')
      const record=page.locator('#records .record').first()
      await record.waitFor()
      check((await record.innerText()).includes(data.title.trim()),'browser write at '+width)
      phase='session durability '+width
      if(width===1280){
        await stop()
        await start()
      }
      await page.reload()
      await record.waitFor()
      check((await record.innerText()).includes(data.title.trim()),width===1280?'record and login survived backend restart':'mobile reload')
      check(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),'layout '+width)
      if(width===1280)screenshot=(await page.screenshot({type:'jpeg',quality:76})).toString('base64')
      await page.click('#logout')
      await page.waitForSelector('#auth-submit')
      check(!errors.length,'browser free of uncaught errors '+width)
      await context.close()
    }
    return {ok:true,tests,log:log.join('\n'),screenshot}
  }catch(e){
    const why=e.message?.startsWith('Assertion failed:')?e.message.slice(0,320):e.name
    return {ok:false,tests,log:log.join('\n')+'\nFAIL '+phase+' '+why,error:'test'}
  }finally{await browser?.close().catch(()=>{});await stop().catch(()=>{})}
}
