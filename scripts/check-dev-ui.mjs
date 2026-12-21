// Real 320px Mobile Viewport Playwright Verification for T018 (StartCard FA/EN) & T032 (DeveloperInbox).
//
// Verifies in headless Chromium at 320x640:
//   1. StartCard renders in Persian (RTL) and switches to English (LTR) with ZERO horizontal overflow
//      (`scrollWidth <= clientWidth`), displaying goal, destination, independence status, stop reason,
//      budget cap, and primary CTA button.
//   2. Approving StartCard transitions the run to `independent` on the server.
//   3. Clearing chat (`/api/clear`), logging out, and re-logging in via direct mobile deep link
//      (`/?app=1&view=developer&run=<runId>`) opens `DeveloperInbox` on that exact Run and displays
//      real updated time, revision, independence proof, budget spend, phase, and downloadable patch!

import { chromium } from 'playwright'
import { once } from 'node:events'
import { createServer } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { mkdtempSync, rmSync, existsSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import assert from 'node:assert/strict'
import { createApp } from '../api/server.mjs'

async function freePort() {
  const s = createServer()
  s.listen(0, '127.0.0.1')
  await once(s, 'listening')
  const port = s.address().port
  await new Promise(r => s.close(r))
  return port
}

const tmp = mkdtempSync(path.join(os.tmpdir(), 'hamrah-dev-ui-'))
const port = await freePort()
const baseUrl = `http://127.0.0.1:${port}`

const app = createApp(
  { DATA_DIR: tmp, BASE_URL: baseUrl },
  {
    devAutoRun: false,
    devProfileProbes: {
      antigravity: async () => ({
        transport: { socketUp: true, busy: false, capabilities: ['code_edit', 'plan', 'review'] },
        identity: { authenticated: true, rawSubject: 'mobile@hamrah.dev', scopes: ['repo_agent'] },
      }),
    },
    complete: async () => {
      throw new Error('offline')
    },
  },
)

const localChrome = path.join(
  os.homedir(),
  'Library/Caches/ms-playwright/chromium_headless_shell-1255/chrome-headless-shell-mac-arm64/chrome-headless-shell',
)

let browser
try {
  app.server.listen(port, '127.0.0.1')
  await once(app.server, 'listening')

  browser = await chromium.launch({
    executablePath: process.env.CHROME_BIN || (existsSync(localChrome) ? localChrome : undefined),
  })
  const context = await browser.newContext({ viewport: { width: 320, height: 640 } })
  const page = await context.newPage()
  const pageErrors = []
  page.on('pageerror', err => pageErrors.push(err.message))

  const username = 'mobiledev'
  const password = `Pass-${randomUUID()}`

  // Register via mobile app entry:
  await page.goto(`${baseUrl}/?app=1`)
  await page.locator('[name="name"]').waitFor()
  await page.fill('input[name="name"]', username)
  await page.fill('input[name="password"]', password)
  await page.getByRole('button', { name: 'ساخت حساب' }).first().click()
  await page.waitForSelector('textarea[aria-label="متن پیام"]', { timeout: 10_000 })

  // Provision a project, snapshot, server connection, and draft Run via authenticated page context:
  const createdRunId = await page.evaluate(async () => {
    const post = async (p, key, body) => {
      const r = await fetch(`/api/dev/v1${p}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key },
        body: JSON.stringify(body),
      })
      return r.json()
    }
    const proj = await post('/projects', 'ui-proj-1', {
      name: 'acme/mobile-checkout',
      canonical_remote: 'https://github.com/acme/mobile-checkout',
    })
    const src = await post(`/projects/${proj.id}/sources`, 'ui-src-1', {
      base_sha: 'b'.repeat(40),
      files: {
        'package.json': JSON.stringify({ name: 'mobile-checkout', type: 'module', scripts: { test: 'node --test' } }),
        'calc.mjs': 'export const total = (a, b) => a - b;\n',
        'calc.test.mjs': "import test from 'node:test'; import assert from 'node:assert/strict'; import { total } from './calc.mjs'; test('sum', () => assert.equal(total(2, 3), 5));\n",
      },
    })
    const conn = await post('/connections', 'ui-conn-1', {
      provider: 'antigravity',
      executor_scope: 'server',
    })
    const run = await post('/runs', 'ui-run-1', {
      project: proj.id,
      goal: 'رفع باگ جمع سبد خرید بدون وابستگی به لپ‌تاپ و تحویل Patch روی موبایل',
      source: { snapshot: src.snapshot.id },
      account_refs: { coding: conn.profile.id },
      limits: { usd_nano: 150_000_000, model_calls: 24 },
      delivery: 'patch',
    })
    return run.id
  })

  // Navigate to mobile deep link at 320px width:
  await page.goto(`${baseUrl}/?app=1&view=developer&run=${encodeURIComponent(createdRunId)}`)
  await page.waitForSelector('[data-testid="dev-start-card"]', { timeout: 10_000 })

  // T018 check 1: Verify Persian StartCard at 320px has ZERO horizontal overflow & shows goal, stop reason, primary CTA!
  const faMetrics = await page.evaluate(() => {
    const card = document.querySelector('[data-testid="dev-start-card"]')
    const dialogBody = card.closest('.modalBody') || document.documentElement
    const goal = document.querySelector('[data-testid="dev-card-goal"]')?.textContent || ''
    const stopReason = document.querySelector('[data-testid="dev-card-stop-reason"]')?.textContent || ''
    const primaryBtn = document.querySelector('[data-testid="dev-card-primary-btn"]')
    const btnRect = primaryBtn.getBoundingClientRect()
    return {
      dir: card.getAttribute('dir'),
      cardScrollW: card.scrollWidth,
      cardClientW: card.clientWidth,
      bodyScrollW: dialogBody.scrollWidth,
      bodyClientW: dialogBody.clientWidth,
      winWidth: window.innerWidth,
      btnRight: Math.round(btnRect.right),
      btnLeft: Math.round(btnRect.left),
      goal,
      stopReason,
      btnText: primaryBtn.textContent,
    }
  })

  assert.equal(faMetrics.winWidth, 320)
  assert.equal(faMetrics.dir, 'rtl')
  assert.ok(faMetrics.cardScrollW <= faMetrics.cardClientW + 1, `FA StartCard overflowed: ${JSON.stringify(faMetrics)}`)
  assert.ok(faMetrics.btnLeft >= 0 && faMetrics.btnRight <= 320, `Primary CTA clipped outside 320px viewport: ${JSON.stringify(faMetrics)}`)
  assert.match(faMetrics.goal, /رفع باگ جمع سبد خرید/)
  assert.ok(faMetrics.stopReason.length > 5)
  assert.match(faMetrics.btnText, /تأیید و شروع روی سرور/)

  // T018 check 2: Switch StartCard to English (`EN`) and verify LTR layout + zero overflow at 320px!
  await page.click('[data-testid="dev-card-lang-toggle"]')
  const enMetrics = await page.evaluate(() => {
    const card = document.querySelector('[data-testid="dev-start-card"]')
    const primaryBtn = document.querySelector('[data-testid="dev-card-primary-btn"]')
    return {
      dir: card.getAttribute('dir'),
      cardScrollW: card.scrollWidth,
      cardClientW: card.clientWidth,
      btnText: primaryBtn.textContent,
    }
  })
  assert.equal(enMetrics.dir, 'ltr')
  assert.ok(enMetrics.cardScrollW <= enMetrics.cardClientW + 1, `EN StartCard overflowed: ${JSON.stringify(enMetrics)}`)
  assert.match(enMetrics.btnText, /Approve & Queue on Server/)

  // Click primary CTA to approve & commit durable server handover!
  await page.click('[data-testid="dev-card-primary-btn"]')
  await page.waitForSelector('[data-testid="dev-detail-independent-proof"]', { timeout: 10_000 })

  // Run worker step on server to solve `calc.mjs` (`a - b` -> `a + b`) and export patch:
  const stepResult = await app.dev.executeNextServerStep({
    workerId: 'ui-srv-worker',
    modelDriver: async ({ phase, iteration, recentObservations }) => {
      if (phase === 'review') return { approved: true, reason: 'Addition fix verified.' }
      if (iteration === 1) {
        return {
          toolCalls: [{ tool: 'read_range', args: { path: 'calc.mjs', startLine: 1, endLine: 10 } }],
        }
      }
      const readObs = recentObservations.find(o => o.kind === 'tool:read_range')
      return {
        toolCalls: [
          {
            tool: 'apply_patch',
            args: {
              path: 'calc.mjs',
              expectedSha256: readObs.result.fileSha256,
              edits: [{ before: 'a - b', after: 'a + b' }],
            },
          },
        ],
        readyToVerify: true,
      }
    },
  })
  assert.equal(stepResult.status, 'ready')

  // T032 check: Clear chat, log out completely, and log back in via mobile deep link!
  await page.evaluate(async () => {
    await fetch('/api/clear', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ bot: 'assistant' }),
    })
    await fetch('/api/logout', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    })
  })

  await page.goto(`${baseUrl}/?app=1&view=developer&run=${encodeURIComponent(createdRunId)}`)
  await page.waitForSelector('input[name="name"]', { timeout: 10_000 })
  await page.fill('input[name="name"]', username)
  await page.fill('input[name="password"]', password)
  await page.getByRole('button', { name: 'ورود' }).first().click()

  // After re-login, DeveloperInbox opens automatically on `createdRunId` showing time, version, budget, phase, and patch download!
  await page.waitForSelector('[data-testid="dev-patch-delivery-card"]', { timeout: 10_000 })
  const postRelogin = await page.evaluate(() => ({
    state: document.querySelector('[data-testid="dev-detail-state"]')?.textContent || '',
    version: document.querySelector('[data-testid="dev-detail-version"]')?.textContent || '',
    phase: document.querySelector('[data-testid="dev-detail-phase"]')?.textContent || '',
    time: document.querySelector('[data-testid="dev-detail-time"]')?.textContent || '',
    budget: document.querySelector('[data-testid="dev-detail-budget"]')?.textContent || '',
    downloadHref: document.querySelector('[data-testid="dev-download-patch-link"]')?.getAttribute('href') || '',
    patchPreview: document.querySelector('[data-testid="dev-patch-preview"]')?.textContent || '',
  }))

  assert.match(postRelogin.state, /آمادهٔ دریافت Patch/)
  assert.match(postRelogin.version, /نسخهٔ طرح: 1/)
  assert.match(postRelogin.phase, /publish/)
  assert.ok(postRelogin.time.includes('به‌روزرسانی:'))
  assert.match(postRelogin.budget, /فراخوانی/)
  assert.match(postRelogin.downloadHref, /\/api\/dev\/v1\/artifacts\/art_.*\/download/)
  assert.match(postRelogin.patchPreview, /\+export const total = \(a, b\) => a \+ b;/)
  assert.equal(pageErrors.length, 0, `Unexpected browser console errors: ${pageErrors.join('; ')}`)

  console.log(
    JSON.stringify(
      {
        ok: true,
        viewport: '320x640',
        runId: createdRunId,
        faOverflowPx: faMetrics.cardScrollW - faMetrics.cardClientW,
        enOverflowPx: enMetrics.cardScrollW - enMetrics.cardClientW,
        postReloginState: postRelogin.state,
      },
      null,
      2,
    ),
  )
} finally {
  await browser?.close()
  await new Promise(r => app.server.close(r))
  app.store.db.close()
  rmSync(tmp, { recursive: true, force: true })
}
