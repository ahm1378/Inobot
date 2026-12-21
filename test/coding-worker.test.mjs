import {test} from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {execFile} from 'node:child_process'
import {promisify} from 'node:util'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {chmod,link,mkdir,mkdtemp,readFile,readdir,realpath,rename,rm,stat,symlink,writeFile} from 'node:fs/promises'
import {applyEdits,collect,work} from '../devices/coding.mjs'
import {workspace} from '../devices/workspace.mjs'

const source='add.mjs',suite='add.test.mjs'
const original={
  [source]:'export const add=(a,b)=>a-b\n',
  [suite]:"import {test} from 'node:test';import assert from 'node:assert/strict';import {add} from './add.mjs';test('sum',()=>assert.equal(add(3,2),5))\n"
}
const fixed={...original,[source]:'export const add=(a,b)=>a+b\n'}
const edit=(text,name=source)=>({name,text})
const answer=(...edits)=>JSON.stringify({edits})
const correction=answer(edit(fixed[source]))
const failed={status:'running',log:'Expected 5, got 1'}
const passed={status:'done'}
const invalid={status:400}

async function fixture(t){
  const dir=await realpath(await mkdtemp(join(tmpdir(),'coding-worker-')))
  t.after(()=>rm(dir,{recursive:true,force:true}))
  const root=join(dir,'project')
  await mkdir(root)
  for(const [name,text] of Object.entries(original))await writeFile(join(root,name),text)
  await writeFile(join(root,'notes.txt'),'unrelated fixture')
  await mkdir(join(root,'nested'))
  await writeFile(join(root,'nested','ignored.js'),'unrelated fixture')
  const config={...workspace(root),provider:'codex',names:Object.keys(original).sort(),results:join(dir,'results')}
  const job={id:randomUUID(),lease:randomUUID(),provider:config.provider,text:'Fix the incorrect sum',round:0,rounds:2,expires:Date.now()+600000}
  const out=join(config.results,job.id)
  const steps=[],calls=[],results=[],answers=[]
  async function send(input){
    steps.push(structuredClone(input))
    if(input.op==='pause')return {status:'paused'}
    if(input.op==='begin')return {round:input.round+1}
    if(input.op==='suggest')return {content:answers.shift()}
    assert.equal(input.op,'test')
    const result=results.shift()
    if(result instanceof Error)throw result
    assert.ok(result,'Unexpected test call')
    return result
  }
  async function fakeCLI(provider,data){
    calls.push({provider,...structuredClone(data)})
    assert.ok(answers.length,'Unexpected CLI call')
    return answers.shift()
  }
  return {dir,root,config,job,out,steps,calls,results,answers,run:(request=job)=>work(config,request,send,fakeCLI)}
}

test('the real CLI adapter sends text on stdin in an empty temporary directory and deletes it',async t=>{
  const {dir,root,config,job,out}=await fixture(t)
  // Run the adapter in a child whose *entire* executable search path consists
  // of these two fixtures. Never inherit provider credentials or a user home.
  const bin=join(dir,'bin')
  await mkdir(bin)
  await symlink(process.execPath,join(bin,'node'))
  await writeFile(join(bin,'codex'),[
    '#!/usr/bin/env node',
    "const fs=require('node:fs'), assert=require('node:assert/strict')",
    'const args=process.argv.slice(2)',
    "assert.equal(args[0],'exec')",
    "assert.equal(args[args.indexOf('--sandbox')+1],'read-only')",
    "assert.ok(args.includes('--ephemeral') && args.includes('--ignore-user-config'))",
    'assert.ok(!args.join(" ").includes('+JSON.stringify(job.text)+'))',
    'assert.deepEqual(fs.readdirSync(process.cwd()),[])',
    "const input=fs.readFileSync(0,'utf8')",
    'assert.ok(input.includes('+JSON.stringify(job.text)+'))',
    'assert.ok(input.includes("Expected 5, got 1"))',
    'assert.ok(!input.includes("unrelated fixture"))',
    "fs.writeFileSync('discard-me','scratch')",
    'process.stdout.write('+JSON.stringify(correction)+')'
  ].join('\n'),{mode:0o700})
  const script=[
    'import {work} from '+JSON.stringify(new URL('../devices/coding.mjs',import.meta.url).href),
    'const send=async step=>step.op==="begin"?{round:1}:step.round?{status:"done"}:'+JSON.stringify(failed),
    'const result=await work('+JSON.stringify(config)+','+JSON.stringify(job)+',send)',
    'console.log(JSON.stringify(result))'
  ].join('\n')
  const {stdout}=await promisify(execFile)(process.execPath,['--input-type=module','-e',script],{
    cwd:dir,env:{PATH:bin,HOME:dir,TMPDIR:dir,USER:'fixture',CODEX_HOME:dir},timeout:15000
  })
  assert.deepEqual(JSON.parse(stdout),{status:'done',round:1,dir:out})
  assert.equal(await readFile(join(root,source),'utf8'),original[source])
  assert.equal(await readFile(join(out,'round-01',source),'utf8'),fixed[source])
  assert.ok(!(await readdir(dir)).some(name=>name.startsWith('hamrah-edit-')))
})

