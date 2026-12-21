import test from 'node:test'
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {link,mkdir,mkdtemp,readdir,readFile,rm,stat,symlink,truncate,writeFile} from 'node:fs/promises'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {Readable} from 'node:stream'
import {createComputer} from '../api/computer.mjs'
import {transfer} from '../computer/transfers.mjs'

const keys={COMPUTER_TOKEN_1:'a'.repeat(64),COMPUTER_TOKEN_2:'b'.repeat(64),COMPUTER_TOKEN_3:'c'.repeat(64)}
const mime='application/octet-stream'
const hash=data=>createHash('sha256').update(data).digest('hex')
const limit=20*1024*1024
const sample=Buffer.from([0,256-1,240,23,22,10,13,16,19,0])
const filename='فایل نمونه‌ من (1)&2.bin'
function request(method,body,headers){
  return Object.assign(Readable.from(body?[body]:[]),{method,headers})
}
function response(){
  return {
    headers:new Headers(),statusCode:200,
    setHeader(key,value){this.headers.set(key,value)},
    end(value){this.data=value}
  }
}

async function setup(t){
  const root=await mkdtemp(join(tmpdir(),'transfer-test-'))
  t.after(()=>rm(root,{recursive:true,force:true}))
  const folder=n=>join(root,'pc'+n)
  for(const n of [1,2])await mkdir(folder(n))
  const worker=async(slot,url,method,body,headers={})=>{
    const req=request(method,body,headers)
    req.url=url
    const res=response()
    await transfer(req,res,folder(slot))
    return res
  }
  const fetchCalls=[]
  const pc=createComputer({env:keys,slotFor:uid=>({one:1,two:2})[uid],fetch:async(url,{method,headers,body,redirect})=>{
    const target=new URL(url)
    assert.equal(redirect,'error')
    assert.match(target.host,/^computer[12]:7920$/)
    const slot=+target.hostname.at(-1)
    assert.equal(headers.authorization,'Bearer '+keys['COMPUTER_TOKEN_'+slot])
    fetchCalls.push(url)
    const res=await worker(slot,target.pathname+target.search,method,body,headers)
    return new Response(res.data,{status:res.statusCode,headers:res.headers})
  }})
  async function call(params={},body,headers={},uid='one'){
    const req=request(body?'POST':'GET',body,{'content-type':mime,...headers})
    const res=response()
    const result=await pc.transfers(uid,req,res,new URLSearchParams(params))
    return result??res
  }
  return {folder,worker,pc,call,fetchCalls}
}

test('binary upload, verified downloads and listing stay on the signed-in desktop',async t=>{
  const {folder,call}=await setup(t)
  const stored=await call({name:filename},sample,{'x-file-sha256':hash(sample)})
  assert.deepEqual(stored,{ok:true,size:sample.length,sha256:hash(sample)})
  const name=join(folder(1),'Transfers',filename)
  assert.deepEqual(await readFile(name),sample)
  const info=await stat(name)
  assert.equal(info.mode&0o777,0o600)
  assert.equal(info.nlink,1)
  assert.deepEqual((await call()).files.map(item=>item.name),[filename])
  assert.deepEqual((await call({},null,{},'two')).files,[])
  const query={folder:'Transfers',name:filename}
  await assert.rejects(call(query,null,{},'two'),{status:404})
  const result=await call(query)
  assert.deepEqual(result.data,sample)
  assert.equal(result.headers.get('x-file-sha256'),hash(sample))
  assert.equal(result.headers.get('content-type'),mime)
  assert.equal(result.headers.get('cross-origin-resource-policy'),'same-origin')
  assert.equal(decodeURIComponent(result.headers.get('content-disposition').split("UTF-8''")[1]),filename)
  await assert.rejects(call({name:filename},Buffer.from('different')),{status:409})
  assert.deepEqual(await readFile(name),sample)
  assert.deepEqual(await readdir(join(folder(1),'Transfers')),[filename])
  await call({name:'empty.txt'},Buffer.alloc(0))
  assert.equal((await call({name:'empty.txt',folder:'Transfers'})).data.length,0)
})

