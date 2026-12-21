// Decoupled Developer Run Schema, State Machine & Reversible Migrations (T006 · FR20, FR26 · A02).
//
// Core guarantees:
//   - `dev_runs`, `dev_run_revisions`, `dev_run_bindings`, and `dev_projects` have opaque IDs
//     completely independent of chat `turns`.
//   - `dev_run_links` connects `(run_id, turn_id)` many-to-many; deleting or clearing chat turns
//     unlinks `turn_id` (setting `turn_id = NULL, unlinked_at = now`) without ever deleting the Run,
//     its revisions, artifacts, checkpoints, or owner attribution.
//   - `repo_jobs` is migrated idempotently to remove `REFERENCES turns(id) ON DELETE CASCADE`
//     while preserving all rows, encrypted payloads, trees, and `repo_progress`.

import { randomUUID, createHash } from 'node:crypto'
import { fail } from '../../store.mjs'
import { notFoundOrDenied } from '../policy/acl.mjs'

const conflict = msg => fail(409, msg)

export const CURRENT_DEV_SCHEMA_VERSION = 3

export const RUN_STATES = Object.freeze([
  'draft',
  'preflight',
  'awaiting_approval',
  'queued',
  'running',
  'waiting_external',
  'verifying',
  'ready',
  'delivering',
  'reconciling',
  'pausing',
  'paused',
  'blocked',
  'cancelling',
  'completed',
  'cancelled',
  'expired',
  'failed',
])

export const TERMINAL_RUN_STATES = new Set(['completed', 'cancelled', 'expired', 'failed'])

export const ALLOWED_RUN_TRANSITIONS = Object.freeze({
  draft: new Set(['preflight', 'cancelled']),
  preflight: new Set(['awaiting_approval', 'queued', 'blocked', 'failed', 'cancelled']),
  awaiting_approval: new Set(['preflight', 'queued', 'cancelled', 'expired']),
  queued: new Set(['running', 'paused', 'blocked', 'cancelled', 'expired']),
  running: new Set(['queued', 'verifying', 'waiting_external', 'reconciling', 'pausing', 'blocked', 'cancelling', 'failed', 'expired']),
  waiting_external: new Set(['queued', 'verifying', 'blocked', 'reconciling', 'cancelling', 'expired']),
  verifying: new Set(['queued', 'ready', 'blocked', 'failed', 'cancelling', 'expired']),
  ready: new Set(['delivering', 'completed', 'awaiting_approval', 'cancelled', 'expired']),
  delivering: new Set(['waiting_external', 'reconciling', 'completed', 'blocked', 'cancelling', 'failed']),
  reconciling: new Set(['waiting_external', 'queued', 'completed', 'blocked', 'cancelled', 'failed', 'expired']),
  pausing: new Set(['paused', 'reconciling', 'cancelling']),
  paused: new Set(['preflight', 'queued', 'cancelled', 'expired']),
  blocked: new Set(['preflight', 'queued', 'cancelled', 'expired']),
  cancelling: new Set(['cancelled', 'reconciling']),
  completed: new Set([]),
  cancelled: new Set([]),
  expired: new Set([]),
  failed: new Set([]),
})

export function isValidRunTransition(fromState, toState) {
  if (fromState === toState) return true
  const allowed = ALLOWED_RUN_TRANSITIONS[fromState]
  return Boolean(allowed && allowed.has(toState))
}

export function assertValidRunTransition(fromState, toState) {
  if (!RUN_STATES.includes(toState)) fail(400, `وضعیت اجرای نامعتبر: ${toState}`)
  if (!isValidRunTransition(fromState, toState)) {
    conflict(`گذار وضعیت از ${fromState} به ${toState} مجاز نیست.`)
  }
}

function slugify(input) {
  const base = String(input || 'project')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9\u0600-\u06ff]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64)
  return base || 'project'
}

function tx(db, fn) {
  db.exec('BEGIN IMMEDIATE')
  try {
    const out = fn()
    db.exec('COMMIT')
    return out
  } catch (err) {
    db.exec('ROLLBACK')
    throw err
  }
}

