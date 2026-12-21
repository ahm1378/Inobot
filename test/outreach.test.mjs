import {createLinkedInRetry} from '../api/linkedin.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {mkdtempSync,rmSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {createOutreach} from '../api/outreach.mjs'
import {createAgent} from '../api/agent.mjs'
import {createTrust} from '../api/trust.mjs'
import {createApplications} from '../api/applications.mjs'
import {catalog,definitions} from '../api/tools.mjs'
import {openStore} from '../api/store.mjs'
import {createChannels} from '../channels/index.mjs'

const uid='alice',other='bob'
const url='https://research.example.org/team'
const letter={to:'mira@example.edu',subject:'Acoustics PhD',body:'Dear Prof. Jensen,\nCan I ask about the acoustics opening?'}
const contact={tool:'read_page',value:{url,text:'For questions contact Mira Jensen, '+letter.to+'.'}}
const conflict={public:true,status:409}
function setup(t){
  const dir=mkdtempSync(join(tmpdir(),'outreach-'))
  const store=openStore(dir,{})
  t.after(()=>{store.db.close();rmSync(dir,{recursive:true,force:true})})
  const id=randomUUID(),state={id,uid,input:'برای استاد نامهٔ اپلای بنویس، بعد از تایید من بفرست',observations:[contact]}
  for(const name of [uid,other])store.run('INSERT INTO accounts(id,name) VALUES (?,?)',name,name)
  store.run("INSERT INTO turns(id,uid,bot,status) VALUES (?,?,'assistant','running')",id,uid)
  const outreach=createOutreach(store)
  const sent=[],calls=[]
  const scope='https://www.googleapis.com/auth/gmail.compose'
  const channels=createChannels(store.db,{
    env:{GOOGLE_CLIENT_ID:'offline',GOOGLE_CLIENT_SECRET:'fixture'},
    secret:'a'.repeat(32),baseUrl:'https://example.test',async fetch(target,init){
      calls.push(target)
      if(target==='https://oauth2.googleapis.com/token')
        return Response.json({access_token:'access',refresh_token:'refresh',scope})
      if(target.endsWith('profile?fields=emailAddress'))return Response.json({emailAddress:'me@example.org'})
      if(target.endsWith('messages/send')){
        sent.push(Buffer.from(JSON.parse(init.body).raw,'base64url').toString('utf8'))
        return Response.json({id:'simulated'})
      }
      throw Error('Unexpected mocked endpoint')
    }
  })
  const ctx={store,outreach,channels,devices:{list:()=>[]}}
  const apps=ctx.applications=createApplications(ctx)
  const tools=()=>catalog(ctx,uid,'assistant',null,state)
  const cards=(owner=uid)=>outreach.attach(owner,[{id}])[0].outreach
  async function connect(){
    const auth=new URL(channels.gmailAuth(uid,{drafts:true}))
    await channels.gmailCallback(uid,{state:auth.searchParams.get('state'),code:'synthetic'})
    calls.length=0
  }
  const done=()=>store.run("UPDATE turns SET status='done' WHERE id=?",id)
  return {tools,cards,ctx,apps,store,id,state,connect,calls,sent,done}
}

test('outreach is a private, source-bound card even without connected Gmail',async t=>{
  const {tools,cards,ctx,store,state,id,calls,done}=setup(t)
  const book=tools()
  assert.ok(definitions(book).some(t=>t.function.name==='prepare_outreach'))
  assert.ok(!book.gmail_draft&&!book.gmail_send&&!book.gmail_review)
  const prepare=book.prepare_outreach.run
  assert.deepEqual(prepare({...letter,sourceUrl:url}),{ok:true,localOnly:true,sent:false,needsRecipient:false})
  assert.equal(cards(),undefined)
  const edited={...letter,subject:'Question about the acoustics opening'}
  prepare(edited)
  assert.equal(ctx.outreach.prepare(other,state,letter).ok,false)
  for(const extra of [{bcc:'other@example.org'},{to:'a@b.edu,c@d.edu'},{subject:'hi\nBcc: other@example.org'},{body:'\u202e'}])
    assert.throws(()=>prepare({...letter,...extra}))
  done()
  assert.equal(prepare(letter).ok,false)
  assert.equal(cards().length,1)
  assert.equal(cards()[0].subject,edited.subject)
  assert.equal(cards()[0].to,letter.to)
  assert.equal(cards()[0].sourceUrl,url)
  assert.equal(cards()[0].recipientSource,'page')
  assert.equal(cards(other),undefined)
  const blob=store.get('SELECT content FROM outreach').content
  assert.ok(!Buffer.from(blob).includes(letter.body))
  assert.deepEqual(createOutreach(store).attach(uid,[{id}])[0].outreach,cards())
  store.run('DELETE FROM turns WHERE id=?',id)
  assert.equal(store.get('SELECT count(*) n FROM outreach').n,0)
  assert.deepEqual(calls,[])
})

