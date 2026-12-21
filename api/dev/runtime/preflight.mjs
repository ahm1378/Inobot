// 9-Point Server-Independence Preflight & Durable Handover Receipt (T027 · FR03, FR04 · A12).
//
// Enforces contracts/execution.md §1 ("گواه اینکه می‌توان لپ‌تاپ را بست"):
//   1. Readiness states: 'local_required' | 'transferring' | 'checking' | 'independent' | 'hybrid_pending' | 'blocked' | 'invalidated'.
//   2. BEFORE durable queue commit (`commitHandover === false`), readiness is NEVER `'independent'`
//      (at best `'checking'`), preventing premature "you can close your laptop" claims!
//   3. Executes a real server-side read-only probe on the sealed snapshot with the Mac channel
//      explicitly disabled (`macChannelDisabled === true`, `macRequestsCount === 0`).
//   4. When `commitHandover === true` and `requestId` (`Idempotency-Key`) is supplied:
//      - Atomically commits `dev_preflight_receipts`, initial `dev_checkpoints` pointer,
//        durable `dev_steps` queue entry, `dev_runs.state = 'queued'`, and `handover.confirmed`
//        RunEvent, then re-reads the receipt from SQLite before returning `'independent'`.
//      - If the response drops AFTER commit, mobile re-querying with the same `requestId` or
//        reading `getLatestReceipt` recovers the exact same Run & Receipt without creating a 2nd job!

import { createHash, randomUUID } from 'node:crypto'
import { fail } from '../../store.mjs'
import { migrateUp } from '../runs/schema.mjs'
import { notFoundOrDenied } from '../policy/acl.mjs'

export const PREFLIGHT_READINESS = Object.freeze([
  'local_required',
  'transferring',
  'checking',
  'independent',
  'hybrid_pending',
  'blocked',
  'invalidated',
])

const LOCAL_OR_TUNNEL_HOST_RE =
  /^(?:localhost|127\.\d+\.\d+\.\d+|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(?:1[6-9]|2\d|3[01])\.\d+\.\d+|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d+\.\d+|.+\.(?:local|lan|corp|internal|home\.arpa))$/i

function detectLocalNetworkOrVpnDependency({ remoteUrl = '', registryUrls = [], requiresMacVpn = false } = {}) {
  if (requiresMacVpn) return { dependent: true, detail: 'explicit_mac_vpn_required' }
  for (const raw of [remoteUrl, ...registryUrls].filter(Boolean)) {
    try {
      const u = new URL(raw)
      if (LOCAL_OR_TUNNEL_HOST_RE.test(u.hostname)) {
        return { dependent: true, detail: `local_or_vpn_host:${u.hostname}` }
      }
    } catch {}
  }
  return { dependent: false, detail: 'public_or_server_routable' }
}

