// node scripts/check-landing-scroll.mjs [chromium|webkit] [--live]
import { chromium, webkit } from 'playwright'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { createApp } from '../api/server.mjs'

const port = 19875
const live = process.argv.includes('--live')
const url = live ? 'https://app.inobot.example' : 'http://127.0.0.1:' + port
const localChrome = join(homedir(), 'Library/Caches/ms-playwright/chromium_headless_shell-1255/chrome-headless-shell-mac-arm64/chrome-headless-shell')
const engines = { chromium, webkit }

async function exercise(browser, width, reducedMotion) {
  const page = await browser.newPage({ viewport: { width, height: 840 }, reducedMotion })
  const errors = []
  page.setDefaultTimeout(live ? 45000 : 7500)
  page.on('pageerror', error => errors.push(error.message))
  page.on('console', message => { if (message.type() === 'error') errors.push(message.text()) })
  page.on('response', r => { if (r.status() >= 400) errors.push([r.status(), r.url()]) })
  await page.route('**/*', route => {
    const req = route.request()
    return req.method() === 'GET' && new URL(req.url()).origin === url ? route.continue() : route.abort()
  })
  await page.goto(url + '/')
  const night = page.locator('#night')
  const steps = night.locator('button[data-night-step]')
  const copy = night.locator('.hm-night-copy')
  await night.waitFor({ state: 'attached' })
  await page.evaluate(() => document.fonts.ready)
  assert.equal(await steps.count(), 3)

  // Keep the system clipboard untouched. Exercise success and a denied write.
  await page.evaluate(() => {
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
      writeText: async text => { window.copiedSample = text }
    } })
  })
  const tools = page.locator('.hm-logotypes button')
  assert.equal(await tools.count(), 5)
  const samples = new Set()
  for (let i=0; i<5; i++) {
    await tools.nth(i).click()
    const sample = page.locator('dialog .hm-prompt')
    const prompt = await sample.locator('p').innerText()
    samples.add(prompt)
    if(i===4) await page.evaluate(() => { delete navigator.clipboard.writeText })
    await sample.locator('button').click()
    if(i===4) await sample.getByText('متن رو انتخاب کن').waitFor()
    else {
      await sample.getByText('کپی شد').waitFor()
      assert.equal(await page.evaluate(() => window.copiedSample), prompt)
    }
    await page.keyboard.press('Escape')
    await sample.waitFor({state:'detached'})
  }
  assert.equal(samples.size, 5)

  // The landing scrolls in its own element. Let the scroll handler and layout paint.
  async function scrollTo(id, topFraction) {
    await page.evaluate(async ({ id, topFraction }) => {
      const root = document.querySelector('.hm-page')
      const y = document.getElementById(id).getBoundingClientRect().top
      root.scrollBy({ top: y - root.clientHeight * topFraction, behavior: 'instant' })
      for (let i = 0; i < 3; i++) await new Promise(resolve => requestAnimationFrame(resolve))
    }, { id, topFraction })
  }
  async function selected(step) {
    await night.locator('[data-night-step="' + step + '"][aria-pressed="true"]').waitFor()
    assert.equal(await night.locator('[data-night-step][aria-pressed="true"]').count(), 1)
  }
  async function layout() {
    const clipped = await page.evaluate(() => Array.from(document.querySelectorAll(
      '.hm-page, #night .hm-bound, .hm-night-copy, #night [data-night-step], #downloads'
    )).filter(el => el.scrollWidth > el.clientWidth + 1).map(el => el.className || el.id))
    assert.deepEqual(clipped, [], 'horizontal overflow at ' + width)
  }
  const reduced = reducedMotion === 'reduce'
  const mobile = width <= 760
  const plane = page.locator('#capabilities svg.hm-trail:visible g.hm-plane').first()
  // Measure within the SVG so ordinary page translation cannot pass this assertion.
  const position = () => plane.evaluate(el => {
    const { e, f } = el.getCTM()
    return [e, f]
  })
  await scrollTo('capabilities', 0.72)
  const [x, y] = await position()
  await scrollTo('capabilities', -0.5)
  const [x2, y2] = await position()
  if (reduced) assert.ok(Math.hypot(x2 - x, y2 - y) < 1, 'plane moved with reduced motion')
  else assert.ok(mobile ? y2 - y > 20 : x - x2 > 20, 'expected vertical mobile or RTL desktop flight')

  await scrollTo('night', 0.85)
  const initial = await night.locator('[data-night-step][aria-pressed="true"]').getAttribute('data-night-step')
  if (!reduced) await selected(0)
  await scrollTo('night', 0.32)
  await selected(reduced ? initial : 1)
  await night.locator('.hm-camp img').evaluate(img => img.decode())
  await scrollTo('night', 0)
  await selected(reduced ? initial : 2)
  const chapters = new Set()
  for (const step of [1, 0, 2]) {
    const button = night.locator('button[data-night-step="' + step + '"]')
    if (step === 2) await button.press('Enter')
    else await button.click()
    await selected(step)
    const text = (await copy.innerText()).trim()
    assert.ok(text, 'missing night chapter')
    chapters.add(text)
    await layout()
  }
  assert.equal(chapters.size, 3, 'each chapter should have different content')
  await page.locator('.hm-hero a[href="#downloads"]').click()
  await page.waitForFunction(() => location.hash === '#downloads' &&
    Math.abs(document.getElementById('downloads').getBoundingClientRect().top) < 3)
  await page.locator('#downloads a[download]').first().waitFor()
  assert.deepEqual(errors, [])
  await page.close()
  console.log(browser.browserType().name(), width, reducedMotion, 'passed')
}

const requested = process.argv.slice(2).filter(arg => arg !== '--live')
const dir = live ? null : await mkdtemp(join(tmpdir(), 'landing-scroll-'))
const app = live ? null : createApp({ DATA_DIR: dir, MAX_USERS: '3', BASE_URL: url })
try {
  if (app) {
    app.store.reserveSeats()
    app.server.listen(port, '127.0.0.1')
    await once(app.server, 'listening')
  }
  for (const name of requested.length ? requested : Object.keys(engines)) {
    const executablePath = process.env.CHROME_BIN || (existsSync(localChrome) ? localChrome : undefined)
    const browser = await engines[name].launch(name === 'chromium' ? { executablePath } : {})
    try {
      for (const width of [1360, 390]) {
        await exercise(browser, width, 'no-preference')
        await exercise(browser, width, 'reduce')
      }
    } finally { await browser.close() }
  }
} finally {
  app?.server.close()
  app?.store.db.close()
  if (dir) await rm(dir, { recursive: true, force: true })
}
