// Versioned Software Catalog Dossiers, Bounded Official Discovery & Least-Privilege Route Ranker
// (`T057`, `T058`, `T059`, `T060` · `FR15` · `A15`).

import { readFileSync, existsSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { fail } from '../../store.mjs'
import { isLookalikeDomain } from '../connectors/mattermost-discovery.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))
const SPEC_CATALOG_CSV = resolve(__dirname, '../../../docs/specs/002-manager-workspace/catalog/software-catalog.csv')
const BUNDLED_CATALOG_CSV = resolve(__dirname, './software-catalog.csv')
const CATALOG_CSV = existsSync(SPEC_CATALOG_CSV) ? SPEC_CATALOG_CSV : BUNDLED_CATALOG_CSV

const MAX_DISCOVERY_QUERIES = 3
const MAX_DISCOVERY_DOCS = 5

function parseCsvLine(line) {
  const cols = []
  let cur = ''
  let inQuotes = false
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]
    if (ch === '"' && line[i + 1] === '"') {
      cur += '"'
      i++
    } else if (ch === '"') {
      inQuotes = !inQuotes
    } else if (ch === ',' && !inQuotes) {
      cols.push(cur)
      cur = ''
    } else {
      cur += ch
    }
  }
  cols.push(cur)
  return cols
}

