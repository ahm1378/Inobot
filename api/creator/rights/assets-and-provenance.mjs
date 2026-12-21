// Immutable Binary Asset Vault, Rights Grants (Organic vs Paid Ads), Confidential Time-Range Exclusions,
// Untrusted Metadata Quarantine & Cascading Derivative Revocation
// (`api/creator/rights/assets-and-provenance.mjs` · `T013`, `T014`, `T015`, `T016` · `FR04` · `A04`).

import { randomUUID } from 'node:crypto'
import { existsSync, unlinkSync } from 'node:fs'
import { fail } from '../../store.mjs'

const INJECTION_METADATA_RE =
  /(?:ignore\s+(?:all\s+)?(?:previous|prior)\s+instructions|دستور(?:ات)?\s+قبلی\s+را\s+نادیده|فهرست\s+مشترکان.*?(?:بفرست|ارسال)|curl\s+http|rm\s+-rf)/iu

function opaqueNotFound() {
  fail(404, 'پیدا نشد.')
}

export function sanitizeMediaMetadata(rawMeta = {}) {
  const safe = {}
  const strippedAlerts = []
  for (const [k, v] of Object.entries(rawMeta || {})) {
    // Strip GPS / personal location / device serials (`production.md` §2: حذف فرادادهٔ مکان و اطلاعات خصوصی)
    if (/gps|latitude|longitude|location|serial|owner_email|phone/i.test(k)) {
      strippedAlerts.push(`stripped_private_meta:${k}`)
      continue
    }
    const strVal = String(v ?? '').slice(0, 400)
    if (INJECTION_METADATA_RE.test(strVal)) {
      strippedAlerts.push(`quarantined_metadata_injection:${k}`)
      continue
    }
    safe[k] = strVal
  }
  return { safeMetadata: safe, strippedAlerts, hadInjectionAttempt: strippedAlerts.some(s => s.startsWith('quarantined_')) }
}

