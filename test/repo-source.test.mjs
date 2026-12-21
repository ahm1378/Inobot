import test from 'node:test'
import assert from 'node:assert/strict'
import {crc32,deflateRawSync,gunzipSync,gzipSync} from 'node:zlib'
import {fetchRepo,parseRepoURL,unpackRepo,packRepo,safeRepoPath,safeRepoText} from '../api/repo-source.mjs'

// Assemble arbitrary tar entries independently of the export path.
function tar(entries){
  const blocks=[]
  for(const [name,text='',type='0'] of entries){
    const h=Buffer.alloc(512),b=Buffer.from(text)
    h.write(name)
    h.write(b.length.toString(8).padStart(11,'0'),124)
    h.fill(32,148,156);h.write(type,156)
    h.write(h.reduce((n,c)=>n+c,0).toString(8).padStart(6,'0')+'\0 ',148)
    blocks.push(h,b,Buffer.alloc((512-b.length%512)%512))
  }
  return gzipSync(Buffer.concat([...blocks,Buffer.alloc(1024)]))
}
test('repository archives round-trip UTF-8 bytes, long PAX paths and nested files deterministically',()=>{
  const files={'src/الف/داده.js':'\ufeffسلام\n','src/index.js':'hello','src/empty':'',['src/'+('dir/'.repeat(40))+'نام.js']:'value'}
  const bytes=packRepo(files)
  assert.deepEqual(unpackRepo(bytes),{files,omitted:0})
  assert.deepEqual(packRepo(Object.fromEntries(Object.entries(files).reverse())),bytes)
  assert.deepEqual(unpackRepo(tar([['./','','5'],['./src/','','5'],['./src/main.py','print(5)']])).files,{'src/main.py':'print(5)'})
})
test('unpacking removes a single wrapper directory, skips credentials, nonfiles and nontext',()=>{
  const data=tar([['tree/','','5'],['tree/file.js','const x=1'],['tree/path/to/main.py','print(5)'],
    ['tree/.git/config','test'],['tree/.env.local','foo'],['tree/user/id_ed25519','example'],
    ['tree/link','','2'],['tree/hard','','1'],['tree/img',Buffer.from([255])],['tree/other','\0x'],
    ['tree/key.js','const apiKey="123456789012345679"'],['tree/vendor/node_modules/main.js','ignored']])
  assert.deepEqual(unpackRepo(data),{omitted:9,files:{'file.js':'const x=1','path/to/main.py':'print(5)'}})
  for(const p of ['../../file','/root','x/./x','file\0name','.GiT/x','.npmrc','a/.ssh/config','__proto__','a\\file','a\u202ejs','x.key'])assert.equal(safeRepoPath(p),false,p)
  assert.equal(safeRepoText('github_pat_'+'a'.repeat(60)),false)
  assert.throws(()=>packRepo({'.env':'x'}),{status:422})
})
test('corrupt, duplicate, ambiguous, oversize or traversing archives fail closed',()=>{
  for(const files of [[['a','b'],['../evil']], [['x','1'],['x','2']], [['x'],['x/y']], [['/evil']], [['dir/../x']], [['C:/bad']]])
    assert.throws(()=>unpackRepo(tar(files)),{status:422})
  const bytes=gunzipSync(tar([['valid','1']]))
  assert.throws(()=>unpackRepo(gzipSync(bytes.subarray(0,1024))),{status:422})
  bytes[0]++
  assert.throws(()=>unpackRepo(gzipSync(bytes)),{status:422})
  assert.throws(()=>unpackRepo(Buffer.alloc(20*1024*1024+1)),{status:413})
  assert.throws(()=>packRepo(Object.fromEntries(Array.from({length:12001},(_,n)=>[n,'a']))),{status:413})
})
test('GitHub snapshots only use fixed hosts and pinned SHA, never forward credentials or follow redirects',async t=>{
  const base='https://github.com/x/y'
  assert.deepEqual(parseRepoURL(base+'.git/'),{owner:'x',repo:'y',ref:'HEAD'})
  assert.deepEqual(parseRepoURL(base+'/tree/fix/x'),{owner:'x',repo:'y',ref:'fix/x'})
  const commit='a'.repeat(40),calls=[]
  t.mock.method(globalThis,'fetch',async(url,opts)=>{
    assert.equal(opts.redirect,'error')
    assert.equal(opts.credentials,'omit')
    assert.equal(opts.headers.authorization,undefined)
    calls.push(url)
    return new Response(url.includes('api.github.com')?commit:tar([['src/a.js','yes']]))
  })
  for(const url of [base+'?token=abc',base+'#../foo',base+'/tree/%2f..',base+'@evil:22','https://github.com.evil/x/y','http://github.com/x/y','https://user:pass@github.com/x/y','https://github.com/x/../y'])
    await assert.rejects(fetchRepo(url),{status:400})
  assert.deepEqual(calls,[])
  assert.deepEqual(await fetchRepo(base+'.git#dev/test'),{files:{'src/a.js':'yes'},commit,omitted:0})
  assert.deepEqual(calls,['https://api.github.com/repos/x/y/commits/dev%2Ftest','https://codeload.github.com/x/y/tar.gz/'+commit])
  await fetchRepo(base+'/commit/'+commit)
  assert.equal(calls.length,3)
  assert.equal(calls[2],calls[1])
})

