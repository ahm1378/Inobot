import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {openStore} from '../api/store.mjs'
import {createSlack} from '../api/slack.mjs'

const channel='C0123456789', token='xoxb-'+'example'.repeat(5)
const account={ok:true,team:'Test space',team_id:'T12345678',user_id:'U12345678'}
const info={ok:true,channel:{id:channel,is_channel:true,is_im:false,is_mpim:false}}
const message={type:'message',ts:'1700000000.000001',text:'Good morning',user:'U99999999'}
function fixture(t) {
  const dir=mkdtempSync(join(tmpdir(),'slack-test-'))
  const store=openStore(dir,{})
  t.after(()=>{store.db.close();rmSync(dir,{recursive:true,force:true})})
  const calls=[]
  const responses={'auth.test':account,'conversations.info':info,'conversations.history':{ok:true,messages:[message]}}
  const slack=createSlack({store,fetch:async(url,options)=>{
    calls.push({url,options})
    const data=responses[new URL(url).pathname.split('/').pop()]
    return typeof data==='function'?data():Response.json(data)
  }})
  return {slack,calls,responses,store}
}
test('checks only the selected channel at connection and encrypts the token per user',async t=>{
  const {slack,calls,store}=fixture(t)
  const result=await slack.save('a',{channel,token})
  assert.deepEqual(result,slack.status('a'))
  assert.deepEqual(slack.status('b'),{connected:false})
  assert.ok(!JSON.stringify(result).includes(token))
  assert.equal(store.read('a','slack').token,token)
  assert.ok(!Buffer.from(store.get("SELECT data FROM vault WHERE kind='slack'").data).includes(token))
  assert.deepEqual(calls.map(c=>[c.options.method,c.url]),[
    ['POST','https://slack.com/api/auth.test'],['GET','https://slack.com/api/conversations.info?channel='+channel]])
  for (const {options} of calls) {
    assert.equal(options.headers.authorization,'Bearer '+token)
    assert.equal(options.redirect,'error')
  }
})
test('history strips links, secrets, authors and attachments, with no automatic pagination',async t=>{
  const {slack,calls,responses}=fixture(t)
  const {binding}=await slack.save('a',{channel,token})
  responses['conversations.history']={ok:true,messages:[
    {...message,text:'Hello '+token+' <https://hidden.test|site> <@U99999999>',attachments:[{text:'hidden'}]},
    {...message,subtype:'channel_join'}, {...message,text:'x'.repeat(700)}, {...message,text:'outside'}
  ],response_metadata:{next_cursor:'hidden'}}
  const result=await slack.history('a',{binding,limit:3})
  assert.equal(result.channel,channel)
  assert.equal(result.more,true)
  assert.equal(result.messages.length,2)
  assert.equal(result.messages[1].text.length,600)
  assert.match(result.messages[0].text,/Hello/)
  assert.doesNotMatch(JSON.stringify(result),/hidden|xoxb|U99999999|outside/)
  assert.equal(calls.at(-1).url,'https://slack.com/api/conversations.history?channel='+channel+'&limit=3')
  assert.equal(calls.at(-1).options.method,'GET')
})
test('rejects direct messages, mismatched channels, invalid limits and attempts to override channel',async t=>{
  const {slack,calls,responses}=fixture(t)
  await assert.rejects(slack.save('a',{token,channel:'D0123456789'}),{status:400})
  assert.equal(calls.length,0)
  for(const bad of [{is_im:true},{is_mpim:true},{id:'C99999999'}]) {
    responses['conversations.info']={ok:true,channel:{...info.channel,...bad}}
    await assert.rejects(slack.save('a',{token,channel}),{status:403})
    assert.equal(slack.status('a').connected,false)
  }
  responses['conversations.info']=info
  const {binding}=await slack.save('a',{token,channel})
  const count=calls.length
  for (const params of [{limit:0},{limit:16},{channel:'C99999999'},{cursor:'abc'}])
    await assert.rejects(slack.history('a',{binding,...params}),{status:400})
  await assert.rejects(slack.history('b',{binding}),{status:409})
  assert.equal(calls.length,count)
})
test('rejects account drift and invalidates pending and in-flight reads on reconnect',async t=>{
  const {slack,responses}=fixture(t)
  const {binding}=await slack.save('a',{channel,token})
  responses['auth.test']={...account,team_id:'T99999999'}
  await assert.rejects(slack.history('a',{binding}),{status:409})
  responses['auth.test']=account
  responses['conversations.history']=async()=>{
    await slack.save('a',{disconnect:true,binding})
    await slack.save('a',{channel,token})
    return Response.json({ok:true,messages:[message]})
  }
  await assert.rejects(slack.history('a',{binding}),{status:409})
  assert.notEqual(slack.status('a').binding,binding)
  await assert.rejects(slack.save('a',{disconnect:true,binding}),{status:409})
  await assert.rejects(slack.history('a',{binding}),{status:409})
})
test('Slack failures are bounded and contain no token or upstream detail',async t=>{
  const {slack,responses}=fixture(t)
  for (const [result,status] of [[()=>new Response(null,{status:429}),429],[{ok:false,error:'invalid_auth'},403],
    [()=>{throw Object.assign(Error(token),{public:true})},502],[()=>new Response('x'.repeat(530000)),502]]){
    responses['auth.test']=result
    await assert.rejects(slack.save('a',{token,channel}),e=>e.status===status&&!e.message.includes(token))
    assert.equal(slack.status('a').connected,false)
  }
})
