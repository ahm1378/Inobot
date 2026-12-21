// The real browser bundle runs against in-memory fixtures. Nothing listens on
// a port, and no model, code execution service or production account is used.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import { build } from 'esbuild'
import { chromium } from 'playwright'

const { outputFiles } = await build({entryPoints:['web/main.jsx'], bundle:true, format:'esm',
  target:'es2022', external:['/hamrah-story.webp'], loader:{'.woff2':'file'}, outdir:'unused', write:false})
const localChrome = join(homedir(),'Library/Caches/ms-playwright/chromium_headless_shell-1255/chrome-headless-shell-mac-arm64/chrome-headless-shell')
const browser = await chromium.launch({executablePath:process.env.CHROME_BIN || (existsSync(localChrome) ? localChrome : undefined)})
const errors = [], chats = [], decisions = [], saves = [], turns = []
const profile = {user:{name:'آزمون'}, bots:[{id:'assistant',role:'assistant',name:'همراه'}],
  projects:true, serverModel:true, devices:[], skills:[], screens:{}}
const goal = 'تابع report(input) مجموع اعداد یکتای یک آرایه را حساب کند.'
const files = {
  'report.mjs':'export function report(input) { return 0 }',
  'report.test.mjs':"import assert from 'node:assert/strict'\nimport {report} from './report.mjs'\nassert.equal(report([2,2,3]),5)",
  'input.json':'[77,77,81]',
}

function propose(body) {
  chats.push(body)
  const {input, workflow} = body
  const repeat = workflow.skill !== 'learn'
  const id = randomUUID()
  turns.push({ id, input, output:'', status:'waiting', events:[], created:Date.now(), until:Date.now()+60000,
    approval:{name:'project_start', nonce:randomUUID(), title:repeat?'مهارت رو با این داده اجرا کنم؟':'مهارت رو بسازم؟',
      details:{ goal:input, files:Object.keys(workflow.files), budget:repeat?'بدون هزینهٔ مدل':'از مدل سرور استفاده می‌کنم.' }},
    project:{kind:'world', world:{ kind:'code', strategy:'selective', skill:repeat?'running':'learning',
      calls:0, checks:0, remembered:false, lanes:[] }},
  })
  return {id}
}
function decide(body) {
  decisions.push(body)
  const last = turns.at(-1)
  if (body.id !== last.id || body.nonce !== last.approval?.nonce || !body.allow) {
    errors.push('Approval missing or mismatched')
    return {}
  }
  const world = last.project.world
  const repeat = world.skill === 'running'
  Object.assign(world,{skill:repeat?'replayed':'ready',method:'direct',checks:3,calls:repeat?0:3,learned:repeat,reusedChecks:repeat})
  Object.assign(last,{status:'done',output:repeat?'نتیجهٔ اجرای دوباره':'نتیجهٔ آزمایشی'})
  delete last.approval
  return {ok:true}
}

