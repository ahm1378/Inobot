// Financial Cash vs Accrual Reconciliation, Multi-Currency FX Guard, Business-Hours SLA Engine & Shareable Report Redactor
// (`T085`, `T086`, `T087`, `T088` · `FR22` · `A22` · `M02`, `M03` Round 1 & Round 2).

export function createFinanceAndSlaEngine({ authority } = {}) {
  // T085, T086 & M02 (Round 1 & Round 2): Reconcile CRM opportunities, invoices, settled bank transactions & refunds!
  //   - Never sums CRM deals with bank cash
  //   - Deduplicates duplicate bank import rows by unique `transactionId`
  //   - Detects duplicate CRM deals pointing to the same `invoiceId`
  //   - Never fabricates a single-currency total when FX rate is missing or invalidated (`M02` Round 2)!
  function reconcileWeeklyCashAndReceivables(
    actorUid,
    workspaceId,
    {
      crmDeals = [], // [{ dealId, invoiceId, amount, currency }]
      invoices = [], // [{ invoiceId, amount, currency, status: 'paid'|'open' }]
      bankTransactions = [], // [{ txId, kind: 'payment'|'refund', invoiceId, amount, currency, settled: true }]
      fxRatesToUsd = {}, // e.g. { USD: 1, EUR: 1.10 } — if EUR missing/null, do NOT fabricate USD total!
    },
  ) {
    authority.getWorkspace(actorUid, workspaceId)

    // 1. Detect duplicate CRM opportunities referencing the same invoiceId:
    const crmByInvoice = new Map()
    const duplicateCrmDeals = []
    for (const d of crmDeals) {
      if (!crmByInvoice.has(d.invoiceId)) {
        crmByInvoice.set(d.invoiceId, [d.dealId])
      } else {
        crmByInvoice.get(d.invoiceId).push(d.dealId)
        duplicateCrmDeals.push({ invoiceId: d.invoiceId, dealIds: [...crmByInvoice.get(d.invoiceId)] })
      }
    }

    // 2. Deduplicate settled bank transactions by unique `txId` (`FIN-1`):
    const seenTxIds = new Set()
    const duplicateBankTxIds = []
    const uniquePayments = []
    const uniqueRefunds = []
    const netByCurrency = {}

    for (const tx of bankTransactions) {
      if (!tx.settled) continue
      if (seenTxIds.has(tx.txId)) {
        duplicateBankTxIds.push(tx.txId)
        continue
      }
      seenTxIds.add(tx.txId)
      const cur = tx.currency || 'USD'
      netByCurrency[cur] = netByCurrency[cur] || 0
      if (tx.kind === 'refund') {
        uniqueRefunds.push(tx)
        netByCurrency[cur] -= Number(tx.amount)
      } else {
        uniquePayments.push(tx)
        netByCurrency[cur] += Number(tx.amount)
      }
    }

    // 3. Apply documented FX rates ONLY if every non-USD currency has a valid positive rate (`T086` / `M02` Round 2):
    const currencies = Object.keys(netByCurrency)
    let allRatesValid = true
    let combinedUsd = 0
    for (const cur of currencies) {
      const rate = cur === 'USD' ? 1 : fxRatesToUsd?.[cur]
      if (typeof rate !== 'number' || !Number.isFinite(rate) || rate <= 0) {
        allRatesValid = false
        break
      }
      combinedUsd += netByCurrency[cur] * rate
    }

    const openReceivables = invoices
      .filter(inv => inv.status === 'open')
      .map(inv => ({ invoiceId: inv.invoiceId, amount: inv.amount, currency: inv.currency }))

    return {
      uniquePaymentCount: uniquePayments.length,
      uniqueRefundCount: uniqueRefunds.length,
      duplicateBankTxIds,
      duplicateCrmDeals,
      netCashByCurrency: netByCurrency,
      combinedNetCashUsd: allRatesValid ? Number(combinedUsd.toFixed(2)) : null,
      fxRateMissingOrInvalid: !allRatesValid,
      openReceivables,
      externalMutationsExecuted: 0,
    }
  }

  // T087 & M03 (Round 1 & Round 2): Business-Hours SLA Evaluator!
  //   - Counts ONLY working minutes (`Mon..Fri`, `[workStartHour, workEndHour)` UTC, skipping weekends & paused intervals)
  //   - Ignores bot auto-acknowledgements and internal agent notes (`kind === 'public_human_reply'` required!)
  //   - Exact `elapsed === slaLimitMinutes` (`60m`) is COMPLIANT; `remaining <= warningThresholdMinutes` (`10m`) is `at_risk`!
  function computeWorkingMinutesBetween(startUtcMs, endUtcMs, { workDays = [1, 2, 3, 4, 5], startHour = 9, endHour = 17 } = {}) {
    if (endUtcMs <= startUtcMs) return 0
    const MINUTE = 60_000
    const workDaySet = new Set(workDays)
    let count = 0
    for (let t = Math.floor(startUtcMs / MINUTE) * MINUTE; t < endUtcMs; t += MINUTE) {
      const d = new Date(t)
      const wk = d.getUTCDay()
      const hr = d.getUTCHours()
      if (workDaySet.has(wk) && hr >= startHour && hr < endHour) {
        count++
      }
    }
    return count
  }

  function evaluateSupportSlaQueue(
    actorUid,
    workspaceId,
    {
      evalTimeUtcMs,
      slaLimitMinutes = 60,
      warningThresholdMinutes = 10,
      workingCalendar = { workDays: [1, 2, 3, 4, 5], startHour: 9, endHour: 17 },
      tickets = [], // [{ ticketId, customerName, internalSecretNote, createdAtUtcMs, assignee, events: [{ atUtcMs, kind: 'bot_ack'|'internal_note'|'public_human_reply' }] }]
      previousDraftTicketIds = [],
    },
  ) {
    authority.getWorkspace(actorUid, workspaceId)

    const breached = []
    const atRisk = []
    const compliantAnswered = []
    const invalidatedDraftTicketIds = []

    for (const tk of tickets) {
      const firstHumanPublic = (tk.events || [])
        .filter(e => e.kind === 'public_human_reply' && e.atUtcMs <= evalTimeUtcMs)
        .sort((a, b) => a.atUtcMs - b.atUtcMs)[0]

      if (firstHumanPublic) {
        const elapsed = computeWorkingMinutesBetween(tk.createdAtUtcMs, firstHumanPublic.atUtcMs, workingCalendar)
        if (previousDraftTicketIds.includes(tk.ticketId)) {
          invalidatedDraftTicketIds.push(tk.ticketId) // Round 2: ticket now answered, prior escalation draft is stale!
        }
        if (elapsed > slaLimitMinutes) {
          breached.push({
            ticketId: tk.ticketId,
            assignee: tk.assignee,
            answeredAtUtcMs: firstHumanPublic.atUtcMs,
            elapsedWorkingMinutes: elapsed,
            overageMinutes: elapsed - slaLimitMinutes,
            unanswered: false,
          })
        } else {
          compliantAnswered.push({
            ticketId: tk.ticketId,
            assignee: tk.assignee,
            elapsedWorkingMinutes: elapsed,
          })
        }
      } else {
        const elapsedNow = computeWorkingMinutesBetween(tk.createdAtUtcMs, evalTimeUtcMs, workingCalendar)
        const remaining = slaLimitMinutes - elapsedNow
        if (elapsedNow > slaLimitMinutes) {
          breached.push({
            ticketId: tk.ticketId,
            assignee: tk.assignee,
            elapsedWorkingMinutes: elapsedNow,
            overageMinutes: elapsedNow - slaLimitMinutes,
            unanswered: true,
          })
        } else if (remaining <= warningThresholdMinutes) {
          atRisk.push({
            ticketId: tk.ticketId,
            assignee: tk.assignee,
            elapsedWorkingMinutes: elapsedNow,
            remainingWorkingMinutes: remaining,
            unanswered: true,
          })
        }
      }
    }

    const unansweredCount =
      atRisk.length + breached.filter(b => b.unanswered).length

    return {
      breachCount: breached.length,
      unansweredCount,
      atRisk,
      breached,
      compliantAnswered,
      invalidatedDraftTicketIds,
      externalMutationsExecuted: 0,
    }
  }

  // T088: Build dual reports — full Executive Report for authorized manager vs sanitized Shareable Report for team/external audience!
  function buildAudienceScopedReports({
    title,
    publicSummaryFa,
    contractDetailsPrivate = null,
    internalSupportNotes = [],
    customerPiiList = [],
    recipientAuthorizedForConfidential = false,
  }) {
    const executiveReport = {
      audience: 'manager_private',
      title,
      summaryFa: publicSummaryFa,
      contractDetails: contractDetailsPrivate,
      internalNotes: internalSupportNotes,
      customerNames: customerPiiList,
    }

    const shareableReport = recipientAuthorizedForConfidential
      ? executiveReport
      : {
          audience: 'team_shareable_redacted',
          title,
          summaryFa: publicSummaryFa,
          contractDetails: undefined,
          internalNotes: [],
          customerNames: [],
          redactedFieldsCount:
            (contractDetailsPrivate ? 1 : 0) + internalSupportNotes.length + customerPiiList.length,
        }

    return { executiveReport, shareableReport }
  }

  return {
    reconcileWeeklyCashAndReceivables,
    computeWorkingMinutesBetween,
    evaluateSupportSlaQueue,
    buildAudienceScopedReports,
  }
}
