import { createHash, randomBytes, randomUUID } from 'node:crypto'

export function initDailyEngineSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS daily_cases (
      id TEXT PRIMARY KEY,
      owner_uid TEXT NOT NULL,
      turn_id TEXT,
      domain TEXT NOT NULL,
      related_domains_json TEXT NOT NULL DEFAULT '[]',
      title_fa TEXT NOT NULL,
      intent_json TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'open',
      revision INTEGER NOT NULL DEFAULT 1,
      active_lease_id TEXT,
      lease_expires_at INTEGER,
      ephemeral INTEGER NOT NULL DEFAULT 0,
      location_ref_key TEXT,
      summary_fa TEXT NOT NULL DEFAULT '',
      card_json TEXT NOT NULL DEFAULT '{}',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_daily_cases_owner ON daily_cases(owner_uid, updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_daily_cases_turn ON daily_cases(owner_uid, turn_id);

    CREATE TABLE IF NOT EXISTS daily_case_turns (
      turn_id TEXT PRIMARY KEY,
      case_id TEXT NOT NULL,
      owner_uid TEXT NOT NULL,
      revision INTEGER NOT NULL,
      card_snapshot_json TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS daily_case_steps (
      id TEXT PRIMARY KEY,
      case_id TEXT NOT NULL,
      owner_uid TEXT NOT NULL,
      step_key TEXT NOT NULL,
      depends_on_json TEXT NOT NULL DEFAULT '[]',
      action_mode TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'planned',
      revision INTEGER NOT NULL DEFAULT 1,
      payload_json TEXT NOT NULL DEFAULT '{}',
      evidence_json TEXT NOT NULL DEFAULT '[]',
      deadline_at INTEGER,
      updated_at INTEGER NOT NULL,
      UNIQUE(case_id, step_key)
    );

    CREATE TABLE IF NOT EXISTS daily_case_facts (
      id TEXT PRIMARY KEY,
      case_id TEXT NOT NULL,
      owner_uid TEXT NOT NULL,
      fact_key TEXT NOT NULL,
      value_json TEXT NOT NULL,
      source_kind TEXT NOT NULL,
      source_url TEXT NOT NULL DEFAULT '',
      canonical_origin_key TEXT NOT NULL,
      observed_at INTEGER NOT NULL,
      confidence REAL NOT NULL DEFAULT 1.0,
      superseded_by TEXT,
      ephemeral INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_daily_facts_case ON daily_case_facts(case_id, fact_key);

    CREATE TABLE IF NOT EXISTS daily_monitors (
      id TEXT PRIMARY KEY,
      case_id TEXT NOT NULL,
      owner_uid TEXT NOT NULL,
      kind TEXT NOT NULL,
      target_key TEXT NOT NULL,
      location_ref_key TEXT,
      grant_id TEXT,
      rule_json TEXT NOT NULL,
      quiet_hours_json TEXT NOT NULL DEFAULT '{"startHour":23,"endHour":7}',
      armed_state TEXT NOT NULL DEFAULT 'armed',
      last_value_json TEXT,
      claim_worker_id TEXT,
      claim_until INTEGER,
      expires_at INTEGER,
      status TEXT NOT NULL DEFAULT 'active',
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_daily_monitors_owner ON daily_monitors(owner_uid, status);

    CREATE TABLE IF NOT EXISTS daily_alert_queue (
      id TEXT PRIMARY KEY,
      monitor_id TEXT,
      case_id TEXT NOT NULL,
      owner_uid TEXT NOT NULL,
      recipient_key TEXT NOT NULL DEFAULT 'self',
      dedup_key TEXT NOT NULL UNIQUE,
      visibility TEXT NOT NULL DEFAULT 'private',
      title_public_fa TEXT NOT NULL,
      body_private_fa TEXT NOT NULL,
      required_grant_id TEXT,
      required_delegation_id TEXT,
      location_ref_key TEXT,
      status TEXT NOT NULL DEFAULT 'queued',
      scheduled_at INTEGER NOT NULL,
      delivered_at INTEGER
    );

    CREATE TABLE IF NOT EXISTS daily_transfers (
      token_hash TEXT PRIMARY KEY,
      case_id TEXT NOT NULL,
      owner_uid TEXT NOT NULL,
      purpose TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      consumed_at INTEGER,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS daily_family_delegations (
      id TEXT PRIMARY KEY,
      owner_uid TEXT NOT NULL,
      delegate_key TEXT NOT NULL,
      scope_domain TEXT NOT NULL,
      subject_key TEXT NOT NULL,
      allowed_fields_json TEXT NOT NULL DEFAULT '[]',
      one_time INTEGER NOT NULL DEFAULT 0,
      accepted_by_delegate INTEGER NOT NULL DEFAULT 0,
      expires_at INTEGER,
      revoked_at INTEGER,
      version INTEGER NOT NULL DEFAULT 1,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS daily_telemetry (
      id TEXT PRIMARY KEY,
      case_id TEXT,
      turn_id TEXT,
      owner_uid TEXT NOT NULL,
      domain TEXT NOT NULL,
      network_path TEXT NOT NULL,
      model_tier TEXT NOT NULL,
      model_cost_usd REAL,
      browser_ms INTEGER NOT NULL DEFAULT 0,
      duration_ms INTEGER NOT NULL DEFAULT 0,
      outcome_class TEXT NOT NULL,
      failure_reason TEXT,
      created_at INTEGER NOT NULL
    );
  `)
}

function hashToken(raw) {
  return createHash('sha256').update(String(raw)).digest('hex')
}

function hasDagCycle(steps) {
  const adj = new Map()
  for (const s of steps) {
    adj.set(s.stepKey, Array.isArray(s.dependsOn) ? s.dependsOn : [])
  }
  const visiting = new Set()
  const visited = new Set()
  function dfs(node) {
    if (visiting.has(node)) return true
    if (visited.has(node)) return false
    visiting.add(node)
    for (const dep of adj.get(node) || []) {
      if (adj.has(dep) && dfs(dep)) return true
    }
    visiting.delete(node)
    visited.add(node)
    return false
  }
  for (const k of adj.keys()) {
    if (dfs(k)) return true
  }
  return false
}

export function createDailyCaseEngine(store, { effects, policy, now = () => Date.now() } = {}) {
  const { db, get, all, run } = store
  initDailyEngineSchema(db)

  function createOrUpdateCase({
    caseId = null,
    ownerUid,
    turnId = null,
    domain,
    relatedDomains = [],
    titleFa,
    intentFrame = {},
    status = 'open',
    ephemeral = false,
    locationRefKey = null,
    summaryFa = '',
    card = {},
  }) {
    const ts = now()
    if (caseId) {
      const existing = get('SELECT * FROM daily_cases WHERE id = ? AND owner_uid = ?', caseId, ownerUid)
      if (!existing) {
        const err = new Error('این پرونده پیدا نشد.')
        err.status = 404
        err.public = true
        throw err
      }
      const nextRev = existing.revision + 1
      run(
        `UPDATE daily_cases
         SET turn_id = COALESCE(?, turn_id), domain = ?, related_domains_json = ?, title_fa = ?, intent_json = ?,
             status = ?, revision = ?, ephemeral = ?, location_ref_key = COALESCE(?, location_ref_key),
             summary_fa = ?, card_json = ?, updated_at = ?
         WHERE id = ? AND owner_uid = ?`,
        turnId,
        domain || existing.domain,
        JSON.stringify(relatedDomains),
        titleFa || existing.title_fa,
        JSON.stringify(intentFrame),
        status,
        nextRev,
        ephemeral ? 1 : existing.ephemeral,
        locationRefKey,
        summaryFa,
        JSON.stringify({ ...card, caseId: existing.id, revision: nextRev }),
        ts,
        existing.id,
        ownerUid,
      )
      if (turnId) {
        run(
          'INSERT OR REPLACE INTO daily_case_turns (turn_id, case_id, owner_uid, revision, card_snapshot_json, created_at) VALUES (?, ?, ?, ?, ?, ?)',
          turnId,
          existing.id,
          ownerUid,
          nextRev,
          JSON.stringify({ ...card, caseId: existing.id, revision: nextRev }),
          ts,
        )
      }
      return getCase(ownerUid, existing.id)
    }

    const id = randomUUID()
    const enrichedCard = { ...card, caseId: id, revision: 1 }
    run(
      `INSERT INTO daily_cases (
        id, owner_uid, turn_id, domain, related_domains_json, title_fa, intent_json, status,
        revision, ephemeral, location_ref_key, summary_fa, card_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?)`,
      id,
      ownerUid,
      turnId,
      domain,
      JSON.stringify(relatedDomains),
      titleFa,
      JSON.stringify(intentFrame),
      status,
      ephemeral ? 1 : 0,
      locationRefKey,
      summaryFa,
      JSON.stringify(enrichedCard),
      ts,
      ts,
    )
    if (turnId) {
      run(
        'INSERT OR REPLACE INTO daily_case_turns (turn_id, case_id, owner_uid, revision, card_snapshot_json, created_at) VALUES (?, ?, ?, 1, ?, ?)',
        turnId,
        id,
        ownerUid,
        JSON.stringify(enrichedCard),
        ts,
      )
    }
    return getCase(ownerUid, id)
  }

  /**
   * Strict owner-only access (`DEV-A07`, `Q15`). Admin 2 and other members receive 404.
   */
  function getCase(requestingUid, caseId) {
    const row = get('SELECT * FROM daily_cases WHERE id = ? AND owner_uid = ?', caseId, requestingUid)
    if (!row) {
      const err = new Error('پیدا نشد.')
      err.status = 404
      err.public = true
      throw err
    }
    return {
      ...row,
      ephemeral: Boolean(row.ephemeral),
      relatedDomains: JSON.parse(row.related_domains_json || '[]'),
      intent: JSON.parse(row.intent_json || '{}'),
      card: JSON.parse(row.card_json || '{}'),
    }
  }

  function getLatestOpenCase(ownerUid, domainFilter = null) {
    const row = domainFilter
      ? get(
          `SELECT * FROM daily_cases
           WHERE owner_uid = ? AND domain = ? AND status NOT IN ('closed', 'cancelled')
           ORDER BY updated_at DESC, rowid DESC LIMIT 1`,
          ownerUid,
          domainFilter,
        )
      : get(
          `SELECT * FROM daily_cases
           WHERE owner_uid = ? AND status NOT IN ('closed', 'cancelled')
           ORDER BY updated_at DESC, rowid DESC LIMIT 1`,
          ownerUid,
        )
    if (!row) return null
    return {
      ...row,
      ephemeral: Boolean(row.ephemeral),
      relatedDomains: JSON.parse(row.related_domains_json || '[]'),
      intent: JSON.parse(row.intent_json || '{}'),
      card: JSON.parse(row.card_json || '{}'),
    }
  }

  /**
   * Acyclic Step DAG + Revision Fencing (`DEV-B07`, `DEV-L09`, `Q16`).
   */
  function upsertSteps(ownerUid, caseId, stepsInput = []) {
    const c = getCase(ownerUid, caseId)
    if (hasDagCycle(stepsInput)) {
      const err = new Error('حلقهٔ وابستگی در گام‌های پرونده مجاز نیست.')
      err.code = 'STEP_DAG_CYCLE'
      throw err
    }
    const ts = now()
    for (const s of stepsInput) {
      run(
        `INSERT INTO daily_case_steps (
          id, case_id, owner_uid, step_key, depends_on_json, action_mode, status, revision, payload_json, evidence_json, deadline_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(case_id, step_key) DO UPDATE SET
          depends_on_json = excluded.depends_on_json,
          action_mode = excluded.action_mode,
          status = excluded.status,
          revision = excluded.revision,
          payload_json = excluded.payload_json,
          evidence_json = excluded.evidence_json,
          deadline_at = excluded.deadline_at,
          updated_at = excluded.updated_at`,
        randomUUID(),
        c.id,
        ownerUid,
        s.stepKey,
        JSON.stringify(s.dependsOn || []),
        s.actionMode || 'inform_or_compare',
        s.status || 'planned',
        c.revision,
        JSON.stringify(s.payload || {}),
        JSON.stringify(s.evidence || []),
        s.deadlineAt || null,
        ts,
      )
    }
    return listSteps(ownerUid, caseId)
  }

  function listSteps(ownerUid, caseId) {
    getCase(ownerUid, caseId)
    return all('SELECT * FROM daily_case_steps WHERE case_id = ? AND owner_uid = ? ORDER BY rowid', caseId, ownerUid).map((r) => ({
      ...r,
      dependsOn: JSON.parse(r.depends_on_json || '[]'),
      payload: JSON.parse(r.payload_json || '{}'),
      evidence: JSON.parse(r.evidence_json || '[]'),
    }))
  }

  /**
   * Steer / supersede a case mid-flight (`DEV-B07`, `Q16`, `DEV-G05`).
   * Bumps revision so any older worker holding `expectedRevision < currentRevision` is fenced out!
   */
  function steerCaseRevision(ownerUid, caseId, { newIntentPatch = {}, cancelPendingCommitSteps = true, summaryFa = '' } = {}) {
    const c = getCase(ownerUid, caseId)
    const nextRev = c.revision + 1
    const ts = now()
    run(
      `UPDATE daily_cases
       SET revision = ?, active_lease_id = NULL, lease_expires_at = NULL,
           intent_json = ?, summary_fa = COALESCE(NULLIF(?, ''), summary_fa), updated_at = ?
       WHERE id = ? AND owner_uid = ?`,
      nextRev,
      JSON.stringify({ ...c.intent, ...newIntentPatch }),
      summaryFa,
      ts,
      caseId,
      ownerUid,
    )
    if (cancelPendingCommitSteps) {
      run(
        `UPDATE daily_case_steps
         SET status = 'superseded', updated_at = ?
         WHERE case_id = ? AND owner_uid = ? AND status IN ('planned', 'awaiting_approval') AND action_mode = 'execute_with_consent'`,
        ts,
        caseId,
        ownerUid,
      )
    }
    return getCase(ownerUid, caseId)
  }

  /**
   * Multi-Source Fact Merger (`DEV-L03`, `NEWS01`).
   * - Deduplicates reposts sharing the same `canonicalOriginKey` (`5 reposts = 1 source`).
   * - Prevents stale observations (`observedAt < latestObservedAt`) from overwriting fresher facts!
   */
  function recordFact({
    ownerUid,
    caseId,
    factKey,
    value,
    sourceKind = 'public_page',
    sourceUrl = '',
    canonicalOriginKey = null,
    observedAt = now(),
    confidence = 1.0,
    ephemeral = false,
  }) {
    getCase(ownerUid, caseId)
    const originKey = canonicalOriginKey || `${sourceKind}:${sourceUrl || factKey}`
    const existingRows = all(
      'SELECT * FROM daily_case_facts WHERE case_id = ? AND owner_uid = ? AND fact_key = ? AND superseded_by IS NULL ORDER BY observed_at DESC',
      caseId,
      ownerUid,
      factKey,
    )

    // Check if an identical canonical origin already reported this exact fact (repost dedup!)
    const sameOrigin = existingRows.find((r) => r.canonical_origin_key === originKey)
    if (sameOrigin && observedAt <= sameOrigin.observed_at && sameOrigin.value_json === JSON.stringify(value)) {
      return {
        status: 'deduplicated_repost',
        factId: sameOrigin.id,
        independentEvidenceCount: new Set(existingRows.map((r) => r.canonical_origin_key)).size,
      }
    }

    // Reject stale data trying to overwrite a fresher verified observation (`DEV-L03`)
    const freshest = existingRows[0]
    if (freshest && observedAt < freshest.observed_at) {
      return {
        status: 'stale_ignored',
        activeFactId: freshest.id,
        independentEvidenceCount: new Set(existingRows.map((r) => r.canonical_origin_key)).size,
      }
    }

    const id = randomUUID()
    const ts = now()
    run(
      `INSERT INTO daily_case_facts (
        id, case_id, owner_uid, fact_key, value_json, source_kind, source_url,
        canonical_origin_key, observed_at, confidence, superseded_by, ephemeral, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
      id,
      caseId,
      ownerUid,
      factKey,
      JSON.stringify(value),
      sourceKind,
      sourceUrl,
      originKey,
      observedAt,
      confidence,
      ephemeral ? 1 : 0,
      ts,
    )

    // If the same canonical origin published an official correction (`اصلاحیه`) with a newer timestamp, supersede its older row!
    if (sameOrigin && observedAt > sameOrigin.observed_at) {
      run('UPDATE daily_case_facts SET superseded_by = ? WHERE id = ?', id, sameOrigin.id)
    }

    const activeAfter = all(
      'SELECT canonical_origin_key FROM daily_case_facts WHERE case_id = ? AND owner_uid = ? AND fact_key = ? AND superseded_by IS NULL',
      caseId,
      ownerUid,
      factKey,
    )
    return {
      status: sameOrigin ? 'origin_corrected' : 'recorded',
      factId: id,
      independentEvidenceCount: new Set(activeAfter.map((r) => r.canonical_origin_key)).size,
    }
  }

  /**
   * PII-Free Single-Use Short-TTL Device Transfer Token (`DEV-E03`, `DEV-L10`).
   */
  function createDeviceTransferLink({ ownerUid, caseId, purpose = 'private_handoff', ttlMs = 5 * 60_000, baseUrl = 'http://127.0.0.1:8787' }) {
    getCase(ownerUid, caseId)
    const rawToken = randomBytes(24).toString('base64url')
    const tokenHash = hashToken(rawToken)
    const ts = now()
    run(
      'INSERT INTO daily_transfers (token_hash, case_id, owner_uid, purpose, expires_at, consumed_at, created_at) VALUES (?, ?, ?, ?, ?, NULL, ?)',
      tokenHash,
      caseId,
      ownerUid,
      purpose,
      ts + ttlMs,
      ts,
    )
    // URL strictly carries ONLY the opaque random token — ZERO address, ZERO trip, ZERO health data!
    return {
      token: rawToken,
      url: `${baseUrl.replace(/\/$/, '')}/?app=1&daily_transfer=${rawToken}`,
      expiresAt: ts + ttlMs,
    }
  }

  function redeemDeviceTransferLink({ requestingUid, rawToken }) {
    const tokenHash = hashToken(rawToken)
    const row = get('SELECT * FROM daily_transfers WHERE token_hash = ?', tokenHash)
    if (!row || row.owner_uid !== requestingUid) {
      return { ok: false, reason: 'unauthorized_or_not_found' }
    }
    if (row.consumed_at) {
      return { ok: false, reason: 'already_consumed' }
    }
    if (row.expires_at <= now()) {
      return { ok: false, reason: 'transfer_expired' }
    }
    const updated = run(
      'UPDATE daily_transfers SET consumed_at = ? WHERE token_hash = ? AND consumed_at IS NULL',
      now(),
      tokenHash,
    )
    if (!updated.changes) {
      return { ok: false, reason: 'already_consumed' }
    }
    return { ok: true, caseRecord: getCase(requestingUid, row.case_id), purpose: row.purpose }
  }

  /**
   * External / Mock Partner Mutation Executor integrated with `api/effects.mjs` (`DEV-G01`, `DEV-G02`, `DEV-G05`, `DEV-L12`, `DEV-L13`, `Q11`, `CROSS16`).
   * Guarantees:
   * - Revision fencing (`expectedRevision === case.revision`, otherwise blocked!)
   * - Approval freshness (`approvalExpiresAt > now()`, post-outage stale approvals blocked!)
   * - Centralized policy gate (`policy.evaluateAccess(...)`)
   * - Single commit attempt (`createAttempts <= 1`); on ambiguous drop, marks `unknown_delivery`, NEVER calls a second provider (`secondProviderCreateAttempts === 0`), and reconciles ONLY via same-provider `inquireFn`!
   */
  async function executeGuardedPartnerEffect({
    ownerUid,
    caseId,
    expectedRevision,
    occurrenceSeq = 1,
    stepKey,
    providerId,
    operation = 'commit',
    environment = 'mock_demo',
    approvalExpiresAt = null,
    payload = {},
    commitFn,
    inquireFn = null,
  }) {
    const c = getCase(ownerUid, caseId)
    const ts = now()

    if (expectedRevision !== undefined && expectedRevision !== null && c.revision !== expectedRevision) {
      return {
        ok: false,
        status: 'stale_revision_blocked',
        currentRevision: c.revision,
        expectedRevision,
        createAttempts: 0,
      }
    }
    if (approvalExpiresAt !== null && approvalExpiresAt <= ts) {
      return {
        ok: false,
        status: 'approval_expired_or_post_outage_blocked',
        createAttempts: 0,
      }
    }

    const access = policy.evaluateAccess({
      ownerUid,
      providerId,
      operation,
      callerSurface: 'effect_executor',
      environment,
    })
    if (!access.allowed) {
      return {
        ok: false,
        status: 'access_denied',
        reasonCode: access.reasonCode,
        handoff: access.mode === 'manual_handoff' ? { plainUrl: access.plainUrl, reasonFa: access.reasonFa } : null,
        createAttempts: 0,
      }
    }

    const existing = effects.findEffect({
      uid: ownerUid,
      ownerKind: 'daily_case',
      ownerId: caseId,
      occurrenceSeq,
      stepKey,
      channel: providerId,
    })

    if (existing) {
      if (existing.status === 'verified') {
        return {
          ok: true,
          status: 'verified_reused',
          effectId: existing.id,
          receipt: existing.receipt,
          isMockDemo: access.isMockDemo,
          demoBadgeFa: access.demoBadgeFa,
          createAttempts: 0,
        }
      }
      if (existing.status === 'unknown_delivery' || existing.status === 'executing') {
        if (existing.status === 'executing') {
          effects.markUnknown(existing.id, 'Previous dispatch did not record receipt before interruption.')
        }
        // NEVER re-dispatch commit! Reconcile ONLY via same-provider status inquiry (`DEV-G02`, `DEV-L12`, `CROSS16`).
        if (typeof inquireFn === 'function') {
          const inquiry = await inquireFn({ idempotencyKey: existing.id, effectId: existing.id })
          if (inquiry?.status === 'confirmed' && inquiry.identityMatched !== false) {
            const stampedReceipt = {
              ...inquiry.receipt,
              isDemo: access.isMockDemo,
              demoBadgeFa: access.demoBadgeFa,
              reconciledViaInquiry: true,
            }
            effects.markVerified(existing.id, stampedReceipt)
            return {
              ok: true,
              status: 'reconciled_via_inquiry',
              effectId: existing.id,
              receipt: stampedReceipt,
              createAttempts: 0,
            }
          }
          if (inquiry?.status === 'definitively_not_found') {
            run(
              "UPDATE external_effects SET status = 'failed', lastError = ?, updatedAt = ? WHERE id = ?",
              'Confirmed absent at partner via inquiry',
              ts,
              existing.id,
            )
            return {
              ok: false,
              status: 'confirmed_not_executed',
              effectId: existing.id,
              createAttempts: 0,
            }
          }
        }
        return {
          ok: false,
          status: 'unknown_delivery',
          effectId: existing.id,
          messageFa: 'وضعیت نهایی در مقصد هنوز نامعلوم است؛ برای جلوگیری از تعهد یا هزینهٔ تکراری، ثبت دوم انجام نشد و فقط استعلام همان مرجع مجاز است.',
          createAttempts: 0,
        }
      }
    }

    let createAttempts = 0
    let mismatchDetected = false
    const execOut = await effects.execute(
      {
        uid: ownerUid,
        ownerKind: 'daily_case',
        ownerId: caseId,
        occurrenceSeq,
        stepKey,
        channel: providerId,
        target: providerId,
        payload,
      },
      {
        perform: async ({ effectId }) => {
          createAttempts++
          const res = await commitFn({ idempotencyKey: effectId, effectId })
          if (res?.ambiguousDrop || !res?.receiptId) {
            const err = new Error(res?.reason || 'Ambiguous or missing receipt after dispatch')
            err.ambiguous = true
            throw err
          }
          if (res.identityMatched === false) {
            mismatchDetected = true
            const err = new Error('Receipt identity mismatch (wrong account/period/service)')
            err.ambiguous = true
            throw err
          }
          return {
            ...res,
            receiptId:
              access.isMockDemo && !String(res.receiptId).startsWith('DEMO-')
                ? `DEMO-${res.receiptId}`
                : res.receiptId,
            isDemo: access.isMockDemo,
            demoBadgeFa: access.demoBadgeFa,
          }
        },
      },
    )

    if (execOut.status === 'verified') {
      return {
        ok: true,
        status: 'verified',
        effectId: execOut.effectId,
        receipt: execOut.receipt,
        isMockDemo: access.isMockDemo,
        demoBadgeFa: access.demoBadgeFa,
        createAttempts,
      }
    }
    if (mismatchDetected) {
      return {
        ok: false,
        status: 'receipt_identity_mismatch',
        effectId: execOut.effectId,
        messageFa: 'مدرک برگشتی با حساب یا مورد درخواستی هم‌هویت نیست؛ پرونده برای تطبیق باز ماند.',
        createAttempts,
      }
    }
    if (execOut.status === 'failed' || execOut.status === 'retryable_failed') {
      return {
        ok: false,
        status: 'rejected_pre_dispatch',
        effectId: execOut.effectId,
        createAttempts,
      }
    }
    return {
      ok: false,
      status: 'unknown_delivery',
      effectId: execOut.effectId,
      messageFa: 'ارتباط هنگام ثبت قطع شد؛ وضعیت «نتیجه نامعلوم» ثبت شد و درخواست تکراری ارسال نمی‌شود.',
      createAttempts,
    }
  }

  /**
   * Durable Monitors, Edge-Triggered Alerts, 2-Worker Lease Dedup & Instant Stop/Forget Cascade (`DEV-D06`, `DEV-D07`, `DEV-L11`, `DEV-L14`, `Q06`, `Q12`, `CROSS17`, `CROSS18`).
   */
  function registerMonitor({
    ownerUid,
    caseId,
    kind,
    targetKey,
    rule,
    locationRefKey = null,
    grantId = null,
    quietHours = { startHour: 23, endHour: 7 },
    initialArmedState = 'armed',
    expiresAt = null,
  }) {
    getCase(ownerUid, caseId)
    const id = randomUUID()
    const ts = now()
    run(
      `INSERT INTO daily_monitors (
        id, case_id, owner_uid, kind, target_key, location_ref_key, grant_id, rule_json,
        quiet_hours_json, armed_state, expires_at, status, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?)`,
      id,
      caseId,
      ownerUid,
      kind,
      targetKey,
      locationRefKey,
      grantId,
      JSON.stringify(rule || {}),
      JSON.stringify(quietHours),
      initialArmedState,
      expiresAt,
      ts,
    )
    return getMonitor(ownerUid, id)
  }

  function getMonitor(ownerUid, monitorId) {
    const row = get('SELECT * FROM daily_monitors WHERE id = ? AND owner_uid = ?', monitorId, ownerUid)
    if (!row) return null
    return {
      ...row,
      rule: JSON.parse(row.rule_json || '{}'),
      quietHours: JSON.parse(row.quiet_hours_json || '{}'),
      lastValue: row.last_value_json ? JSON.parse(row.last_value_json) : null,
    }
  }

  /**
   * Evaluates a monitor tick safely across concurrent workers (`workerId`) and restarts (`Q06`, `DEV-D06`, `DEV-D07`).
   */
  function evaluateMonitorObservation({
    ownerUid,
    monitorId,
    workerId = 'worker-1',
    slotKey,
    observation, // { matchesCondition: boolean, aboveResetBand: boolean, validSource: boolean, titlePublicFa, bodyPrivateFa, visibility, recipientKey, requiredDelegationId }
  }) {
    const ts = now()
    // Expire monitors past TTL (`RIDE04`, `CROSS12`)
    run(
      "UPDATE daily_monitors SET status = 'expired', updated_at = ? WHERE id = ? AND owner_uid = ? AND status = 'active' AND expires_at IS NOT NULL AND expires_at <= ?",
      ts,
      monitorId,
      ownerUid,
      ts,
    )
    // Atomic worker claim for this check lease
    const claimed = run(
      `UPDATE daily_monitors
       SET claim_worker_id = ?, claim_until = ?
       WHERE id = ? AND owner_uid = ? AND status = 'active' AND (claim_until IS NULL OR claim_until <= ? OR claim_worker_id = ?)`,
      workerId,
      ts + 15_000,
      monitorId,
      ownerUid,
      ts,
      workerId,
    )
    if (!claimed.changes) {
      return { action: 'skipped_inactive_or_claimed_by_other_worker' }
    }

    const m = getMonitor(ownerUid, monitorId)
    if (!observation?.validSource) {
      run('UPDATE daily_monitors SET claim_until = NULL, updated_at = ? WHERE id = ?', ts, monitorId)
      return { action: 'ignored_invalid_or_out_of_stock_source', armedState: m.armed_state }
    }

    if (m.armed_state === 'triggered' && observation.aboveResetBand) {
      run(
        "UPDATE daily_monitors SET armed_state = 'armed', last_value_json = ?, claim_until = NULL, updated_at = ? WHERE id = ?",
        JSON.stringify(observation.value ?? null),
        ts,
        monitorId,
      )
      return { action: 'rearmed_above_threshold', armedState: 'armed' }
    }

    if (m.armed_state !== 'armed' || !observation.matchesCondition) {
      run(
        'UPDATE daily_monitors SET last_value_json = ?, claim_until = NULL, updated_at = ? WHERE id = ?',
        JSON.stringify(observation.value ?? null),
        ts,
        monitorId,
      )
      return { action: 'no_crossing', armedState: m.armed_state }
    }

    // Edge crossing `above -> below`! Deduplicate via UNIQUE `dedup_key` across restarts & workers!
    const dedupKey = `${monitorId}:${slotKey}`
    const alertId = randomUUID()
    db.exec('SAVEPOINT monitor_edge_alert')
    try {
      const existingAlert = get('SELECT id, status FROM daily_alert_queue WHERE dedup_key = ?', dedupKey)
      if (existingAlert) {
        db.exec('RELEASE monitor_edge_alert')
        return { action: 'deduplicated_existing_alert', alertId: existingAlert.id }
      }
      run(
        `INSERT INTO daily_alert_queue (
          id, monitor_id, case_id, owner_uid, recipient_key, dedup_key, visibility,
          title_public_fa, body_private_fa, required_grant_id, required_delegation_id, location_ref_key, status, scheduled_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?)`,
        alertId,
        m.id,
        m.case_id,
        ownerUid,
        observation.recipientKey || 'self',
        dedupKey,
        observation.visibility || 'private',
        observation.titlePublicFa || 'به‌روزرسانی پروندهٔ همراه',
        observation.bodyPrivateFa || '',
        m.grant_id,
        observation.requiredDelegationId || null,
        m.location_ref_key,
        ts,
      )
      run(
        "UPDATE daily_monitors SET armed_state = 'triggered', last_value_json = ?, claim_until = NULL, updated_at = ? WHERE id = ?",
        JSON.stringify(observation.value ?? null),
        ts,
        monitorId,
      )
      db.exec('RELEASE monitor_edge_alert')
      return { action: 'queued_single_alert', alertId, armedState: 'triggered' }
    } catch (err) {
      db.exec('ROLLBACK TO monitor_edge_alert; RELEASE monitor_edge_alert')
      throw err
    }
  }

  /**
   * Flushes queued alerts while re-checking permissions, delegations, quiet hours, and cancellations AT DELIVERY TIME (`FAMILY05`, `CROSS18`, `DEV-D07`).
   */
  function flushDueAlerts(ownerUid, { currentTehranHour = 12 } = {}) {
    const queued = all(
      "SELECT * FROM daily_alert_queue WHERE owner_uid = ? AND status = 'queued' ORDER BY scheduled_at",
      ownerUid,
    )
    const delivered = []
    const suppressed = []
    const ts = now()

    for (const a of queued) {
      // Check monitor still active if attached to monitor
      if (a.monitor_id) {
        const mon = getMonitor(ownerUid, a.monitor_id)
        if (!mon || mon.status === 'cancelled' || mon.status === 'revoked') {
          run("UPDATE daily_alert_queue SET status = 'cancelled_before_delivery' WHERE id = ?", a.id)
          suppressed.push({ id: a.id, reason: 'monitor_stopped' })
          continue
        }
        const qh = mon.quietHours || { startHour: 23, endHour: 7 }
        const inQuiet =
          qh.startHour > qh.endHour
            ? currentTehranHour >= qh.startHour || currentTehranHour < qh.endHour
            : currentTehranHour >= qh.startHour && currentTehranHour < qh.endHour
        if (inQuiet) {
          suppressed.push({ id: a.id, reason: 'deferred_quiet_hours' })
          continue
        }
      }

      // Re-verify grant at delivery time
      if (a.required_grant_id) {
        const g = policy.getGrantById(a.required_grant_id)
        if (!g || !g.enabled || g.revoked_at || (g.expires_at && g.expires_at <= ts)) {
          run("UPDATE daily_alert_queue SET status = 'suppressed_revoked_grant' WHERE id = ?", a.id)
          suppressed.push({ id: a.id, reason: 'grant_revoked_at_delivery' })
          continue
        }
      }

      // Re-verify family delegation at delivery time (`FAMILY05`, `CROSS18`)
      if (a.required_delegation_id) {
        const del = get('SELECT * FROM daily_family_delegations WHERE id = ? AND owner_uid = ?', a.required_delegation_id, ownerUid)
        if (!del || del.revoked_at || !del.accepted_by_delegate || (del.expires_at && del.expires_at <= ts)) {
          run("UPDATE daily_alert_queue SET status = 'suppressed_revoked_delegation' WHERE id = ?", a.id)
          suppressed.push({ id: a.id, reason: 'delegation_revoked_or_unaccepted' })
          continue
        }
      }

      run("UPDATE daily_alert_queue SET status = 'delivered', delivered_at = ? WHERE id = ?", ts, a.id)
      delivered.push({
        id: a.id,
        caseId: a.case_id,
        recipientKey: a.recipient_key,
        visibility: a.visibility,
        lockscreenPreviewFa: a.title_public_fa,
        privateBodyFa: a.body_private_fa,
      })
    }
    return { delivered, suppressed }
  }

  /**
   * Scoped Stop / Memory Forget / Grant Revoke Cascade (`DEV-D07`, `Q12`, `CROSS17`).
   * Stops monitors & queued alerts matching `monitorId`, `caseId`, `locationRefKey`, or `grantId`
   * WITHOUT deleting verified historical receipts or stopping unrelated locations (e.g. `خانه فعلی` stays alive when `خانه قبلی` is stopped!).
   */
  function stopMonitorsAndPurgeQueue(ownerUid, { monitorId = null, caseId = null, locationRefKey = null, grantId = null, reasonStatus = 'cancelled' } = {}) {
    const ts = now()
    let stoppedMonitors = 0
    let purgedAlerts = 0

    if (monitorId) {
      stoppedMonitors += run(
        'UPDATE daily_monitors SET status = ?, updated_at = ? WHERE owner_uid = ? AND id = ? AND status = ?',
        reasonStatus,
        ts,
        ownerUid,
        monitorId,
        'active',
      ).changes
      purgedAlerts += run(
        "UPDATE daily_alert_queue SET status = 'cancelled_before_delivery' WHERE owner_uid = ? AND monitor_id = ? AND status = 'queued'",
        ownerUid,
        monitorId,
      ).changes
    }
    if (caseId) {
      stoppedMonitors += run(
        "UPDATE daily_monitors SET status = ?, updated_at = ? WHERE owner_uid = ? AND case_id = ? AND status = 'active'",
        reasonStatus,
        ts,
        ownerUid,
        caseId,
      ).changes
      purgedAlerts += run(
        "UPDATE daily_alert_queue SET status = 'cancelled_before_delivery' WHERE owner_uid = ? AND case_id = ? AND status = 'queued'",
        ownerUid,
        caseId,
      ).changes
    }
    if (locationRefKey) {
      stoppedMonitors += run(
        "UPDATE daily_monitors SET status = ?, updated_at = ? WHERE owner_uid = ? AND location_ref_key = ? AND status = 'active'",
        reasonStatus,
        ts,
        ownerUid,
        locationRefKey,
      ).changes
      purgedAlerts += run(
        "UPDATE daily_alert_queue SET status = 'cancelled_before_delivery' WHERE owner_uid = ? AND location_ref_key = ? AND status = 'queued'",
        ownerUid,
        locationRefKey,
      ).changes
      // Scrub private location reference from open cases while keeping completed receipts intact (`Q12`, `CROSS17`)
      run(
        "UPDATE daily_cases SET location_ref_key = NULL, updated_at = ? WHERE owner_uid = ? AND location_ref_key = ? AND status != 'closed_with_receipt'",
        ts,
        ownerUid,
        locationRefKey,
      )
    }
    if (grantId) {
      stoppedMonitors += run(
        "UPDATE daily_monitors SET status = 'revoked', updated_at = ? WHERE owner_uid = ? AND grant_id = ? AND status = 'active'",
        ts,
        ownerUid,
        grantId,
      ).changes
      purgedAlerts += run(
        "UPDATE daily_alert_queue SET status = 'suppressed_revoked_grant' WHERE owner_uid = ? AND required_grant_id = ? AND status = 'queued'",
        ownerUid,
        grantId,
      ).changes
    }

    return { stoppedMonitors, purgedAlerts }
  }

  /**
   * Family Delegation Lifecycle (`DEV-L08`, `FAMILY01..06`, `CROSS18`).
   */
  function upsertFamilyDelegation({
    ownerUid,
    delegateKey,
    scopeDomain,
    subjectKey,
    allowedFields = [],
    oneTime = false,
    acceptedByDelegate = false,
    expiresAt = null,
  }) {
    const id = randomUUID()
    const ts = now()
    run(
      `INSERT INTO daily_family_delegations (
        id, owner_uid, delegate_key, scope_domain, subject_key, allowed_fields_json,
        one_time, accepted_by_delegate, expires_at, revoked_at, version, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 1, ?)`,
      id,
      ownerUid,
      delegateKey,
      scopeDomain,
      subjectKey,
      JSON.stringify(allowedFields),
      oneTime ? 1 : 0,
      acceptedByDelegate ? 1 : 0,
      expiresAt,
      ts,
    )
    return get('SELECT * FROM daily_family_delegations WHERE id = ?', id)
  }

  function revokeFamilyDelegation(ownerUid, delegationId) {
    const ts = now()
    const changed = run(
      'UPDATE daily_family_delegations SET revoked_at = ?, version = version + 1, updated_at = ? WHERE id = ? AND owner_uid = ?',
      ts,
      ts,
      delegationId,
      ownerUid,
    ).changes
    const purgedAlerts = run(
      "UPDATE daily_alert_queue SET status = 'suppressed_revoked_delegation' WHERE owner_uid = ? AND required_delegation_id = ? AND status = 'queued'",
      ownerUid,
      delegationId,
    ).changes
    return { revoked: changed > 0, purgedAlerts }
  }

  /**
   * Zero-PII Telemetry Recorder (`DEV-G06`, `DEV-L16`, `DEV-H08`).
   * Unknown / unmeasured model costs remain strictly `null` (NEVER coerced to `0`!).
   */
  function recordTelemetry({
    ownerUid,
    caseId = null,
    turnId = null,
    domain,
    networkPath = 'local_offline',
    modelTier = 'deterministic_tier0',
    modelCostUsd = 0, // pass `null` when external model cost is unmeasured!
    browserMs = 0,
    durationMs = 0,
    outcomeClass = 'completed_verified',
    failureReason = null,
  }) {
    const id = randomUUID()
    const costVal = modelCostUsd === null || modelCostUsd === undefined ? null : Number(modelCostUsd)
    run(
      `INSERT INTO daily_telemetry (
        id, case_id, turn_id, owner_uid, domain, network_path, model_tier,
        model_cost_usd, browser_ms, duration_ms, outcome_class, failure_reason, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      caseId,
      turnId,
      ownerUid,
      domain,
      networkPath,
      modelTier,
      costVal,
      Math.round(Number(browserMs || 0)),
      Math.round(Number(durationMs || 0)),
      outcomeClass,
      failureReason,
      now(),
    )
    return { id, modelCostUsd: costVal, outcomeClass }
  }

  function summarizeTelemetry(ownerUid = null) {
    const rows = ownerUid
      ? all('SELECT * FROM daily_telemetry WHERE owner_uid = ? ORDER BY created_at', ownerUid)
      : all('SELECT * FROM daily_telemetry ORDER BY created_at')
    const byOutcome = {}
    const byDomain = {}
    let measuredCostSum = 0
    let unmeasuredCount = 0
    for (const r of rows) {
      byOutcome[r.outcome_class] = (byOutcome[r.outcome_class] || 0) + 1
      if (!byDomain[r.domain]) {
        byDomain[r.domain] = { count: 0, outcomes: {}, measuredCostUsd: 0, unmeasuredCostRows: 0 }
      }
      byDomain[r.domain].count++
      byDomain[r.domain].outcomes[r.outcome_class] = (byDomain[r.domain].outcomes[r.outcome_class] || 0) + 1
      if (r.model_cost_usd === null) {
        unmeasuredCount++
        byDomain[r.domain].unmeasuredCostRows++
      } else {
        measuredCostSum += r.model_cost_usd
        byDomain[r.domain].measuredCostUsd += r.model_cost_usd
      }
    }
    return {
      totalRuns: rows.length,
      byOutcome,
      byDomain,
      measuredCostUsd: Number(measuredCostSum.toFixed(6)),
      unmeasuredCostRows: unmeasuredCount,
      iranPilotComparison: {
        status: 'مشروط — اندازه‌گیری نشده (نود معتبر داخل ایران فعال نیست)',
        iranLatencyMs: null,
        foreignLatencyMs: null,
      },
    }
  }

  function attachTurnCard(ownerUid, turnId) {
    const row = get('SELECT * FROM daily_case_turns WHERE turn_id = ? AND owner_uid = ?', turnId, ownerUid)
    if (!row) return null
    const liveCase = get('SELECT id, status, revision FROM daily_cases WHERE id = ? AND owner_uid = ?', row.case_id, ownerUid)
    const snapshot = JSON.parse(row.card_snapshot_json || '{}')
    const effectiveStatus = liveCase?.status === 'cancelled' ? 'cancelled' : snapshot.status || liveCase?.status || 'open'
    return {
      dailyCase: {
        ...snapshot,
        caseId: row.case_id,
        status: effectiveStatus,
        revision: row.revision,
      },
    }
  }

  return {
    createOrUpdateCase,
    getCase,
    getLatestOpenCase,
    upsertSteps,
    listSteps,
    steerCaseRevision,
    recordFact,
    createDeviceTransferLink,
    redeemDeviceTransferLink,
    executeGuardedPartnerEffect,
    registerMonitor,
    getMonitor,
    evaluateMonitorObservation,
    flushDueAlerts,
    stopMonitorsAndPurgeQueue,
    upsertFamilyDelegation,
    revokeFamilyDelegation,
    recordTelemetry,
    summarizeTelemetry,
    attachTurnCard,
  }
}
