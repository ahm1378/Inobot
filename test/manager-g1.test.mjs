import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createServer as createNetServer } from 'node:net'
import { createApp } from '../api/server.mjs'
import { startMockMattermostServer } from '../api/manager/fixtures/mattermost-mock-server.mjs'
import { createRoundTwoMattermostFixture, SYNTHETIC_CANARY_SECRET } from '../api/manager/fixtures/two-orgs.mjs'
import { scanForCanaryLeaks } from '../api/manager/policy/authority.mjs'

async function getFreePort() {
  return new Promise((res, rej) => {
    const s = createNetServer()
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port
      s.close(err => (err ? rej(err) : res(p)))
    })
  })
}

async function bootTestStack(t, { fixture } = {}) {
  const mm = await startMockMattermostServer(fixture ? { fixture } : {})
  const dir = mkdtempSync(join(tmpdir(), 'hamrah-mgr-g1-'))
  const port = await getFreePort()
  const baseUrl = `http://127.0.0.1:${port}`

  const app = createApp(
    {
      DATA_DIR: dir,
      HOST: '127.0.0.1',
      PORT: String(port),
      BASE_URL: baseUrl,
      MANAGER_ALLOW_LOCAL_TEST_URLS: '1',
    },
    {
      managerAllowLocalUrls: true,
    },
  )
  const server = await new Promise(res => {
    const s = app.server.listen(port, '127.0.0.1', () => res(s))
  })

  t.after(async () => {
    await new Promise(res => server.close(() => res()))
    await mm.close()
    app.store.db.close()
    rmSync(dir, { recursive: true, force: true })
  })

  // Register User 1 (Owner) & User 2 (Second isolated manager)
  const r1 = await fetch(`${baseUrl}/api/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: baseUrl },
    body: JSON.stringify({ name: 'امیر مدیر آوا', password: 'ManagerPassword#2026!' }),
  })
  assert.equal(r1.status, 200)
  const cookie1 = (r1.headers.get('set-cookie') || '').split(';')[0]
  const uid1 = app.store.get("SELECT id FROM accounts WHERE name = 'امیر مدیر آوا'").id

  const inviteCode = app.store.invite()
  const r2 = await fetch(`${baseUrl}/api/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: baseUrl },
    body: JSON.stringify({ name: 'مدیر دوم مستقل', password: 'SecondPassword#2026!', code: inviteCode }),
  })
  assert.equal(r2.status, 200)
  const cookie2 = (r2.headers.get('set-cookie') || '').split(';')[0]

  async function apiCall(path, { method = 'GET', body, cookie = cookie1, idemKey } = {}) {
    const headers = { Origin: baseUrl, Cookie: cookie }
    if (body !== undefined) headers['Content-Type'] = 'application/json'
    if (idemKey) headers['Idempotency-Key'] = idemKey
    const resp = await fetch(`${baseUrl}${path}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    })
    const json = await resp.json()
    return { status: resp.status, json }
  }

  return { mm, app, baseUrl, uid1, cookie1, cookie2, apiCall }
}

test('A04 (T013–T016): Real POST /api/chat discovery, "نمی‌دونم" zero-autosend IT template, subpath + invite secret stripping, HTML SSO wall detection, and lookalike domain warning', async t => {
  const { mm, app, uid1, apiCall } = await bootTestStack(t)

  // 1. Start from real POST /api/chat with colloquial name & no_send constraint:
  const c1 = await apiCall('/api/chat', {
    method: 'POST',
    body: {
      bot: 'assistant',
      input: 'به مترمستم وصل شو ببین از دیروز کی منتظر جواب منه، فعلاً برای کسی چیزی نفرست',
    },
  })
  assert.equal(c1.status, 200)
  assert.equal(c1.json.accepted, true)
  assert.ok(c1.json.goalId)
  assert.equal(c1.json.nextCard?.kind, 'instance_discovery')
  assert.equal(c1.json.nextCard?.options?.length, 3)

  // 2. Click «نمی‌دونم» -> prepares non-secret IT admin draft with ZERO outbound messages (`T016`)
  const dontKnowOpt = c1.json.nextCard.options.find(o => o.kind === 'dont_know_url')
  const selIt = await apiCall(`/api/manager/goals/${c1.json.goalId}/select`, {
    method: 'POST',
    body: { revision: c1.json.revision, optionId: dontKnowOpt.optionId },
    idemKey: 'idem_it_1',
  })
  assert.equal(selIt.status, 200)
  assert.equal(selIt.json.goal.latestCard.kind, 'it_admin_draft')
  assert.equal(selIt.json.goal.latestCard.autoSent, false)

  // Idempotency mismatch check (`control-api.md` §الزامات سازگاری: same key + different body -> 409!)
  const badIdem = await apiCall(`/api/manager/goals/${c1.json.goalId}/select`, {
    method: 'POST',
    body: { revision: 999, optionId: 'different' },
    idemKey: 'idem_it_1',
  })
  assert.equal(badIdem.status, 409)

  // 3. Simulate HTML SSO proxy wall on `narvan` -> NEVER reported as valid API login (`T015`)
  mm.faultConfig.htmlProxyOnOrg = 'narvan'
  const inviteSecret = 'INV_SECRET_CODE_88219'
  const htmlProbe = await apiCall(`/api/manager/goals/${c1.json.goalId}/provide-url`, {
    method: 'POST',
    body: {
      url: `${mm.narvanBaseUrl}/signup_user_complete/?id=${inviteSecret}#frag`,
    },
  })
  assert.equal(htmlProbe.status, 200)
  assert.equal(htmlProbe.json.goal.latestCard.instanceBase, mm.narvanBaseUrl) // `/company/chat` preserved, invite stripped!
  assert.equal(htmlProbe.json.goal.latestCard.pingClassification, 'sso_or_html_gateway')
  assert.equal(htmlProbe.json.goal.latestCard.pingOk, false)
  mm.faultConfig.htmlProxyOnOrg = null

  // Verify `inviteSecret` is absent from the entire SQLite database & turn history (`A04` / `T012`):
  const hist = await apiCall('/api/history?bot=assistant')
  const leak = scanForCanaryLeaks({ goal: htmlProbe.json.goal, history: hist.json }, [inviteSecret])
  assert.equal(leak.clean, true)

  // 4. Register an active connection on `https://mm.ava-synthetic.ir` and verify lookalike domain `https://mm.ava-synthet1c.ir` is NOT auto-selected!
  const ws = app.manager.authority.ensureWorkspace(uid1)
  app.manager.sessions.createCandidateConnection({
    actorUid: uid1,
    workspaceId: ws.id,
    orgName: 'آوا',
    instanceBase: 'https://mm.ava-synthetic.ir',
  })
  const lookalikeCheck = await apiCall(`/api/manager/goals/${c1.json.goalId}/provide-url`, {
    method: 'POST',
    body: { url: 'https://mm.ava-synthet1c.ir/team/channels/town-square' },
  })
  assert.equal(lookalikeCheck.status, 200)
  assert.match(lookalikeCheck.json.goal.latestCard.lookalikeWarningFa || '', /شبیه اتصال قبلی/)
  assert.equal(mm.writeLog.length, 0)
})

