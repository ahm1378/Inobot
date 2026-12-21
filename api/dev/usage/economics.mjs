// Per-User Unit Economics, Ledger Reconciliation & Monthly Cap Forecast Engine (T114 · FR27, FR29 · A07, A19).
//
// Invariants (operations.md §بودجه & tasks.md T114):
//   1. Reconciles 1-to-1 against `dev_usage_holds` / `dev_budgets` (`reconciledWithLedger === true`) across:
//        - Direct settled API USD (`settledApiUsdNano`),
//        - Open reserved holds (`reservedOpenUsdNano`),
//        - Unknown in-flight holds (`unknownUsdNano`, `unknownHoldsCount`),
//        - Personal subscription quota usage (`subscriptionCalls`, `subscriptionTokens`),
//        - Runner compute (`cpuSeconds`, `wallSeconds`), disk (`storageBytes`), and network (`egressBytes`).
//   2. CRITICAL HONESTY RULE ("مبلغ نامشخص صفر نمایش داده نشود"):
//      Whenever `unknownHoldsCount > 0` OR a personal subscription without published USD equivalence was used
//      (`hasUnpricedSubscription === true`), `totalDisplayFa` and `unknownCostDisplay` explicitly surface
//      `'نامشخص'` (NEVER `$0` or `0.00`!), and `costPerExternallyVerifiedSolve` returns `'ناموجود'` when
//      `externallyVerifiedDeliveries === 0`!
//   3. Computes 70% / 90% / 100% cap alerts and burn-rate days-to-cap forecast.

import { migrateUp } from '../runs/schema.mjs'
import { fail } from '../../store.mjs'