test('only approved source and tests enter the worker loop, with an immutable baseline and separate private rounds',async t=>{
  const f=await fixture(t)
  f.results.push(failed,passed)
  f.answers.push(correction)
  assert.deepEqual(await f.run(),{status:'done',round:1,dir:f.out})
  assert.deepEqual(f.steps.map(s=>[s.op,s.round]),[['test',0],['begin',0],['test',1]])
  assert.ok(f.steps.every(s=>s.id===f.job.id&&s.lease===f.job.lease))
  assert.deepEqual(f.steps[0].files,original)
  assert.deepEqual(f.steps[2].files,fixed)
  assert.deepEqual(f.calls,[{provider:'codex',report:f.job.text,files:original,failedTest:failed.log}])
  for(const [round,expected] of [['round-00',original],['round-01',fixed]]){
    const folder=join(f.out,round)
    assert.equal((await stat(folder)).mode&0o777,0o700)
    assert.deepEqual(await collect(workspace(folder)),expected)
    assert.equal(await readFile(join(folder,'COMPLETE'),'utf8'),'ok\n')
    for(const name of [source,suite,'COMPLETE'])assert.equal((await stat(join(folder,name))).mode&0o777,0o600)
  }
  assert.deepEqual(await collect(f.config),original)
  assert.equal(await readFile(join(f.root,'notes.txt'),'utf8'),'unrelated fixture')
})

test('resuming a disconnected run retests the latest complete copy before any further CLI use',async t=>{
  const f=await fixture(t)
  f.results.push(failed,Error('disconnected'))
  f.answers.push(correction)
  await assert.rejects(f.run(),/disconnected/)
  assert.equal(f.steps.at(-1).op,'pause')
  assert.equal(f.steps.at(-1).round,1)
  await mkdir(join(f.out,'round-02'),{mode:0o700})
  await writeFile(join(f.out,'round-02',source),'unfinished')
  await writeFile(join(f.root,source),'independent local change')
  f.results.push(passed)
  const resumed={...f.job,round:1,lease:randomUUID()}
  const result=await f.run(resumed)
  assert.equal(result.status,'done')
  assert.equal(f.calls.length,1)
  assert.deepEqual(f.steps.at(-1),{id:f.job.id,lease:resumed.lease,op:'test',round:1,files:fixed})
  assert.equal(await readFile(join(f.root,source),'utf8'),'independent local change')
  assert.equal(await readFile(join(f.out,'round-00',source),'utf8'),original[source])
})

