// Unit & integration tests for G3 Batch C (`T067–T074`):
//   - T067: Codex adapter (authorized API/local-CLI only, cost settlement, unauthorized scrape rejection, no cross-user access)
//   - T068: Claude adapter (commercial API vs local CLI license separation, expiry & transparent alternatives, non-sharing)
//   - T069: Unified Antigravity router (Mac `personal` + Mac `work` + `server` profile 3-way distinct routing & subjects)
//   - T070: Unfamiliar tool discovery (CLI --help / OpenAPI / MCP / browser + approval gate for install/permissions + secret-free env)
//   - T071: Live PTY session (2 viewers without re-execution, browser detach survival, single-writer lock, secret input redaction, process-group kill)
//   - T072: Private browser/desktop takeover (total model vision & keystroke blackout until manual completion)
//   - T073: Hybrid milestones (server build completes while Mac is off, signing waits with exact partial-readiness message, signs on Mac reconnect)
//   - T074: GitLab & enterprise Git connector (private clone, ref pin, CI status, protected branch block, Draft MR & patch-only fallback)

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, rmSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { execFileSync } from 'node:child_process'
import { openStore } from '../api/store.mjs'
import { createRunStore } from '../api/dev/runs/schema.mjs'
import { createRunEventEngine } from '../api/dev/runs/events.mjs'
import { createUsageLedger } from '../api/dev/usage/ledger.mjs'
import { createConnectionProfiles } from '../api/dev/connections/profiles.mjs'
import { createServerAntigravityAdapter } from '../api/dev/connections/agy-adapter.mjs'
import { createRunnerRegistry } from '../devices/runner/protocol.mjs'
import { createCodexAdapter } from '../api/dev/connections/codex-adapter.mjs'
import { createClaudeAdapter } from '../api/dev/connections/claude-adapter.mjs'
import { createUnifiedAntigravityRouter } from '../api/dev/connections/unified-antigravity.mjs'
import { createToolDiscoveryRegistry } from '../api/dev/planner/tool-discovery.mjs'
import { createLivePtyManager } from '../api/dev/runtime/live-pty.mjs'
import { createPrivateTakeoverManager } from '../api/dev/runtime/takeover-session.mjs'
import { createHybridMilestoneCoordinator } from '../api/dev/runtime/hybrid-milestones.mjs'
import { createEnterpriseGitConnector } from '../api/dev/git/gitlab-enterprise.mjs'

