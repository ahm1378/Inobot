// Unfamiliar Tool Discovery & Approval-Gated Registration across CLI, API, MCP & Browser (T070 · FR08, FR13 · A21, A23).
//
// Invariants (tasks.md T070 & platform-matrix.md §قابلیت اضافه):
//   1. Discovers unfamiliar tools outside the built-in catalog by parsing the tool's own read-only
//      documentation (`--help` output, OpenAPI/JSON schema, MCP `tools/list` descriptor, or browser action spec)
//      WITHOUT exposing environment secrets or running mutating commands!
//   2. Any discovered tool that requires installation (`requiresInstall === true`) OR elevated/new permissions
//      (`requestedPermissions.length > 0`, e.g., `network_egress`, `write_files`, `paid_api`) is stored in
//      state `'pending_approval'` and CANNOT be invoked until explicit user approval (`approveToolRegistration`)!

import { randomUUID } from 'node:crypto'
import { fail } from '../../store.mjs'
import { migrateUp } from '../runs/schema.mjs'
import { notFoundOrDenied } from '../policy/acl.mjs'

const SUPPORTED_TOOL_KINDS = new Set(['cli', 'api', 'mcp', 'browser'])

function parseCliHelpFlags(helpText) {
  const flags = []
  const re = /(?:^|\s)(--[a-zA-Z0-9][a-zA-Z0-9-_]*)(?:[=\s]+<([^>]+)>)?/g
  const seen = new Set()
  let m
  while ((m = re.exec(String(helpText || ''))) !== null) {
    const flag = m[1]
    if (!seen.has(flag)) {
      seen.add(flag)
      flags.push({ flag, argPlaceholder: m[2] || null })
    }
  }
  return flags
}

