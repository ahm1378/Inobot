import {test} from 'node:test'
import assert from 'node:assert/strict'
import {execFile} from 'node:child_process'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {link,mkdir,mkdtemp,rm,symlink,writeFile} from 'node:fs/promises'
import {boundedLog,collectFiles,validateJob} from '../forge/execute.mjs'

const terminal={mode:'terminal',files:{'src/main.py':'print("سلام")'},commands:['python3 src/main.py']}
const web={mode:'web',files:{'index.html':'<p>ready</p>'},commands:[],checks:[{op:'expect',selector:'p',value:'ready'}]}

test('input accepts bounded text projects and typed UI checks',()=>{
  assert.deepEqual(validateJob(terminal),{...terminal,checks:[]})
  assert.deepEqual(validateJob(web),web)
  const files={'خروجی.txt':'آ'.repeat(120000)}
  assert.deepEqual(validateJob({...terminal,files}).files,files)
  assert.throws(()=>validateJob({...terminal,files:{...files,'more.txt':'x'}}),/files/)
  const forty=Object.fromEntries(Array.from({length:40},(_,i)=>[i+'.txt','ok']))
  assert.equal(Object.keys(validateJob({...terminal,files:forty}).files).length,40)
  assert.throws(()=>validateJob({...terminal,files:{...forty,'extra.txt':'x'}}),/files/)
})

test('filenames cannot address hidden, parent, absolute, colliding or special entries',()=>{
  for(const name of ['','/root','../file','src/../file','a//b','./here','foo/.env','a/.git/x','a\\x','x/','a\0b',
    'x\nb','a/b/c/d/e/f/g','__proto__','src/constructor','C:/x','x'.repeat(181)]){
    assert.throws(()=>validateJob({...terminal,files:{[name]:'x'}}),/files/)
  }
  for(const files of [null,[],{a:'file','a/b':'conflict'},{a:123},{a:'\0'},{a:'\udfff'}]){
    assert.throws(()=>validateJob({...terminal,files}),/files/)
  }
})

test('strict request and check validation runs without executing any commands',()=>{
  for(const value of [null,{},[],{...web,mode:'unknown'},{...web,cwd:'other'},{...web,commands:'command'},
    {...web,commands:['x'.repeat(8193)]},{...web,commands:Array(9).fill('x')},
    {...terminal,checks:web.checks},{...web,checks:Array(17).fill(web.checks[0])}]){
    assert.throws(()=>validateJob(value),/invalid/)
  }
  for(const check of [{op:'evaluate',selector:'body'},{op:'click',selector:' '},{op:'click',selector:'p >> a'},
    {op:'fill',selector:'#name'},{op:'expect',selector:'p',value:' '},{op:'select',selector:'select',value:false},
    {op:'click',selector:'button',script:'extra'}]){
    assert.throws(()=>validateJob({...web,checks:[check]}),/invalid/)
  }
})

test('output logs are bounded, UTF-8 and free of terminal escapes',()=>{
  const log=boundedLog()
  log.add('\x1b[31mhello\x1b[0m\n')
  for(const b of Buffer.from('سلام'))log.add(Buffer.from([b]))
  assert.equal(log.text(),'hello\nسلام')
  log.add('x'.repeat(100000))
  log.add('dropped')
  assert.match(log.text(),/\[truncated\]/)
  assert.doesNotMatch(log.text(),/dropped/)
  assert.ok(log.text().length<=12000)
})

test('collecting a project rejects symlinks, hardlinks, hidden entries, excess and invalid bytes',
  {skip:process.platform!=='linux'&&'descriptor traversal requires Linux /proc'},async t=>{
    const temp=await mkdtemp(join(tmpdir(),'forge-test-'))
    t.after(()=>rm(temp,{recursive:true,force:true}))
    const dir=join(temp,'project'),source=join(dir,'src'),file=join(source,'output.txt')
    await mkdir(source,{recursive:true})
    await writeFile(file,'ok')
    assert.deepEqual({...await collectFiles(dir)},{'src/output.txt':'ok'})
    for(const create of [
      dest=>symlink(file,dest),dest=>symlink(source,dest),dest=>link(file,dest),
      dest=>writeFile(dest,Buffer.from([0xff])),dest=>writeFile(dest,'x'.repeat(239999)),
    ]){
      const dest=join(dir,'extra')
      await create(dest)
      await assert.rejects(collectFiles(dir),/files/)
      await rm(dest)
    }
    await writeFile(join(source,'.env'),'fixture')
    await assert.rejects(collectFiles(dir),/files/)
  })