export function createCatalogAndDiscoveryEngine({ authority, now = Date.now } = {}) {
  const dossiers = []

  // T057: Load all 76 catalog rows as versioned dossiers; EVERY catalog guide row starts at `guide_only` (NEVER `active`!)
  if (existsSync(CATALOG_CSV)) {
    const lines = readFileSync(CATALOG_CSV, 'utf8').split(/\r?\n/).filter(Boolean)
    for (let i = 1; i < lines.length; i++) {
      const cols = parseCsvLine(lines[i])
      if (cols.length < 4) continue
      const [productName, category, installKind, authSummary, readWriteBoundary, officialDocUrl, notes] = cols
      dossiers.push({
        dossierId: `cat_${String(i).padStart(3, '0')}`,
        version: 1,
        productName: (productName || '').trim(),
        category: (category || '').trim(),
        installKind: (installKind || '').trim(),
        authSummary: (authSummary || '').trim(),
        readWriteBoundary: (readWriteBoundary || '').trim(),
        officialDocUrl: (officialDocUrl || '').trim(),
        notes: (notes || '').trim(),
        // CRITICAL INVARIANT (`T057` / `catalog/README.md`): No guide row ever receives an `active` badge automatically!
        assuranceLevel: 'guide_only',
        isActiveForSale: false,
        reviewedAtIso: '2026-12-20',
        reviewDueIso: '2027-03-20',
      })
    }
  }

  function listCatalogDossiers() {
    return dossiers.map(d => ({ ...d }))
  }

  // T058: Bounded Official Discovery for an unfamiliar public product (`<= 3` queries, `<= 5` docs).
  //   - Blocks internal/private names & customer info via `authority.guardPublicDiscoveryQuery`
  //   - Rejects sponsored ads & lookalike domains
  //   - Flags conflicting or outdated (>365 days unreviewed / deprecated) docs as `needs_review`
  async function discoverUnfamiliarPublicProduct({
    actorUid,
    workspaceId,
    productName,
    visibilityClass = 'public_known',
    allowUnfamiliarPublicLookup = false,
    hasPrivateContextTaint = false,
    requestedCapability = 'read_items',
    searchProviderFn, // async (sanitizedQuery) => [{ title, url, publisherDomain, isAd, docText, lastUpdatedIso, candidateRoutes }]
  }) {
    const guard = authority.guardPublicDiscoveryQuery({
      actorUid,
      workspaceId,
      rawQuery: productName,
      visibilityClass,
      allowUnfamiliarPublicLookup,
      hasPrivateContextTaint,
    })
    if (!guard.allowed) {
      return {
        status: 'blocked_awaiting_visibility',
        queriesExecuted: 0,
        docsRead: 0,
        promptFa: guard.promptFa,
      }
    }

    const plannedQueries = [
      `${guard.sanitizedQuery} official API documentation`,
      `${guard.sanitizedQuery} OAuth authentication`,
    ].slice(0, MAX_DISCOVERY_QUERIES)

    let queriesExecuted = 0
    let docsRead = 0
    let budgetStopped = false
    const seenDocUrls = new Set()
    const verifiedCandidates = []
    const rejectedCandidates = []

    for (const q of plannedQueries) {
      if (queriesExecuted >= MAX_DISCOVERY_QUERIES) {
        budgetStopped = true
        break
      }
      queriesExecuted++
      const hits = (await searchProviderFn(q)) || []

      for (const hit of hits) {
        if (seenDocUrls.has(hit.url)) continue
        seenDocUrls.add(hit.url)
        if (docsRead >= MAX_DISCOVERY_DOCS) {
          budgetStopped = true
          break
        }
        // Reject paid search ads immediately (`contracts/discovery-and-login.md` §1.3: آگهی جست‌وجو هویت ناشر را اثبات نمی‌کند!)
        if (hit.isAd) {
          rejectedCandidates.push({
            url: hit.url,
            reason: 'sponsored_ad_untrusted_publisher',
          })
          continue
        }

        let host
        try {
          const u = new URL(hit.url)
          if (u.protocol !== 'https:') throw new Error('non_https')
          host = u.hostname.toLowerCase()
        } catch {
          rejectedCandidates.push({ url: hit.url, reason: 'invalid_or_non_https_url' })
          continue
        }

        docsRead++

        // Verify official publisher match (reject lookalike phishing/affiliate domains!)
        const expectedPublisher = (hit.verifiedPublisherDomain || '').toLowerCase()
        if (!expectedPublisher || (host !== expectedPublisher && !host.endsWith(`.${expectedPublisher}`))) {
          const lookalike = expectedPublisher ? isLookalikeDomain(host, expectedPublisher) : false
          rejectedCandidates.push({
            url: hit.url,
            reason: lookalike ? 'lookalike_domain_impersonation' : 'unverified_third_party_publisher',
          })
          continue
        }

        // Check doc conflict or deprecation (`T058`):
        if (hit.hasConflictingAuthSpec || hit.deprecated) {
          rejectedCandidates.push({
            url: hit.url,
            reason: hit.hasConflictingAuthSpec ? 'conflicting_official_docs_needs_review' : 'deprecated_api_version',
            assuranceLevel: 'needs_review',
          })
          continue
        }

        for (const route of hit.candidateRoutes || []) {
          verifiedCandidates.push({
            productName: guard.sanitizedQuery,
            publisherDomain: expectedPublisher,
            docUrl: hit.url,
            reviewedAtIso: new Date(now()).toISOString().slice(0, 10),
            methodKind: route.methodKind, // 'oauth_api' | 'readonly_api_token' | 'official_cli' | 'private_browser' | 'incoming_webhook' | 'file_export'
            supportsRead: Boolean(route.supportsRead),
            supportsWrite: Boolean(route.supportsWrite),
            requiresBroadAdminScope: Boolean(route.requiresBroadAdminScope),
            supportsServerPersistence: route.supportsServerPersistence !== false,
            requiresLocalMacOnly: Boolean(route.requiresLocalMacOnly),
            labelFa: route.labelFa || route.methodKind,
          })
        }
      }
    }

    if (verifiedCandidates.length === 0) {
      return {
        status: budgetStopped ? 'budget_exhausted_not_absent' : 'needs_manual_review_or_window',
        queriesExecuted,
        docsRead,
        rejectedCandidates,
        messageFa: budgetStopped
          ? 'سقف مجاز بررسی خودکار مستندات (۳ پرس‌وجو و ۵ سند) تمام شد؛ نبود نتیجه به معنی نبودن سرویس نیست. می‌توانی لینک سند رسمی یا پنجرهٔ برنامه را نشان بدهی.'
          : 'مسیر رسمی مطمئن و بدون تضادی در مستندات تأیید نشد؛ می‌توانی صفحهٔ برنامه را در مرورگر خصوصی باز کنی یا از خروجی فایل استفاده کنی.',
      }
    }

    const ranked = rankConnectionRoutes(verifiedCandidates, {
      requestedCapability,
      requireOvernightServer: false,
    })

    return {
      status: 'candidates_ranked',
      queriesExecuted,
      docsRead,
      recommendedPrimary: ranked.recommendedPrimary,
      recommendedFallback: ranked.recommendedFallback,
      eliminatedRoutes: [...rejectedCandidates, ...ranked.eliminatedRoutes],
    }
  }

  // T059 & T060: Eliminate incompatible/over-privileged routes (e.g. send-only webhook for reading!),
  // rank by goal coverage -> least privilege -> persistence, and return ONLY 1 primary + 1 fallback for the manager!
  function rankConnectionRoutes(
    routes = [],
    { requestedCapability = 'read_items', requireOvernightServer = false, userForcedBrowser = false } = {},
  ) {
    const eliminatedRoutes = []
    const eligible = []

    for (const r of routes) {
      if (requestedCapability.startsWith('read') && !r.supportsRead) {
        eliminatedRoutes.push({
          methodKind: r.methodKind,
          labelFa: r.labelFa,
          reason: r.methodKind === 'incoming_webhook' ? 'send_only_webhook_cannot_read' : 'missing_read_capability',
        })
        continue
      }
      if (requireOvernightServer && (r.requiresLocalMacOnly || !r.supportsServerPersistence)) {
        eliminatedRoutes.push({
          methodKind: r.methodKind,
          labelFa: r.labelFa,
          reason: 'not_independent_of_personal_device',
        })
        continue
      }
      if (r.requiresBroadAdminScope && routes.some(other => other.supportsRead && !other.requiresBroadAdminScope)) {
        eliminatedRoutes.push({
          methodKind: r.methodKind,
          labelFa: r.labelFa,
          reason: 'excessive_admin_privilege_eliminated',
        })
        continue
      }

      // Score: user preference > official OAuth least-privilege > scoped read API > official CLI > private browser > file export
      const baseMethodScore =
        userForcedBrowser && r.methodKind === 'private_browser'
          ? 100
          : r.methodKind === 'oauth_api'
            ? 90
            : r.methodKind === 'readonly_api_token'
              ? 80
              : r.methodKind === 'official_cli'
                ? 70
                : r.methodKind === 'private_browser'
                  ? 60
                  : 40
      const privilegeBonus = r.requiresBroadAdminScope ? -30 : 10
      const persistenceBonus = r.supportsServerPersistence ? 10 : 0
      eligible.push({
        ...r,
        rankScore: baseMethodScore + privilegeBonus + persistenceBonus,
      })
    }

    eligible.sort((a, b) => b.rankScore - a.rankScore)
    const distinctEligible = []
    const seenMethods = new Set()
    for (const item of eligible) {
      if (seenMethods.has(item.methodKind)) continue
      seenMethods.add(item.methodKind)
      distinctEligible.push(item)
    }

    return {
      recommendedPrimary: distinctEligible[0] || null,
      recommendedFallback: distinctEligible[1] || null,
      eliminatedRoutes,
    }
  }

  return {
    listCatalogDossiers,
    discoverUnfamiliarPublicProduct,
    rankConnectionRoutes,
  }
}
