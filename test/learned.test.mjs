import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { executeSkill, prepareSkill, trustedSkill } from '../api/learned.mjs'
import { digestSuite } from '../api/world-verify.mjs'

const goal = 'Implement report(input) to return the total of the amounts in input.rows.'
const source = 'report.mjs', tests = 'report.test.mjs'
const starter = {
  [source]: 'export function report(input) { return null } // hidden-starter',
  [tests]: "import test from 'node:test'\nimport assert from 'node:assert/strict'\n" +
    "import {report} from './report.mjs'\ntest('hidden-example',()=>assert.equal(report({rows:[]}),0))",
}
const primary = {...starter, [source]:'export function report(input) { return input.rows.reduce((s,r)=>s+r.amount,0) }'}
const other = {...starter, [source]:'export function report(input) { let n=0; for(const r of input.rows) n+=r.amount; return n }'}
const record = (label,...amounts) => ({label,rows:amounts.map(amount=>({amount}))})
const original = record('private-original',10,20)
const fresh = record('private-fresh',3,5,7)
const upload = data => ({'input.json':JSON.stringify(data)})
const sum = input => input.rows.reduce((total,row)=>total+row.amount,0)
const plan = {file:source,fn:'report',preserve:true,
  cases:[[],[1],[1,-1],[2,4,8],[0,9]].map(row=>({args:[record('regression',...row)],expected:row.reduce((a,b)=>a+b,0)}))}
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const trained = {files:primary, alternatives:[other], plan, checks:1, method:'direct',
  evidence:{verification:{digest:digestSuite(plan)}}}
const learn = () => prepareSkill({...starter,...upload(original)},goal)
const unsafe = {status:400,public:true}
const rejected = {status:422,public:true}

test('prepare separates data from code, requires one explicit public argument and reserves harness outputs', () => {
  const {data,spec} = learn()
  assert.deepEqual(data,original)
  assert.deepEqual(spec.files,starter)
  assert.deepEqual(spec.editable,[source])
  assert.deepEqual(spec.tests,[tests])
  assert.doesNotMatch(JSON.stringify(spec),/private-original|input\.json/)
  const files = {...starter,...upload(original)}
  for (const [extra,task] of [
    [{},'calculate totals'], [{},'report(rows)'],
    [{[source]:'export function report(input, extra) {}'},'report(input, extra)'],
    [{'second.mjs':starter[source]},goal],
    [{'Result.JSON':'{}'},goal], [{'world_inputs.json':'{}'},goal],
  ]) assert.throws(()=>prepareSkill({...files,...extra},task),unsafe)
  assert.throws(()=>prepareSkill(starter,goal),unsafe)
  const py = prepareSkill({'report.py':'def report(input): return 0','test_report.py':'import unittest',...upload(original)},goal)
  assert.equal(py.spec.language,'python')
})

test('malformed, unsafe, ambiguous and oversized JSON never become input', () => {
  for (const raw of [
    '[', 'null', 'true','"rows"', '123', '{"rows":1,"rows":2}',
    '{"x":[{"value":1,"v\\u0061lue":2}]}', '{"x":9007199254740993}', '[1e400]',
    '{"x":"\\ud800"}', '['.repeat(25)+'0'+']'.repeat(25),
    '{"nested":[{"__proto__":{}}]}','{"constr\\u0075ctor":1}','[{"prototype":3}]',
    '{"password":"private-example"}','{"api_key":"private-example"}',
    JSON.stringify(['پ'.repeat(15000)]),
  ]) assert.throws(()=>prepareSkill({...starter,'input.json':raw},goal),unsafe)
})

test('repeat accepts reordered keys and new lengths but checks every row, including late drift', () => {
  const previous = learn()
  const changed = {rows:[{amount:1},{amount:2},{amount:3}],label:'new'}
  assert.deepEqual(prepareSkill(upload(changed),goal,previous),{data:changed,spec:previous.spec})
  assert.deepEqual(prepareSkill(upload(record('empty')),goal,previous).data.rows,[])
  for (const bad of [
    [], {rows:[]}, {...fresh,extra:true}, {...fresh,label:null}, {...fresh,rows:'3'},
    ...[{}, {amount:4,extra:''}, {amount:'4'}, {amount:null}, [4]].map(row=>({...fresh,rows:[...fresh.rows,row]})),
  ]) assert.throws(()=>prepareSkill(upload(bad),goal,previous),unsafe)
  assert.throws(()=>prepareSkill({...upload(fresh),[source]:primary[source]},goal,previous),unsafe)
  assert.throws(()=>prepareSkill({'input.json':'{"rows":[],"rows":[],"label":"x"}'},goal,previous),unsafe)
})

