// One untrusted job per disposable Docker container. The host must enforce
// isolation, resource limits and a hard stop, and validate the returned JSON.
import {spawn} from 'node:child_process'
import {constants as fs, mkdir, open, opendir, readFile, readdir, writeFile} from 'node:fs/promises'
import {dirname} from 'node:path'
import {setTimeout as delay} from 'node:timers/promises'
import {stripVTControlCharacters} from 'node:util'

const root='/tmp/project'
const maxBytes=240000, maxFiles=40, maxLog=12000
const utf8=()=>new TextDecoder('utf-8',{fatal:true,ignoreBOM:true})
class Problem extends Error {}
function fail(code){throw new Problem(code)}

function plain(s,limit){
  return typeof s==='string' && s.length<=limit && s.isWellFormed() &&
    !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/u.test(s)
}
function record(v,keys){
  return v && typeof v==='object' && !Array.isArray(v) && Object.getPrototypeOf(v)===Object.prototype &&
    (!keys || Object.keys(v).every(key=>keys.includes(key)))
}
function validPath(name){
  const parts=name.split('/')
  return parts.length<=6 && Buffer.byteLength(name)<=180 && parts.every(p=>
    /^[\p{L}\p{N}_][\p{L}\p{N}\p{M}_. -]{0,89}$/u.test(p) &&
    !p.includes('..') && !/[. ]$/.test(p) && !['__proto__','constructor','prototype'].includes(p))
}
function validateFiles(files){
  if(!record(files)||Object.keys(files).length>maxFiles)fail('files')
  let size=0
  for(const [name,text] of Object.entries(files)){
    if(!validPath(name)||!plain(text,maxBytes)||(size+=Buffer.byteLength(text))>maxBytes)fail('files')
    const parts=name.split('/')
    while(parts.length>1){
      parts.pop()
      if(Object.hasOwn(files,parts.join('/')))fail('files')
    }
  }
}

export function validateJob(job){
  if(!record(job,['mode','files','commands','checks']))fail('invalid')
  const {mode,files,commands,checks=[]}=job
  if(!['terminal','web'].includes(mode)||!Array.isArray(commands)||commands.length>8||
     commands.some(c=>!plain(c,8192)||!c.trim())||!Array.isArray(checks)||checks.length>16||
     (mode==='terminal'&&checks.length))fail('invalid')
  validateFiles(files)
  for(const check of checks){
    if(!record(check,['op','selector','value']))fail('invalid')
    const {op,selector,value}=check
    if(!['click','fill','expect','select'].includes(op)||!plain(selector,240)||!selector.trim()||
       selector.includes('>>')||/[\r\n]/.test(selector)||
       ((op!=='click'||value!==undefined)&&!plain(value,2000))||
       (op==='expect'&&value!==''&&!value.trim()))fail('invalid')
  }
  return {mode,files,commands,checks}
}

// This is an extra guard against accidentally invoking the image entry point
// on a developer machine. The Docker isolation boundary is set by the host.
async function requireContainer(){
  if(process.platform!=='linux'||process.getuid()!==1000||process.env.FORGE_CONTAINER!=='1'||
     import.meta.filename!=='/opt/worker/execute.mjs')fail('isolation')
  const status=await readFile('/proc/self/status','utf8')
  const mounts=(await readFile('/proc/self/mountinfo','utf8')).split('\n')
  if(!/^NoNewPrivs:\s+1$/m.test(status)||!/^CapEff:\s+0+$/m.test(status)||
     !mounts.some(m=>m.split(' ')[4]==='/'&&m.split(' ')[5].split(',').includes('ro'))||
     !mounts.some(m=>m.split(' ')[4]==='/tmp'&&m.includes(' - tmpfs '))||
     (await readdir('/sys/class/net')).some(name=>name!=='lo'))fail('isolation')
}

async function materialize(files){
  await mkdir('/tmp/user',{mode:0o700,recursive:true})
  await mkdir(root,{mode:0o700})
  for(const [name,text] of Object.entries(files)){
    const path=root+'/'+name
    await mkdir(dirname(path),{mode:0o700,recursive:true})
    await writeFile(path,text,{flag:'wx',mode:0o600})
  }
}