function decoupleRepoJobsFromTurns(db) {
  const master = db
    .prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='repo_jobs'")
    .get()
  if (!master?.sql || !/REFERENCES\s+turns/i.test(master.sql)) return false

  const hasProgress = Boolean(
    db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='repo_progress'").get(),
  )
  if (hasProgress) {
    db.exec(`
      CREATE TABLE _mig_repo_progress AS SELECT id, view FROM repo_progress;
      DROP TABLE repo_progress;
    `)
  }
  db.exec(`
    CREATE TABLE _mig_repo_jobs (
      id TEXT PRIMARY KEY,
      uid TEXT REFERENCES accounts(id) ON DELETE CASCADE,
      status TEXT NOT NULL,
      revision INTEGER NOT NULL,
      due INTEGER NOT NULL,
      payload BLOB NOT NULL,
      tree BLOB
    );
    INSERT INTO _mig_repo_jobs(id, uid, status, revision, due, payload, tree)
      SELECT id, uid, status, revision, due, payload, tree FROM repo_jobs;
    DROP TABLE repo_jobs;
    ALTER TABLE _mig_repo_jobs RENAME TO repo_jobs;
    CREATE INDEX IF NOT EXISTS repo_due ON repo_jobs(status, due);
    CREATE TABLE IF NOT EXISTS repo_progress (
      id TEXT PRIMARY KEY REFERENCES repo_jobs(id) ON DELETE CASCADE,
      view BLOB NOT NULL
    );
  `)
  if (hasProgress) {
    db.exec(`
      INSERT INTO repo_progress(id, view)
        SELECT id, view FROM _mig_repo_progress WHERE id IN (SELECT id FROM repo_jobs);
      DROP TABLE _mig_repo_progress;
    `)
  }
  return true
}

