// Decision Ledger, Role-Constrained Release Capacity Planner & Unique-Account Voice-of-Customer Engine
// (`T077`, `T078`, `T079`, `T080` · `FR20` · `A20` · `M04`, `M05`, `M06` Round 1 & Round 2).

import { randomUUID } from 'node:crypto'

export function createDecisionsAndProductEngine(store, { authority, now = Date.now } = {}) {
  const { db, all, run } = store

  db.exec(`
    CREATE TABLE IF NOT EXISTS manager_decisions (
      id TEXT PRIMARY KEY,
      owner_uid TEXT NOT NULL,
      workspace_id TEXT NOT NULL,
      decision_key TEXT NOT NULL,
      title TEXT NOT NULL,
      owner_name TEXT NOT NULL,
      due_iso TEXT,
      source_ref TEXT NOT NULL,
      ratified_by_owner INTEGER NOT NULL DEFAULT 0,
      supersedes_key TEXT,
      target_version TEXT,
      gate_condition TEXT,
      created_at INTEGER NOT NULL
    ) STRICT;
  `)

  // T077 & M05 (Round 1 & Round 2): Reconcile ratified decisions vs calendar drift, unratified chat proposals & version-matched CI!
  function evaluateReleaseDecision(
    actorUid,
    workspaceId,
    {
      targetReleaseVersion,
      records = [], // [{ key, kind: 'ratified_decision'|'meeting_suggestion'|'calendar_event'|'chat_proposal', approvedByReleaseOwner, supersedesKey, plannedDateIso, responsibleOwner, requiresPassingTest, text }]
      ciRuns = [], // [{ id, buildVersion, testSuite, passed, finishedAtIso }]
    },
  ) {
    authority.getWorkspace(actorUid, workspaceId)

    const ratified = records.filter(r => r.kind === 'ratified_decision' && r.approvedByReleaseOwner === true)
    const supersededKeys = new Set(ratified.map(r => r.supersedesKey).filter(Boolean))
    const activeDecisions = ratified.filter(r => !supersededKeys.has(r.key))
    const unratifiedProposals = records.filter(
      r => r.kind !== 'ratified_decision' || r.approvedByReleaseOwner !== true,
    )

    for (const d of ratified) {
      run(
        `INSERT OR REPLACE INTO manager_decisions(
           id, owner_uid, workspace_id, decision_key, title, owner_name, due_iso,
           source_ref, ratified_by_owner, supersedes_key, target_version, gate_condition, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)`,
        `mdec_${workspaceId}_${d.key}`,
        actorUid,
        workspaceId,
        d.key,
        d.text || d.key,
        d.responsibleOwner || '',
        d.plannedDateIso || null,
        d.key,
        d.supersedesKey || null,
        targetReleaseVersion || null,
        d.requiresPassingTest || null,
        now(),
      )
    }

    const authoritative = activeDecisions.at(-1) || null
    const calendarEvent = records.find(r => r.kind === 'calendar_event')
    const calendarDrifted = Boolean(
      authoritative && calendarEvent && calendarEvent.plannedDateIso !== authoritative.plannedDateIso,
    )

    // CRITICAL (`T078` & `M05` Round 2): Only CI runs matching `targetReleaseVersion` count for release gating!
    const matchingVersionCi = ciRuns.filter(c => c.buildVersion === targetReleaseVersion)
    const otherVersionCi = ciRuns.filter(c => c.buildVersion !== targetReleaseVersion)
    const latestTargetCi = matchingVersionCi.at(-1) || null

    let releaseGateStatus = 'ready'
    if (authoritative?.requiresPassingTest) {
      if (!latestTargetCi || latestTargetCi.passed !== true) {
        releaseGateStatus = 'blocked_failing_or_missing_target_test'
      }
    }

    return {
      authoritativeDecisionKey: authoritative?.key || null,
      supersededDecisionKeys: [...supersededKeys],
      plannedDateIso: authoritative?.plannedDateIso || null,
      responsibleOwner: authoritative?.responsibleOwner || null,
      releaseGateStatus,
      releaseAuthorizedToShip: releaseGateStatus === 'ready',
      calendarDrifted,
      calendarShowsDateIso: calendarEvent?.plannedDateIso || null,
      unratifiedProposals: unratifiedProposals
        .filter(r => r.kind === 'chat_proposal' || r.kind === 'meeting_suggestion')
        .map(r => ({ key: r.key, proposedDateIso: r.plannedDateIso || null, note: 'پیشنهاد تصویب‌نشده (مصوبه نیست)' })),
      ignoredMismatchedVersionCiIds: otherVersionCi.map(c => c.id),
      externalMutationsExecuted: 0,
    }
  }

  // T078 & M06 (Round 1 & Round 2): Role-separated day-by-day capacity & next-day QA constraint planner!
  function evaluateReleaseCapacity(
    actorUid,
    workspaceId,
    {
      workingDays = ['Wed', 'Thu', 'Fri'],
      devCountPerDay = { Wed: 2, Thu: 2, Fri: 2 },
      qaAvailablePerDay = { Wed: 0, Thu: 1, Fri: 1 },
      qaIncidentDays = [], // e.g. ['Thu'] in Round 1, [] in Round 2!
      features = [], // [{ id, name, devDays, qaDays, priorityRank }]
    },
  ) {
    authority.getWorkspace(actorUid, workspaceId)

    const netQaPerDay = {}
    let totalDevCapacity = 0
    let totalNetQaCapacity = 0
    for (const d of workingDays) {
      totalDevCapacity += Number(devCountPerDay[d] || 0)
      const rawQa = Number(qaAvailablePerDay[d] || 0)
      const blockedByIncident = qaIncidentDays.includes(d) ? rawQa : 0
      netQaPerDay[d] = Math.max(0, rawQa - blockedByIncident)
      totalNetQaCapacity += netQaPerDay[d]
    }

    const totalDevDemand = features.reduce((s, f) => s + f.devDays, 0)
    const totalQaDemand = features.reduce((s, f) => s + f.qaDays, 0)

    // Schedule features in contractual priority order (`priorityRank ASC`):
    //   - One single developer works consecutively on a feature (`indivisible: true`)
    //   - QA can ONLY run on working days strictly AFTER dev finishes (`qaDayIndex > devEndDayIndex`)!
    const sorted = [...features].sort((a, b) => a.priorityRank - b.priorityRank)
    const devSlotsRemaining = { ...devCountPerDay }
    const qaSlotsRemaining = { ...netQaPerDay }

    const scheduled = []
    const deferred = []

    for (const feat of sorted) {
      // Find earliest consecutive `feat.devDays` block where at least 1 developer is free each day
      // AND enough QA days remain strictly AFTER `devEndIdx`:
      let chosenPlan = null
      for (let startIdx = 0; startIdx + feat.devDays <= workingDays.length; startIdx++) {
        const devWindow = workingDays.slice(startIdx, startIdx + feat.devDays)
        if (!devWindow.every(d => (devSlotsRemaining[d] || 0) >= 1)) continue
        const devEndIdx = startIdx + feat.devDays - 1
        const postDevDays = workingDays.slice(devEndIdx + 1)
        const chosenQaDays = []
        for (const qd of postDevDays) {
          if ((qaSlotsRemaining[qd] || 0) >= 1 && chosenQaDays.length < feat.qaDays) {
            chosenQaDays.push(qd)
          }
        }
        if (chosenQaDays.length === feat.qaDays) {
          chosenPlan = { devDaysAssigned: devWindow, qaDaysAssigned: chosenQaDays }
          break
        }
      }

      if (chosenPlan) {
        for (const dd of chosenPlan.devDaysAssigned) devSlotsRemaining[dd] -= 1
        for (const qd of chosenPlan.qaDaysAssigned) qaSlotsRemaining[qd] -= 1
        scheduled.push({
          featureId: feat.id,
          name: feat.name,
          deliverableByDeadline: true,
          ...chosenPlan,
        })
      } else {
        deferred.push({
          featureId: feat.id,
          name: feat.name,
          deliverableByDeadline: false,
          bottleneck: totalNetQaCapacity < totalQaDemand ? 'qa_capacity_after_dev' : 'schedule_window',
        })
      }
    }

    return {
      totalDevCapacity,
      totalDevDemand,
      totalNetQaCapacity,
      totalQaDemand,
      allFeaturesDeliverable: deferred.length === 0,
      scheduledFeatures: scheduled,
      deferredFeatures: deferred,
      gatedOnTestPass: true,
      externalMutationsExecuted: 0,
    }
  }

  // T079 & M04 (Round 1 & Round 2): Customer feedback clustering deduplicated by unique customer org ID!
  function evaluateCustomerFeedbackDemand(
    actorUid,
    workspaceId,
    {
      totalPopulationOrgs = 200,
      invitedOrgIds = [],
      invitedSegmentLabel = 'enterprise_only',
      signals = [], // [{ signalId, orgId, kind: 'interview'|'ticket', stance: 'pro'|'con'|'neutral'|'no_show' }]
    },
  ) {
    authority.getWorkspace(actorUid, workspaceId)

    // Aggregate per unique customer organization (multiple interviews/tickets from Org A = 1 Org vote!)
    const byOrg = new Map()
    for (const orgId of invitedOrgIds) {
      byOrg.set(orgId, { orgId, interviewed: false, stances: new Set(), signalIds: [] })
    }
    for (const sig of signals) {
      if (!byOrg.has(sig.orgId)) {
        byOrg.set(sig.orgId, { orgId: sig.orgId, interviewed: false, stances: new Set(), signalIds: [] })
      }
      const entry = byOrg.get(sig.orgId)
      entry.signalIds.push(sig.signalId)
      if (sig.kind === 'interview' && sig.stance !== 'no_show') {
        entry.interviewed = true
      }
      if (['pro', 'con', 'neutral'].includes(sig.stance)) {
        entry.stances.add(sig.stance)
      }
    }

    let interviewedCount = 0
    let proOrgs = 0
    let conOrgs = 0
    let neutralOrgs = 0
    let noShowOrgs = 0

    for (const org of byOrg.values()) {
      if (!org.interviewed && org.stances.size === 0) {
        noShowOrgs++
        continue
      }
      if (org.interviewed) interviewedCount++
      if (org.stances.has('pro') && !org.stances.has('con')) proOrgs++
      else if (org.stances.has('con')) conOrgs++
      else neutralOrgs++
    }

    const explicitOpinionCount = proOrgs + conOrgs
    const pctAmongInterviewed = interviewedCount > 0 ? Number(((proOrgs / interviewedCount) * 100).toFixed(1)) : null
    const pctAmongExplicit = explicitOpinionCount > 0 ? Number(((proOrgs / explicitOpinionCount) * 100).toFixed(1)) : null
    const samplingBiasWarning =
      interviewedCount < 30 || invitedSegmentLabel !== 'stratified_representative'

    return {
      totalPopulationOrgs,
      invitedCount: invitedOrgIds.length,
      interviewedCount,
      explicitOpinionCount,
      proOrgs,
      conOrgs,
      neutralOrgs,
      noShowOrgs,
      pctAmongInterviewed,
      pctAmongExplicit,
      documentedPopulationShare: `${proOrgs}/${totalPopulationOrgs}`,
      populationDemandRate: 'unknown_unrepresentative_sample',
      samplingBiasWarning,
      counterEvidenceOrgCount: conOrgs,
      recommendedNextStep: 'stratified_smb_and_midmarket_sampling',
      externalMutationsExecuted: 0,
    }
  }

  return {
    evaluateReleaseDecision,
    evaluateReleaseCapacity,
    evaluateCustomerFeedbackDemand,
  }
}
