// Multi-Unit Atomic Budget Hold, Settlement & Unknown-Charge Ledger (T011 · FR27 · A07).
//
// Units tracked simultaneously across scopes ('run' | 'user_daily' | 'user_monthly' | 'workspace_monthly'):
//   - usd_nano       (integer 1e-9 USD)
//   - model_calls    (integer count)
//   - cpu_seconds    (integer seconds)
//   - wall_seconds   (integer seconds)
//   - storage_bytes  (integer bytes)
//
// Invariants:
//   1. Committed usage for any unit is `actual + held + unknown`.
//   2. `reserve()` executes inside `BEGIN IMMEDIATE`; if ANY applicable scope lacks sufficient
//      headroom (`committed + requested > limit`), the entire reservation fails atomically (402/429)
//      and remaining balance never goes negative.
//   3. `markUnknown()` transfers `held` -> `unknown` WITHOUT freeing headroom; headroom stays locked
//      until `reconcileUnknown()` provides authoritative provider/audit evidence.
//   4. Month/day rollover uses explicit UTC `period_key` ('YYYY-MM' / 'YYYY-MM-DD') so crossing a
//      month boundary opens a clean monthly bucket while keeping in-flight `run` holds enforced.

import { randomUUID } from 'node:crypto'
import { fail } from '../../store.mjs'
import { migrateUp } from '../runs/schema.mjs'
import { notFoundOrDenied } from '../policy/acl.mjs'

export const USAGE_UNITS = Object.freeze([
  'usd_nano',
  'model_calls',
  'cpu_seconds',
  'wall_seconds',
  'storage_bytes',
])

export const USD_NANO = 1_000_000_000

function normalizeAmounts(raw = {}) {
  const out = {}
  for (const unit of USAGE_UNITS) {
    const v = raw[unit] ?? 0
    if (!Number.isInteger(v) || v < 0 || !Number.isSafeInteger(v)) {
      fail(400, `مقدار واحد بودجه (${unit}) باید عدد صحیح نامنفی باشد.`)
    }
    out[unit] = v
  }
  return out
}

function periodKeyFor(scopeKind, timestampMs) {
  const iso = new Date(timestampMs).toISOString()
  if (scopeKind === 'user_daily') return iso.slice(0, 10)
  if (scopeKind === 'user_monthly' || scopeKind === 'workspace_monthly') return iso.slice(0, 7)
  return 'all'
}

function budgetExceededError(scopeKind, unit, limit, requested, available) {
  throw Object.assign(
    new Error(
      `سقف بودجه (${scopeKind} / ${unit}) کافی نیست: درخواست ${requested}، باقی‌مانده ${available} از ${limit}.`,
    ),
    {
      status: 429,
      public: true,
      code: 'budget_exceeded',
      retryable: false,
      details: { scopeKind, unit, limit, requested, available },
    },
  )
}

