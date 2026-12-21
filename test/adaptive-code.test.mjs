import {test} from 'node:test'
import assert from 'node:assert/strict'
import {codeRun} from '../api/world-code.mjs'

const source='total.mjs',tests='total.test.mjs'
const original='export const total=xs=>0'
const direct='export const total=xs=>xs.reduce((a,b)=>a+b,0)'
const alternate='export function total(xs){let n=0;for(const x of xs)n+=x;return n}'
const repaired='export const total=xs=>xs.reduce((sum,x)=>sum+x,0)'
const files={[source]:original,[tests]:`import test from 'node:test'
import assert from 'node:assert/strict'
import {total} from './total.mjs'
test('empty',()=>assert.equal(total([]),0))
test('signed',()=>assert.equal(total([2,-1]),1))`}
const goal='Sum signed numbers.'
const edit=(text,name=source)=>({content:JSON.stringify({edits:[{name,text}]})})
const probe={content:JSON.stringify({text:`import test from 'node:test'
import assert from 'node:assert/strict'
import {total} from './total.mjs'
test('negative',()=>assert.equal(total([-1]),-1))`})}

// Model and Forge are in-memory fixtures. Record their interleaving to catch
// speculative charges, accidental retries, and escalation before verification.
function setup({complex=false,expert=true,replies=[edit(direct),edit(alternate),probe],results={},total=2,...rest}={}){
  const events=[],calls=[],jobs=[],updates=[]
  const options={spec:{files},goal,
    adaptive:{complex,expert,select(mode,reason){events.push(mode+'-'+reason)}},
    progress(_,lanes){updates.push(lanes)},
    async ask(messages,schema,strong=false){
      events.push((strong?'expert':'cheap')+(schema.properties.text?'-probe':'-edit'))
      calls.push({system:messages[0].content,input:JSON.parse(messages[1].content),strong})
      const reply=replies[calls.length-1]
      if(reply instanceof Error)throw reply
      return reply
    },
    async forge(job){
      const label=job.commands[0].split('\n')[0].split(' ').at(-1)
      events.push(label)
      jobs.push(job)
      const extra=label.startsWith('probe-')
      const {ok=label!=='base',...overrides}=results[label]||{}
      const n=extra?1:total
      const data={state:ok?'pass':'fail',passed:ok?n:0,total:n,complete:true,digest:(extra?'b':'a').repeat(64),...overrides}
      return {ok,tests:ok?1:0,files:ok?{...job.files}:{},error:ok?undefined:'shell',
        log:label+' diagnostics\nWORLD_CODE '+JSON.stringify(data)}
    },...rest}
  return {options,events,calls,jobs,updates}
}

test('simple adaptive success uses one request and requires a clean user-test replay',async()=>{
  const {options,events,jobs,updates}=setup({parallel:true,probe:true,prior:'alternate'})
  options.adaptive.delegate=async()=>assert.fail('simple success must not start a CLI turn')
  const result=await codeRun(options)
  assert.deepEqual(events,['base','cheap-edit','direct-1','direct-replay'])
  assert.equal(result.method,'direct')
  assert.equal(result.checks,2)
  assert.equal(result.evidence.replay,true)
  assert.deepEqual(result.files,{...files,[source]:direct})
  assert.notEqual(jobs[1].files,jobs[2].files)
  assert.deepEqual(jobs[1].files,jobs[2].files)
  assert.ok(updates.every(lanes=>lanes.length===1))
  assert.equal(updates.at(-1)[0].status,'selected')
})

test('a failed attempt expands to a cheap independent alternative and stops on success',async()=>{
  const {options,events,calls,updates}=setup({parallel:false,results:{'direct-1':{ok:false}}})
  const result=await codeRun(options)
  assert.deepEqual(events,['base','cheap-edit','direct-1','multi-failed','cheap-edit','alternate-1','alternate-replay'])
  assert.notEqual(calls[0].system,calls[1].system)
  assert.deepEqual(calls[1].input,calls[0].input)
  assert.deepEqual(calls[1].input.files,{[source]:original})
  assert.equal(calls[1].input.diagnostics,'base diagnostics')
  assert.equal(result.method,'alternate')
  assert.deepEqual(updates.at(-1).map(l=>l.status),['failed','selected'])
})