try {
  const page = await browser.newPage({offline:true,viewport:{width:1280,height:840}})
  page.setDefaultTimeout(5000)
  page.on('pageerror', e => errors.push(e.message))
  await page.route('**/*', route => {
    const req = route.request()
    const { pathname, searchParams } = new URL(req.url())
    if (pathname === '/') return route.fulfill({body:readFileSync('web/index.html'),contentType:'text/html'})
    if (pathname === '/mark.svg') return route.fulfill({status:204})
    const file = outputFiles.find(f => '/' + basename(f.path) === pathname)
    if (file) return route.fulfill({body:Buffer.from(file.contents),
      contentType: pathname.endsWith('.js') ? 'text/javascript' : pathname.endsWith('.css') ? 'text/css' : 'font/woff2'})
    const body = req.postDataJSON()
    const reply = json => route.fulfill({json})
    switch (req.method() + ' ' + pathname) {
      case 'GET /api/me': return reply(profile)
      case 'GET /api/history': return reply({turns})
      case 'GET /api/playbooks': return reply({items:[]})
      case 'GET /api/learned':
        if (searchParams.get('bot') !== 'assistant') errors.push('Missing bot scope')
        return reply({items:turns.filter(t => t.project?.world.remembered).map(({id,input}) => ({id,input}))})
      case 'POST /api/chat': return reply(propose(body))
      case 'POST /api/decide': return reply(decide(body))
      case 'POST /api/project/remember': {
        saves.push(body)
        const match = turns.find(t=>t.id===body.turn)
        if (!match || match.project.world.skill!=='ready') errors.push('Unexpected source')
        else match.project.world.remembered = body.enabled
        return reply({remembered:body.enabled})
      }
      default: errors.push(pathname); return route.abort()
    }
  })
  await page.goto('https://skills.invalid/')
  const button = name => page.getByRole('button',{name,exact:true})
  const click = name => button(name).click()
  const message = page.getByLabel('متن پیام',{exact:true})
  const file = (name,src) => ({name,mimeType:name.endsWith('.json')?'application/json':'text/javascript',buffer:Buffer.from(src)})
  const openSkills = async () => {
    await click('گزینه‌های پیام')
    await page.locator('.pop').getByText('مهارت‌ها',{exact:true}).click()
  }
  const upload = async (name,src) => {
    await page.getByLabel('فایل دادهٔ مهارت').setInputFiles(file(name,src))
    await page.locator('.worldFiles').getByText(name,{exact:true}).waitFor()
  }
  const approve = async () => {
    const {id,approval} = turns.at(-1)
    assert.equal(decisions.length,chats.length-1)
    await click('شروع کن')
    await page.locator('#t'+id+' .answer').waitFor()
    assert.deepEqual(decisions.at(-1),{id,nonce:approval.nonce,allow:true})
  }

  await page.getByRole('heading',{name:'امروز از کجا شروع کنیم؟'}).waitFor()
  await click('گزینه‌های پیام')
  await click('مقایسهٔ روش‌ها')
  await click('بازبین انتخابی')
  await page.getByLabel('ساخت مهارت اجرایی با فایل input.json').check()
  const picker = page.getByLabel('انتخاب فایل‌های پروژه')
  await picker.setInputFiles(Object.entries(files).slice(0,2).map(([name,src])=>file(name,src)))
  await button('حذف report.test.mjs').waitFor()
  await message.fill(goal)
  await click('ارسال')
  await page.locator('.worldForm [role=alert]').filter({hasText:'input.json'}).waitFor()
  assert.equal(chats.length,0)
  await picker.setInputFiles(file('input.json',files['input.json']))
  await button('حذف input.json').waitFor()
  await click('ارسال')
  await button('شروع کن').waitFor()
  const base = {bot:'assistant', project:'world', careful:false, onServer:false}
  const strategy = {kind:'code',strategy:'selective',quick:false}
  assert.deepEqual(chats,[{...base,input:goal,workflow:{...strategy,skill:'learn',files}}])
  assert.doesNotMatch(await page.locator('.approval').innerText(),/77,77/)
  await approve()
  assert.equal(saves.length,0)
  assert.equal(await button('تکرار با دادهٔ جدید').count(),0)
  await click('ذخیرهٔ مهارت اجرایی')
  await click('تکرار با دادهٔ جدید')
  const source = turns[0].id
  assert.deepEqual(saves,[{turn:source,enabled:true}])
  assert.equal(await message.inputValue(),goal)
  assert.equal(await message.isEditable(),false)
  assert.equal(await page.getByLabel('مثال‌های درست').count(),0)
  await page.getByLabel('فایل دادهٔ مهارت').setInputFiles(file('broken.json','{'))
  await page.locator('.worldForm [role=alert]').waitFor()
  assert.equal(chats.length,1)
  const fresh = '[5,5,8,2]'
  await upload('fresh.json',fresh)
  await click('ارسال')
  await button('شروع کن').waitFor()
  assert.equal(chats.length,2)
  assert.deepEqual(chats[1],{...base,input:goal,workflow:{...strategy,skill:source,files:{'input.json':fresh}}})
  assert.match(await page.locator('.approval').innerText(),/بدون هزینهٔ مدل/)
  await approve()
  assert.equal(await page.locator('#t'+turns[1].id+' .parallelActions').count(),0)

  // Reopen the saved item via the library, then try authoring without code.
  await page.setViewportSize({width:390,height:844})
  await openSkills()
  await page.getByRole('dialog').getByText(goal,{exact:true}).click()
  await button('خروج از مهارت اجرایی').waitFor()
  assert.equal(await message.inputValue(),goal)
  assert.equal(await message.isEditable(),false)
  await click('خروج از مهارت اجرایی')
  await openSkills()
  await click('ساخت مهارت با مثال')
  await message.fill('جمع اعداد یکتا')
  const examples = page.getByLabel('مثال‌های درست')
  await examples.fill('[[[1,1],1]]')
  await upload('rows.json','[17,17,18]')
  await click('ارسال')
  await page.locator('.worldForm [role=alert]').waitFor()
  assert.equal(chats.length,2)
  await examples.fill('[[[1,1],1],[[1,2],3]]')
  await click('ارسال')
  await button('شروع کن').waitFor()
  assert.equal(chats.length,3)
  const {files:generated,...config} = chats[2].workflow
  assert.deepEqual(config,{...strategy,skill:'learn'})
  assert.match(chats[2].input,/جمع اعداد یکتا/)
  assert.match(chats[2].input,/report\(input\)/)
  assert.deepEqual(Object.keys(generated).sort(),['input.json','report.mjs','report.test.mjs'])
  assert.equal(generated['input.json'],'[17,17,18]')
  assert.match(generated['report.mjs'],/export function report\(input\)/)
  assert.match(generated['report.test.mjs'],/\[1,1\]/)
  assert.match(generated['report.test.mjs'],/\[1,2\]/)
  assert.doesNotMatch(generated['report.test.mjs']+chats[2].input,/17,17/)
  await approve()
  assert.equal(await message.inputValue(),'')
  assert.equal(saves.length,1)
  // A normal reply can expose a sixth toolbar action. Its Persian label
  // used to overflow the icon and cover text above and below the toolbar.
  turns.push({id:randomUUID(),input:'صفحه را بررسی کن',output:'**نتیجه**\n\nاین متن باید کامل خوانده شود.',
    status:'done',events:['خواندن صفحه'],created:Date.now()})
  await page.reload()
  const compile=button('ساخت مهارت صفر‌دلاری')
  await compile.waitFor()
  for(const width of [1120,390,320]){
    await page.setViewportSize({width,height:740})
    await compile.focus()
    assert.ok(await compile.evaluate(button=>{
      const bar=button.closest('.tools'),bounds=bar.getBoundingClientRect()
      return document.activeElement===button&&bar.scrollWidth<=bar.clientWidth&&
        [...bar.children].every(child=>{
          const box=child.getBoundingClientRect()
          return box.top>=bounds.top&&box.bottom<=bounds.bottom&&
            child.scrollHeight<=child.clientHeight&&child.scrollWidth<=child.clientWidth
        })
    }), 'Reply actions must fit at width '+width)
  }
  await compile.press('Enter')
  await button('خروج از مهارت اجرایی').waitFor()
  assert.deepEqual(errors,[])
  console.log('Offline skill UI passed. Creation, approval, save, replay with new input, library and example authoring.')
} finally {
  await browser.close()
}
