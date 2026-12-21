// Run with node scripts/check-transfers-ui.mjs. Only the isolated dialog is
// rendered. Playwright is offline and the byte store lives in the test page.
import assert from 'node:assert/strict'
import {existsSync} from 'node:fs'
import {readFile} from 'node:fs/promises'
import {fileURLToPath} from 'node:url'
import {build} from 'esbuild'
import {chromium} from 'playwright'

const root=fileURLToPath(new URL('../',import.meta.url))
const {outputFiles}=await build({
  stdin:{resolveDir:root,loader:'jsx',contents:`
    import React from 'react'
    import {createRoot} from 'react-dom/client'
    import {Transfers} from './web/Transfers'
    import './web/main.css'
    import './web/monochrome.css'
    const root=createRoot(document.querySelector('main'))
    root.render(<Transfers close={()=>root.unmount()}/>)
  `},
  bundle:true,write:false,outdir:'memory',define:{'process.env.NODE_ENV':'"production"'}
})
const local='/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const executablePath=process.env.CHROME_BIN||(existsSync(local)?local:undefined)
const browser=await chromium.launch({executablePath,args:['--disable-background-networking']})
try{
  const page=await browser.newPage({offline:true,serviceWorkers:'block',acceptDownloads:true})
  const errors=[]
  page.setDefaultTimeout(5000)
  page.on('pageerror',error=>errors.push(error.message))
  // A local file gives Web Crypto a secure context without any HTTP listener.
  await page.goto(new URL('../web/transfers.css',import.meta.url).href)
  await page.setContent('<html lang="fa" dir="rtl"><body><main class="space dark"></main></body></html>')
  await page.evaluate(()=>{
    const files=new Map()
    const state=window.transferTest={uploads:[],cancelled:0,inflight:0,max:0,invalid:[]}
    window.fetch=async(path,{method,signal,headers,body})=>{
      const url=new URL(path,'https://offline.invalid')
      if(url.pathname!=='/api/computer/transfers'){
        state.invalid.push('other request')
        throw Error('other request')
      }
      const name=url.searchParams.get('name')
      if(method!=='POST'){
        if(!name)return Response.json({files:[...files.values()].map(({name,size})=>({name,size,folder:'Transfers'}))})
        const item=files.get(name)
        return new Response(item.body,{headers:{'X-File-Sha256':item.sha256}})
      }
      state.uploads.push(name)
      state.max=Math.max(state.max,++state.inflight)
      try{
        const sha256=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',body)),
          byte=>byte.toString(16).padStart(2,'0')).join('')
        if(headers['X-File-Sha256']!==sha256||headers['Content-Type']!=='application/octet-stream')state.invalid.push(name)
        if(name==='hold.bin')await new Promise((_,reject)=>{
          const cancel=()=>{state.cancelled++;reject(signal.reason)}
          if(signal.aborted)cancel()
          else signal.addEventListener('abort',cancel,{once:true})
        })
        if(files.has(name))return Response.json({error:'نام تکراری است.'},{status:409})
        const size=body.byteLength
        if(name==='corrupt.bin')return Response.json({ok:true,size,sha256:'bad'})
        files.set(name,{body,name,sha256,size})
        return Response.json({ok:true,size,sha256})
      }finally{state.inflight--}
    }
  })
  await page.addStyleTag({content:outputFiles.find(file=>file.path.endsWith('.css')).text})
  await page.addScriptTag({content:outputFiles.find(file=>file.path.endsWith('.js')).text})
  const dialog=page.locator('dialog.transferDialog[open]')
  const picker=dialog.locator('#transfer-upload')
  const row=name=>dialog.locator('.transferFile').filter({hasText:name})
  const click=name=>dialog.getByRole('button',{name,exact:true}).click()
  const file=name=>({name,mimeType:'application/octet-stream',buffer:Buffer.from([0,3,20,255,90])})
  const uploads=()=>page.evaluate(()=>window.transferTest.uploads)
  const ready=()=>page.waitForFunction(()=>document.querySelector('#transfer-upload')?.disabled===false)
  await dialog.locator('.transferList .muted').waitFor()
  const [chooser]=await Promise.all([page.waitForEvent('filechooser'),click('ارسال به کامپیوتر')])
  assert.equal(chooser.isMultiple(),true)
  const first=file('فایل آزمایشی.bin')
  await chooser.setFiles(first)
  await row(first.name).waitFor()
  const [download]=await Promise.all([page.waitForEvent('download'),row(first.name).locator('.transfer-download').click()])
  assert.equal(download.suggestedFilename(),first.name)
  assert.deepEqual(await readFile(await download.path()),first.buffer)
  await download.delete()
  await dialog.getByRole('status').filter({hasText:'برای ذخیره'}).waitFor()

  await picker.setInputFiles(['one.bin',first.name,'one.bin','corrupt.bin','last.bin'].map(file))
  await row('last.bin').waitFor()
  assert.equal(await dialog.locator('.transferFailures li').count(),3)
  assert.equal(await row('corrupt.bin').count(),0)
  assert.deepEqual(await uploads(),[first.name,'one.bin',first.name,'corrupt.bin','last.bin'])

  await page.setViewportSize({width:350,height:700})
  const zone=dialog.locator('.transferUpload')
  const drag=await page.evaluateHandle(()=>{
    const transfer=new DataTransfer()
    transfer.items.add(new File([new Uint8Array(20*1024*1024+1)],'large.bin'))
    transfer.items.add(new File(['hello'],'سلام.txt'))
    transfer.items.add(new File([],'empty.bin'))
    return transfer
  })
  await zone.dispatchEvent('dragover',{dataTransfer:drag})
  await dialog.locator('[data-dragging="true"]').waitFor()
  await zone.dispatchEvent('drop',{dataTransfer:drag})
  await row('empty.bin').waitFor()
  assert.deepEqual((await uploads()).slice(5),['سلام.txt','empty.bin'])
  assert.match(await dialog.getByRole('alert').innerText(),/large\.bin/)
  assert.equal(await dialog.evaluate(el=>el.scrollWidth<=el.clientWidth+1),true)
  await picker.setInputFiles(Array.from({length:21},(_,i)=>file(i+'.bin')))
  await dialog.getByRole('alert').filter({hasText:'حداکثر ۲۰ فایل'}).waitFor()
  assert.equal((await uploads()).length,7)

  await picker.setInputFiles(['saved.bin','hold.bin','never.bin'].map(file))
  await dialog.locator('.transferProgress bdi').filter({hasText:'hold.bin'}).waitFor()
  await page.waitForFunction(()=>window.transferTest.uploads.at(-1)==='hold.bin')
  await click('توقف ارسال')
  await dialog.getByRole('status').filter({hasText:'متوقف'}).waitFor()
  await row('saved.bin').waitFor()
  await ready()
  await picker.setInputFiles(['hold.bin','never.bin'].map(file))
  await page.waitForFunction(()=>window.transferTest.inflight===1)
  await click('بستن انتقال فایل')
  await dialog.waitFor({state:'detached'})
  const result=await page.evaluate(()=>window.transferTest)
  assert.deepEqual(result.uploads.slice(7),['saved.bin','hold.bin','hold.bin'])
  assert.equal(result.cancelled,2)
  assert.equal(result.inflight,0)
  assert.equal(result.max,1)
  assert.deepEqual(result.invalid,[])
  assert.deepEqual(errors,[])
  console.log('Offline transfer dialog passed single and multi-file upload, download, drop, limits, integrity, partial failure, cancellation and close.')
}finally{await browser.close()}
