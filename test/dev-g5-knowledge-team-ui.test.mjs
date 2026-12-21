// Unit & integration tests for G5 Batch B (`T107–T113`):
//   - T107: Scoped project knowledge graph (personal vs enterprise domain isolation + deleted provenance purge)
//   - T108 & T109: Verified recipe extraction (hidden test + negative input, lockfile/schema drift -> reverification, zero inherited grants, measured-only time/USD savings)
//   - T110 & T111: Team RBAC (system admin without membership blocked; reviewer cannot publish on owner's behalf; sanitized diff share revoked on member exit; ownership transfer never transfers personal accounts)
//   - T112: IDE deep-link, checkout commands & Mobile<->Desktop single-controller continuity
//   - T113: Real Playwright headless Chromium slow-mobile test with 20 history runs + 4 active runs, search, filter, shareable summary & scroll restoration

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir, homedir } from 'node:os'
import { createServer } from 'node:net'
import { once } from 'node:events'
import { randomUUID } from 'node:crypto'
import { chromium } from 'playwright'
import { openStore } from '../api/store.mjs'
import { createApp } from '../api/server.mjs'
import { createPolicyEngine } from '../api/dev/policy/acl.mjs'
import { createRunStore } from '../api/dev/runs/schema.mjs'
import { createConnectionProfiles } from '../api/dev/connections/profiles.mjs'
import { createProjectKnowledgeGraph } from '../api/dev/knowledge/graph.mjs'
import { createVerifiedRecipeManager } from '../api/dev/knowledge/recipes.mjs'
import { createTeamAccessManager } from '../api/dev/policy/team.mjs'
import { createTeamSharingAndTransferManager } from '../api/dev/policy/sharing.mjs'
import {
  buildIdeAndCheckoutDescriptors,
  createContinuityAndControllerBridge,
} from '../api/dev/http/ide-bridge.mjs'

async function freePort() {
  const s = createServer()
  s.listen(0, '127.0.0.1')
  await once(s, 'listening')
  const port = s.address().port
  await new Promise(r => s.close(r))
  return port
}