test('gateway rejects unsafe paths, missing desktop, cross-site, mismatched digest and oversized inputs before contact',async t=>{
  const {call,fetchCalls}=await setup(t)
  for(const name of ['','.', '..', '../profile','a/b','a\\b','name\r\nInjected: true','.env','name\u202eexe','ف'.repeat(130)])
    await assert.rejects(call({name},sample),{status:400})
  await assert.rejects(call({name:filename,folder:'Downloads'},sample),{status:400})
  await assert.rejects(call({name:filename,folder:'profile'}),{status:400})
  await assert.rejects(call({},null,{},'unknown'),{status:503})
  await assert.rejects(call({},null,{'sec-fetch-site':'cross-site'}),{status:403})
  await assert.rejects(call({name:filename},sample,{'content-type':'text/plain'}),{status:415})
  await assert.rejects(call({name:filename},sample,{'x-file-sha256':'0'.repeat(64)}),{status:422})
  await assert.rejects(call({name:filename},sample,{'content-length':String(limit+1)}),{status:413})
  await assert.rejects(call({name:filename},Buffer.alloc(limit+1)),{status:413})
  assert.equal(fetchCalls.length,0)
})

test('only regular single-link files in the three permitted directories are downloadable',async t=>{
  const {call,folder,worker}=await setup(t)
  const root=folder(1)
  for(const dir of ['profile','Downloads','Reports'])await mkdir(join(root,dir))
  const secret=join(root,'profile','cookies.sqlite')
  await writeFile(secret,'private')
  await symlink(join(root,'profile'),join(root,'Transfers'))
  await symlink(secret,join(root,'Downloads','link.dat'))
  await link(secret,join(root,'Reports','hard.csv'))
  await writeFile(join(root,'Downloads','valid.pdf'),sample)
  await writeFile(join(root,'Reports','valid.csv'),sample)
  await writeFile(join(root,'Reports','large.bin'),'')
  await truncate(join(root,'Reports','large.bin'),limit+1)
  assert.deepEqual((await call()).files.map(item=>item.name),['valid.pdf','valid.csv'])
  for(const [dir,name] of [['Downloads','valid.pdf'],['Reports','valid.csv']])
    assert.deepEqual((await call({folder:dir,name})).data,sample)
  for(const [dir,name] of [['Transfers','cookies.sqlite'],['Downloads','link.dat'],['Reports','hard.csv']])
    await assert.rejects(call({folder:dir,name}),{status:403})
  await assert.rejects(call({folder:'Reports',name:'large.bin'}),{status:413})
  await assert.rejects(call({name:'evil.bin'},sample),{status:403})
  assert.deepEqual(await readdir(join(root,'profile')),['cookies.sqlite'])
  for(const path of ['?folder=profile&name=cookies.sqlite','?folder=Downloads&name=..%2Fprofile%2Fcookies.sqlite']){
    const res=await worker(1,'/transfers'+path,'GET')
    assert.equal(res.statusCode,400)
  }
  assert.equal((await worker(1,'/transfers?name=upload.bin','POST',sample,{'content-type':mime,'x-file-sha256':'0'.repeat(64)})).statusCode,422)
})

test('a corrupt response cannot be forwarded as a successful download or upload',async()=>{
  const pc=createComputer({env:keys,slotFor:()=>1,fetch:async(url,options)=>options.body?
    Response.json({ok:true,size:sample.length,sha256:'bad'}):
    new Response(sample,{headers:{'content-type':mime,'x-file-sha256':'bad'}})})
  for(const upload of [true,false]){
    const res=response()
    const q=new URLSearchParams(upload?{name:filename}:{folder:'Reports',name:filename})
    await assert.rejects(pc.transfers('one',request(upload?'POST':'GET',upload?sample:null,{'content-type':mime}),res,q),{status:422})
    assert.equal(res.data,undefined)
  }
})

test('the 20 MiB limit is inclusive and concurrent requests cannot replace a file',async t=>{
  const {call,folder,worker}=await setup(t)
  const data=Buffer.alloc(limit,0x68)
  const first=call({name:'boundary.bin'},data,{'content-length':String(limit)})
  await assert.rejects(call({name:'boundary.bin'},sample),{status:409})
  assert.equal((await first).size,limit)
  assert.equal((await stat(join(folder(1),'Transfers','boundary.bin'))).size,limit)
  const [a,b]=await Promise.all([sample,Buffer.from('other')].map(body=>
    worker(1,'/transfers?name=once.bin','POST',body,{'content-type':mime,'x-file-sha256':hash(body)})))
  assert.deepEqual([a.statusCode,b.statusCode].sort(),[200,409])
  const downloaded=await call({name:'once.bin',folder:'Transfers'})
  assert.equal(downloaded.headers.get('x-file-sha256'),JSON.parse((a.statusCode===200?a:b).data).sha256)
})
