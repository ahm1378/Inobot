// Official MCP Publisher/Schema Guard, Semantic HTTP Operation Classifier, Pre-Reviewed CLI Adapter & Transport Equivalence
// (`T061`, `T062`, `T063`, `T064` · `FR16` · `A16`).

import { createHash } from 'node:crypto'
import { fail } from '../../store.mjs'
import { AUTHORITY_TIERS } from '../policy/authority.mjs'

const MUTATING_PATH_OR_OP_RE =
  /(?:^|[\s_/-])(approve|reject|delete|remove|drop|send|dispatch|publish|pay|refund|charge|unsubscribe|cancel|create|update|mutate|grant|revoke)(?=$|[A-Z\s_/-])/i

const READONLY_POST_QUERY_RE = /(?:^|[\s_/-])(search|query|list|filter|lookup|graphql|find|aggregate)(?=$|[A-Z\s_/-])/i

function sha256Json(obj) {
  return createHash('sha256').update(JSON.stringify(obj ?? null)).digest('hex')
}

// T062: Classify API operation by true semantic effect, NEVER trusting `GET` blindly!
export function classifyApiOperationSemantics({ method, path, operationId = '', summary = '', graphqlBody = '' }) {
  const upperMethod = String(method || 'GET').toUpperCase()
  const combinedLabel = `${path} ${operationId} ${summary}`

  if (upperMethod === 'GET') {
    if (MUTATING_PATH_OR_OP_RE.test(combinedLabel)) {
      return {
        semanticClass: 'mutating_side_effect',
        safeForReadOnlyAuto: false,
        reason: 'get_endpoint_has_mutating_semantics',
      }
    }
    return {
      semanticClass: 'pure_read',
      safeForReadOnlyAuto: true,
      reason: 'verified_read_get',
    }
  }

  if (upperMethod === 'POST') {
    // GraphQL: `mutation` is mutating, pure `query` without `mutation` is read-only!
    if (/graphql/i.test(path) && graphqlBody) {
      const trimmed = String(graphqlBody).trim()
      if (/\bmutation\b/i.test(trimmed)) {
        return { semanticClass: 'mutating_side_effect', safeForReadOnlyAuto: false, reason: 'graphql_mutation' }
      }
      if (/^(?:query\b|\{)/i.test(trimmed)) {
        return { semanticClass: 'pure_read', safeForReadOnlyAuto: true, reason: 'graphql_pure_query' }
      }
    }
    if (READONLY_POST_QUERY_RE.test(combinedLabel) && !MUTATING_PATH_OR_OP_RE.test(combinedLabel)) {
      return {
        semanticClass: 'pure_read',
        safeForReadOnlyAuto: true,
        reason: 'post_readonly_search_query',
      }
    }
    return {
      semanticClass: 'mutating_side_effect',
      safeForReadOnlyAuto: false,
      reason: 'post_state_change',
    }
  }

  return {
    semanticClass: 'mutating_side_effect',
    safeForReadOnlyAuto: false,
    reason: `http_${upperMethod.toLowerCase()}_mutating`,
  }
}

export function createOfficialTransportsEngine(store, { authority, effects, now = Date.now } = {}) {
  const { db, get, run } = store

  db.exec(`
    CREATE TABLE IF NOT EXISTS manager_mcp_pins (
      id TEXT PRIMARY KEY,
      owner_uid TEXT NOT NULL,
      workspace_id TEXT NOT NULL,
      server_origin TEXT NOT NULL,
      publisher_domain TEXT NOT NULL,
      tools_schema_digest TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('verified','quarantined_schema_drift')),
      updated_at INTEGER NOT NULL,
      UNIQUE(workspace_id, server_origin)
    ) STRICT;
  `)

  // T061: Pin MCP publisher + schema digest; block schema drift AND block cross-origin token forwarding!
  function registerVerifiedMcpServer(actorUid, workspaceId, { serverUrl, publisherDomain, toolsList }) {
    authority.getWorkspace(actorUid, workspaceId)
    const origin = new URL(serverUrl).origin.toLowerCase()
    const host = new URL(serverUrl).hostname.toLowerCase()
    const pub = String(publisherDomain || '').toLowerCase()
    if (!pub || (host !== pub && !host.endsWith(`.${pub}`))) {
      fail(403, 'دامنهٔ سرور MCP با ناشر رسمی مطابقت ندارد.')
    }
    const digest = sha256Json(toolsList)
    run(
      `INSERT INTO manager_mcp_pins(id, owner_uid, workspace_id, server_origin, publisher_domain, tools_schema_digest, state, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'verified', ?)
       ON CONFLICT(workspace_id, server_origin) DO UPDATE SET
         tools_schema_digest = excluded.tools_schema_digest,
         state = 'verified',
         updated_at = excluded.updated_at`,
      `mcp_${sha256Json([workspaceId, origin]).slice(0, 14)}`,
      actorUid,
      workspaceId,
      origin,
      pub,
      digest,
      now(),
    )
    return { serverOrigin: origin, schemaDigest: digest, state: 'verified' }
  }

  function validateMcpCall({
    actorUid,
    workspaceId,
    serverUrl,
    liveToolsList,
    tokenBoundOrigin, // The exact origin this credential belongs to!
  }) {
    authority.getWorkspace(actorUid, workspaceId)
    const origin = new URL(serverUrl).origin.toLowerCase()

    // Token binding check (`T061`: توکن مقصد دیگری به سرور ابزار نمی‌رود!):
    if (String(tokenBoundOrigin || '').toLowerCase() !== origin) {
      fail(403, 'ارسال توکن یک سرویس به سرور ابزار دیگر اکیداً مسدود است.')
    }

    const pin = get(
      'SELECT * FROM manager_mcp_pins WHERE owner_uid = ? AND workspace_id = ? AND server_origin = ?',
      actorUid,
      workspaceId,
      origin,
    )
    if (!pin) fail(403, 'این سرور MCP هنوز تأیید و ثبت نشده است.')

    const liveDigest = sha256Json(liveToolsList)
    if (liveDigest !== pin.tools_schema_digest) {
      run(
        "UPDATE manager_mcp_pins SET state = 'quarantined_schema_drift', updated_at = ? WHERE id = ?",
        now(),
        pin.id,
      )
      fail(409, 'تعریف ابزارهای سرور MCP تغییر کرده است؛ اتصال تا بازبینی مجدد قرنطینه شد.')
    }
    return { allowed: true, serverOrigin: origin }
  }

  // T063: Pre-reviewed CLI registry & structured argv executor behind simple "ورود" button (zero raw shell or secret args!)
  const approvedCliManifests = new Map([
    [
      'gh@2.63.0',
      {
        binary: 'gh',
        version: '2.63.0',
        authMode: 'browser_oauth_device_flow',
        allowedReadSubcommands: [
          ['issue', 'list', '--json', 'number,title,state,assignees'],
          ['pr', 'list', '--json', 'number,title,state,reviewDecision'],
        ],
      },
    ],
  ])

  async function executeReviewedCliRead({
    actorUid,
    workspaceId,
    cliId,
    argv = [],
    isolatedProfileDir,
    execRunnerFn, // async ({ binary, argv, env }) => { stdout }
  }) {
    authority.getWorkspace(actorUid, workspaceId)
    const manifest = approvedCliManifests.get(cliId)
    if (!manifest) {
      return {
        ok: false,
        status: 'needs_review',
        messageFa: 'این ابزار خط فرمان هنوز بازبینی امنیتی نشده و برای مدیران غیرفعال است.',
      }
    }

    // Reject any secret/token flags or unapproved subcommand templates!
    if (
      argv.some(a => /--token|--password|password=|token=|;|&|\||`|\$/i.test(String(a))) ||
      !manifest.allowedReadSubcommands.some(
        tpl => tpl.length === argv.length && tpl.every((v, idx) => v === argv[idx]),
      )
    ) {
      fail(403, 'اجرای آرگومان دلخواه یا ارسال راز در خط فرمان مسدود است.')
    }

    const isolatedEnv = {
      HOME: isolatedProfileDir,
      XDG_CONFIG_HOME: `${isolatedProfileDir}/.config`,
      GH_CONFIG_DIR: `${isolatedProfileDir}/.gh`,
    }
    const out = await execRunnerFn({ binary: manifest.binary, argv, env: isolatedEnv })
    const parsed = JSON.parse(out.stdout)
    return {
      ok: true,
      transport: 'official_cli',
      cliExposedToUser: false, // Manager only sees clean cards, never terminal commands!
      records: parsed,
    }
  }

  // T064: Cross-transport equivalence — switching between `api`, `mcp`, `cli`, or `browser` enforces
  // the exact same authority tier, goal prohibitions (`no_send`), remote identity, and single-effect ledger!
  async function invokeUnifiedOperation({
    actorUid,
    workspaceId,
    goal,
    connection,
    transport, // 'api' | 'mcp' | 'cli' | 'browser'
    semanticEffect, // 'pure_read' | 'mutating_side_effect'
    logicalActionKey,
    explicitApproval = null,
    performFn,
  }) {
    const tier =
      semanticEffect === 'pure_read' ? AUTHORITY_TIERS.OBSERVE : AUTHORITY_TIERS.EXTERNAL_EFFECT

    authority.evaluateOperation({
      actorUid,
      workspaceId,
      goal,
      tier,
      operation: `${transport}.${semanticEffect}`,
      connection,
      explicitApproval,
    })

    if (tier === AUTHORITY_TIERS.OBSERVE) {
      const data = await performFn()
      return { status: 'read_ok', transport, identityId: connection.remoteAccountId, data }
    }

    // Mutating operations across ALL transports share the SAME `EffectsLedger` logical key!
    return effects.execute(
      {
        uid: actorUid,
        ownerKind: 'unified_transport_action',
        ownerId: logicalActionKey,
        occurrenceSeq: 1,
        stepKey: 'mutate',
        channel: 'unified',
        target: connection.instanceBase,
        payload: { identityId: connection.remoteAccountId },
      },
      { perform: performFn },
    )
  }

  return {
    registerVerifiedMcpServer,
    validateMcpCall,
    executeReviewedCliRead,
    invokeUnifiedOperation,
  }
}
