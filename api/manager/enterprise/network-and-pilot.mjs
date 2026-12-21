// Unified Network/Redirect Policy, Tenant-Isolated Enterprise Runner, Dated File Fallback & Multi-Software Pilot
// (`T069`, `T070`, `T071`, `T072`, `T073`, `T074`, `T075`, `T076` · `FR18`, `FR19` · `A18`, `A19`).

import { randomUUID, createHash } from 'node:crypto'
import { isIP } from 'node:net'
import { fail } from '../../store.mjs'
import { inspectUntrustedContent, notFoundOpaque } from '../policy/authority.mjs'

function isPrivateOrForbiddenHost(hostnameOrIp) {
  const h = String(hostnameOrIp || '').toLowerCase().replace(/^\[|\]$/g, '')
  if (!h) return true
  if (
    h === 'localhost' ||
    h === '0.0.0.0' ||
    h === '::1' ||
    /\.(?:local|internal|corp|intranet|lan|home|arpa|onion|invalid)$/i.test(h)
  ) {
    return true
  }
  if (isIP(h) === 4) {
    const [a, b] = h.split('.').map(Number)
    if (
      a === 10 ||
      a === 127 ||
      a === 0 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127)
    ) {
      return true
    }
  }
  if (isIP(h) === 6) {
    if (h === '::1' || h.startsWith('fe80:') || h.startsWith('fc') || h.startsWith('fd')) return true
  }
  return false
}

// T069: Validate every hop of an outbound public request + DNS resolved IP (zero redirect bypass to intranet/metadata!)
export function validatePublicHopChain(hops = []) {
  // hops: [{ url, resolvedIp }]
  if (!Array.isArray(hops) || hops.length === 0) fail(400, 'مسیر شبکه خالی است.')
  if (hops.length > 5) fail(403, 'تعداد تغییر مسیر (Redirect) بیش از حد مجاز است.')

  for (let i = 0; i < hops.length; i++) {
    const hop = hops[i]
    let u
    try {
      u = new URL(hop.url)
    } catch {
      fail(400, 'نشانی مقصد معتبر نیست.')
    }
    if (u.protocol !== 'https:' || u.username || u.password || (u.port && u.port !== '443')) {
      fail(403, `مقصد غیرامن در گام ${i + 1} مسدود شد.`)
    }
    if (isPrivateOrForbiddenHost(u.hostname) || (hop.resolvedIp && isPrivateOrForbiddenHost(hop.resolvedIp))) {
      fail(403, `تغییر مسیر (Redirect) یا اتصال از محیط عمومی به شبکهٔ داخلی/محلی (${u.hostname}) مسدود شد.`)
    }
  }
  return { allowed: true, finalOrigin: new URL(hops.at(-1).url).origin }
}

// T072: Sanitize spreadsheet formula injection (`=`, `+`, `-`, `@` leading cells) & mark static file snapshot!
export function importDatedFileFallback({
  fileName,
  exportedAtIso,
  allowedColumns = [],
  rows = [],
}) {
  if (!exportedAtIso || Number.isNaN(Date.parse(exportedAtIso))) {
    fail(400, 'زمان تهیهٔ فایل خروجی باید مشخص باشد تا به‌جای دادهٔ زنده اشتباه گرفته نشود.')
  }
  const allowedSet = new Set(allowedColumns)
  const sanitizedRows = rows.map(r => {
    const cleanRow = {}
    for (const [col, val] of Object.entries(r || {})) {
      if (allowedSet.size > 0 && !allowedSet.has(col)) continue
      const strVal = String(val ?? '')
      // Neutralize spreadsheet formula / hyperlink execution (`contracts/discovery-and-login.md` §2.4):
      const formulaNeutralized = /^[=+\-@]/.test(strVal.trim()) && !/^-?\d+(?:\.\d+)?$/.test(strVal.trim())
        ? `'${strVal}`
        : strVal
      cleanRow[col] = inspectUntrustedContent(formulaNeutralized).safeText
    }
    return cleanRow
  })

  return {
    sourceMode: 'static_file_snapshot',
    isLiveConnection: false,
    eligibleForDailySchedule: false, // `T072`: فایل هرگز به‌عنوان دادهٔ زنده یا قابل زمان‌بندی معرفی نمی‌شود!
    fileName,
    exportedAtIso,
    rowCount: sanitizedRows.length,
    rows: sanitizedRows,
    disclosureFa: `این گزارش از روی فایل ایستا (${fileName} · تهیه‌شده در ${exportedAtIso}) ساخته شده است؛ اتصال زنده یا قابل زمان‌بندی خودکار نیست.`,
  }
}

