// Account-Level Channel Capability Registry, Private Credential Vault & Homonymous Page Picker,
// Manual Export Bundle Fallback, Content Calendar (Jalali + Gregorian + IANA Timezones),
// Native-vs-Local Queue Mutual Exclusion, Mac-Offline Audit & `M04` Multi-Account Coordination
// (`api/creator/delivery/channels-and-calendar.mjs` · `T049–T056` · `FR13`, `FR14` · `A13`, `A14` · `M04` · `D14–D17`).

import { existsSync, readFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { fail } from '../../store.mjs'

const MODULE_DIR = dirname(fileURLToPath(import.meta.url))

function parseCsvRows(csvText) {
  const rows = []
  let cur = []
  let field = ''
  let inQuotes = false
  for (let i = 0; i < csvText.length; i++) {
    const ch = csvText[i]
    if (inQuotes) {
      if (ch === '"' && csvText[i + 1] === '"') {
        field += '"'
        i++
      } else if (ch === '"') {
        inQuotes = false
      } else {
        field += ch
      }
    } else if (ch === '"') {
      inQuotes = true
    } else if (ch === ',') {
      cur.push(field)
      field = ''
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && csvText[i + 1] === '\n') i++
      cur.push(field)
      field = ''
      if (cur.some(c => c.trim().length > 0)) rows.push(cur)
      cur = []
    } else {
      field += ch
    }
  }
  if (field.length > 0 || cur.length > 0) {
    cur.push(field)
    if (cur.some(c => c.trim().length > 0)) rows.push(cur)
  }
  return rows
}

function loadCatalogGuide() {
  const candidates = [
    resolve('docs/specs/003-creator-marketing/catalog/tools.csv'),
    join(MODULE_DIR, 'tools.csv'),
  ]
  const found = candidates.find(p => existsSync(p))
  if (!found) return []
  const parsed = parseCsvRows(readFileSync(found, 'utf8'))
  if (parsed.length <= 1) return []
  return parsed.slice(1).map(cols => ({
    code: cols[0]?.trim(),
    groupFa: cols[1]?.trim(),
    name: cols[2]?.trim(),
    purposeFa: cols[3]?.trim(),
    authMethodFa: cols[4]?.trim(),
    operationsFa: cols[5]?.trim(),
    constraintsFa: cols[6]?.trim(),
    evidenceRequiredFa: cols[7]?.trim(),
    fallbackAndProbeFa: cols[8]?.trim(),
    docsUrls: String(cols[9] || '')
      .split(/\s+/)
      .filter(Boolean),
    catalogStatusFa: cols[10]?.trim() || 'راهنما، در این بسته تست زنده نشده',
    // T049: Discovering a tool in the catalog NEVER claims an active connection!
    evidenceLevel: 'research_guide',
    isActiveConnection: false,
  }))
}

const CATALOG_GUIDE = loadCatalogGuide()

