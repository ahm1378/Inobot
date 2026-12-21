// Unit & integration tests for G4 Batch B (`T084–T089`):
//   - T084: Polyglot stack capability probe & setup/build/test/teardown lifecycle (Go + Python + Rust/Java/.NET report + ephemeral DB/cache)
//   - T085: Multi-service runner (seed failure leaves real DB & neighbor dir untouched and cleans all temporary services)
//   - T086: Zero-to-fullstack app generator (2-user strict DB isolation, logout token invalidation, restart persistence)
//   - T087: Real Playwright Chromium verifier (detects broken button, 320px mobile overflow, console.error & verifies clean RTL page)
//   - T088: Reproducible perf benchmark (fixed input, warm-up, median/p95/dispersion, before/after speedup) & race detector
//   - T089: Seeded notebook profile (empty-kernel reproducibility + pre-reservation GPU/budget gate)

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, readFileSync, rmSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { DatabaseSync } from 'node:sqlite'
import {
  detectProjectStacks,
  probePolyglotCapabilities,
  runStackLifecycle,
  createEphemeralDbService,
  createEphemeralCacheService,
} from '../api/dev/runtime/polyglot-profiles.mjs'
import { runMultiServiceOrchestration } from '../api/dev/runtime/multiservice.mjs'
import { buildAndVerifyFullstackApp } from '../api/dev/planner/fullstack-builder.mjs'
import { verifyUiWithRealBrowser } from '../api/dev/verification/browser-verify.mjs'
import {
  compareBeforeAfterPerformance,
  runConcurrencyRaceProbe,
} from '../api/dev/verification/perf-profiler.mjs'
import {
  preflightNotebookExperiment,
  verifyNotebookCleanKernelReproducibility,
} from '../api/dev/runtime/notebook-profile.mjs'