test('test edits pause the job without ever saving or testing the proposed change',async t=>{
  const f=await fixture(t)
  f.results.push(failed)
  f.answers.push(answer(edit(fixed[source]),edit('// removed',suite)))
  await assert.rejects(f.run(),invalid)
  assert.deepEqual(f.steps.map(s=>s.op),['test','begin','pause'])
  assert.deepEqual(await readdir(f.out),['round-00'])
  assert.deepEqual(await collect(f.config),original)
  assert.deepEqual(await collect(workspace(join(f.out,'round-00'))),original)
})

test('malformed, escaping, duplicate, empty, secret-bearing and unchanged proposals are rejected atomically',()=>{
  const files=Object.freeze({...original,'test_sum.py':'import unittest'})
  for(const value of [
    'not JSON',answer(),answer(null),answer(edit('code','../add.mjs')),answer(edit('code','new.mjs')),
    answer(edit('changed',suite)),answer(edit('changed','test_sum.py')),answer(edit('changed','__proto__')),
    answer(edit('once'),edit('twice')),answer(edit(' ')),answer(edit(123)),answer(edit(original[source])),
    answer(edit('password="synthetic-value"')),answer(edit('a\0b')),answer(edit('x'.repeat(50001)))
  ])assert.throws(()=>applyEdits(files,value),invalid)
  assert.deepEqual(applyEdits(original,'\x60\x60\x60json\n'+correction+'\n\x60\x60\x60'),fixed)
})

test('invalid jobs never access the workspace, and a secret in test output cannot reach a CLI',async t=>{
  const f=await fixture(t)
  for(const update of [{id:'../bad'},{lease:'bad'},{provider:'claude'},{rounds:25},{round:3},{expires:1},{text:'token=synthetic-secret'}])
    await assert.rejects(f.run({...f.job,...update}),invalid)
  assert.equal(f.steps.length,0)
  await assert.rejects(stat(f.config.results),{code:'ENOENT'})
  f.results.push({...failed,log:'API_KEY=synthetic-example'})
  await assert.rejects(f.run(),invalid)
  assert.deepEqual(f.steps.map(s=>s.op),['test','pause'])
  assert.equal(f.calls.length,0)
})

test('collect refuses symlinks, hard links and a replacement project directory',async t=>{
  const f=await fixture(t)
  const outside=join(f.dir,'outside.mjs'),candidate=join(f.root,'candidate.mjs')
  await writeFile(outside,'synthetic outside file')
  await symlink(outside,candidate)
  await assert.rejects(collect(f.config),{status:403})
  await rm(candidate)
  await link(outside,candidate)
  await assert.rejects(collect(f.config),{status:403})
  await rename(f.root,join(f.dir,'old'))
  await mkdir(f.root)
  await assert.rejects(f.run(),invalid)
  assert.deepEqual(f.steps.map(s=>s.op),['pause'])
  assert.equal(f.calls.length,0)
})

test('an unapproved file list or a nonprivate results path stops before any file transfer',async t=>{
  for(const change of ['new source','directory permissions','symlink']){
    const f=await fixture(t)
    if(change==='new source')await writeFile(join(f.root,'more.js'),'synthetic change')
    if(change==='directory permissions'){
      await mkdir(f.config.results)
      await chmod(f.config.results,0o755)
    }
    if(change==='symlink')await symlink(f.root,f.config.results)
    await assert.rejects(f.run(),invalid)
    assert.deepEqual(f.steps.map(s=>s.op),['pause'])
    assert.equal(f.calls.length,0)
  }
})

test('the shared provider asks only the queue for a suggestion and keeps the original files unchanged',async t=>{
  const f=await fixture(t)
  f.job.provider=f.config.provider='hamrah'
  f.results.push(failed,passed)
  f.answers.push(correction)
  assert.equal((await f.run()).status,'done')
  assert.deepEqual(f.steps.map(s=>s.op),['test','begin','suggest','test'])
  assert.equal(f.steps[2].log,failed.log)
  assert.deepEqual(f.steps[2].files,original)
  assert.deepEqual(f.steps[3].files,fixed)
  assert.deepEqual(await collect(f.config),original)
  assert.equal(f.calls.length,0)
})
