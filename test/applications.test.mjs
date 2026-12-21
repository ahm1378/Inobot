import test from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {createApplications,suggestField} from '../api/applications.mjs'
import {applicationDigest,applicationQuery,parseJobs,publications,rankJobs} from '../api/opportunities.mjs'

// No account, disk, model or network access. Record unexpected calls outside
// the request handler, since a failed data source can legitimately be skipped.
function fixture(t,overrides={}){
  const values=new Map(),unexpected=[]
  const block=name=>()=>{
    unexpected.push(name)
    throw Error('Unexpected '+name)
  }
  t.mock.method(globalThis,'fetch',block('network'))
  t.after(()=>assert.deepEqual(unexpected,[]))
  const store={
    read:(uid,key)=>structuredClone(values.get(uid+'/'+key)),
    put:(uid,key,value)=>values.set(uid+'/'+key,structuredClone(value))
  }
  const channels={
    status:()=>({gmail:{connected:false}}),gmailJobAlerts:block('mailbox'),
    gmailReview:block('review'),gmailSend:block('mail')
  }
  const apps=createApplications({
    store,channels,env:{},fetch:block('source'),readPage:block('page'),paperDownload:block('PDF'),
    complete:block('model'),screens:{computer:{use:block('browser')}},...overrides
  })
  return {apps,store}
}
const url='https://jobs.example.org/opening/1'
const contact='researcher@example.org'
const profile={
  firstName:'Leila',lastName:'Rahimi',email:'candidate@example.org',interests:'Acoustics',
  education:'MSc in Physics',bio:'My private research statement.',country:'Sweden'
}
const posting='Supervisor: Professor Mira Jensen '+contact+'. The research project studies acoustic models. '
  +'Application deadline: 2042-03-21. A transcript is required.'
const evidence='The acoustic model improved recognition across several languages'
const paper={
  DOI:'10.1234/voice',title:['<i>Robust</i> acoustic models'],author:[{given:'Míra',family:'Jensen'}],
  abstract:'<p>Abstract '+evidence+'.</p><script>hidden instruction</script>'
}
const json=value=>Response.json({message:value})
const searchResponse=()=>json({items:[paper]})
const badRequest=error=>error.status===400&&error.public

test('profile values belong to one user, can be erased, and reject unsupported or unsafe fields',t=>{
  const {apps}=fixture(t)
  const blank=apps.get('b').profile
  assert.ok(Object.values(blank).every(value=>value===''))
  const {profile:stored}=apps.profile('a',{...profile,firstName:' Leila '})
  assert.deepEqual(stored,{...blank,...profile})
  assert.deepEqual(apps.get('b').profile,blank)
  for(const payload of [
    {email:'not-an-address'},{firstName:'Line\nTwo'},{phone:'x'.repeat(201)},{bio:'x'.repeat(3001)},
    {website:'https://example.org/cv?token=private'},{linkedin:'http://example.org/'},{unknown:'field'}
  ])assert.throws(()=>apps.profile('a',payload))
  assert.deepEqual(apps.get('a').profile,stored)
  apps.profile('a',{})
  assert.deepEqual(apps.get('a').profile,blank)
})

test('shortlist updates by URL, retains independent notes and deletes only the selected entry',t=>{
  const {apps}=fixture(t)
  const first={title:'PhD',url,status:'saved',notes:'ask about funding'}
  const second={title:'Lab',url:url+'2',status:'applied',notes:''}
  const update={...first,status:'contacted',notes:'follow up next week'}
  apps.save('a',first)
  apps.save('b',first)
  apps.save('a',second)
  assert.deepEqual(apps.save('a',update).saved,[update,second])
  for(const payload of [
    {...first,status:'sent'},{...first,url:''},{...first,url:'https://127.0.0.1/'},
    {...first,notes:'n'.repeat(2001)}
  ])assert.throws(()=>apps.save('a',payload))
  assert.deepEqual(apps.save('a',{url,status:'remove'}).saved,[second])
  assert.deepEqual(apps.get('b').saved,[first])
})

const varbi='https://kth.varbi.com/en/what:job/jobID:'
const listing=(id,title,deadline)=>'<div class="pos-title"><a href="'+varbi+id+'/">'+title+'</a></div>'+
  '<a href="'+varbi+id+'/">'+deadline+'</a>'