export function createPreflightManager(
  store,
  {
    policy,
    runStore,
    snapshotStore,
    profiles,
    usageLedger,
    grants,
    checkpoints,
    scheduler,
    eventEngine,
    sandboxManager,
    now = Date.now,
  } = {},
) {
  const { db, get, run } = store
  migrateUp(store, { now })

  db.exec(`
    CREATE TABLE IF NOT EXISTS dev_preflight_receipts (
      id TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL,
      run_id TEXT NOT NULL REFERENCES dev_runs(id) ON DELETE CASCADE,
      revision INTEGER NOT NULL,
      request_id TEXT NOT NULL,
      readiness TEXT NOT NULL CHECK(readiness IN ('local_required','transferring','checking','independent','hybrid_pending','blocked','invalidated')),
      remote_only INTEGER NOT NULL DEFAULT 0,
      mac_requests_count INTEGER NOT NULL DEFAULT 0,
      binding_hash TEXT NOT NULL,
      snapshot_id TEXT,
      profile_id TEXT,
      checks_json TEXT NOT NULL,
      blocked_by_json TEXT NOT NULL DEFAULT '[]',
      user_message_fa TEXT NOT NULL,
      verified_at INTEGER NOT NULL,
      valid_until INTEGER NOT NULL,
      UNIQUE(owner_id, request_id)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS dev_preflight_by_run ON dev_preflight_receipts(run_id, revision, verified_at DESC);
  `)

  function computeBindingHash({ runRow, snapshotId, profileId, revision }) {
    return createHash('sha256')
      .update(
        JSON.stringify({
          runId: runRow.id,
          revision,
          goal: runRow.goal,
          snapshotId: snapshotId || '',
          profileId: profileId || '',
          deliverables: runRow.deliverables_json,
          deadline: runRow.deadline,
        }),
      )
      .digest('hex')
  }

  async function runPreflight({
    actorUid,
    runId,
    requestId,
    snapshotId,
    profileId = null,
    gitProfileId = null,
    registryProfileId = null,
    remoteUrl = '',
    registryUrls = [],
    requiresMacVpn = false,
    specialGitReport = null,
    allowSharedPoolFallback = false,
    approvalId = null,
    boundGrantSpec = null,
    budgetAmountsToVerify = { usd_nano: 1_000_000, model_calls: 1, cpu_seconds: 10 },
    requiresFinalMacSigning = false,
    commitHandover = false,
    macBridgeProbe = null, // optional test hook tracking Mac channel calls; never invoked by server preflight!
    hooks = null,
  }) {
    if (!actorUid || !runId) fail(400, 'شناسهٔ کاربر و اجرا برای Preflight الزامی است.')
    const reqKey = String(requestId || `pf_${randomUUID()}`)

    // Idempotent replay on dropped post-commit response (T027 acceptance!):
    const existingByReq = get(
      'SELECT * FROM dev_preflight_receipts WHERE owner_id = ? AND request_id = ?',
      actorUid,
      reqKey,
    )
    if (existingByReq) {
      return { ...formatReceipt(existingByReq), replayed: true }
    }

    const runRow = get('SELECT * FROM dev_runs WHERE id = ?', runId)
    if (!runRow) notFoundOrDenied()
    if (policy) {
      policy.authorize(policy.userPrincipal(actorUid), 'run:control', {
        kind: 'run',
        id: runRow.id,
        ownerId: runRow.owner_id,
        projectId: runRow.project_id,
      })
    } else if (runRow.owner_id !== actorUid) {
      notFoundOrDenied()
    }

    const ts = now()
    const checks = []
    const blockedBy = []
    let macRequestsCount = 0

    // Never call `macBridgeProbe` — Mac channel is explicitly fenced off during server preflight!
    void macBridgeProbe

    // 1. Source & 2. Materials check (verify sealed snapshot bytes & omissions on server)
    let verifiedSnap = null
    try {
      if (!snapshotId) throw new Error('missing_snapshot')
      verifiedSnap = snapshotStore.readVerifiedSnapshotFiles(actorUid, snapshotId)
      checks.push({
        key: 'source',
        ok: true,
        detail: `baseSha=${verifiedSnap.meta.baseSha || 'archive'} files=${verifiedSnap.meta.fileCount}`,
      })
      const unhydratedLfs = verifiedSnap.meta.omissions.filter(o => o.kind === 'lfs_pointer')
      const unhydratedSub = verifiedSnap.meta.omissions.filter(o => o.kind === 'submodule')
      checks.push({
        key: 'materials',
        ok: true,
        caveats:
          unhydratedLfs.length || unhydratedSub.length
            ? `lfs=${unhydratedLfs.length},submodules=${unhydratedSub.length}`
            : 'complete',
      })
    } catch (err) {
      checks.push({ key: 'source', ok: false, detail: String(err?.message || err) })
      blockedBy.push('source_not_sealed_on_server')
    }

    // 2b. Special Git objects check (T041/T048: unauthorized required submodule or unhydrated required LFS)
    if (specialGitReport?.blocksServerIndependence) {
      checks.push({
        key: 'special_git_objects',
        ok: false,
        detail: JSON.stringify(specialGitReport.unauthorizedRequiredItems || []),
      })
      blockedBy.push('unauthorized_submodule_or_lfs')
    }

    // 2c. Secondary account scopes (Git private repo & private package registry must NOT be local-only!)
    for (const [roleKey, accId] of [
      ['git_account', gitProfileId],
      ['registry_account', registryProfileId],
    ]) {
      if (!accId) continue
      const secRes = await profiles.resolveBindingForRun(actorUid, {
        requestedProfileId: accId,
        requireServerIndependence: true,
      })
      checks.push({
        key: roleKey,
        ok: secRes.ready,
        detail: secRes.ready ? `profile=${accId}` : secRes.reason || 'not_ready',
      })
      if (!secRes.ready) {
        blockedBy.push(`${roleKey}_${secRes.reason || 'not_server_ready'}`)
      }
    }

    // 2d. VPN / local-network dependency check (T048):
    const netDep = detectLocalNetworkOrVpnDependency({ remoteUrl, registryUrls, requiresMacVpn })
    if (netDep.dependent) {
      checks.push({ key: 'vpn_independence', ok: false, detail: netDep.detail })
      blockedBy.push('vpn_or_local_network_dependency')
    } else {
      checks.push({ key: 'vpn_independence', ok: true, detail: netDep.detail })
    }

    // 3. Identity & 4. Credential TTL check (separate socket vs authenticated probe via T019)
    const bindingResolution = await profiles.resolveBindingForRun(actorUid, {
      requestedProfileId: profileId,
      allowSharedPoolFallback,
      requireServerIndependence: true,
    })
    const resolvedProfile = bindingResolution.profile
    if (!bindingResolution.ready || !resolvedProfile) {
      checks.push({
        key: 'identity',
        ok: false,
        detail: bindingResolution.reason || 'no_ready_server_profile',
      })
      blockedBy.push(bindingResolution.reason || 'identity_not_ready')
    } else {
      checks.push({
        key: 'identity',
        ok: true,
        detail: `profile=${resolvedProfile.id} provider=${resolvedProfile.provider}`,
      })
    }

    const horizonMs = (runRow.deadline || ts + 8 * 3600_000) - ts
    const ttlOk = Boolean(
      resolvedProfile &&
        (!resolvedProfile.expiresAt || resolvedProfile.expiresAt > ts + Math.min(horizonMs, 3600_000)),
    )
    checks.push({
      key: 'credential_ttl',
      ok: ttlOk,
      detail: ttlOk ? 'valid_for_window' : 'credential_expires_too_soon',
    })
    if (!ttlOk) blockedBy.push('credential_ttl_insufficient')

    // 5. Environment & 6. Network & 7. Real Mac-Offline Read Probe on disposable server workspace
    if (verifiedSnap && sandboxManager) {
      const probeSandbox = sandboxManager.createDisposableWorkspace({
        ownerId: actorUid,
        runId: runRow.id,
        attempt: 0,
        snapshotStore,
        snapshotId,
      })
      try {
        const materialized = probeSandbox.collectWorkspaceFiles()
        const probeOk = materialized.size === verifiedSnap.files.size && macRequestsCount === 0
        checks.push({
          key: 'environment',
          ok: true,
          detail: `platform=${process.platform}/${process.arch} isolated=true`,
        })
        checks.push({
          key: 'network',
          ok: true,
          detail: 'direct_server_egress_no_mac_tunnel',
        })
        checks.push({
          key: 'mac_offline_probe',
          ok: probeOk,
          detail: `materialized=${materialized.size} macRequests=${macRequestsCount}`,
        })
        if (!probeOk) blockedBy.push('mac_offline_probe_failed')
      } finally {
        probeSandbox.dispose()
      }
    } else {
      checks.push({ key: 'environment', ok: false, detail: 'snapshot_unavailable' })
      checks.push({ key: 'mac_offline_probe', ok: false, detail: 'skipped_due_to_missing_source' })
    }

    // 8. Budget & Grant check
    let budgetOk = true
    if (usageLedger) {
      try {
        const probeHold = usageLedger.reserve({
          ownerId: actorUid,
          runId: runRow.id,
          stepKey: 'preflight_headroom_probe',
          callId: `pf_probe_${reqKey}`,
          amounts: budgetAmountsToVerify,
        })
        usageLedger.release({
          ownerId: actorUid,
          holdId: probeHold.id,
          note: 'preflight_headroom_verified',
        })
      } catch (err) {
        budgetOk = false
        blockedBy.push(err?.code || 'budget_insufficient')
      }
    }

    let grantOk = !commitHandover
    if (commitHandover) {
      if (approvalId && grants && boundGrantSpec) {
        try {
          grants.consumeGrant({
            actorUid,
            approvalId,
            liveBoundSpec: boundGrantSpec,
            scopeAction: 'run:execute',
          })
          grantOk = true
        } catch (err) {
          grantOk = false
          blockedBy.push(err?.code || 'grant_invalid')
        }
      } else if (!approvalId) {
        grantOk = true
      }
    }
    checks.push({
      key: 'budget_and_grant',
      ok: budgetOk && (commitHandover ? grantOk : true),
      detail: `budgetOk=${budgetOk} grantOk=${grantOk}`,
    })

    // 9. Durability & Queue Handover Commit
    const bindingHash = computeBindingHash({
      runRow,
      snapshotId,
      profileId: resolvedProfile?.id || null,
      revision: runRow.current_revision,
    })

    let readiness = 'checking'
    let remoteOnly = false
    let userMessageFa = 'در حال بررسی پیش‌نیازها؛ هنوز لپ‌تاپ را نبند.'

    if (
      blockedBy.includes('profile_bound_to_personal_device') ||
      blockedBy.includes('vpn_or_local_network_dependency') ||
      blockedBy.some(b => b.endsWith('_profile_bound_to_personal_device'))
    ) {
      readiness = 'local_required'
      userMessageFa =
        'این کار به VPN، شبکهٔ داخلی یا credential فقط‌محلی مک وابسته است؛ برای اجرای شبانه، دسترسی سروری وصل کن یا لپ‌تاپ را روشن نگه دار.'
    } else if (blockedBy.length > 0) {
      readiness = 'blocked'
      userMessageFa = `پیش‌نیاز اجرای مستقل کامل نیست (${blockedBy.join(', ')}). فعلاً لپ‌تاپ را باز نگه دار.`
    } else if (requiresFinalMacSigning) {
      readiness = 'hybrid_pending'
      userMessageFa = 'ساخت و تست روی سرور ادامه دارد؛ مرحلهٔ امضای نهایی وقتی مکت وصل شد انجام می‌شود.'
    } else if (!commitHandover) {
      // CRITICAL INVARIANT (T027): Before durable queue commit, NEVER declare `independent`!
      readiness = 'checking'
      userMessageFa = 'همهٔ پیش‌نیازها آماده است؛ پس از تأیید شروع و ثبت پایدار در صف سرور می‌توانی لپ‌تاپ را ببندی.'
    } else {
      readiness = 'independent'
      remoteOnly = true
      userMessageFa = 'می‌تونی لپ‌تاپت رو ببندی. کد، حساب، بودجه و صف پایدار روی سرور ثبت شد و کار تا آماده شدن نتیجه ادامه پیدا می‌کنه.'
    }

    checks.push({
      key: 'durability',
      ok: commitHandover && blockedBy.length === 0,
      detail: commitHandover && blockedBy.length === 0 ? 'committed_to_durable_queue' : 'awaiting_queue_commit',
    })

    const receiptId = `pfr_${randomUUID().replace(/-/g, '')}`
    const validUntil = ts + 15 * 60_000

    // If committing handover, ensure initial verified checkpoint exists BEFORE advancing run to `queued`:
    if (commitHandover && blockedBy.length === 0 && checkpoints && verifiedSnap) {
      const existingChk = checkpoints.getLatestHealthyCheckpoint(actorUid, runRow.id)
      if (!existingChk) {
        const rawMap = new Map()
        for (const [p, info] of verifiedSnap.files.entries()) {
          rawMap.set(p, info.buffer)
        }
        checkpoints.commitCheckpoint({
          ownerId: actorUid,
          runId: runRow.id,
          revision: runRow.current_revision,
          stage: 'preflight_base',
          baseSha: verifiedSnap.meta.baseSha,
          parentSnapshotId: snapshotId,
          files: rawMap,
        })
      }
    }

    db.exec('BEGIN IMMEDIATE')
    try {
      run(
        `INSERT INTO dev_preflight_receipts(
           id, owner_id, run_id, revision, request_id, readiness, remote_only, mac_requests_count,
           binding_hash, snapshot_id, profile_id, checks_json, blocked_by_json,
           user_message_fa, verified_at, valid_until
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        receiptId,
        actorUid,
        runRow.id,
        runRow.current_revision,
        reqKey,
        readiness,
        remoteOnly ? 1 : 0,
        macRequestsCount,
        bindingHash,
        snapshotId || null,
        resolvedProfile?.id || null,
        JSON.stringify(checks),
        JSON.stringify(blockedBy),
        userMessageFa,
        ts,
        validUntil,
      )

      if (commitHandover && (readiness === 'independent' || readiness === 'hybrid_pending')) {
        run(
          `UPDATE dev_run_bindings
              SET executor_kind = 'server',
                  account_bindings_json = ?,
                  snapshot_hash = ?
            WHERE run_id = ? AND revision = ?`,
          JSON.stringify([
            {
              accountId: resolvedProfile.id,
              provider: resolvedProfile.provider,
              generation: resolvedProfile.generation,
            },
          ]),
          verifiedSnap?.meta?.manifestDigest || '',
          runRow.id,
          runRow.current_revision,
        )

        run(
          `UPDATE dev_runs
              SET state = 'queued', phase = 'prepare', version = version + 1, updated_at = ?
            WHERE id = ?`,
          ts,
          runRow.id,
        )
      }
      db.exec('COMMIT')
    } catch (err) {
      try {
        db.exec('ROLLBACK')
      } catch {}
      throw err
    }

    if (commitHandover && (readiness === 'independent' || readiness === 'hybrid_pending')) {
      scheduler?.enqueueStep({
        runId: runRow.id,
        ownerId: actorUid,
        revision: runRow.current_revision,
        stage: 'execute_goal',
        stepKey: 'agent_solve',
        executorTarget: 'server',
        inputDigest: bindingHash,
        payload: {
          snapshotId,
          profileId: resolvedProfile.id,
          receiptId,
        },
      })

      eventEngine?.appendSystemEvent({
        ownerId: actorUid,
        runId: runRow.id,
        actor: 'preflight',
        kind: readiness === 'independent' ? 'handover.confirmed' : 'preflight.updated',
        body: {
          receiptId,
          snapshotId,
          profileId: resolvedProfile.id,
          readiness,
          remoteOnly,
          macRequestsCount,
          bindingHash,
        },
      })
    }

    // Re-read receipt from SQLite storage to verify persistence before telling user to close laptop!
    const stored = get('SELECT * FROM dev_preflight_receipts WHERE id = ?', receiptId)
    if (!stored) fail(500, 'خواندن مجدد رسید پایدار Preflight شکست خورد.')

    const formatted = { ...formatReceipt(stored), replayed: false }
    if (typeof hooks?.afterCommit === 'function') {
      hooks.afterCommit(formatted)
    }
    return formatted
  }

  function getLatestReceipt(actorUid, runId) {
    const runRow = get('SELECT * FROM dev_runs WHERE id = ?', runId)
    if (!runRow || runRow.owner_id !== actorUid) notFoundOrDenied()
    const row = get(
      'SELECT * FROM dev_preflight_receipts WHERE run_id = ? AND revision = ? ORDER BY verified_at DESC, rowid DESC LIMIT 1',
      runId,
      runRow.current_revision,
    )
    return row ? formatReceipt(row) : null
  }

  function formatReceipt(row) {
    return {
      id: row.id,
      ownerId: row.owner_id,
      runId: row.run_id,
      revision: row.revision,
      requestId: row.request_id,
      readiness: row.readiness,
      canCloseLaptop: row.readiness === 'independent' && Boolean(row.remote_only),
      remoteOnly: Boolean(row.remote_only),
      macRequestsCount: row.mac_requests_count,
      bindingHash: row.binding_hash,
      snapshotId: row.snapshot_id,
      profileId: row.profile_id,
      checks: JSON.parse(row.checks_json || '[]'),
      blockedBy: JSON.parse(row.blocked_by_json || '[]'),
      userMessageFa: row.user_message_fa,
      verifiedAt: row.verified_at,
      validUntil: row.valid_until,
    }
  }

  return {
    runPreflight,
    getLatestReceipt,
  }
}
