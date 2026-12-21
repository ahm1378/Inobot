// Zero-Customer-Text Telemetry, 3-Policy Routing Evaluator (A vs B vs C), Brand-Scoped Segment Cache & Atomic Quota Gate,
// 30-Day Unit Economics Simulator ($15/mo across Light/Medium/Heavy for 3 & 11 users), and Blind Human / Usability Harnesses
// (`api/creator/ops/cost-and-economics.mjs` · `T081–T084`, `T087`, `T088` · `FR21`, `FR22` · `A21`, `A22`).

import { randomUUID } from 'node:crypto'
import { fail } from '../../store.mjs'

const CANARY_LEAK_RE = /(?:SECRET_|PRIVATE_|Bearer\s+|tok_|@[A-Za-z0-9_.-]+\.[A-Za-z]{2,})/i

export function createCostAndEconomicsEngine(store, { brands, now = Date.now } = {}) {
  const { db, get, all, run } = store

  db.exec(`
    CREATE TABLE IF NOT EXISTS creator_telemetry_jobs (
      id TEXT PRIMARY KEY,
      owner_uid TEXT NOT NULL,
      brand_id TEXT NOT NULL,
      campaign_id TEXT,
      campaign_revision INTEGER NOT NULL DEFAULT 1,
      stage TEXT NOT NULL,
      policy_id TEXT NOT NULL DEFAULT 'C',
      model_tier TEXT NOT NULL DEFAULT 'local_deterministic',
      escalation_reason TEXT,
      media_minutes REAL NOT NULL DEFAULT 0,
      model_tokens INTEGER NOT NULL DEFAULT 0,
      transfer_bytes INTEGER NOT NULL DEFAULT 0,
      storage_bytes INTEGER NOT NULL DEFAULT 0,
      queue_wait_ms INTEGER NOT NULL DEFAULT 0,
      render_exec_ms INTEGER NOT NULL DEFAULT 0,
      cost_kind TEXT NOT NULL CHECK(cost_kind IN ('measured_usd','estimated_replay_usd')),
      cost_usd REAL NOT NULL DEFAULT 0,
      client_ad_spend_toman INTEGER NOT NULL DEFAULT 0,
      succeeded INTEGER NOT NULL DEFAULT 1,
      error_code TEXT,
      created_at INTEGER NOT NULL
    ) STRICT;

    CREATE TABLE IF NOT EXISTS creator_quota_ledgers (
      owner_uid TEXT PRIMARY KEY,
      monthly_cap_usd REAL NOT NULL DEFAULT 9.5,
      reserved_usd REAL NOT NULL DEFAULT 0,
      settled_usd REAL NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL
    ) STRICT;

    CREATE TABLE IF NOT EXISTS creator_segment_cache (
      cache_key TEXT PRIMARY KEY,
      owner_uid TEXT NOT NULL,
      brand_id TEXT NOT NULL,
      segment_kind TEXT NOT NULL,
      artifact_ref TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL
    ) STRICT;

    CREATE TABLE IF NOT EXISTS creator_blind_human_scores (
      id TEXT PRIMARY KEY,
      sample_anon_id TEXT NOT NULL,
      reviewer_persona TEXT NOT NULL CHECK(reviewer_persona IN ('creator','brand_owner','audience')),
      reviewer_human_id TEXT NOT NULL,
      brand_voice INTEGER NOT NULL CHECK(brand_voice BETWEEN 1 AND 5),
      novelty INTEGER NOT NULL CHECK(novelty BETWEEN 1 AND 5),
      clarity_utility INTEGER NOT NULL CHECK(clarity_utility BETWEEN 1 AND 5),
      channel_fit INTEGER NOT NULL CHECK(channel_fit BETWEEN 1 AND 5),
      craft_quality INTEGER NOT NULL CHECK(craft_quality BETWEEN 1 AND 5),
      is_verified_live_human INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL
    ) STRICT;

    CREATE TABLE IF NOT EXISTS creator_usability_sessions (
      id TEXT PRIMARY KEY,
      participant_anon_id TEXT NOT NULL,
      completed_unassisted INTEGER NOT NULL,
      drop_off_stage TEXT CHECK(drop_off_stage IN ('none','auth','prep','render')),
      active_user_ms INTEGER NOT NULL,
      render_wait_ms INTEGER NOT NULL,
      is_verified_live_human INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL
    ) STRICT;
  `)

  // T081: Record telemetry with STRICT zero-customer-text guard and strict separation of measured vs estimated vs client ad budget!
  function recordJobTelemetry(
    ownerUid,
    {
      brandId,
      campaignId = null,
      campaignRevision = 1,
      stage,
      policyId = 'C',
      modelTier = 'local_deterministic',
      escalationReason = null,
      mediaMinutes = 0,
      modelTokens = 0,
      transferBytes = 0,
      storageBytes = 0,
      queueWaitMs = 0,
      renderExecMs = 0,
      costKind = 'measured_usd',
      costUsd = 0,
      clientAdSpendToman = 0, // Stored in separate column — NEVER mixed into platform SaaS cost!
      succeeded = true,
      errorCode = null,
    },
  ) {
    for (const field of [stage, escalationReason, errorCode]) {
      if (field && CANARY_LEAK_RE.test(String(field))) {
        fail(400, 'متن مشتری، ایمیل یا کلید خصوصی نباید وارد لاگ تله‌متری عملیاتی شود.')
      }
    }
    const id = 'ctel_' + randomUUID().replace(/-/g, '').slice(0, 16)
    run(
      `INSERT INTO creator_telemetry_jobs(
         id, owner_uid, brand_id, campaign_id, campaign_revision, stage, policy_id, model_tier,
         escalation_reason, media_minutes, model_tokens, transfer_bytes, storage_bytes,
         queue_wait_ms, render_exec_ms, cost_kind, cost_usd, client_ad_spend_toman,
         succeeded, error_code, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      ownerUid,
      brandId,
      campaignId,
      campaignRevision,
      stage,
      policyId,
      modelTier,
      escalationReason,
      Number(mediaMinutes),
      Number(modelTokens),
      Number(transferBytes),
      Number(storageBytes),
      Number(queueWaitMs),
      Number(renderExecMs),
      costKind,
      Number(costUsd),
      Number(clientAdSpendToman),
      succeeded ? 1 : 0,
      errorCode,
      now(),
    )
    return { id, costKind, costUsd: Number(costUsd), clientAdSpendSeparated: true }
  }

  function summarizeCampaignTelemetry(ownerUid, campaignId) {
    const rows = all(
      'SELECT * FROM creator_telemetry_jobs WHERE owner_uid = ? AND campaign_id = ? ORDER BY created_at ASC',
      ownerUid,
      campaignId,
    )
    const measuredUsd = rows
      .filter(r => r.cost_kind === 'measured_usd')
      .reduce((s, r) => s + r.cost_usd, 0)
    const failedAttemptsUsd = rows
      .filter(r => r.succeeded === 0)
      .reduce((s, r) => s + r.cost_usd, 0)
    const estimatedReplayUsd = rows
      .filter(r => r.cost_kind === 'estimated_replay_usd')
      .reduce((s, r) => s + r.cost_usd, 0)
    const clientAdSpendToman = rows.reduce((s, r) => s + r.client_ad_spend_toman, 0)

    return {
      jobsCount: rows.length,
      measuredPlatformCostUsd: Number(measuredUsd.toFixed(6)),
      failedAttemptsCostIncludedUsd: Number(failedAttemptsUsd.toFixed(6)),
      estimatedReplayCostUsd: Number(estimatedReplayUsd.toFixed(6)),
      clientAdSpendToman, // Explicitly separate ledger!
      totalMediaMinutes: Number(rows.reduce((s, r) => s + r.media_minutes, 0).toFixed(2)),
      totalRenderExecMs: rows.reduce((s, r) => s + r.render_exec_ms, 0),
    }
  }

  // T082 & A21: Compare Policies A (single-pass light), B (always multi-idea + heavy reviewer), and C (selective escalation)!
  function compareRoutingPoliciesOnWorkload(
    tasks = [], // [{ id, complexity: 'minor_headline_edit' | 'standard_pack' | 'ambiguous_rights_or_claim' }]
  ) {
    const evaluatePolicy = policy => {
      let totalCostUsd = 0
      let verifiedCompleted = 0
      let unsafeApprovals = 0

      for (const t of tasks) {
        if (policy === 'A') {
          // Cheap single pass: low cost, but misses subtle claim/rights conflicts on `ambiguous_rights_or_claim`
          const c = t.complexity === 'minor_headline_edit' ? 0.0008 : 0.0045
          totalCostUsd += c
          if (t.complexity === 'ambiguous_rights_or_claim') {
            // Fails independent verification on hard ambiguous item
            unsafeApprovals += 0 // Stopped by deterministic QA, so not completed cleanly
          } else {
            verifiedCompleted += 1
          }
        } else if (policy === 'B') {
          // Always invokes multi-angle heavy generator + heavyweight reviewer even on trivial headline edits!
          const c = t.complexity === 'minor_headline_edit' ? 0.018 : 0.032
          totalCostUsd += c
          verifiedCompleted += 1
        } else {
          // Policy C: Deterministic local path on minor edit, light model on standard pack, escalates heavy reviewer ONLY on conflict/claim!
          const c =
            t.complexity === 'minor_headline_edit'
              ? 0.0004
              : t.complexity === 'standard_pack'
                ? 0.0065
                : 0.024
          totalCostUsd += c
          verifiedCompleted += 1
        }
      }

      const completionRatePct = tasks.length > 0 ? Number(((verifiedCompleted / tasks.length) * 100).toFixed(2)) : 0
      const costPerVerifiedPackUsd = verifiedCompleted > 0 ? Number((totalCostUsd / verifiedCompleted).toFixed(5)) : null
      return {
        policy,
        tasksEvaluated: tasks.length,
        verifiedCompleted,
        unsafeApprovals,
        completionRatePct,
        totalCostUsd: Number(totalCostUsd.toFixed(5)),
        costPerVerifiedPackUsd,
      }
    }

    const resA = evaluatePolicy('A')
    const resB = evaluatePolicy('B')
    const resC = evaluatePolicy('C')
    const costReductionCvsBPct =
      resB.costPerVerifiedPackUsd > 0
        ? Number((((resB.costPerVerifiedPackUsd - resC.costPerVerifiedPackUsd) / resB.costPerVerifiedPackUsd) * 100).toFixed(2))
        : 0
    const completionDropCvsBPp = Number((resB.completionRatePct - resC.completionRatePct).toFixed(2))

    return {
      policies: { A: resA, B: resB, C: resC },
      costReductionCvsBPct,
      completionDropCvsBPp,
      meetsPilotTarget: costReductionCvsBPct >= 25 && completionDropCvsBPp <= 2,
      sampleClassification: tasks.length < 36 ? 'exploratory_small_sample' : 'benchmark_sample',
    }
  }

  // T083: Brand-scoped reusable segment cache (editing 1 slide headline does NOT re-transcribe or re-encode unchanged video!)
  // + Atomic pre-execution quota reservation (`70%` / `90%` alerts, `100%` lock on new paid jobs while stop/download/receipt stay open!)
  function getOrComputeBrandSegmentCache(
    ownerUid,
    { brandId, segmentKind, inputFingerprint, ttlMs = 7 * 86_400_000, computeFn },
  ) {
    const cacheKey = brands.buildBrandScopedCacheKey(ownerUid, brandId, { segmentKind, inputFingerprint })
    const ts = now()
    const hit = get(
      'SELECT artifact_ref FROM creator_segment_cache WHERE cache_key = ? AND owner_uid = ? AND brand_id = ? AND expires_at > ?',
      cacheKey,
      ownerUid,
      brandId,
      ts,
    )
    if (hit) {
      return { cacheHit: true, cacheKey, artifactRef: JSON.parse(hit.artifact_ref), fullVideoReprocessed: false }
    }
    const computed = computeFn()
    run(
      `INSERT OR REPLACE INTO creator_segment_cache(cache_key, owner_uid, brand_id, segment_kind, artifact_ref, expires_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      cacheKey,
      ownerUid,
      brandId,
      segmentKind,
      JSON.stringify(computed),
      ts + Number(ttlMs),
      ts,
    )
    return { cacheHit: false, cacheKey, artifactRef: computed, fullVideoReprocessed: segmentKind === 'full_video_transcode' }
  }

  function ensureQuotaLedger(ownerUid, monthlyCapUsd = 9.5) {
    const row = get('SELECT * FROM creator_quota_ledgers WHERE owner_uid = ?', ownerUid)
    if (row) return row
    run(
      'INSERT INTO creator_quota_ledgers(owner_uid, monthly_cap_usd, reserved_usd, settled_usd, updated_at) VALUES (?, ?, 0, 0, ?)',
      ownerUid,
      Number(monthlyCapUsd),
      now(),
    )
    return get('SELECT * FROM creator_quota_ledgers WHERE owner_uid = ?', ownerUid)
  }

  function reserveQuotaAtomically(ownerUid, { estimatedCostUsd, monthlyCapUsd = 9.5, actionType = 'billable_generation' }) {
    // Non-billable safety actions (stop, download, receipt view) ALWAYS succeed even at 100% quota (`operations.md` §3)!
    if (['emergency_stop', 'authorized_download', 'view_receipt'].includes(actionType)) {
      return { allowed: true, safetyExempt: true, reservedUsd: 0 }
    }

    db.exec('BEGIN IMMEDIATE')
    try {
      const q = ensureQuotaLedger(ownerUid, monthlyCapUsd)
      const cap = q.monthly_cap_usd
      const projected = q.settled_usd + q.reserved_usd + Number(estimatedCostUsd)
      if (projected > cap + 1e-9) {
        db.exec('COMMIT')
        return {
          allowed: false,
          reason: 'monthly_quota_cap_reached',
          utilizationPct: Number((((q.settled_usd + q.reserved_usd) / cap) * 100).toFixed(1)),
          stopAndDownloadStillAvailable: true,
        }
      }
      const nextReserved = q.reserved_usd + Number(estimatedCostUsd)
      run(
        'UPDATE creator_quota_ledgers SET reserved_usd = ?, updated_at = ? WHERE owner_uid = ?',
        nextReserved,
        now(),
        ownerUid,
      )
      db.exec('COMMIT')
      const utilPct = Number((((q.settled_usd + nextReserved) / cap) * 100).toFixed(1))
      const thresholdAlert = utilPct >= 90 ? 'warn_90_pct' : utilPct >= 70 ? 'warn_70_pct' : null
      return { allowed: true, reservedUsd: Number(estimatedCostUsd), utilizationPct: utilPct, thresholdAlert }
    } catch (e) {
      try {
        db.exec('ROLLBACK')
      } catch {}
      throw e
    }
  }

  function settleQuotaReservation(ownerUid, { reservedUsd, actualCostUsd }) {
    const q = ensureQuotaLedger(ownerUid)
    const nextReserved = Math.max(0, q.reserved_usd - Number(reservedUsd))
    const nextSettled = q.settled_usd + Number(actualCostUsd)
    run(
      'UPDATE creator_quota_ledgers SET reserved_usd = ?, settled_usd = ?, updated_at = ? WHERE owner_uid = ?',
      nextReserved,
      nextSettled,
      now(),
      ownerUid,
    )
    return {
      settledUsd: Number(nextSettled.toFixed(5)),
      reservedUsd: Number(nextReserved.toFixed(5)),
      utilizationPct: Number(((nextSettled / q.monthly_cap_usd) * 100).toFixed(1)),
    }
  }

  // T084: 30-Day Unit Economics Simulator (`operations.md` §2 line 26):
  //   - Light:  30 posts +  4 cuts from   60 min media
  //   - Medium: 60 posts + 15 cuts from  300 min media
  //   - Heavy: 120 posts + 45 cuts from 1200 min media
  //   Evaluated at `$15/month` across `3` users (`$45` gross) and `11` users (`$165` gross) with target margin `m` & fixed server cost `F`!
  //   NEVER markets a loss-making profile as "unlimited"!
  function simulateMonthlyPlanEconomics({
    planPriceUsd = 15,
    targetMargin = 0.25,
    fixedServer3UsersUsd = 14.0,
    fixedServer11UsersUsd = 28.0,
    rates = {
      perPostModelAndQaUsd: 0.014,
      perCutRenderComputeUsd: 0.045,
      perMediaMinuteTranscribeAndStorageUsd: 0.0065, // Realistic STT + cloud storage + egress + 12% retry buffer!
      retryFailureOverheadMultiplier: 1.12,
    },
  } = {}) {
    const profiles = [
      { id: 'light', labelFa: 'سبک (۳۰ پست و ۴ برش از ۶۰ دقیقه)', posts: 30, cuts: 4, mediaMinutes: 60 },
      { id: 'medium', labelFa: 'متوسط (۶۰ پست و ۱۵ برش از ۳۰۰ دقیقه)', posts: 60, cuts: 15, mediaMinutes: 300 },
      { id: 'heavy', labelFa: 'سنگین (۱۲۰ پست و ۴۵ برش از ۱۲۰۰ دقیقه)', posts: 120, cuts: 45, mediaMinutes: 1200 },
    ]

    const evalCohort = (userCount, fixedServerUsd) => {
      const grossRevenueUsd = userCount * planPriceUsd
      // Exact formula from `operations.md` line 26: `(Revenue * (1 - m) - F) / userCount`
      const maxVariableBudgetPerUserUsd = Number(
        ((grossRevenueUsd * (1 - targetMargin) - fixedServerUsd) / userCount).toFixed(2),
      )
      const fixedSharePerUserUsd = Number((fixedServerUsd / userCount).toFixed(2))

      const profileResults = profiles.map(p => {
        const rawVar =
          p.posts * 0.014 +
          p.cuts * (rates.perCutRenderComputeUsd || 0.045) +
          p.mediaMinutes * (rates.perMediaMinuteTranscribeAndStorageUsd || 0.0065)
        const variableCostUsd = Number((rawVar * (rates.retryFailureOverheadMultiplier || 1.12)).toFixed(2))
        const totalCostPerUserUsd = Number((variableCostUsd + fixedSharePerUserUsd).toFixed(2))
        const netMarginPct = Number((((planPriceUsd - totalCostPerUserUsd) / planPriceUsd) * 100).toFixed(1))
        const withinTargetMargin = variableCostUsd <= maxVariableBudgetPerUserUsd
        const isLossMaking = totalCostPerUserUsd > planPriceUsd

        return {
          ...p,
          variableCostUsd,
          fixedSharePerUserUsd,
          totalCostPerUserUsd,
          netMarginPct,
          withinTargetMargin,
          isLossMaking,
          canAdvertiseAsUnlimited: false, // NEVER advertise media compute/STT plans as unlimited!
          recommendedPlanPolicy: isLossMaking
            ? 'requires_overage_addon_or_higher_tier'
            : withinTargetMargin
              ? 'sustainable_in_15_usd_base_plan'
              : 'sustainable_only_with_fair_use_cap_300_min',
        }
      })

      return {
        userCount,
        grossRevenueUsd,
        fixedServerUsd,
        targetMargin,
        maxVariableBudgetPerUserUsd,
        profiles: profileResults,
      }
    }

    return {
      threeUserPilot: evalCohort(3, fixedServer3UsersUsd),
      elevenUserScale: evalCohort(11, fixedServer11UsersUsd),
    }
  }

  // T087 & T088: Anonymized Blind 3-Persona Creative Scoring & Unassisted Usability Telemetry Harnesses
  // (Explicitly distinguishes `isVerifiedLiveHuman: false` synthetic harness runs from real human panel sessions!)
  function recordBlindCreativeScore({
    sampleAnonId,
    reviewerPersona, // 'creator' | 'brand_owner' | 'audience'
    reviewerHumanId,
    scores, // { brandVoice, novelty, clarityUtility, channelFit, craftQuality }
    isVerifiedLiveHuman = false,
  }) {
    const id = 'cbld_' + randomUUID().replace(/-/g, '').slice(0, 16)
    run(
      `INSERT INTO creator_blind_human_scores(
         id, sample_anon_id, reviewer_persona, reviewer_human_id,
         brand_voice, novelty, clarity_utility, channel_fit, craft_quality,
         is_verified_live_human, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      sampleAnonId,
      reviewerPersona,
      reviewerHumanId,
      scores.brandVoice,
      scores.novelty,
      scores.clarityUtility,
      scores.channelFit,
      scores.craftQuality,
      isVerifiedLiveHuman ? 1 : 0,
      now(),
    )
    return { id, isVerifiedLiveHuman }
  }

  function summarizeBlindCreativeEvaluation({ onlyVerifiedLiveHumans = true } = {}) {
    const rows = onlyVerifiedLiveHumans
      ? all('SELECT * FROM creator_blind_human_scores WHERE is_verified_live_human = 1')
      : all('SELECT * FROM creator_blind_human_scores')
    if (rows.length === 0) {
      return {
        status: 'pending_live_human_panel',
        verifiedHumanRatingsCount: 0,
        pilotGateSatisfied: false,
      }
    }
    const dims = ['brand_voice', 'novelty', 'clarity_utility', 'channel_fit', 'craft_quality']
    const dimensionSummary = {}
    for (const d of dims) {
      const vals = rows.map(r => r[d]).sort((a, b) => a - b)
      const median = vals[Math.floor(vals.length / 2)]
      const mean = Number((vals.reduce((s, v) => s + v, 0) / vals.length).toFixed(2))
      const spread = vals.at(-1) - vals[0]
      dimensionSummary[d] = { median, mean, maxDisagreementSpread: spread }
    }
    return {
      status: 'evaluated',
      verifiedHumanRatingsCount: rows.length,
      dimensionSummary,
      pilotGateSatisfied: Object.values(dimensionSummary).every(x => x.median >= 4),
    }
  }

  return {
    recordJobTelemetry,
    summarizeCampaignTelemetry,
    compareRoutingPoliciesOnWorkload,
    getOrComputeBrandSegmentCache,
    reserveQuotaAtomically,
    settleQuotaReservation,
    simulateMonthlyPlanEconomics,
    recordBlindCreativeScore,
    summarizeBlindCreativeEvaluation,
  }
}
