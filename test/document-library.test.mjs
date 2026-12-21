import {test} from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {existsSync,mkdtempSync,readdirSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {Readable} from 'node:stream'
import {PDFDocument} from 'pdf-lib'
import {chromium} from 'playwright-core'
import {openStore} from '../api/store.mjs'
import {createDocuments,pageSelection} from '../api/documents.mjs'
import {producePDF} from '../api/pdf-produce.mjs'

const owner=randomUUID(),other=randomUUID(),MB=1024**2
const error=status=>({status,public:true})
function fixture(t){
  const dir=mkdtempSync(join(tmpdir(),'hamrah-library-'))
  let store
  function reopen(){
    store?.db.close()
    store=openStore(dir,{})
    return {store,docs:createDocuments(store)}
  }
  t.after(()=>{store.db.close();rmSync(dir,{force:true,recursive:true})})
  const lib=reopen()
  for(const uid of [owner,other])store.run('INSERT INTO accounts(id,name) VALUES (?,?)',uid,uid)
  return {...lib,reopen}
}
async function pdf(lines,{encrypted=false}={}){
  const doc=await PDFDocument.create()
  for(const line of lines){
    const page=doc.addPage([420,600])
    if(line)page.drawText(line,{size:11,x:20,y:510})
  }
  if(encrypted)doc.context.trailerInfo.Encrypt=doc.context.register(doc.context.obj({Filter:'Standard'}))
  return Buffer.from(await doc.save({useObjectStreams:false}))
}
function upload(docs,bytes,name='example.pdf',uid=owner,headers={}){
  const body=Readable.from(Array.isArray(bytes)?bytes:[bytes.subarray(0,5),bytes.subarray(5)])
  body.headers={'content-type':'application/pdf',...headers}
  return docs.upload(uid,body,new URLSearchParams({name}))
}
function download(docs,uid,id){
  const headers={}
  let data
  docs.download(uid,id,{setHeader:(key,value)=>{headers[key]=value},end:bytes=>{data=bytes}})
  return {headers,data}
}

test('page selection keeps order and duplicates across Persian, Arabic and Latin digits',()=>{
  assert.deepEqual(pageSelection(' ۳ ، ١ – ٢ , 4—5,۲  ',5),[3,1,2,4,5,2])
  assert.deepEqual(pageSelection(' ',3),[1,2,3])
  assert.equal(pageSelection('',200).length,200)
  assert.deepEqual(pageSelection('۲۱۱',300),[211])
  for(const bad of ['0','۲-۱','-1','1-','3,','1.5','2,,1','+1','5','01','۱/۲','1-3-4']){
    assert.throws(()=>pageSelection(bad,4),error(400),bad)
  }
  assert.throws(()=>pageSelection('',201),error(400))
  assert.throws(()=>pageSelection('1-200,1',200),error(400))
})

test('real PDFs survive a restart and decrypt under the owning account and document id only',async t=>{
  const {docs,store,reopen}=fixture(t)
  const bytes=await pdf(['Confidential benchmark','Test transcript']),name="پژوهش 'الف'.PDF"
  const info=await upload(docs,bytes,name)
  assert.deepEqual(docs.list(owner),[info])
  assert.deepEqual(docs.text(owner,info.id),{text:'Confidential benchmark\n\nTest transcript',truncated:false})
  assert.equal(info.bytes,bytes.length)
  assert.equal(info.pages,2)
  assert.equal(info.readable,true)
  const raw=store.get('SELECT metadata,content,extracted FROM documents WHERE id=?',info.id)
  for(const data of Object.values(raw)){
    const blob=Buffer.from(data)
    for(const plain of [name,'Confidential benchmark','%PDF-',bytes.toString('base64').slice(0,80)]){
      assert.ok(!blob.includes(plain))
    }
  }
  const key='pdf/'+owner+'/'+info.id+'/'
  assert.equal(store.open(key+'meta',raw.metadata).name,name)
  assert.throws(()=>store.open(key+'text',raw.content))
  assert.throws(()=>store.open('pdf/'+other+'/'+info.id+'/text',raw.extracted))
  assert.throws(()=>store.open('pdf/'+owner+'/'+randomUUID()+'/meta',raw.metadata))
  const restored=reopen()
  assert.deepEqual(restored.docs.list(owner),[info])
  assert.equal(restored.docs.text(owner,info.id).text,'Confidential benchmark\n\nTest transcript')
  const {headers,data}=download(restored.docs,owner,info.id)
  assert.deepEqual(data,bytes)
  assert.equal(headers['Content-Length'],bytes.length)
  assert.equal(headers['Content-Type'],'application/pdf')
  assert.match(headers['Content-Security-Policy'],/sandbox/)
  assert.match(headers['Content-Disposition'],/^attachment;.*filename\*=UTF-8''%D9.*%27/)
  const tampered=Buffer.from(raw.content)
  tampered[tampered.length-1]^=1
  restored.store.run('UPDATE documents SET content=? WHERE id=?',tampered,info.id)
  assert.throws(()=>download(restored.docs,owner,info.id))
})

test('foreign ids cannot disclose, rank, combine, or delete a document',async t=>{
  const {docs,store}=fixture(t)
  const bytes=await pdf(['Private data'])
  const mine=await upload(docs,bytes)
  const foreign=await upload(docs,bytes,'example.pdf',other)
  assert.deepEqual(docs.list(owner),[mine])
  assert.deepEqual(docs.list(other),[foreign])
  for(const [uid,id,own] of [[owner,foreign.id,mine.id],[other,mine.id,foreign.id]]){
    assert.throws(()=>docs.text(uid,id),error(404))
    assert.throws(()=>download(docs,uid,id),error(404))
    assert.throws(()=>docs.remove(uid,{id}),error(404))
    assert.throws(()=>docs.rank(uid,{query:'data',ids:[own,id]}),error(404))
    await assert.rejects(docs.combine(uid,{title:'Mix',parts:[{id:own,pages:''},{id,pages:'1'}]}),error(404))
  }
  assert.deepEqual(docs.remove(owner,{id:mine.id}),{ok:true})
  assert.throws(()=>docs.text(owner,mine.id),error(404))
  assert.throws(()=>docs.remove(owner,{id:mine.id}),error(404))
  assert.deepEqual(download(docs,other,foreign.id).data,bytes)
  store.run('DELETE FROM accounts WHERE id=?',other)
  assert.equal(store.get('SELECT count(*) n FROM documents').n,0)
})

test('invalid names, content type, malformed, encrypted and oversized uploads leave no rows',async t=>{
  const {docs}=fixture(t)
  const bytes=await pdf(['Valid example'])
  for(const name of ['','../x.pdf','a/b.pdf','\\x.pdf','x.png','x.pdf\n','a\u202eb.pdf','.hidden.pdf','ن'.repeat(126)+'.pdf']){
    await assert.rejects(upload(docs,bytes,name),error(400))
  }
  await assert.rejects(upload(docs,bytes,'x.pdf',owner,{'content-type':'text/plain'}),error(422))
  await assert.rejects(upload(docs,bytes,'x.pdf',owner,{'content-length':String(20*MB+1)}),error(413))
  await assert.rejects(upload(docs,Array(21).fill(Buffer.alloc(MB))),error(413))
  for(const bad of [Buffer.alloc(0),Buffer.from('bad'),Buffer.from('%PDF-1.6\nmalformed'),await pdf(['Secret'],{encrypted:true})]){
    await assert.rejects(upload(docs,bad),error(422))
  }
  assert.deepEqual(docs.list(owner),[])
  const first=upload(docs,bytes)
  await assert.rejects(upload(docs,bytes),error(409))
  assert.equal((await first).pages,1)
  assert.equal(docs.list(owner).length,1)
})

test('ordered combinations attach only to a running owned turn and survive chat deletion',async t=>{
  const {docs,store}=fixture(t)
  const a=await upload(docs,await pdf(['First','Second','Third']))
  const b=await upload(docs,await pdf(['Fourth']))
  const turn=randomUUID()
  const plan={title:'گزیده',parts:[{id:a.id,pages:'۳،۱'},{id:b.id,pages:''},{id:a.id,pages:'۱'}]}
  store.run("INSERT INTO turns(id,uid,bot,status) VALUES (?,?,'assistant','running')",turn,owner)
  const foreign=randomUUID()
  store.run("INSERT INTO turns(id,uid,bot,status) VALUES (?,?,'assistant','running')",foreign,other)
  await assert.rejects(docs.combine(owner,plan,foreign),error(409))
  const out=await docs.combine(owner,plan,turn)
  assert.equal(out.name,'گزیده.pdf')
  assert.equal(out.pages,4)
  assert.equal(docs.text(owner,out.id).text,'Third\n\nFirst\n\nFourth\n\nFirst')
  const history=[{id:turn},{id:'unrelated'}]
  assert.deepEqual(docs.attach(owner,history),[{id:turn,documents:[out]},history[1]])
  assert.deepEqual(docs.attach(other,history),history)
  assert.equal(history[0].documents,undefined)
  await assert.rejects(docs.combine(owner,{title:'Invalid',parts:[{id:a.id,pages:'4'}]}),error(400))
  const many={id:b.id,pages:Array(101).fill('1').join(',')}
  await assert.rejects(docs.combine(owner,{title:'Oversized',parts:[many,many]}),error(413))
  const canceled=docs.combine(owner,plan,turn)
  store.run("UPDATE turns SET status='failed' WHERE id=?",turn)
  await assert.rejects(canceled,error(409))
  assert.equal(docs.list(owner).length,3)
  store.run('DELETE FROM turns WHERE id=?',turn)
  assert.deepEqual(docs.attach(owner,history),history)
  assert.equal(docs.text(owner,out.id).text,'Third\n\nFirst\n\nFourth\n\nFirst')
})

test('storage and merge byte budgets apply per user before opening the input blobs',async t=>{
  const {docs,store}=fixture(t)
  // Populate only the size ledger and encrypted summaries to exercise these
  // limits without allocating or parsing 300 MiB of mock content.
  function reserve(bytes){
    const id=randomUUID()
    const summary=store.seal('pdf/'+owner+'/'+id+'/meta',{name:'fixed.pdf',pages:1,readable:false})
    store.run('INSERT INTO documents(id,uid,created,bytes,metadata,content,extracted) VALUES (?,?,?,?,?,?,?)',
      id,owner,1,bytes,summary,Buffer.alloc(0),Buffer.alloc(0))
    return id
  }
  const large=Array.from({length:15},()=>reserve(20*MB))
  const bytes=await pdf(['Small file'])
  await assert.rejects(upload(docs,bytes),error(409))
  await assert.rejects(docs.combine(owner,{title:'Oversized',parts:large.slice(0,4).map(id=>({id,pages:'1'}))}),error(413))
  assert.equal((await upload(docs,bytes,'other.pdf',other)).pages,1)
  docs.remove(owner,{id:large.pop()})
  const saved=await upload(docs,bytes)
  for(let n=15;n<200;n++)reserve(1000)
  await assert.rejects(upload(docs,bytes),error(409))
  docs.remove(owner,{id:saved.id})
  assert.equal((await upload(docs,bytes)).pages,1)
  assert.equal(docs.list(owner).length,200)
  assert.equal(docs.list(other).length,1)
})

test('rank counts distinct terms, preserves ties, and flags non-readable or truncated documents',async t=>{
  const {docs}=fixture(t)
  const small=await upload(docs,await pdf(['Python Python Python']), 'short.pdf')
  const full=await upload(docs,await pdf(['Python and C++','Acoustic models in SQL']), 'research.pdf')
  const blank=await upload(docs,await pdf(['']), 'scan.pdf')
  const long=await upload(docs,await pdf(['Python',...Array(79).fill(''),'SQL']), 'long.pdf')
  const query='The Python python SQL C++ training 2026'
  const {results}=docs.rank(owner,{ids:[blank.id,small.id,full.id,full.id,long.id],query})
  assert.deepEqual(results.map(r=>r.id),[full.id,small.id,long.id,blank.id])
  assert.deepEqual(results[0].matched,['python','sql','c++'])
  assert.deepEqual(results[0].missing,['training'])
  assert.deepEqual(results[1].matched,['python'])
  assert.deepEqual(results[2].matched,['python'])
  assert.ok(results[2].truncated)
  assert.equal(results[3].readable,false)
  assert.deepEqual(results[3].matched,[])
  assert.doesNotMatch(JSON.stringify(results),/Acoustic/)
  assert.throws(()=>docs.rank(owner,{ids:[small.id],query:'the and 2026 برای'}),error(400))
})

const dist=new URL('../dist/',import.meta.url)
const browser=process.env.TEST_CHROMIUM_EXECUTABLE||process.env.CHROMIUM_EXECUTABLE||chromium.executablePath()
const render=existsSync(browser)&&existsSync(dist)&&readdirSync(dist).some(f=>f.startsWith('vazirmatn-arabic-'))
test('Persian PDF uploads and combined pages restore fragmented glyphs and preserve years for ranking',
  {skip:render?false:'Requires a built dist/ and Chromium'},async t=>{
    const {docs}=fixture(t)
    const line='ارزیابی بازشناسی گفتار فارسی و یادگیری ماشین'
    const year='در سال ۱۴۰۲ تعداد ۱۲۳ نمونه بررسی شد.'
    const english='Signal processing for speech recognition'
    const bytes=await producePDF({style:'report',title:'خلاصه مقاله',text:[line,year,english].join('\n')})
    // Re-upload the bytes so the library cannot fall back to the original input.
    const uploaded=await upload(docs,bytes,'گفتار.pdf')
    const merged=await docs.combine(owner,{title:'گزیده',parts:[{id:uploaded.id,pages:'۱'}]})
    const query='گفتار فارسی یادگیری ماشین'
    for(const {id} of [uploaded,merged]){
      const {text}=docs.text(owner,id)
      for(const sentence of [line,year,english])assert.ok(text.includes(sentence),sentence)
      const [hit]=docs.rank(owner,{ids:[id],query}).results
      assert.deepEqual(hit.matched,query.split(' '))
      assert.deepEqual(hit.missing,[])
    }
  })
