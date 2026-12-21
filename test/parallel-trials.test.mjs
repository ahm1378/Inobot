import {test} from 'node:test'
import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {fileURLToPath} from 'node:url'
import {tasks,grade} from '../scripts/parallel-trials.mjs'
import {parseParallelInput} from '../api/parallel-input.mjs'
import {guardComputerText} from '../api/computer-url.mjs'

test('parallel trial requests are repeatable, have one data object and contain no answer or tests',()=>{
  const list=tasks()
  assert.deepEqual(list,tasks())
  assert.deepEqual(list.map(t=>t.expected),[
    {score:99,cost:17,ids:'CFGK',ways:2},
    {final:{A:16,B:0,C:1,D:0},rejected:[9,6]},
    {hits:6,evicted:['B','C','F','D'],expired:['A','A','A','C'],remaining:['A','D']}
  ])
  for(const {prompt,expected} of list){
    guardComputerText(prompt)
    const {checks,data}=parseParallelInput(prompt)
    assert.deepEqual(checks,[])
    assert.deepEqual(data,JSON.parse(prompt.split('\n').at(-1)))
    assert.ok(!prompt.includes(JSON.stringify(expected)))
    assert.ok(grade(expected,JSON.stringify(expected)).ok)
    assert.ok(!grade(expected,JSON.stringify({...expected,extra:1})).ok)
    assert.ok(!grade(expected,JSON.stringify({})).ok)
  }
})

test('external score rejects wrong ties, duplicate keys, inexact numbers, missing files and incomplete JSON',()=>{
  const {expected}=tasks()[0]
  for(const text of [undefined,'{',JSON.stringify({...expected,ids:'CFGL'}),
    '{"score":98,"score":99,"cost":17,"ids":"CFGK","ways":2}',
    '{"score":99.000000000000000001,"cost":17,"ids":"CFGK","ways":2}']){
    assert.equal(grade(expected,text).ok,false)
  }
})

test('CLI is offline by default and uses the same prompt set for both modes',()=>{
  const path=fileURLToPath(new URL('../scripts/parallel-trials.mjs',import.meta.url))
  const dryRun=args=>{
    const r=spawnSync(process.execPath,[path,...args],{env:{TRIAL_COUNT:'2'},encoding:'utf8'})
    assert.equal(r.status,0,r.stderr)
    return r.stdout.trim().split('\n').map(line=>JSON.parse(line))
  }
  const run=dryRun([]),baseline=dryRun(['--baseline','--dry-run'])
  assert.equal(run.length,3)
  assert.deepEqual(run.slice(0,-1),baseline.slice(0,-1))
  assert.equal(run.at(-1).hash,baseline.at(-1).hash)
  assert.equal(run.at(-1).spent,0)
  assert.equal(baseline.at(-1).spent,0)
})