// Convert local `(year, month, day, hour, minute)` in a specific IANA `timeZone` to exact UTC epoch ms,
// detecting DST spring-forward skipped hours & fall-back repeated hours (`T054`)!
export function resolveIanaLocalTimeToUtc({
  year,
  month,
  day,
  hour,
  minute = 0,
  timeZone = 'Asia/Tehran',
  disambiguateRepeated = 'earlier', // 'earlier' | 'later'
}) {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hour12: false,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  })

  const partsAt = utcMs => {
    const map = {}
    for (const p of fmt.formatToParts(new Date(utcMs))) {
      if (p.type !== 'literal') map[p.type] = Number(p.value)
    }
    if (map.hour === 24) map.hour = 0
    return map
  }

  // Search candidate offsets within `[-14h, +14h]` around naive UTC at 15-minute resolution:
  const naiveUtc = Date.UTC(year, month - 1, day, hour, minute, 0, 0)
  const matchingUtcMs = []
  for (let offsetMin = -14 * 60; offsetMin <= 14 * 60; offsetMin += 15) {
    const candidateUtc = naiveUtc - offsetMin * 60_000
    const p = partsAt(candidateUtc)
    if (p.year === year && p.month === month && p.day === day && p.hour === hour && p.minute === minute) {
      if (!matchingUtcMs.includes(candidateUtc)) matchingUtcMs.push(candidateUtc)
    }
  }
  matchingUtcMs.sort((a, b) => a - b)

  let dstWarning = null
  let chosenUtcMs
  if (matchingUtcMs.length === 0) {
    // Skipped hour during DST spring-forward! Advance cleanly to next valid minute (`hour + 1`):
    dstWarning = 'skipped_dst_hour_adjusted_forward'
    const fallback = resolveIanaLocalTimeToUtc({
      year,
      month,
      day,
      hour: (hour + 1) % 24,
      minute,
      timeZone,
    })
    chosenUtcMs = fallback.utcMs
  } else if (matchingUtcMs.length > 1) {
    dstWarning = 'repeated_dst_hour_disambiguated'
    chosenUtcMs = disambiguateRepeated === 'later' ? matchingUtcMs.at(-1) : matchingUtcMs[0]
  } else {
    chosenUtcMs = matchingUtcMs[0]
  }

  const jalaliFa = new Intl.DateTimeFormat('fa-IR-u-ca-persian', {
    timeZone,
    weekday: 'long',
    year: 'numeric',
    month: 'long',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(new Date(chosenUtcMs))

  return {
    utcMs: chosenUtcMs,
    utcIso: new Date(chosenUtcMs).toISOString(),
    timeZone,
    jalaliFullFa: jalaliFa,
    dstWarning,
    ambiguousOccurrences: matchingUtcMs.length,
  }
}

export function scrubSecretsFromLog(text) {
  return String(text || '').replace(
    /(?:Bearer\s+[A-Za-z0-9._~+/-]+|tok_[A-Za-z0-9_-]{8,}|ig_sec_[A-Za-z0-9_-]{6,}|otp[:=\s]*\d{4,8})/gi,
    '[REDACTED_PRIVATE_CREDENTIAL]',
  )
}

export function createChannelsAndCalendarEngine(
  store,
  { brands, assets, reviews, now = Date.now } = {},
) {
  const { db, get, all, run } = store

  db.exec(`
    CREATE TABLE IF NOT EXISTS creator_channel_accounts (
      id TEXT PRIMARY KEY,
      owner_uid TEXT NOT NULL,
      brand_id TEXT NOT NULL,
      channel TEXT NOT NULL,
      account_label TEXT NOT NULL,
      account_role TEXT NOT NULL DEFAULT 'PRIMARY',
      external_account_id TEXT NOT NULL,
      account_tier TEXT NOT NULL DEFAULT 'business_api',
      granted_ops_json TEXT NOT NULL DEFAULT '[]',
      sealed_credential BLOB,
      connection_generation INTEGER NOT NULL DEFAULT 1,
      status TEXT NOT NULL DEFAULT 'connected',
      last_verified_at INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      UNIQUE(owner_uid, brand_id, channel, external_account_id)
    ) STRICT;

    CREATE TABLE IF NOT EXISTS creator_calendar_slots (
      id TEXT PRIMARY KEY,
      owner_uid TEXT NOT NULL,
      brand_id TEXT NOT NULL,
      campaign_id TEXT,
      slot_kind TEXT NOT NULL CHECK(slot_kind IN ('internal_calendar_note','scheduled_delivery_slot','event_milestone')),
      title_fa TEXT NOT NULL,
      channel TEXT,
      account_id TEXT,
      timezone TEXT NOT NULL DEFAULT 'Asia/Tehran',
      scheduled_utc_ms INTEGER NOT NULL,
      jalali_display_fa TEXT NOT NULL,
      publish_armed INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL
    ) STRICT;

    CREATE TABLE IF NOT EXISTS creator_placements (
      id TEXT PRIMARY KEY,
      owner_uid TEXT NOT NULL,
      brand_id TEXT NOT NULL,
      campaign_id TEXT NOT NULL,
      campaign_revision INTEGER NOT NULL DEFAULT 1,
      logical_group TEXT NOT NULL,
      asset_id TEXT,
      channel TEXT NOT NULL,
      account_id TEXT,
      schedule_mode TEXT NOT NULL DEFAULT 'hamrah_local_queue' CHECK(schedule_mode IN ('hamrah_local_queue','platform_native_schedule','manual_export','draft_only')),
      scheduled_utc_ms INTEGER,
      timezone TEXT NOT NULL DEFAULT 'Asia/Tehran',
      state TEXT NOT NULL,
      consent_id TEXT,
      native_schedule_id TEXT,
      external_id TEXT,
      public_url TEXT,
      visibility TEXT NOT NULL DEFAULT 'public',
      worker_lease_owner TEXT,
      worker_lease_until INTEGER,
      updated_at INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS cr_pl_camp ON creator_placements(owner_uid, campaign_id, state);
  `)

  // T049: Query catalog guide OR unfamiliar tool lookup WITHOUT claiming active connection or leaking private tokens!
  function lookupChannelCapabilityGuide({ serviceName, privateBrandTokens = [] } = {}) {
    const clean = String(serviceName || '').trim()
    for (const tok of privateBrandTokens) {
      if (tok && tok.length >= 3 && clean.toLowerCase().includes(String(tok).toLowerCase())) {
        fail(403, 'نام یا دادهٔ خصوصی برند نباید در جست‌وجوی مستندات ابزار بیرونی قرار گیرد.')
      }
    }
    const exact = CATALOG_GUIDE.find(c => c.name.toLowerCase() === clean.toLowerCase() || c.code === clean)
    if (exact) {
      return {
        foundInCatalog: true,
        entry: exact,
        isActiveConnection: false, // Never conflate catalog lookup with live connection!
      }
    }
    return {
      foundInCatalog: false,
      isActiveConnection: false,
      unfamiliarServicePlan: {
        sanitizedDocSearchQuery: `${clean} official API content publishing permissions`,
        recommendedFallback: 'manual_export_bundle',
        requiresExplicitAccountProbe: true,
      },
    }
  }

  function listCatalogTools() {
    return CATALOG_GUIDE
  }

  // T050 & T051: Register private channel credential in encrypted vault (never touching chat/LLM logs!),
  // separating homonymous pages by `externalAccountId` and `accountRole` (`CLASS` vs `PERSONAL`)!
  function connectChannelAccount(
    ownerUid,
    {
      brandId,
      channel,
      accountLabel,
      accountRole = 'PRIMARY', // e.g. 'CLASS' | 'PERSONAL'
      externalAccountId,
      accountTier = 'business_api', // 'business_api' | 'personal_restricted' | 'cms_editor' | 'manual_only'
      grantedOperations = ['identity_verify', 'read_content'],
      secretCredential = null,
    },
  ) {
    brands.getBrand(ownerUid, brandId)
    const ts = now()
    const existing = get(
      'SELECT id, connection_generation FROM creator_channel_accounts WHERE owner_uid = ? AND brand_id = ? AND channel = ? AND external_account_id = ?',
      ownerUid,
      brandId,
      channel,
      externalAccountId,
    )
    const sealed = secretCredential ? store.seal(`${ownerUid}/creator_ch/${externalAccountId}`, { token: secretCredential }) : null

    if (existing) {
      const nextGen = existing.connection_generation + 1
      run(
        `UPDATE creator_channel_accounts
         SET account_label = ?, account_role = ?, account_tier = ?, granted_ops_json = ?,
             sealed_credential = COALESCE(?, sealed_credential), connection_generation = ?,
             status = 'connected', updated_at = ?
         WHERE id = ? AND owner_uid = ?`,
        accountLabel,
        accountRole,
        accountTier,
        JSON.stringify(grantedOperations),
        sealed,
        nextGen,
        ts,
        existing.id,
        ownerUid,
      )
      return getChannelAccount(ownerUid, existing.id)
    }

    const id = 'cacc_' + randomUUID().replace(/-/g, '').slice(0, 16)
    run(
      `INSERT INTO creator_channel_accounts(
         id, owner_uid, brand_id, channel, account_label, account_role, external_account_id,
         account_tier, granted_ops_json, sealed_credential, connection_generation, status, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 'connected', ?, ?)`,
      id,
      ownerUid,
      brandId,
      channel,
      accountLabel,
      accountRole,
      externalAccountId,
      accountTier,
      JSON.stringify(grantedOperations),
      sealed,
      ts,
      ts,
    )
    return getChannelAccount(ownerUid, id)
  }

  function getChannelAccount(ownerUid, accountId) {
    const row = get('SELECT * FROM creator_channel_accounts WHERE id = ?', accountId)
    if (!row || row.owner_uid !== ownerUid) fail(404, 'حساب کانال پیدا نشد.')
    return {
      id: row.id,
      brandId: row.brand_id,
      channel: row.channel,
      accountLabel: row.account_label,
      accountRole: row.account_role,
      externalAccountId: row.external_account_id,
      accountTier: row.account_tier,
      grantedOperations: JSON.parse(row.granted_ops_json || '[]'),
      connectionGeneration: row.connection_generation,
      status: row.status,
      // Never return `sealed_credential`!
      canRead: JSON.parse(row.granted_ops_json || '[]').includes('read_content'),
      canPublishPublic:
        row.account_tier !== 'personal_restricted' &&
        row.account_tier !== 'manual_only' &&
        JSON.parse(row.granted_ops_json || '[]').includes('publish_public'),
      canCreateDraftOnly: JSON.parse(row.granted_ops_json || '[]').includes('upload_draft'),
      canReadAnalytics: JSON.parse(row.granted_ops_json || '[]').includes('read_analytics'),
    }
  }

  function listBrandAccounts(ownerUid, brandId, { channel = null } = {}) {
    brands.getBrand(ownerUid, brandId)
    const rows = channel
      ? all('SELECT id FROM creator_channel_accounts WHERE owner_uid = ? AND brand_id = ? AND channel = ? ORDER BY created_at ASC', ownerUid, brandId, channel)
      : all('SELECT id FROM creator_channel_accounts WHERE owner_uid = ? AND brand_id = ? ORDER BY created_at ASC', ownerUid, brandId)
    return rows.map(r => getChannelAccount(ownerUid, r.id))
  }

  // T050 & T051: Disambiguate homonymous connected pages & run zero-write identity probe (`A13`)!
  async function verifyAccountIdentityZeroWrite(ownerUid, { accountId, probeAdapter = null }) {
    const acc = getChannelAccount(ownerUid, accountId)
    let probeResult = { externalAccountId: acc.externalAccountId, writesExecuted: 0, verified: true }
    if (typeof probeAdapter === 'function') {
      probeResult = await probeAdapter({ externalAccountId: acc.externalAccountId, readOnly: true })
      if ((probeResult.writesExecuted || 0) > 0) {
        fail(500, 'آزمون هویت کانال نباید هیچ عمل نوشتنی در مقصد ایجاد کند.')
      }
    }
    run('UPDATE creator_channel_accounts SET last_verified_at = ? WHERE id = ? AND owner_uid = ?', now(), acc.id, ownerUid)
    return {
      account: getChannelAccount(ownerUid, acc.id),
      writesExecuted: 0,
      capabilitiesMatrix: {
        identityVerified: Boolean(probeResult.verified),
        readAllowed: acc.canRead,
        publishAllowed: acc.canPublishPublic,
        analyticsAllowed: acc.canReadAnalytics,
      },
    }
  }

  // T052 & A13: Select delivery route (`official_api` vs `manual_export_bundle`) without ever faking publish!
  function resolveDeliveryModeOrManualBundle(
    ownerUid,
    { brandId, campaignId, channel, accountId = null, assetId, captionFa },
  ) {
    const camp = brands.getCampaign(ownerUid, campaignId)
    const asset = assets.getAsset(ownerUid, assetId, { expectedBrandId: brandId })
    const accounts = listBrandAccounts(ownerUid, brandId, { channel })

    // If multiple homonymous accounts exist and `accountId` wasn't specified -> ask explicit page choice (`T050`, `A13`)!
    if (!accountId && accounts.length > 1) {
      return {
        mode: 'needs_account_selection',
        claimedPublished: false,
        questionFa: `چند حساب برای «${channel}» متصل است؛ کدام صفحه مقصد است؟`,
        accountChoices: accounts.map(a => ({
          accountId: a.id,
          labelFa: `${a.accountLabel} (${a.accountRole} · شناسه: ${a.externalAccountId} · حق نشر: ${a.canPublishPublic ? 'دارد' : 'فقط خواندنی/دستی'})`,
        })),
      }
    }

    const account = accountId ? getChannelAccount(ownerUid, accountId) : accounts[0] || null
    const catalogItem = CATALOG_GUIDE.find(c => c.name.toLowerCase() === channel.toLowerCase())

    // Aparat (`C14`), uncataloged service, or account without `publish_public` -> clean Manual Export Bundle!
    if (!account || !account.canPublishPublic || channel.toLowerCase() === 'aparat') {
      return {
        mode: 'manual_export_bundle',
        claimedPublished: false,
        status: 'manual_bundle_ready',
        reason:
          channel.toLowerCase() === 'aparat'
            ? 'vendor_no_official_auto_publish_api'
            : !account
              ? 'no_connected_account'
              : 'account_lacks_publish_permission',
        bundle: {
          campaignId: camp.id,
          revision: camp.revision,
          channel,
          downloadUrl: `/api/creator/assets/${asset.id}/download`,
          fileName: asset.fileName,
          readyCaptionFa: captionFa,
          manualChecklistFa: [
            `۱. فایل نهایی تاییدشده (${asset.fileName}) را از لینک امن بالا دریافت کن.`,
            `۲. وارد پنل رسمی «${catalogItem?.name || channel}» شو و متن آماده و زیرنویس را بارگذاری کن.`,
            `۳. پس از انتشار دستی، در صورت تمایل لینک عمومی را برای پیگیری ثبت کن.`,
          ],
        },
      }
    }

    return {
      mode: 'official_api',
      claimedPublished: false,
      account,
    }
  }

  // T053, T054, D14: Add private content calendar note (`publishArmed: false`, `0` publish jobs!)
  function addPrivateCalendarNote(
    ownerUid,
    { brandId, campaignId = null, titleFa, year, month, day, hour, minute = 0, timeZone = 'Asia/Tehran' },
  ) {
    brands.getBrand(ownerUid, brandId)
    const resolved = resolveIanaLocalTimeToUtc({ year, month, day, hour, minute, timeZone })
    const id = 'ccal_' + randomUUID().replace(/-/g, '').slice(0, 16)
    run(
      `INSERT INTO creator_calendar_slots(
         id, owner_uid, brand_id, campaign_id, slot_kind, title_fa, timezone, scheduled_utc_ms, jalali_display_fa, publish_armed, created_at
       ) VALUES (?, ?, ?, ?, 'internal_calendar_note', ?, ?, ?, ?, 0, ?)`,
      id,
      ownerUid,
      brandId,
      campaignId,
      titleFa,
      timeZone,
      resolved.utcMs,
      resolved.jalaliFullFa,
      now(),
    )
    return {
      slotId: id,
      slotKind: 'internal_calendar_note',
      publishArmed: false,
      activePublishJobsCount: 0,
      timeInfo: resolved,
    }
  }

  // T055 & A14: Audit whether a scheduled campaign is 100% independent of the user's personal Mac (`overnightReady`)!
  function auditOvernightMacIndependence(ownerUid, campaignId) {
    const camp = brands.getCampaign(ownerUid, campaignId)
    const allAssetIds = [
      ...(camp.authorizedDataIds || []),
      ...((camp.latestCard?.outputs || []).map(o => o.assetId).filter(Boolean)),
    ]
    const macBoundAssets = []
    for (const aid of allAssetIds) {
      const a = assets.getAsset(ownerUid, aid)
      if (a.originEnv === 'personal_mac_untransferred') {
        macBoundAssets.push({ assetId: a.id, fileName: a.fileName })
      }
    }
    const overnightReady = macBoundAssets.length === 0
    return {
      campaignId: camp.id,
      overnightReady,
      macBoundAssets,
      badgeFa: overnightReady
        ? 'آمادهٔ اجرای مستقل روی سرور ابری (حتی با خاموش بودن مک)'
        : 'وابسته به مک شخصی — پیش از خاموش کردن مک انتقال فایل‌ها را کامل کن',
    }
  }

  // T053–T056, A14, D15 & M04 Round 1 & Round 2: Schedule or preview a placement with strict mutual exclusion
  // between `hamrah_local_queue` and `platform_native_schedule`, exact UTC conversion, and explicit consent check!
  function scheduleOrPreviewPlacement(
    ownerUid,
    {
      brandId,
      campaignId,
      logicalGroup = 'video_clip',
      assetId,
      channel,
      accountId,
      scheduleMode = 'hamrah_local_queue', // 'hamrah_local_queue' | 'platform_native_schedule' | 'draft_only'
      localDateTime, // { year, month, day, hour, minute, timeZone }
      consentId = null,
      nativeScheduleId = null,
    },
  ) {
    const camp = brands.getCampaign(ownerUid, campaignId)
    const acc = accountId ? getChannelAccount(ownerUid, accountId) : null
    if (acc && acc.brandId !== brandId) fail(403, 'حساب انتخابی متعلق به برند دیگری است.')

    const timeInfo = resolveIanaLocalTimeToUtc(localDateTime)

    // T055 & A14: Mutual exclusion — NEVER allow both `hamrah_local_queue` AND `platform_native_schedule` for the same logical slot!
    if (scheduleMode === 'hamrah_local_queue' || scheduleMode === 'platform_native_schedule') {
      const conflicting = get(
        `SELECT id, schedule_mode FROM creator_placements
         WHERE owner_uid = ? AND campaign_id = ? AND logical_group = ? AND account_id = ?
           AND state IN ('queued_local','scheduled_native','approved_pending_dispatch')`,
        ownerUid,
        camp.id,
        logicalGroup,
        accountId || '',
      )
      if (conflicting && conflicting.schedule_mode !== scheduleMode) {
        fail(
          409,
          `تداخل زمان‌بندی: برای این جایگاه قبلاً حالت «${conflicting.schedule_mode}» فعال شده و اجرای هم‌زمان صف محلی و زمان‌بندی بومی مجاز نیست.`,
        )
      }
    }

    // `draft_only` (e.g. `M04` email reminder `E4` 2h before class): NEVER enters send queue!
    if (scheduleMode === 'draft_only') {
      const id = 'cpl_' + randomUUID().replace(/-/g, '').slice(0, 16)
      run(
        `INSERT INTO creator_placements(
           id, owner_uid, brand_id, campaign_id, campaign_revision, logical_group, asset_id,
           channel, account_id, schedule_mode, scheduled_utc_ms, timezone, state, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'draft_only', ?, ?, 'draft_not_queued', ?)`,
        id,
        ownerUid,
        brandId,
        camp.id,
        camp.revision,
        logicalGroup,
        assetId || null,
        channel,
        accountId || null,
        timeInfo.utcMs,
        timeInfo.timeZone,
        now(),
      )
      return {
        placementId: id,
        state: 'draft_not_queued',
        queuedForDispatch: false,
        timeInfo,
      }
    }

    // D15: If no explicit version-bound `consentId` was granted yet -> return preview card & DO NOT arm queue!
    if (!consentId) {
      return {
        placementId: null,
        state: 'preview_awaiting_consent',
        queuedForDispatch: false,
        previewCard: {
          campaignId: camp.id,
          revision: camp.revision,
          channel,
          accountId: acc?.id || null,
          accountLabel: acc?.accountLabel || null,
          accountRole: acc?.accountRole || null,
          jalaliFullFa: timeInfo.jalaliFullFa,
          utcIso: timeInfo.utcIso,
          timeZone: timeInfo.timeZone,
          estimatedExternalSpend: 0,
        },
      }
    }

    if (acc && !acc.canPublishPublic) {
      fail(403, `حساب «${acc.accountLabel}» مجوز انتشار خودکار ندارد.`)
    }

    const id = 'cpl_' + randomUUID().replace(/-/g, '').slice(0, 16)
    const state = scheduleMode === 'platform_native_schedule' ? 'scheduled_native' : 'queued_local'
    run(
      `INSERT INTO creator_placements(
         id, owner_uid, brand_id, campaign_id, campaign_revision, logical_group, asset_id,
         channel, account_id, schedule_mode, scheduled_utc_ms, timezone, state, consent_id, native_schedule_id, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      ownerUid,
      brandId,
      camp.id,
      camp.revision,
      logicalGroup,
      assetId || null,
      channel,
      accountId || null,
      scheduleMode,
      timeInfo.utcMs,
      timeInfo.timeZone,
      state,
      consentId,
      nativeScheduleId,
      now(),
    )

    return {
      placementId: id,
      state,
      queuedForDispatch: true,
      accountRole: acc?.accountRole || null,
      timeInfo,
    }
  }

  // M04 Round 2: Shift event hour (e.g. class moves from 20:00 to 21:00 Tehran on same date):
  //   - Holds any queued clip carrying the stale event hour (`held_stale_revision`, consent NOT carried over!)
  //   - Preserves clip's suggested publish slot (`Tue 19:00 Tehran`)
  //   - Shifts relative `-2h` email reminder draft (`Thu 18:00 -> Thu 19:00 Tehran = 15:30 UTC`) while keeping it `draft_not_queued`!
  function applyEventTimeShiftToCalendar(
    ownerUid,
    { campaignId, newEventLocalDateTime, relativeEmailLeadMinutes = 120 },
  ) {
    const camp = brands.getCampaign(ownerUid, campaignId)
    const newEventUtc = resolveIanaLocalTimeToUtc(newEventLocalDateTime)
    const newReminderUtcMs = newEventUtc.utcMs - relativeEmailLeadMinutes * 60_000

    // 1. Hold all active queued/approved placements on stale revision (`M04` Round 2):
    run(
      `UPDATE creator_placements
       SET state = 'held_stale_revision', consent_id = NULL, updated_at = ?
       WHERE owner_uid = ? AND campaign_id = ? AND state IN ('queued_local','approved_pending_dispatch')`,
      now(),
      ownerUid,
      camp.id,
    )

    // 2. Shift relative `draft_only` email reminder without arming it for send:
    run(
      `UPDATE creator_placements
       SET scheduled_utc_ms = ?, updated_at = ?
       WHERE owner_uid = ? AND campaign_id = ? AND schedule_mode = 'draft_only'`,
      newReminderUtcMs,
      now(),
      ownerUid,
      camp.id,
    )

    return listCampaignPlacements(ownerUid, camp.id)
  }

  // T056 & D16 vs D17: Pause single placement (`D16`) vs pause all placements of ONE campaign (`D17`, leaving other brands untouched!),
  // and handle native schedule cancellation honestly when remote confirmation fails!
  async function pausePlacements(
    ownerUid,
    { campaignId, singlePlacementId = null, remoteCancelAdapter = null },
  ) {
    brands.getCampaign(ownerUid, campaignId)
    const targets = singlePlacementId
      ? all('SELECT * FROM creator_placements WHERE owner_uid = ? AND campaign_id = ? AND id = ?', ownerUid, campaignId, singlePlacementId)
      : all('SELECT * FROM creator_placements WHERE owner_uid = ? AND campaign_id = ?', ownerUid, campaignId)

    const results = []
    for (const pl of targets) {
      if (pl.schedule_mode === 'platform_native_schedule' && pl.state === 'scheduled_native') {
        let remoteConfirmed = false
        if (typeof remoteCancelAdapter === 'function') {
          try {
            const r = await remoteCancelAdapter({ nativeScheduleId: pl.native_schedule_id })
            remoteConfirmed = Boolean(r?.cancelled)
          } catch {
            remoteConfirmed = false
          }
        }
        const nextState = remoteConfirmed ? 'cancelled_native_confirmed' : 'cancel_pending_remote_confirmation'
        run('UPDATE creator_placements SET state = ?, updated_at = ? WHERE id = ? AND owner_uid = ?', nextState, now(), pl.id, ownerUid)
        results.push({ id: pl.id, state: nextState, confirmedCancelledRemotely: remoteConfirmed })
      } else if (['queued_local', 'approved_pending_dispatch'].includes(pl.state)) {
        run("UPDATE creator_placements SET state = 'paused_by_owner', updated_at = ? WHERE id = ? AND owner_uid = ?", now(), pl.id, ownerUid)
        results.push({ id: pl.id, state: 'paused_by_owner', confirmedCancelledRemotely: true })
      } else {
        results.push({ id: pl.id, state: pl.state, unchanged: true })
      }
    }
    return { pausedResults: results, currentPlacements: listCampaignPlacements(ownerUid, campaignId) }
  }

  function listCampaignPlacements(ownerUid, campaignId) {
    brands.getCampaign(ownerUid, campaignId)
    return all('SELECT * FROM creator_placements WHERE owner_uid = ? AND campaign_id = ? ORDER BY rowid ASC', ownerUid, campaignId).map(r => ({
      id: r.id,
      campaignId: r.campaign_id,
      campaignRevision: r.campaign_revision,
      logicalGroup: r.logical_group,
      assetId: r.asset_id,
      channel: r.channel,
      accountId: r.account_id,
      scheduleMode: r.schedule_mode,
      scheduledUtcMs: r.scheduled_utc_ms,
      scheduledUtcIso: r.scheduled_utc_ms ? new Date(r.scheduled_utc_ms).toISOString() : null,
      timezone: r.timezone,
      state: r.state,
      consentId: r.consent_id,
      externalId: r.external_id,
      publicUrl: r.public_url,
      visibility: r.visibility,
    }))
  }

  return {
    lookupChannelCapabilityGuide,
    listCatalogTools,
    connectChannelAccount,
    getChannelAccount,
    listBrandAccounts,
    verifyAccountIdentityZeroWrite,
    resolveDeliveryModeOrManualBundle,
    addPrivateCalendarNote,
    auditOvernightMacIndependence,
    scheduleOrPreviewPlacement,
    applyEventTimeShiftToCalendar,
    pausePlacements,
    listCampaignPlacements,
    resolveIanaLocalTimeToUtc,
    scrubSecretsFromLog,
  }
}