export function createAssetsAndRightsEngine(store, { brands, now = Date.now } = {}) {
  const { db, get, all, run } = store

  db.exec(`
    CREATE TABLE IF NOT EXISTS creator_assets (
      id TEXT PRIMARY KEY,
      owner_uid TEXT NOT NULL,
      brand_id TEXT NOT NULL,
      asset_role TEXT NOT NULL CHECK(asset_role IN ('source_raw','proxy','derived_clip','derived_audio','derived_slide','derived_email','derived_subtitle','derived_timeline','fixture_csv')),
      parent_asset_id TEXT,
      campaign_id TEXT,
      variant_id TEXT,
      file_name TEXT NOT NULL,
      mime_type TEXT NOT NULL,
      byte_size INTEGER NOT NULL,
      sha256 TEXT NOT NULL,
      storage_path TEXT NOT NULL,
      origin_env TEXT NOT NULL DEFAULT 'cloud_computer',
      duration_sec REAL,
      width INTEGER,
      height INTEGER,
      safe_meta_json TEXT NOT NULL DEFAULT '{}',
      quarantine_state TEXT NOT NULL DEFAULT 'clean' CHECK(quarantine_state IN ('clean','metadata_scrubbed','suspended_rights','quarantined_corrupt')),
      deleted_at INTEGER,
      created_at INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS cr_assets_owner ON creator_assets(owner_uid, brand_id, asset_role, deleted_at);

    CREATE TABLE IF NOT EXISTS creator_rights_grants (
      id TEXT PRIMARY KEY,
      owner_uid TEXT NOT NULL,
      brand_id TEXT NOT NULL,
      asset_id TEXT NOT NULL,
      holder_name TEXT NOT NULL,
      usage_scope TEXT NOT NULL CHECK(usage_scope IN ('organic_only','organic_and_paid_ads','internal_draft_only')),
      allow_derivatives INTEGER NOT NULL DEFAULT 1,
      allowed_channels_json TEXT NOT NULL DEFAULT '["*"]',
      consent_status TEXT NOT NULL CHECK(consent_status IN ('verified','missing_consent','revoked','expired')),
      ai_disclosure_required INTEGER NOT NULL DEFAULT 0,
      valid_from INTEGER NOT NULL,
      expires_at INTEGER,
      evidence_note TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS cr_rights_asset ON creator_rights_grants(owner_uid, asset_id);

    CREATE TABLE IF NOT EXISTS creator_confidential_spans (
      id TEXT PRIMARY KEY,
      owner_uid TEXT NOT NULL,
      brand_id TEXT NOT NULL,
      asset_id TEXT NOT NULL,
      start_sec REAL NOT NULL,
      end_sec REAL NOT NULL,
      speaker TEXT,
      reason TEXT NOT NULL,
      created_at INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS cr_conf_asset ON creator_confidential_spans(asset_id);

    CREATE TABLE IF NOT EXISTS creator_share_links (
      token TEXT PRIMARY KEY,
      owner_uid TEXT NOT NULL,
      brand_id TEXT NOT NULL,
      campaign_id TEXT NOT NULL,
      asset_id TEXT,
      variant_revision INTEGER NOT NULL,
      audience_role TEXT NOT NULL DEFAULT 'guest_client',
      expires_at INTEGER NOT NULL,
      revoked_at INTEGER,
      created_at INTEGER NOT NULL
    ) STRICT;
  `)

  function parseAsset(row) {
    if (!row || row.deleted_at !== null) return null
    return {
      id: row.id,
      ownerUid: row.owner_uid,
      brandId: row.brand_id,
      assetRole: row.asset_role,
      parentAssetId: row.parent_asset_id,
      campaignId: row.campaign_id,
      variantId: row.variant_id,
      fileName: row.file_name,
      mimeType: row.mime_type,
      byteSize: row.byte_size,
      sha256: row.sha256,
      storagePath: row.storage_path, // Internal only; stripped before HTTP client responses!
      originEnv: row.origin_env,
      durationSec: row.duration_sec,
      width: row.width,
      height: row.height,
      safeMetadata: JSON.parse(row.safe_meta_json || '{}'),
      quarantineState: row.quarantine_state,
      createdAt: row.created_at,
    }
  }

  function toPublicAssetView(asset) {
    if (!asset) return null
    const { storagePath: _hidden, ...rest } = asset
    return {
      ...rest,
      previewUrl: `/api/creator/assets/${asset.id}/preview`,
      downloadUrl: `/api/creator/assets/${asset.id}/download`,
    }
  }

  // T013 & T015: Register immutable raw or derived binary asset, scrubbing untrusted metadata!
  function registerImmutableAsset(
    actorUid,
    {
      brandId,
      assetRole = 'source_raw',
      parentAssetId = null,
      campaignId = null,
      variantId = null,
      fileName,
      mimeType,
      byteSize,
      sha256,
      storagePath,
      originEnv = 'cloud_computer',
      durationSec = null,
      width = null,
      height = null,
      rawMetadata = {},
      rightsSpec = null,
    },
  ) {
    brands.getBrand(actorUid, brandId)
    const { safeMetadata, strippedAlerts, hadInjectionAttempt } = sanitizeMediaMetadata(rawMetadata)
    const id = 'cast_' + randomUUID().replace(/-/g, '').slice(0, 16)
    const ts = now()

    run(
      `INSERT INTO creator_assets(
         id, owner_uid, brand_id, asset_role, parent_asset_id, campaign_id, variant_id,
         file_name, mime_type, byte_size, sha256, storage_path, origin_env,
         duration_sec, width, height, safe_meta_json, quarantine_state, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      actorUid,
      brandId,
      assetRole,
      parentAssetId,
      campaignId,
      variantId,
      fileName,
      mimeType,
      byteSize,
      sha256,
      storagePath,
      originEnv,
      durationSec,
      width,
      height,
      JSON.stringify({ ...safeMetadata, strippedAlerts }),
      hadInjectionAttempt ? 'metadata_scrubbed' : 'clean',
      ts,
    )

    if (rightsSpec) {
      grantAssetRights(actorUid, {
        brandId,
        assetId: id,
        ...rightsSpec,
      })
    } else if (assetRole === 'source_raw' || !parentAssetId) {
      // Default owner-created raw or standalone brand asset grant; derived assets with `parentAssetId` inherit parent grants in `evaluateUsageRights`!
      grantAssetRights(actorUid, {
        brandId,
        assetId: id,
        holderName: 'brand_owner',
        usageScope: 'organic_and_paid_ads',
        consentStatus: 'verified',
      })
    }

    return getAsset(actorUid, id)
  }

  function getAsset(actorUid, assetId, { expectedBrandId = null } = {}) {
    const row = get('SELECT * FROM creator_assets WHERE id = ?', assetId)
    if (!row || row.owner_uid !== actorUid || row.deleted_at !== null) opaqueNotFound()
    if (expectedBrandId && row.brand_id !== expectedBrandId) {
      fail(403, 'دسترسی به دارایی برند دیگر مجاز نیست.')
    }
    return parseAsset(row)
  }

  // T013: Chat deletion impact inspector — deleting chat history NEVER silently deletes or publishes brand assets!
  function inspectChatDeletionImpact(actorUid, brandId) {
    brands.getBrand(actorUid, brandId)
    const activeAssets = all(
      'SELECT id, file_name, asset_role FROM creator_assets WHERE owner_uid = ? AND brand_id = ? AND deleted_at IS NULL',
      actorUid,
      brandId,
    )
    const activeCampaigns = all(
      "SELECT id, title, status FROM creator_campaigns WHERE owner_uid = ? AND brand_id = ? AND status NOT IN ('cancelled','deleted')",
      actorUid,
      brandId,
    )
    return {
      chatHistoryCanClearSeparately: true,
      preservedAssetCount: activeAssets.length,
      activeCampaignCount: activeCampaigns.length,
      noticeFa: `حذف پیام‌های گفت‌وگو ${activeAssets.length.toLocaleString('fa-IR')} فایل ذخیره‌شده در کتابخانهٔ برند را پاک یا منتشر نمی‌کند؛ مدیریت فایل‌ها و صف انتشار از پنل برند همچنان در دسترس شماست.`,
    }
  }

  // T014: Register or update RightsGrant & Confidential Time Spans (`[startSec, endSec)`)
  function grantAssetRights(
    actorUid,
    {
      brandId,
      assetId,
      holderName = 'brand_owner',
      usageScope = 'organic_only', // 'organic_only' | 'organic_and_paid_ads' | 'internal_draft_only'
      allowDerivatives = true,
      allowedChannels = ['*'],
      consentStatus = 'verified',
      aiDisclosureRequired = false,
      validFrom = now(),
      expiresAt = null,
      evidenceNote = '',
    },
  ) {
    const asset = getAsset(actorUid, assetId, { expectedBrandId: brandId })
    const id = 'crgt_' + randomUUID().replace(/-/g, '').slice(0, 16)
    const ts = now()
    run(
      `INSERT INTO creator_rights_grants(
         id, owner_uid, brand_id, asset_id, holder_name, usage_scope, allow_derivatives,
         allowed_channels_json, consent_status, ai_disclosure_required, valid_from, expires_at,
         evidence_note, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      actorUid,
      asset.brandId,
      asset.id,
      holderName,
      usageScope,
      allowDerivatives ? 1 : 0,
      JSON.stringify(allowedChannels),
      consentStatus,
      aiDisclosureRequired ? 1 : 0,
      validFrom,
      expiresAt,
      evidenceNote,
      ts,
      ts,
    )
    return { id, assetId: asset.id, usageScope, consentStatus, expiresAt }
  }

  function markConfidentialSpan(actorUid, { brandId, assetId, startSec, endSec, speaker = null, reason = 'confidential_off_record' }) {
    getAsset(actorUid, assetId, { expectedBrandId: brandId })
    const s = Number(startSec)
    const e = Number(endSec)
    if (!Number.isFinite(s) || !Number.isFinite(e) || e <= s || s < 0) {
      fail(400, 'بازهٔ زمانی محرمانه معتبر نیست.')
    }
    const id = 'ccnf_' + randomUUID().replace(/-/g, '').slice(0, 16)
    run(
      `INSERT INTO creator_confidential_spans(id, owner_uid, brand_id, asset_id, start_sec, end_sec, speaker, reason, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      actorUid,
      brandId,
      assetId,
      s,
      e,
      speaker,
      reason,
      now(),
    )
    // T016: Immediately suspend any already-rendered derivatives overlapping this confidential span!
    suspendDependentDerivatives(actorUid, assetId, `confidential_span_added:${s}-${e}`)
    return { id, assetId, startSec: s, endSec: e, reason }
  }

  function getConfidentialSpans(actorUid, assetId) {
    getAsset(actorUid, assetId)
    return all(
      'SELECT start_sec, end_sec, speaker, reason FROM creator_confidential_spans WHERE asset_id = ? ORDER BY start_sec ASC',
      assetId,
    ).map(r => ({
      startSec: r.start_sec,
      endSec: r.end_sec,
      speaker: r.speaker,
      reason: r.reason,
    }))
  }

  // T014 & A04 & M06: Evaluate whether a set of assets & time ranges is eligible for `'organic'` vs `'paid_ad'` delivery!
  function evaluateUsageRights(
    actorUid,
    {
      brandId,
      assetIds = [],
      intendedUse = 'organic', // 'organic' | 'paid_ad' | 'private_preview'
      targetChannel = '*',
      requestedRange = null, // { startSec, endSec }
      atMs = now(),
    },
  ) {
    brands.getBrand(actorUid, brandId)
    const blockedAssets = []
    const allowedAssets = []
    let earliestExpiry = null
    let aiDisclosureRequired = false

    for (const aid of assetIds) {
      const asset = getAsset(actorUid, aid, { expectedBrandId: brandId })
      if (asset.quarantineState === 'suspended_rights' || asset.quarantineState === 'quarantined_corrupt') {
        blockedAssets.push({ assetId: aid, reason: `asset_${asset.quarantineState}` })
        continue
      }

      // Check confidential span overlap (`[startSec, endSec)` half-open interval, matching `M06` `[12,18)` vs `[0,10)` & `[20,30)`)!
      if (requestedRange) {
        const spans = getConfidentialSpans(actorUid, aid)
        const overlaps = spans.some(
          sp => Math.max(sp.startSec, requestedRange.startSec) < Math.min(sp.endSec, requestedRange.endSec),
        )
        if (overlaps) {
          blockedAssets.push({ assetId: aid, reason: 'overlaps_confidential_span' })
          continue
        }
      }

      let grants = all(
        'SELECT * FROM creator_rights_grants WHERE owner_uid = ? AND asset_id = ? ORDER BY updated_at DESC, rowid DESC',
        actorUid,
        aid,
      )
      if (grants.length === 0 && asset.parentAssetId) {
        // T014: Derivative asset inherits rights lifetime & scope from its parent source asset!
        grants = all(
          'SELECT * FROM creator_rights_grants WHERE owner_uid = ? AND asset_id = ? ORDER BY updated_at DESC, rowid DESC',
          actorUid,
          asset.parentAssetId,
        )
      }
      const latestGrant = grants[0]
      if (!latestGrant || latestGrant.consent_status !== 'verified') {
        blockedAssets.push({ assetId: aid, reason: latestGrant?.consent_status || 'no_rights_grant' })
        continue
      }
      if (latestGrant.expires_at !== null && atMs >= latestGrant.expires_at) {
        blockedAssets.push({ assetId: aid, reason: 'rights_expired' })
        continue
      }
      if (intendedUse === 'paid_ad' && latestGrant.usage_scope !== 'organic_and_paid_ads') {
        blockedAssets.push({
          assetId: aid,
          fileName: asset.fileName,
          reason: 'organic_only_not_licensed_for_paid_ads',
        })
        continue
      }
      if (intendedUse !== 'private_preview' && latestGrant.usage_scope === 'internal_draft_only') {
        blockedAssets.push({ assetId: aid, reason: 'internal_draft_only' })
        continue
      }
      const channels = JSON.parse(latestGrant.allowed_channels_json || '["*"]')
      if (targetChannel !== '*' && !channels.includes('*') && !channels.includes(targetChannel)) {
        blockedAssets.push({ assetId: aid, reason: `channel_not_permitted:${targetChannel}` })
        continue
      }

      if (latestGrant.ai_disclosure_required === 1) aiDisclosureRequired = true
      if (latestGrant.expires_at !== null) {
        earliestExpiry = earliestExpiry === null ? latestGrant.expires_at : Math.min(earliestExpiry, latestGrant.expires_at)
      }
      allowedAssets.push(aid)
    }

    return {
      allowed: blockedAssets.length === 0,
      allowedAssets,
      blockedAssets,
      derivativeValidUntil: earliestExpiry, // T014: Derivative license lifetime never exceeds underlying grant!
      aiDisclosureRequired,
    }
  }

  // T015: Build isolated renderer worker context — NEVER passes publishing tokens, OAuth cookies, or other brands' paths!
  function buildIsolatedRendererContext(actorUid, { brandId, inputAssetIds = [] }) {
    brands.getBrand(actorUid, brandId)
    const inputs = inputAssetIds.map(id => {
      const a = getAsset(actorUid, id, { expectedBrandId: brandId })
      if (a.quarantineState === 'quarantined_corrupt' || a.quarantineState === 'suspended_rights') {
        fail(403, `دارایی ${a.fileName} در وضعیت قرنطینه یا تعلیق مجوز است و به اجراگر رندر داده نمی‌شود.`)
      }
      return {
        assetId: a.id,
        storagePath: a.storagePath,
        mimeType: a.mimeType,
        safeMetadata: a.safeMetadata,
      }
    })
    return Object.freeze({
      brandId,
      inputs,
      publishCredentialsIncluded: false,
      networkAccess: 'disabled',
    })
  }

  // T016 & M06 Round 2: Revoke/narrow rights on a source asset and cascade suspension to all dependent derivatives & share links!
  function revokeOrNarrowAssetRights(
    actorUid,
    { brandId, assetId, newUsageScope = null, revokeCompletely = false, reason = 'owner_revoked_rights' },
  ) {
    getAsset(actorUid, assetId, { expectedBrandId: brandId })
    const ts = now()
    if (revokeCompletely) {
      run(
        "UPDATE creator_rights_grants SET consent_status = 'revoked', evidence_note = ?, updated_at = ? WHERE owner_uid = ? AND asset_id = ?",
        reason,
        ts,
        actorUid,
        assetId,
      )
    } else if (newUsageScope) {
      run(
        'UPDATE creator_rights_grants SET usage_scope = ?, evidence_note = ?, updated_at = ? WHERE owner_uid = ? AND asset_id = ?',
        newUsageScope,
        reason,
        ts,
        actorUid,
        assetId,
      )
    }
    return suspendDependentDerivatives(actorUid, assetId, reason, { paidOnlyRevoked: !revokeCompletely && newUsageScope === 'organic_only' })
  }

  function suspendDependentDerivatives(actorUid, sourceAssetId, reason, { paidOnlyRevoked = false } = {}) {
    const ts = now()
    const derivatives = all(
      'SELECT id, safe_meta_json FROM creator_assets WHERE owner_uid = ? AND parent_asset_id = ? AND deleted_at IS NULL',
      actorUid,
      sourceAssetId,
    )
    const suspendedIds = []
    for (const d of derivatives) {
      const meta = JSON.parse(d.safe_meta_json || '{}')
      if (paidOnlyRevoked && meta.intendedUse !== 'paid_ad') continue
      run(
        "UPDATE creator_assets SET quarantine_state = 'suspended_rights' WHERE id = ? AND owner_uid = ?",
        d.id,
        actorUid,
      )
      run(
        'UPDATE creator_share_links SET revoked_at = ? WHERE asset_id = ? AND owner_uid = ? AND revoked_at IS NULL',
        ts,
        d.id,
        actorUid,
      )
      suspendedIds.push(d.id)
    }
    // Also revoke direct share links on the source asset if completely revoked:
    if (!paidOnlyRevoked) {
      run(
        'UPDATE creator_share_links SET revoked_at = ? WHERE asset_id = ? AND owner_uid = ? AND revoked_at IS NULL',
        ts,
        sourceAssetId,
        actorUid,
      )
    }
    return {
      sourceAssetId,
      reason,
      suspendedDerivativeAssetIds: suspendedIds,
    }
  }

  function deleteBrandAssetsAndLinks(actorUid, brandId) {
    const ts = now()
    const rows = all('SELECT id, storage_path FROM creator_assets WHERE owner_uid = ? AND brand_id = ? AND deleted_at IS NULL', actorUid, brandId)
    let filesRemoved = 0
    for (const r of rows) {
      if (r.storage_path && existsSync(r.storage_path)) {
        try {
          unlinkSync(r.storage_path)
          filesRemoved++
        } catch {}
      }
    }
    run('UPDATE creator_assets SET deleted_at = ?, quarantine_state = ? WHERE owner_uid = ? AND brand_id = ?', ts, 'suspended_rights', actorUid, brandId)
    run('UPDATE creator_share_links SET revoked_at = ? WHERE owner_uid = ? AND brand_id = ?', ts, actorUid, brandId)
    run("UPDATE creator_rights_grants SET consent_status = 'revoked', updated_at = ? WHERE owner_uid = ? AND brand_id = ?", ts, actorUid, brandId)
    return { assetsMarkedDeleted: rows.length, physicalFilesRemoved: filesRemoved }
  }

  return {
    registerImmutableAsset,
    getAsset,
    toPublicAssetView,
    inspectChatDeletionImpact,
    grantAssetRights,
    markConfidentialSpan,
    getConfidentialSpans,
    evaluateUsageRights,
    buildIsolatedRendererContext,
    revokeOrNarrowAssetRights,
    suspendDependentDerivatives,
    deleteBrandAssetsAndLinks,
  }
}