test('T107, T108, T109: knowledge graph isolates personal vs enterprise domains & purges deleted sources; recipes enforce hidden test, lockfile/schema drift, zero inherited grants & measured-only savings', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hamrah-t107-t109-'))
  const store = openStore(dir)

  try {
    // --- T107: Knowledge Graph Domain Isolation & Deleted Source Purge ---
    const kg = createProjectKnowledgeGraph(store)
    kg.upsertFact({
      actorUid: 'u_ali',
      domainScope: 'personal',
      projectId: 'prj_hobby',
      relation: 'coding_preference',
      subjectEntity: 'formatter',
      objectEntity: 'tabs_width_4_personal',
      provenanceSourceId: 'note:personal_pref_1',
    })
    kg.upsertFact({
      actorUid: 'u_ali',
      domainScope: 'enterprise_org',
      projectId: 'prj_corp_bank',
      relation: 'requires_sdk_version',
      subjectEntity: 'node',
      objectEntity: '24.x',
      provenanceSourceId: 'file:corp_nvmrc@sha1',
    })
    kg.upsertFact({
      actorUid: 'u_ali',
      domainScope: 'enterprise_org',
      projectId: 'prj_corp_bank',
      relation: 'project_uses_service',
      subjectEntity: 'payments',
      objectEntity: 'deprecated_legacy_gateway',
      provenanceSourceId: 'doc:old_adr_04',
    })

    // Enterprise retrieval MUST NEVER contain personal preference `tabs_width_4_personal`:
    const corpFacts1 = kg.queryFacts({
      actorUid: 'u_ali',
      domainScope: 'enterprise_org',
      projectId: 'prj_corp_bank',
    })
    assert.equal(corpFacts1.length, 2)
    assert.ok(!corpFacts1.some(f => f.objectEntity.includes('personal')))

    // Delete `doc:old_adr_04` -> immediately disappears from retrieval!
    kg.deleteProvenanceSource('u_ali', 'doc:old_adr_04')
    const corpFacts2 = kg.queryFacts({
      actorUid: 'u_ali',
      domainScope: 'enterprise_org',
      projectId: 'prj_corp_bank',
    })
    assert.equal(corpFacts2.length, 1)
    assert.equal(corpFacts2[0].objectEntity, '24.x')

    // --- T108 & T109: Verified Recipes + Drift Re-verification + Measured-Only Savings ---
    const recipes = createVerifiedRecipeManager(store)
    const executeScriptFn = async ({ input }) => {
      if (!Array.isArray(input?.rows)) throw new Error('invalid_rows')
      return input.rows.reduce((sum, r) => sum + Number(r.netAmount || 0), 0)
    }

    const rcp = await recipes.extractAndVerifyRecipe({
      actorUid: 'u_ali',
      projectId: 'prj_corp_bank',
      slug: 'sum-net-settlements',
      titleFa: 'تجمیع خالص تسویه‌ها',
      scriptSource: 'rows.reduce((s, r) => s + r.netAmount, 0)',
      lockfileContent: 'lockfileVersion: 3\npkgs: v1.0.0\n',
      samplePrimaryInput: { rows: [{ netAmount: 100 }, { netAmount: 250 }] },
      hiddenSecondInput: { rows: [{ netAmount: 40 }, { netAmount: 60 }] },
      expectedHiddenOutputPredicate: out => out === 100,
      malformedErrorInput: { rows: null },
      requiredScopes: ['read_workspace', 'export_report'],
      measuredBaselineDurationMs: 14_200,
      measuredBaselineUsdNano: 4_800_000,
      executeScriptFn,
    })
    assert.equal(rcp.version, 1)

    // 1. Old permissions are NOT inherited (`liveGrantedScopes` missing `export_report` -> 403!):
    await assert.rejects(
      () =>
        recipes.replayVerifiedRecipe({
          actorUid: 'u_ali',
          recipeId: rcp.id,
          liveLockfileContent: 'lockfileVersion: 3\npkgs: v1.0.0\n',
          newInput: { rows: [{ netAmount: 500 }, { netAmount: 700 }] },
          liveGrantedScopes: ['read_workspace'], // missing `export_report`!
          executeScriptFn,
        }),
      err => err.status === 403 && err.code === 'recipe_fresh_grant_required',
    )

    // 2. Valid replay on new data with fresh grants -> $0 cost & exact measured time/USD savings!
    const replayOk = await recipes.replayVerifiedRecipe({
      actorUid: 'u_ali',
      recipeId: rcp.id,
      liveLockfileContent: 'lockfileVersion: 3\npkgs: v1.0.0\n',
      newInput: { rows: [{ netAmount: 500 }, { netAmount: 700 }] },
      liveGrantedScopes: ['read_workspace', 'export_report'],
      measuredReplayUsdNano: 0,
      executeScriptFn,
    })
    assert.equal(replayOk.executedAutomatically, true)
    assert.equal(replayOk.output, 1200)
    assert.equal(replayOk.telemetry.basis, 'measured_comparison')
    assert.equal(replayOk.telemetry.savedUsdNano, 4_800_000)
    assert.ok(replayOk.telemetry.savedDurationMs > 10_000)

    const stats = recipes.getRecipeSavingsStats('u_ali', rcp.id)
    assert.equal(stats.savingsBasis, 'measured_only')
    assert.equal(stats.totalSavedUsdNano, 4_800_000)

    // 3. Input schema change OR lockfile change -> triggers `reverification_required`!
    const driftRes = await recipes.replayVerifiedRecipe({
      actorUid: 'u_ali',
      recipeId: rcp.id,
      liveLockfileContent: 'lockfileVersion: 3\npkgs: v2.0.0-upgraded\n',
      newInput: { rows: [{ grossAmount: 500 }] },
      liveGrantedScopes: ['read_workspace', 'export_report'],
      executeScriptFn,
    })
    assert.equal(driftRes.executedAutomatically, false)
    assert.equal(driftRes.status, 'reverification_required')
    assert.ok(driftRes.driftReasons.includes('lockfile_changed'))
    assert.ok(driftRes.driftReasons.includes('input_structure_changed'))
  } finally {
    store.db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('T110, T111, T112: team RBAC blocks uninvited system admin & reviewer publish, revokes departing member share links without transferring personal accounts, and enforces single-controller continuity', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hamrah-t110-t112-'))
  const store = openStore(dir)

  try {
    for (const id of ['u_sysadmin', 'u_projowner', 'u_reviewer', 'u_writer']) {
      store.run('INSERT INTO accounts(id, name) VALUES (?, ?)', id, id)
    }
    store.put('u_sysadmin', 'admin', true)

    const policy = createPolicyEngine(store)
    const runStore = createRunStore(store, { policy })
    const profiles = createConnectionProfiles(store, { policy })
    const team = createTeamAccessManager(store, { policy })
    const sharing = createTeamSharingAndTransferManager(store, { policy })

    const proj = runStore.ensureProject({ ownerId: 'u_projowner', name: 'fintech-core' })
    const runObj = runStore.createRun({
      ownerId: 'u_projowner',
      projectId: proj.id,
      goal: 'Upgrade settlement engine',
    })

    // Owner registers a personal Antigravity account & sets it as project default:
    const ownerPersonalProfile = profiles.registerProfile({
      ownerId: 'u_projowner',
      provider: 'antigravity',
      profileLabel: 'Owner Personal AGY',
      rawSubject: 'projowner@personal.dev',
      executorScope: 'server',
    })
    profiles.setProjectDefaults('u_projowner', {
      projectId: proj.id,
      codingAccountId: ownerPersonalProfile.id,
    })

    // --- T110: System Admin WITHOUT project membership CANNOT see project code (404)! ---
    assert.throws(
      () =>
        team.authorizeCodeRead({
          actorUid: 'u_sysadmin',
          projectId: proj.id,
          projectOwnerId: 'u_projowner',
        }),
      err => err.status === 404,
    )

    // Invite `u_reviewer` as `reviewer` and `u_writer` as `writer`:
    team.inviteOrUpdateMember({
      actorUid: 'u_projowner',
      projectId: proj.id,
      projectOwnerId: 'u_projowner',
      targetUid: 'u_reviewer',
      role: 'reviewer',
    })
    team.inviteOrUpdateMember({
      actorUid: 'u_projowner',
      projectId: proj.id,
      projectOwnerId: 'u_projowner',
      targetUid: 'u_writer',
      role: 'writer',
    })

    assert.equal(
      team.authorizeReviewDecision({
        actorUid: 'u_reviewer',
        projectId: proj.id,
        projectOwnerId: 'u_projowner',
      }).allowed,
      true,
    )

    // Reviewer CANNOT approve production release OR publish using project owner's personal account (403)!
    assert.throws(
      () =>
        team.authorizeReleaseApproval({
          actorUid: 'u_reviewer',
          projectId: proj.id,
          projectOwnerId: 'u_projowner',
          publishingAccountOwnerId: 'u_projowner',
          environment: 'production',
        }),
      err => err.status === 403,
    )

    // --- T111: Sanitized Diff Share, Member Exit Revocation & Ownership Transfer without Personal Account Transfer ---
    const share = sharing.createHelpShareLink({
      actorUid: 'u_projowner',
      projectId: proj.id,
      projectOwnerId: 'u_projowner',
      runId: runObj.id,
      recipientUid: 'u_reviewer',
      rawDiffText: '+ const key = "sk-or-SUPERSECRETKEY123456789";\n+ const x = 1;',
    })
    assert.ok(!share.sanitizedDiff.includes('SUPERSECRETKEY123456789'))
    assert.match(share.sanitizedDiff, /\[REDACTED_SECRET\]/)

    const readBeforeExit = sharing.readSharedDiffByToken({
      actorUid: 'u_reviewer',
      shareToken: share.shareToken,
      projectOwnerId: 'u_projowner',
    })
    assert.equal(readBeforeExit.runId, runObj.id)

    // Departing member (`u_reviewer`) is removed -> share token immediately invalidated (410)!
    const removed = sharing.removeMemberAndRevokeAccess({
      actorUid: 'u_projowner',
      projectId: proj.id,
      projectOwnerId: 'u_projowner',
      departingUid: 'u_reviewer',
    })
    assert.equal(removed.invalidatedShareLinksCount, 1)
    assert.throws(
      () =>
        sharing.readSharedDiffByToken({
          actorUid: 'u_reviewer',
          shareToken: share.shareToken,
          projectOwnerId: 'u_projowner',
        }),
      err => err.status === 410,
    )

    // Transfer project ownership from `u_projowner` to `u_writer` -> 0 personal accounts transferred!
    const transferred = sharing.transferProjectOwnership({
      currentOwnerUid: 'u_projowner',
      projectId: proj.id,
      newOwnerUid: 'u_writer',
    })
    assert.equal(transferred.personalAccountsTransferredCount, 0)
    assert.equal(transferred.formerOwnerPersonalDefaultsCleared, true)
    // Successor (`u_writer`) CANNOT read or use `u_projowner`'s personal profile:
    assert.equal(profiles.listProfiles('u_writer').length, 0)
    assert.throws(
      () =>
        policy.authorize(policy.userPrincipal('u_writer'), 'account:use', {
          kind: 'account',
          id: ownerPersonalProfile.id,
          ownerId: 'u_projowner',
        }),
      err => err.status === 404,
    )

    // --- T112: IDE Deep-Link + Mobile <-> Desktop Continuity without Concurrent Control ---
    const ideDesc = buildIdeAndCheckoutDescriptors({
      ideKind: 'vscode',
      localWorkspacePath: '/Users/ali/Projects/fintech-core',
      runId: runObj.id,
      pinnedCommitSha: 'abcdef1234567890',
      focusFile: 'src/settle.mjs',
      focusLine: 48,
    })
    assert.match(ideDesc.ideDeepLink, /^vscode:\/\/file\/Users\/ali\/Projects\/fintech-core\/src\/settle\.mjs:48:1$/)

    const bridge = createContinuityAndControllerBridge(store)
    const mobCtrl = bridge.acquireOrInitControl({
      actorUid: 'u_projowner',
      runId: runObj.id,
      pinnedCommitSha: 'abcdef1234567890',
      surface: 'mobile',
      sessionId: 'sess_iphone_1',
      focusFile: 'src/settle.mjs',
      focusLine: 48,
      scrollOffset: 310,
    })
    assert.equal(mobCtrl.controllerEpoch, 1)

    // Simultaneous desktop mutation WITHOUT handoff MUST fail with 409 `concurrent_controller_conflict`!
    assert.throws(
      () =>
        bridge.acquireOrInitControl({
          actorUid: 'u_projowner',
          runId: runObj.id,
          pinnedCommitSha: 'abcdef1234567890',
          surface: 'desktop_web',
          sessionId: 'sess_mac_desktop',
        }),
      err => err.status === 409 && err.code === 'concurrent_controller_conflict',
    )

    // Explicit handoff from mobile to desktop restores exact run, commit, file, line & scroll, and fences old mobile session!
    const deskCtrl = bridge.handoffControl({
      actorUid: 'u_projowner',
      runId: runObj.id,
      fromSessionId: 'sess_iphone_1',
      toSurface: 'desktop_web',
      toSessionId: 'sess_mac_desktop',
    })
    assert.equal(deskCtrl.pinnedCommitSha, 'abcdef1234567890')
    assert.equal(deskCtrl.focusFile, 'src/settle.mjs')
    assert.equal(deskCtrl.focusLine, 48)
    assert.equal(deskCtrl.scrollOffset, 310)
    assert.equal(deskCtrl.controllerEpoch, 2)

    assert.throws(
      () =>
        bridge.executeControlledAction({
          actorUid: 'u_projowner',
          runId: runObj.id,
          sessionId: 'sess_iphone_1',
          expectedEpoch: 1,
        }),
      err => err.status === 409 && err.code === 'concurrent_controller_conflict',
    )
  } finally {
    store.db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('T113: real Playwright headless Chromium slow-mobile inbox renders 20 history + 4 active runs, filters/searches, shares summary & restores scroll', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'hamrah-t113-ui-'))
  const port = await freePort()
  const baseUrl = `http://127.0.0.1:${port}`
  const app = createApp(
    { DATA_DIR: tmp, BASE_URL: baseUrl },
    {
      devAutoRun: false,
      complete: async () => {
        throw new Error('offline')
      },
    },
  )
  const localChrome = join(
    homedir(),
    'Library/Caches/ms-playwright/chromium_headless_shell-1255/chrome-headless-shell-mac-arm64/chrome-headless-shell',
  )

  let browser
  try {
    app.server.listen(port, '127.0.0.1')
    await once(app.server, 'listening')

    browser = await chromium.launch({
      headless: true,
      executablePath: process.env.CHROME_BIN || (existsSync(localChrome) ? localChrome : undefined),
    })
    const context = await browser.newContext({ viewport: { width: 320, height: 640 } })
    const page = await context.newPage()

    // Register user:
    await page.goto(`${baseUrl}/?app=1`)
    await page.locator('[name="name"]').waitFor()
    await page.fill('input[name="name"]', 'scaleuser')
    await page.fill('input[name="password"]', `Pass-${randomUUID()}`)
    await page.getByRole('button', { name: 'ساخت حساب' }).first().click()
    await page.waitForSelector('textarea[aria-label="متن پیام"]', { timeout: 10_000 })

    // Seed 20 completed history runs + 4 active runs directly in SQLite for this authenticated user:
    const uid = app.store.get("SELECT id FROM accounts WHERE name = 'scaleuser'").id
    const runStore = createRunStore(app.store)
    const proj = runStore.ensureProject({ ownerId: uid, name: 'scale-monorepo' })

    const historyIds = []
    for (let i = 1; i <= 20; i++) {
      const r = runStore.createRun({
        ownerId: uid,
        projectId: proj.id,
        goal: `کار تاریخچه شماره ${i} — بهینه‌سازی ماژول گزارش`,
        state: 'completed',
        phase: 'publish',
        outcome: 'passed',
        priority: 120,
      })
      historyIds.push(r.id)
    }
    for (let i = 1; i <= 4; i++) {
      runStore.createRun({
        ownerId: uid,
        projectId: proj.id,
        goal: `کار فعال شماره ${i} — رفع باگ فوری پرداخت`,
        state: i % 2 === 0 ? 'running' : 'queued',
        phase: 'work',
        priority: i === 1 ? 20 : 100,
      })
    }

    // Throttle `/api/dev/v1/runs*` responses by 180ms to simulate a slow mobile connection!
    await page.route('**/api/dev/v1/runs**', async route => {
      await new Promise(r => setTimeout(r, 180))
      await route.continue()
    })

    await page.goto(`${baseUrl}/?app=1&view=developer`)
    await page.waitForSelector('[data-testid="dev-runs-scroll-list"]', { timeout: 10_000 })
    await page.waitForSelector(`[data-testid="dev-run-card-${historyIds[15]}"]`, { timeout: 10_000 })

    // Verify all 24 cards (4 active + 20 history) rendered with 0px horizontal overflow on 320px screen:
    const cardCount = await page.locator('[data-testid^="dev-run-card-"]').count()
    assert.equal(cardCount, 24)
    const overflowPx = await page.evaluate(
      () => Math.max(0, document.documentElement.scrollWidth - document.documentElement.clientWidth),
    )
    assert.equal(overflowPx, 0)

    // Scroll down inside `dev-runs-scroll-list` to reach deep history card #16, click it, generate share summary, then go back!
    const scrolledTo = await page.evaluate(() => {
      const el = document.querySelector('[data-testid="dev-runs-scroll-list"]')
      el.scrollTop = 320
      return el.scrollTop
    })
    assert.ok(scrolledTo >= 200)

    await page.locator(`[data-testid="dev-run-card-${historyIds[15]}"]`).click()
    await page.waitForSelector('[data-testid="dev-run-detail"]', { timeout: 10_000 })
    await page.locator('[data-testid="dev-share-summary-btn"]').click()
    const summaryTxt = await page.locator('[data-testid="dev-share-summary-box"]').innerText()
    assert.match(summaryTxt, /scale-monorepo/)

    // Click back to list and verify scroll position was restored!
    await page.locator('[data-testid="dev-back-to-list"]').click()
    await page.waitForSelector('[data-testid="dev-runs-scroll-list"]', { timeout: 10_000 })
    await page.waitForTimeout(120)
    const restoredScrollTop = await page.evaluate(
      () => document.querySelector('[data-testid="dev-runs-scroll-list"]').scrollTop,
    )
    assert.ok(restoredScrollTop >= 200, `Expected restored scrollTop >= 200, got ${restoredScrollTop}`)

    // Verify search filter narrows 24 cards down to matching query:
    await page.fill('[data-testid="dev-search-input"]', 'تاریخچه شماره 19')
    await page.waitForTimeout(80)
    const filteredCount = await page.locator('[data-testid^="dev-run-card-"]').count()
    assert.equal(filteredCount, 1)
  } finally {
    await browser?.close()
    await new Promise(r => app.server.close(r))
    app.store.db.close()
    rmSync(tmp, { recursive: true, force: true })
  }
})