test('complex tasks use a blind expert comparison and count only replayed user checks',async()=>{
  const {options,events,calls,jobs}=setup({complex:true,prior:'direct',results:{'probe-direct':{ok:false}}})
  const result=await codeRun(options)
  assert.deepEqual(events,['base','cheap-edit','direct-1','multi-complex','cheap-edit','alternate-1',
    'expert-thin','expert-probe','probe-direct','probe-alternate','alternate-replay'])
  assert.deepEqual(calls[2].input,{goal,name:'world_extra.test.mjs',original:{[source]:original}})
  assert.equal(result.evidence.probe.status,'tiebreak')
  assert.equal(result.method,'alternate')
  assert.equal(result.checks,2)
  assert.deepEqual(result.files,{...files,[source]:alternate})
  assert.deepEqual(jobs.at(-1).files,result.files)
  assert.ok(jobs.every(j=>j.files[tests]===files[tests]))
})

test('a targeted repair uses the better partial result, with a standard fallback if needed',async()=>{
  for(const expert of [true,false]){
    const {options,events,calls}=setup({expert,replies:[edit(direct),edit(alternate),edit(repaired)],
      results:{'direct-1':{ok:false},'alternate-1':{ok:false,passed:1}}})
    const result=await codeRun(options)
    assert.deepEqual(events,['base','cheap-edit','direct-1','multi-failed','cheap-edit','alternate-1',
      ...(expert?['expert-repair','expert-edit']:['cheap-edit']),'alternate-2','alternate-replay'])
    assert.equal(calls[2].input.round,2)
    assert.deepEqual(calls[2].input.files,{[source]:alternate})
    assert.equal(calls[2].input.diagnostics,'alternate-1 diagnostics')
    assert.equal(result.method,'alternate')
    assert.deepEqual(result.files,{...files,[source]:repaired})
  }
})

test('no expert escalation for identical answers, a sole winner or a skipped probe',async()=>{
  for(const scenario of [
    {replies:[edit(direct),edit(direct)]},
    {results:{'alternate-1':{ok:false}}},
    {spec:{files:{...files,'world_extra.test.mjs':files[tests]}}}
  ]){
    const {options,events,calls}=setup({complex:true,...scenario})
    const result=await codeRun(options)
    assert.equal(result.method,'direct')
    assert.equal(calls.length,2)
    assert.ok(!events.some(e=>e.startsWith('expert')))
  }
})

test('inconclusive probes keep the prior, but a failed replay disqualifies that solution',async()=>{
  const {options,events}=setup({complex:true,total:5,prior:'alternate',results:{'alternate-replay':{ok:false}}})
  const result=await codeRun(options)
  assert.equal(result.evidence.probe.status,'inconclusive')
  assert.deepEqual(events.slice(-6),['expert-review','expert-probe','probe-direct','probe-alternate','alternate-replay','direct-replay'])
  assert.equal(result.method,'direct')
  assert.equal(result.evidence.agreement,false)
})

test('without an expert a blind standard probe can still resolve a tie',async()=>{
  const {options,events,calls}=setup({complex:true,expert:false,prior:'alternate',results:{'probe-alternate':{ok:false}}})
  const result=await codeRun(options)
  assert.deepEqual(events.slice(-4),['cheap-probe','probe-direct','probe-alternate','direct-replay'])
  assert.ok(calls.every(c=>!c.strong))
  assert.equal(result.method,'direct')
})

test('conflicting user-test identities halt selection before a probe can break the tie',async()=>{
  const {options,calls,updates}=setup({complex:true,results:{base:{complete:false},'alternate-1':{digest:'c'.repeat(64)}}})
  await assert.rejects(codeRun(options),{status:422})
  assert.deepEqual(updates.at(-1).map(l=>l.status),['conflict','conflict'])
  assert.equal(calls.length,2)
})

test('cancellation during an escalation stops the next charge',async()=>{
  for(const mode of ['multi','expert']){
    const controller=new AbortController()
    const {options,calls}=setup({complex:true,signal:controller.signal})
    options.adaptive.select=next=>{if(next===mode)controller.abort()}
    await assert.rejects(codeRun(options),{name:'AbortError'})
    assert.equal(calls.length,mode==='multi'?1:2)
  }
})

test('a green baseline is free, and untrusted edits or a changed replay cannot pass',async()=>{
  for(const [scenario,count] of [
    [{results:{base:{ok:true}}},0],
    [{results:{'direct-replay':{digest:'c'.repeat(64)}}},1],
    [{replies:[edit('bad',tests),edit('bad',tests),edit('bad',tests)]},3],
    [{replies:[edit(direct),edit(alternate),edit(repaired)],results:{'direct-1':{ok:false},
      'alternate-1':{ok:false},'direct-2':{ok:false}}},3]
  ]){
    const {options,calls,jobs}=setup(scenario)
    await assert.rejects(codeRun(options),{status:422})
    assert.equal(calls.length,count)
    assert.ok(calls.filter(c=>c.strong).length<=1)
    assert.ok(jobs.every(j=>j.files[tests]===files[tests]))
  }
})

