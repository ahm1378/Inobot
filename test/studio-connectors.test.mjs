import test from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {mkdtempSync,rmSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {openStore} from '../api/store.mjs'
import {createLinkedInRetry} from '../api/linkedin.mjs'
import {googleClient} from '../web/google-client.mjs'
import {studioFormat,normalizeStudio} from '../deploy/agy-account/studio-format.mjs'
import {accept,promptFor} from '../api/studio/contract.mjs'

test('web credentials stay local until the exact callback is matched',()=>{
 const origin='https://app.example.org'
 const web={client_id:'web-123.apps.googleusercontent.com',client_secret:'synthetic_example',redirect_uris:[origin+'/api/gmail/callback'],project_id:'ignored'}
 const raw=JSON.stringify({web})
 assert.deepEqual(googleClient(raw,origin),{clientId:web.client_id,clientSecret:web.client_secret})
 for(const value of [raw.replace('web','installed'),raw.replace('/callback','/callback/'),raw.replace('app.example','other.example'),'{broken','x'.repeat(23456)])assert.throws(()=>googleClient(value,origin))
})

test('native studio reply keeps quoted JSON intact and is validated before implementation',()=>{
 const project={next:'plan',log:''}
 const input='Return only file checks.json'
 const f=studioFormat(promptFor({input,project}))
 assert.equal(f.name,'app.json')
 assert.ok(f.schema.properties.actions)
 const spec={title:'آزمون',description:'تست "ورود"',actions:[{key:'add',label:'اضافه',fields:[]}],tables:[{key:'items',label:'فهرست',columns:[{key:'id',label:'کد'}]}]}
 accept(project,normalizeStudio(JSON.stringify(spec),f))
 assert.equal(project.spec.description,spec.description)
 assert.equal(studioFormat(promptFor({input,project})).name,'checks.json')
})

test('manual LinkedIn resumption is pinned to one account and the exact approved topic, no second model request',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'job-retry-')),store=openStore(dir,{})
 t.after(()=>{store.db.close();rmSync(dir,{recursive:true,force:true})})
 const uid=randomUUID(),id=randomUUID(),input='در لینکدین PhD medical imaging را جستجو کن',state={uid,id,input},topic='PhD medical imaging',seen=[]
 for(const key of [uid,'other'])store.run('INSERT INTO accounts(id,name) VALUES (?,?)',key,key)
 store.run("INSERT INTO turns(id,uid,bot,input,status) VALUES (?,?,'assistant',?,'running')",id,uid,input)
 const computer={slotForUser:()=>1,use:async(user,signal,fn)=>fn(async action=>{
   assert.equal(user,uid);seen.push(action)
   return action.kind==='open'?{}:{login:false,jobs:[{id:'8112273',title:'Doctoral researcher'},{id:'invalid',title:'fake'}]}
 })}
 const ctl=createLinkedInRetry(store,computer)
 assert.throws(()=>ctl.save(state,'another topic'))
 ctl.save(state,topic)
 assert.equal(ctl.query('other',id),undefined)
 await assert.rejects(ctl.retry(uid,id,topic))
 store.run("UPDATE turns SET status='done' WHERE id=?",id)
 await assert.rejects(ctl.retry('other',id,topic))
 await assert.rejects(ctl.retry(uid,id,'other'))
 assert.equal(seen.length,0)
 const result=await createLinkedInRetry(store,computer).retry(uid,id,topic)
 assert.deepEqual(result.results,[{title:'Doctoral researcher',url:'https://www.linkedin.com/jobs/view/8112273/'}])
 assert.equal(seen.length,2)
 store.run('DELETE FROM turns WHERE id=?',id)
 assert.equal(ctl.query(uid,id),undefined)
})