test('no guessed recipients from a private transcript, wrong source, or no-contact listing',t=>{
  const {tools,cards,state,done}=setup(t)
  const prepare=tools().prepare_outreach.run
  state.observations=[{tool:'pdf_read',value:contact.value}]
  assert.equal(prepare(letter).needsRecipient,true)
  state.observations=[contact]
  assert.equal(prepare({...letter,sourceUrl:'https://wrong.example.org'}).needsRecipient,true)
  state.observations=[{tool:'browser_open',value:{url,text:'Do not contact '+letter.to}}]
  assert.equal(prepare(letter).needsRecipient,true)
  state.observations=[{tool:'read_pages',value:{results:[{url,status:'ok',snippets:[{quote:contact.value.text}]}]}}]
  assert.equal(prepare({...letter,sourceUrl:url}).needsRecipient,false)
  state.input='یک ایمیل برای atie@example.net بنویس'
  prepare({...letter,to:'atie@example.net'})
  done()
  assert.deepEqual(cards().map(d=>[d.to,d.recipientSource]),[['','missing'],[letter.to,'page'],['atie@example.net','user']])
})

test('Gmail receives the user-edited letter only on the exact final confirmation, once',async t=>{
  const {tools,cards,state,apps,connect,calls,sent,done}=setup(t)
  await connect()
  assert.ok(!tools().gmail_draft)
  const goal=state.input
  state.input='یک پیش‌نویس در جیمیل ذخیره کن'
  assert.ok(tools().gmail_draft)
  state.input=goal
  tools().prepare_outreach.run(letter)
  done()
  const draftId=cards()[0].id
  assert.throws(()=>apps.review(other,{draftId,...letter}),conflict)
  const first=apps.review(uid,{draftId,...letter})
  const body='My edited message.\nBest, Ana'
  const {ticket}=apps.review(uid,{draftId,...letter,body})
  await assert.rejects(apps.send(uid,{ticket:first.ticket}),conflict)
  assert.throws(()=>apps.send(uid,{ticket,to:'other@example.org'}))
  assert.deepEqual(calls,[])
  const sending=apps.send(uid,{ticket})
  await assert.rejects(apps.send(uid,{ticket}),conflict)
  assert.equal((await sending).id,'simulated')
  assert.equal(sent.length,1)
  assert.equal(Buffer.from(sent[0].split('\r\n\r\n')[1],'base64').toString(),body.replace('\n','\r\n'))
  assert.equal(cards()[0].body,body)
  assert.equal(cards()[0].status,'sent')
  assert.throws(()=>apps.review(uid,{draftId,...letter}),conflict)
  await assert.rejects(apps.send(uid,{ticket}),conflict)
  assert.equal(sent.length,1)
})

test('an uncertain result or deletion after review prevents a second submission',async t=>{
  const {tools,cards,apps,ctx,connect,store,id,done}=setup(t)
  await connect()
  tools().prepare_outreach.run(letter)
  tools().prepare_outreach.run({...letter,to:'',subject:'Another draft'})
  done()
  let requests=0
  ctx.channels.gmailSend=async()=>{requests++;throw Object.assign(Error('unknown'),{status:502})}
  const [a,b]=cards()
  const first=apps.review(uid,{draftId:a.id,...letter})
  await assert.rejects(apps.send(uid,{ticket:first.ticket}),{status:502})
  assert.equal(cards()[0].status,'uncertain')
  assert.throws(()=>apps.review(uid,{draftId:a.id,...letter}),conflict)
  const second=apps.review(uid,{draftId:b.id,...letter})
  store.run('DELETE FROM turns WHERE id=?',id)
  await assert.rejects(apps.send(uid,{ticket:second.ticket}),conflict)
  await assert.rejects(apps.send(uid,{ticket:second.ticket}),conflict)
  assert.equal(requests,1)
})

test('search_positions returns the LinkedIn search URL only as a suggestion',async t=>{
  const {ctx,tools}=setup(t)
  const linkedin='https://www.linkedin.com/jobs/search/?keywords=Acoustics'
  ctx.applications.publicSearch=async()=>({results:[],unavailable:['Lund'],linkedin})
  assert.deepEqual(await tools().search_positions.run({query:'Acoustics'}),{results:[],unavailable:['Lund'],linkedin})
})

