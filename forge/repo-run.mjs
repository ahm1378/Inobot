// The bridge trusts the container exit status only. All stdout/stderr is untrusted text.
import {existsSync,mkdirSync,readFileSync,readdirSync,symlinkSync,writeFileSync} from 'node:fs'
import {dirname} from 'node:path'

const root='/work/repo'
const invalid=()=>{throw Error('invalid repository input')}
const envRe=/^[a-f0-9]{32}$/

export function validateRepoJob(job){
  if(!job||Object.keys(job).some(k=>!['files','command','envId','net'].includes(k)))invalid()
  const {files,command,envId,net}=job
  if(envId!==undefined&&(typeof envId!=='string'||!envRe.test(envId)))invalid()
  if(net!==undefined&&(typeof net!=='boolean'||(net&&!envId)))invalid()
  if(!files||Array.isArray(files)||Object.getPrototypeOf(files)!==Object.prototype||
     typeof command!=='string'||!command.trim()||command.includes('\0')||!command.isWellFormed()||
     Buffer.byteLength(command)>32768)invalid()
  const names=Object.keys(files)
  if(!names.length||names.length>12000)invalid()
  let bytes=0
  for(const name of names){
    if(!name.isWellFormed()||Buffer.byteLength(name)>2048||/[\\\p{Cc}]/u.test(name))invalid()
    const parts=name.split('/')
    if(parts.length>128||parts.some(p=>!p||p==='.'||p==='..'||p.toLowerCase()==='.git'||Buffer.byteLength(p)>255))invalid()
    const value=files[name]
    if(typeof value!=='string'||!value.isWellFormed()||value.includes('\0')||
       (bytes+=Buffer.byteLength(value))>16*1024*1024)invalid()
    for(let i=name.indexOf('/');i!==-1;i=name.indexOf('/',i+1))if(Object.hasOwn(files,name.slice(0,i)))invalid()
  }
  return job
}

function sandbox(net=false,hasEnv=false){
  if(process.platform!=='linux'||process.getuid()!==1000||process.env.HAMRAH_REPO!=='1'||
     import.meta.filename!=='/opt/worker/repo-run.mjs'||typeof process.execve!=='function')return false
  const status=readFileSync('/proc/self/status','utf8')
  const mounts=readFileSync('/proc/self/mountinfo','utf8').split('\n')
  const base=/^NoNewPrivs:\s+1$/m.test(status)&&/^CapEff:\s+0+$/m.test(status)&&
    mounts.some(m=>m.split(' ')[4]==='/'&&m.split(' ')[5].split(',').includes('ro'))&&
    mounts.some(m=>m.split(' ')[4]==='/tmp'&&m.includes(' - tmpfs '))&&
    mounts.some(m=>m.split(' ')[4]==='/work'&&m.includes(' - tmpfs '))
  if(!base)return false
  const envMount=mounts.find(m=>m.split(' ')[4]==='/env')
  if(!net){
    if(hasEnv&&(!envMount||!envMount.split(' ')[5].split(',').includes('ro')))return false
    return readdirSync('/sys/class/net').every(name=>name==='lo')
  }
  return hasEnv&&!!envMount&&envMount.split(' ')[5].split(',').includes('rw')&&
    process.env.HAMRAH_REPO_NET==='proxy'&&/^http:\/\/[a-z0-9.-]+:3128$/i.test(process.env.HTTPS_PROXY||'')
}

if(import.meta.main){
  let job
  try{
    job=validateRepoJob(JSON.parse(readFileSync(0,'utf8')))
  }catch{process.stderr.write('Invalid repository files, path or command\n');process.exit(65)}
  const net=job.net===true,hasEnv=typeof job.envId==='string'
  if(!sandbox(net,hasEnv))process.exit(125)
  process.umask(0o077)
  mkdirSync(root)
  mkdirSync('/tmp/home')
  // No commands run until the entire tree is created. There are no symlinks,
  // bind mounts, external paths, Docker credentials or host service sockets.
  for(const [name,content] of Object.entries(job.files)){
    const dest=root+'/'+name
    mkdirSync(dirname(dest),{recursive:true})
    writeFileSync(dest,content,{flag:'wx',mode:content.startsWith('#!')?0o700:0o600})
  }
  if(!net&&hasEnv&&existsSync('/env/node_modules')&&!existsSync(root+'/node_modules')){
    try{symlinkSync('/env/node_modules',root+'/node_modules','dir')}catch{}
  }
  process.chdir(root)
  const pyPath=existsSync(root+'/src')?root+'/src:'+root:root
  const pathDirs=[
    ...(hasEnv?['/env/venv/bin',root+'/node_modules/.bin','/env/node_modules/.bin','/env/npm-global/bin','/env/cargo/bin']:[]),
    '/usr/local/bin','/usr/bin','/bin'
  ].join(':')
  const baseEnv={
    HOME:'/tmp/home',TMPDIR:'/work',PATH:pathDirs,LANG:'C.UTF-8',LC_ALL:'C.UTF-8',
    CI:'1',TERM:'dumb',NO_COLOR:'1',TZ:'UTC',PYTHONDONTWRITEBYTECODE:'1',
    PYTHONPYCACHEPREFIX:'/work/.pycache',PYTHONPATH:pyPath,
    GOCACHE:'/work/.gocache',CARGO_TARGET_DIR:'/work/.cargo-target',
    ...(hasEnv?{
      VIRTUAL_ENV:'/env/venv',
      GOMODCACHE:'/env/go/pkg/mod',
      GOPATH:'/env/go',
      CARGO_HOME:'/env/cargo',
      NODE_PATH:'/env/node_modules:/env/npm-global/lib/node_modules',
    }:{}),
    npm_config_audit:'false',npm_config_fund:'false',
    PLAYWRIGHT_BROWSERS_PATH:'/opt/browser'
  }
  if(net){
    const proxy=process.env.HTTPS_PROXY
    const setupScript=`set -e -o pipefail
mkdir -p /env/cache/pip /env/cache/npm /env/go/pkg/mod /env/cargo /env/npm-global
if [ ! -x /env/venv/bin/python ]; then
  python3 -m venv --system-site-packages /env/venv
  /env/venv/bin/pip install --quiet --upgrade pip
fi
if [ ! -x /env/venv/bin/pytest ]; then
  printf '#!/bin/sh\nexec /env/venv/bin/python -m pytest "$@"\n' > /env/venv/bin/pytest
  chmod 755 /env/venv/bin/pytest
fi
if [ -d /env/node_modules ] && [ ! -e /work/repo/node_modules ]; then
  cp -a /env/node_modules /work/repo/node_modules
fi
(
${job.command}
)
if [ -d /work/repo/node_modules ]; then
  rm -rf /env/node_modules
  cp -a /work/repo/node_modules /env/node_modules
fi`
    process.execve('/bin/bash',['bash','--noprofile','--norc','-e','-o','pipefail','-c',setupScript],{
      ...baseEnv,
      HTTPS_PROXY:proxy,HTTP_PROXY:proxy,https_proxy:proxy,http_proxy:proxy,
      PIP_CACHE_DIR:'/env/cache/pip',PIP_DISABLE_PIP_VERSION_CHECK:'1',
      npm_config_cache:'/env/cache/npm',npm_config_prefix:'/env/npm-global',
    })
  }else{
    process.execve('/bin/bash',['bash','--noprofile','--norc','-e','-o','pipefail','-c',job.command],{
      ...baseEnv,
      GOPROXY:'off',CARGO_NET_OFFLINE:'true',PIP_NO_INDEX:'1',npm_config_offline:'true',
    })
  }
}
