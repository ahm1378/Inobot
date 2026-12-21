// Offline Settings interaction with a synthetic API. No device, service or model.
import assert from 'node:assert/strict'
import {existsSync} from 'node:fs'
import {fileURLToPath} from 'node:url'
import {build} from 'esbuild'
import {chromium} from 'playwright'

const {outputFiles}=await build({
  stdin:{resolveDir:fileURLToPath(new URL('../',import.meta.url)),loader:'jsx',contents:`
    import React from 'react'
    import {createRoot} from 'react-dom/client'
    import {Settings} from './web/Settings'
    import './web/main.css'
    import './web/monochrome.css'
    import './web/reference.css'
    const root=createRoot(document.querySelector('.modalBody'))
    const profile={gmail:{},telegram:{},rakazo:{},devices:[]}
    window.show=section=>root.render(<Settings api={window.api} profile={profile} section={section} notify={()=>{}}/>)
    window.show('connect')
  `},
  bundle:true,write:false,outdir:'memory',define:{'process.env.NODE_ENV':'"production"'}
})
const local='/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const browser=await chromium.launch({executablePath:process.env.CHROME_BIN||(existsSync(local)?local:undefined),
  args:['--disable-background-networking']})
try{
  const page=await browser.newPage({offline:true,serviceWorkers:'block',viewport:{width:360,height:720}})
  page.setDefaultTimeout(5000)
  const errors=[]
  page.on('pageerror',error=>errors.push(error.message))
  await page.goto(new URL('../web/coding.css',import.meta.url).href)
  await page.setContent('<html lang="fa" dir="rtl"><body><main class="space dark"><dialog open><div class="modalBody"></div></dialog></main></body></html>')
  await page.evaluate(()=>{
    const state=window.snapshot={
      devices:['codex','antigravity','claude'].map((provider,n)=>({id:String(n+1),name:'رایانه '+(n+1),provider,online:n===0})),
      route:null,tickets:[],whatsapp:{connected:false}
    }
    const writes=window.writes=[]
    window.api=async(path,body)=>{
      if(path==='/api/slack')return {connected:false}
      if(path==='/api/coding')return structuredClone(state)
      const route=path.split('/').pop()
      writes.push({route,body})
      if(route==='route')state.route=body.device?{...body,provider:state.devices.find(d=>d.id===body.device).provider}:null
      else if(route==='add')state.tickets.push({id:'1',text:body.text,source:'chat',status:'inbox',created:Date.now(),round:0,rounds:3})
      else if(route==='ticket')state.tickets.find(t=>t.id===body.id).status={approve:'running',cancel:'cancelled',resume:'queued'}[body.action]
      else if(route==='whatsapp'){
        if(body.disconnect)state.whatsapp={connected:false}
        else {
          state.whatsapp={connected:true,urlPath:'/hooks/whatsapp/test',from:body.from,phoneId:body.phoneId}
          return {urlPath:state.whatsapp.urlPath,verifyToken:'example-token-for-ui-only'}
        }
      }else throw Error('Unexpected request')
      return {ok:true}
    }
  })
  await page.addStyleTag({content:outputFiles.find(file=>file.path.endsWith('.css')).text})
  await page.addScriptTag({content:outputFiles.find(file=>file.path.endsWith('.js')).text})
  const panel=page.locator('.codingPanel')
  const click=name=>panel.getByRole('button',{name,exact:true}).click()
  const waitStatus=status=>panel.locator('.codingTicket[data-status='+status+']').waitFor()
  const refresh=()=>click('تازه کردن کارهای کدنویسی')
  const latest=()=>page.evaluate(()=>window.writes.at(-1))
  const fits=()=>page.locator('dialog').evaluate(el=>el.scrollWidth<=el.clientWidth+1)
  await click('کارهای کدنویسی')
  const device=panel.locator('#coding-device')
  const rounds=panel.locator('#coding-rounds')
  const auto=panel.locator('#coding-auto')
  assert.equal(await rounds.inputValue(),'3')
  assert.equal(await auto.isChecked(),false)
  assert.equal(await panel.locator('a[download]').getAttribute('href'),'/coding.zip')
  await panel.locator('#coding-report').fill('  خطا در حذف آخرین ردیف   ')
  await click('ثبت گزارش')
  await waitStatus('inbox')
  assert.deepEqual(await latest(),{route:'add',body:{text:'خطا در حذف آخرین ردیف'}})
  assert.equal(await panel.locator('[data-action=approve]').isDisabled(),true)
  await device.selectOption('1')
  await click('ذخیرهٔ مسیر')
  await click('تأیید و ارسال')
  await waitStatus('running')
  assert.deepEqual(await latest(),{route:'ticket',body:{id:'1',action:'approve'}})
  await page.evaluate(()=>window.snapshot.tickets[0].status='paused')
  await refresh()
  await click('ادامهٔ کار')
  await waitStatus('queued')
  await click('لغو گزارش')
  await click('تأیید لغو')
  await waitStatus('cancelled')
  await click('تنظیم مسیر')
  await auto.check()
  await device.selectOption('2')
  assert.equal(await auto.isChecked(),false)
  await rounds.selectOption('24')
  await auto.check()
  await click('فعال‌سازی ارسال خودکار')
  assert.deepEqual(await latest(),{route:'route',body:{device:'2',rounds:24,auto:true}})
  await panel.getByText('Antigravity',{exact:true}).waitFor()
  const wa=panel.locator('.codingWhatsApp')
  await wa.locator('summary').click()
  await wa.locator('[name=phoneId]').fill('123456')
  await wa.locator('[name=from]').fill('+989123456789')
  await wa.locator('[name=appSecret]').fill('synthetic-secret-only')
  await click('اتصال واتساپ')
  await wa.getByText('example-token-for-ui-only').waitFor()
  assert.equal(await wa.locator('[name=appSecret]').count(),0)
  assert.equal(await fits(),true)
  await wa.locator('summary').click()
  await wa.getByText('example-token-for-ui-only').waitFor({state:'detached'})
  await wa.locator('summary').click()
  assert.equal(await wa.getByText('example-token-for-ui-only').count(),0)
  await click('قطع اتصال واتساپ')
  await click('تأیید قطع اتصال')
  assert.deepEqual(await latest(),{route:'whatsapp',body:{disconnect:true}})
  await click('تنظیم مسیر')
  await click('قطع اتصال مسیر کدنویسی')
  await click('تأیید قطع اتصال')
  assert.deepEqual(await latest(),{route:'route',body:{device:null}})
  await page.evaluate(()=>{window.snapshot.devices=[];document.querySelector('main').className='space light'})
  await refresh()
  await panel.locator('.codingSetup a').waitFor()
  assert.equal(await fits(),true)
  await page.evaluate(()=>window.show('devices'))
  await page.getByText('اتصال ابزار کدنویسی').click()
  await page.locator('a[href="/coding.zip"]').waitFor()
  assert.deepEqual(errors,[])
  console.log('Offline coding settings passed manual approvals, route selection and opt-in, ticket actions, WhatsApp setup/cleanup, mobile and pairing guide.')
}finally{await browser.close()}
