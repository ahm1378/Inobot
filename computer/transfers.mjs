import {createHash,randomUUID} from 'node:crypto'
import {constants,link,lstat,mkdir,open,opendir,unlink} from 'node:fs/promises'

const folders=['Transfers','Downloads','Reports']
const limit=20*1024*1024
const {O_DIRECTORY,O_NOFOLLOW,O_NONBLOCK,O_CREAT,O_EXCL,O_RDWR,O_RDONLY}=constants
const digest=data=>createHash('sha256').update(data).digest('hex')
const reject=code=>{throw Object.assign(new Error(code),{code})}
const valid=name=>typeof name==='string'&&name.length>0&&name===name.trim()&&
  name.isWellFormed()&&Buffer.byteLength(name)<=255&&!/^[.]|[.]$|[\/\\\p{Cc}\p{Bidi_Control}\uFFFD]/u.test(name)
const regular=st=>st.isFile()&&st.uid===process.getuid()&&st.nlink===1

// In the Linux worker, resolve file names relative to the open directory even
// if it is renamed or swapped with a symlink during a transfer.
async function directory(root,folder,write,fn){
  if(!folders.includes(folder))reject('invalid')
  const path=root+'/'+folder
  if(write)await mkdir(path,{mode:0o700}).catch(e=>{if(e.code!=='EEXIST')throw e})
  const dir=await open(path,O_DIRECTORY|O_NOFOLLOW|O_RDONLY)
  try{
    const meta=await dir.stat()
    if(meta.uid!==process.getuid())reject('blocked')
    const base=process.platform==='linux'?'/proc/self/fd/'+dir.fd:path
    const result=await fn(base)
    const after=await lstat(path)
    if(after.ino!==meta.ino||after.dev!==meta.dev)reject('stale')
    return result
  }finally{await dir.close()}
}

async function list(root){
  const files=[]
  let truncated=false
  for(const folder of folders){
    const rows=[]
    try{
      await directory(root,folder,false,async base=>{
        let seen=0
        for await(const entry of await opendir(base)){
          if(++seen>5000){truncated=true;break}
          if(!entry.isFile()||!valid(entry.name))continue
          const st=await lstat(base+'/'+entry.name).catch(()=>null)
          if(st&&regular(st)&&st.size<=limit)
            rows.push({folder,name:entry.name,size:st.size,modified:Math.floor(st.mtimeMs)})
        }
      })
    }catch{continue}
    rows.sort((a,b)=>b.modified-a.modified)
    if(rows.length>200)truncated=true
    files.push(...rows.slice(0,200))
  }
  return {files,truncated}
}

async function readFile(file){
  const st=await file.stat()
  if(!regular(st))reject('blocked')
  if(st.size>limit)reject('large')
  const data=Buffer.alloc(st.size)
  for(let offset=0;offset<data.length;){
    const {bytesRead}=await file.read(data,offset,data.length-offset,offset)
    if(!bytesRead)reject('stale')
    offset+=bytesRead
  }
  const after=await file.stat()
  if(!regular(after)||st.size!==after.size||st.ctimeMs!==after.ctimeMs||st.mtimeMs!==after.mtimeMs)
    reject('stale')
  return data
}

async function download(root,folder,name){
  return directory(root,folder,false,async base=>{
    const file=await open(base+'/'+name,O_RDONLY|O_NOFOLLOW|O_NONBLOCK)
    try{return await readFile(file)}
    finally{await file.close()}
  })
}

async function upload(root,name,data){
  return directory(root,'Transfers',true,async base=>{
    // A hidden staging file keeps incomplete writes out of the list. link()
    // publishes only if no file (including a dangling symlink) has that name.
    const temp=base+'/.upload-'+randomUUID()
    const file=await open(temp,O_CREAT|O_EXCL|O_RDWR|O_NOFOLLOW,0o600)
    try{
      await file.writeFile(data)
      await file.sync()
      if(!data.equals(await readFile(file)))reject('integrity')
      const target=base+'/'+name
      await link(temp,target)
      await unlink(temp)
      const st=await lstat(target)
      const current=await file.stat()
      if(!regular(st)||st.ino!==current.ino||st.dev!==current.dev||st.size!==data.length)reject('integrity')
      return {ok:true,sha256:digest(data),size:data.length}
    }catch(e){
      await unlink(temp).catch(()=>{})
      throw e
    }finally{await file.close()}
  })
}

async function readBody(req){
  if(req.headers['content-type']!=='application/octet-stream')reject('invalid')
  if(Number(req.headers['content-length'])>limit)reject('large')
  const chunks=[]
  let size=0
  for await(const part of req.iterator({destroyOnReturn:false})){
    if((size+=part.length)>limit)reject('large')
    chunks.push(part)
  }
  const bytes=Buffer.concat(chunks,size)
  if(digest(bytes)!==req.headers['x-file-sha256'])reject('integrity')
  return bytes
}

const errors={invalid:400,blocked:403,missing:404,stale:409,exists:409,large:413,integrity:422,failed:500}
const filesystem={EEXIST:'exists',ENOENT:'missing',EACCES:'blocked',ELOOP:'blocked',ENOTDIR:'blocked',EISDIR:'blocked'}
export async function transfer(req,res,root='/work'){
  res.setHeader('Cache-Control','private, no-store')
  res.setHeader('Content-Type','application/json; charset=utf-8')
  try{
    const q=new URL(req.url,'http://worker').searchParams
    const name=q.get('name')
    if(req.method==='GET'&&!q.size)return res.end(JSON.stringify(await list(root)))
    if(!valid(name))reject('invalid')
    if(req.method==='POST'&&q.size===1){
      const result=await upload(root,name,await readBody(req))
      return res.end(JSON.stringify(result))
    }
    if(req.method==='GET'&&q.size===2){
      const bytes=await download(root,q.get('folder'),name)
      res.setHeader('Content-Type','application/octet-stream')
      res.setHeader('Content-Length',bytes.length)
      res.setHeader('X-File-Sha256',digest(bytes))
      return res.end(bytes)
    }
    reject('invalid')
  }catch(error){
    const code=Object.hasOwn(errors,error.code)?error.code:filesystem[error.code]||'failed'
    res.statusCode=errors[code]
    res.end(JSON.stringify({error:code}))
  }
}