// Simulate the worker protocol, never evaluate uploaded source or commands.
// Alter a reply independently of the request so file-integrity checks run.
function fixture({previous,training=trained,alter=()=>{},candidate=other[source]}={}) {
  const prepared = previous ? prepareSkill(upload(fresh),goal,previous) : learn()
  const jobs = [], prompts = [], messages = []
  const controller = new AbortController()
  async function forge({files,commands}) {
    const mode = commands[0].split('\n')[0].split(' ').at(-1)
    const inputs = files['world_inputs.json'] && JSON.parse(files['world_inputs.json']).inputs
    const job = {mode,inputs,files,alternate:files[source]===other[source]}
    jobs.push(job)
    const summary = {passed:1,total:1,state:'pass',digest:'f'.repeat(64),complete:true}
    const log = mode==='chat' ? 'WORLD_CODE '+JSON.stringify(summary) :
      'WORLD_VALUES '+JSON.stringify(inputs.map(([input])=>sum(input)))
    const result = {ok:true,tests:1,files:{...files},log}
    alter(result,job,jobs)
    return result
  }
  async function ask(input) {
    prompts.push(input)
    if (previous) assert.fail('Unexpected model request during replay')
    return {content:JSON.stringify({edits:[{name:source,text:candidate}]})}
  }
  function run() {
    return executeSkill({...prepared,goal,old:previous,trained:previous?undefined:training,forge,ask,
      signal:controller.signal,active:()=>controller.signal.throwIfAborted(),progress:text=>messages.push(text)})
  }
  return {run,jobs,prompts,messages,controller}
}

async function saved() {
  const result = await fixture().run()
  return structuredClone({...learn(),files:result.files,resultHash:digest(result.files),verificationPlan:result.plan,
    skillProof:result.proof,days:[{evidence:result.evidence}],world:{skill:'ready',method:result.method,checks:result.checks}})
}

test('two different implementations must agree, then a separate clean run verifies the delivered result', async () => {
  const f = fixture()
  const result = await f.run()
  assert.deepEqual(f.prompts,[])
  assert.deepEqual(f.jobs.map(j=>j.mode),['run','replay','chat','run','replay','replay'])
  assert.deepEqual(f.jobs.filter(j=>j.mode==='replay').map(j=>j.alternate),[false,true,false])
  for (const job of f.jobs) {
    assert.ok(!Object.hasOwn(job.files,'input.json'))
    assert.ok(!Object.hasOwn(job.files,'result.json'))
    if (job.mode!=='chat') {
      assert.ok(!Object.hasOwn(job.files,tests))
      assert.doesNotMatch(job.files['world_inputs.json'],/expected/)
    }
    if (job.mode!=='replay') assert.doesNotMatch(JSON.stringify(job),/private-original/)
  }
  assert.equal(JSON.parse(result.files['result.json']),30)
  assert.equal(result.proof.winner,digest(result.files['result.json']))
  assert.deepEqual(result.proof.primary,primary)
  assert.deepEqual(result.proof.other,other)
  assert.equal(result.evidence.skill.digest,digest(result.proof))
  assert.equal(result.evidence.skill.regressions,plan.cases.length)
  assert.equal(result.evidence.skill.replayed,false)
  assert.doesNotMatch(JSON.stringify([result,f.messages]),/private-original/)
})