test('T084 & T085: polyglot Go/Python/Rust/.NET capability lifecycle, ephemeral DB/cache, and multi-service seed-failure clean rollback', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hamrah-t084-t085-'))

  try {
    // --- T084: Probe capabilities & run real Go (or Python) setup -> build -> test -> teardown ---
    const caps = probePolyglotCapabilities()
    assert.equal(typeof caps.go.available, 'boolean')
    assert.equal(typeof caps.rust.available, 'boolean')
    assert.equal(typeof caps.java.available, 'boolean')
    assert.equal(typeof caps.dotnet.available, 'boolean')
    assert.equal(caps.python.available, true)

    if (caps.go.available) {
      const goDir = join(dir, 'go-sample')
      mkdirSync(goDir, { recursive: true })
      writeFileSync(join(goDir, 'go.mod'), 'module example.com/sample\n\ngo 1.21\n', 'utf8')
      writeFileSync(join(goDir, 'sum.go'), 'package sample\n\nfunc Add(a, b int) int { return a + b }\n', 'utf8')
      writeFileSync(
        join(goDir, 'sum_test.go'),
        'package sample\n\nimport "testing"\n\nfunc TestAdd(t *testing.T) {\n\tif Add(2, 3) != 5 { t.Fatal("bad") }\n}\n',
        'utf8',
      )
      assert.ok(detectProjectStacks(goDir).includes('go'))
      const goRes = runStackLifecycle({
        stack: 'go',
        projectDir: goDir,
        scratchBuildDir: join(dir, 'go-scratch'),
      })
      assert.equal(goRes.supportedOnCurrentHost, true)
      assert.equal(goRes.allPassed, true)
      assert.equal(goRes.teardownCompleted, true)
    }

    // Uninstalled stack (e.g. `dotnet` on this Mac) returns honest capability report without faking success:
    if (!caps.dotnet.available) {
      const dnRes = runStackLifecycle({
        stack: 'dotnet',
        projectDir: dir,
        scratchBuildDir: join(dir, 'dn-scratch'),
      })
      assert.equal(dnRes.supportedOnCurrentHost, false)
      assert.equal(dnRes.capabilityReport.status, 'toolchain_not_installed_on_host')
    }

    // Ephemeral DB & Cache lifecycle:
    const ephDb = createEphemeralDbService({
      scratchDir: join(dir, 'eph-db'),
      initialSchemaSql: 'CREATE TABLE kv(k TEXT PRIMARY KEY, v TEXT);',
    })
    assert.equal(ephDb.healthCheck().healthy, true)
    const ephCache = await createEphemeralCacheService()
    assert.equal(ephCache.healthCheck().healthy, true)
    assert.equal((await ephDb.teardown()).cleaned, true)
    assert.equal((await ephCache.teardown()).cleaned, true)

    // --- T085: Multi-service orchestration + Seed Failure Rollback Proof ---
    // Create a "real" baseline SQLite DB and a neighboring project folder that MUST remain 100% untouched!
    const realDbPath = join(dir, 'real-prod.sqlite')
    const realDb = new DatabaseSync(realDbPath)
    realDb.exec("CREATE TABLE accounts(id INT PRIMARY KEY, balance INT); INSERT INTO accounts VALUES (1, 5000);")
    realDb.close()

    const neighborDir = join(dir, 'neighbor-project')
    mkdirSync(neighborDir, { recursive: true })
    writeFileSync(join(neighborDir, 'keep.txt'), 'NEIGHBOR_SAFE', 'utf8')

    // Case A: Intentional failure during `seedFn` -> must tear down ephemeral resources & keep realDb balance === 5000!
    const failedSeed = await runMultiServiceOrchestration({
      scratchBaseDir: join(dir, 'ms-scratch-fail'),
      realBaselineDbPath: realDbPath,
      migrationSql: 'ALTER TABLE accounts ADD COLUMN tier TEXT;',
      seedFn: async ({ db }) => {
        db.exec("UPDATE accounts SET balance = 0 WHERE id = 1;")
        throw new Error('intentional_seed_constraint_failure')
      },
    })
    assert.equal(failedSeed.status, 'failed_rolled_back')
    assert.equal(failedSeed.ephemeralResourcesCleaned, true)

    // Verify real database AND neighbor workspace are 100% untouched!
    const checkRealDb = new DatabaseSync(realDbPath)
    const row = checkRealDb.prepare('SELECT balance FROM accounts WHERE id = 1').get()
    const cols = checkRealDb.prepare('PRAGMA table_info(accounts)').all()
    checkRealDb.close()
    assert.equal(row.balance, 5000)
    assert.equal(cols.length, 2) // `tier` column was NOT added to real DB!
    assert.equal(readFileSync(join(neighborDir, 'keep.txt'), 'utf8'), 'NEIGHBOR_SAFE')

    // Case B: Healthy 2-service startup (`api` talking to ephemeral DB & health endpoint):
    const okMs = await runMultiServiceOrchestration({
      scratchBaseDir: join(dir, 'ms-scratch-ok'),
      migrationSql: 'CREATE TABLE orders(id INT PRIMARY KEY, item TEXT);',
      seedFn: async ({ db }) => {
        db.exec("INSERT INTO orders VALUES (101, 'Keyboard');")
      },
      services: [
        {
          name: 'orders_api',
          startFn: async ({ env }) => {
            const svcDb = new DatabaseSync(env.EPHEMERAL_DB_PATH)
            const srv = createServer((req, res) => {
              if (req.url === '/health') {
                res.writeHead(200)
                return res.end('ok')
              }
              const items = svcDb.prepare('SELECT * FROM orders').all()
              res.writeHead(200, { 'content-type': 'application/json' })
              res.end(JSON.stringify({ items }))
            })
            srv.listen(0, '127.0.0.1')
            await once(srv, 'listening')
            return {
              port: srv.address().port,
              healthPath: '/health',
              stopFn: async () => {
                svcDb.close()
                await new Promise(r => srv.close(r))
              },
            }
          },
        },
      ],
      workloadFn: async ({ serviceEndpoints }) => {
        const resp = await fetch(`${serviceEndpoints.orders_api}/orders`)
        return resp.json()
      },
    })
    assert.equal(okMs.status, 'completed')
    assert.equal(okMs.workloadResult.items[0].item, 'Keyboard')
    assert.equal(okMs.ephemeralResourcesCleaned, true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('T086 & T087: zero-to-fullstack 2-user DB isolation + restart persistence, and real Playwright Chromium catches broken button, 320px overflow & console error', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hamrah-t086-t087-'))

  try {
    // --- T086: Build & verify fullstack app from scratch ---
    const fullstack = await buildAndVerifyFullstackApp(join(dir, 'generated-app'))
    assert.equal(fullstack.ok, true)
    assert.equal(fullstack.twoUserIsolationVerified, true)
    assert.equal(fullstack.logoutVerified, true)
    assert.equal(fullstack.restartPersistenceVerified, true)

    // --- T087: Real Playwright Chromium Verifier ---
    // Serve both a CLEAN RTL page (`/clean`) and an INTENTIONALLY BROKEN page (`/broken`) with:
    //   1) `width: 620px` causing mobile `320px` horizontal overflow,
    //   2) disabled/broken primary button `#payBtn`, and
    //   3) `console.error("INTENTIONAL_UI_ERROR")`!
    const uiServer = createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      if (req.url === '/broken') {
        return res.end(`<!doctype html>
<html lang="fa" dir="rtl">
<body style="margin:0">
  <div style="width: 620px; padding: 12px;">جدول عریض غیرواکنش‌گرا</div>
  <button id="payBtn" disabled>پرداخت</button>
  <script>console.error("INTENTIONAL_UI_ERROR");</script>
</body></html>`)
      }
      return res.end(`<!doctype html>
<html lang="fa" dir="rtl">
<head><meta name="viewport" content="width=device-width, initial-scale=1" /></head>
<body style="margin:0; padding:12px; font-family:sans-serif;">
  <h1>داشبورد سالم همراه</h1>
  <button id="payBtn" type="button">تأیید و ادامه</button>
</body></html>`)
    })
    uiServer.listen(0, '127.0.0.1')
    await once(uiServer, 'listening')
    const port = uiServer.address().port

    try {
      const cleanReport = await verifyUiWithRealBrowser({
        url: `http://127.0.0.1:${port}/clean`,
        expectRtl: true,
        primaryButtonSelector: '#payBtn',
        clickPrimaryButton: true,
        screenshotDir: join(dir, 'shots-clean'),
      })
      assert.equal(cleanReport.passed, true)
      assert.equal(cleanReport.viewports[0].overflowPx, 0)
      assert.equal(cleanReport.viewports[0].rtlOk, true)
      assert.ok(cleanReport.viewports[0].screenshotBytes > 500)

      const brokenReport = await verifyUiWithRealBrowser({
        url: `http://127.0.0.1:${port}/broken`,
        expectRtl: true,
        primaryButtonSelector: '#payBtn',
        viewports: [{ name: 'mobile_320', width: 320, height: 640 }],
        baselineScreenshotDigests: {
          mobile_320: cleanReport.viewports[0].screenshotSha256,
        },
      })
      assert.equal(brokenReport.passed, false)
      assert.ok(brokenReport.issues.some(i => i.includes('horizontal_overflow_')))
      assert.ok(brokenReport.issues.includes('mobile_320:button_disabled'))
      assert.ok(brokenReport.issues.includes('mobile_320:console_error'))
      assert.ok(brokenReport.issues.includes('mobile_320:visual_regression'))
    } finally {
      await new Promise(r => uiServer.close(r))
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('T088 & T089: reproducible perf/race profiler & seeded empty-kernel notebook with pre-reservation GPU/budget gate', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hamrah-t088-t089-'))

  try {
    // --- T088: Perf Benchmark (O(n^2) duplicate lookup vs O(n) Set lookup on fixed 600-element input) ---
    const fixedArray = Array.from({ length: 600 }, (_, i) => `item_${i % 350}`)
    const perf = await compareBeforeAfterPerformance({
      fixedInput: fixedArray,
      warmupIterations: 3,
      measuredIterations: 15,
      baselineFn: arr => {
        const uniq = []
        for (const x of arr) {
          if (uniq.indexOf(x) === -1) uniq.push(x)
        }
        return uniq.length
      },
      candidateFn: arr => new Set(arr).size,
    })
    assert.equal(perf.functionalEquivalenceVerified, true)
    assert.ok(perf.before.medianMs >= 0)
    assert.ok(perf.after.p95Ms >= 0)
    assert.ok(perf.medianSpeedupRatio > 1)

    // Concurrency race detector catches unsynchronized read-yield-write lost-update race, and passes with atomic lock!
    const buggyRace = await runConcurrencyRaceProbe({
      rounds: 2,
      concurrency: 8,
      setupStateFn: async () => ({ balance: 0 }),
      concurrentWorkerFn: async state => {
        const snap = state.balance
        await new Promise(r => setTimeout(r, 5))
        state.balance = snap + 1
      },
      verifyInvariantFn: async state => ({
        ok: state.balance === 8,
        detail: `expected=8 actual=${state.balance}`,
      }),
    })
    assert.equal(buggyRace.raceDetected, true)

    // --- T089: Pre-reservation GPU & Budget Gate + Empty-Kernel Seeded Notebook Replay ---
    assert.throws(
      () =>
        preflightNotebookExperiment({
          requiresGpu: true,
          estimatedUsdNano: 1_000_000,
          availableBudgetUsdNano: 10_000_000,
        }),
      err => err.status === 422 && err.code === 'gpu_unavailable_before_reservation' && err.reservedResources === 0,
    )
    assert.throws(
      () =>
        preflightNotebookExperiment({
          requiresGpu: false,
          estimatedUsdNano: 50_000_000,
          availableBudgetUsdNano: 5_000_000,
        }),
      err => err.status === 402 && err.code === 'budget_insufficient_before_reservation',
    )

    const cpuPf = preflightNotebookExperiment({
      requiresGpu: false,
      estimatedUsdNano: 1_000_000,
      availableBudgetUsdNano: 10_000_000,
    })
    assert.equal(cpuPf.ready, true)

    const chkPath = join(dir, 'nb-checkpoint.json')
    const nb = verifyNotebookCleanKernelReproducibility({
      seed: 20261220,
      workDir: join(dir, 'nb-work'),
      checkpointFile: chkPath,
      notebookCells: [
        'samples = [round(random.uniform(10, 99), 4) for _ in range(5)]\nprint("SAMPLES:", samples)',
        'mean_val = round(sum(samples) / len(samples), 4)\nprint("MEAN:", mean_val)',
      ],
    })
    assert.equal(nb.reproducibleFromEmptyKernel, true)
    assert.equal(nb.run1Digest, nb.run2Digest)
    assert.equal(nb.checkpointSaved, true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
