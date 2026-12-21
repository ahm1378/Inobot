import test from 'node:test'
import assert from 'node:assert/strict'
import {PDFDocument,StandardFonts} from 'pdf-lib'
import {relatedPapers} from '../api/preprints.mjs'

const professor='Mira Jensen',topic='acoustic models',title='PhD in speech recognition — PrivatePosition'
const name='Efficient acoustic models for speech recognition'
const entry=(id='2601.01234v2',paper=name,author=professor,summary='Short public abstract.')=>
  '<entry><id>http://arxiv.org/abs/'+id+'</id><title>'+paper+'</title><summary>'+summary+'</summary>'+
  '<category term="cs.SD"/><arxiv:primary_category term="cs.SD"/>'+
  '<author><name>Other Person</name></author><author><name>'+author+'</name></author>'+
  '<link href="https://attacker.example/file.pdf" rel="related" type="application/pdf"/></entry>'
const atom=(...items)=>new Response('<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom">'+items.join('')+'</feed>',
  {headers:{'content-type':'application/atom+xml; charset=UTF-8'}})
const published=(...titles)=>Response.json({message:{items:titles.map((title,i)=>({
  title:[title],DOI:'10.1234/entry'+i,author:[{given:'Mira',family:'Jensen'}],abstract:'Published abstract.',
}))}})

// Advance the queue's clock without waiting in wall time. Other timers (e.g.
// the PDF sandbox timeout) retain their ordinary behaviour.
let now=Date.now()
function mocks(t,{feed=()=>atom(entry()),crossref=()=>published(),pdf=async()=>{throw Error('offline')}}={}){
  now+=10000
  t.mock.method(Date,'now',()=>now)
  const timer=globalThis.setTimeout
  t.mock.method(globalThis,'setTimeout',(fn,ms,...args)=>{
    if(ms===3000){now+=ms;return timer(fn,0,...args)}
    return timer(fn,ms,...args)
  })
  const api=[],cross=[],downloads=[],pages=[]
  const fetch=async(url,options)=>{
    if(url.startsWith('https://api.crossref.org/works?')){
      cross.push(url)
      return crossref()
    }
    api.push({url,options,at:Date.now()})
    return feed()
  }
  const download=async url=>{downloads.push({url,at:Date.now()});return pdf()}
  const page=async({url})=>{pages.push(url);throw Error('offline')}
  return {api,cross,downloads,pages,lookup:args=>relatedPapers(args,{fetch,page,download})}
}

async function examplePDF(){
  const pdf=await PDFDocument.create()
  const font=await pdf.embedFont(StandardFonts.Helvetica)
  pdf.addPage().drawText('Abstract The acoustic speech recognizer produces consistent results on held out examples. '+
    'We compared three different models using a synthetic benchmark for this test. Introduction Overview.',
  {x:30,y:750,size:12,font,maxWidth:490,lineHeight:20})
  return Buffer.from(await pdf.save())
}

test('strong author and title match selects one verified PDF, merges and caches without disclosing position',async t=>{
  const {lookup,api,cross,downloads,pages}=mocks(t,{
    feed:()=>atom(entry('2601.00001','Recent developments in chemistry'),entry(),
      entry('2601.00002','Acoustic models for speech','Mira Jensen Smith')),
    crossref:()=>published(name,'Remote sensing','Wave propagation','Speech biomarkers','Speaker identification'),
    pdf:examplePDF,
  })
  const results=await lookup({professor,topic,title})
  assert.equal(results.length,5)
  assert.equal(results.filter(r=>r.title===name).length,1)
  assert.ok(results.some(row=>row.url.startsWith('https://doi.org/')))
  assert.deepEqual(Object.keys(results[0]).sort(),['excerpt','scope','title','url'])
  assert.equal(results[0].url,'https://arxiv.org/abs/2601.01234v2')
  assert.match(results[0].scope,/متن 1 از 1 صفحه/)
  assert.match(results[0].excerpt,/synthetic benchmark/)
  assert.equal(api[0].url,'https://export.arxiv.org/api/query?search_query=au%3A%22Mira%20Jensen%22&start=0&max_results=5&sortBy=submittedDate&sortOrder=descending')
  const {options}=api[0]
  assert.equal(options.credentials,'omit')
  assert.equal(options.referrerPolicy,'no-referrer')
  assert.equal(options.redirect,'error')
  assert.equal(options.body,undefined)
  assert.ok(!JSON.stringify({api,cross,downloads}).includes('PrivatePosition'))
  assert.deepEqual(pages,[])
  assert.deepEqual(downloads,[{url:'https://arxiv.org/pdf/2601.01234v2',at:api[0].at+3000}])
  results[0].excerpt='mutated'
  const repeat=await lookup({professor,topic,title})
  assert.match(repeat[0].excerpt,/synthetic benchmark/)
  assert.equal(api.length,1)
  assert.equal(downloads.length,1)
  const reranked=await lookup({professor,title:'Chemistry'})
  assert.equal(reranked[0].title,'Recent developments in chemistry')
  assert.equal(downloads.length,1)
})