test('missing witness prompts expose the interface only and whitespace copies cannot supply independence', async () => {
  const training = {...trained, alternatives:[]}
  const f = fixture({training})
  await f.run()
  assert.equal(f.prompts.length,1)
  assert.deepEqual(JSON.parse(f.prompts[0][1].content).files,{[source]:'report(input)'})
  assert.doesNotMatch(JSON.stringify(f.prompts),/private-original|hidden-example|hidden-starter|reduce\(|regression/)
  const clone = fixture({training,candidate:'  '+primary[source].replaceAll(' ','  ')+'  '})
  await assert.rejects(clone.run(),rejected)
  assert.equal(clone.prompts.length,2)
  assert.equal(clone.jobs.some(j=>j.mode==='chat'),false)
})

test('trust is tied to the completed goal, source, input, regression cases, witness and delivered result', async () => {
  const previous = await saved()
  assert.equal(trustedSkill(previous,goal),true)
  assert.equal(trustedSkill(previous,goal+' changed'),false)
  for (const change of [
    p=>{p.days[0].evidence.skill.result='bad'},p=>{p.days[0].evidence.skill.replayed=true},p=>{p.days[0].evidence.skill.checks++},
    p=>{p.world.skill='replayed'}, p=>{p.world.checks=0}, p=>{p.skillProof.version=2},
    p=>{delete p.days[0].evidence.skill}, p=>{delete p.days[0].evidence.verification},
    p=>{p.spec.files[tests]+=' changed'}, p=>{p.data.rows[0].amount++},
    p=>{p.verificationPlan.cases[0].expected++}, p=>{p.skillProof.other[source]+=' changed'},
    p=>{p.resultHash='0'.repeat(64)}, p=>{p.files['result.json']='42';p.resultHash=digest(p.files)},
    p=>{p.files[source]+=' changed';p.resultHash=digest(p.files)},
  ]) {
    const copy = JSON.parse(JSON.stringify(previous))
    change(copy)
    assert.equal(trustedSkill(copy,goal),false)
  }
})

test('replay tests both versions against the old and new data without model calls or mutating the saved project', async () => {
  const previous = await saved(), snapshot = structuredClone(previous)
  const f = fixture({previous})
  const result = await f.run()
  assert.deepEqual(f.prompts,[])
  assert.deepEqual(f.jobs.map(j=>j.mode),['chat','run','replay','chat','run','replay','replay'])
  assert.deepEqual(f.jobs.filter(j=>j.mode==='replay').map(j=>j.inputs),[
    [[original],[fresh]],[[original],[fresh]],[[fresh]],
  ])
  assert.equal(JSON.parse(result.files['result.json']),15)
  assert.equal(result.proof,null)
  assert.equal(result.evidence.skill.replayed,true)
  assert.equal(result.evidence.skill.digest,previous.days[0].evidence.skill.digest)
  assert.doesNotMatch(JSON.stringify([result,f.messages]),/private-original|private-fresh/)
  assert.deepEqual(previous,snapshot)
})

test('a different answer, failed regression, changed previous result or unstable solo replay prevents delivery', async () => {
  const previous = await saved()
  for (const alter of [
    (r,j)=>{if(j.mode==='run' && !j.alternate)r.log='WORLD_VALUES [9,1,0,14,9]'},
    (r,j)=>{if(j.mode==='run' && j.alternate)r.log='WORLD_VALUES [0,1,0,14,8]'},
    (r,j)=>{if(j.mode==='replay' && j.inputs.length===2)r.log='WORLD_VALUES [31,15]'},
    (r,j)=>{if(j.mode==='replay' && j.alternate)r.log='WORLD_VALUES [30,16]'},
    (r,j)=>{if(j.mode==='replay' && j.inputs.length===1)r.log='WORLD_VALUES [99]'},
  ]) await assert.rejects(fixture({previous,alter}).run(),rejected)
  const disagree = fixture({alter:(r,j)=>{if(j.mode==='replay' && j.alternate)r.log='WORLD_VALUES [29]'}})
  await assert.rejects(disagree.run(),rejected)
  assert.equal(disagree.prompts.length,0)
})

test('forged worker replies, duplicate keys, partial test runs and modified files cannot certify a replay', async () => {
  const previous = await saved()
  for (const forgeReply of [
    r=>{r.ok=false}, r=>{r.tests=0}, r=>{r.files[tests]='changed'},
    r=>{r.log+='\n'+r.log}, r=>{r.log=r.log.replace('"total":1','"total":1,"total":1')},
    r=>{r.log=r.log.replace('"complete":true','"complete":false')},
    r=>{r.log=r.log.replace('"passed":1,"total":1','"passed":2,"total":2')},
  ]) await assert.rejects(fixture({previous,alter:(r,j)=>{if(j.mode==='chat')forgeReply(r)}}).run(),rejected)
  for (const log of [
    'WORLD_VALUES [30,15]\nWORLD_VALUES [30,15]', 'WORLD_VALUES [30,15]\n[truncated]',
    'WORLD_VALUES [30,{"n":1,"n":2}]', 'WORLD_VALUES [30]', 'WORLD_VALUES not-json',
  ]) await assert.rejects(fixture({previous,alter:(r,j)=>{if(j.mode==='replay')r.log=log}}).run(),rejected)
})

test('rejected plans, tampered public tests and cancellation prevent any private execution', async () => {
  for (const training of [
    {...trained,plan:{...plan,file:'other.mjs'}}, {...trained,plan:{...plan,fn:'different'}},
    {...trained,plan:{...plan,cases:[]}}, {...trained,plan:{...plan,cases:[{args:[1,2],expected:3}]}},
    {...trained,files:{...primary,[tests]:'changed'}},
  ]) {
    const f = fixture({training})
    await assert.rejects(f.run(),rejected)
    assert.deepEqual(f.jobs,[])
  }
  const f = fixture()
  f.controller.abort()
  await assert.rejects(f.run(),{name:'AbortError'})
  assert.deepEqual(f.jobs,[])
})