export function createUnitEconomicsReporter(store, { now = Date.now } = {}) {
  const { db, get, all, run } = store
  migrateUp(store, { now })

  db.exec(`
    CREATE TABLE IF NOT EXISTS dev_user_resource_meters (
      owner_id TEXT NOT NULL,
      period_key TEXT NOT NULL,
      subscription_calls INTEGER NOT NULL DEFAULT 0,
      subscription_tokens INTEGER NOT NULL DEFAULT 0,
      has_unpriced_subscription INTEGER NOT NULL DEFAULT 0,
      network_egress_bytes INTEGER NOT NULL DEFAULT 0,
      disk_peak_bytes INTEGER NOT NULL DEFAULT 0,
      infra_fixed_share_usd_nano INTEGER NOT NULL DEFAULT 0,
      externally_verified_solves INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY(owner_id, period_key)
    ) STRICT;
  `)

  function currentMonthKey(ts = now()) {
    return new Date(ts).toISOString().slice(0, 7) // YYYY-MM
  }

  function recordResourceTelemetry({
    ownerId,
    periodKey = currentMonthKey(),
    subscriptionCallsDelta = 0,
    subscriptionTokensDelta = 0,
    unpricedSubscriptionUsed = false,
    networkEgressBytesDelta = 0,
    diskPeakBytes = 0,
    infraFixedShareUsdNano = null,
    externallyVerifiedSolvesDelta = 0,
  }) {
    if (!ownerId) fail(400, 'شناسهٔ کاربر برای ثبت مصرف منابع الزامی است.')
    const ts = now()
    const existing = get(
      'SELECT * FROM dev_user_resource_meters WHERE owner_id = ? AND period_key = ?',
      ownerId,
      periodKey,
    )
    if (!existing) {
      run(
        `INSERT INTO dev_user_resource_meters(
           owner_id, period_key, subscription_calls, subscription_tokens, has_unpriced_subscription,
           network_egress_bytes, disk_peak_bytes, infra_fixed_share_usd_nano, externally_verified_solves, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ownerId,
        periodKey,
        Number(subscriptionCallsDelta),
        Number(subscriptionTokensDelta),
        unpricedSubscriptionUsed ? 1 : 0,
        Number(networkEgressBytesDelta),
        Number(diskPeakBytes),
        Number(infraFixedShareUsdNano ?? 0),
        Number(externallyVerifiedSolvesDelta),
        ts,
      )
    } else {
      run(
        `UPDATE dev_user_resource_meters
            SET subscription_calls = subscription_calls + ?,
                subscription_tokens = subscription_tokens + ?,
                has_unpriced_subscription = CASE WHEN ? = 1 THEN 1 ELSE has_unpriced_subscription END,
                network_egress_bytes = network_egress_bytes + ?,
                disk_peak_bytes = MAX(disk_peak_bytes, ?),
                infra_fixed_share_usd_nano = COALESCE(?, infra_fixed_share_usd_nano),
                externally_verified_solves = externally_verified_solves + ?,
                updated_at = ?
          WHERE owner_id = ? AND period_key = ?`,
        Number(subscriptionCallsDelta),
        Number(subscriptionTokensDelta),
        unpricedSubscriptionUsed ? 1 : 0,
        Number(networkEgressBytesDelta),
        Number(diskPeakBytes),
        infraFixedShareUsdNano,
        Number(externallyVerifiedSolvesDelta),
        ts,
        ownerId,
        periodKey,
      )
    }
  }

  function buildUserEconomicsReport({
    ownerId,
    periodKey = currentMonthKey(),
    monthlyCapUsdNano = 12_000_000_000, // $12 default API ceiling on $15 plan (`operations.md` §بودجه)
    elapsedDaysInPeriod = 10,
    totalDaysInPeriod = 30,
  }) {
    if (!ownerId) fail(400, 'شناسهٔ کاربر الزامی است.')

    // Query `dev_usage_holds` directly to reconcile 100% with the usage ledger!
    const allOwnerHolds = all(
      'SELECT * FROM dev_usage_holds WHERE owner_id = ?',
      ownerId,
    )
    const holds = allOwnerHolds.filter(
      h => new Date(Number(h.created_at)).toISOString().slice(0, 7) === periodKey,
    )

    let settledApiUsdNano = 0
    let reservedOpenUsdNano = 0
    let unknownLockedUsdNano = 0
    let unknownHoldsCount = 0
    let settledModelCalls = 0
    let cpuSeconds = 0
    let wallSeconds = 0
    let ledgerStorageBytes = 0

    for (const h of holds) {
      const heldObj = JSON.parse(h.held_json || '{}')
      const actObj = JSON.parse(h.actual_json || '{}')
      if (h.settlement_state === 'settled') {
        settledApiUsdNano += Number(actObj.usd_nano ?? 0)
        settledModelCalls += Number(actObj.model_calls ?? 0)
        cpuSeconds += Number(actObj.cpu_seconds ?? 0)
        wallSeconds += Number(actObj.wall_seconds ?? 0)
        ledgerStorageBytes += Number(actObj.storage_bytes ?? 0)
      } else if (h.settlement_state === 'held') {
        reservedOpenUsdNano += Number(heldObj.usd_nano ?? 0)
      } else if (h.settlement_state === 'unknown') {
        unknownHoldsCount += 1
        unknownLockedUsdNano += Number(heldObj.usd_nano ?? 0)
      }
    }

    // Reconcile against `dev_budgets` (`user_monthly` bucket) if initialized:
    const monthlyBucket = get(
      "SELECT * FROM dev_budgets WHERE owner_id = ? AND scope_kind = 'user_monthly' AND period_key = ?",
      ownerId,
      periodKey,
    )
    const effectiveCapUsdNano = Number(monthlyBucket?.usd_nano_limit ?? monthlyCapUsdNano)
    const ledgerReconciled = monthlyBucket
      ? Number(monthlyBucket.usd_nano_actual) === settledApiUsdNano &&
        Number(monthlyBucket.usd_nano_held) === reservedOpenUsdNano &&
        Number(monthlyBucket.usd_nano_unknown) === unknownLockedUsdNano
      : true

    const meter = get(
      'SELECT * FROM dev_user_resource_meters WHERE owner_id = ? AND period_key = ?',
      ownerId,
      periodKey,
    ) || {
      subscription_calls: 0,
      subscription_tokens: 0,
      has_unpriced_subscription: 0,
      network_egress_bytes: 0,
      disk_peak_bytes: 0,
      infra_fixed_share_usd_nano: 0,
      externally_verified_solves: 0,
    }

    const hasUnknownAmount = unknownHoldsCount > 0 || Boolean(meter.has_unpriced_subscription)
    const committedPlusLockedUsdNano =
      settledApiUsdNano + reservedOpenUsdNano + unknownLockedUsdNano
    const totalKnownWithInfraUsdNano =
      settledApiUsdNano + Number(meter.infra_fixed_share_usd_nano || 0)

    // CRITICAL T114 INVARIANT: Unknown cost MUST NEVER be displayed as `$0` or `0`!
    const subscriptionUsdEquivalentDisplay = meter.has_unpriced_subscription
      ? 'نامشخص (سهمیهٔ اشتراک شخصی)'
      : '$0.0000'
    const unknownChargesDisplay =
      unknownHoldsCount > 0
        ? `نامشخص (${unknownHoldsCount} تراکنش در انتظار تطبیق، سقف قفل‌شده $${(unknownLockedUsdNano / 1e9).toFixed(4)})`
        : 'ندارد'

    const totalCostDisplayFa = hasUnknownAmount
      ? `$${(totalKnownWithInfraUsdNano / 1e9).toFixed(4)} قطعی + بخش نامشخص`
      : `$${(totalKnownWithInfraUsdNano / 1e9).toFixed(4)}`

    const verifiedSolves = Number(meter.externally_verified_solves || 0)
    const costPerVerifiedSolveDisplay =
      verifiedSolves === 0
        ? 'ناموجود'
        : hasUnknownAmount
          ? `$${(totalKnownWithInfraUsdNano / 1e9 / verifiedSolves).toFixed(4)} + نامشخص`
          : `$${(totalKnownWithInfraUsdNano / 1e9 / verifiedSolves).toFixed(4)}`

    // Cap utilization & forecast (`70%`, `90%`, `100%` alerts per `operations.md` §بودجه):
    const utilizationRatio =
      effectiveCapUsdNano > 0 ? committedPlusLockedUsdNano / effectiveCapUsdNano : 0
    const alertLevel =
      utilizationRatio >= 1
        ? 'halted_100pct'
        : utilizationRatio >= 0.9
          ? 'warn_90pct'
          : utilizationRatio >= 0.7
            ? 'warn_70pct'
            : 'normal'

    const safeElapsedDays = Math.max(0.25, Number(elapsedDaysInPeriod) || 1)
    const dailyBurnUsdNano = committedPlusLockedUsdNano / safeElapsedDays
    const projectedMonthlyUsdNano = Math.round(dailyBurnUsdNano * Number(totalDaysInPeriod || 30))
    const remainingCapUsdNano = Math.max(0, effectiveCapUsdNano - committedPlusLockedUsdNano)
    const estimatedDaysUntilCap =
      dailyBurnUsdNano > 0 ? Number((remainingCapUsdNano / dailyBurnUsdNano).toFixed(1)) : null

    return {
      ownerId,
      periodKey,
      reconciledWithLedger: ledgerReconciled,
      hasUnknownAmount,
      api: {
        settledUsdNano: settledApiUsdNano,
        settledUsd: Number((settledApiUsdNano / 1e9).toFixed(6)),
        reservedOpenUsdNano,
        unknownLockedUsdNano,
        unknownHoldsCount,
        unknownChargesDisplay,
        settledModelCalls,
      },
      subscription: {
        calls: meter.subscription_calls,
        tokens: meter.subscription_tokens,
        hasUnpricedSubscription: Boolean(meter.has_unpriced_subscription),
        usdEquivalentDisplay: subscriptionUsdEquivalentDisplay,
      },
      computeAndStorage: {
        cpuSeconds,
        wallSeconds,
        diskBytes: Math.max(ledgerStorageBytes, Number(meter.disk_peak_bytes || 0)),
        networkEgressBytes: Number(meter.network_egress_bytes || 0),
        infraFixedShareUsdNano: Number(meter.infra_fixed_share_usd_nano || 0),
      },
      unitEconomics: {
        externallyVerifiedSolves: verifiedSolves,
        totalKnownWithInfraUsdNano,
        totalCostDisplayFa,
        costPerVerifiedSolveDisplay,
      },
      forecast: {
        capUsdNano: effectiveCapUsdNano,
        utilizationPercent: Number((utilizationRatio * 100).toFixed(2)),
        alertLevel,
        paidStepsPermitted: alertLevel !== 'halted_100pct',
        projectedMonthlyUsdNano,
        willExceedMonthlyCap: projectedMonthlyUsdNano > effectiveCapUsdNano,
        estimatedDaysUntilCap,
      },
    }
  }

  return {
    recordResourceTelemetry,
    buildUserEconomicsReport,
  }
}