test('T067 & T068: Codex & Claude adapters enforce official license boundaries, record usage, reject scraping & prevent cross-user sharing', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hamrah-t067-t068-'))
  const store = openStore(dir)
  let clock = 1_700_000_000_000

  try {
    const runStore = createRunStore(store)
    const usageLedger = createUsageLedger(store, { now: () => clock })
    const profiles = createConnectionProfiles(store, { now: () => clock })
    const runnerRegistry = createRunnerRegistry(store, { now: () => clock })

    const runObj = runStore.createRun({ ownerId: 'u_alice', goal: 'Fix payment retry bug' })

    // --- T067: Codex ---
    const codex = createCodexAdapter(store, {
      profiles,
      runnerRegistry,
      usageLedger,
      now: () => clock,
      transportFn: async ({ authMode, prompt }) => ({
        patch: 'diff --git a/pay.js b/pay.js\n',
        text: `Codex (${authMode}) solved: ${prompt}`,
        tokensIn: 450,
        tokensOut: 180,
        usdNano: 1_350_000,
      }),
    })

    // Unauthorized cookie/reverse-proxy method MUST be rejected with 403:
    assert.throws(
      () =>
        codex.registerCodexProfile({
          ownerId: 'u_alice',
          authMode: 'cookie_scrape',
          rawSubject: 'alice@example.com',
        }),
      err => err.status === 403 && err.code === 'unauthorized_codex_auth_method',
    )

    // Local CLI cannot be hosted on shared server:
    assert.throws(
      () =>
        codex.registerCodexProfile({
          ownerId: 'u_alice',
          authMode: 'official_local_cli',
          executorScope: 'server',
          rawSubject: 'alice@example.com',
        }),
      err => err.status === 403 && err.code === 'local_cli_cannot_run_on_server',
    )

    // Valid official API key records output & cost in ledger:
    const cdxProf = codex.registerCodexProfile({
      ownerId: 'u_alice',
      authMode: 'official_api_key',
      executorScope: 'server',
      rawSubject: 'alice-codex@example.com',
    })
    await profiles.probeProfile('u_alice', cdxProf.id)
    const cdxOut = await codex.invoke('u_alice', cdxProf.id, {
      runId: runObj.id,
      prompt: 'Add exponential backoff',
    })
    assert.equal(cdxOut.usdNano, 1_350_000)
    assert.match(cdxOut.patch, /diff --git/)

    // Cross-user access denied:
    await assert.rejects(
      () => codex.invoke('u_bob', cdxProf.id, { runId: runObj.id, prompt: 'steal' }),
      err => err.status === 403,
    )

    // --- T068: Claude ---
    // Give Alice an OpenRouter backup profile so alternative suggestions include ONLY Alice's own ready profiles:
    const aliceAlt = profiles.registerProfile({
      ownerId: 'u_alice',
      provider: 'openrouter',
      profileLabel: 'OpenRouter Alice',
      executorScope: 'server',
      rawSubject: 'alice-or@example.com',
    })
    await profiles.probeProfile('u_alice', aliceAlt.id)

    const bobSecretProfile = profiles.registerProfile({
      ownerId: 'u_bob',
      provider: 'openrouter',
      profileLabel: 'Bob Private Profile',
      executorScope: 'server',
      rawSubject: 'bob-or@example.com',
    })
    await profiles.probeProfile('u_bob', bobSecretProfile.id)

    const claude = createClaudeAdapter(store, {
      profiles,
      usageLedger,
      now: () => clock,
      transportFn: async ({ credentialKind }) => ({
        text: `Claude (${credentialKind}) ok`,
        usdNano: 2_100_000,
      }),
    })

    // Unlicensed web cookie rejected with transparent alternatives (only Alice's own alternatives, NEVER Bob's!):
    assert.throws(
      () =>
        claude.registerClaudeProfile({
          ownerId: 'u_alice',
          credentialKind: 'unlicensed_web_cookie',
          rawSubject: 'alice@claude',
        }),
      err => {
        assert.equal(err.status, 403)
        assert.equal(err.code, 'claude_unlicensed_credential')
        assert.ok(err.authorizedAlternatives.some(a => a.profileId === aliceAlt.id))
        assert.ok(!err.authorizedAlternatives.some(a => a.profileId === bobSecretProfile.id))
        return true
      },
    )

    // Local Claude CLI rejected on server:
    assert.throws(
      () =>
        claude.registerClaudeProfile({
          ownerId: 'u_alice',
          credentialKind: 'claude_code_local_cli',
          executorScope: 'server',
          rawSubject: 'alice-local@claude',
        }),
      err => err.status === 403 && err.code === 'claude_local_cli_not_licensed_for_server',
    )

    // Expired Claude API profile gives transparent re-login + own alternatives:
    const cldProf = claude.registerClaudeProfile({
      ownerId: 'u_alice',
      credentialKind: 'anthropic_api_key',
      executorScope: 'server',
      rawSubject: 'alice-api@claude',
      expiresAt: clock + 10_000,
    })
    await profiles.probeProfile('u_alice', cldProf.id)
    const okClaude = await claude.invoke('u_alice', cldProf.id, { runId: runObj.id, prompt: 'Review PR' })
    assert.equal(okClaude.usdNano, 2_100_000)

    clock += 20_000 // expire credential!
    await assert.rejects(
      () => claude.invoke('u_alice', cldProf.id, { runId: runObj.id, prompt: 'Review PR again' }),
      err =>
        err.status === 409 &&
        err.code === 'claude_credential_expired' &&
        err.reloginRequired === true &&
        err.authorizedAlternatives.some(a => a.profileId === aliceAlt.id),
    )
  } finally {
    store.db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('T069: Unified Antigravity routes Mac personal, Mac work, and Server 3rd profile to distinct isolated destinations', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hamrah-t069-'))
  const store = openStore(dir)

  try {
    const profiles = createConnectionProfiles(store)
    const runnerRegistry = createRunnerRegistry(store)
    const code = runnerRegistry.issuePairingCode('u_sara', { locality: 'macos_personal' })
    const mac = runnerRegistry.pairRunner({
      code: code.code,
      name: 'Sara MacBook',
      platform: 'darwin',
      protocolVersion: 3,
      publicIdentity: 'ed25519:saramac',
      capabilities: ['git', 'posix_shell'],
    })

    const receivedCalls = []
    const serverAgy = createServerAntigravityAdapter(store, {
      profiles,
      profilesRootDir: join(dir, 'server-agy-homes'),
      rpcTransport: async ({ profileId, isolatedHome, opaqueSubject, payload }) => {
        receivedCalls.push({ target: 'server', profileId, isolatedHome, opaqueSubject, prompt: payload.prompt })
        return { text: 'SERVER_AGY_OK', tokensIn: 10, tokensOut: 20 }
      },
    })

    const unified = createUnifiedAntigravityRouter(store, {
      profiles,
      serverAgyAdapter: serverAgy,
      runnerRegistry,
      localDeviceTransport: async ({ deviceId, agyAccountName, opaqueSubject, prompt }) => {
        receivedCalls.push({ target: 'mac', deviceId, agyAccountName, opaqueSubject, prompt })
        return { text: `MAC_${agyAccountName}_OK` }
      },
    })

    const pPersonal = unified.registerAntigravityEndpoint({
      ownerId: 'u_sara',
      profileLabel: 'Mac Personal',
      agyAccountName: 'sara-personal',
      rawSubject: 'person@example.org',
      locality: 'paired_device',
      deviceId: mac.runnerId,
      runnerToken: mac.runnerToken,
    })
    const pWork = unified.registerAntigravityEndpoint({
      ownerId: 'u_sara',
      profileLabel: 'Mac Work',
      agyAccountName: 'sara-corp',
      rawSubject: 'sara@corp.example.com',
      locality: 'paired_device',
      deviceId: mac.runnerId,
      runnerToken: mac.runnerToken,
    })
    const pServer = unified.registerAntigravityEndpoint({
      ownerId: 'u_sara',
      profileLabel: 'Server Dedicated',
      rawSubject: 'sara.bot@inobot.example',
      locality: 'server',
    })

    await profiles.probeProfile('u_sara', pPersonal.id)
    await profiles.probeProfile('u_sara', pWork.id)
    await profiles.probeProfile('u_sara', pServer.id)

    // Three completely distinct subjects:
    assert.notEqual(pPersonal.opaqueSubject, pWork.opaqueSubject)
    assert.notEqual(pWork.opaqueSubject, pServer.opaqueSubject)

    // Mac profile CANNOT be used when `requireServerIndependence = true`:
    await assert.rejects(
      () =>
        unified.dispatchPrompt('u_sara', {
          profileId: pPersonal.id,
          prompt: 'Overnight task',
          requireServerIndependence: true,
        }),
      err => err.status === 409 && err.code === 'local_agy_cannot_run_offline',
    )

    // Dispatch to all 3 profiles and verify each hit its exact right destination & subject!
    const r1 = await unified.dispatchPrompt('u_sara', { profileId: pPersonal.id, prompt: 'msg-personal' })
    const r2 = await unified.dispatchPrompt('u_sara', { profileId: pWork.id, prompt: 'msg-work' })
    const r3 = await unified.dispatchPrompt('u_sara', {
      profileId: pServer.id,
      prompt: 'msg-server',
      requireServerIndependence: true,
    })

    assert.equal(r1.agyAccountName, 'sara-personal')
    assert.equal(r2.agyAccountName, 'sara-corp')
    assert.equal(r3.routedTo, 'server')
    assert.equal(receivedCalls.length, 3)
    assert.equal(receivedCalls[0].agyAccountName, 'sara-personal')
    assert.equal(receivedCalls[1].agyAccountName, 'sara-corp')
    assert.equal(receivedCalls[2].target, 'server')
  } finally {
    store.db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('T070: unfamiliar tool discovery parses docs, gates install/permission behind user approval & strips secrets', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hamrah-t070-'))
  const store = openStore(dir)
  process.env.SYNTHETIC_HOST_SECRET = 'DO_NOT_LEAK_TO_TOOL'

  try {
    const discovery = createToolDiscoveryRegistry(store)

    // 1. Read-only already-installed CLI tool with 0 extra permissions -> ready immediately, secret-free env:
    const cliTool = discovery.discoverFromDocumentation({
      actorUid: 'u_dev',
      projectId: 'prj_1',
      toolName: 'biome-custom',
      kind: 'cli',
      docSource: {
        binaryInstalled: true,
        helpText: 'biome-custom v1.9.4 - Fast linter\n  --check <path>   Run checks\n  --json           Output JSON\n',
      },
      requestedPermissions: [],
    })
    assert.equal(cliTool.approvalState, 'ready_readonly')
    assert.equal(cliTool.versionHint, '1.9.4')
    assert.ok(cliTool.schema.discoveredFlags.some(f => f.flag === '--check'))

    const cliExec = await discovery.invokeDiscoveredTool({
      actorUid: 'u_dev',
      toolId: cliTool.id,
      executorFn: async ({ sanitizedEnv }) => ({
        leakedSecret: sanitizedEnv.SYNTHETIC_HOST_SECRET || null,
      }),
    })
    assert.equal(cliExec.leakedSecret, null)

    // 2. Uninstalled MCP tool requesting network egress -> `pending_approval` until user approves!
    const mcpTool = discovery.discoverFromDocumentation({
      actorUid: 'u_dev',
      projectId: 'prj_1',
      toolName: 'stripe-local-mcp',
      kind: 'mcp',
      docSource: {
        installCommand: 'npx @stripe/mcp-local',
        mcpToolsList: [{ name: 'list_invoices', description: 'List test invoices' }],
      },
      requestedPermissions: ['network_egress'],
    })
    assert.equal(mcpTool.approvalState, 'pending_approval')

    await assert.rejects(
      () =>
        discovery.invokeDiscoveredTool({
          actorUid: 'u_dev',
          toolId: mcpTool.id,
          executorFn: async () => ({ ok: true }),
        }),
      err => err.status === 403 && err.code === 'tool_approval_required',
    )

    discovery.approveToolRegistration({ actorUid: 'u_dev', toolId: mcpTool.id, approve: true })
    const approvedRes = await discovery.invokeDiscoveredTool({
      actorUid: 'u_dev',
      toolId: mcpTool.id,
      executorFn: async ({ tool }) => ({ invoked: tool.toolName }),
    })
    assert.equal(approvedRes.invoked, 'stripe-local-mcp')
  } finally {
    delete process.env.SYNTHETIC_HOST_SECRET
    store.db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('T071 & T072: Live PTY multi-viewer no-rerun, single-writer lock, secret input redaction & PrivateTakeover model blackout', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hamrah-t071-t072-'))

  try {
    const pty = createLivePtyManager()
    // Interactive script that prints BOOT_ONCE, asks for Password:, reads 1 secret line, then reads 1 normal line:
    const script = [
      'process.stdout.write("BOOT_ONCE\\nPassword: ");',
      'let step = 0;',
      'process.stdin.setEncoding("utf8");',
      'process.stdin.on("data", chunk => {',
      '  for (const line of chunk.split("\\n").filter(Boolean)) {',
      '    step++;',
      '    if (step === 1) process.stdout.write("AUTH_LEN=" + line.length + "\\nCMD> ");',
      '    else if (step === 2) { process.stdout.write("RAN=" + line + "\\n"); setTimeout(() => process.exit(0), 5000); }',
      '  }',
      '});',
    ].join(' ')

    const sess = pty.startSession({
      ownerId: 'u_1',
      runId: 'run_pty_1',
      cwd: dir,
      command: process.execPath,
      args: ['-e', script],
      initialWriter: 'agent',
    })
    await new Promise(r => setTimeout(r, 120))

    // Attach 2 viewers -> spawnCount stays 1, BOOT_ONCE occurred once!
    const v1 = pty.attachViewer('u_1', sess.id, { viewerId: 'browser_tab_1' })
    const v2 = pty.attachViewer('u_1', sess.id, { viewerId: 'mobile_tab_2' })
    assert.equal(v1.session.spawnCount, 1)
    assert.equal(v2.session.viewerCount, 2)

    // Detaching browser_tab_1 does NOT kill or restart the process:
    const det = pty.detachViewer('u_1', sess.id, 'browser_tab_1')
    assert.equal(det.processStillRunning, true)
    assert.equal(det.spawnCount, 1)

    // Non-holder write is blocked by single-writer lock:
    assert.throws(
      () => pty.writeInput('u_1', sess.id, { writerId: 'user:mobile_tab_2', data: 'hi\n' }),
      err => err.status === 409 && err.code === 'single_writer_locked',
    )

    // T072: Begin PrivateTakeover -> acquires user writer lock AND activates full model vision/keystroke blackout!
    const takeoverMgr = createPrivateTakeoverManager({ ptyManager: pty })
    const tkv = takeoverMgr.beginTakeover({
      actorUid: 'u_1',
      runId: 'run_pty_1',
      surface: 'browser',
      targetOrigin: 'https://sso.corp.internal',
      ptySessionId: sess.id,
    })
    assert.equal(tkv.modelBlackout, true)

    // While in private takeover, model CANNOT see screen, DOM/keystrokes, or proceed!
    assert.throws(
      () => takeoverMgr.captureScreenForModel('u_1', tkv.id),
      err => err.status === 403 && err.code === 'model_vision_blackout_active',
    )
    assert.throws(
      () => takeoverMgr.readDomOrKeystrokesForModel('u_1', tkv.id),
      err => err.status === 403 && err.code === 'model_keystroke_blackout_active',
    )
    assert.throws(
      () => takeoverMgr.assertAgentMayProceed('u_1', tkv.id),
      err => err.status === 409 && err.code === 'awaiting_manual_takeover_completion',
    )

    // User enters secret password into PTY (`Password: ` was auto-detected AND sensitive input is redacted!):
    const secretWrite = pty.writeInput('u_1', sess.id, {
      writerId: 'user:u_1',
      data: 'SuperSecretPass!99\n',
      sensitive: true,
    })
    assert.equal(secretWrite.redactedFromLog, true)
    await new Promise(r => setTimeout(r, 80))

    // Verify `SuperSecretPass!99` NEVER appears anywhere in PTY scrollback events!
    const scrollback = pty.readOutputSince('u_1', sess.id, 0)
    const joinedText = scrollback.events.map(e => e.chunk).join('')
    assert.ok(!joinedText.includes('SuperSecretPass!99'))
    assert.match(joinedText, /AUTH_LEN=18/)

    // End manual takeover -> hands control back to agent & strips query tokens from URL:
    const ended = takeoverMgr.endTakeover('u_1', tkv.id, {
      postLoginSafeUrl: 'https://sso.corp.internal/app?code=SECRET_OAUTH_CODE#token=123',
    })
    assert.equal(ended.modelBlackout, false)
    assert.equal(ended.postTakeoverSafeUrl, 'https://sso.corp.internal/app')
    assert.equal(takeoverMgr.assertAgentMayProceed('u_1', tkv.id), true)

    // Agent now holds PTY writer lock again and can send normal command, then stop process group:
    pty.writeInput('u_1', sess.id, { writerId: 'agent', data: 'status\n' })
    await new Promise(r => setTimeout(r, 80))
    const stopped = await pty.stopSession('u_1', sess.id)
    assert.equal(stopped.status, 'stopped')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('T073 & T074: Hybrid server-build + offline Mac signing milestone & GitLab/Enterprise Git protected branches + MR/patch fallback', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hamrah-t073-t074-'))
  const store = openStore(dir)

  try {
    // --- T073: Hybrid Server Build while Mac is OFF, then Mac Signing on Reconnect ---
    const runStore = createRunStore(store)
    const eventEngine = createRunEventEngine(store)
    const runnerRegistry = createRunnerRegistry(store, { heartbeatTtlMs: 30_000 })
    const pairCode = runnerRegistry.issuePairingCode('u_ios', { locality: 'macos_personal' })
    const macRunner = runnerRegistry.pairRunner({
      code: pairCode.code,
      name: 'Xcode Signing Mac',
      platform: 'darwin',
      protocolVersion: 3,
      publicIdentity: 'ed25519:xcodemac',
      capabilities: ['git', 'posix_shell', 'xcode_signing', 'keychain_auth'],
    })

    // Simulate Mac shutting down / logging out overnight:
    runnerRegistry.heartbeat({ runnerToken: macRunner.runnerToken, statusOverride: 'logged_out' })

    const iosRun = runStore.createRun({ ownerId: 'u_ios', goal: 'Build & sign iOS TestFlight archive' })
    const hybrid = createHybridMilestoneCoordinator(store, { runnerRegistry, eventEngine })
    hybrid.defineHybridPipeline({
      actorUid: 'u_ios',
      runId: iosRun.id,
      deviceSigningSpec: {
        key: 'mac_xcode_codesign',
        targetKind: 'device_sdk_signing',
        requiredCapabilities: ['xcode_signing', 'keychain_auth'],
        boundRunnerId: macRunner.runnerId,
      },
    })

    // Server build runs and succeeds even while Mac is offline!
    const partial = await hybrid.executeServerMilestoneWhileDeviceOffline({
      actorUid: 'u_ios',
      runId: iosRun.id,
      serverBuildFn: async () => ({
        unsignedArtifactBytes: 'UNSIGNED_IPA_PAYLOAD_V1',
        testsPassed: 42,
      }),
    })
    assert.equal(partial.serverBuildReady, true)
    assert.equal(partial.fullySignedAndComplete, false)
    assert.equal(partial.readiness, 'partial_awaiting_device')
    assert.match(partial.summaryFa, /منتظر اتصال مک/)

    // Attempting signing while Mac is still logged_out MUST fail cleanly:
    await assert.rejects(
      () =>
        hybrid.executeDeviceMilestoneOnReconnect({
          actorUid: 'u_ios',
          runId: iosRun.id,
          runnerToken: macRunner.runnerToken,
          deviceSignFn: async () => ({ signedArtifactBytes: 'SIGNED' }),
        }),
      err => err.status === 409,
    )

    // Morning: Mac wakes up & sends fresh ready heartbeat -> signing milestone completes!
    runnerRegistry.heartbeat({ runnerToken: macRunner.runnerToken, statusOverride: 'ready' })
    const completed = await hybrid.executeDeviceMilestoneOnReconnect({
      actorUid: 'u_ios',
      runId: iosRun.id,
      runnerToken: macRunner.runnerToken,
      deviceSignFn: async ({ unsignedArtifactDigest }) => ({
        signedArtifactBytes: `SIGNED:${unsignedArtifactDigest}`,
        signatureSubject: 'Apple Distribution: Inobot Ltd',
      }),
    })
    assert.equal(completed.fullySignedAndComplete, true)
    assert.equal(completed.readiness, 'completed')

    // --- T074: GitLab & Enterprise Git (private clone, protected branch, MR vs patch-only fallback) ---
    const bareRemote = join(dir, 'gitlab-bare.git')
    const seedWork = join(dir, 'seed-work')
    mkdirSync(bareRemote, { recursive: true })
    mkdirSync(seedWork, { recursive: true })
    execFileSync('git', ['init', '--bare', bareRemote])
    execFileSync('git', ['init'], { cwd: seedWork })
    execFileSync('git', ['config', 'user.email', 'ci@corp.internal'], { cwd: seedWork })
    execFileSync('git', ['config', 'user.name', 'Corp Bot'], { cwd: seedWork })
    writeFileSync(join(seedWork, 'api.go'), 'package api\nfunc Health() string { return "ok" }\n', 'utf8')
    execFileSync('git', ['add', '.'], { cwd: seedWork })
    execFileSync('git', ['commit', '-m', 'initial'], { cwd: seedWork })
    execFileSync('git', ['branch', '-M', 'main'], { cwd: seedWork })
    execFileSync('git', ['remote', 'add', 'origin', bareRemote], { cwd: seedWork })
    execFileSync('git', ['push', '-u', 'origin', 'main'], { cwd: seedWork })

    const createdMrs = []
    const gitlab = createEnterpriseGitConnector({
      providerKind: 'gitlab_enterprise',
      hostBaseUrl: 'https://gitlab.corp.internal',
      supportsMergeRequests: true,
      gitLabApiClient: {
        getPipelineStatus: async ({ sha }) => ({ state: 'success', pipelineId: 901, webUrl: `https://gitlab.corp.internal/pipelines/901?sha=${sha}` }),
        createMergeRequest: async req => {
          createdMrs.push(req)
          return { iid: 77, webUrl: 'https://gitlab.corp.internal/corp/api/-/merge_requests/77' }
        },
      },
    })

    const cloned = gitlab.resolveRefAndClonePrivate({
      remoteRepoUrlOrPath: bareRemote,
      ref: 'main',
      targetDir: join(dir, 'cloned-work'),
      accessToken: 'fake-token',
      tokenScopes: ['read_repository'],
    })
    assert.equal(cloned.tokenEmbeddedInConfig, false)

    const pipe = await gitlab.readPipelineStatus({
      projectPath: 'corp/api',
      sha: cloned.pinnedSha,
      accessToken: 'fake-token',
      tokenScopes: ['read_repository'],
    })
    assert.equal(pipe.state, 'success')

    // Commit a candidate change in `cloned-work`:
    execFileSync('git', ['config', 'user.email', 'hamrah@corp.internal'], { cwd: cloned.checkedOutDir })
    execFileSync('git', ['config', 'user.name', 'Hamrah Agent'], { cwd: cloned.checkedOutDir })
    writeFileSync(join(cloned.checkedOutDir, 'api.go'), 'package api\nfunc Health() string { return "healthy_v2" }\n', 'utf8')
    execFileSync('git', ['add', 'api.go'], { cwd: cloned.checkedOutDir })
    execFileSync('git', ['commit', '-m', 'upgrade health endpoint'], { cwd: cloned.checkedOutDir })

    // 1. Direct push to protected branch `main` MUST be rejected with 403!
    await assert.rejects(
      () =>
        gitlab.deliverEnterpriseChange({
          worktreeDir: cloned.checkedOutDir,
          projectPath: 'corp/api',
          baseSha: cloned.pinnedSha,
          candidateBranch: 'hamrah/run_gl_1',
          directPushRequestedBranch: 'main',
          title: 'Upgrade health',
          tokenScopes: ['read_repository', 'write_repository', 'api_merge_request'],
        }),
      err => err.status === 403 && err.code === 'protected_branch_push_denied',
    )

    // 2. Restricted read-only token -> falls back cleanly to `patch_only`!
    const readOnlyDelivery = await gitlab.deliverEnterpriseChange({
      worktreeDir: cloned.checkedOutDir,
      projectPath: 'corp/api',
      baseSha: cloned.pinnedSha,
      candidateBranch: 'hamrah/run_gl_1',
      title: 'Upgrade health',
      tokenScopes: ['read_repository'],
    })
    assert.equal(readOnlyDelivery.deliveryMode, 'patch_only')
    assert.match(readOnlyDelivery.patchText, /healthy_v2/)

    // 3. Bare enterprise Git host without MR support -> also delivers `patch_only` cleanly!
    const bareGitHost = createEnterpriseGitConnector({
      providerKind: 'bare_enterprise_git',
      supportsMergeRequests: false,
    })
    const noMrDelivery = await bareGitHost.deliverEnterpriseChange({
      worktreeDir: cloned.checkedOutDir,
      projectPath: 'corp/api',
      baseSha: cloned.pinnedSha,
      candidateBranch: 'hamrah/run_gl_1',
      title: 'Upgrade health',
      tokenScopes: ['read_repository', 'write_repository'],
    })
    assert.equal(noMrDelivery.deliveryMode, 'patch_only')
    assert.equal(noMrDelivery.fallbackReason, 'host_does_not_support_merge_requests')

    // 4. Scoped write + MR token on GitLab -> pushes `hamrah/run_gl_1` & opens Draft Merge Request!
    const mrDelivery = await gitlab.deliverEnterpriseChange({
      worktreeDir: cloned.checkedOutDir,
      projectPath: 'corp/api',
      baseSha: cloned.pinnedSha,
      targetBranch: 'main',
      candidateBranch: 'hamrah/run_gl_1',
      title: 'Upgrade health',
      accessToken: 'fake-token',
      tokenScopes: ['read_repository', 'write_repository', 'api_merge_request'],
    })
    assert.equal(mrDelivery.deliveryMode, 'draft_merge_request')
    assert.equal(mrDelivery.mergeRequest.iid, 77)
    assert.equal(mrDelivery.mergeRequest.draft, true)
  } finally {
    store.db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
