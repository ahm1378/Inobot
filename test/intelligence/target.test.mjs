import test from 'node:test'
import assert from 'node:assert/strict'
import { connectionIntent, inspectConnection } from '../../api/connections.mjs'
import { codingAccess } from '../../api/coding-access.mjs'

function buildMockCodingCtx({
  uid = 'u1',
  forgeEnabled = false,
  macDevices = [],
  selectedMacId = null,
  macObserveResult = null,
  cloudInspectResult = { enabled: true, connected: false, selected: false },
  ownerRole = false,
} = {}) {
  const kv = new Map()
  if (selectedMacId) kv.set(`${uid}:coding-route`, { device: selectedMacId, provider: 'antigravity' })
  if (ownerRole) kv.set(`${uid}:owner`, true)
  return {
    forge: forgeEnabled ? async () => ({ ok: true }) : null,
    store: {
      read: (u, k) => kv.get(`${u}:${k}`) ?? null,
      put: (u, k, v) => kv.set(`${u}:${k}`, v),
    },
    devices: {
      list: () => macDevices,
    },
    localApps: {
      inspect: async () => macObserveResult,
    },
    cloudCoding: {
      inspect: async () => cloudInspectResult,
    },
  }
}

test('T033..T035: Explicit device target (Mac vs Server) is preserved end-to-end, 4 readiness levels are reported independently of Forge, and offline Mac never silently fails over to Server (P07, P08, D10..D15)', async () => {
  // 1. P07 vs P08: connectionIntent preserves explicit `targetDevice` ('mac' vs 'server')!
  const p07Intent = connectionIntent('آنتی‌گرویتی روی مکم وصله؟')
  assert.equal(p07Intent?.coding, true)
  assert.equal(p07Intent?.targetDevice, 'mac')

  const p08Intent = connectionIntent('روی سرور آنتی‌گرویتی وصله؟')
  assert.equal(p08Intent?.coding, true)
  assert.equal(p08Intent?.targetDevice, 'server')

  // 2. Opposite login states on Mac vs Server with `forgeEnabled: false`:
  //    Mac is paired, online, CLI installed & authenticated; Server cloud account is disconnected AND Forge is OFF!
  const ctxMacReadyServerOff = buildMockCodingCtx({
    forgeEnabled: false,
    selectedMacId: 'mac-dev-1',
    macDevices: [{ id: 'mac-dev-1', online: true, capabilities: ['coding_antigravity'] }],
    macObserveResult: { state: 'ready', kind: 'cli' },
    cloudInspectResult: { enabled: true, connected: false, selected: false },
  })

  // P07 ("روی مکم وصله؟"): MUST verify Mac CLI login even when `ctx.forge` is null, and expose 4 distinct levels!
  const macRes = await inspectConnection(ctxMacReadyServerOff, 'u1', p07Intent, { live: true })
  assert.equal(macRes.verified, true, 'Mac CLI authentication must NOT be falsified by server Forge being off!')
  assert.equal(macRes.targetDevice, 'mac')
  assert.equal(macRes.readinessLevels.installed.state, 'verified')
  assert.equal(macRes.readinessLevels.authenticated.state, 'verified')
  assert.ok(typeof macRes.readinessLevels.authenticated.observedAt === 'number')
  assert.equal(macRes.readinessLevels.projectAuthorized.state, 'not_selected')

  // P08 ("روی سرور آنتی‌گرویتی وصله؟"): MUST NOT let selected Mac hijack the answer — must report SERVER disconnected!
  const srvRes = await inspectConnection(ctxMacReadyServerOff, 'u1', p08Intent, { live: true })
  assert.equal(srvRes.targetDevice, 'server')
  assert.equal(srvRes.verified, false, 'Server is disconnected, so P08 must never report Mac verified=true!')
  assert.match(srvRes.answer, /سرور|ابری/u)
  assert.doesNotMatch(srvRes.answer, /آره، به Antigravity روی مکت وصلم/u)

  // 3. CLI installed on Mac, but account is signed out (`signed_out`) -> separates `installed=verified` from `authenticated=failed`!
  const ctxCliSignedOut = buildMockCodingCtx({
    forgeEnabled: true,
    selectedMacId: 'mac-dev-2',
    macDevices: [{ id: 'mac-dev-2', online: true, capabilities: ['coding_antigravity'] }],
    macObserveResult: { state: 'signed_out', kind: 'cli' },
  })
  const signedOutRes = await codingAccess(ctxCliSignedOut, 'u1', { live: true, targetDevice: 'mac' })
  assert.equal(signedOutRes.verified, false)
  assert.equal(signedOutRes.readinessLevels.installed.state, 'verified')
  assert.equal(signedOutRes.readinessLevels.authenticated.state, 'failed')

  // 4. Mac offline while Cloud is connected -> asking about Mac reports Mac offline with ZERO silent failover to Server!
  const ctxMacOfflineCloudReady = buildMockCodingCtx({
    forgeEnabled: true,
    selectedMacId: 'mac-dev-3',
    macDevices: [{ id: 'mac-dev-3', online: false, capabilities: ['coding_antigravity'] }],
    cloudInspectResult: { enabled: true, connected: true, selected: true },
  })
  const offlineMacRes = await codingAccess(ctxMacOfflineCloudReady, 'u1', { live: true, targetDevice: 'mac' })
  assert.equal(offlineMacRes.verified, false)
  assert.equal(offlineMacRes.local, 'offline')
  assert.equal(offlineMacRes.silentFailover, false)
  assert.match(offlineMacRes.answer, /آفلاین/u)
})
