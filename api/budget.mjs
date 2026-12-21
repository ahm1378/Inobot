import { randomUUID } from 'node:crypto'
import { fail } from './store.mjs'

// Keep the reservation and the actual OpenRouter request on the same caps.
// Prompt and completion prices are USD per million tokens.
export const MAX_PRICE = Object.freeze({ prompt: 0.5, completion: 2, request: 0 })
// The higher input ceiling is used only for the opted-in specialist step.
// Reserve the identical per-token maximum sent to the provider.
export const SPECIALIST_PRICE=Object.freeze({prompt:0.7,completion:2,request:0})
export const MAX_TOKENS = 4096
export const outputLimit = project => project === true ? 8192 : MAX_TOKENS
const NANO = 1_000_000_000
const monthUTC = () => new Date().toISOString().slice(0, 7)

function monthlyLimit(value = '12') {
  const raw = String(value).trim()
  const [whole, fraction = ''] = raw.split('.')
  const amount = Number(whole) * NANO + Number(fraction.padEnd(9, '0'))
  if (!/^\d+(?:\.\d{1,9})?$/.test(raw) || !Number.isSafeInteger(amount)) {
    fail(500, 'سقف هزینهٔ ماهانه معتبر نیست.')
  }
  return amount
}

function checkOwner(uid) {
  if (typeof uid !== 'string' || !uid.trim() || !uid.isWellFormed() || uid.includes('\0')) {
    fail(400, 'شناسهٔ کاربر معتبر نیست.')
  }
}

function estimate(model, messages, tools, project, specialist) {
  const price=specialist?SPECIALIST_PRICE:MAX_PRICE
  // No online search suffixes, remote presets, managed tools or media on the shared key.
  if (typeof model !== 'string' || !/^[a-z0-9._/-]+$/i.test(model) ||
      !Array.isArray(messages) || messages.some(m => !m || (m.content != null && typeof m.content !== 'string') || m.images || m.audio) ||
      !Array.isArray(tools) || tools.some(t => t?.type !== 'function' || t.defer_loading)) {
    fail(400, 'اعتبار مشترک برای گفت‌وگوی متنی و ابزارهای همین برنامه است.')
  }
  const bytes = Buffer.byteLength(JSON.stringify({ model, messages, tools }), 'utf8')
  // Allow one token per UTF-8 byte plus room for provider templates and wrappers.
  const input = bytes + 2048 + 128 * (messages.length + tools.length)
  return Math.ceil((input * price.prompt + outputLimit(project) * price.completion) * (NANO / 1_000_000))
}