test('unknown charges are never retried, including an unavailable optional probe',async()=>{
  const lost=new Error('response lost')
  for(const replies of [[lost],[edit(direct),lost],[edit(direct),edit(alternate),lost]]){
    const {options,calls}=setup({replies,results:{'direct-1':{ok:false},'alternate-1':{ok:false}}})
    await assert.rejects(codeRun(options),lost)
    assert.equal(calls.length,replies.length)
  }
  const {options,calls}=setup({complex:true,replies:[edit(direct),edit(alternate),lost]})
  const result=await codeRun(options)
  assert.equal(result.evidence.probe.status,'unavailable')
  assert.equal(calls.length,3)
})

test('a delegated alternate sees only the original source and goal, and ties use a cheap blind probe',async()=>{
  const project={...files,'cases.json':'[]','readme.md':'notes','tests/util.mjs':'// helper','src/util.mjs':'export const n=1'}
  const {options,events,jobs,calls}=setup({complex:true,spec:{files:project},replies:[edit(direct),probe],
    results:{'probe-direct':{ok:false}}})
  options.adaptive.delegate=async(...args)=>{
    events.push('cli')
    assert.deepEqual(args,[{goal,files:{[source]:original,'src/util.mjs':project['src/util.mjs']}}])
    args[0].files[tests]='tampered'
    return edit(alternate)
  }
  const result=await codeRun(options)
  assert.deepEqual(events,['base','cheap-edit','direct-1','multi-complex','cli','alternate-1',
    'cheap-probe','probe-direct','probe-alternate','alternate-replay'])
  assert.equal(result.method,'alternate')
  assert.equal(result.evidence.probe.status,'tiebreak')
  assert.deepEqual(result.files,{...project,[source]:alternate})
  assert.deepEqual(jobs.at(-1).files,result.files)
  assert.ok(calls.every(c=>!c.strong))
})

test('a successful delegated fix still requires independent verification and a clean replay',async()=>{
  for(const ok of [true,false]){
    const {options,events}=setup({results:{'direct-1':{ok:false},'alternate-replay':{ok}}})
    options.adaptive.delegate=async()=>{events.push('cli');return edit(alternate)}
    if(ok)assert.equal((await codeRun(options)).method,'alternate')
    else await assert.rejects(codeRun(options),{status:422})
    assert.deepEqual(events,['base','cheap-edit','direct-1','multi-failed','cli','alternate-1','alternate-replay'])
  }
})

test('untrusted delegated edits cannot rewrite tests, and CLI failures in Forge do not retry the CLI',async()=>{
  const invalid=setup({complex:true})
  invalid.options.adaptive.delegate=async()=>edit('replacement',tests)
  const result=await codeRun(invalid.options)
  assert.deepEqual(result.lanes.map(l=>l.status),['selected','rejected'])
  assert.deepEqual(invalid.events,['base','cheap-edit','direct-1','multi-complex','direct-replay'])
  const {options,events}=setup({replies:[edit(direct),edit(repaired)],
    results:{'direct-1':{ok:false},'alternate-1':{ok:false,passed:1}}})
  options.adaptive.delegate=async()=>{events.push('cli');return edit(alternate)}
  assert.equal((await codeRun(options)).files[source],repaired)
  assert.deepEqual(events,['base','cheap-edit','direct-1','multi-failed','cli','alternate-1',
    'expert-repair','expert-edit','alternate-2','alternate-replay'])
})

test('public CLI availability errors permit a single standard fallback within the attempt cap',async()=>{
  for(const status of [502,503,504]){
    const {options,events,calls}=setup({complex:true})
    options.adaptive.delegate=async()=>{events.push('cli');throw Object.assign(new Error('offline'),{public:true,status})}
    await codeRun(options)
    assert.deepEqual(events,['base','cheap-edit','direct-1','multi-complex','cli','cheap-edit','alternate-1','direct-replay'])
    assert.deepEqual(calls[0].input,calls[1].input)
    assert.notEqual(calls[0].system,calls[1].system)
  }
})

test('private errors, authorization failures and cancellation block CLI fallback',async()=>{
  for(const error of [{status:503},{public:true,status:403},{public:true,status:504,name:'AbortError'},{public:true,status:503}]){
    const controller=new AbortController()
    const {options,calls}=setup({complex:true,signal:controller.signal})
    const cancel=error.public&&error.status===503
    options.adaptive.delegate=async()=>{
      if(cancel)controller.abort()
      throw Object.assign(new Error('unavailable'),error)
    }
    await assert.rejects(codeRun(options),cancel?{name:'AbortError'}:error)
    assert.equal(calls.length,1)
  }
})
