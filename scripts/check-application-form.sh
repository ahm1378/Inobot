#!/usr/bin/env bash
# Disposable, offline desktop. All page responses and form data are synthetic.
set -euo pipefail
export COMPUTER_TOKEN="$(openssl rand -hex 32)"
(
  sed '/^const codes=/,$d' computer/server.mjs
  cat <<'TEST'
import assert from 'node:assert/strict'
const origin='https://forms.example.org'
const login=origin+'/sign-in',apply=origin+'/application'
const fixture=`<!doctype html><meta charset="utf-8"><title>Application</title>
  <form action="/submit" method="post">
    <label>Full name<input name="candidate" required></label>
    <label>Email<input type="email" name="email"></label>
    <label>City<select name="city"><option value="">Choose</option>
      <option value="qom">Qom</option><option value="tabriz">Tabriz</option></select></label>
    <label>About<textarea name="about"></textarea></label>
    <input name="occupied" value="untouched"><input name="trap" hidden>
    <input type="file" name="upload"><input type="checkbox" name="terms">
    <button type="submit">Apply</button>
  </form>
  <script>
    window.counts={click:0,submit:0,input:0,change:0}
    for(const name of Object.keys(counts)){
      document.addEventListener(name,e=>{counts[name]++;e.preventDefault()},true)
    }
  </script>`
let stage='desktop',passed=false
try{
  await desktop(()=>process.exit(1))
  await start()
  const page=await currentPage()
  let unexpectedRequests=0
  await page.route('**/*',async r=>{
    const req=r.request()
    if(req.method()==='GET'&&req.isNavigationRequest()&&[login,apply].includes(req.url()))
      return r.fulfill({contentType:'text/html; charset=utf-8',body:req.url()===apply?fixture:
        '<title>Sign in</title><form><input type="password"></form>'})
    if(!req.url().endsWith('/favicon.ico'))unexpectedRequests++
    await r.abort()
  })
  stage='private entry'
  await action({kind:'open',url:login})
  await page.focus('input')
  await action({kind:'private',origin,text:'fixture-only'})
  await assert.rejects(action({kind:'form_scan',origin}),{code:'login'})
  stage='application scan'
  await action({kind:'open',url:apply})
  await page.waitForLoadState('load')
  const result=await action({kind:'form_scan',origin})
  assert.equal(result.origin,origin)
  assert.deepEqual(result.fields.map(f=>f.label),['Full name','Email','City','About'])
  assert.deepEqual(result.fields[2].options,['Qom','Tabriz'])
  assert.doesNotMatch(JSON.stringify(result),/fixture-only|untouched/)
  stage='approved fill'
  const sample=['کاربر نمونه','demo@example.org','Tabriz','Offline fixture']
  const request={kind:'form_fill',origin,ticket:result.ticket,
    values:result.fields.map(({id},index)=>({id,value:sample[index]}))}
  assert.deepEqual(await action(request),{filled:4,skipped:0})
  stage='readback'
  const actual=await page.evaluate(()=>{
    const f=document.forms[0].elements
    return {values:['candidate','email','city','about','occupied','trap','upload'].map(n=>f.namedItem(n).value),
      terms:f.namedItem('terms').checked,counts:window.counts}
  })
  assert.deepEqual(actual.values,[sample[0],sample[1],'tabriz',sample[3],'untouched','',''])
  assert.equal(actual.terms,false)
  assert.deepEqual(actual.counts,{click:0,submit:0,input:0,change:0})
  assert.equal(page.url(),apply)
  assert.equal(unexpectedRequests,0)
  stage='private page and replay protection'
  await assert.rejects(action(request),{code:'stale'})
  await assert.rejects(action({kind:'observe',origin}),{code:'login'})
  await assert.rejects(action({kind:'interact',origin,op:'click',ref:'invalid'}),{code:'login'})
  assert.equal((await action({kind:'status'})).title,'')
  assert.ok((await frame()).length>1000)
  passed=true
  console.log(JSON.stringify({firefox:true,filled:4,verified:true,clicks:0,submissions:0,replayBlocked:true,modelReadBlocked:true}))
}catch(e){
  console.error('Application check failed',stage,e.code||e.name)
}finally{
  await closeBrowser()
  process.exit(passed?0:1)
}
TEST
) | timeout 75s docker run -i --rm --init --network none -u 1000:1000 \
  --read-only --cap-drop ALL --security-opt no-new-privileges --pids-limit 260 \
  --cpus 1.6 --memory 1450m --shm-size 192m \
  --tmpfs /tmp:rw,noexec,nosuid,nodev,size=280m,mode=1777 \
  --tmpfs /work:rw,noexec,nosuid,nodev,uid=1000,gid=1000,mode=700,size=240m \
  -e COMPUTER_TOKEN -e HTTPS_PROXY=http://127.0.0.1:9 --entrypoint node hamrah-computer:1 --input-type=module
