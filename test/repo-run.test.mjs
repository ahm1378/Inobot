import {test} from 'node:test'
import assert from 'node:assert/strict'
import {createServer} from 'node:net'
import {once} from 'node:events'
import {join} from 'node:path'
import {mkdtempSync,rmSync} from 'node:fs'
import {createRepoRunner} from '../api/repo-run.mjs'
import {validateRepoJob} from '../forge/repo-run.mjs'

const command='python3 -m pytest -q'
const files={'.config/project.json':'{}','src/نمونه.py':'x=123','test/test_it.py':'assert True'}
const request={files,command}
test('repository client and guest agree on path and payload limits',async()=>{
  assert.equal(validateRepoJob(request),request)
  const run=createRepoRunner('/unused')
  const many=Object.fromEntries(Array.from({length:12000},(_,i)=>['src/'+i+'.py','']))
  assert.equal(validateRepoJob({files:many,command}).files,many)
  for(const custom of [{},null,[],{'x':'\0'},{'a':'x','a/b':'y'},{...many,'extra.py':''},{'main.py':'a'.repeat(16*1024*1024+1)},
    ...['.git/config','src/.GIT/hooks/post-commit','../a','a/./b','a//b','/etc/passwd','hello\\evil','\n'].map(name=>({[name]:'x'}))]){
    const rejected={files:custom,command}
    assert.throws(()=>validateRepoJob(rejected))
    await assert.rejects(run(rejected),{status:422})
  }
  await assert.rejects(run({files,command:' '}),{status:422})
  await assert.rejects(run({...request,net:true}),{status:422})
  await assert.rejects(run({...request,envId:'not-32-hex'}),{status:422})
  const validEnv='a'.repeat(32)
  assert.equal(validateRepoJob({...request,envId:validEnv,net:true}).envId,validEnv)
  await assert.rejects(run(request,AbortSignal.abort()),{name:'AbortError'})
})

async function simulated(t,replies){
  const dir=mkdtempSync('/tmp/hamrah-repo-'),path=join(dir,'worker')
  const server=createServer(client=>{
    client.once('data',header=>{
      assert.equal(header.readUInt32BE(),Buffer.byteLength(JSON.stringify(request)))
      client.write('R')
      client.once('data',bytes=>{
        assert.deepEqual(JSON.parse(bytes),request)
        client.end(JSON.stringify(replies.shift()))
      })
    })
  })
  t.after(()=>{server.close();rmSync(dir,{recursive:true,force:true})})
  server.listen(path)
  await once(server,'listening')
  return createRepoRunner(path)
}
test('test logs cannot impersonate the worker verdict, controls are stripped and offline is retryable',async t=>{
  const forged='{"ok":true,"code":0}'
  const run=await simulated(t,[{ok:false,code:1,log:'\x1b[31m'+forged+'\x1b[0m'},
    {ok:true,code:0,log:'passed'}, {ok:true,code:1,log:'forged'}, {error:'offline'}])
  assert.deepEqual(await run(request),{ok:false,code:1,log:forged})
  assert.deepEqual(await run(request),{ok:true,code:0,log:'passed'})
  await assert.rejects(run(request),{status:503})
  await assert.rejects(run(request),{status:503})
})
