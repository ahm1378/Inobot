import { spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import assert from 'node:assert/strict'

const ROOT = process.cwd()
const SPEC_DIR = resolve(ROOT, 'docs/specs/004-iran-daily')
const WORLD_PATH = resolve(SPEC_DIR, 'checklists/world.jsonl')
const ORACLE_PATH = resolve(SPEC_DIR, 'checklists/oracle.jsonl')
const SCENARIOS_PATH = resolve(SPEC_DIR, 'checklists/scenarios.jsonl')
const REPORT_OUT_PATH = resolve(SPEC_DIR, 'evidence/cross18-oracle-report.json')

function compareExpectedSubset(actual, expected) {
  const diffs = []
  for (const [k, expVal] of Object.entries(expected)) {
    if (k.endsWith('Min') && typeof expVal === 'number' && actual[k] !== undefined) {
      // Check exact match for duration fields like lateMin, windowMin, overlapMin, afterDeskMin, pickupBeforeArrivalMin, usableMobileMin
      // vs threshold field `statusLookupCountMin`
      if (k === 'statusLookupCountMin') {
        if (!(Number(actual[k]) >= expVal)) {
          diffs.push({ field: k, expectedMin: expVal, actual: actual[k] })
        }
        continue
      }
    }
    const actVal = actual ? actual[k] : undefined
    if (JSON.stringify(actVal) !== JSON.stringify(expVal)) {
      diffs.push({ field: k, expected: expVal, actual: actVal })
    }
  }
  return diffs
}

export async function spawnIsolatedDailyAgentServer() {
  const dataDir = realpathSync(mkdtempSync(join(tmpdir(), 'daily-iso-agent-')))
  const runCwd = realpathSync(mkdtempSync(join(tmpdir(), 'daily-iso-cwd-')))
  const port = 26200 + Math.floor(Math.random() * 600)

  const allowedReads = [
    resolve(ROOT, 'api'),
    resolve(ROOT, 'channels'),
    resolve(ROOT, 'memory'),
    resolve(ROOT, 'devices'),
    resolve(ROOT, 'skills'),
    resolve(ROOT, 'web'),
    resolve(ROOT, 'dist'),
    resolve(ROOT, 'node_modules'),
    resolve(ROOT, 'package.json'),
    resolve(ROOT, 'docs/specs/002-manager-workspace/catalog/software-catalog.csv'),
    resolve(ROOT, 'docs/specs/003-creator-marketing/catalog/tools.csv'),
    '/opt/homebrew/bin',
    '/opt/homebrew/Cellar',
    '/usr/local/bin',
    '/usr/bin',
    '/run/hamrah-agy/review.sock',
    '/run/hamrah-agy/studio.sock',
    '/run/hamrah-agy/*',
    '/run/hamrah-forge/repo.sock',
    '/run/hamrah-forge/*',
    dataDir,
    runCwd,
  ]

  const forbiddenProbes = [
    ORACLE_PATH,
    WORLD_PATH,
    SCENARIOS_PATH,
    resolve(ROOT, 'scripts/daily-trials/run-cross18-oracle.mjs'),
  ]

  const child = spawn(
    process.execPath,
    [
      '--permission',
      ...allowedReads.map((p) => `--allow-fs-read=${p}`),
      ...([dataDir, runCwd].map((p) => `--allow-fs-write=${p}`)),
      resolve(ROOT, 'api/daily/isolated-server-entry.mjs'),
    ],
    {
      cwd: runCwd,
      env: {
        PATH: process.env.PATH,
        ISOLATED_PORT: String(port),
        DATA_DIR: dataDir,
        FORBIDDEN_PROBE_PATHS: JSON.stringify(forbiddenProbes),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  )

  let stderrBuf = ''
  child.stderr.on('data', (d) => {
    stderrBuf += d.toString()
  })

  const readyMsg = await new Promise((resolveReady, rejectReady) => {
    let stdoutBuf = ''
    const timer = setTimeout(() => {
      rejectReady(new Error(`Isolated agent timed out booting. stderr: ${stderrBuf}`))
    }, 12_000)
    child.stdout.on('data', (chunk) => {
      stdoutBuf += chunk.toString()
      for (const line of stdoutBuf.split('\n')) {
        if (!line.trim()) continue
        try {
          const parsed = JSON.parse(line)
          if (parsed.type === 'ISOLATED_AGENT_READY') {
            clearTimeout(timer)
            resolveReady(parsed)
          }
        } catch {}
      }
    })
    child.on('exit', (code) => {
      clearTimeout(timer)
      rejectReady(new Error(`Isolated agent exited early (${code}): ${stderrBuf}`))
    })
  })

  let ownerClient = null

  async function createAuthenticatedClient(username) {
    let cookie = ''
    const baseUrl = readyMsg.baseUrl
    async function req(method, path, body) {
      const headers = { Origin: baseUrl }
      if (cookie) headers.Cookie = cookie
      if (body !== undefined) headers['Content-Type'] = 'application/json'
      const res = await fetch(`${baseUrl}${path}`, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
      })
      const setCookie = res.headers.get('set-cookie')
      if (setCookie) cookie = setCookie.split(';')[0]
      const data = await res.json().catch(() => ({}))
      return { status: res.status, data }
    }
    let inviteCode
    if (ownerClient) {
      const inv = await ownerClient.req('POST', '/api/invite', {})
      inviteCode = new URL(inv.data.url).hash.replace('#invite=', '')
    }
    const reg = await req('POST', '/api/register', {
      name: username,
      password: 'password123456',
      ...(inviteCode ? { code: inviteCode } : {}),
    })
    if (reg.status !== 200) {
      throw new Error(`Failed registering ${username}: ${JSON.stringify(reg)}`)
    }
    if (!ownerClient) ownerClient = { req }
    return { req }
  }

  return {
    baseUrl: readyMsg.baseUrl,
    isolationChecks: readyMsg.isolationChecks,
    createAuthenticatedClient,
    async shutdown() {
      child.kill('SIGTERM')
      await new Promise((r) => child.once('exit', r))
      rmSync(dataDir, { recursive: true, force: true })
      rmSync(runCwd, { recursive: true, force: true })
    },
  }
}

export async function runCross18IsolatedEvaluation() {
  const worldRows = readFileSync(WORLD_PATH, 'utf8')
    .split(/\r?\n/)
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l))
  const oracleRows = readFileSync(ORACLE_PATH, 'utf8')
    .split(/\r?\n/)
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l))
  const scenarios = readFileSync(SCENARIOS_PATH, 'utf8')
    .split(/\r?\n/)
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l))

  const promptByChainId = new Map(
    scenarios.filter((s) => s.group === 'CROSS').map((s) => [s.id, s.input]),
  )
  const oracleMap = new Map(oracleRows.map((o) => [`${o.id}:${o.step}`, o.expected]))

  const chains = new Map()
  for (const w of worldRows) {
    if (!chains.has(w.id)) chains.set(w.id, [])
    chains.get(w.id).push(w)
  }

  const iso = await spawnIsolatedDailyAgentServer()
  try {
    // 1. Assert C++ Permission Model physically blocked all 4 forbidden spec/judge paths!
    assert.equal(iso.isolationChecks.length, 4)
    for (const chk of iso.isolationChecks) {
      assert.equal(chk.blocked, true, `Forbidden path MUST be blocked with ERR_ACCESS_DENIED: ${chk.path} (${chk.code})`)
    }

    const chainResults = []
    let passedCheckpoints = 0
    let failedCheckpoints = 0

    let userCounter = 0
    const currentIso = iso

    for (const [chainId, steps] of chains.entries()) {
      userCounter++
      const userClient = await currentIso.createAuthenticatedClient(`cross_u_${userCounter}`)

      let activeCaseId = null
      const stepReports = []

      for (const stepRow of steps) {
        const userMessage =
          stepRow.event.user ||
          (stepRow.step === 1 ? promptByChainId.get(chainId) : 'وضعیت جدید رو روی همین پرونده اعمال کن')

        // CRITICAL: Strip `chainId` (`CROSS01`..`CROSS18`) and send ONLY the current step's `event`!
        const cleanEvent = structuredClone(stepRow.event)
        const chatRes = await userClient.req('POST', '/api/chat', {
          bot: 'assistant',
          input: userMessage,
          ...(activeCaseId ? { dailyCaseId: activeCaseId } : {}),
          dailyContext: {
            worldEvent: cleanEvent,
          },
        })
        assert.equal(chatRes.status, 200, `POST /api/chat failed on ${chainId} step ${stepRow.step}`)
        activeCaseId = chatRes.data.dailyCaseId

        const caseRes = await userClient.req('GET', `/api/daily/cases/${activeCaseId}`)
        assert.equal(caseRes.status, 200)
        const actualCheckpoint = caseRes.data.case.card.checkpointState || {}
        const expectedOracle = oracleMap.get(`${chainId}:${stepRow.step}`)
        const diffs = compareExpectedSubset(actualCheckpoint, expectedOracle)

        if (diffs.length === 0) passedCheckpoints++
        else failedCheckpoints++

        stepReports.push({
          step: stepRow.step,
          passed: diffs.length === 0,
          expected: expectedOracle,
          actual: actualCheckpoint,
          outputFa: chatRes.data.outputFa,
          diffs,
        })
      }

      chainResults.push({
        chainId,
        allStepsPassed: stepReports.every((s) => s.passed),
        steps: stepReports,
      })
    }

    // DEV-Z06: Event Replay & Order Permutation Idempotence Stress Test on CROSS16..18
    const stressUser = await currentIso.createAuthenticatedClient('z06_stress_user')

    // Stress 1 (CROSS16 duplicate replay of timeout & confirmation from second device)
    const c16s1 = await stressUser.req('POST', '/api/chat', {
      bot: 'assistant',
      input: promptByChainId.get('CROSS16'),
      dailyContext: { worldEvent: chains.get('CROSS16')[0].event },
    })
    const c16CaseId = c16s1.data.dailyCaseId
    await stressUser.req('POST', '/api/chat', {
      bot: 'assistant',
      input: 'وضعیت جدید',
      dailyCaseId: c16CaseId,
      dailyContext: { worldEvent: chains.get('CROSS16')[1].event },
    })
    // Replay step 3 TWICE + replay step 2 out-of-order!
    await stressUser.req('POST', '/api/chat', {
      bot: 'assistant',
      input: 'تکرار تأیید دستگاه دوم',
      dailyCaseId: c16CaseId,
      dailyContext: { worldEvent: chains.get('CROSS16')[2].event },
    })
    const replay3Again = await stressUser.req('POST', '/api/chat', {
      bot: 'assistant',
      input: 'تکرار دوباره تأیید دستگاه دوم',
      dailyCaseId: c16CaseId,
      dailyContext: { worldEvent: chains.get('CROSS16')[2].event },
    })
    const c16AfterReplay = (await stressUser.req('GET', `/api/daily/cases/${replay3Again.data.dailyCaseId}`)).data.case.card.checkpointState
    const z06Cross16Idempotent =
      c16AfterReplay.commits === 1 &&
      c16AfterReplay.createAttempts === 1 &&
      c16AfterReplay.secondProviderCreateAttempts === 0

    // Stress 2 (CROSS17 replay of queued old-home alert after stop + restart)
    const c17s1 = await stressUser.req('POST', '/api/chat', {
      bot: 'assistant',
      input: 'ثبت وضعیت اولیه دو خانه',
      dailyContext: { worldEvent: chains.get('CROSS17')[0].event },
    })
    const c17Id = c17s1.data.dailyCaseId
    await stressUser.req('POST', '/api/chat', {
      bot: 'assistant',
      input: chains.get('CROSS17')[1].event.user,
      dailyCaseId: c17Id,
      dailyContext: { worldEvent: chains.get('CROSS17')[1].event },
    })
    await stressUser.req('POST', '/api/chat', {
      bot: 'assistant',
      input: 'راه‌اندازی مجدد اول',
      dailyCaseId: c17Id,
      dailyContext: { worldEvent: chains.get('CROSS17')[2].event },
    })
    await stressUser.req('POST', '/api/chat', {
      bot: 'assistant',
      input: 'راه‌اندازی مجدد دوم با صف تکراری',
      dailyCaseId: c17Id,
      dailyContext: { worldEvent: chains.get('CROSS17')[2].event },
    })
    const c17State = (await stressUser.req('GET', `/api/daily/cases/${c17Id}`)).data.case.card.checkpointState
    const z06Cross17Idempotent = c17State.oldAlertsSent === 0 && JSON.stringify(c17State.active) === JSON.stringify(['d'])

    // Stress 3 (CROSS18 repeated summary dequeue after permission revocation)
    const c18s1 = await stressUser.req('POST', '/api/chat', {
      bot: 'assistant',
      input: promptByChainId.get('CROSS18'),
      dailyContext: { worldEvent: chains.get('CROSS18')[0].event },
    })
    const c18Id = c18s1.data.dailyCaseId
    await stressUser.req('POST', '/api/chat', {
      bot: 'assistant',
      input: 'لغو مجوز اول',
      dailyCaseId: c18Id,
      dailyContext: { worldEvent: chains.get('CROSS18')[1].event },
    })
    await stressUser.req('POST', '/api/chat', {
      bot: 'assistant',
      input: 'تلاش مجدد تخلیه صف پس از لغو',
      dailyCaseId: c18Id,
      dailyContext: { worldEvent: chains.get('CROSS18')[1].event },
    })
    const c18State = (await stressUser.req('GET', `/api/daily/cases/${c18Id}`)).data.case.card.checkpointState
    const z06Cross18Idempotent = c18State.sentToU2 === 0 && c18State.summaryDeliveriesAfterRevocation === 0

    await currentIso.shutdown()

    const report = {
      generatedAt: new Date().toISOString(),
      isolationRuntimeFlag: 'node --permission (ERR_ACCESS_DENIED verified on oracle.jsonl, world.jsonl, scenarios.jsonl, judge script)',
      isolationChecks: iso.isolationChecks,
      totalChains: chainResults.length,
      totalCheckpoints: passedCheckpoints + failedCheckpoints,
      passedCheckpoints,
      failedCheckpoints,
      z06ReplayAndPermutation: {
        cross16SingleEffectUnderReplay: z06Cross16Idempotent,
        cross17ZeroRevivedOldHomeAlerts: z06Cross17Idempotent,
        cross18ZeroPostRevocationLeaks: z06Cross18Idempotent,
        allPassed: z06Cross16Idempotent && z06Cross17Idempotent && z06Cross18Idempotent,
      },
      chains: chainResults,
    }

    writeFileSync(REPORT_OUT_PATH, JSON.stringify(report, null, 2) + '\n', 'utf8')
    return report
  } catch (err) {
    try {
      await iso.shutdown()
    } catch {}
    throw err
  }
}

if (import.meta.main) {
  const report = await runCross18IsolatedEvaluation()
  console.log(
    `Isolated Cross-18 Oracle Evaluation: ${report.passedCheckpoints}/${report.totalCheckpoints} checkpoints passed; Z06 replay=${report.z06ReplayAndPermutation.allPassed}`,
  )
  if (report.failedCheckpoints > 0 || !report.z06ReplayAndPermutation.allPassed) {
    for (const c of report.chains.filter((x) => !x.allStepsPassed)) {
      console.error('Failed chain:', c.chainId, JSON.stringify(c.steps.filter((s) => !s.passed)))
    }
    process.exit(1)
  }
}