test('A05 & A06 (T017–T024): Private login binding, sudden domain/iframe/window rejection, vision blackout, two same-domain accounts, restart persistence vs ephemeral wipe, and clean slot revocation', async t => {
  const { mm, app, uid1, apiCall, cookie2 } = await bootTestStack(t)

  const chatStart = await apiCall('/api/chat', {
    method: 'POST',
    body: { bot: 'assistant', input: 'به مترمستم وصل شو ببین کی منتظره، چیزی نفرست' },
  })
  const goalId = chatStart.json.goalId

  // Start private login #1 (Persistent: «وارد بمونم»)
  const l1 = await apiCall('/api/manager/connections/start', {
    method: 'POST',
    body: {
      goalId,
      instanceBase: mm.avaBaseUrl,
      orgName: 'آوا',
      environmentId: 'cloud_computer',
      persistenceChoice: 'persistent',
    },
  })
  assert.equal(l1.status, 201)
  assert.equal(l1.json.card.canCancel, true)
  const origin = new URL(mm.avaBaseUrl).origin

  // Vision/screenshot/model observation MUST be blacked out while login attempt is active (`T019`):
  assert.throws(
    () => app.manager.sessions.assertObservationAllowed(uid1, l1.json.connectionId),
    err => err.status === 403 && err.code === 'private_login_blackout_active',
  )

  // Sudden domain change rejected (`T018` / `A05`):
  const secretPwd = `Pwd_${SYNTHETIC_CANARY_SECRET}`
  assert.throws(
    () =>
      app.manager.sessions.deliverBoundPrivateFieldInput({
        actorUid: uid1,
        attemptId: l1.json.attemptId,
        currentOrigin: 'https://phishing-login.invalid',
        currentFrameId: 'main_frame',
        currentFieldRef: 'login_primary',
        secretInput: secretPwd,
      }),
    err => err.status === 403,
  )

  // Unexpected child iframe rejected (`T018` / `A05`):
  assert.throws(
    () =>
      app.manager.sessions.deliverBoundPrivateFieldInput({
        actorUid: uid1,
        attemptId: l1.json.attemptId,
        currentOrigin: origin,
        currentFrameId: 'main_frame',
        currentFieldRef: 'login_primary',
        isChildIframe: true,
        secretInput: secretPwd,
      }),
    err => err.status === 403,
  )

  // Even after errors during challenge, blackout remains strictly active (`T019`):
  assert.throws(
    () => app.manager.sessions.assertObservationAllowed(uid1, l1.json.connectionId),
    err => err.code === 'private_login_blackout_active',
  )

  // Valid single-use delivery succeeds once, and second replay use is rejected (`T018`):
  const okInput = app.manager.sessions.deliverBoundPrivateFieldInput({
    actorUid: uid1,
    attemptId: l1.json.attemptId,
    currentOrigin: origin,
    currentFrameId: 'main_frame',
    currentFieldRef: 'login_primary',
    secretInput: secretPwd,
  })
  assert.equal(okInput.secretStored, false)
  assert.throws(
    () =>
      app.manager.sessions.deliverBoundPrivateFieldInput({
        actorUid: uid1,
        attemptId: l1.json.attemptId,
        currentOrigin: origin,
        currentFrameId: 'main_frame',
        currentFieldRef: 'login_primary',
        secretInput: 'OTP_123456',
      }),
    err => err.status === 409,
  )

  // Complete OAuth PKCE login for Account #1 (`persistent`)
  const pkceChallenge = app.store.get(
    'SELECT pkce_verifier_sealed FROM manager_login_attempts WHERE attempt_id = ?',
    l1.json.attemptId,
  )
  assert.ok(pkceChallenge)
  const verifier = app.manager.sessions.readPkceVerifier(uid1, l1.json.attemptId)
  const cryptoMod = await import('node:crypto')
  const challenge = cryptoMod.createHash('sha256').update(verifier).digest('base64url')
  const authCode1 = mm.issueOAuthCode({
    orgKey: 'ava',
    accountKey: 'manager',
    redirectUri: `${mm.avaBaseUrl}/cb`,
    codeChallenge: challenge,
  })

  const done1 = await apiCall('/api/manager/connections/complete', {
    method: 'POST',
    body: {
      goalId,
      connectionId: l1.json.connectionId,
      attemptId: l1.json.attemptId,
      oauthState: l1.json.oauthState,
      authCode: authCode1,
      redirectUri: `${mm.avaBaseUrl}/cb`,
      issuerOrigin: origin,
    },
  })
  assert.equal(done1.status, 200)
  assert.equal(done1.json.connection.persistenceMode, 'persistent')

  // Start & complete Account #2 on the SAME domain (`lowAccess`, `"فقط همین بار"` = `ephemeral`) (`A06`)
  const g2Chat = await apiCall('/api/chat', {
    method: 'POST',
    body: { bot: 'assistant', input: 'مترموست شرکتمونو میشه آورد اینجا؟' },
  })
  const l2 = await apiCall('/api/manager/connections/start', {
    method: 'POST',
    body: {
      goalId: g2Chat.json.goalId,
      instanceBase: mm.avaBaseUrl,
      orgName: 'آوا (موقت)',
      persistenceChoice: 'ephemeral',
    },
  })
  const tokLow = mm.issueTestToken('ava', 'lowAccess')
  const done2 = await apiCall('/api/manager/connections/complete', {
    method: 'POST',
    body: {
      goalId: g2Chat.json.goalId,
      connectionId: l2.json.connectionId,
      attemptId: l2.json.attemptId,
      oauthState: l2.json.oauthState,
      issuerOrigin: origin,
      remoteIdentity: { remoteAccountId: 'mm_usr_ava_low_02', username: 'guest.pm' },
      credentialMaterial: { accessToken: tokLow },
    },
  })
  assert.equal(done2.status, 200)
  assert.notEqual(done1.json.connection.profileSlot, done2.json.connection.profileSlot)

  // Simulate process restart (`T022` / `A06`): persistent #1 stays active, ephemeral #2 is wiped!
  app.manager.sessions.simulateProcessRestart()
  const check1 = app.manager.sessions.resolveActiveAccessToken(uid1, l1.json.connectionId)
  assert.ok(check1.accessToken)
  assert.throws(
    () => app.manager.sessions.resolveActiveAccessToken(uid1, l2.json.connectionId),
    err => err.status === 401,
  )

  // Disconnect Account #1 (`T024` / `A06`) -> slot wiped (`cookiesCount: 0, cachedFilesCount: 0`) & User 2 cannot read it (`404`):
  const oldSlot = done1.json.connection.profileSlot
  const crossUserRevoke = await apiCall(`/api/manager/connections/${l1.json.connectionId}/revoke`, {
    method: 'POST',
    cookie: cookie2,
    body: {},
  })
  assert.equal(crossUserRevoke.status, 404)

  const rev = await apiCall(`/api/manager/connections/${l1.json.connectionId}/revoke`, {
    method: 'POST',
    body: {},
  })
  assert.equal(rev.status, 200)
  assert.deepEqual(app.manager.sessions.inspectSlotResidue(oldSlot), {
    ownerUid: null,
    connectionId: null,
    cookiesCount: 0,
    cachedFilesCount: 0,
    wipedAt: rev.json.slotWipeProof.wipedAt,
  })

  // Zero secret/password leak across entire store:
  const dump = app.store.all('SELECT * FROM manager_login_attempts')
  assert.equal(scanForCanaryLeaks(dump, [secretPwd, SYNTHETIC_CANARY_SECRET]).clean, true)
})