// Integration fixtures only run against an explicitly enabled, prebuilt
// offline image. No submitted commands or HTML run in the test process.
const integration={skip:process.env.RUN_FORGE_IMAGE_TESTS!=='1'&&'set RUN_FORGE_IMAGE_TESTS=1 with a prebuilt hamrah-forge:1'}
function isolated(job){
  if(process.env.RUN_FORGE_IMAGE_TESTS==='1'&&process.env.FORGE_SOCKET){
    return import('../api/forge.mjs').then(({createForge})=>
      createForge(process.env.FORGE_SOCKET)(job,AbortSignal.timeout(72000)))
  }
  return new Promise((resolve,reject)=>{
    const child=execFile('docker',['run','--rm','--pull=never','-i','--init','--network','none','--read-only',
      '--cap-drop','ALL','--security-opt','no-new-privileges','--user','1000:1000','--memory','768m',
      '--pids-limit','170','--cpus','1.5','--shm-size','128m',
      '--tmpfs','/tmp:rw,noexec,nosuid,nodev,mode=1777,size=160m','hamrah-forge:1'],
    {timeout:36000,maxBuffer:1024*1024},(err,stdout)=>{
      if(err)return reject(err)
      try{resolve(JSON.parse(stdout))}catch(error){reject(error)}
    })
    child.stdin.on('error',()=>{})
    child.stdin.end(JSON.stringify(job))
  })
}

test('container executes Python and Node, retains files and stops at command failure',integration,async()=>{
  const result=await isolated({...terminal,commands:['python3 src/main.py > hello.txt','node -p "6*7"']})
  assert.equal(result.ok,true,JSON.stringify(result))
  assert.equal(result.tests,2)
  assert.equal(result.files['hello.txt'],'سلام\n')
  assert.match(result.log,/42/)
  const failed=await isolated({...terminal,commands:['exit 3','echo NOT_REACHED']})
  assert.equal(failed.ok,false)
  assert.equal(failed.error,'shell')
  assert.doesNotMatch(failed.log,/NOT_REACHED/)
  const unsafe=await isolated({...terminal,commands:['ln -s src/main.py link.py']})
  assert.equal(unsafe.ok,false)
  assert.equal(unsafe.error,'files')
  assert.deepEqual(unsafe.files,{})
})

test('browser loads generated inline HTML and repeats all four operations on each viewport',integration,async()=>{
  const html=`<!doctype html><meta charset="utf-8">
    <input id="name"><select id="color"><option value="red">Red</option><option value="blue">Blue</option></select>
    <button id="submit">Show</button><p id="output"></p>
    <script>
      document.querySelector('#submit').onclick=()=>{
        document.querySelector('#output').textContent=document.querySelector('#name').value+' '+document.querySelector('#color').value
      }
    </script>`
  const checks=[
    {op:'expect',selector:'#output',value:''},
    {op:'fill',selector:'#name',value:'sample'},
    {op:'select',selector:'#color',value:'blue'},
    {op:'click',selector:'#submit'},
    {op:'expect',selector:'#output',value:'sample blue'},
    {op:'expect',selector:'#name',value:'sample'},
    {op:'fill',selector:'#name',value:''},
    {op:'expect',selector:'#name',value:''}
  ]
  const result=await isolated({mode:'web',files:{'template.txt':html},commands:['cp template.txt index.html'],checks})
  assert.equal(result.ok,true,JSON.stringify(result))
  assert.equal(result.tests,19)
  assert.equal(result.files['index.html'],html)
  assert.match(result.log,/1280x800/)
  assert.match(result.log,/390x844/)
})

test('browser refuses an empty page, errors, mobile overflow and failed expectations',integration,async()=>{
  for(const [html,error,checks=[]] of [
    ['<main></main>','empty'],
    ['<p>test</p><script>throw Error("fixture")</script>','javascript'],
    ['<div style="width:640px">wide</div>','overflow'],
    ['<p>wrong</p>','check',web.checks],
    ['<input value="still here">','check',[{op:'expect',selector:'input',value:''}]],
  ]){
    const result=await isolated({...web,files:{'index.html':html},checks})
    assert.equal(result.ok,false)
    assert.equal(result.error,error,JSON.stringify(result))
  }
})
