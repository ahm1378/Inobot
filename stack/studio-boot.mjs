// This process runs only in an isolated worker with no network or secrets.
import {spawnSync} from 'node:child_process'
import {readFileSync,readdirSync,copyFileSync,mkdirSync,cpSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {pathToFileURL} from 'node:url'
import {createHash} from 'node:crypto'
const work='/tmp/application'
const testing=process.argv.includes('--test')
mkdirSync('/tmp/user',{recursive:true})
cpSync('/kit',work,{recursive:true})
cpSync('/npm-cache','/tmp/cache',{recursive:true})
const files=testing?JSON.parse(readFileSync(0,'utf8')):null
const names=testing?Object.keys(files):readdirSync('/bundle')
if(!['logic.js','app.json','checks.json'].every(n=>names.includes(n))||names.length>13)throw Error('Missing modules')
for(const name of names){
  if(!['app.json','checks.json'].includes(name)&&(!/^[a-zA-Z][a-zA-Z0-9_-]{0,62}\.js$/.test(name)||name.toLowerCase()==='client.js'))throw Error('Invalid module')
  if(testing)writeFileSync(join(work,name),files[name],{mode:0o600})
  else copyFileSync('/bundle/'+name,join(work,name))
}
process.chdir(work)
const h=createHash('sha256')
for(const name of ['server.mjs','index.html','client.js','style.css','font.woff2','font-license.txt','engine.mjs','package.json','package-lock.json',...names].sort())
  h.update(name+'\0').update(readFileSync(name)).update('\0')
if(process.env.BUILD_ID!==h.digest('hex'))throw Error('Release contents changed since approval')
const installed=spawnSync('npm',['ci','--offline','--ignore-scripts','--no-fund','--no-audit','--cache=/tmp/cache'],{encoding:'utf8',timeout:17000})
if(installed.status!==0)throw Error('offline install failed: '+installed.status)
const version=JSON.parse(readFileSync('node_modules/quickjs-emscripten/package.json')).version
if(version!==JSON.parse(readFileSync('package.json')).dependencies['quickjs-emscripten'])throw Error('wrong dependency version')
if(testing){
  const {probe}=await import('./studio-probe.mjs')
  const result=await probe(work)
  console.log(JSON.stringify({...result,log:'$ npm ci --offline --ignore-scripts\ninstalled quickjs-emscripten@'+version+' (verified lock)\n'+result.log}))
}else{
  const {createApp}=await import(pathToFileURL(join(work,'server.mjs')))
  const {server}=createApp(process.env)
  const {rmSync,chmodSync}=await import('node:fs')
  const socket=process.env.SOCKET_PATH
  rmSync(socket,{force:true})
  server.listen(socket,()=>{chmodSync(socket,0o600);console.log('online; quickjs-emscripten@'+version)})
  process.once('SIGTERM',()=>server.close())
}
