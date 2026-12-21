// GitHub & GitLab Issue, Label, Review & CI Event Subscription Adapter (T102 · FR23 · A17, A28).
//
// Invariants (tasks.md T102):
//   1. Self-event loop suppression ("رخداد خود عامل"): events authored by Hamrah's bot identities
//      (`hamrah-bot[bot]`, `app/hamrah`, or explicit `agentBotHandles`) or commits pushed by Hamrah
//      without external failure/human trigger are dropped (`status: 'ignored_self_event'`)!
//   2. Duplicate delivery suppression ("رویداد تکراری"): tracks `(provider, deliveryId)` so webhook
//      retries never spawn a second run!
//   3. Revoked installation fence ("نصب لغوشده"): events arriving for a revoked or inactive GitHub App /
//      GitLab integration installation are dropped immediately (`status: 'ignored_revoked_installation'`)!

export function createGitEventSubscriptionAdapter({
  triggerEngine,
  agentBotHandles = ['hamrah-bot', 'hamrah-bot[bot]', 'hamrah-agent'],
} = {}) {
  const activeInstallations = new Map() // `${provider}:${installationId}` -> { projectId, revoked: boolean }
  const seenDeliveries = new Set() // `${provider}:${deliveryId}`
  const botHandleSet = new Set(agentBotHandles.map(h => h.toLowerCase()))

  function registerInstallation({ provider, installationId, projectId }) {
    activeInstallations.set(`${provider}:${installationId}`, { projectId, revoked: false })
  }

  function revokeInstallation({ provider, installationId }) {
    const key = `${provider}:${installationId}`
    const existing = activeInstallations.get(key)
    activeInstallations.set(key, { projectId: existing?.projectId || null, revoked: true })
  }

  function ingestGitWebhook({
    provider = 'github', // 'github' | 'gitlab'
    installationId,
    deliveryId,
    eventType, // 'issue.opened' | 'issue.labeled' | 'review.submitted' | 'ci.failed'
    actorLogin,
    isAgentGenerated = false,
    ruleId,
    labels = [],
    targetRefOrIssue = '',
    bodyText = '',
    spawnRunFn = null,
  }) {
    // 1. Revoked installation guard:
    const inst = activeInstallations.get(`${provider}:${installationId}`)
    if (!inst || inst.revoked) {
      return {
        accepted: false,
        status: 'ignored_revoked_installation',
        createdRunId: null,
      }
    }

    // 2. Self-event loop guard:
    if (isAgentGenerated || botHandleSet.has(String(actorLogin || '').toLowerCase())) {
      return {
        accepted: false,
        status: 'ignored_self_event',
        createdRunId: null,
      }
    }

    // 3. Duplicate webhook delivery guard:
    const deliveryKey = `${provider}:${deliveryId}`
    if (seenDeliveries.has(deliveryKey)) {
      return {
        accepted: false,
        status: 'ignored_duplicate_delivery',
        createdRunId: null,
      }
    }
    seenDeliveries.add(deliveryKey)

    const evalRes = triggerEngine.evaluateNormalizedEvent({
      ruleId,
      normalizedEvent: {
        dedupKey: `${provider}:${inst.projectId}:${eventType}:${targetRefOrIssue}:${deliveryId}`,
        sourceKind: provider,
        eventType,
        projectId: inst.projectId,
        labels,
        untrustedText: bodyText,
      },
      spawnRunFn,
    })

    return {
      accepted: evalRes.matched && evalRes.action === 'triggered_run',
      status: evalRes.action,
      createdRunId: evalRes.createdRunId || null,
      effectiveScopes: evalRes.effectiveScopes || [],
    }
  }

  return {
    registerInstallation,
    revokeInstallation,
    ingestGitWebhook,
  }
}