const MIGRATIONS = [
  {
    version: 1,
    name: '001_g0_core_runs',
    up(db) {
      decoupleRepoJobsFromTurns(db)
      db.exec(`
        CREATE TABLE IF NOT EXISTS dev_projects (
          id TEXT PRIMARY KEY,
          tenant_id TEXT NOT NULL,
          owner_id TEXT NOT NULL,
          name TEXT NOT NULL,
          slug TEXT NOT NULL,
          aliases_json TEXT NOT NULL DEFAULT '[]',
          sensitivity TEXT NOT NULL DEFAULT 'standard' CHECK(sensitivity IN ('standard','confidential','local_only')),
          allowed_regions_json TEXT NOT NULL DEFAULT '[]',
          canonical_remote TEXT NOT NULL DEFAULT '',
          default_ref TEXT NOT NULL DEFAULT 'HEAD',
          source_kind TEXT NOT NULL DEFAULT 'git',
          legacy_key TEXT UNIQUE,
          archived_at INTEGER,
          deleted_at INTEGER,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        ) STRICT;
        CREATE INDEX IF NOT EXISTS dev_projects_owner_updated ON dev_projects(owner_id, archived_at, updated_at DESC);
        CREATE INDEX IF NOT EXISTS dev_projects_owner_slug ON dev_projects(owner_id, slug);

        CREATE TABLE IF NOT EXISTS dev_project_acl (
          project_id TEXT NOT NULL,
          owner_id TEXT NOT NULL,
          uid TEXT NOT NULL,
          role TEXT NOT NULL CHECK(role IN ('project_owner','publisher','writer','reviewer','reader')),
          granted_by TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          revoked_at INTEGER,
          PRIMARY KEY(project_id, uid)
        ) STRICT;
        CREATE INDEX IF NOT EXISTS dev_acl_by_user ON dev_project_acl(uid, revoked_at);

        CREATE TABLE IF NOT EXISTS dev_runs (
          id TEXT PRIMARY KEY,
          tenant_id TEXT NOT NULL,
          owner_id TEXT NOT NULL,
          project_id TEXT NOT NULL REFERENCES dev_projects(id),
          parent_run_id TEXT,
          request_id TEXT NOT NULL,
          legacy_kind TEXT,
          legacy_id TEXT,
          scheduler_owner TEXT NOT NULL DEFAULT 'dev_scheduler',
          source TEXT NOT NULL DEFAULT 'chat',
          goal TEXT NOT NULL,
          deliverables_json TEXT NOT NULL DEFAULT '[]',
          exclusions_json TEXT NOT NULL DEFAULT '[]',
          current_revision INTEGER NOT NULL DEFAULT 1,
          state TEXT NOT NULL,
          phase TEXT NOT NULL DEFAULT 'prepare',
          outcome TEXT NOT NULL DEFAULT 'unknown',
          delivery_state TEXT NOT NULL DEFAULT 'none',
          version INTEGER NOT NULL DEFAULT 1,
          priority INTEGER NOT NULL DEFAULT 100,
          next_try INTEGER NOT NULL DEFAULT 0,
          deadline INTEGER,
          budget_id TEXT,
          current_checkpoint_id TEXT,
          archived_at INTEGER,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          UNIQUE(owner_id, request_id)
        ) STRICT;
        CREATE INDEX IF NOT EXISTS dev_runs_owner_state_updated ON dev_runs(owner_id, state, updated_at DESC);
        CREATE INDEX IF NOT EXISTS dev_runs_sched ON dev_runs(scheduler_owner, state, next_try, priority);
        CREATE UNIQUE INDEX IF NOT EXISTS dev_runs_legacy_unique ON dev_runs(legacy_kind, legacy_id) WHERE legacy_kind IS NOT NULL AND legacy_id IS NOT NULL;
        CREATE INDEX IF NOT EXISTS dev_runs_project ON dev_runs(project_id, updated_at DESC);

        CREATE TABLE IF NOT EXISTS dev_run_revisions (
          id TEXT PRIMARY KEY,
          run_id TEXT NOT NULL REFERENCES dev_runs(id) ON DELETE CASCADE,
          owner_id TEXT NOT NULL,
          revision INTEGER NOT NULL,
          goal TEXT NOT NULL,
          plan_json TEXT NOT NULL DEFAULT '{}',
          constraints_json TEXT NOT NULL DEFAULT '{}',
          approval_digest TEXT,
          approved_by TEXT,
          approved_at INTEGER,
          created_at INTEGER NOT NULL,
          UNIQUE(run_id, revision)
        ) STRICT;

        CREATE TABLE IF NOT EXISTS dev_run_bindings (
          id TEXT PRIMARY KEY,
          run_id TEXT NOT NULL REFERENCES dev_runs(id) ON DELETE CASCADE,
          revision INTEGER NOT NULL,
          owner_id TEXT NOT NULL,
          executor_id TEXT,
          executor_kind TEXT NOT NULL DEFAULT 'server',
          account_bindings_json TEXT NOT NULL DEFAULT '[]',
          data_classes_json TEXT NOT NULL DEFAULT '[]',
          policy_hash TEXT NOT NULL DEFAULT '',
          snapshot_hash TEXT NOT NULL DEFAULT '',
          delivery_target_json TEXT NOT NULL DEFAULT '{}',
          created_at INTEGER NOT NULL,
          UNIQUE(run_id, revision)
        ) STRICT;

        CREATE TABLE IF NOT EXISTS dev_run_links (
          id TEXT PRIMARY KEY,
          run_id TEXT NOT NULL REFERENCES dev_runs(id) ON DELETE CASCADE,
          owner_id TEXT NOT NULL,
          link_kind TEXT NOT NULL DEFAULT 'chat_turn',
          conversation_id TEXT NOT NULL DEFAULT '',
          bot_id TEXT NOT NULL DEFAULT '',
          turn_id TEXT REFERENCES turns(id) ON DELETE SET NULL,
          parent_run_id TEXT,
          external_ref TEXT NOT NULL DEFAULT '',
          source_message_hash TEXT NOT NULL DEFAULT '',
          created_at INTEGER NOT NULL,
          unlinked_at INTEGER
        ) STRICT;
        CREATE INDEX IF NOT EXISTS dev_run_links_run ON dev_run_links(run_id);
        CREATE INDEX IF NOT EXISTS dev_run_links_turn ON dev_run_links(turn_id);

        CREATE TRIGGER IF NOT EXISTS dev_run_links_turn_unlink
        BEFORE DELETE ON turns
        BEGIN
          UPDATE dev_run_links
             SET turn_id = NULL,
                 unlinked_at = COALESCE(unlinked_at, CAST(unixepoch('subsec') * 1000 AS INTEGER))
           WHERE turn_id = OLD.id;
        END;
      `)
    },
    down(db) {
      db.exec(`
        DROP TRIGGER IF EXISTS dev_run_links_turn_unlink;
        DROP TABLE IF EXISTS dev_run_links;
        DROP TABLE IF EXISTS dev_run_bindings;
        DROP TABLE IF EXISTS dev_run_revisions;
        DROP TABLE IF EXISTS dev_runs;
        DROP TABLE IF EXISTS dev_projects;
      `)
    },
  },
  {
    version: 2,
    name: '002_g0_events_and_outbox',
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS dev_command_receipts (
          owner_id TEXT NOT NULL,
          request_id TEXT NOT NULL,
          run_id TEXT,
          command TEXT NOT NULL,
          payload_hash TEXT NOT NULL,
          status_code INTEGER NOT NULL,
          response_json TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          PRIMARY KEY(owner_id, request_id)
        ) STRICT;

        CREATE TABLE IF NOT EXISTS dev_run_events (
          run_id TEXT NOT NULL REFERENCES dev_runs(id) ON DELETE CASCADE,
          seq INTEGER NOT NULL,
          event_id TEXT NOT NULL UNIQUE,
          owner_id TEXT NOT NULL,
          kind TEXT NOT NULL,
          actor TEXT NOT NULL,
          revision INTEGER NOT NULL,
          body_json TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          PRIMARY KEY(run_id, seq)
        ) STRICT;
        CREATE INDEX IF NOT EXISTS dev_run_events_owner_time ON dev_run_events(owner_id, created_at DESC);

        CREATE TABLE IF NOT EXISTS dev_outbox (
          id TEXT PRIMARY KEY,
          run_id TEXT NOT NULL REFERENCES dev_runs(id) ON DELETE CASCADE,
          seq INTEGER NOT NULL,
          owner_id TEXT NOT NULL,
          delivery_key TEXT NOT NULL UNIQUE,
          channel TEXT NOT NULL DEFAULT 'sse',
          payload_json TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','delivered','failed')),
          attempts INTEGER NOT NULL DEFAULT 0,
          next_try INTEGER NOT NULL DEFAULT 0,
          last_error TEXT,
          delivered_at INTEGER,
          created_at INTEGER NOT NULL
        ) STRICT;
        CREATE INDEX IF NOT EXISTS dev_outbox_pending ON dev_outbox(status, next_try);
      `)
    },
    down(db) {
      db.exec(`
        DROP TABLE IF EXISTS dev_outbox;
        DROP TABLE IF EXISTS dev_run_events;
        DROP TABLE IF EXISTS dev_command_receipts;
      `)
    },
  },
  {
    version: 3,
    name: '003_g0_usage_ledger',
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS dev_budgets (
          id TEXT PRIMARY KEY,
          owner_id TEXT NOT NULL,
          scope_kind TEXT NOT NULL CHECK(scope_kind IN ('run','user_daily','user_monthly','workspace_monthly')),
          scope_id TEXT NOT NULL,
          period_key TEXT NOT NULL DEFAULT 'all',
          usd_nano_limit INTEGER,
          model_calls_limit INTEGER,
          cpu_seconds_limit INTEGER,
          wall_seconds_limit INTEGER,
          storage_bytes_limit INTEGER,
          usd_nano_held INTEGER NOT NULL DEFAULT 0,
          usd_nano_actual INTEGER NOT NULL DEFAULT 0,
          usd_nano_unknown INTEGER NOT NULL DEFAULT 0,
          model_calls_held INTEGER NOT NULL DEFAULT 0,
          model_calls_actual INTEGER NOT NULL DEFAULT 0,
          model_calls_unknown INTEGER NOT NULL DEFAULT 0,
          cpu_seconds_held INTEGER NOT NULL DEFAULT 0,
          cpu_seconds_actual INTEGER NOT NULL DEFAULT 0,
          cpu_seconds_unknown INTEGER NOT NULL DEFAULT 0,
          wall_seconds_held INTEGER NOT NULL DEFAULT 0,
          wall_seconds_actual INTEGER NOT NULL DEFAULT 0,
          wall_seconds_unknown INTEGER NOT NULL DEFAULT 0,
          storage_bytes_held INTEGER NOT NULL DEFAULT 0,
          storage_bytes_actual INTEGER NOT NULL DEFAULT 0,
          storage_bytes_unknown INTEGER NOT NULL DEFAULT 0,
          version INTEGER NOT NULL DEFAULT 1,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          UNIQUE(owner_id, scope_kind, scope_id, period_key)
        ) STRICT;
        CREATE INDEX IF NOT EXISTS dev_budgets_owner ON dev_budgets(owner_id, scope_kind, period_key);

        CREATE TABLE IF NOT EXISTS dev_usage_holds (
          id TEXT PRIMARY KEY,
          owner_id TEXT NOT NULL,
          run_id TEXT,
          step_key TEXT NOT NULL DEFAULT '',
          call_id TEXT NOT NULL,
          provider TEXT NOT NULL DEFAULT '',
          account_id TEXT NOT NULL DEFAULT '',
          settlement_state TEXT NOT NULL CHECK(settlement_state IN ('held','settled','released','unknown')),
          budget_ids_json TEXT NOT NULL,
          held_json TEXT NOT NULL,
          actual_json TEXT NOT NULL DEFAULT '{}',
          provider_receipt TEXT,
          note TEXT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          UNIQUE(owner_id, call_id)
        ) STRICT;
        CREATE INDEX IF NOT EXISTS dev_usage_holds_run ON dev_usage_holds(run_id, settlement_state);
      `)
    },
    down(db) {
      db.exec(`
        DROP TABLE IF EXISTS dev_usage_holds;
        DROP TABLE IF EXISTS dev_budgets;
      `)
    },
  },
]

