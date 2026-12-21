// Real Playwright Chromium Browser, RTL, Responsive Overflow, Keyboard, Blank-Page, Console & Visual Regression Verifier (T087 · FR16, FR19 · A13, A27).
//
// Invariants (contracts/verification.md §آزمون متناسب نوع کار & tasks.md T087):
//   1. Launches a REAL headless Chromium browser via Playwright, visits the target URL or local HTTP server
//      across responsive viewports (`320x640` mobile & `1440x900` desktop), and saves real PNG screenshots.
//   2. Explicitly detects and reports intentional or accidental UI regressions:
//        - `consoleErrors` / `pageErrors` (`console.error` or uncaught JS exceptions)
//        - `horizontalOverflowPx` (`documentElement.scrollWidth - clientWidth > 0` on `320px` mobile!)
//        - `blankPage` (empty visible text & zero interactive elements)
//        - `rtlCompliant` (checks computed `direction === 'rtl'` when `expectRtl === true`)
//        - `brokenButtons` (primary CTA missing, disabled, zero-sized, or click throwing an error)
//        - `keyboardAccessible` (`Tab` reaches interactive focusable element)
//        - `visualChangedFromBaseline` (compares SHA-256 / byte diff against baseline PNG buffer!)

import { chromium } from 'playwright'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { createHash } from 'node:crypto'

function resolveHeadlessChromiumExecutable() {
  if (process.env.CHROME_BIN && existsSync(process.env.CHROME_BIN)) {
    return process.env.CHROME_BIN
  }
  const macArmCache = join(
    homedir(),
    'Library/Caches/ms-playwright/chromium_headless_shell-1255/chrome-headless-shell-mac-arm64/chrome-headless-shell',
  )
  if (existsSync(macArmCache)) return macArmCache
  return undefined
}

function sha256Hex(buf) {
  return createHash('sha256').update(buf).digest('hex')
}

export async function verifyUiWithRealBrowser({
  url,
  expectRtl = true,
  primaryButtonSelector = null, // e.g., '#submitBtn' or 'button.primary'
  clickPrimaryButton = false,
  viewports = [
    { name: 'mobile_320', width: 320, height: 640 },
    { name: 'desktop_1440', width: 1440, height: 900 },
  ],
  screenshotDir = null,
  baselineScreenshotDigests = {}, // { mobile_320: '<sha256>', ... }
}) {
  const executablePath = resolveHeadlessChromiumExecutable()
  const browser = await chromium.launch({
    headless: true,
    ...(executablePath ? { executablePath } : {}),
  })

  if (screenshotDir) {
    mkdirSync(resolve(screenshotDir), { recursive: true, mode: 0o700 })
  }

  const viewportReports = []
  const allIssues = []

  try {
    for (const vp of viewports) {
      const context = await browser.newContext({
        viewport: { width: vp.width, height: vp.height },
      })
      const page = await context.newPage()
      const consoleErrors = []
      const pageErrors = []

      page.on('console', msg => {
        if (msg.type() === 'error') consoleErrors.push(msg.text())
      })
      page.on('pageerror', err => {
        pageErrors.push(String(err?.message || err))
      })

      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 15_000 })

      const metrics = await page.evaluate(expectRtlFlag => {
        const docEl = document.documentElement
        const body = document.body
        const computedDir = body ? getComputedStyle(body).direction : getComputedStyle(docEl).direction
        const overflowPx = Math.max(0, docEl.scrollWidth - docEl.clientWidth)
        const visibleTextLen = (body?.innerText || '').trim().length
        const controlsCount = document.querySelectorAll('button, a[href], input, select, textarea').length
        return {
          computedDir,
          rtlOk: expectRtlFlag ? computedDir === 'rtl' : true,
          overflowPx,
          blankPage: visibleTextLen === 0 && controlsCount === 0,
          visibleTextLen,
          controlsCount,
        }
      }, expectRtl)

      // Keyboard accessibility probe (`Tab` moves focus to an interactive element):
      await page.keyboard.press('Tab')
      const focusedTag = await page.evaluate(() => document.activeElement?.tagName?.toLowerCase() || 'body')
      const keyboardAccessible = metrics.controlsCount === 0 ? false : focusedTag !== 'body' && focusedTag !== 'html'

      // Primary button check (detect missing, disabled, 0x0 invisible, or click-induced JS error):
      let buttonBroken = false
      let buttonIssue = null
      if (primaryButtonSelector) {
        const loc = page.locator(primaryButtonSelector).first()
        const count = await loc.count()
        if (count === 0) {
          buttonBroken = true
          buttonIssue = 'button_not_found'
        } else {
          const disabled = await loc.isDisabled()
          const box = await loc.boundingBox()
          if (disabled) {
            buttonBroken = true
            buttonIssue = 'button_disabled'
          } else if (!box || box.width < 4 || box.height < 4) {
            buttonBroken = true
            buttonIssue = 'button_zero_bounds'
          } else if (clickPrimaryButton) {
            const errsBefore = consoleErrors.length + pageErrors.length
            await loc.click({ timeout: 3000 })
            await page.waitForTimeout(40)
            const errsAfter = consoleErrors.length + pageErrors.length
            if (errsAfter > errsBefore) {
              buttonBroken = true
              buttonIssue = 'button_click_triggered_error'
            }
          }
        }
      }

      const pngBuf = await page.screenshot({ fullPage: true, type: 'png' })
      const screenshotSha256 = sha256Hex(pngBuf)
      let screenshotPath = null
      if (screenshotDir) {
        screenshotPath = join(resolve(screenshotDir), `${vp.name}.png`)
        writeFileSync(screenshotPath, pngBuf)
      }

      const baselineDigest = baselineScreenshotDigests[vp.name] || null
      const visualRegressionDetected = Boolean(baselineDigest && baselineDigest !== screenshotSha256)

      if (metrics.blankPage) allIssues.push(`${vp.name}:blank_page`)
      if (!metrics.rtlOk) allIssues.push(`${vp.name}:rtl_missing`)
      if (metrics.overflowPx > 0) allIssues.push(`${vp.name}:horizontal_overflow_${metrics.overflowPx}px`)
      if (!keyboardAccessible) allIssues.push(`${vp.name}:keyboard_focus_failed`)
      if (buttonBroken) allIssues.push(`${vp.name}:${buttonIssue}`)
      if (consoleErrors.length > 0) allIssues.push(`${vp.name}:console_error`)
      if (pageErrors.length > 0) allIssues.push(`${vp.name}:uncaught_pageerror`)
      if (visualRegressionDetected) allIssues.push(`${vp.name}:visual_regression`)

      viewportReports.push({
        viewport: vp.name,
        width: vp.width,
        height: vp.height,
        blankPage: metrics.blankPage,
        computedDir: metrics.computedDir,
        rtlOk: metrics.rtlOk,
        overflowPx: metrics.overflowPx,
        keyboardAccessible,
        focusedTag,
        buttonBroken,
        buttonIssue,
        consoleErrors,
        pageErrors,
        screenshotPath,
        screenshotSha256,
        screenshotBytes: pngBuf.length,
        visualRegressionDetected,
      })

      await context.close()
    }
  } finally {
    await browser.close()
  }

  return {
    passed: allIssues.length === 0,
    issues: allIssues,
    viewports: viewportReports,
  }
}