export function createBudget(db, { env = process.env } = {}) {
  const limit = monthlyLimit(env.MONTHLY_USD)
  db.exec(`
    CREATE TABLE IF NOT EXISTS budget_requests (
      id TEXT PRIMARY KEY, uid TEXT NOT NULL, month TEXT NOT NULL,
      created INTEGER NOT NULL, model TEXT NOT NULL,
      hold INTEGER NOT NULL CHECK(hold > 0),
      cost INTEGER CHECK(cost >= 0)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS budget_by_month ON budget_requests(uid, month, cost, hold);
  `)
  if(!db.prepare('PRAGMA table_info(budget_requests)').all().some(column=>column.name==='turn'))
    db.exec('ALTER TABLE budget_requests ADD COLUMN turn TEXT')
  db.exec('CREATE INDEX IF NOT EXISTS budget_by_turn ON budget_requests(uid,turn)')
  db.exec(`
    CREATE TABLE IF NOT EXISTS budget_attempts (
      attempt_id TEXT PRIMARY KEY,
      reservation_id TEXT,
      uid TEXT NOT NULL,
      turn TEXT,
      month TEXT NOT NULL,
      stage TEXT NOT NULL,
      model_requested TEXT NOT NULL,
      model_used TEXT,
      prompt_tokens INTEGER,
      completion_tokens INTEGER,
      cache_read_tokens INTEGER NOT NULL DEFAULT 0,
      cache_write_tokens INTEGER NOT NULL DEFAULT 0,
      latency_ms INTEGER NOT NULL DEFAULT 0,
      billed_nano INTEGER,
      auxiliary_nano INTEGER NOT NULL DEFAULT 0,
      cost_unknown INTEGER NOT NULL DEFAULT 0,
      settlement_status TEXT NOT NULL,
      status TEXT NOT NULL,
      created INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS budget_attempts_by_owner ON budget_attempts(uid, month, turn);
  `)
  const totals = db.prepare(`
    SELECT COALESCE(SUM(cost), 0) used, COALESCE(SUM(hold) FILTER (WHERE cost IS NULL), 0) reserved
    FROM budget_requests WHERE uid=? AND month=?
  `)
  const insert = db.prepare('INSERT INTO budget_requests (id,uid,month,created,model,hold,turn) VALUES (?,?,?,?,?,?,?)')
  const charge = db.prepare('UPDATE budget_requests SET cost=? WHERE id=? AND cost IS NULL')
  // A background project can span a month boundary. Its own limit never resets.
  const projectTotal = db.prepare('SELECT COALESCE(SUM(COALESCE(cost,hold)),0) amount FROM budget_requests WHERE uid=? AND turn=?')

  async function reserve(uid, { model, messages, tools = [], turn = null, project = false, turnLimitNano, specialist=false }) {
    checkOwner(uid)
    if (turnLimitNano !== undefined && (!Number.isSafeInteger(turnLimitNano) || turnLimitNano < 0 ||
        typeof turn !== 'string' || !turn.trim())) fail(400, 'سقف هزینهٔ کار معتبر نیست.')
    const hold = estimate(model, messages, tools, project, specialist)
    const id = randomUUID()
    // Take the writer lock before checking the remaining balance. No network
    // operation or await may occur between this check and the durable hold.
    db.exec('BEGIN IMMEDIATE')
    try {
      const month = monthUTC()
      const { used, reserved } = totals.get(uid, month)
      if (hold > limit - used - reserved) fail(429, 'اعتبار باقی‌ماندهٔ این ماه برای این درخواست کافی نیست.')
      if (turnLimitNano !== undefined && hold > turnLimitNano - projectTotal.get(uid, turn).amount)
        throw Object.assign(new Error('هزینهٔ احتمالی مرحلهٔ بعد از اعتبار باقی‌موندهٔ این کار بیشتره. فایل‌های ذخیره‌شده رو می‌تونی بگیری.'),
          { public:true, status:429, turnLimit:true })
      insert.run(id, uid, month, Date.now(), model, hold, turn)
      db.exec('COMMIT')
      return id
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }

  function settle(id, cost) {
    // Unknown billing stays reserved. Pass zero only for an explicitly free
    // completion or a confirmed rejection. Late and duplicate callbacks are safe.
    if (typeof id !== 'string' || !Number.isFinite(cost) || cost < 0) return false
    // Shift the decimal exponent before rounding. Direct multiplication
    // makes e.g. 0.000123 * 1e9 slightly greater than 123000 in binary.
    const [digits, power = '0'] = String(cost).split('e')
    const actual = Math.ceil(Number(`${digits}e${Number(power) + 9}`))
    if (!Number.isSafeInteger(actual)) return false
    return charge.run(actual, id).changes === 1
  }

  function summary(uid) {
    checkOwner(uid)
    const month = monthUTC()
    const { used, reserved } = totals.get(uid, month)
    return { limit: limit / NANO, used: used / NANO, reserved: reserved / NANO, month }
  }

  function attach(uid, turns){
    if(!turns.length)return turns
    const rows=db.prepare(`SELECT turn, COALESCE(SUM(cost),0) used, COALESCE(SUM(hold) FILTER(WHERE cost IS NULL),0) reserved
      FROM budget_requests WHERE uid=? AND turn IN (${turns.map(()=>'?').join(',')}) GROUP BY turn`)
      .all(uid,...turns.map(t=>t.id))
    const index=new Map(rows.map(r=>[r.turn,{used:r.used/NANO,reserved:r.reserved/NANO}]))
    return turns.map(t=>index.has(t.id)?{...t,spend:index.get(t.id)}:t)
  }

  function usdToNanoOrNull(cost) {
    if (typeof cost !== 'number' || !Number.isFinite(cost) || cost < 0) return null
    const [digits, power = '0'] = String(cost).split('e')
    const actual = Math.ceil(Number(`${digits}e${Number(power) + 9}`))
    return Number.isSafeInteger(actual) ? actual : null
  }

  // Record a zero-PII attempt row (`T005`, `T006`, `contracts/economics.md`).
  // Duplicate `attemptId` calls are ignored (`INSERT OR IGNORE`) so retries/late callbacks never double-count.
  function recordAttempt(uid, attempt = {}) {
    checkOwner(uid)
    const attemptId = typeof attempt.attemptId === 'string' && attempt.attemptId.trim() ? attempt.attemptId : randomUUID()
    const billedNano = usdToNanoOrNull(attempt.settledCostUsd)
    const auxNano = usdToNanoOrNull(attempt.auxiliaryCostUsd ?? 0) ?? 0
    const costUnknown = attempt.costUnknown === true || (billedNano === null && attempt.settlementStatus !== 'rejected_free') ? 1 : 0
    const res = db.prepare(`
      INSERT OR IGNORE INTO budget_attempts (
        attempt_id, reservation_id, uid, turn, month, stage, model_requested, model_used,
        prompt_tokens, completion_tokens, cache_read_tokens, cache_write_tokens,
        latency_ms, billed_nano, auxiliary_nano, cost_unknown, settlement_status, status, created
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      attemptId,
      typeof attempt.reservationId === 'string' ? attempt.reservationId : null,
      uid,
      typeof attempt.turn === 'string' ? attempt.turn : null,
      monthUTC(),
      String(attempt.stage || 'inference').slice(0, 60),
      String(attempt.modelRequested || 'unknown').slice(0, 180),
      typeof attempt.modelUsed === 'string' ? attempt.modelUsed.slice(0, 180) : null,
      Number.isSafeInteger(attempt.tokenUsage?.promptTokens) ? attempt.tokenUsage.promptTokens : null,
      Number.isSafeInteger(attempt.tokenUsage?.completionTokens) ? attempt.tokenUsage.completionTokens : null,
      Number.isSafeInteger(attempt.tokenUsage?.cacheReadTokens) ? attempt.tokenUsage.cacheReadTokens : 0,
      Number.isSafeInteger(attempt.tokenUsage?.cacheWriteTokens) ? attempt.tokenUsage.cacheWriteTokens : 0,
      Number.isFinite(attempt.latencyMs) ? Math.max(0, Math.round(attempt.latencyMs)) : 0,
      billedNano,
      auxNano,
      costUnknown,
      String(attempt.settlementStatus || (costUnknown ? 'unknown_reserved' : 'settled')).slice(0, 40),
      String(attempt.status || 'ok').slice(0, 40),
      Date.now(),
    )
    return res.changes === 1
  }

  // Two-column economic report (`directBilledUsd` vs `allocatedFullCostUsd`).
  // Never coerces unknown costs to 0: if any hold/attempt is unsettled, `exactCostKnown` is false and `directBilledUsd` is reported alongside `unsettledReservedUsd` and `unknownAttemptsCount` (`contracts/economics.md`).
  function ledgerReport(uid, { turn = null, month = monthUTC(), allocatedInfraShareUsd = 0, billingFeeRate = 0.055 } = {}) {
    checkOwner(uid)
    const reqFilter = turn ? 'uid=? AND turn=?' : 'uid=? AND month=?'
    const reqArg = turn || month
    const reqTotals = db.prepare(`
      SELECT
        COUNT(*) AS reservationsCount,
        COALESCE(SUM(cost), 0) AS settledNano,
        COALESCE(SUM(hold) FILTER (WHERE cost IS NULL), 0) AS unsettledHoldNano,
        COUNT(*) FILTER (WHERE cost IS NULL) AS unsettledCount
      FROM budget_requests WHERE ${reqFilter}
    `).get(uid, reqArg)

    const attTotals = db.prepare(`
      SELECT
        COUNT(*) AS attemptsCount,
        COALESCE(SUM(billed_nano), 0) AS attemptBilledNano,
        COALESCE(SUM(auxiliary_nano), 0) AS auxiliaryNano,
        COUNT(*) FILTER (WHERE cost_unknown = 1) AS unknownAttemptsCount,
        COALESCE(SUM(prompt_tokens), 0) AS promptTokens,
        COALESCE(SUM(completion_tokens), 0) AS completionTokens,
        COALESCE(SUM(cache_read_tokens), 0) AS cacheReadTokens,
        COALESCE(SUM(cache_write_tokens), 0) AS cacheWriteTokens
      FROM budget_attempts WHERE ${reqFilter}
    `).get(uid, reqArg)

    // Use settled reservation total (or attemptBilledNano when non-pool attempts were logged) without ever double-counting reservation + attempt!
    const settledModelNano = Math.max(reqTotals.settledNano, attTotals.attemptBilledNano)
    const hasUnknown = reqTotals.unsettledCount > 0 || attTotals.unknownAttemptsCount > 0
    const infraUnknown = allocatedInfraShareUsd === null || !Number.isFinite(allocatedInfraShareUsd)

    const knownDirectUsd = settledModelNano / NANO
    const auxiliaryUsd = attTotals.auxiliaryNano / NANO
    const unsettledReservedUsd = reqTotals.unsettledHoldNano / NANO

    return {
      exactCostKnown: !hasUnknown && !infraUnknown,
      directBilledUsd: hasUnknown ? null : knownDirectUsd,
      knownDirectBilledUsd: knownDirectUsd,
      allocatedFullCostUsd:
        hasUnknown || infraUnknown
          ? null
          : Number((knownDirectUsd * (1 + billingFeeRate) + auxiliaryUsd + allocatedInfraShareUsd).toFixed(9)),
      unsettledReservedUsd,
      unsettledReservationsCount: reqTotals.unsettledCount,
      unknownAttemptsCount: attTotals.unknownAttemptsCount,
      attemptsCount: attTotals.attemptsCount,
      tokenSummary: {
        promptTokens: attTotals.promptTokens,
        completionTokens: attTotals.completionTokens,
        cacheReadTokens: attTotals.cacheReadTokens,
        cacheWriteTokens: attTotals.cacheWriteTokens,
      },
    }
  }

  return { reserve, settle, summary, attach, recordAttempt, ledgerReport }
}