// Anchor all child opens to the directory descriptor. Neither renames nor
// symlinks introduced during a command can redirect traversal through a path.
export async function collectFiles(path){
  const files=Object.create(null)
  let remaining=maxBytes, count=0, entries=0
  async function visit(handle,prefix){
    const base='/proc/self/fd/'+handle.fd
    const dir=await opendir(base,{encoding:'buffer'})
    for await(const entry of dir){
      if(++entries>240)fail('files')
      const leaf=utf8().decode(entry.name)
      const name=prefix+leaf
      if(!validPath(name)||(!entry.isDirectory()&&!entry.isFile()))fail('files')
      const child=await open(base+'/'+leaf,fs.O_RDONLY|fs.O_NONBLOCK|fs.O_NOFOLLOW)
      try{
        const stat=await child.stat()
        if(stat.isDirectory()){
          if(name.split('/').length>=6)fail('files')
          await visit(child,name+'/')
        }else{
          if(!stat.isFile()||stat.nlink!==1||++count>maxFiles||stat.size>remaining||Object.hasOwn(files,name))fail('files')
          const data=Buffer.alloc(stat.size+1)
          const {bytesRead}=await child.read(data,0,data.length,0)
          if(bytesRead!==stat.size)fail('files')
          const text=utf8().decode(data.subarray(0,bytesRead))
          if(!plain(text,maxBytes))fail('files')
          remaining-=bytesRead
          files[name]=text
        }
      }finally{await child.close()}
    }
  }
  let dir
  try{
    dir=await open(path,fs.O_DIRECTORY|fs.O_NOFOLLOW)
    await visit(dir,'')
    return files
  }catch{fail('files')}
  finally{await dir?.close()}
}

export function boundedLog(){
  const chunks=[]
  let left=maxLog,truncated=false
  return {
    add(chunk){
      if(!left){truncated=true;return}
      const bytes=Buffer.isBuffer(chunk)?chunk:Buffer.from(chunk)
      const n=Math.min(left,bytes.length)
      chunks.push(Buffer.from(bytes.subarray(0,n)))
      left-=n
      if(n<bytes.length)truncated=true
    },
    text(){
      const text=stripVTControlCharacters(Buffer.concat(chunks).toString('utf8'))
        .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g,'')
      return truncated?(text.slice(0,maxLog-18)+'\n[truncated]\n').toWellFormed():text
    }
  }
}

function shell(command,ms,log){
  return new Promise((resolve,reject)=>{
    const child=spawn('/bin/bash',['--noprofile','--norc','-e','-o','pipefail','-c',command],{
      cwd:root,detached:true,stdio:['ignore','pipe','pipe'],
      env:{PATH:'/usr/local/bin:/usr/bin:/bin',HOME:'/tmp/user',LANG:'C.UTF-8',PYTHONDONTWRITEBYTECODE:'1'}
    })
    let timedOut=false
    const kill=()=>{if(child.pid)try{process.kill(-child.pid,'SIGKILL')}catch{}}
    const timer=setTimeout(()=>{timedOut=true;kill()},ms)
    child.stdout.on('data',log.add)
    child.stderr.on('data',log.add)
    child.once('exit',kill)
    child.once('error',()=>{clearTimeout(timer);reject(new Problem('shell'))})
    child.once('close',(code,signal)=>{
      clearTimeout(timer)
      if(timedOut)return reject(new Problem('timeout'))
      if(code!==0){
        log.add('\nExit '+(code??signal)+'\n')
        return reject(new Problem('shell'))
      }
      resolve()
    })
  })
}

const policy="sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:; media-src data:; base-uri 'none'; form-action 'none'; connect-src 'none'; frame-src 'none'; worker-src 'none'; object-src 'none'"
const address='https://offline.invalid/index.html'

async function step(page,{op,selector,value},log){
  const el=page.locator('css='+selector)
  if(op==='click')return el.click()
  if(op==='fill')return el.fill(value)
  if(op==='select')return el.selectOption(value)
  await el.waitFor({state:value===''?'attached':'visible'})
  const field=await el.evaluate(node=>['INPUT','TEXTAREA','SELECT'].includes(node.tagName))
  const until=Date.now()+1500
  let actual
  do{
    // Reset assertions must match the empty input value, not an empty
    // substring (which succeeds on every string).
    actual=field?await el.inputValue():value===''?(await el.textContent()).trim():await el.innerText()
    if(field||value===''?actual===value:actual.includes(value))return
    await delay(50)
  }while(Date.now()<until)
  log.add('Expected '+JSON.stringify(value.slice(0,120))+' but observed '+JSON.stringify(actual.slice(0,120))+'\n')
  fail('check')
}

async function layout(page){
  const {visible,overflow}=await page.evaluate(()=>{
    const body=document.body
    const overflow=Math.max(document.documentElement.scrollWidth,body?.scrollWidth||0)>innerWidth+1
    const shown=el=>el.checkVisibility({opacityProperty:true,visibilityProperty:true})&&
      [...el.getClientRects()].some(r=>r.width>0&&r.height>0)
    if(!body)return {visible:false,overflow}
    let visible=[...body.querySelectorAll('svg,canvas,img,input,button,video,select,textarea')].some(shown)
    const text=document.createTreeWalker(body,NodeFilter.SHOW_TEXT)
    while(!visible&&text.nextNode()){
      if(text.currentNode.nodeValue.trim()&&shown(text.currentNode.parentElement))visible=true
    }
    return {visible,overflow}
  })
  if(!visible)fail('empty')
  if(overflow)fail('overflow')
}