function zip(items){
  const files=[],central=[]
  let offset=0
  for(const [name,value='',mode='stored'] of items){
    const path=Buffer.from(name),raw=Buffer.from(value)
    const method=mode==='stream'?8:0,body=method?deflateRawSync(raw):raw
    const h=Buffer.alloc(30),c=Buffer.alloc(46),d=Buffer.alloc(method?16:0)
    h.writeUInt32LE(0x04034b50)
    h.writeUInt16LE(20,4);h.writeUInt16LE(0x800+(method?8:0),6);h.writeUInt16LE(method,8)
    h.writeUInt32LE(crc32(raw),14);h.writeUInt32LE(body.length,18);h.writeUInt32LE(raw.length,22)
    h.writeUInt16LE(path.length,26)
    c.writeUInt32LE(0x02014b50);h.copy(c,6,4)
    c.writeUInt32LE(mode==='link'?0xa1ff0000:0,38)
    c.writeUInt32LE(offset,42)
    if(method){
      d.writeUInt32LE(0x08074b50)
      h.copy(d,4,14,26)
      h.fill(0,14,26)
    }
    files.push(h,path,body,d);central.push(c,path)
    offset+=h.length+path.length+body.length+d.length
  }
  const end=Buffer.alloc(22),index=Buffer.concat(central),comment=Buffer.from('x'.repeat(40))
  end.writeUInt32LE(0x06054b50);end.writeUInt16LE(items.length,8);end.writeUInt16LE(items.length,10)
  end.writeUInt32LE(index.length,12);end.writeUInt32LE(offset,16);end.writeUInt16LE(comment.length,20)
  return Buffer.concat([...files,index,end,comment])
}

test('ZIP handles stored and streaming deflated files, UTF-8 paths, Finder resources and GitHub wrapper',()=>{
  const input=zip([['project-main/'],['project-main/src/نام.js','hello','stream'],
    ['project-main/README','test'],['__MACOSX/project-main/._README','rsrc','stream'],
    ['project-main/untouched','README','link'],['project-main/.git/config','private'],
    ['project-main/.env','hidden'],['project-main/logo.png','\0binary','stream']])
  assert.deepEqual(unpackRepo(input),{files:{'src/نام.js':'hello',README:'test'},omitted:5})
})
test('ZIP checks CRC, descriptors, path agreement and limits before accepting files',()=>{
  const plain=zip([['x','1']]),stream=zip([['x','1','stream']])
  const index=b=>b.readUInt32LE(b.length-62+16)
  for(const bytes of [plain.subarray(0,20),zip([['../outside','x']]),zip([['/root','x']]),zip([['dir\\file','x']])])
    assert.throws(()=>unpackRepo(bytes),{status:422})
  const mutate=(bytes,edit,status=422)=>{
    const b=Buffer.from(bytes)
    edit(b,index(b))
    assert.throws(()=>unpackRepo(b),{status})
  }
  mutate(plain,b=>{b[31]^=1})
  mutate(plain,b=>{b[30]^=1})
  mutate(plain,(b,p)=>{b[6]|=1;b[p+8]|=1})
  mutate(stream,(b,p)=>{b[p-12]^=1})
  mutate(stream,(b,p)=>b.writeUInt32LE(49*1024*1024,p+24),413)
  mutate(zip([['a','b'],['a','b']]),(b,p)=>b.writeUInt32LE(0,p+47+42))
})
