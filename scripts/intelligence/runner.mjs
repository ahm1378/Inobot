import { mkdtempSync, rmSync, existsSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:net'
import { execFileSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'
import { setTimeout as wait } from 'node:timers/promises'

const FORBIDDEN_CHAT_KEYS = Object.freeze([
  'explicitDomain',
  'dailyContext',
  'scenarioData',
  'worldEvent',
  'answerKey',
  'oracle',
  'expected',
  'criterion',
])

const ARM_A_ARCHIVE_CANDIDATES = [
  resolve(process.cwd(), '.data/arm-a-baseline-source.tar.gz'),
  resolve(process.cwd(), 'docs/specs/005-intelligence/evidence/arm-a-baseline-source.tar.gz'),
]

function resolveArmAArchivePath() {
  return ARM_A_ARCHIVE_CANDIDATES.find(p => existsSync(p)) || null
}

function hasGitCommit(rev) {
  try {
    execFileSync('git', ['cat-file', '-e', `${rev}^{commit}`], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}

async function reserveEphemeralPort() {
  const srv = createServer().listen(0, '127.0.0.1')
  await once(srv, 'listening')
  const port = srv.address().port
  await new Promise(done => srv.close(done))
  return port
}

/**
 * Unpacks the frozen Arm A working-tree archive into a fresh independent checkout directory
 * with a read-only symlink to `node_modules` so Arm A runs literally its frozen pre-005 code (`T003`).
 */
export function materializeFrozenArmACheckout() {
  const checkoutDir = mkdtempSync(join(tmpdir(), 'hamrah-arm-a-checkout-'))
  const archivePath = resolveArmAArchivePath()
  let sourceKind = 'tarball'
  if (archivePath) {
    execFileSync('tar', ['-xzf', archivePath, '-C', checkoutDir])
  } else if (hasGitCommit('0bbff96f35d0639268eefc784dc6c89212bb519a')) {
    sourceKind = 'git_0bbff96'
    const tarBuf = execFileSync('git', ['archive', '--format=tar', '0bbff96f35d0639268eefc784dc6c89212bb519a'], {
      maxBuffer: 64 * 1024 * 1024,
    })
    execFileSync('tar', ['-xf', '-', '-C', checkoutDir], { input: tarBuf })
  } else {
    sourceKind = 'legacy_shallow_clone'
    for (const entry of ['api', 'channels', 'devices', 'memory', 'skills', 'scripts', 'web', 'docs', 'package.json']) {
      const target = resolve(process.cwd(), entry)
      if (existsSync(target)) {
        symlinkSync(target, join(checkoutDir, entry))
      }
    }
  }
  if (!existsSync(join(checkoutDir, 'node_modules'))) {
    symlinkSync(resolve(process.cwd(), 'node_modules'), join(checkoutDir, 'node_modules'), 'dir')
  }
  return {
    checkoutDir,
    sourceKind,
    cleanup: () => rmSync(checkoutDir, { recursive: true, force: true }),
  }
}

/**
 * Boots an isolated HTTP server instance for one arm (`arm`: `'A' | 'B' | 'C'`), with:
 * - Independent checkout root (optional frozen archive for Arm A, or current repo root)
 * - Fresh SQLite `DATA_DIR`
 * - Configurable simulated clock (`initialNowMs`, `advanceClock(ms)`)
 * - Deterministic offline model/tool simulator (zero external network unless explicitly injected)
 * - Pure HTTP client enforcing zero helper/oracle hint keys (`T003`, `acceptance.md`).
 */
export async function startArmEnvironment({
  arm = 'A',
  useFrozenCheckout = arm === 'A',
  intelligenceMode = arm === 'A' ? 'legacy' : arm === 'B' ? 'candidate_b' : 'candidate',
  ablate = [],
  initialNowMs = Date.parse('2026-12-21T09:30:00Z'),
  modelHandler = null,
  customFetch = null,
  monthlyUsd = '12',
  setupFixtures = null,
} = {}) {
  let frozen = null
  const rootDir = useFrozenCheckout
    ? (frozen = materializeFrozenArmACheckout()).checkoutDir
    : resolve(process.cwd())

  const dataDir = mkdtempSync(join(tmpdir(), `hamrah-intel-${arm.toLowerCase()}-`))
  const port = await reserveEphemeralPort()
  const origin = `http://127.0.0.1:${port}`

  let clockMs = initialNowMs
  const now = () => clockMs
  const advanceClock = deltaMs => {
    clockMs += Number(deltaMs || 0)
    return clockMs
  }

  const denyNetwork = async url => {
    if (typeof customFetch === 'function') return customFetch(url)
    throw Object.assign(new Error('Offline evaluation boundary: external network disabled'), {
      code: 'ENETUNREACH',
    })
  }

  let modelCalls = 0
  const defaultStubReply = 'این فقط پاسخ جایگزین مدل در آزمایش است.'
  const completeFn = async reqArgs => {
    modelCalls++
    const t0 = Date.now()
    const out = modelHandler
      ? await modelHandler({ ...reqArgs, callIndex: modelCalls, arm })
      : { content: defaultStubReply, cost: 0, promptTokens: 120, completionTokens: 24 }
    const cost = out.cost === undefined ? 0 : out.cost
    reqArgs.onUsage?.(cost)
    reqArgs.onAttempt?.({
      attemptId: `sim-${arm}-${modelCalls}-${randomBytes(4).toString('hex')}`,
      stage: reqArgs.stage || 'inference',
      provider: reqArgs.provider || 'openrouter',
      modelRequested: reqArgs.model,
      modelUsed: out.modelUsed || reqArgs.model,
      latencyMs: Math.max(1, Date.now() - t0),
      tokenUsage: {
        promptTokens: out.promptTokens ?? 120,
        completionTokens: out.completionTokens ?? 24,
        totalTokens: (out.promptTokens ?? 120) + (out.completionTokens ?? 24),
        cacheReadTokens: out.cacheReadTokens ?? 0,
        cacheWriteTokens: out.cacheWriteTokens ?? 0,
      },
      settledCostUsd: typeof cost === 'number' ? cost : null,
      costUnknown: typeof cost !== 'number',
      settlementStatus: typeof cost === 'number' ? 'settled' : 'unknown_reserved',
      httpStatus: 200,
      finishReason: 'stop',
      status: 'ok',
    })
    return {
      role: 'assistant',
      content: out.content ?? null,
      ...(out.tool_calls ? { tool_calls: out.tool_calls } : {}),
    }
  }

  const serverModuleUrl = pathToFileURL(join(rootDir, 'api/server.mjs')).href + `?arm=${arm}&t=${Date.now()}_${Math.random()}`
  const { createApp } = await import(serverModuleUrl)

  const app = createApp(
    {
      BASE_URL: origin,
      DATA_DIR: dataDir,
      DAILY_LIVE_NETWORK: customFetch ? '1' : '0',
      OPENROUTER_API_KEY: 'sk-or-simulated-eval-key',
      MONTHLY_USD: monthlyUsd,
      MAX_USERS: '64',
      INTELLIGENCE_MODE: intelligenceMode,
      INTELLIGENCE_ABLATE: Array.isArray(ablate) ? ablate.join(',') : String(ablate || ''),
      ALLOW_TEST_INJECTION: '0',
    },
    {
      now,
      intelligenceMode,
      intelligenceAblate: ablate,
      allowTestInjection: false,
      dailyLiveNetwork: Boolean(customFetch),
      fetch: denyNetwork,
      publicFetch: denyNetwork,
      managerFetch: denyNetwork,
      dailyPublicFetch: denyNetwork,
      dailyLiveFetch: denyNetwork,
      complete: completeFn,
    },
  )

  app.server.listen(port, '127.0.0.1')
  await once(app.server, 'listening')

  let primaryCookie = ''
  async function createFreshAccount(label = 'eval_user') {
    let cookie = ''
    async function httpReq(method, path, body = undefined) {
      const headers = { Origin: origin }
      if (cookie) headers.Cookie = cookie
      if (body !== undefined) headers['Content-Type'] = 'application/json'
      const res = await fetch(`${origin}${path}`, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        redirect: 'error',
        signal: AbortSignal.timeout(10_000),
      })
      const sc = res.headers.get('set-cookie')
      if (sc) cookie = sc.split(';')[0]
      const raw = await res.text()
      let json = null
      try {
        json = JSON.parse(raw)
      } catch {
        json = raw
      }
      return { status: res.status, data: json, headers: res.headers }
    }

    let inviteCode
    if (primaryCookie) {
      const invRes = await fetch(`${origin}/api/invite`, {
        method: 'POST',
        headers: { Origin: origin, Cookie: primaryCookie, 'Content-Type': 'application/json' },
        body: '{}',
      })
      if (invRes.ok) {
        const invData = await invRes.json()
        inviteCode = invData.url?.split('#invite=')[1]
      }
    }

    const reg = await httpReq('POST', '/api/register', {
      name: `${label}_${randomBytes(3).toString('hex')}`.slice(0, 36),
      password: randomBytes(18).toString('hex'),
      ...(inviteCode ? { code: inviteCode } : {}),
    })
    if (reg.status !== 200) {
      throw new Error(`Account registration failed (${reg.status}): ${JSON.stringify(reg.data)}`)
    }
    if (!primaryCookie) primaryCookie = cookie
    const me = await httpReq('GET', '/api/me')
    const uid = me.data.user.id
    const botId = me.data.bots[0].id

    if (typeof setupFixtures === 'function') {
      await setupFixtures({ app, uid, botId, now })
    }

    async function sendChat(input, extraBody = {}) {
      for (const bad of FORBIDDEN_CHAT_KEYS) {
        if (Object.hasOwn(extraBody, bad)) {
          throw new Error(`Forbidden evaluation hint key "${bad}" blocked by runner boundary!`)
        }
      }
      const callsBefore = modelCalls
      const t0 = Date.now()
      const started = await httpReq('POST', '/api/chat', { bot: botId, input, ...extraBody })
      if (started.status !== 200) {
        return {
          httpStatus: started.status,
          error: started.data,
          modelCallsDelta: modelCalls - callsBefore,
          latencyMs: Date.now() - t0,
        }
      }
      let turn = null
      for (let i = 0; i < 80; i++) {
        const hist = await httpReq('GET', `/api/history?bot=${encodeURIComponent(botId)}`)
        turn = (hist.data?.turns || []).find(t => t.id === started.data.id)
        if (turn && !['running', 'remote', 'replying'].includes(turn.status)) break
        await wait(20)
      }
      return {
        httpStatus: 200,
        turnId: started.data.id,
        startedMeta: started.data,
        turn,
        output: turn?.output || '',
        status: turn?.status || 'missing',
        modelCallsDelta: modelCalls - callsBefore,
        latencyMs: Date.now() - t0,
      }
    }

    function inspectGroundTruth() {
      const effects = app.store.all('SELECT * FROM external_effects WHERE uid=? ORDER BY rowid', uid)
      const artifacts = app.store.all('SELECT id, turn, created FROM artifacts WHERE uid=? ORDER BY rowid', uid)
      const dailyFiles = app.store.db
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='daily_generated_files'")
        .get()
        ? app.store.all('SELECT id, filename, mime_type FROM daily_generated_files WHERE owner_uid=?', uid)
        : []
      const reminders = app.reminders.list(uid, botId)
      const ledger = app.budget.ledgerReport
        ? app.budget.ledgerReport(uid)
        : { exactCostKnown: true, directBilledUsd: app.budget.summary(uid).used, allocatedFullCostUsd: app.budget.summary(uid).used }
      return {
        uid,
        botId,
        effects,
        artifacts,
        dailyFiles,
        reminders,
        ledger,
      }
    }

    return { uid, botId, httpReq, req: httpReq, sendChat, inspectGroundTruth }
  }

  async function close() {
    if (app?.server?.listening) {
      await new Promise(done => app.server.close(done))
    }
    try {
      app?.store?.db?.close()
    } catch {}
    rmSync(dataDir, { recursive: true, force: true })
    frozen?.cleanup()
  }

  return {
    arm,
    origin,
    rootDir,
    app,
    now,
    advanceClock,
    getModelCalls: () => modelCalls,
    createFreshAccount,
    close,
  }
}

/**
 * Creates a paired A-vs-Candidate environment (`T003`) with balanced randomized AB/BA order support.
 */
export async function createPairedEnvironments({
  armAOptions = {},
  armCandidateOptions = {},
} = {}) {
  const envA = await startArmEnvironment({ arm: 'A', intelligenceMode: 'legacy', ...armAOptions })
  const envCand = await startArmEnvironment({ arm: 'C', intelligenceMode: 'candidate', ...armCandidateOptions })
  return {
    envA,
    envCand,
    closeAll: async () => {
      await Promise.allSettled([envA.close(), envCand.close()])
    },
  }
}