function ensureMigrationsTable(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS dev_schema_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at INTEGER NOT NULL
    ) STRICT;
  `)
}

export function getAppliedSchemaVersion(store) {
  const db = store.db ?? store
  ensureMigrationsTable(db)
  const row = db.prepare('SELECT COALESCE(MAX(version), 0) AS v FROM dev_schema_migrations').get()
  return Number(row?.v || 0)
}

export function migrateUp(store, { targetVersion = CURRENT_DEV_SCHEMA_VERSION, now = Date.now } = {}) {
  const db = store.db ?? store
  ensureMigrationsTable(db)
  const applied = new Set(
    db.prepare('SELECT version FROM dev_schema_migrations').all().map(r => r.version),
  )
  const executed = []
  for (const m of MIGRATIONS) {
    if (m.version > targetVersion) break
    if (applied.has(m.version)) {
      if (m.version === 1) {
        // Always ensure repo_jobs stays decoupled even if created lazily after initial boot.
        tx(db, () => decoupleRepoJobsFromTurns(db))
      }
      continue
    }
    tx(db, () => {
      m.up(db)
      db.prepare('INSERT INTO dev_schema_migrations(version, name, applied_at) VALUES (?, ?, ?)').run(
        m.version,
        m.name,
        now(),
      )
    })
    executed.push(m.version)
  }
  return { version: getAppliedSchemaVersion(store), executed }
}

export function migrateDown(store, { targetVersion = 0 } = {}) {
  const db = store.db ?? store
  ensureMigrationsTable(db)
  const applied = db
    .prepare('SELECT version FROM dev_schema_migrations WHERE version > ? ORDER BY version DESC')
    .all(targetVersion)
    .map(r => r.version)
  const rolledBack = []
  for (const v of applied) {
    const m = MIGRATIONS.find(item => item.version === v)
    tx(db, () => {
      if (m) m.down(db)
      db.prepare('DELETE FROM dev_schema_migrations WHERE version = ?').run(v)
    })
    rolledBack.push(v)
  }
  return { version: getAppliedSchemaVersion(store), rolledBack }
}

export function createRunStore(store, { policy, now = Date.now } = {}) {
  const { db, get, all, run } = store
  migrateUp(store, { now })

  function tenantFor(ownerId) {
    return `personal:${ownerId}`
  }

  function ensureProject({
    ownerId,
    projectId,
    name,
    aliases = [],
    sensitivity = 'standard',
    allowedRegions = [],
    canonicalRemote = '',
    defaultRef = 'HEAD',
    sourceKind = 'git',
    legacyKey = null,
  }) {
    if (!ownerId) fail(401, 'مالک پروژه مشخص نیست.')
    if (projectId) {
      const existing = get('SELECT * FROM dev_projects WHERE id = ? AND deleted_at IS NULL', projectId)
      if (!existing) notFoundOrDenied()
      if (policy) {
        policy.authorize(policy.userPrincipal(ownerId), 'project:read', {
          kind: 'project',
          id: existing.id,
          ownerId: existing.owner_id,
          projectId: existing.id,
        })
      } else if (existing.owner_id !== ownerId) {
        notFoundOrDenied()
      }
      return existing
    }
    if (legacyKey) {
      const byLegacy = get('SELECT * FROM dev_projects WHERE legacy_key = ?', legacyKey)
      if (byLegacy) return byLegacy
    }
    const id = `prj_${randomUUID().replace(/-/g, '')}`
    const ts = now()
    const cleanName = String(name || 'پروژهٔ بی‌نام').trim().slice(0, 160) || 'پروژهٔ بی‌نام'
    run(
      `INSERT INTO dev_projects(
         id, tenant_id, owner_id, name, slug, aliases_json, sensitivity, allowed_regions_json,
         canonical_remote, default_ref, source_kind, legacy_key, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      tenantFor(ownerId),
      ownerId,
      cleanName,
      slugify(cleanName),
      JSON.stringify(aliases),
      sensitivity,
      JSON.stringify(allowedRegions),
      canonicalRemote,
      defaultRef,
      sourceKind,
      legacyKey,
      ts,
      ts,
    )
    return get('SELECT * FROM dev_projects WHERE id = ?', id)
  }

  function createRun({
    id,
    ownerId,
    projectId,
    projectSpec,
    parentRunId = null,
    requestId,
    legacyKind = null,
    legacyId = null,
    schedulerOwner = 'dev_scheduler',
    source = 'chat',
    goal,
    deliverables = ['patch'],
    exclusions = [],
    state = 'draft',
    phase = 'prepare',
    outcome = 'unknown',
    deliveryState = 'none',
    priority = 100,
    deadline = null,
    budgetId = null,
    plan = {},
    constraints = {},
    binding = {},
    link = null,
  }) {
    if (!ownerId || !goal) fail(400, 'هدف و مالک اجرا الزامی است.')
    if (!RUN_STATES.includes(state)) fail(400, 'وضعیت اولیهٔ اجرا معتبر نیست.')
    const reqId = String(requestId || randomUUID())

    return tx(db, () => {
      const existingByReq = get(
        'SELECT * FROM dev_runs WHERE owner_id = ? AND request_id = ?',
        ownerId,
        reqId,
      )
      if (existingByReq) return formatRun(existingByReq)

      const project = ensureProject(
        projectId ? { ownerId, projectId } : { ownerId, ...(projectSpec || { name: 'پروژه' }) },
      )
      const runId = id || `run_${randomUUID().replace(/-/g, '')}`
      const ts = now()
      run(
        `INSERT INTO dev_runs(
           id, tenant_id, owner_id, project_id, parent_run_id, request_id,
           legacy_kind, legacy_id, scheduler_owner, source, goal, deliverables_json, exclusions_json,
           current_revision, state, phase, outcome, delivery_state, version, priority, next_try,
           deadline, budget_id, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?)`,
        runId,
        project.tenant_id,
        ownerId,
        project.id,
        parentRunId,
        reqId,
        legacyKind,
        legacyId,
        schedulerOwner,
        source,
        String(goal),
        JSON.stringify(deliverables),
        JSON.stringify(exclusions),
        state,
        phase,
        outcome,
        deliveryState,
        priority,
        ts,
        deadline,
        budgetId,
        ts,
        ts,
      )

      const revId = `rev_${randomUUID().replace(/-/g, '')}`
      run(
        `INSERT INTO dev_run_revisions(
           id, run_id, owner_id, revision, goal, plan_json, constraints_json,
           approval_digest, approved_by, approved_at, created_at
         ) VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?)`,
        revId,
        runId,
        ownerId,
        String(goal),
        JSON.stringify(plan || {}),
        JSON.stringify(constraints || {}),
        plan?.approvalDigest || null,
        plan?.approvedBy || null,
        plan?.approvedAt || null,
        ts,
      )

      const bindId = `bnd_${randomUUID().replace(/-/g, '')}`
      run(
        `INSERT INTO dev_run_bindings(
           id, run_id, revision, owner_id, executor_id, executor_kind,
           account_bindings_json, data_classes_json, policy_hash, snapshot_hash, delivery_target_json, created_at
         ) VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        bindId,
        runId,
        ownerId,
        binding.executorId || null,
        binding.executorKind || 'server',
        JSON.stringify(binding.accountBindings || []),
        JSON.stringify(binding.dataClasses || []),
        binding.policyHash || '',
        binding.snapshotHash || '',
        JSON.stringify(binding.deliveryTarget || {}),
        ts,
      )

      if (link) {
        attachLink({
          runId,
          ownerId,
          linkKind: link.linkKind || 'chat_turn',
          conversationId: link.conversationId || '',
          botId: link.botId || '',
          turnId: link.turnId || null,
          parentRunId,
          externalRef: link.externalRef || '',
          sourceMessage: link.sourceMessage || '',
        })
      }

      return formatRun(get('SELECT * FROM dev_runs WHERE id = ?', runId))
    })
  }

  function attachLink({
    runId,
    ownerId,
    linkKind = 'chat_turn',
    conversationId = '',
    botId = '',
    turnId = null,
    parentRunId = null,
    externalRef = '',
    sourceMessage = '',
  }) {
    const validTurn =
      turnId && get('SELECT 1 FROM turns WHERE id = ?', turnId) ? turnId : null
    const msgHash = sourceMessage
      ? createHash('sha256').update(String(sourceMessage)).digest('hex')
      : ''
    if (validTurn) {
      const existing = get(
        'SELECT id FROM dev_run_links WHERE run_id = ? AND turn_id = ?',
        runId,
        validTurn,
      )
      if (existing) return existing.id
    }
    const id = `lnk_${randomUUID().replace(/-/g, '')}`
    run(
      `INSERT INTO dev_run_links(
         id, run_id, owner_id, link_kind, conversation_id, bot_id, turn_id,
         parent_run_id, external_ref, source_message_hash, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      runId,
      ownerId,
      linkKind,
      conversationId,
      botId,
      validTurn,
      parentRunId,
      externalRef,
      msgHash,
      now(),
    )
    return id
  }

  function addRevision({
    runId,
    actorUid,
    goal,
    plan = {},
    constraints = {},
    binding = {},
  }) {
    return tx(db, () => {
      const row = getAuthorizedRunRow(actorUid, runId, 'run:steer')
      if (TERMINAL_RUN_STATES.has(row.state)) {
        conflict('اجرای پایان‌یافته تغییر نمی‌کند؛ یک اجرای فرزند بساز.')
      }
      const nextRev = row.current_revision + 1
      const ts = now()
      const nextGoal = String(goal ?? row.goal)
      run(
        `INSERT INTO dev_run_revisions(
           id, run_id, owner_id, revision, goal, plan_json, constraints_json, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        `rev_${randomUUID().replace(/-/g, '')}`,
        runId,
        row.owner_id,
        nextRev,
        nextGoal,
        JSON.stringify(plan),
        JSON.stringify(constraints),
        ts,
      )
      const prevBind = get(
        'SELECT * FROM dev_run_bindings WHERE run_id = ? AND revision = ?',
        runId,
        row.current_revision,
      )
      run(
        `INSERT INTO dev_run_bindings(
           id, run_id, revision, owner_id, executor_id, executor_kind,
           account_bindings_json, data_classes_json, policy_hash, snapshot_hash, delivery_target_json, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        `bnd_${randomUUID().replace(/-/g, '')}`,
        runId,
        nextRev,
        row.owner_id,
        binding.executorId ?? prevBind?.executor_id ?? null,
        binding.executorKind ?? prevBind?.executor_kind ?? 'server',
        JSON.stringify(
          binding.accountBindings ?? JSON.parse(prevBind?.account_bindings_json || '[]'),
        ),
        JSON.stringify(binding.dataClasses ?? JSON.parse(prevBind?.data_classes_json || '[]')),
        binding.policyHash ?? prevBind?.policy_hash ?? '',
        binding.snapshotHash ?? prevBind?.snapshot_hash ?? '',
        JSON.stringify(
          binding.deliveryTarget ?? JSON.parse(prevBind?.delivery_target_json || '{}'),
        ),
        ts,
      )
      // Per data-model.md: new revision invalidates previous unexecuted approvals unless explicitly re-bound.
      run(
        `UPDATE dev_runs
            SET current_revision = ?, goal = ?, version = version + 1, updated_at = ?
          WHERE id = ?`,
        nextRev,
        nextGoal,
        ts,
        runId,
      )
      return formatRun(get('SELECT * FROM dev_runs WHERE id = ?', runId))
    })
  }

  function archiveRun(actorUid, runId) {
    const row = getAuthorizedRunRow(actorUid, runId, 'run:control')
    const ts = now()
    run(
      'UPDATE dev_runs SET archived_at = ?, version = version + 1, updated_at = ? WHERE id = ?',
      ts,
      ts,
      row.id,
    )
    return formatRun(get('SELECT * FROM dev_runs WHERE id = ?', row.id))
  }

  function getAuthorizedRunRow(actorUid, runId, action = 'run:read') {
    const row = get('SELECT * FROM dev_runs WHERE id = ?', runId)
    if (!row) notFoundOrDenied()
    if (policy) {
      policy.authorize(policy.userPrincipal(actorUid), action, {
        kind: 'run',
        id: row.id,
        ownerId: row.owner_id,
        projectId: row.project_id,
      })
    } else if (row.owner_id !== actorUid) {
      notFoundOrDenied()
    }
    return row
  }

  function formatRun(row) {
    if (!row) return null
    const revision = get(
      'SELECT * FROM dev_run_revisions WHERE run_id = ? AND revision = ?',
      row.id,
      row.current_revision,
    )
    const binding = get(
      'SELECT * FROM dev_run_bindings WHERE run_id = ? AND revision = ?',
      row.id,
      row.current_revision,
    )
    const links = all('SELECT * FROM dev_run_links WHERE run_id = ? ORDER BY created_at ASC', row.id)
    return {
      id: row.id,
      tenantId: row.tenant_id,
      ownerId: row.owner_id,
      projectId: row.project_id,
      parentRunId: row.parent_run_id,
      requestId: row.request_id,
      legacyKind: row.legacy_kind,
      legacyId: row.legacy_id,
      schedulerOwner: row.scheduler_owner,
      source: row.source,
      goal: row.goal,
      deliverables: JSON.parse(row.deliverables_json),
      exclusions: JSON.parse(row.exclusions_json),
      currentRevision: row.current_revision,
      state: row.state,
      phase: row.phase,
      outcome: row.outcome,
      deliveryState: row.delivery_state,
      version: row.version,
      priority: row.priority,
      nextTry: row.next_try,
      deadline: row.deadline,
      budgetId: row.budget_id,
      currentCheckpointId: row.current_checkpoint_id,
      archivedAt: row.archived_at,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      revision: revision
        ? {
            id: revision.id,
            revision: revision.revision,
            goal: revision.goal,
            plan: JSON.parse(revision.plan_json),
            constraints: JSON.parse(revision.constraints_json),
            approvalDigest: revision.approval_digest,
            approvedBy: revision.approved_by,
            approvedAt: revision.approved_at,
            createdAt: revision.created_at,
          }
        : null,
      binding: binding
        ? {
            id: binding.id,
            revision: binding.revision,
            executorId: binding.executor_id,
            executorKind: binding.executor_kind,
            accountBindings: JSON.parse(binding.account_bindings_json),
            dataClasses: JSON.parse(binding.data_classes_json),
            policyHash: binding.policy_hash,
            snapshotHash: binding.snapshot_hash,
            deliveryTarget: JSON.parse(binding.delivery_target_json),
          }
        : null,
      links: links.map(l => ({
        id: l.id,
        linkKind: l.link_kind,
        conversationId: l.conversation_id,
        botId: l.bot_id,
        turnId: l.turn_id,
        parentRunId: l.parent_run_id,
        externalRef: l.external_ref,
        unlinkedAt: l.unlinked_at,
      })),
    }
  }

  function getRun(actorUid, runId) {
    return formatRun(getAuthorizedRunRow(actorUid, runId, 'run:read'))
  }

  function listRuns(actorUid, { includeArchived = false, state = null, projectId = null, limit = 50 } = {}) {
    const clauses = ['owner_id = ?']
    const args = [actorUid]
    if (!includeArchived) clauses.push('archived_at IS NULL')
    if (state) {
      clauses.push('state = ?')
      args.push(state)
    }
    if (projectId) {
      clauses.push('project_id = ?')
      args.push(projectId)
    }
    args.push(Math.min(Math.max(1, Number(limit) || 50), 200))
    return all(
      `SELECT * FROM dev_runs WHERE ${clauses.join(' AND ')} ORDER BY updated_at DESC, rowid DESC LIMIT ?`,
      ...args,
    ).map(formatRun)
  }

  return {
    migrateUp: opts => migrateUp(store, { now, ...opts }),
    migrateDown: opts => migrateDown(store, opts),
    ensureProject,
    createRun,
    addRevision,
    attachLink,
    archiveRun,
    getRun,
    listRuns,
    decoupleRepoJobs: () => tx(db, () => decoupleRepoJobsFromTurns(db)),
  }
}
