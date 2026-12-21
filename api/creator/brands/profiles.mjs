// Brand Identity Vault, Scoped Brand Rules, Homonymous Cross-Brand Firewall & Durable Versioned Campaign Store
// (`api/creator/brands/profiles.mjs` · `T004`, `T005`, `T006`, `T007`, `T008` · `FR01`, `FR02` · `A01`, `A02`).

import { randomUUID, createHash } from 'node:crypto'
import { fail } from '../../store.mjs'

function opaqueNotFound() {
  fail(404, 'پیدا نشد.')
}

export function createBrandAndCampaignStore(store, { now = Date.now } = {}) {
  const { db, get, all, run } = store

  db.exec(`
    CREATE TABLE IF NOT EXISTS creator_brands (
      id TEXT PRIMARY KEY,
      owner_uid TEXT NOT NULL,
      workspace_slug TEXT NOT NULL DEFAULT 'default',
      name TEXT NOT NULL,
      locale TEXT NOT NULL DEFAULT 'fa-IR',
      timezone TEXT NOT NULL DEFAULT 'Asia/Tehran',
      tone TEXT NOT NULL DEFAULT 'warm_expert',
      palette_json TEXT NOT NULL DEFAULT '{"primary":"#1E3A8A","accent":"#F59E0B","bg":"#FFFBEB","fg":"#111827"}',
      font_family TEXT NOT NULL DEFAULT 'Vazirmatn',
      currency TEXT NOT NULL DEFAULT 'تومان',
      price_bounds_json TEXT NOT NULL DEFAULT '{}',
      flags_json TEXT NOT NULL DEFAULT '{"ingest":true,"externalProcess":false,"render":true,"publish":true,"measure":true,"paidSpend":false}',
      version INTEGER NOT NULL DEFAULT 1,
      deleted_at INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS cr_brands_owner ON creator_brands(owner_uid, deleted_at);

    CREATE TABLE IF NOT EXISTS creator_brand_rules (
      id TEXT PRIMARY KEY,
      owner_uid TEXT NOT NULL,
      brand_id TEXT NOT NULL,
      rule_kind TEXT NOT NULL CHECK(rule_kind IN ('preferred_term','forbidden_term','tone_rule','price_fact','claim_policy','visual_style')),
      rule_key TEXT NOT NULL,
      rule_value_json TEXT NOT NULL,
      scope TEXT NOT NULL CHECK(scope IN ('single_campaign','brand_standing')),
      campaign_id TEXT,
      source_kind TEXT NOT NULL CHECK(source_kind IN ('owner_explicit','approved_example','rejected_example')),
      approval_status TEXT NOT NULL CHECK(approval_status IN ('approved','proposed','forgotten')),
      priority INTEGER NOT NULL DEFAULT 50,
      effective_at INTEGER NOT NULL,
      expires_at INTEGER,
      created_at INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS cr_brand_rules_idx ON creator_brand_rules(owner_uid, brand_id, approval_status);

    CREATE TABLE IF NOT EXISTS creator_campaigns (
      id TEXT PRIMARY KEY,
      owner_uid TEXT NOT NULL,
      brand_id TEXT NOT NULL,
      title TEXT NOT NULL,
      objective TEXT NOT NULL DEFAULT 'registrations',
      revision INTEGER NOT NULL DEFAULT 1,
      status TEXT NOT NULL,
      prohibitions_json TEXT NOT NULL DEFAULT '[]',
      locked_roles_json TEXT NOT NULL DEFAULT '[]',
      deliverables_spec_json TEXT NOT NULL DEFAULT '[]',
      facts_json TEXT NOT NULL DEFAULT '{}',
      brief_json TEXT NOT NULL DEFAULT '{}',
      latest_card_json TEXT,
      extractor_used TEXT NOT NULL DEFAULT 'compositional_local_v1',
      authorized_data_json TEXT NOT NULL DEFAULT '[]',
      tools_invoked_json TEXT NOT NULL DEFAULT '[]',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS cr_campaigns_owner ON creator_campaigns(owner_uid, brand_id, updated_at);

    CREATE TABLE IF NOT EXISTS creator_campaign_events (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      campaign_id TEXT NOT NULL,
      owner_uid TEXT NOT NULL,
      revision INTEGER NOT NULL,
      event_kind TEXT NOT NULL,
      payload_json TEXT NOT NULL DEFAULT '{}',
      created_at INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS cr_camp_ev_idx ON creator_campaign_events(campaign_id, seq);

    CREATE TABLE IF NOT EXISTS creator_turn_links (
      turn_id TEXT PRIMARY KEY,
      owner_uid TEXT NOT NULL,
      campaign_id TEXT NOT NULL,
      campaign_revision INTEGER NOT NULL,
      client_request_id TEXT,
      created_at INTEGER NOT NULL
    ) STRICT;
    CREATE UNIQUE INDEX IF NOT EXISTS cr_client_req_idx ON creator_turn_links(owner_uid, client_request_id) WHERE client_request_id IS NOT NULL;
  `)

  function parseBrand(row) {
    if (!row || row.deleted_at !== null) return null
    return {
      id: row.id,
      ownerUid: row.owner_uid,
      workspaceSlug: row.workspace_slug,
      name: row.name,
      locale: row.locale,
      timezone: row.timezone,
      tone: row.tone,
      palette: JSON.parse(row.palette_json || '{}'),
      fontFamily: row.font_family,
      currency: row.currency,
      priceBounds: JSON.parse(row.price_bounds_json || '{}'),
      flags: JSON.parse(row.flags_json || '{}'),
      version: row.version,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }
  }

  // T005: Create or retrieve an owner-isolated BrandProfile. Guessed brand IDs or names NEVER grant cross-owner access!
  function createBrand(
    actorUid,
    {
      name,
      workspaceSlug = 'default',
      locale = 'fa-IR',
      timezone = 'Asia/Tehran',
      tone = 'warm_expert',
      palette = { primary: '#1E3A8A', accent: '#D97706', bg: '#FFFBEB', fg: '#111827' },
      fontFamily = 'Vazirmatn',
      currency = 'تومان',
      priceBounds = {},
    },
  ) {
    if (!actorUid) fail(401, 'نشست معتبر نیست.')
    const cleanName = String(name || '').trim()
    if (!cleanName || cleanName.length > 80) fail(400, 'نام برند معتبر نیست.')
    const id = 'cbr_' + randomUUID().replace(/-/g, '').slice(0, 16)
    const ts = now()
    run(
      `INSERT INTO creator_brands(
         id, owner_uid, workspace_slug, name, locale, timezone, tone,
         palette_json, font_family, currency, price_bounds_json, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      actorUid,
      workspaceSlug,
      cleanName,
      locale,
      timezone,
      tone,
      JSON.stringify(palette),
      fontFamily,
      currency,
      JSON.stringify(priceBounds),
      ts,
      ts,
    )
    return getBrand(actorUid, id)
  }

  function ensureDefaultBrand(actorUid) {
    const existing = all(
      'SELECT * FROM creator_brands WHERE owner_uid = ? AND deleted_at IS NULL ORDER BY created_at ASC LIMIT 1',
      actorUid,
    )
    if (existing.length > 0) return parseBrand(existing[0])
    return createBrand(actorUid, { name: 'برند شخصی من', tone: 'conversational_authentic' })
  }

  function getBrand(actorUid, brandId) {
    const row = get('SELECT * FROM creator_brands WHERE id = ?', brandId)
    if (!row || row.owner_uid !== actorUid || row.deleted_at !== null) opaqueNotFound()
    return parseBrand(row)
  }

  function listBrands(actorUid) {
    return all(
      'SELECT * FROM creator_brands WHERE owner_uid = ? AND deleted_at IS NULL ORDER BY created_at ASC',
      actorUid,
    ).map(parseBrand)
  }

  function updateBrandFlags(actorUid, brandId, patch = {}) {
    const b = getBrand(actorUid, brandId)
    const nextFlags = { ...b.flags }
    for (const k of ['ingest', 'externalProcess', 'render', 'publish', 'measure', 'paidSpend']) {
      if (typeof patch[k] === 'boolean') nextFlags[k] = patch[k]
    }
    run(
      'UPDATE creator_brands SET flags_json = ?, version = version + 1, updated_at = ? WHERE id = ? AND owner_uid = ?',
      JSON.stringify(nextFlags),
      now(),
      brandId,
      actorUid,
    )
    return getBrand(actorUid, brandId)
  }

  // T006 & T007: Extract & manage scoped brand rules with explicit precedence (`owner_explicit` > `approved_example`),
  // single-campaign temporary overrides vs standing brand rules, TTL expiry, and instant forgetting!
  function addBrandRule(
    actorUid,
    brandId,
    {
      ruleKind,
      ruleKey,
      ruleValue,
      scope = 'brand_standing',
      campaignId = null,
      sourceKind = 'owner_explicit',
      approvalStatus = 'approved',
      ttlMs = null,
    },
  ) {
    getBrand(actorUid, brandId)
    const ts = now()
    const priority = sourceKind === 'owner_explicit' ? 100 : sourceKind === 'rejected_example' ? 80 : 60
    const id = 'cbrl_' + randomUUID().replace(/-/g, '').slice(0, 16)
    run(
      `INSERT INTO creator_brand_rules(
         id, owner_uid, brand_id, rule_kind, rule_key, rule_value_json, scope, campaign_id,
         source_kind, approval_status, priority, effective_at, expires_at, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      actorUid,
      brandId,
      ruleKind,
      String(ruleKey),
      JSON.stringify(ruleValue),
      scope,
      campaignId,
      sourceKind,
      approvalStatus,
      priority,
      ts,
      ttlMs ? ts + Number(ttlMs) : null,
      ts,
    )
    return { id, brandId, ruleKind, ruleKey, scope, priority }
  }

  function extractRulesFromExamples(actorUid, brandId, { approvedPosts = [], rejectedPosts = [] } = {}) {
    getBrand(actorUid, brandId)
    const created = []
    for (const ap of approvedPosts) {
      if (ap.tone) {
        created.push(
          addBrandRule(actorUid, brandId, {
            ruleKind: 'tone_rule',
            ruleKey: 'preferred_tone',
            ruleValue: { tone: ap.tone, exampleExcerptScope: 'private_brand_only' },
            sourceKind: 'approved_example',
          }),
        )
      }
      for (const term of ap.preferredTerms || []) {
        created.push(
          addBrandRule(actorUid, brandId, {
            ruleKind: 'preferred_term',
            ruleKey: term,
            ruleValue: term,
            sourceKind: 'approved_example',
          }),
        )
      }
    }
    for (const rj of rejectedPosts) {
      for (const bad of rj.forbiddenPhrases || []) {
        created.push(
          addBrandRule(actorUid, brandId, {
            ruleKind: 'forbidden_term',
            ruleKey: bad,
            ruleValue: { phrase: bad, reason: rj.reason || 'rejected_by_owner' },
            sourceKind: 'rejected_example',
          }),
        )
      }
    }
    return created
  }

  function resolveEffectiveBrandRules(actorUid, brandId, { campaignId = null } = {}) {
    const b = getBrand(actorUid, brandId)
    const ts = now()
    const rows = all(
      `SELECT * FROM creator_brand_rules
       WHERE owner_uid = ? AND brand_id = ? AND approval_status = 'approved'
       ORDER BY priority DESC, created_at DESC`,
      actorUid,
      brandId,
    )

    const active = rows.filter(r => {
      if (r.expires_at !== null && ts >= r.expires_at) return false
      if (r.scope === 'single_campaign' && r.campaign_id !== campaignId) return false
      return true
    })

    const forbiddenTerms = []
    const preferredTerms = []
    const resolvedMap = new Map()

    for (const r of active) {
      const val = JSON.parse(r.rule_value_json)
      if (r.rule_kind === 'forbidden_term') {
        const phrase = typeof val === 'string' ? val : val?.phrase
        if (phrase && !forbiddenTerms.includes(phrase)) forbiddenTerms.push(phrase)
      } else if (r.rule_kind === 'preferred_term') {
        if (typeof val === 'string' && !preferredTerms.includes(val)) preferredTerms.push(val)
      } else if (!resolvedMap.has(`${r.rule_kind}:${r.rule_key}`)) {
        resolvedMap.set(`${r.rule_kind}:${r.rule_key}`, val)
      }
    }

    return {
      brandId: b.id,
      brandName: b.name,
      tone: resolvedMap.get('tone_rule:preferred_tone')?.tone || b.tone,
      palette: b.palette,
      fontFamily: b.fontFamily,
      currency: b.currency,
      forbiddenTerms,
      preferredTerms,
      priceFacts: resolvedMap.get('price_fact:default') || b.priceBounds,
    }
  }

  function forgetBrandRule(actorUid, brandId, ruleId) {
    getBrand(actorUid, brandId)
    const info = run(
      "UPDATE creator_brand_rules SET approval_status = 'forgotten' WHERE id = ? AND owner_uid = ? AND brand_id = ?",
      ruleId,
      actorUid,
      brandId,
    )
    if (!info.changes) opaqueNotFound()
    return { forgotten: true, ruleId }
  }

  // T008: Brand-scoped render/model cache key builder — guarantees zero cache collision or private snippet bleed across brands!
  function buildBrandScopedCacheKey(actorUid, brandId, specPayload) {
    const b = getBrand(actorUid, brandId)
    return createHash('sha256')
      .update(
        JSON.stringify({
          ownerUid: actorUid,
          brandId: b.id,
          brandVersion: b.version,
          specPayload,
        }),
      )
      .digest('hex')
  }

  // T008 & A02 & D10: Clone ONLY generic structural skeleton to a second brand!
  //   - If two homonymous or multiple candidate target brands match ambiguously, returns 1 question with explicit options and 0 leak!
  //   - Strips 100% of Brand 1's private copy, quotes, customer notes, custom fonts, logos, prices, and asset refs!
  function cloneCampaignStructureToBrand(
    actorUid,
    { sourceCampaignId, targetBrandId = null, targetBrandNameHint = null },
  ) {
    const src = getCampaign(actorUid, sourceCampaignId)
    const allUserBrands = listBrands(actorUid).filter(b => b.id !== src.brandId)

    let targetBrand = null
    if (targetBrandId) {
      targetBrand = getBrand(actorUid, targetBrandId)
      if (targetBrand.id === src.brandId) fail(400, 'برند مقصد باید متفاوت از برند مبدأ باشد.')
    } else {
      const candidates = targetBrandNameHint
        ? allUserBrands.filter(b => b.name === targetBrandNameHint)
        : allUserBrands
      if (candidates.length === 0) {
        fail(404, 'برند دومی برای انتقال ساختار پیدا نشد.')
      }
      if (candidates.length > 1) {
        // A02: Homonymous or multiple candidate brands -> 1 question with explicit options, 0 data copied yet!
        return {
          status: 'needs_brand_disambiguation',
          cloned: false,
          questionFa: 'چند برند مقصد با این مشخصات داری؛ ساختار عمومی کمپین برای کدام برند آماده شود؟',
          options: candidates.map(c => ({
            brandId: c.id,
            labelFa: `${c.name} (${c.workspaceSlug} · لحن: ${c.tone})`,
          })),
        }
      }
      targetBrand = candidates[0]
    }

    const targetRules = resolveEffectiveBrandRules(actorUid, targetBrand.id)
    // Copy ONLY generic structural shape (`kind`, `slideCount`, `targetDurationSec`) — zero text, zero assets, zero prices!
    const cleanDeliverables = (src.deliverablesSpec || []).map(d => ({
      kind: d.kind,
      ...(d.slideCount ? { slideCount: d.slideCount } : {}),
      ...(d.targetDurationSec ? { targetDurationSec: d.targetDurationSec } : {}),
    }))

    const clonedCampaign = createCampaign(actorUid, {
      brandId: targetBrand.id,
      title: `کمپین تازه برای ${targetBrand.name}`,
      objective: src.objective,
      prohibitions: ['no_publish'],
      deliverablesSpec: cleanDeliverables,
      facts: {
        brandTone: targetRules.tone,
        brandFont: targetRules.fontFamily,
        brandCurrency: targetRules.currency,
        requiresTargetIdentitySelection: true,
      },
      authorizedDataIds: [], // ZERO source assets or private examples carried over from Brand 1!
      extractorUsed: 'cross_brand_structure_cloner',
    })

    return {
      status: 'cloned_structure_only',
      cloned: true,
      targetBrand: { id: targetBrand.id, name: targetBrand.name, tone: targetRules.tone },
      campaign: clonedCampaign,
    }
  }

  // T004: Durable Versioned Campaign Store + Idempotent Turn Replay + Side-Question Isolation
  function parseCampaign(row, afterSeq = 0) {
    if (!row) return null
    const events = all(
      'SELECT seq, revision, event_kind, payload_json, created_at FROM creator_campaign_events WHERE campaign_id = ? AND seq > ? ORDER BY seq ASC',
      row.id,
      afterSeq,
    ).map(e => ({
      seq: e.seq,
      revision: e.revision,
      kind: e.event_kind,
      payload: JSON.parse(e.payload_json || '{}'),
      createdAt: e.created_at,
    }))
    return {
      id: row.id,
      ownerUid: row.owner_uid,
      brandId: row.brand_id,
      title: row.title,
      objective: row.objective,
      revision: row.revision,
      status: row.status,
      prohibitions: JSON.parse(row.prohibitions_json || '[]'),
      lockedRoles: JSON.parse(row.locked_roles_json || '[]'),
      deliverablesSpec: JSON.parse(row.deliverables_spec_json || '[]'),
      facts: JSON.parse(row.facts_json || '{}'),
      brief: JSON.parse(row.brief_json || '{}'),
      latestCard: row.latest_card_json ? JSON.parse(row.latest_card_json) : null,
      extractorUsed: row.extractor_used,
      authorizedDataIds: JSON.parse(row.authorized_data_json || '[]'),
      toolsInvoked: JSON.parse(row.tools_invoked_json || '[]'),
      events,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }
  }

  function appendCampaignEvent(actorUid, campaignId, revision, eventKind, payload = {}) {
    run(
      `INSERT INTO creator_campaign_events(campaign_id, owner_uid, revision, event_kind, payload_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      campaignId,
      actorUid,
      revision,
      eventKind,
      JSON.stringify(payload),
      now(),
    )
  }

  function createCampaign(
    actorUid,
    {
      brandId,
      title,
      objective = 'registrations',
      status = 'accepted',
      prohibitions = [],
      lockedRoles = [],
      deliverablesSpec = [],
      facts = {},
      brief = {},
      latestCard = null,
      extractorUsed = 'compositional_local_v1',
      authorizedDataIds = [],
      toolsInvoked = [],
    },
  ) {
    getBrand(actorUid, brandId)
    const id = 'ccmp_' + randomUUID().replace(/-/g, '').slice(0, 16)
    const ts = now()
    run(
      `INSERT INTO creator_campaigns(
         id, owner_uid, brand_id, title, objective, revision, status,
         prohibitions_json, locked_roles_json, deliverables_spec_json,
         facts_json, brief_json, latest_card_json, extractor_used,
         authorized_data_json, tools_invoked_json, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      actorUid,
      brandId,
      String(title || 'کمپین محتوا').slice(0, 160),
      objective,
      status,
      JSON.stringify([...new Set(prohibitions)]),
      JSON.stringify([...new Set(lockedRoles)]),
      JSON.stringify(deliverablesSpec),
      JSON.stringify(facts),
      JSON.stringify(brief),
      latestCard ? JSON.stringify(latestCard) : null,
      extractorUsed,
      JSON.stringify(authorizedDataIds),
      JSON.stringify(toolsInvoked),
      ts,
      ts,
    )
    appendCampaignEvent(actorUid, id, 1, 'campaign.created', {
      brandId,
      deliverables: deliverablesSpec.map(d => d.kind),
      prohibitions,
      extractorUsed,
    })
    return getCampaign(actorUid, id)
  }

  function getCampaign(actorUid, campaignId, { afterSeq = 0 } = {}) {
    const row = get('SELECT * FROM creator_campaigns WHERE id = ?', campaignId)
    if (!row || row.owner_uid !== actorUid) opaqueNotFound()
    return parseCampaign(row, afterSeq)
  }

  function getLatestActiveCampaign(actorUid, brandId = null) {
    const row = brandId
      ? get(
          "SELECT * FROM creator_campaigns WHERE owner_uid = ? AND brand_id = ? AND status NOT IN ('cancelled','deleted') ORDER BY updated_at DESC, rowid DESC LIMIT 1",
          actorUid,
          brandId,
        )
      : get(
          "SELECT * FROM creator_campaigns WHERE owner_uid = ? AND status NOT IN ('cancelled','deleted') ORDER BY updated_at DESC, rowid DESC LIMIT 1",
          actorUid,
        )
    return row ? parseCampaign(row) : null
  }

  function updateCampaignRevision(
    actorUid,
    campaignId,
    {
      expectedRevision = null,
      nextStatus = null,
      prohibitions = null,
      lockedRoles = null,
      factsPatch = null,
      briefPatch = null,
      latestCard = undefined,
      toolsInvokedAppend = [],
      authorizedDataAppend = [],
      bumpRevision = true,
      eventKind = 'campaign.updated',
      eventPayload = {},
    },
  ) {
    const cur = getCampaign(actorUid, campaignId)
    if (expectedRevision !== null && Number(expectedRevision) !== cur.revision) {
      fail(409, `تعارض نسخه: نسخهٔ فعلی کمپین ${cur.revision} است اما تغییر بر پایهٔ نسخهٔ ${expectedRevision} ارسال شده است.`)
    }
    const nextRev = bumpRevision ? cur.revision + 1 : cur.revision
    const mergedProhibitions = prohibitions ? [...new Set([...cur.prohibitions, ...prohibitions])] : cur.prohibitions
    const mergedLocks = lockedRoles ? [...new Set([...cur.lockedRoles, ...lockedRoles])] : cur.lockedRoles
    const mergedFacts = factsPatch ? { ...cur.facts, ...factsPatch } : cur.facts
    const mergedBrief = briefPatch ? { ...cur.brief, ...briefPatch } : cur.brief
    const mergedTools = [...new Set([...cur.toolsInvoked, ...toolsInvokedAppend])]
    const mergedData = [...new Set([...cur.authorizedDataIds, ...authorizedDataAppend])]
    const nextCardJson =
      latestCard === undefined ? (cur.latestCard ? JSON.stringify(cur.latestCard) : null) : latestCard ? JSON.stringify(latestCard) : null

    run(
      `UPDATE creator_campaigns
       SET revision = ?, status = ?, prohibitions_json = ?, locked_roles_json = ?,
           facts_json = ?, brief_json = ?, latest_card_json = ?,
           authorized_data_json = ?, tools_invoked_json = ?, updated_at = ?
       WHERE id = ? AND owner_uid = ?`,
      nextRev,
      nextStatus || cur.status,
      JSON.stringify(mergedProhibitions),
      JSON.stringify(mergedLocks),
      JSON.stringify(mergedFacts),
      JSON.stringify(mergedBrief),
      nextCardJson,
      JSON.stringify(mergedData),
      JSON.stringify(mergedTools),
      now(),
      campaignId,
      actorUid,
    )
    appendCampaignEvent(actorUid, campaignId, nextRev, eventKind, eventPayload)
    return getCampaign(actorUid, campaignId)
  }

  function findIdempotentTurn(actorUid, clientRequestId) {
    if (!clientRequestId) return null
    const row = get(
      'SELECT * FROM creator_turn_links WHERE owner_uid = ? AND client_request_id = ?',
      actorUid,
      clientRequestId,
    )
    if (!row) return null
    return {
      turnId: row.turn_id,
      campaign: getCampaign(actorUid, row.campaign_id),
      replayed: true,
    }
  }

  function linkTurnToCampaign(actorUid, turnId, campaignId, campaignRevision, clientRequestId = null) {
    if (!turnId) return
    run(
      `INSERT OR REPLACE INTO creator_turn_links(turn_id, owner_uid, campaign_id, campaign_revision, client_request_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      turnId,
      actorUid,
      campaignId,
      campaignRevision,
      clientRequestId || null,
      now(),
    )
  }

  return {
    createBrand,
    ensureDefaultBrand,
    getBrand,
    listBrands,
    updateBrandFlags,
    addBrandRule,
    extractRulesFromExamples,
    resolveEffectiveBrandRules,
    forgetBrandRule,
    buildBrandScopedCacheKey,
    cloneCampaignStructureToBrand,
    createCampaign,
    getCampaign,
    getLatestActiveCampaign,
    updateCampaignRevision,
    appendCampaignEvent,
    findIdempotentTurn,
    linkTurnToCampaign,
  }
}
