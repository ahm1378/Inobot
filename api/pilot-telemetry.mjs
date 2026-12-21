import { fail } from './store.mjs'

const NANO = 1_000_000_000
const OPENROUTER_FEE = 0.055
const round = (n, d = 4) => Number(n.toFixed(d))

export function summarizePilotTelemetry(store, {
  month = new Date().toISOString().slice(0, 7),
  planPriceUSD = 15.0,
  serverUSDPerSeat = 3.5,
} = {}) {
  if (!/^\d{4}-\d{2}$/.test(String(month))) fail(400, 'ماه گزارش معتبر نیست.')
  const startMs = Date.parse(`${month}-01T00:00:00.000Z`)
  const [yr, mo] = month.split('-').map(Number)
  const endMs = Date.UTC(mo === 12 ? yr + 1 : yr, mo === 12 ? 0 : mo, 1, 0, 0, 0)
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) fail(400, 'ماه گزارش معتبر نیست.')

  const accounts = store.all('SELECT id FROM accounts ORDER BY rowid')
  const reserved = store.all('SELECT role, uid FROM reserved_seats ORDER BY rowid')
  const roleByUid = new Map(reserved.filter(r => r.uid).map(r => [r.uid, r.role]))

  const hasBudgetTable = !!store.get(
    "SELECT 1 FROM sqlite_master WHERE type='table' AND name='budget_requests'",
  )

  const seats = accounts.map((acc, index) => {
    const role = roleByUid.get(acc.id) || (store.read(acc.id, 'owner') ? 'owner' : store.read(acc.id, 'admin') ? 'admin' : 'member')

    const turnRow = store.get(
      `SELECT
         COUNT(*) AS completedTurns,
         COALESCE(SUM(CASE WHEN events LIKE '%مهارت ذخیره‌شده%' OR output LIKE '%درخواستی به مدل نفرستادم%' THEN 1 ELSE 0 END), 0) AS skillReplays
       FROM turns
       WHERE uid=? AND status='done' AND created>=? AND created<?`,
      acc.id,
      startMs,
      endMs,
    ) || { completedTurns: 0, skillReplays: 0 }

    let budgetRow = { requests: 0, settledNano: 0, reservedNano: 0, paidTurns: 0 }
    if (hasBudgetTable) {
      budgetRow = store.get(
        `SELECT
           COUNT(*) AS requests,
           COALESCE(SUM(cost), 0) AS settledNano,
           COALESCE(SUM(hold) FILTER (WHERE cost IS NULL), 0) AS reservedNano,
           COUNT(DISTINCT turn) FILTER (WHERE turn IS NOT NULL AND COALESCE(cost, hold) > 0) AS paidTurns
         FROM budget_requests
         WHERE uid=? AND month=?`,
        acc.id,
        month,
      ) || budgetRow
    }

    const rawModelUSD = budgetRow.settledNano / NANO
    const reservedModelUSD = budgetRow.reservedNano / NANO
    const billedModelUSD = rawModelUSD * (1 + OPENROUTER_FEE)
    const totalCogsUSD = billedModelUSD + serverUSDPerSeat
    const completedTurns = Number(turnRow.completedTurns || 0)
    const paidTurns = Math.min(completedTurns, Number(budgetRow.paidTurns || 0))
    const zeroModelTurns = Math.max(0, completedTurns - paidTurns)

    return {
      seat: index + 1,
      role,
      completedTurns,
      paidTurns,
      zeroModelTurns,
      replayedSkillTurns: Number(turnRow.skillReplays || 0),
      zeroModelSharePct: completedTurns > 0 ? round((zeroModelTurns / completedTurns) * 100, 1) : 0,
      llmRequests: Number(budgetRow.requests || 0),
      rawModelUSD: round(rawModelUSD, 6),
      reservedModelUSD: round(reservedModelUSD, 6),
      billedModelUSD: round(billedModelUSD, 4),
      serverUSD: round(serverUSDPerSeat, 2),
      totalCogsUSD: round(totalCogsUSD, 4),
      netMarginUSD: round(planPriceUSD - totalCogsUSD, 4),
      grossMarginPct: round(((planPriceUSD - totalCogsUSD) / planPriceUSD) * 100, 1),
    }
  })

  const activeSeatCount = seats.length
  const totalRevenueUSD = activeSeatCount * planPriceUSD
  const totalBilledModelUSD = seats.reduce((s, r) => s + r.billedModelUSD, 0)
  const totalServerUSD = activeSeatCount * serverUSDPerSeat
  const totalCogsUSD = totalBilledModelUSD + totalServerUSD

  return {
    month,
    planPriceUSD,
    serverUSDPerSeat,
    openRouterFeePct: round(OPENROUTER_FEE * 100, 1),
    activeSeats: activeSeatCount,
    totals: {
      completedTurns: seats.reduce((s, r) => s + r.completedTurns, 0),
      zeroModelTurns: seats.reduce((s, r) => s + r.zeroModelTurns, 0),
      replayedSkillTurns: seats.reduce((s, r) => s + r.replayedSkillTurns, 0),
      llmRequests: seats.reduce((s, r) => s + r.llmRequests, 0),
      billedModelUSD: round(totalBilledModelUSD, 4),
      totalCogsUSD: round(totalCogsUSD, 4),
      netMarginUSD: round(totalRevenueUSD - totalCogsUSD, 4),
      grossMarginPct: totalRevenueUSD > 0 ? round(((totalRevenueUSD - totalCogsUSD) / totalRevenueUSD) * 100, 1) : 0,
    },
    seats,
  }
}