test('ordinary chat pauses before opening LinkedIn and prepares a local card without provider writes',async t=>{
  const {ctx,store,calls,connect,id}=setup(t)
  store.run('DELETE FROM turns WHERE id=?',id)
  await connect()
  store.run('INSERT INTO bots VALUES (?,?,?,?,?)',uid,'assistant','دستیار','assistant','')
  store.put(uid,'model',{provider:'openrouter',model:'offline'})
  const web=[],trust=createTrust(store)
  trust.configure(uid,{sandbox:true,personalRead:true,workspaceWrite:true,addOrigin:'https://www.linkedin.com'})
  const computer={
    slotForUser:owner=>owner===uid?1:null,
    use:async(owner,signal,fn)=>fn(action=>{
      web.push(action)
      return action.kind==='open'?{ok:true}:{login:true,jobs:[]}
    })
  }
  const agent=createAgent({...ctx,env:{},documents:{},memory:{recall:()=>[]},trust,
    linkedinRetry:createLinkedInRetry(store,computer),screens:{computer,status:()=>({cloud:false})},
    async complete({messages,tools}){
      const step=messages.filter(m=>m.role==='tool').length
      if(!tools.length||step>=2)return {role:'assistant',content:'نامه برای بازبینی آماده شد.\n**Subject:** Duplicate\nDear Professor,\nI have attached my CV.'}
      const [name,args]=step===0?['search_linkedin_jobs',{query:'PhD acoustics'}]:['prepare_outreach',letter]
      assert.ok(tools.some(t=>t.function.name===name))
      assert.ok(!tools.some(t=>['gmail_draft','gmail_send'].includes(t.function.name)))
      return {role:'assistant',content:null,tool_calls:[{id:'step'+step,type:'function',function:{name,arguments:JSON.stringify(args)}}]}
    }
  })
  const chat=()=>ctx.outreach.attach(uid,agent.history(uid,'assistant')).at(-1)
  await agent.start(uid,'assistant','پوزیشن PhD acoustics رو در لینکدین جست‌وجو کن و برای استاد '+letter.to+' نامه با تایید من آماده کن').task
  const waiting=chat()
  assert.equal(waiting.approval?.name,'search_linkedin_jobs')
  assert.deepEqual(web,[])
  await agent.decide(uid,waiting.id,waiting.approval.nonce,true)?.task
  assert.deepEqual(web.map(s=>s.kind),['open','linkedin_jobs'])
  assert.equal(chat().status,'done')
  assert.equal(chat().outreach?.[0]?.body,letter.body)
  assert.equal(chat().linkedinLogin,true)
  assert.equal(chat().linkedinQuery,'PhD acoustics')
  assert.doesNotMatch(chat().output,/Duplicate|attached|Dear Professor/)
  assert.deepEqual(calls,[])
})

test('the model cannot attach a PDF or claim it was attached, only a manual review can choose one',async t=>{
  const {tools,cards,ctx,apps,store,connect,done,sent,calls}=setup(t)
  const {createDocuments}=await import('../api/documents.mjs')
  const {PDFDocument}=await import('pdf-lib')
  const {Readable}=await import('node:stream')
  const docs=ctx.documents=createDocuments(store)
  const doc=await PDFDocument.create()
  doc.addPage().drawText('Synthetic resume')
  const bytes=Buffer.from(await doc.save())
  const upload=owner=>docs.upload(owner,Object.assign(Readable.from([bytes]),{headers:{'content-type':'application/pdf'}}),new URLSearchParams({name:'رزومه.pdf'}))
  const mine=await upload(uid),notMine=await upload(other)
  await connect()
  const prepare=tools().prepare_outreach.run
  assert.equal(prepare({...letter,body:'I have attached my CV for your review.'}).ok,false)
  assert.equal(prepare({...letter,body:'Attached is my CV.'}).ok,false)
  assert.throws(()=>prepare({...letter,pdfId:mine.id}))
  prepare(letter)
  done()
  const draftId=cards()[0].id
  assert.deepEqual(apps.get(uid).attachments.map(f=>f.id),[mine.id])
  assert.throws(()=>apps.review(uid,{draftId,...letter,pdfId:notMine.id}),{status:404})
  const review=apps.review(uid,{draftId,...letter,pdfId:mine.id})
  assert.deepEqual(review.attachment,{id:mine.id,name:mine.name,bytes:bytes.length})
  assert.equal(calls.length,0)
  assert.equal(sent.length,0)
  await assert.rejects(apps.send(other,{ticket:review.ticket}),conflict)
  await apps.send(uid,{ticket:review.ticket})
  assert.equal(sent.length,1)
  assert.match(sent[0],/multipart\/mixed/)
  assert.match(sent[0],/Content-Type: application\/pdf/)
  assert.ok(sent[0].includes(encodeURIComponent(mine.name)))
  assert.ok(sent[0].replaceAll('\r\n','').includes(bytes.toString('base64')))
  assert.deepEqual(cards()[0].attachment,review.attachment)
  await assert.rejects(apps.send(uid,{ticket:review.ticket}),conflict)
  assert.equal(sent.length,1)
})
