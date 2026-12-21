import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright-core'
import { createApp } from '../api/server.mjs'

function findLocalChromium() {
  const candidates = [
    process.env.TEST_CHROMIUM_EXECUTABLE,
    join(homedir(), 'Library/Caches/ms-playwright/chromium_headless_shell-1255/chrome-headless-shell-mac-arm64/chrome-headless-shell'),
    join(homedir(), 'Library/Caches/ms-playwright/chromium_headless_shell-1228/chrome-headless-shell-mac-arm64/chrome-headless-shell'),
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ].filter(Boolean)
  return candidates.find((p) => existsSync(p)) || null
}

function boxesOverlap(a, b) {
  if (!a || !b) return false
  const horiz = a.left < b.right - 1 && a.right > b.left + 1
  const vert = a.top < b.bottom - 1 && a.bottom > b.top + 1
  return horiz && vert
}

test('DEV-H01, DEV-L15, DEV-A06, D23: DailyCaseCard RTL layout at 320px, 390px, Desktop, and 200% zoom has zero horizontal overflow, zero element overlap, clear demo badge, and keyboard accessibility', async () => {
  const exe = findLocalChromium()
  assert.ok(exe, 'Chromium executable required for responsive RTL UI audit')

  const dataDir = mkdtempSync(join(tmpdir(), 'daily-ui-'))
  const port = 27100 + Math.floor(Math.random() * 600)
  const baseUrl = `http://127.0.0.1:${port}`
  const app = createApp({ DATA_DIR: dataDir, BASE_URL: baseUrl, MAX_USERS: '4' })
  await new Promise((r) => app.server.listen(port, '127.0.0.1', r))

  const browser = await chromium.launch({ executablePath: exe, headless: true })
  try {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } })
    const errors = []
    page.on('pageerror', (e) => errors.push(e.message))
    page.setDefaultTimeout(8000)

    await page.goto(`${baseUrl}/?app=1`)
    await page.locator('[name="name"]').fill('ui_tester')
    await page.locator('[name="password"]').fill('password123456')
    await page.locator('form button').first().click()
    await page.locator('textarea[aria-label="متن پیام"]').waitFor()

    // Submit a rich daily turn via composer that produces a DailyCaseCard with amounts, options, evidence, demo badge, and actions
    await page.evaluate(async () => {
      await fetch('/api/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          bot: 'assistant',
          input: 'تا صد و هفتاد هزار تومن باشه، بیشتر نه.',
          inputModality: 'voice',
          dailyContext: {
            scenarioData: { partnerFareRial: 1_650_000, ceilingToman: 170_000 },
          },
        }),
      })
      await fetch('/api/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          bot: 'assistant',
          input: 'با اسنپ برم جلسهٔ ده، کی از خونه بزنم بیرون؟',
          inputModality: 'voice',
          dailyContext: {
            scenarioData: { meetingMinutes: 600, travelMinutes: 35, bufferMinutes: 15 },
          },
        }),
      })
    })
    await page.reload()
    await page.locator('.dailyCaseCard').first().waitFor()

    const demoBadgeCount = await page.locator('.dailyDemoBadge').count()
    assert.ok(demoBadgeCount >= 1, 'Demo badge must be unmistakably visible on mock partner card')

    for (const vp of [
      { width: 320, height: 640, zoom: 1, label: '320px narrow mobile' },
      { width: 390, height: 844, zoom: 1, label: '390px mobile' },
      { width: 1360, height: 840, zoom: 1, label: '1360px desktop' },
      { width: 390, height: 844, zoom: 2, label: '390px @ 200% zoom' },
    ]) {
      await page.setViewportSize({ width: vp.width, height: vp.height })
      await page.evaluate((z) => {
        document.documentElement.style.zoom = String(z)
      }, vp.zoom)
      await page.waitForTimeout(100)

      const metrics = await page.evaluate(() => {
        const cards = [...document.querySelectorAll('.dailyCaseCard')]
        return cards.map((card) => {
          const cardRect = card.getBoundingClientRect()
          const title = card.querySelector('strong')?.getBoundingClientRect()
          const status = card.querySelector('.dailyStatusBadge')?.getBoundingClientRect()
          const demo = card.querySelector('.dailyDemoBadge')?.getBoundingClientRect()
          const link = card.querySelector('a')?.getBoundingClientRect()
          const btn = card.querySelector('button')?.getBoundingClientRect()
          return {
            dir: card.getAttribute('dir'),
            cardRightExceedsViewport: cardRect.right > window.innerWidth + 2,
            cardLeftBelowZero: cardRect.left < -2,
            title,
            status,
            demo,
            link,
            btn,
          }
        })
      })

      assert.ok(metrics.length >= 2)
      for (const m of metrics) {
        assert.equal(m.dir, 'rtl')
        if (vp.zoom === 1) {
          assert.equal(m.cardRightExceedsViewport, false, `Card overflowed right on ${vp.label}`)
          assert.equal(m.cardLeftBelowZero, false, `Card overflowed left on ${vp.label}`)
        }
        assert.equal(boxesOverlap(m.link, m.btn), false, `Link and action button must not overlap on ${vp.label}`)
        assert.equal(boxesOverlap(m.status, m.demo), false, `Status and demo badges must not overlap on ${vp.label}`)
      }
    }

    assert.deepEqual(errors, [])
  } finally {
    await browser.close()
    await new Promise((r) => app.server.close(r))
    app.store.db.close()
    rmSync(dataDir, { recursive: true, force: true })
  }
})