export function createToolDiscoveryRegistry(store, { now = Date.now } = {}) {
  const { db, get, all, run } = store
  migrateUp(store, { now })

  db.exec(`
    CREATE TABLE IF NOT EXISTS dev_discovered_tools (
      id TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      tool_name TEXT NOT NULL,
      kind TEXT NOT NULL CHECK(kind IN ('cli','api','mcp','browser')),
      version_hint TEXT NOT NULL DEFAULT '',
      schema_json TEXT NOT NULL,
      requires_install INTEGER NOT NULL DEFAULT 0,
      install_command TEXT,
      requested_permissions_json TEXT NOT NULL DEFAULT '[]',
      approval_state TEXT NOT NULL CHECK(approval_state IN ('ready_readonly','pending_approval','approved','rejected')),
      approved_by TEXT,
      approved_at INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      UNIQUE(owner_id, project_id, tool_name, kind)
    ) STRICT;
  `)

  function discoverFromDocumentation({
    actorUid,
    projectId,
    toolName,
    kind = 'cli', // 'cli' | 'api' | 'mcp' | 'browser'
    docSource, // { helpText?, openApiSpec?, mcpToolsList?, browserSpec?, binaryInstalled?: boolean, installCommand?: string }
    requestedPermissions = [], // e.g., ['network_egress', 'package_install']
  }) {
    if (!actorUid || !projectId || !toolName) {
      fail(400, 'مشخصات ابزار جدید برای کشف و ثبت ناقص است.')
    }
    if (!SUPPORTED_TOOL_KINDS.has(kind)) {
      fail(422, `نوع ابزار پشتیبانی نمی‌شود: ${kind}`)
    }

    let extractedSchema = {}
    let versionHint = ''

    if (kind === 'cli') {
      const helpText = String(docSource?.helpText || '')
      if (!helpText.trim()) fail(422, 'متن راهنمای CLI (--help) برای کشف ابزار لازم است.')
      const verMatch = helpText.match(/\bv?(\d+\.\d+(?:\.\d+)?)\b/)
      versionHint = verMatch ? verMatch[1] : 'unknown'
      extractedSchema = {
        binary: toolName,
        discoveredFlags: parseCliHelpFlags(helpText),
        summary: helpText.split(/\r?\n/)[0].trim().slice(0, 160),
      }
    } else if (kind === 'api') {
      const spec = docSource?.openApiSpec || {}
      versionHint = String(spec?.info?.version || '1.0')
      const endpoints = Object.entries(spec?.paths || {}).flatMap(([path, methods]) =>
        Object.keys(methods || {}).map(method => ({ method: method.toUpperCase(), path })),
      )
      if (endpoints.length === 0) fail(422, 'سند OpenAPI فاقد endpoint معتبر است.')
      extractedSchema = { title: spec?.info?.title || toolName, endpoints }
    } else if (kind === 'mcp') {
      const tools = Array.isArray(docSource?.mcpToolsList) ? docSource.mcpToolsList : []
      if (tools.length === 0) fail(422, 'فهرست ابزارهای MCP خالی است.')
      versionHint = String(docSource?.protocolVersion || '2025-01')
      extractedSchema = {
        mcpServer: toolName,
        tools: tools.map(t => ({ name: t.name, description: t.description || '', inputSchema: t.inputSchema || {} })),
      }
    } else if (kind === 'browser') {
      const b = docSource?.browserSpec || {}
      if (!b.origin) fail(422, 'دامنهٔ origin برای ابزار مرورگر الزامی است.')
      extractedSchema = { origin: b.origin, allowedSelectors: b.allowedSelectors || [] }
    }

    const requiresInstall = docSource?.binaryInstalled === false || Boolean(docSource?.installCommand)
    const needsUserApproval = requiresInstall || requestedPermissions.length > 0
    const approvalState = needsUserApproval ? 'pending_approval' : 'ready_readonly'

    const id = `dtl_${randomUUID().replace(/-/g, '')}`
    const ts = now()

    run(
      `INSERT INTO dev_discovered_tools(
         id, owner_id, project_id, tool_name, kind, version_hint, schema_json,
         requires_install, install_command, requested_permissions_json,
         approval_state, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(owner_id, project_id, tool_name, kind) DO UPDATE SET
         version_hint = excluded.version_hint,
         schema_json = excluded.schema_json,
         requires_install = excluded.requires_install,
         install_command = excluded.install_command,
         requested_permissions_json = excluded.requested_permissions_json,
         approval_state = excluded.approval_state,
         approved_by = NULL,
         approved_at = NULL,
         updated_at = excluded.updated_at`,
      id,
      actorUid,
      projectId,
      toolName,
      kind,
      versionHint,
      JSON.stringify(extractedSchema),
      requiresInstall ? 1 : 0,
      docSource?.installCommand || null,
      JSON.stringify(requestedPermissions),
      approvalState,
      ts,
      ts,
    )

    const saved = get(
      'SELECT * FROM dev_discovered_tools WHERE owner_id = ? AND project_id = ? AND tool_name = ? AND kind = ?',
      actorUid,
      projectId,
      toolName,
      kind,
    )
    return formatTool(saved)
  }

  function approveToolRegistration({ actorUid, toolId, approve = true }) {
    const row = get('SELECT * FROM dev_discovered_tools WHERE id = ?', toolId)
    if (!row || row.owner_id !== actorUid) notFoundOrDenied()
    const ts = now()
    const nextState = approve ? 'approved' : 'rejected'
    run(
      `UPDATE dev_discovered_tools
          SET approval_state = ?, approved_by = ?, approved_at = ?, updated_at = ?
        WHERE id = ?`,
      nextState,
      actorUid,
      ts,
      ts,
      toolId,
    )
    return formatTool(get('SELECT * FROM dev_discovered_tools WHERE id = ?', toolId))
  }

  async function invokeDiscoveredTool({
    actorUid,
    toolId,
    args = {},
    executorFn, // async ({ tool, sanitizedEnv, args }) => result
  }) {
    const row = get('SELECT * FROM dev_discovered_tools WHERE id = ?', toolId)
    if (!row || row.owner_id !== actorUid) notFoundOrDenied()

    if (!['ready_readonly', 'approved'].includes(row.approval_state)) {
      throw Object.assign(
        new Error(
          `اجرای ابزار جدید (${row.tool_name}) نیازمند تأیید صریح کاربر برای نصب یا مجوزهای درخواستی است (وضعیت فعلی: ${row.approval_state}).`,
        ),
        {
          status: 403,
          public: true,
          code: 'tool_approval_required',
          requiresInstall: Boolean(row.requires_install),
          requestedPermissions: JSON.parse(row.requested_permissions_json || '[]'),
        },
      )
    }

    // Enforce secret-free minimal environment (`platform-matrix.md`: "عدم دسترسی به راز"):
    const sanitizedEnv = {
      PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin',
      LANG: 'en_US.UTF-8',
    }
    const tool = formatTool(row)
    return executorFn({ tool, sanitizedEnv, args })
  }

  function listTools(actorUid, projectId) {
    return all(
      'SELECT * FROM dev_discovered_tools WHERE owner_id = ? AND project_id = ? ORDER BY updated_at DESC',
      actorUid,
      projectId,
    ).map(formatTool)
  }

  function formatTool(row) {
    return {
      id: row.id,
      ownerId: row.owner_id,
      projectId: row.project_id,
      toolName: row.tool_name,
      kind: row.kind,
      versionHint: row.version_hint,
      schema: JSON.parse(row.schema_json || '{}'),
      requiresInstall: Boolean(row.requires_install),
      installCommand: row.install_command,
      requestedPermissions: JSON.parse(row.requested_permissions_json || '[]'),
      approvalState: row.approval_state,
      approvedBy: row.approved_by,
      approvedAt: row.approved_at,
    }
  }

  return {
    discoverFromDocumentation,
    approveToolRegistration,
    invokeDiscoveredTool,
    listTools,
  }
}