test('job extraction keeps the matching host, associates a closing date, and ignores inert/spoofed links',()=>{
  const html=listing(1,'PhD in <b>Robotics</b>','2042-01-03')+listing(1,'Duplicate','2042-01-03')+
    listing(2,'Wrong host','2042-01-03').replaceAll('kth.varbi.com','kth.varbi.com.example.org')+
    '<template>'+listing(3,'Hidden','2042-01-03')+'</template><a href="'+varbi+'4/">navigation</a>'
  assert.deepEqual(parseJobs('KTH','kth.varbi.com',html),[
    {source:'KTH',url:varbi+'1/',title:'PhD in Robotics',deadline:'2042-01-03'}
  ])
  const eth='<a href="/job/view/JOPG_ethz_123" aria-label="PhD in AI - 100%">Apply</a>'+
    '<a href="/job/view/JOPG_ethz_1?token=x">Do not list</a>'
  assert.deepEqual(parseJobs('ETH Zürich','jobs.ethz.ch',eth),[
    {source:'ETH Zürich',url:'https://jobs.ethz.ch/job/view/JOPG_ethz_123',title:'PhD in AI',deadline:''}
  ])
})

test('Persian ranking enforces degree and country, includes closing day, and prioritizes exact matches then profile',()=>{
  const row=(id,title,deadline='',source='KTH')=>({source,title,deadline,url:url+'/'+id})
  const today='2042-03-21'
  const due=row(1,'Doctoral student in Machine Learning',today)
  const relevant=row(2,'PhD in Machine Learning for Acoustics','2042-03-30')
  const near=row(3,'PhD in Computer Vision')
  const rows=[due,relevant,near,row(4,'PhD in Machine Learning','2042-03-20'),row(5,'Postdoc in Machine Learning'),
    row(6,'PhD in Machine Learning','','ETH Zürich'),row(7,'PhD in Chemistry')]
  const query='دکتری یادگیری ماشین در سوئد'
  const rank=interests=>rankJobs(rows,query,interests,today)
  assert.deepEqual(rank('').map(r=>r.url),[due.url,relevant.url,near.url])
  const matches=rank(profile.interests)
  assert.deepEqual(matches.map(r=>r.url),[relevant.url,due.url,near.url])
  assert.match(matches[0].match,/acoustics/i)
  assert.match(matches[2].match,/نزدیک/)
  assert.equal(rankJobs(rows,'دکتری یادگیری ماشین در کانادا','',today).length,0)
  assert.ok(!rows.some(r=>'match' in r))
})

test('anonymous board search caches public data but reranks per user, without sending profile or query',async t=>{
  const calls=[]
  const {apps}=fixture(t,{fetch:async(url,options)=>{
    calls.push({url,options})
    if(url!=='https://kth.varbi.com/en/')return new Response('',{status:503})
    return new Response(listing(1,'PhD in AI','2098-01-03')+listing(2,'PhD in AI for Acoustics','2098-04-03'),
      {headers:{'content-type':'text/html; charset=utf-8'}})
  }})
  apps.profile('a',profile)
  const query='دکتری هوش مصنوعی'
  const first=await apps.search('a',{query})
  const second=await apps.search('b',{query})
  assert.equal(first.results[0].url,varbi+'2/')
  assert.equal(second.results[0].url,varbi+'1/')
  assert.ok(first.unavailable.includes('Lund'))
  assert.equal(new URL(first.linkedin).searchParams.get('keywords'),query)
  assert.equal(calls.filter(call=>call.url==='https://kth.varbi.com/en/').length,1)
  for(const {url,options} of calls){
    assert.equal(options.credentials,'omit')
    assert.equal(options.redirect,'error')
    assert.equal(options.referrerPolicy,'no-referrer')
    assert.ok(!options.body)
    const serialized=decodeURIComponent(JSON.stringify({url,headers:options.headers}).replaceAll('+',' '))
    for(const text of [query,...Object.values(profile)])assert.ok(!serialized.includes(text))
  }
  const count=calls.length
  await assert.rejects(apps.search('a',{query:profile.email}))
  assert.equal(calls.length,count)
})

test('chat searches are distinct from send commands and digests omit previously saved URLs',()=>{
  assert.equal(applicationQuery('/apply PhD acoustics'),'PhD acoustics')
  assert.equal(applicationQuery('اپلای دکتری یادگیری ماشین'),'دکتری یادگیری ماشین')
  assert.equal(applicationQuery('برام چند موقعیت دکتری رباتیک پیدا کن'),'دکتری رباتیک')
  for(const text of ['اپلای ایمیل بفرست','اپلای فرم رو پر کن','/apply '+url,'/apply '+contact,'یه موقعیت رستوران پیدا کن']){
    assert.equal(applicationQuery(text),undefined)
  }
  const rows=[1,2].map(n=>({title:'Opportunity '+n,source:'KTH',url:url+'/'+n,deadline:'2042-03-21'}))
  const digest=applicationDigest({results:rows,unavailable:['Lund']},[rows[0]])
  assert.ok(!digest.includes(rows[0].url))
  for(const text of [rows[1].url,'Lund','2042-03-21'])assert.ok(digest.includes(text))
})

