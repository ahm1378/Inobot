import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import test from 'node:test'
import { MemoryGraph } from '../memory/index.mjs'
import { openStore } from '../api/store.mjs'
import { createPlaybooks } from '../api/playbooks.mjs'
import { maxFile, previewGrok, selectionFits } from '../api/grok-export.mjs'
import { importGrok } from '../api/grok-import.mjs'
import { createApp } from '../api/server.mjs'

const file = bots => JSON.stringify({ format:'grok-bot-export', version:1, bots })
const bot = {
  export_id:'untrusted-id', name:'کیان', title:'عنوان', instructions:'گزارش‌ها را خلاصه کن.',
  memories:['بودجهٔ پروژه'], user_facts:['پاسخ کوتاه را می‌پسندم.'],
  skills:[{name:'بایگانی', instructions:'  فهرست را مرتب کن.  '}],
  routines:[{name:'هفتگی', instruction:'برنامهٔ هفته را بنویس.', trigger:'webhook', schedule_cron:'* * * * *', trigger_details:'private-trigger'}],
  apps:[{name:'private-app', mcp_url:'https://private.invalid'}],
  workspace_files:[{path:'../../.env',content:'private-file'}],
}
const preview = previewGrok(file([bot]))
const request = {confirmed:true, items:preview.items}

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'grok-import-'))
  const store = openStore(dir, {})
  t.after(() => { store.db.close(); rmSync(dir, {recursive:true,force:true}) })
  for (const id of ['a','b']) store.run('INSERT INTO accounts(id,name) VALUES (?,?)', id, id)
  const memory = new MemoryGraph(store.db)
  const playbooks = createPlaybooks(store)
  const apply = (body=request, uid='a') => importGrok({ store,memory,playbooks }, uid, body)
  return {store,memory,playbooks,apply}
}

test('the v1 preview projects only trust-reviewed text, without connection, attachment, or trigger data', () => {
  assert.deepEqual(preview, { skipped:0, items:[
    {kind:'bot', title:'کیان', text:bot.instructions},
    {kind:'memory', text:bot.memories[0]},
    {kind:'fact', text:bot.user_facts[0]},
    {kind:'skill', title:'بایگانی', text:'فهرست را مرتب کن.'},
    {kind:'routine', title:'پیش‌نویس · هفتگی', text:'برنامهٔ هفته را بنویس.'},
  ]})
  assert.equal(previewGrok(file([bot, {...bot,name:'مینا'}])).items.length,10)
  assert.equal(selectionFits(preview.items), true)
})

test('malformed, prototype-bearing, unbounded and non-JSON input fail closed', () => {
  for (const raw of [
    '', 'null', '[]', '{}', file([]), file([null]), file([{...bot,skills:'bad'}]),
    file([bot]).replace('"version":1','"version":"1"'), file([bot]).replace('grok-bot-export','unrelated'),
    file([bot]).replace('{"export_id"','{"__proto__":{"unsafe":true},"export_id"'),
    file([{name:'x',apps:[{constructor:{prototype:{unsafe:true}}}]}]),
    file([{name:'x',skills:Array(201).fill(null)}]), file(Array(33).fill(bot)),
    file([{name:'x',apps:JSON.parse('['.repeat(16)+'0'+']'.repeat(16))}]), ' '.repeat(maxFile+1), 'پ'.repeat(maxFile),
  ]) assert.throws(() => previewGrok(raw))
  assert.equal({}.unsafe,undefined)
})

test('suspected credentials, invalid controls and overly long entries never appear in the preview', () => {
  const bad = ['password=test-only','access_token=hidden','cookie: demo','رمز عبور = نمونه',
    'sk-' + 'x'.repeat(26),'ghp_' + 'y'.repeat(30),'https://example.test/?api%5Fkey%3Ddemo','Bearer example',
    'https://user:pass@example.test','1234 5678 9012 3456','\ud800','a\u202eb','a\0b','x'.repeat(2001)]
  const result = previewGrok(file([{
    name:'safe', instructions:'x'.repeat(2001), memories:[...bad,'safe note'],
    skills:[{name:'password=test',instructions:'draft'},{name:'draft',instructions:'x'.repeat(16001)}],
  }]))
  assert.deepEqual(result, {items:[{kind:'memory',text:'safe note'}],skipped:bad.length+3})
})

test('selection creates a new assistant, memories and inactive playbooks, isolated per account and repeat-safe', t => {
  const {store,memory,playbooks,apply} = setup(t)
  const expected = {bots:1,memories:2,skills:1,drafts:1,skipped:0}
  assert.deepEqual(apply(),expected)
  const row = store.get("SELECT * FROM bots WHERE uid='a'")
  assert.equal(row.role,'assistant')
  assert.notEqual(row.id,bot.export_id)
  assert.equal(row.instructions,bot.instructions)
  assert.equal(memory.list('a').length,2)
  assert.equal(memory.list('a').every(f => f.source==='grok-import'),true)
  assert.equal(playbooks.list('a').length,2)
  assert.ok(playbooks.list('a').some(p => p.prompt===bot.routines[0].instruction && !p.screen))
  assert.deepEqual(apply(), {bots:0,memories:0,skills:0,drafts:0,skipped:5})
  assert.deepEqual(store.all('SELECT id FROM turns'),[])
  assert.deepEqual(store.all("SELECT kind FROM vault WHERE uid IN ('a','b')"),[])
  assert.deepEqual(memory.list('b'),[])
  assert.deepEqual(playbooks.list('b'),[])
  assert.deepEqual(apply(request,'b'),expected)
})

