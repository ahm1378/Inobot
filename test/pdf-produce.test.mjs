import {test} from 'node:test'
import assert from 'node:assert/strict'
import {existsSync,readdirSync} from 'node:fs'
import {PDFDocument,PDFName} from 'pdf-lib'
import {chromium} from 'playwright-core'
import {producePDF,combinePDF} from '../api/pdf-produce.mjs'
import {extractPdf} from '../api/papers.mjs'

const executable=process.env.TEST_CHROMIUM_EXECUTABLE||process.env.CHROMIUM_EXECUTABLE||chromium.executablePath()
const dist=new URL('../dist/',import.meta.url)
const render=existsSync(executable)&&existsSync(dist)&&readdirSync(dist).some(f=>f.startsWith('vazirmatn-arabic-'))

async function sample(sizes,{encrypted=false}={}){
  const pdf=await PDFDocument.create()
  for(const size of sizes){
    const page=pdf.addPage([size,600])
    page.drawText('Example '+size,{x:40,y:500})
    const link=pdf.context.obj({Type:'Annot',Subtype:'Link',Rect:[0,0,10,10],
      A:{Type:'Action',S:'URI',URI:'https://example.org/'}})
    page.node.set(PDFName.of('Annots'),pdf.context.obj([pdf.context.register(link)]))
    page.node.set(PDFName.of('AA'),pdf.context.obj({}))
  }
  pdf.catalog.set(PDFName.of('OpenAction'),pdf.context.obj([pdf.getPage(0).ref,'Fit']))
  if(encrypted)pdf.context.trailerInfo.Encrypt=pdf.context.register(pdf.context.obj({Filter:'Standard'}))
  return Buffer.from(await pdf.save({useObjectStreams:false}))
}

test('invalid plain text and styles rejected before launching a renderer',async()=>{
  for(const input of [{title:'',text:'Hi'},{title:'Sample',text:'   '},{title:'Hello',text:'x'.repeat(30001)},
    {title:'Test',text:'A',style:'<img>'},{title:'Test',text:'\u0000\u202e'},{title:'Test',text:'\ud800'}]){
    await assert.rejects(producePDF(input),{status:400,public:true})
  }
})

test('page order, duplicates and mixed documents, without interactive elements or unselected pages',async()=>{
  const first=await sample([250,270,280]),second=await sample([420])
  const result=await combinePDF([{bytes:first,pages:[3,1,1]},{bytes:second,pages:[1]}])
  assert.ok(Buffer.isBuffer(result))
  const pdf=await PDFDocument.load(result)
  assert.deepEqual(pdf.getPages().map(p=>p.getWidth()),[280,250,250,420])
  for(const page of pdf.getPages()){
    assert.equal(page.node.has(PDFName.of('AA')),false)
    assert.equal(page.node.has(PDFName.of('Annots')),false)
  }
  assert.equal(pdf.catalog.has(PDFName.of('OpenAction')),false)
  const {pages}=await extractPdf(result)
  assert.deepEqual(pages,['Example 280','Example 250','Example 250','Example 420'])
})

test('bounds, encrypted and damaged sources, nonexistent pages and worker recovery',async()=>{
  const bytes=await sample([240])
  for(const pages of [[],[0],[1.2],['1'],[-1],Array(201).fill(1),[2]]){
    await assert.rejects(combinePDF([{bytes,pages}]),{status:400,public:true})
  }
  for(const input of [[],null,[{bytes:Buffer.from('bad'),pages:[1]}],Array(26).fill({bytes,pages:[1]})]){
    await assert.rejects(combinePDF(input),{status:400,public:true})
  }
  const large=Buffer.alloc(3*1024*1024)
  large.write('%PDF-1.7')
  await assert.rejects(combinePDF(Array(21).fill({bytes:large,pages:[1]})),{status:413})
  await assert.rejects(combinePDF([{bytes:Buffer.from('%PDF-1.6 bad file'),pages:[1]}]),{status:422})
  const encrypted=await sample([240],{encrypted:true})
  await assert.rejects(combinePDF([{bytes:encrypted,pages:[1]}]),err=>err.status===422&&/رمز/.test(err.message))
  const job=combinePDF([{bytes,pages:Array(200).fill(1)}])
  await assert.rejects(combinePDF([{bytes,pages:[1]}]),{status:429})
  await assert.rejects(producePDF({title:'Example',text:'Test'}),{status:429})
  assert.equal((await PDFDocument.load(await job)).getPageCount(),200)
})

test('offline A4 typography, page counters, escaped literal markup and mixed scripts',
  {skip:render?false:'Requires a built dist/ and Chromium'},async()=>{
    const docs=[]
    for(const style of ['letter','resume','report']){
      const text='Dear reader,\n\n# Research\n- English text\n- آزمایش متن فارسی\n\n'+
        '<script>not a script</script>\n<img src="https://example.org/">\n'+
        (style==='report'?'A paragraph for the second page.\n'.repeat(65):'Thank you.')
      const title=style==='report'?'گزارش پژوهش':'Research & development'
      const bytes=await producePDF({title,text,style})
      assert.ok(Buffer.isBuffer(bytes))
      const pdf=await PDFDocument.load(bytes)
      assert.equal(pdf.getTitle(),title)
      const {width,height}=pdf.getPage(0).getSize()
      assert.ok(Math.abs(width-595)<1&&Math.abs(height-842)<1)
      const {pages}=await extractPdf(bytes)
      assert.equal(pages.length,pdf.getPageCount())
      if(style==='report')assert.ok(pages.length>1)
      for(const [i,page] of pages.entries())assert.ok(page.includes((i+1)+' / '+pages.length))
      assert.match(pages[0],/<script>not a script<\/script>/)
      assert.match(pages[0],/<img src="https:\/\/example.org\/">/)
      assert.match(pages[0],/\p{Script=Arabic}/u)
      assert.ok(!pdf.getPage(0).node.has(PDFName.of('Annots')))
      docs.push({bytes,pages:[1]})
    }
    const combined=await combinePDF(docs)
    assert.equal((await PDFDocument.load(combined)).getPageCount(),3)
  })
