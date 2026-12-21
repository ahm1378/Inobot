import test from 'node:test'
import assert from 'node:assert/strict'
import {catalog,definitions,parseCall,isSecret} from '../api/tools.mjs'

test('only selected connections advertise read tools, never raw IDs, grants or tokens',async()=>{
  const uid='userA'
  const granted={connected:false}
  const actions=[]
  let slack={connected:false}
  const record=type=>(user,args)=>actions.push({type,user,args})
  const ctx={
    channels:{status:()=>({gmail:granted}),calendarEvents:record('calendar'),driveSearch:record('drive')},
    slack:{status:()=>slack,history:record('slack')},store:{read:()=>null},devices:{list:()=>[]}
  }
  const known=()=>catalog(ctx,uid,'assistant')
  const call=(name,args)=>({function:{name,arguments:JSON.stringify(args)}})
  for(const name of ['drive_search','calendar_events','slack_history'])assert.ok(!known()[name])
  granted.connected=true;granted.calendar=true
  assert.ok(known().calendar_events)
  assert.ok(!known().drive_search&&!known().gmail_read)
  slack={connected:true,binding:'private-binding',channel:'private-id'}
  granted.drive=true
  const tools=known()
  assert.doesNotMatch(JSON.stringify(definitions(tools)),/private-binding|private-id/)
  for(const [name,args] of [['slack_history',{limit:16}],['drive_search',{query:''}],['calendar_events',{days:31}],['slack_history',{channel:'override',limit:1}]])
    assert.throws(()=>parseCall(tools,call(name,args)))
  for(const [name,args] of [['slack_history',{limit:9}],['drive_search',{query:'project'}],['calendar_events',{days:4}]])
    await tools[name].run(parseCall(tools,call(name,args)).args)
  assert.deepEqual(actions,[
    {type:'slack',user:uid,args:{limit:9,binding:'private-binding'}},
    {type:'drive',user:uid,args:{query:'project'}},
    {type:'calendar',user:uid,args:{days:4}}
  ])
  assert.equal(isSecret('xoxb-'+'A'.repeat(32)),true)
})