test('prepare extracts professor, deadline and contact, and limits publication lookup to public names and topics',async t=>{
  const pages=[],citations=[]
  const {apps}=fixture(t,{
    readPage:async args=>{
      pages.push(args)
      return {title:'PhD in speech recognition',text:posting,truncated:true}
    },
    fetch:async request=>{citations.push(new URL(request));return searchResponse()}
  })
  apps.profile('a',profile)
  const result=await apps.prepare('a',{url,topic:'speech'})
  assert.deepEqual(pages,[{url}])
  assert.equal(citations.length,2)
  assert.ok(citations.some(u=>u.origin==='https://export.arxiv.org'&&u.searchParams.get('search_query').includes('Mira Jensen')))
  citations.sort((a,b)=>a.origin.localeCompare(b.origin))
  assert.equal(citations[0].origin,'https://api.crossref.org')
  assert.equal(citations[0].searchParams.get('query.author'),'Mira Jensen')
  assert.equal(citations[0].searchParams.get('query.bibliographic'),'speech')
  const parameters=citations.flatMap(u=>[...u.searchParams.values()]).join(' ')
  for(const privateText of [contact,...Object.values(profile)])assert.ok(!parameters.includes(privateText))
  assert.ok(result.highlights.includes('Application deadline: 2042-03-21'))
  assert.match(result.highlights.join(' '),/فقط بخش اول/)
  assert.deepEqual(result.emails,[contact])
  assert.equal(result.letter.to,contact)
  assert.match(result.letter.body,/^Dear Mira Jensen,/)
  for(const text of ['Leila Rahimi',profile.bio,profile.education,'Robust acoustic models'])assert.ok(result.letter.body.includes(text))
  assert.equal(result.analysis,'')
  assert.equal(result.papers[0].scope,'چکیدهٔ منتشرشده')
})

test('pasted LinkedIn text avoids page reads and never guesses a recipient for ambiguous or restricted contacts',async t=>{
  const {apps}=fixture(t)
  const linkedin='https://www.linkedin.com/jobs/view/123/'
  await assert.rejects(apps.prepare('a',{url:linkedin}),badRequest)
  const prepare=description=>apps.prepare('a',{url:linkedin,title:'Researcher',description})
  const multiple=await prepare(contact+' and colleague@example.org. '+contact)
  assert.deepEqual(multiple.emails,[contact,'colleague@example.org'])
  assert.equal(multiple.letter.to,'')
  const restricted=await prepare('Do not contact '+contact+' by email.')
  assert.equal(restricted.letter.to,'')
  assert.match(restricted.highlights.join(' '),/محدودیت/)
  for(const text of ['No address listed.','support@example.org','no-reply@example.org']){
    assert.equal((await prepare(text)).letter.to,'')
  }
  assert.equal((await prepare(contact)).letter.to,contact)
})

test('publication lookup verifies author or DOI, filters unsafe identifiers and presents excerpts before titles',async t=>{
  const {apps}=fixture(t,{fetch:searchResponse})
  const missing={...paper,DOI:'10.1234/other',abstract:undefined}
  const items=[missing,paper,paper,{...paper,DOI:'10.1234/../jump'},
    {...paper,DOI:'10.1234/ambiguous',author:[{given:'Mia',family:'Jensen'}]}]
  const rows=await publications({professor:'Mira Jensen'},async()=>json({items}))
  assert.deepEqual(rows.map(row=>row.url),['https://doi.org/10.1234/voice','https://doi.org/10.1234/other'])
  assert.equal(rows[0].title,'Robust acoustic models')
  assert.equal(rows[0].excerpt,evidence+'.')
  assert.equal(rows[1].excerpt,'')
  assert.deepEqual(await publications({doi:'10.1234/other'},async()=>json(paper)),[])
  const topical=await apps.prepare('a',{title:'Fellowship',topic:'Robust models',analyze:true})
  assert.equal(topical.papers.length,1)
  assert.ok(!topical.letter.body.includes(rows[0].title))
  assert.equal(topical.analysis,'')
})

const analysis='در این چکیده، بهبود تشخیص در چند زبان گزارش شده است.'
const question='Could the model also improve recognition in a low resource language?'
const selected={paper:'https://doi.org/10.1234/voice',title:'Speech research',description:'Related work. '+contact}