async function verifyViewport(browser,viewport,html,checks,state){
  const context=await browser.newContext({viewport,hasTouch:viewport.width<500,serviceWorkers:'block',acceptDownloads:false})
  try{
    const page=await context.newPage()
    page.setDefaultTimeout(2000)
    let served=false,issue
    page.on('pageerror',error=>{
      if(!issue)state.log.add('JavaScript: '+error.message.slice(0,320)+'\n')
      issue='javascript'
    })
    page.on('crash',()=>{issue='web'})
    page.on('console',message=>{
      if(message.text().includes('resource:///modules/FaviconLoader.sys.mjs')&&message.text().includes('https://offline.invalid/favicon.ico'))return
      if(!issue&&message.type()==='error'){
        state.log.add('Console: '+message.text().slice(0,320)+'\n')
        issue='javascript'
      }
    })
    page.on('dialog',dialog=>{issue='blocked';void dialog.dismiss().catch(()=>{})})
    context.on('page',()=>{issue='blocked'})
    await context.route('**/*',async route=>{
      const req=route.request()
      if(!served&&req.url()===address&&req.method()==='GET'&&req.isNavigationRequest()){
        served=true
        return route.fulfill({status:200,body:html,headers:{
          'content-type':'text/html; charset=utf-8','content-security-policy':policy,
          'cache-control':'no-store','x-content-type-options':'nosniff'
        }})
      }
      issue='blocked'
      return route.abort()
    })
    try{
      await page.goto(address,{waitUntil:'domcontentloaded',timeout:4500})
      await page.waitForTimeout(140)
      if(issue)fail(issue)
      await layout(page)
      state.tests++
      for(const [index,check] of checks.entries()){
        state.log.add('Check '+(index+1)+' '+check.op+' '+check.selector+'\n')
        await step(page,check,state.log)
        await page.waitForTimeout(60)
        if(issue)fail(issue)
        await layout(page)
        state.tests++
      }
      await page.waitForTimeout(120)
      if(issue)fail(issue)
      await layout(page)
    }catch(error){
      if(issue)fail(issue)
      if(error instanceof Problem)throw error
      fail(served?'check':'web')
    }
  }finally{await context.close().catch(()=>{})}
}

async function verifyWeb(html,checks,state){
  if(!html?.trim())fail('empty')
  const {firefox}=await import('playwright-core')
  const browser=await firefox.launch({headless:true,timeout:6500,firefoxUserPrefs:{
    'browser.chrome.site_icons':false,'browser.chrome.favicons':false,
    'media.peerconnection.enabled':false,'network.prefetch-next':false,'network.dns.disablePrefetch':true,
    'network.http.speculative-parallel-limit':0,'dom.webnotifications.enabled':false,'geo.enabled':false
  }})
  try{
    for(const viewport of [{width:1280,height:800},{width:390,height:844}]){
      state.log.add('Viewport '+viewport.width+'x'+viewport.height+'\n')
      await verifyViewport(browser,viewport,html,checks,state)
    }
  }finally{await browser.close().catch(()=>{})}
}

async function execute(state){
  await requireContainer()
  let size=0
  const chunks=[]
  for await(const chunk of process.stdin){
    if((size+=chunk.length)>1024*1024)fail('invalid')
    chunks.push(chunk)
  }
  let job
  try{job=validateJob(JSON.parse(utf8().decode(Buffer.concat(chunks))))}
  catch(error){if(error instanceof Problem)throw error;fail('invalid')}
  await materialize(job.files)
  const deadline=Date.now()+12000
  for(const [index,cmd] of job.commands.entries()){
    if(Date.now()>=deadline)fail('timeout')
    state.log.add('Command '+(index+1)+'\n')
    await shell(cmd,Math.min(8000,deadline-Date.now()),state.log)
    state.tests++
    state.log.add('\n')
  }
  const files=await collectFiles(root)
  if(job.mode==='web')await verifyWeb(files['index.html'],job.checks,state)
  return files
}

if(import.meta.main){
  process.umask(0o077)
  const state={tests:0,log:boundedLog()}
  let sent=false
  function finish(ok,files,error){
    if(sent)return
    sent=true
    const payload={ok,files,log:state.log.text(),tests:state.tests,error}
    process.stdout.write(JSON.stringify(payload)+'\n',()=>process.exit(0))
  }
  const timer=setTimeout(()=>finish(false,{},'timeout'),30000)
  try{
    const files=await execute(state)
    clearTimeout(timer)
    finish(true,files)
  }catch(error){
    clearTimeout(timer)
    finish(false,{},error instanceof Problem?error.message:'web')
  }
}