test('pre-existing values and provenance survive case or spacing collisions, including inside the same batch', t => {
  const {store,memory,playbooks,apply} = setup(t)
  const original = memory.remember('a',{predicate:'مورد شخصی',object:'Project   topic',source:'user'})
  const saved = playbooks.save('a',{title:'MY BOOK',prompt:'original'})
  store.run("INSERT INTO bots VALUES ('a','assistant','همراه','assistant','old')")
  const {items} = previewGrok(file([{name:'همراه',instructions:'change',memories:['project topic','duplicate','DUPLICATE'],
    skills:[{name:'my   book',instructions:'change'}]}]))
  assert.deepEqual(apply({confirmed:true,items}),{bots:0,memories:1,skills:0,drafts:0,skipped:4})
  assert.deepEqual(memory.list('a').find(f => f.id===original.id),original)
  assert.deepEqual(playbooks.list('a'),[saved])
  assert.equal(store.get("SELECT instructions FROM bots WHERE uid='a'").instructions,'old')
})

test('only explicit selections are saved and the API rejects tampering before writes', t => {
  const {apply,store,memory,playbooks} = setup(t)
  const note = {kind:'memory',text:'safe note'}
  const large = {kind:'skill',title:'large',text:'x'.repeat(16000)}
  for (const invalid of [
    {items:[]}, {confirmed:false}, {uid:'b'}, {apps:[]}, {items:[{...note,replace:true}]},
    {items:[{...note,title:'unsafe'}]}, {items:[{kind:'constructor',text:'x'}]}, {items:[{kind:'app',text:'x'}]},
    {items:[{...note,text:'token=hidden'}]}, {items:[{...note,text:'https://example.test/token/value'}]},
    {items:[{...note,text:'a'.repeat(2001)}]}, {items:Array(65).fill(note)}, {items:Array(6).fill(large)},
    {items:[{kind:'bot',title:'safe',text:'x',role:'owner'}]}, {items:[{kind:'routine',title:'new',text:'x',enabled:true}]},
    {items:[JSON.parse('{"kind":"skill","title":"ok","text":"ok","__proto__":{}}')]},
  ]) assert.throws(() => apply({...request,...invalid}), {status:400})
  assert.deepEqual(memory.list('a'),[])
  assert.deepEqual(playbooks.list('a'),[])
  assert.deepEqual(store.all('SELECT * FROM bots'),[])
  assert.equal(apply({confirmed:true,items:[note]}).memories,1)
  assert.deepEqual(playbooks.list('a'),[])
  assert.deepEqual(store.all('SELECT * FROM bots'),[])
})

test('a late capacity failure rolls back the whole selected batch', t => {
  const {apply,store,memory,playbooks} = setup(t)
  for (let i=0; i<31; i++) playbooks.save('a',{ title:'book '+i, prompt:'keep' })
  assert.throws(() => apply(), {status:409})
  assert.equal(playbooks.list('a').length,31)
  assert.deepEqual(memory.list('a'),[])
  assert.deepEqual(store.all('SELECT * FROM bots'),[])
})

test('import requires same-origin authentication and does not create schedules or start tasks', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'grok-route-'))
  const offline = () => assert.fail('Unexpected service call')
  const app = createApp({ DATA_DIR:dir }, { fetch:offline, complete:offline })
  t.after(() => {
    app.server.emit('close')
    app.store.db.close()
    rmSync(dir,{recursive:true,force:true})
  })
  app.store.run('INSERT INTO accounts(id,name) VALUES (?,?)', 'local', 'local')
  const cookie = 'hamrah=' + app.store.session('local')
  async function send(cookie, origin=app.baseUrl) {
    const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(request))]), {
      method:'POST', url:'/api/grok-import', socket:{remoteAddress:'127.0.0.1'},
      headers:{host:new URL(app.baseUrl).host, cookie, origin, 'content-type':'application/json'},
    })
    const res = new ServerResponse(req)
    await new Promise(resolve => { res.end = resolve; app.server.emit('request',req,res) })
    return res.statusCode
  }
  assert.equal(await send(),401)
  assert.equal(await send(cookie,'https://other.invalid'),403)
  assert.equal(app.store.all('SELECT * FROM bots').length,0)
  assert.equal(await send(cookie),200)
  assert.equal(app.store.get('SELECT uid FROM bots').uid,'local')
  assert.equal(app.store.all('SELECT * FROM routines').length,0)
  assert.equal(app.store.all('SELECT * FROM turns').length,0)
})