test('no PDF for generic, one-word or abstract-only overlap, or near but unequal authors and unsafe IDs',async t=>{
  const {lookup,downloads}=mocks(t,{
    crossref:()=>{throw Error('unavailable')},
    feed:()=>atom(
      entry('2601.00001','Doctoral research in acoustic imaging',professor,'Speech recognition using acoustic models'),
      entry('2601.00002',name,'Mira Jensén'),entry('2601.00003',name,'M. Jensen'),
      entry('2601.00004?token=unsafe'),entry('2601.00005').replace('arxiv.org','arxiv.org.example.org')),
  })
  const rows=await lookup({professor,topic,title:'Doctoral research position in speech recognition'})
  assert.equal(rows.length,1)
  assert.equal(rows[0].url,'https://arxiv.org/abs/2601.00001')
  assert.match(rows[0].scope,/چکیده/)
  assert.deepEqual(downloads,[])
})

test('Crossref and PDF errors preserve the verified abstract, without trying another file',async t=>{
  const {lookup,downloads}=mocks(t,{
    crossref:()=>new Response('error',{status:502}),
    feed:()=>atom(entry(),entry('2601.00002','Other acoustic models')),
  })
  const rows=await lookup({professor,topic,title})
  assert.equal(rows[0].excerpt,'Short public abstract.')
  assert.match(rows[0].scope,/چکیده/)
  assert.equal(downloads.length,1)
})

test('topic-only lookup uses Crossref and invalid public inputs never leave the process',async t=>{
  const {lookup,cross,api,downloads}=mocks(t,{crossref:()=>published(name)})
  for(const args of [{title},{professor:'private@example.test',topic},{professor,topic:'https://example.test/'}])
    assert.deepEqual(await lookup(args),[])
  assert.equal(cross.length,0)
  const [row]=await lookup({topic,title})
  assert.equal(row.scope,'چکیدهٔ منتشرشده')
  assert.equal(new URL(cross[0]).searchParams.get('query.bibliographic'),topic)
  assert.deepEqual(api,[])
  assert.deepEqual(downloads,[])
})

test('requests share the same serial queue, and two concurrent lookups for one author share the API request',async t=>{
  let active=0,peak=0
  const {lookup,api}=mocks(t,{feed:async()=>{
    peak=Math.max(peak,++active)
    await new Promise(resolve=>setImmediate(resolve))
    active--
    return atom()
  }})
  await Promise.all([lookup({professor}),lookup({professor}),lookup({professor:'Second Person'})])
  assert.equal(api.length,2)
  assert.equal(peak,1)
  assert.equal(api[1].at-api[0].at,3000)
})

test('wrong content type, malformed and oversized Atom fail back to Crossref',async t=>{
  for(const feed of [()=>new Response('bad'),()=>atom('a'.repeat(530000)),()=>atom('<!DOCTYPE feed>')]){
    const {lookup,downloads}=mocks(t,{feed,crossref:()=>published(name)})
    assert.deepEqual((await lookup({professor,title,topic})).map(row=>row.url),['https://doi.org/10.1234/entry0'])
    assert.equal(downloads.length,0)
  }
})

test('provider cooldown suppresses requests across authors while Crossref remains usable',async t=>{
  const {lookup,api}=mocks(t,{feed:()=>new Response('',{status:429,headers:{'retry-after':'120'}}),
    crossref:()=>published(name)})
  await lookup({professor:'Other Person'})
  now+=90000
  const rows=await lookup({professor,topic,title})
  assert.equal(api.length,1)
  assert.equal(rows[0].url,'https://doi.org/10.1234/entry0')
})