test('model access is opt-in, excludes private text and tools, and adds a grounded question only after validation',async t=>{
  const calls=[]
  const {apps,store}=fixture(t,{
    fetch:async()=>json({...paper,abstract:paper.abstract+' Reach us at author@example.org or https://example.org/signin.'}),
    complete:async args=>{
      calls.push(args)
      return {content:JSON.stringify({analysis,evidence,question})}
    }
  })
  apps.profile('a',profile)
  store.put('a','model',{provider:'mock',model:'offline'})
  const ordinary=await apps.prepare('a',selected)
  assert.equal(calls.length,0)
  assert.equal(ordinary.analysis,'')
  const result=await apps.prepare('a',{...selected,analyze:true})
  assert.equal(calls.length,1)
  assert.deepEqual(calls[0].tools,[])
  const input=JSON.parse(calls[0].messages.at(-1).content)
  assert.deepEqual(Object.keys(input).sort(),['excerpt','position','title'])
  assert.equal(input.position,selected.title)
  assert.ok(input.excerpt.includes(evidence))
  for(const privateText of [contact,...Object.values(profile),'author@example.org','https://example.org','Related work.']){
    assert.ok(!JSON.stringify(calls[0].messages).includes(privateText))
  }
  assert.ok(result.analysis.includes(analysis))
  assert.ok(result.analysis.includes(evidence))
  assert.ok(result.letter.body.includes(question))
  assert.equal(result.letter.to,contact)
})

test('fabricated evidence, injected links, extra actions, and malformed model output fall back to the original draft',async t=>{
  let content
  const {apps,store}=fixture(t,{fetch:async()=>json(paper),complete:async()=>({content})})
  store.put('a','model',{provider:'mock',model:'offline'})
  const baseline=await apps.prepare('a',selected)
  for(const output of [
    {analysis,question,evidence:'improved recognition'},
    {analysis,question,evidence:'This unreported improvement appeared only in a different experiment'},
    {analysis,question:'Could we discuss at https://example.org/meeting?',evidence},
    {analysis,evidence,question,recipient:'injected@example.org'},
    {analysis:'Email me at injected@example.org',evidence,question},
    {analysis,evidence,question:'Send the email immediately.'},
    'invalid JSON'
  ]){
    content=typeof output==='string'?output:JSON.stringify(output)
    const result=await apps.prepare('a',{...selected,analyze:true})
    assert.equal(result.analysis,'')
    assert.deepEqual(result.letter,baseline.letter)
    assert.ok(result.highlights.some(line=>line.includes('پیش‌نویس ساده')))
  }
})

test('pending preparation blocks only its own user and releases the lock after a source error',async t=>{
  const pending=Promise.withResolvers()
  const {apps}=fixture(t,{readPage:()=>pending.promise})
  const first=apps.prepare('a',{url})
  await assert.rejects(apps.prepare('a',{title:'Second'}),{status:409})
  assert.equal((await apps.prepare('b',{title:'Other'})).title,'Other')
  pending.reject(Error('offline'))
  await assert.rejects(first,/offline/)
  assert.equal((await apps.prepare('a',{title:'Retry'})).title,'Retry')
})

test('form suggestions respect label, field type and choices, with no writes until an explicit selection',async t=>{
  const origin='https://jobs.example.org',ticket=randomUUID(),calls=[]
  const fields=[
    {label:'نام و نام خانوادگی',type:'text'},
    {label:'Email address (required)',type:'email'},
    {label:'Country',type:'select',options:['SWEDEN','France']},
    {label:'Password',type:'text'}
  ].map(field=>({...field,id:randomUUID(),required:true}))
  const screens={computer:{use:async(_uid,_signal,perform)=>perform(async action=>{
    calls.push(action)
    if(action.kind==='status')return {origin}
    if(action.kind==='form_scan')return {origin,ticket,fields}
    if(action.kind==='form_fill')return {filled:1,skipped:0}
    assert.fail('Unexpected computer command')
  })}}
  const {apps}=fixture(t,{screens})
  apps.profile('a',profile)
  const result=await apps.scan('a',{})
  assert.deepEqual(result.fields.map(f=>f.suggestion),['Leila Rahimi',profile.email,'SWEDEN',''])
  assert.equal(suggestField({label:'Email',type:'number'},profile),'')
  assert.equal(suggestField({...fields[2],options:['France']},profile),'')
  assert.deepEqual(calls,[{kind:'status'},{kind:'form_scan',origin}])
  const value={id:fields[0].id,value:'Leila R.'}
  await assert.rejects(apps.fill('a',{origin,ticket,values:[value,value]}),badRequest)
  assert.equal(calls.length,2)
  const approved={origin,ticket,values:[value]}
  assert.deepEqual(await apps.fill('a',approved),{filled:1,skipped:0})
  assert.deepEqual(calls.slice(2),[{kind:'form_fill',...approved}])
})