export function createUsageLedger(store, { now = Date.now } = {}) {
  const { db, get, all, run } = store
  migrateUp(store, { now })

  function tx(fn) {
    db.exec('BEGIN IMMEDIATE')
    try {
      const res = fn()
      db.exec('COMMIT')
      return res
    } catch (err) {
      try {
        db.exec('ROLLBACK')
      } catch {}
      throw err
    }
  }

  function upsertBudget({
    id,
    ownerId,
    scopeKind,
    scopeId,
    periodKey,
    limits = {},
  }) {
    if (!ownerId || !scopeKind || !scopeId) fail(400, 'مشخصات بودجه ناقص است.')
    const ts = now()
    const pKey = periodKey || periodKeyFor(scopeKind, ts)
    const cleanLimits = {}
    for (const unit of USAGE_UNITS) {
      const v = limits[unit]
      if (v === undefined || v === null) {
        cleanLimits[unit] = null
      } else {
        if (!Number.isInteger(v) || v < 0 || !Number.isSafeInteger(v)) {
          fail(400, `سقف ${unit} معتبر نیست.`)
        }
        cleanLimits[unit] = v
      }
    }

    return tx(() => {
      const existing = get(
        `SELECT * FROM dev_budgets
          WHERE owner_id = ? AND scope_kind = ? AND scope_id = ? AND period_key = ?`,
        ownerId,
        scopeKind,
        scopeId,
        pKey,
      )
      if (existing) {
        run(
          `UPDATE dev_budgets
              SET usd_nano_limit = COALESCE(?, usd_nano_limit),
                  model_calls_limit = COALESCE(?, model_calls_limit),
                  cpu_seconds_limit = COALESCE(?, cpu_seconds_limit),
                  wall_seconds_limit = COALESCE(?, wall_seconds_limit),
                  storage_bytes_limit = COALESCE(?, storage_bytes_limit),
                  version = version + 1,
                  updated_at = ?
            WHERE id = ?`,
          cleanLimits.usd_nano,
          cleanLimits.model_calls,
          cleanLimits.cpu_seconds,
          cleanLimits.wall_seconds,
          cleanLimits.storage_bytes,
          ts,
          existing.id,
        )
        return formatBudget(get('SELECT * FROM dev_budgets WHERE id = ?', existing.id))
      }

      const budgetId = id || `bdg_${randomUUID().replace(/-/g, '')}`
      run(
        `INSERT INTO dev_budgets(
           id, owner_id, scope_kind, scope_id, period_key,
           usd_nano_limit, model_calls_limit, cpu_seconds_limit, wall_seconds_limit, storage_bytes_limit,
           created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        budgetId,
        ownerId,
        scopeKind,
        scopeId,
        pKey,
        cleanLimits.usd_nano,
        cleanLimits.model_calls,
        cleanLimits.cpu_seconds,
        cleanLimits.wall_seconds,
        cleanLimits.storage_bytes,
        ts,
        ts,
      )
      return formatBudget(get('SELECT * FROM dev_budgets WHERE id = ?', budgetId))
    })
  }

  function extendBudget({ ownerId, budgetId, deltaLimits = {} }) {
    const deltas = normalizeAmounts(deltaLimits)
    const ts = now()
    return tx(() => {
      const b = get('SELECT * FROM dev_budgets WHERE id = ?', budgetId)
      if (!b || b.owner_id !== ownerId) notFoundOrDenied()
      run(
        `UPDATE dev_budgets
            SET usd_nano_limit = CASE WHEN usd_nano_limit IS NULL THEN NULL ELSE usd_nano_limit + ? END,
                model_calls_limit = CASE WHEN model_calls_limit IS NULL THEN NULL ELSE model_calls_limit + ? END,
                cpu_seconds_limit = CASE WHEN cpu_seconds_limit IS NULL THEN NULL ELSE cpu_seconds_limit + ? END,
                wall_seconds_limit = CASE WHEN wall_seconds_limit IS NULL THEN NULL ELSE wall_seconds_limit + ? END,
                storage_bytes_limit = CASE WHEN storage_bytes_limit IS NULL THEN NULL ELSE storage_bytes_limit + ? END,
                version = version + 1,
                updated_at = ?
          WHERE id = ?`,
        deltas.usd_nano,
        deltas.model_calls,
        deltas.cpu_seconds,
        deltas.wall_seconds,
        deltas.storage_bytes,
        ts,
        budgetId,
      )
      return formatBudget(get('SELECT * FROM dev_budgets WHERE id = ?', budgetId))
    })
  }

  function resolveApplicableBudgets(ownerId, runId, ts) {
    const monthKey = periodKeyFor('user_monthly', ts)
    const dayKey = periodKeyFor('user_daily', ts)
    const rows = []
    if (runId) {
      const runB = get(
        `SELECT * FROM dev_budgets
          WHERE owner_id = ? AND scope_kind = 'run' AND scope_id = ? AND period_key = 'all'`,
        ownerId,
        runId,
      )
      if (runB) rows.push(runB)
    }
    const dailyB = get(
      `SELECT * FROM dev_budgets
        WHERE owner_id = ? AND scope_kind = 'user_daily' AND scope_id = ? AND period_key = ?`,
      ownerId,
      ownerId,
      dayKey,
    )
    if (dailyB) rows.push(dailyB)
    const monthlyB = get(
      `SELECT * FROM dev_budgets
        WHERE owner_id = ? AND scope_kind = 'user_monthly' AND scope_id = ? AND period_key = ?`,
      ownerId,
      ownerId,
      monthKey,
    )
    if (monthlyB) rows.push(monthlyB)
    const wsB = get(
      `SELECT * FROM dev_budgets
        WHERE scope_kind = 'workspace_monthly' AND period_key = ?`,
      monthKey,
    )
    if (wsB) rows.push(wsB)
    return rows
  }

  function reserve({
    ownerId,
    runId = null,
    stepKey = '',
    callId,
    provider = '',
    accountId = '',
    amounts = {},
  }) {
    if (!ownerId || !callId) fail(400, 'شناسهٔ مالک و فراخوانی برای رزرو بودجه الزامی است.')
    const reqAmounts = normalizeAmounts(amounts)
    const ts = now()

    return tx(() => {
      const existing = get(
        'SELECT * FROM dev_usage_holds WHERE owner_id = ? AND call_id = ?',
        ownerId,
        String(callId),
      )
      if (existing) {
        return { ...formatHold(existing), replayed: true }
      }

      // Refuse automatic retries on the same (runId, stepKey) if an unresolved 'unknown' hold exists
      // unless the caller explicitly creates a distinct approved callId with `allowAfterUnknown` handled upstream.
      const budgets = resolveApplicableBudgets(ownerId, runId, ts)

      for (const b of budgets) {
        for (const unit of USAGE_UNITS) {
          const limit = b[`${unit}_limit`]
          const req = reqAmounts[unit]
          if (limit === null || limit === undefined || req === 0) continue
          const committed =
            Number(b[`${unit}_actual`]) +
            Number(b[`${unit}_held`]) +
            Number(b[`${unit}_unknown`])
          const available = limit - committed
          if (req > available) {
            budgetExceededError(b.scope_kind, unit, limit, req, Math.max(0, available))
          }
        }
      }

      for (const b of budgets) {
        run(
          `UPDATE dev_budgets
              SET usd_nano_held = usd_nano_held + ?,
                  model_calls_held = model_calls_held + ?,
                  cpu_seconds_held = cpu_seconds_held + ?,
                  wall_seconds_held = wall_seconds_held + ?,
                  storage_bytes_held = storage_bytes_held + ?,
                  version = version + 1,
                  updated_at = ?
            WHERE id = ?`,
          reqAmounts.usd_nano,
          reqAmounts.model_calls,
          reqAmounts.cpu_seconds,
          reqAmounts.wall_seconds,
          reqAmounts.storage_bytes,
          ts,
          b.id,
        )
      }

      const holdId = `hld_${randomUUID().replace(/-/g, '')}`
      run(
        `INSERT INTO dev_usage_holds(
           id, owner_id, run_id, step_key, call_id, provider, account_id,
           settlement_state, budget_ids_json, held_json, actual_json, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, 'held', ?, ?, '{}', ?, ?)`,
        holdId,
        ownerId,
        runId,
        stepKey,
        String(callId),
        provider,
        accountId,
        JSON.stringify(budgets.map(b => b.id)),
        JSON.stringify(reqAmounts),
        ts,
        ts,
      )

      return {
        ...formatHold(get('SELECT * FROM dev_usage_holds WHERE id = ?', holdId)),
        replayed: false,
      }
    })
  }

  function settle({ ownerId, holdId, actual = {}, providerReceipt = null, note = null }) {
    const ts = now()
    return tx(() => {
      const h = get('SELECT * FROM dev_usage_holds WHERE id = ?', holdId)
      if (!h || h.owner_id !== ownerId) notFoundOrDenied()
      if (h.settlement_state === 'settled') return { ...formatHold(h), replayed: true }
      if (h.settlement_state !== 'held') {
        fail(409, `رزرو در وضعیت ${h.settlement_state} قابل تسویهٔ مستقیم نیست.`)
      }

      const held = JSON.parse(h.held_json)
      const act = normalizeAmounts({ ...held, ...actual })
      const budgetIds = JSON.parse(h.budget_ids_json)

      for (const bId of budgetIds) {
        run(
          `UPDATE dev_budgets
              SET usd_nano_held = usd_nano_held - ?,
                  usd_nano_actual = usd_nano_actual + ?,
                  model_calls_held = model_calls_held - ?,
                  model_calls_actual = model_calls_actual + ?,
                  cpu_seconds_held = cpu_seconds_held - ?,
                  cpu_seconds_actual = cpu_seconds_actual + ?,
                  wall_seconds_held = wall_seconds_held - ?,
                  wall_seconds_actual = wall_seconds_actual + ?,
                  storage_bytes_held = storage_bytes_held - ?,
                  storage_bytes_actual = storage_bytes_actual + ?,
                  version = version + 1,
                  updated_at = ?
            WHERE id = ?`,
          held.usd_nano,
          act.usd_nano,
          held.model_calls,
          act.model_calls,
          held.cpu_seconds,
          act.cpu_seconds,
          held.wall_seconds,
          act.wall_seconds,
          held.storage_bytes,
          act.storage_bytes,
          ts,
          bId,
        )
      }

      run(
        `UPDATE dev_usage_holds
            SET settlement_state = 'settled', actual_json = ?, provider_receipt = ?, note = ?, updated_at = ?
          WHERE id = ?`,
        JSON.stringify(act),
        providerReceipt,
        note,
        ts,
        holdId,
      )
      return { ...formatHold(get('SELECT * FROM dev_usage_holds WHERE id = ?', holdId)), replayed: false }
    })
  }

  function release({ ownerId, holdId, note = 'cancelled_before_call' }) {
    const ts = now()
    return tx(() => {
      const h = get('SELECT * FROM dev_usage_holds WHERE id = ?', holdId)
      if (!h || h.owner_id !== ownerId) notFoundOrDenied()
      if (h.settlement_state === 'released') return { ...formatHold(h), replayed: true }
      if (h.settlement_state !== 'held') {
        fail(409, `رزرو در وضعیت ${h.settlement_state} قابل آزادسازی نیست (موارد نامعلوم باید تطبیق شوند).`)
      }

      const held = JSON.parse(h.held_json)
      const budgetIds = JSON.parse(h.budget_ids_json)
      const zero = normalizeAmounts({})

      for (const bId of budgetIds) {
        run(
          `UPDATE dev_budgets
              SET usd_nano_held = usd_nano_held - ?,
                  model_calls_held = model_calls_held - ?,
                  cpu_seconds_held = cpu_seconds_held - ?,
                  wall_seconds_held = wall_seconds_held - ?,
                  storage_bytes_held = storage_bytes_held - ?,
                  version = version + 1,
                  updated_at = ?
            WHERE id = ?`,
          held.usd_nano,
          held.model_calls,
          held.cpu_seconds,
          held.wall_seconds,
          held.storage_bytes,
          ts,
          bId,
        )
      }

      run(
        `UPDATE dev_usage_holds
            SET settlement_state = 'released', actual_json = ?, note = ?, updated_at = ?
          WHERE id = ?`,
        JSON.stringify(zero),
        note,
        ts,
        holdId,
      )
      return { ...formatHold(get('SELECT * FROM dev_usage_holds WHERE id = ?', holdId)), replayed: false }
    })
  }

  function markUnknown({ ownerId, holdId, note = 'interrupted_in_flight' }) {
    const ts = now()
    return tx(() => {
      const h = get('SELECT * FROM dev_usage_holds WHERE id = ?', holdId)
      if (!h || h.owner_id !== ownerId) notFoundOrDenied()
      if (h.settlement_state === 'unknown') return { ...formatHold(h), replayed: true }
      if (h.settlement_state !== 'held') {
        fail(409, `تبدیل رزرو از ${h.settlement_state} به unknown مجاز نیست.`)
      }

      const held = JSON.parse(h.held_json)
      const budgetIds = JSON.parse(h.budget_ids_json)

      for (const bId of budgetIds) {
        run(
          `UPDATE dev_budgets
              SET usd_nano_held = usd_nano_held - ?,
                  usd_nano_unknown = usd_nano_unknown + ?,
                  model_calls_held = model_calls_held - ?,
                  model_calls_unknown = model_calls_unknown + ?,
                  cpu_seconds_held = cpu_seconds_held - ?,
                  cpu_seconds_unknown = cpu_seconds_unknown + ?,
                  wall_seconds_held = wall_seconds_held - ?,
                  wall_seconds_unknown = wall_seconds_unknown + ?,
                  storage_bytes_held = storage_bytes_held - ?,
                  storage_bytes_unknown = storage_bytes_unknown + ?,
                  version = version + 1,
                  updated_at = ?
            WHERE id = ?`,
          held.usd_nano,
          held.usd_nano,
          held.model_calls,
          held.model_calls,
          held.cpu_seconds,
          held.cpu_seconds,
          held.wall_seconds,
          held.wall_seconds,
          held.storage_bytes,
          held.storage_bytes,
          ts,
          bId,
        )
      }

      run(
        `UPDATE dev_usage_holds
            SET settlement_state = 'unknown', note = ?, updated_at = ?
          WHERE id = ?`,
        note,
        ts,
        holdId,
      )
      return { ...formatHold(get('SELECT * FROM dev_usage_holds WHERE id = ?', holdId)), replayed: false }
    })
  }

  function reconcileUnknown({ ownerId, holdId, resolution, actual = {}, providerReceipt, note = null }) {
    if (!['settled', 'not_charged'].includes(resolution)) {
      fail(400, 'نتیجهٔ تطبیق باید settled یا not_charged باشد.')
    }
    if (!providerReceipt || typeof providerReceipt !== 'string') {
      fail(400, 'برای تطبیق مصرف نامعلوم، رسید یا شاهد معتبر الزامی است.')
    }
    const ts = now()
    return tx(() => {
      const h = get('SELECT * FROM dev_usage_holds WHERE id = ?', holdId)
      if (!h || h.owner_id !== ownerId) notFoundOrDenied()
      if (h.settlement_state !== 'unknown') {
        fail(409, `فقط رزروهای unknown قابل تطبیق هستند (فعلی: ${h.settlement_state}).`)
      }

      const held = JSON.parse(h.held_json)
      const act = resolution === 'not_charged' ? normalizeAmounts({}) : normalizeAmounts({ ...held, ...actual })
      const nextState = resolution === 'not_charged' ? 'released' : 'settled'
      const budgetIds = JSON.parse(h.budget_ids_json)

      for (const bId of budgetIds) {
        run(
          `UPDATE dev_budgets
              SET usd_nano_unknown = usd_nano_unknown - ?,
                  usd_nano_actual = usd_nano_actual + ?,
                  model_calls_unknown = model_calls_unknown - ?,
                  model_calls_actual = model_calls_actual + ?,
                  cpu_seconds_unknown = cpu_seconds_unknown - ?,
                  cpu_seconds_actual = cpu_seconds_actual + ?,
                  wall_seconds_unknown = wall_seconds_unknown - ?,
                  wall_seconds_actual = wall_seconds_actual + ?,
                  storage_bytes_unknown = storage_bytes_unknown - ?,
                  storage_bytes_actual = storage_bytes_actual + ?,
                  version = version + 1,
                  updated_at = ?
            WHERE id = ?`,
          held.usd_nano,
          act.usd_nano,
          held.model_calls,
          act.model_calls,
          held.cpu_seconds,
          act.cpu_seconds,
          held.wall_seconds,
          act.wall_seconds,
          held.storage_bytes,
          act.storage_bytes,
          ts,
          bId,
        )
      }

      run(
        `UPDATE dev_usage_holds
            SET settlement_state = ?, actual_json = ?, provider_receipt = ?, note = ?, updated_at = ?
          WHERE id = ?`,
        nextState,
        JSON.stringify(act),
        providerReceipt,
        note,
        ts,
        holdId,
      )
      return formatHold(get('SELECT * FROM dev_usage_holds WHERE id = ?', holdId))
    })
  }

  function hasUnresolvedUnknown(ownerId, runId, stepKey = null) {
    const row = stepKey
      ? get(
          `SELECT 1 FROM dev_usage_holds
            WHERE owner_id = ? AND run_id = ? AND step_key = ? AND settlement_state = 'unknown'`,
          ownerId,
          runId,
          stepKey,
        )
      : get(
          `SELECT 1 FROM dev_usage_holds
            WHERE owner_id = ? AND run_id = ? AND settlement_state = 'unknown'`,
          ownerId,
          runId,
        )
    return Boolean(row)
  }

  function formatBudget(row) {
    if (!row) return null
    const units = {}
    for (const unit of USAGE_UNITS) {
      const limit = row[`${unit}_limit`]
      const held = Number(row[`${unit}_held`])
      const actual = Number(row[`${unit}_actual`])
      const unknown = Number(row[`${unit}_unknown`])
      const committed = held + actual + unknown
      units[unit] = {
        limit,
        held,
        actual,
        unknown,
        committed,
        remaining: limit === null ? null : Math.max(0, limit - committed),
      }
    }
    return {
      id: row.id,
      ownerId: row.owner_id,
      scopeKind: row.scope_kind,
      scopeId: row.scope_id,
      periodKey: row.period_key,
      version: row.version,
      units,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }
  }

  function formatHold(row) {
    if (!row) return null
    return {
      id: row.id,
      ownerId: row.owner_id,
      runId: row.run_id,
      stepKey: row.step_key,
      callId: row.call_id,
      provider: row.provider,
      accountId: row.account_id,
      settlementState: row.settlement_state,
      budgetIds: JSON.parse(row.budget_ids_json),
      held: JSON.parse(row.held_json),
      actual: JSON.parse(row.actual_json || '{}'),
      providerReceipt: row.provider_receipt,
      note: row.note,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }
  }

  function getBudget(ownerId, budgetId) {
    const row = get('SELECT * FROM dev_budgets WHERE id = ?', budgetId)
    if (!row || row.owner_id !== ownerId) notFoundOrDenied()
    return formatBudget(row)
  }

  function listRunHolds(ownerId, runId) {
    return all(
      'SELECT * FROM dev_usage_holds WHERE owner_id = ? AND run_id = ? ORDER BY created_at ASC',
      ownerId,
      runId,
    ).map(formatHold)
  }

  return {
    upsertBudget,
    extendBudget,
    reserve,
    settle,
    release,
    markUnknown,
    reconcileUnknown,
    hasUnresolvedUnknown,
    getBudget,
    listRunHolds,
  }
}
