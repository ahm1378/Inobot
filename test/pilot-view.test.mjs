import test from 'node:test'
import assert from 'node:assert/strict'
import {actionFingerprint,pilotMessages,priorEvidence} from '../api/pilot-view.mjs'
import {createPilot,selectAction} from '../api/pilot.mjs'

const origin='https://example.org'
const control={role:'button',ref:'a'.repeat(16),label:'کتاب‌های ۲'}
const view={origin,title:'فهرست',text:'فهرست کتاب‌ها',controls:[control]}
const click={op:'click',number:0,value:'كتاب هاي ٢'}
const step={op:'click',number:1,value:''}
const inspect=messages=>JSON.parse(messages.at(-1).content)

test('a stateless prompt keeps all current labels and visible text once and only distinct prior excerpts',t=>{
  const controls=Array.from({length:48},(_,i)=>({label:'نمایش موقعیت '+(i+1),ref:i.toString(16).padStart(16,'0'),role:i%2?'button':'link'}))
  const page={origin,title:'پوزیشن‌های دانشگاهی',text:'فهرست موقعیت‌های دانشگاهی را اینجا ببینید. '.repeat(130).slice(0,3200),controls}
  const history=Array.from({length:6},(_,i)=>({action:'انتخاب «'+controls[i].label+'»',result:page.text.slice(0,380)}))
  const state={input:'موقعیت‌های کانادا رو پیدا کن',pilot:{history}}
  const messages=pilotMessages(state,page)
  const data=inspect(messages)
  const serialized=JSON.stringify(messages)
  // Measured on this identical 48-control fixture with the previous prompt,
  // including the same two role wrappers. UTF-8 bytes, not provider tokens.
  const baseline=14122
  const bytes=Buffer.byteLength(serialized)
  t.diagnostic('Repeated catalog prompt: '+baseline+' -> '+bytes+' UTF-8 bytes')
  assert.ok(bytes<baseline*0.7)
  assert.equal(data.page.visible,page.text)
  assert.equal(data.page.controls.link.length,24)
  assert.deepEqual(data.page.controls.button.at(-1),[48,'نمایش موقعیت 48'])
  assert.doesNotMatch(serialized,/0000000000000001/)
  assert.deepEqual(data.completed,history.map(({action})=>({action})))
  const earlier=[{action:'read',result:'earlier price $10'},{action:'scroll',result:'earlier price $10'}]
  assert.deepEqual(priorEvidence(earlier,'current price $9',4),[earlier[0],{action:'scroll'}])
})

test('fresh refs are excluded from loop detection while late text, labels, options, title and safety changes count',()=>{
  const text='قیمت '.repeat(840)
  const first={...view,text:text+'۹۹'}
  const id=actionFingerprint(first,step)
  assert.equal(actionFingerprint({...first,controls:[{...control,ref:'f'.repeat(16)}]},step),id)
  const current={...first,text:text+'۸۸'}
  assert.notEqual(actionFingerprint(current,step),id)
  assert.notEqual(actionFingerprint({...first,title:'تازه'},step),id)
  for(const changed of [{label:'دوم'},{options:['سه']},{unsafe:true}]){
    assert.notEqual(actionFingerprint({...first,controls:[{...control,...changed}]},step),id)
  }
  const state={input:'قیمت',pilot:{history:[]}}
  assert.equal(inspect(pilotMessages(state,current)).page.visible,text+'۸۸')
})

test('Persian label and option lookup uses the original one-time ref and option, refusing collisions and hidden entries',()=>{
  assert.equal(selectAction(view,click).args.ref,control.ref)
  assert.equal(selectAction(view,{...click,value:'کتابهای 2'}).args.ref,control.ref)
  assert.throws(()=>selectAction({...view,controls:[control,{...control,label:'كتاب هاي ٢'}]},click))
  assert.throws(()=>selectAction({...view,controls:[...Array(48).fill({...control,label:'سایر'}),control]},click))
  assert.throws(()=>selectAction(view,{...click,number:4}))
  assert.throws(()=>selectAction(view,{...step,value:'عنوان دیگر'}))
  const combo=options=>({...view,controls:[{...control,role:'combobox',options}]})
  const select={op:'select',number:1,value:'كتاب هاي ٢'}
  assert.equal(selectAction(combo([control.label]),select).args.value,control.label)
  assert.throws(()=>selectAction(combo([control.label,'کتاب های ۲']),select))
  assert.throws(()=>selectAction(combo([...Array(15).fill('دیگر'),control.label]),select))
  assert.ok(selectAction({...view,controls:[{...control,label:'ذخيره'}]},step).approve)
  assert.ok(selectAction({...view,controls:[{...control,unsafe:true}]},click).approve)
  assert.throws(()=>selectAction({...view,controls:[{...control,label:'خريد'}]},step),{status:409})
})

test('three same-label clicks with different visible text use current targets and fresh evidence in verification',async()=>{
  const text='x '.repeat(2000)
  const interacted=[],prompts=[]
  const page=()=>({...view,text:text+'amount '+interacted.length,controls:[{...control,ref:String(interacted.length).repeat(16)}]})
  const computer={use:(_,signal,fn)=>fn(async action=>{
    if(action.kind==='status')return {origin}
    if(action.kind==='interact')interacted.push(action.ref)
    return page()
  })}
  const ctx={screens:{computer,binding:()=>1}}
  const responses=[click,click,click,{op:'answer',number:0,value:'amount 3'},{supported:true}]
  const pilot=createPilot({ctx,signal:()=>new AbortController().signal,stage:()=>{},signature:()=>1,
    ask:async(s,messages)=>{prompts.push(inspect(messages));return {content:JSON.stringify(responses.shift())}},
    end:(_,answer)=>answer,propose:()=>assert.fail('stopped on a changed page')})
  const result=await pilot.run({input:'مبلغ رو بخون',uid:'a',signature:1,binding:1,events:[],pending:{name:'computer_continue'},
    pilot:{origin,attempts:0,history:[]}})
  assert.equal(result,'amount 3')
  assert.deepEqual(interacted,['0'.repeat(16),'1'.repeat(16),'2'.repeat(16)])
  assert.equal(prompts.at(-1).page,text+'amount 3')
  assert.equal(prompts[2].page.visible,text+'amount 2')
})