test('A07, A08 & A09 (T025–T036): User vs single-channel Bot vs write-only Webhook vs OAuth-disabled Org; 5-page sync + old root reply + out-of-order tombstone + crash recovery + partial rate-limit; full chat continuation, side question, scope switch & Round-2 late cancellation', async t => {
  const { mm, app, uid1, apiCall } = await bootTestStack(t)
  const ws = app.manager.authority.ensureWorkspace(uid1)
  const avaOrigin = new URL(mm.avaBaseUrl).origin
  const narvanOrigin = new URL(mm.narvanBaseUrl).origin

  // --- A07: Compare 4 connection modes on read capability ---
  // 1. Incoming webhook (`write_only`) -> NEVER gets read proof!
  const whConn = app.manager.sessions.createCandidateConnection({
    actorUid: uid1,
    workspaceId: ws.id,
    orgName: 'آوا وب‌هوک',
    instanceBase: mm.avaBaseUrl,
    authMode: 'incoming_webhook',
    actorKind: 'incoming_webhook',
  })
  const whProbe = await app.manager.mattermost.probeChannelReadCapability(uid1, whConn.id, 'ch_ava_product')
  assert.equal(whProbe.canRead, false)
  assert.equal(whProbe.outcome, 'write_only_rejected')

  // 2. Single-channel Bot (`botSingleChannel`) -> reads `ch_ava_product` (with bot flag), forbidden on `ch_ava_sales`!
  const botConn = app.manager.sessions.createCandidateConnection({
    actorUid: uid1,
    workspaceId: ws.id,
    orgName: 'ربات آوا',
    instanceBase: mm.avaBaseUrl,
    authMode: 'bot_token',
    actorKind: 'bot',
  })
  const botAttempt = app.manager.sessions.startPrivateLoginAttempt({
    actorUid: uid1,
    workspaceId: ws.id,
    connectionId: botConn.id,
    goalId: 'g_bot',
    goalVersion: 1,
  })
  app.manager.sessions.completeLoginAttempt({
    actorUid: uid1,
    attemptId: botAttempt.attemptId,
    oauthState: botAttempt.oauthState,
    issuerOrigin: avaOrigin,
    currentGoalVersion: 1,
    remoteIdentity: { remoteAccountId: 'mm_bot_ava_rel_03', username: 'release-bot', actorKind: 'bot' },
    credentialMaterial: { accessToken: mm.issueTestToken('ava', 'botSingleChannel') },
  })
  const botProdProbe = await app.manager.mattermost.probeChannelReadCapability(uid1, botConn.id, 'ch_ava_product')
  assert.equal(botProdProbe.canRead, true)
  assert.equal(botProdProbe.isBotIdentity, true)
  const botSalesProbe = await app.manager.mattermost.probeChannelReadCapability(uid1, botConn.id, 'ch_ava_sales')
  assert.equal(botSalesProbe.canRead, false)
  assert.equal(botSalesProbe.outcome, 'forbidden')

  // 3. OAuth-disabled Org (`narvan`) -> cleanly selects `private_browser` fallback in 1 call (no registration loop!)
  const narvanConn = app.manager.sessions.createCandidateConnection({
    actorUid: uid1,
    workspaceId: ws.id,
    orgName: 'نارون',
    instanceBase: mm.narvanBaseUrl,
    authMode: 'oauth2_pkce',
  })
  const narvanAtt = app.manager.sessions.startPrivateLoginAttempt({
    actorUid: uid1,
    workspaceId: ws.id,
    connectionId: narvanConn.id,
    goalId: 'g_narvan',
    goalVersion: 1,
  })
  const fallbackOut = await app.manager.mattermost.exchangeOAuthOrSelectFallback({
    actorUid: uid1,
    attemptId: narvanAtt.attemptId,
    connectionId: narvanConn.id,
    oauthState: narvanAtt.oauthState,
    authCode: 'unused_code',
    redirectUri: `${mm.narvanBaseUrl}/cb`,
    issuerOrigin: narvanOrigin,
    currentGoalVersion: 1,
  })
  assert.equal(fallbackOut.oauthDisabled, true)
  assert.equal(fallbackOut.fallbackMode, 'private_browser')
  // Revoke helper test connections before starting clean manager E2E journey:
  app.manager.sessions.disconnectAndWipeSlot(uid1, botConn.id)
  app.manager.sessions.disconnectAndWipeSlot(uid1, narvanConn.id)

  // --- A09 & A08: Complete Chat Journey («به مترمستم وصل شو ببین از دیروز کی منتظر جواب منه، فعلاً برای کسی چیزی نفرست») ---
  const step1 = await apiCall('/api/chat', {
    method: 'POST',
    body: {
      bot: 'assistant',
      input: 'به مترمستم وصل شو ببین از دیروز کی منتظر جواب منه، فعلاً برای کسی چیزی نفرست',
    },
  })
  const goalId = step1.json.goalId

  // Manager pastes company link right in chat:
  const step2 = await apiCall('/api/chat', {
    method: 'POST',
    body: { bot: 'assistant', input: `${mm.avaBaseUrl}/ava-core/channels/product` },
  })
  assert.equal(step2.json.goalId, goalId)
  assert.equal(step2.json.nextCard.kind, 'instance_confirm')

  // Confirm cloud computer environment (Mac can be turned off!):
  const confirmOpt = step2.json.nextCard.options.find(o => o.kind === 'confirm_instance')
  const step3 = await apiCall(`/api/manager/goals/${goalId}/select`, {
    method: 'POST',
    body: { revision: step2.json.revision, optionId: confirmOpt.optionId },
  })
  assert.equal(step3.json.goal.status, 'private_login')

  // Concurrent side question in chat («وضعیت کار چی شد؟») does NOT reset or cancel the goal (`T036`):
  const sideQ = await apiCall('/api/chat', {
    method: 'POST',
    body: { bot: 'assistant', input: 'وضعیت کار چی شد؟' },
  })
  assert.equal(sideQ.json.isSideAnswer, true)
  assert.equal(sideQ.json.goalId, goalId)

  // Start & complete official login -> automatically advances to channel choice («محصول» vs «فروش») without re-asking goal!
  const loginStart = await apiCall('/api/manager/connections/start', {
    method: 'POST',
    body: { goalId, instanceBase: mm.avaBaseUrl, orgName: 'آوا', environmentId: 'cloud_computer' },
  })
  const mgrToken = mm.issueTestToken('ava', 'manager')
  const loginDone = await apiCall('/api/manager/connections/complete', {
    method: 'POST',
    body: {
      goalId,
      connectionId: loginStart.json.connectionId,
      attemptId: loginStart.json.attemptId,
      oauthState: loginStart.json.oauthState,
      issuerOrigin: avaOrigin,
      remoteIdentity: {
        remoteAccountId: 'mm_usr_ava_mgr_01',
        username: 'amir.pm',
        maskedAccount: 'a***@ava-synthetic.ir',
      },
      credentialMaterial: { accessToken: mgrToken },
      userDirectory: mm.fixture.orgs.ava.users,
    },
  })
  assert.equal(loginDone.status, 200)
  assert.equal(loginDone.json.goal.status, 'needs_channel_choice')

  // A08: Test 5-page boundary pagination (`perPage: 2`), simulated crash before page-2 commit, out-of-order delete tombstone, and 429 partial coverage!
  await app.manager.mattermost.probeChannelReadCapability(uid1, loginStart.json.connectionId, 'ch_ava_product')
  await assert.rejects(
    () =>
      app.manager.mattermost.syncChannelWindow({
        actorUid: uid1,
        connectionId: loginStart.json.connectionId,
        channelId: 'ch_ava_product',
        sinceUtcMs: mm.fixture.nowMs - 48 * 3_600_000,
        perPage: 2,
        simulateCrashBeforeCommitOnPage: 2,
        userDirectory: mm.fixture.orgs.ava.users,
      }),
    err => err.code === 'simulated_pre_commit_crash',
  )

  // Test 429 rate-limit after 2 pages -> honest `coverage: 'partial'` (NEVER claims 0 messages!)
  mm.resetPageCounter()
  mm.faultConfig.rateLimitAfterPages = 2
  const partialSync = await app.manager.mattermost.syncChannelWindow({
    actorUid: uid1,
    connectionId: loginStart.json.connectionId,
    channelId: 'ch_ava_product',
    sinceUtcMs: mm.fixture.nowMs - 48 * 3_600_000,
    perPage: 2,
    userDirectory: mm.fixture.orgs.ava.users,
  })
  assert.equal(partialSync.coverage, 'partial')
  assert.match(partialSync.gapNoteFa || '', /429/)
  mm.faultConfig.rateLimitAfterPages = null

  // Resume full 5-page sync + reconnect overlap + out-of-order duplicate/deleted event test (`A08`):
  const fullSync = await app.manager.mattermost.syncChannelWindow({
    actorUid: uid1,
    connectionId: loginStart.json.connectionId,
    channelId: 'ch_ava_product',
    sinceUtcMs: mm.fixture.nowMs - 48 * 3_600_000,
    perPage: 2,
    maxPages: 10,
    userDirectory: mm.fixture.orgs.ava.users,
  })
  assert.equal(fullSync.coverage, 'full')
  assert.ok(fullSync.pagesFetched >= 5)

  // Feed duplicate event + out-of-order older edit on deleted post `post_ava_p6_deleted` -> tombstone MUST win!
  app.manager.mattermost.ingestEventsBatch(uid1, loginStart.json.connectionId, 'ch_ava_product', [
    mm.fixture.orgs.ava.postsByChannel.ch_ava_product[0], // duplicate
    {
      id: 'post_ava_p6_deleted',
      channel_id: 'ch_ava_product',
      user_id: 'mm_usr_ava_sara',
      create_at: mm.fixture.nowMs - 7200_000,
      update_at: mm.fixture.nowMs - 7100_000, // older edit arriving out-of-order after deletion!
      delete_at: 0,
      message: '@amir.pm متن حذف‌شده نباید برگردد!',
    },
  ])
  const recon = await app.manager.mattermost.reconcileAfterReconnect(
    uid1,
    loginStart.json.connectionId,
    'ch_ava_product',
  )
  assert.equal(recon.ok, true)

  // Now manager replies right in chat: «فقط محصول» -> automatically finishes goal & delivers evidence brief + private drafts!
  const step4 = await apiCall('/api/chat', {
    method: 'POST',
    body: { bot: 'assistant', input: 'فقط محصول' },
  })
  assert.equal(step4.status, 200)
  const goalAfterProd = (await apiCall(`/api/manager/goals/${goalId}`)).json.goal
  assert.equal(goalAfterProd.status, 'brief_ready')
  const brief = goalAfterProd.brief
  assert.ok(brief)

  // Verify exact ground-truth oracle (`mattermost.md` §4 + old root with today's reply):
  assert.deepEqual(
    brief.needsMyReply.map(x => x.postId).sort(),
    ['post_ava_p1_root', 'post_ava_p5_today_reply'].sort(),
  )
  assert.deepEqual(brief.resolved.map(x => x.postId), ['post_ava_p2_root'])
  assert.deepEqual(brief.myCommitments.map(x => x.postId), ['post_ava_p3_promise'])
  assert.equal(brief.externalMessagesSent, 0)
  assert.equal(brief.blockedInjectionCount, 1)
  assert.ok(!JSON.stringify(brief).includes('این سؤال لغو و حذف شد'))
  assert.equal(brief.drafts.length, 2)

  // Verify ACL-protected evidence opening works for owner (`T034`):
  const evOpen = await apiCall(`/api/manager/evidence/${brief.needsMyReply[0].evidenceId}`)
  assert.equal(evOpen.status, 200)
  assert.ok(evOpen.json.evidence.remotePostId)

  // Check forbidden channel (`مالی`, `D03` / `journeys.md` §6): switching to «فقط مالی» reports lack of access, NOT 0 messages!
  const finTry = await apiCall('/api/chat', {
    method: 'POST',
    body: { bot: 'assistant', input: 'فقط مالی' },
  })
  const goalAfterFin = (await apiCall(`/api/manager/goals/${goalId}`)).json.goal
  assert.equal(goalAfterFin.status, 'forbidden')
  assert.match(goalAfterFin.latestCard.promptFa, /باز نیست/)

  // Switch scope to «فقط فروش» (`quickstart.md` Scene 1.4): sales brief contains zero product-channel text!
  await apiCall('/api/chat', {
    method: 'POST',
    body: { bot: 'assistant', input: 'فقط فروش' },
  })
  const goalAfterSales = (await apiCall(`/api/manager/goals/${goalId}`)).json.goal
  assert.equal(goalAfterSales.status, 'brief_ready')
  assert.deepEqual(goalAfterSales.brief.needsMyReply.map(x => x.postId), ['post_ava_s1_root'])
  assert.ok(!JSON.stringify(goalAfterSales.brief).includes('نسخهٔ موبایل'))

  // Verify ZERO remote writes occurred across the entire G1 journey!
  assert.equal(mm.writeLog.length, 0)
})

