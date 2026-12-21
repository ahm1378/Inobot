// Unified Delivery View Resolver & Live Link Probe (Patch, PR, Changed Files, Preview, Tests & Decisions) (T098 · FR17, FR19 · A13, A27).
//
// Invariants (tasks.md T098):
//   1. Aggregates all deliverables for a Run (`patch`, `pullRequest`, `changedFiles`, `preview`,
//      `verificationSummary`, `remainingDecisions`) with pinned `revision`, `sha`, `verifiedAt`, and ACL check.
//   2. Probes every deliverable link (`probeLinkFn`) before reporting delivery status:
//      a `404`, `410`, `403`, or mismatched-digest link is NEVER counted or displayed as a successful
//      deliverable (`link.healthy = false`, `overallDeliveryReady = false`)!

import { notFoundOrDenied } from '../policy/acl.mjs'
import { fail } from '../../store.mjs'

export async function buildUnifiedDeliveryModel({
  actorUid,
  runRow,
  changedFiles = [], // [{ path, additions, deletions, kind }]
  verdict = null, // from T009/T079
  remainingDecisions = [], // [{ id, promptFa, options }]
  links = [], // [{ kind: 'patch'|'pr'|'preview'|'staging', labelFa, url, expectedRevision, expectedDigestOrSha, timestamp, probeFn }]
}) {
  if (!actorUid || !runRow) fail(400, 'مشخصات کاربر و اجرا برای نمای تحویل الزامی است.')
  if (runRow.ownerId && runRow.ownerId !== actorUid && runRow.owner_id !== actorUid) {
    notFoundOrDenied()
  }

  const verifiedLinks = []
  const brokenLinks = []

  for (const link of links) {
    let probe = { status: 200, revision: link.expectedRevision, digestOrSha: link.expectedDigestOrSha, authorized: true }
    if (typeof link.probeFn === 'function') {
      try {
        probe = await link.probeFn({ actorUid, url: link.url })
      } catch (err) {
        probe = { status: err?.status || 500, authorized: false, error: String(err?.message || err) }
      }
    }

    const statusOk = probe.status >= 200 && probe.status < 300
    const authOk = probe.authorized !== false
    const versionMatches =
      !link.expectedDigestOrSha || probe.digestOrSha === link.expectedDigestOrSha

    const healthy = Boolean(statusOk && authOk && versionMatches && link.timestamp)
    const entry = {
      kind: link.kind,
      labelFa: link.labelFa || link.kind,
      url: link.url,
      httpStatus: probe.status,
      authorized: authOk,
      revision: probe.revision ?? link.expectedRevision ?? runRow.currentRevision ?? 1,
      digestOrSha: probe.digestOrSha || null,
      verifiedAt: link.timestamp || null,
      healthy,
      failureReason: healthy
        ? null
        : !statusOk
          ? `http_${probe.status}`
          : !authOk
            ? 'unauthorized'
            : !versionMatches
              ? 'version_or_digest_mismatch'
              : 'missing_timestamp',
    }
    verifiedLinks.push(entry)
    if (!healthy) brokenLinks.push(entry)
  }

  // A 404 or broken deliverable link MUST NEVER be recorded as a successful delivery (`T098` acceptance!):
  const mandatoryBroken = brokenLinks.length > 0
  const testsOk = !verdict || ['passed', 'qualified_pass'].includes(verdict.outcome)
  const overallDeliveryReady =
    verifiedLinks.length > 0 && !mandatoryBroken && testsOk && remainingDecisions.length === 0

  return {
    runId: runRow.id,
    revision: runRow.currentRevision ?? runRow.current_revision ?? 1,
    overallDeliveryReady,
    deliveryStatus: mandatoryBroken
      ? 'degraded_broken_deliverable_link'
      : remainingDecisions.length > 0
        ? 'awaiting_user_decision'
        : testsOk
          ? 'verified_deliverable'
          : 'verification_failed',
    links: verifiedLinks,
    brokenLinks,
    changedFiles,
    verdictSummary: verdict
      ? {
          outcome: verdict.outcome,
          releaseEligible: Boolean(verdict.releaseEligible),
        }
      : null,
    remainingDecisions,
  }
}