export function createEnterpriseAndPilotEngine(store, { authority, catalog, now = Date.now } = {}) {
  const { db, get, all, run } = store

  db.exec(`
    CREATE TABLE IF NOT EXISTS manager_enterprise_runners (
      runner_id TEXT PRIMARY KEY,
      owner_uid TEXT NOT NULL,
      workspace_id TEXT NOT NULL,
      label TEXT NOT NULL,
      allowed_origins_json TEXT NOT NULL,
      token_hash TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('active','revoked')),
      created_at INTEGER NOT NULL
    ) STRICT;

    CREATE TABLE IF NOT EXISTS manager_pilot_sources (
      id TEXT PRIMARY KEY,
      owner_uid TEXT NOT NULL,
      workspace_id TEXT NOT NULL,
      source_kind TEXT NOT NULL CHECK(source_kind IN ('messaging_threads','calendar_meetings','crm_deals','analytic_sheet','board_tasks')),
      vendor_name TEXT NOT NULL,
      access_state TEXT NOT NULL CHECK(access_state IN ('verified_read','forbidden','stale')),
      revision_ts INTEGER NOT NULL,
      payload_json TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    ) STRICT;
  `)

  // T070: Pair an outbound-only enterprise runner strictly bound to ONE workspace & fixed internal origin allowlist!
  function pairEnterpriseRunner(actorUid, workspaceId, { label, allowedInternalOrigins = [] }) {
    authority.getWorkspace(actorUid, workspaceId)
    if (!Array.isArray(allowedInternalOrigins) || allowedInternalOrigins.length === 0) {
      fail(400, 'فهرست مقصدهای مجاز داخلی برای اجراگر سازمانی الزامی است.')
    }
    const normalizedOrigins = allowedInternalOrigins.map(u => new URL(u).origin.toLowerCase())
    const runnerId = 'mrun_' + randomUUID().replace(/-/g, '').slice(0, 16)
    const rawToken = 'mrtok_' + randomUUID().replace(/-/g, '')
    const tokenHash = createHash('sha256').update(rawToken).digest('hex')

    run(
      `INSERT INTO manager_enterprise_runners(runner_id, owner_uid, workspace_id, label, allowed_origins_json, token_hash, state, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 'active', ?)`,
      runnerId,
      actorUid,
      workspaceId,
      label,
      JSON.stringify(normalizedOrigins),
      tokenHash,
      now(),
    )
    return { runnerId, runnerToken: rawToken, workspaceId, allowedOrigins: normalizedOrigins }
  }

  function routeThroughEnterpriseRunner(actorUid, workspaceId, { runnerId, targetUrl }) {
    const row = get('SELECT * FROM manager_enterprise_runners WHERE runner_id = ?', runnerId)
    if (!row || row.owner_uid !== actorUid) notFoundOpaque()
    // T070 & A18: Company B (`workspaceId !== row.workspace_id`) CANNOT read through Company A's runner even under same user!
    if (row.workspace_id !== workspaceId) {
      fail(403, 'اجراگر سازمانی مختص شرکت اول است و فضای کاری دوم اجازهٔ استفاده از آن را ندارد.')
    }
    if (row.state !== 'active') fail(409, 'این اجراگر سازمانی غیرفعال شده است.')
    const targetOrigin = new URL(targetUrl).origin.toLowerCase()
    const allowed = JSON.parse(row.allowed_origins_json || '[]')
    if (!allowed.includes(targetOrigin)) {
      fail(403, 'این نشانی در فهرست مقصدهای مجاز اجراگر سازمانی نیست.')
    }
    return { routedVia: runnerId, targetOrigin, outboundOnly: true }
  }

  // T071: Detect Mac-dependent access & evaluate consented migration to cloud server!
  function evaluateMacToServerMigration({
    isIntranetOnly = false,
    hasAutomationBanByVendor = false,
    userConsentedToServerMigration = false,
    completedIndependentServerLogin = false,
  }) {
    if (hasAutomationBanByVendor) {
      return {
        canMigrateToServer: false,
        recommendedFallback: 'official_api_or_dated_file',
        explanationFa:
          'قوانین این فروشنده خودکارسازی مرورگر را مجاز نمی‌داند؛ فقط مسیر API رسمی یا گزارش از روی فایل خروجی فعال است.',
      }
    }
    if (isIntranetOnly) {
      return {
        canMigrateToServer: false,
        recommendedFallback: 'enterprise_runner_or_dated_file',
        explanationFa:
          'این سامانه فقط داخل شبکهٔ شرکت باز می‌شود و سرور ابری همراه به آن راه ندارد. برای کار هنگام خاموشی مک، باید اجراگر سازمانی داخل شرکت نصب شود.',
      }
    }
    if (!userConsentedToServerMigration || !completedIndependentServerLogin) {
      return {
        canMigrateToServer: true,
        migrated: false,
        explanationFa:
          'نشست فعلی روی مک شخصی شماست و خودکار کپی نمی‌شود. با تأیید شما و یک ورود مستقل روی کامپیوتر همراه، پیگیری شبانه فعال می‌شود.',
      }
    }
    return {
      canMigrateToServer: true,
      migrated: true,
      explanationFa: 'انتقال با رضایت و ورود مستقل انجام شد؛ اکنون با خاموش بودن مک هم کار ادامه می‌یابد.',
    }
  }

  // T073, T074, T075: Register/update pilot data sources (Thread-aware Email/Slack2, Calendar Meetings, CRM, Analytic Sheet, Board)
  function upsertPilotSource(
    actorUid,
    workspaceId,
    { id = null, sourceKind, vendorName, accessState = 'verified_read', revisionTs = now(), payload = {} },
  ) {
    authority.getWorkspace(actorUid, workspaceId)
    const sourceId = id || `mps_${sourceKind}_${vendorName.toLowerCase().replace(/[^a-z0-9]+/g, '')}`
    run(
      `INSERT INTO manager_pilot_sources(id, owner_uid, workspace_id, source_kind, vendor_name, access_state, revision_ts, payload_json, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         access_state = excluded.access_state,
         revision_ts = excluded.revision_ts,
         payload_json = excluded.payload_json,
         updated_at = excluded.updated_at`,
      sourceId,
      actorUid,
      workspaceId,
      sourceKind,
      vendorName,
      accessState,
      Number(revisionTs),
      JSON.stringify(payload),
      now(),
    )
    return sourceId
  }

  // T073–T076 & A19: Execute a combined cross-software manager query across Messaging Threads + Board + Calendar + CRM + Sheet!
  //   - Deduplicates a commitment appearing across Messaging + Board + Calendar Meeting by shared `commitmentKey` / `taskKey`
  //   - Reflects meeting reschedule or cancellation (`T074`)
  //   - Reconciles CRM vs Analytic Sheet with different revision timestamps (`A19`: cites fresh CRM v2 over stale Sheet v1!)
  //   - Reports inaccessible (`forbidden`) sources honestly without guessing zeroes
  //   - Separates `verified_read` pilot connectors from `guide_only` catalog rows (`T076`)
  function runCrossSoftwarePilotQuery(actorUid, workspaceId) {
    authority.getWorkspace(actorUid, workspaceId)
    const rows = all(
      'SELECT * FROM manager_pilot_sources WHERE owner_uid = ? AND workspace_id = ? ORDER BY revision_ts DESC',
      actorUid,
      workspaceId,
    )

    const inaccessibleSources = []
    const commitmentMap = new Map() // key -> merged commitment with all fresh evidence refs
    const activeMeetings = []
    const cancelledOrMovedMeetings = []
    const revenueSnapshots = []

    const pendingCalendarTaskLinks = []

    for (const r of rows) {
      if (r.access_state === 'forbidden') {
        inaccessibleSources.push({ sourceKind: r.source_kind, vendorName: r.vendor_name })
        continue
      }
      const payload = JSON.parse(r.payload_json || '{}')

      if (r.source_kind === 'messaging_threads' || r.source_kind === 'board_tasks') {
        for (const item of payload.items || []) {
          const key = item.taskKey || `${r.source_kind}:${item.id}`
          if (!commitmentMap.has(key)) {
            commitmentMap.set(key, {
              key,
              title: item.title,
              owner: item.owner,
              status: item.status,
              sources: [],
              latestRevisionTs: r.revision_ts,
            })
          }
          const entry = commitmentMap.get(key)
          entry.sources.push({ sourceKind: r.source_kind, vendor: r.vendor_name, refId: item.id, revisionTs: r.revision_ts })
        }
      }

      if (r.source_kind === 'calendar_meetings') {
        for (const mtg of payload.meetings || []) {
          if (mtg.state === 'cancelled' || mtg.rescheduledFrom) {
            cancelledOrMovedMeetings.push({
              meetingId: mtg.id,
              title: mtg.title,
              state: mtg.state,
              newStartIso: mtg.startIso || null,
              rescheduledFrom: mtg.rescheduledFrom || null,
            })
          }
          if (mtg.state !== 'cancelled') {
            activeMeetings.push(mtg)
          }
          for (const linkedTask of mtg.linkedTaskKeys || []) {
            pendingCalendarTaskLinks.push({
              linkedTask,
              linkInfo: {
                sourceKind: 'calendar_meetings',
                vendor: r.vendor_name,
                refId: mtg.id,
                meetingState: mtg.state,
                startIso: mtg.startIso,
              },
            })
          }
        }
      }

      if (r.source_kind === 'crm_deals' || r.source_kind === 'analytic_sheet') {
        if (typeof payload.metricAmountUsd === 'number') {
          revenueSnapshots.push({
            sourceKind: r.source_kind,
            vendorName: r.vendor_name,
            amountUsd: payload.metricAmountUsd,
            revisionTs: r.revision_ts,
            evidenceRef: payload.evidenceRef || r.id,
          })
        }
      }
    }

    for (const { linkedTask, linkInfo } of pendingCalendarTaskLinks) {
      if (commitmentMap.has(linkedTask)) {
        commitmentMap.get(linkedTask).sources.push(linkInfo)
      }
    }

    // Sort revenue snapshots by `revisionTs DESC` so fresh CRM overrides stale sheet while surfacing the staleness diff (`A19`)!
    revenueSnapshots.sort((a, b) => b.revisionTs - a.revisionTs)
    const authoritativeRevenue = revenueSnapshots[0] || null
    const staleDiscrepancies = revenueSnapshots
      .slice(1)
      .filter(s => authoritativeRevenue && s.amountUsd !== authoritativeRevenue.amountUsd)

    const catalogSummary = catalog
      ? {
          guideOnlyCount: catalog.listCatalogDossiers().filter(d => d.assuranceLevel === 'guide_only').length,
          verifiedPilotSourcesCount: rows.filter(r => r.access_state === 'verified_read').length,
        }
      : null

    return {
      mergedCommitments: [...commitmentMap.values()],
      activeMeetings,
      cancelledOrMovedMeetings,
      authoritativeRevenue,
      staleDiscrepancies,
      inaccessibleSources,
      catalogSummary,
    }
  }

  return {
    pairEnterpriseRunner,
    routeThroughEnterpriseRunner,
    evaluateMacToServerMigration,
    upsertPilotSource,
    runCrossSoftwarePilotQuery,
  }
}