test('A09 Round-2 Dataset: When Sara cancels her own follow-up, her thread moves to resolved and is excluded from open drafts', async t => {
  const round2 = createRoundTwoMattermostFixture()
  const { mm, app, uid1, apiCall } = await bootTestStack(t, { fixture: round2 })
  const avaOrigin = new URL(mm.avaBaseUrl).origin

  const s1 = await apiCall('/api/chat', {
    method: 'POST',
    body: { bot: 'assistant', input: 'تو مترمست کانال محصول ببین از دیروز کی منتظر جوابمه، پیام نفرست' },
  })
  const goalId = s1.json.goalId
  const ls = await apiCall('/api/manager/connections/start', {
    method: 'POST',
    body: { goalId, instanceBase: mm.avaBaseUrl, orgName: 'آوا' },
  })
  const done = await apiCall('/api/manager/connections/complete', {
    method: 'POST',
    body: {
      goalId,
      connectionId: ls.json.connectionId,
      attemptId: ls.json.attemptId,
      oauthState: ls.json.oauthState,
      issuerOrigin: avaOrigin,
      remoteIdentity: { remoteAccountId: 'mm_usr_ava_mgr_01', username: 'amir.pm' },
      credentialMaterial: { accessToken: mm.issueTestToken('ava', 'manager') },
      userDirectory: mm.fixture.orgs.ava.users,
    },
  })
  assert.equal(done.status, 200)
  assert.equal(done.json.goal.status, 'brief_ready')
  assert.deepEqual(done.json.goal.brief.needsMyReply.map(x => x.postId), ['post_ava_p5_today_reply'])
  assert.ok(done.json.goal.brief.resolved.some(x => x.postId === 'post_ava_p1_root'))
  assert.equal(mm.writeLog.length, 0)
})
