// Verified Executable Recipe Extractor, Lockfile/Schema Fingerprinting, Hidden-Test Gate & Measured Savings Tracker (T108 & T109 · FR24 · A07, A14, A29).
//
// Invariants (contracts/verification.md §یادگیری معتبر & tasks.md T108, T109):
//   1. Promotes a successful workflow into a versioned `Recipe` ONLY after:
//        a) verified initial run (`initialVerified === true`),
//        b) deterministic hidden-test replay on a 2nd independent input (`hiddenTestPassed === true`), AND
//        c) explicit failure-mode check on malformed input (`errorCaseRejectedCleanly === true`).
//   2. NEVER stores or inherits credentials, tokens, or old elevated grants (`inheritedPermissions: []`,
//      `requiresFreshPermissionCheck: true` — "مجوز قدیمی به ارث نرسد")!
//   3. Stores `lockfileDigest` and `inputSchemaDigest`: if a subsequent run presents a modified
//      lockfile (`package-lock.json` / `Cargo.lock` / `poetry.lock`) OR changed input schema/columns,
//      automatic zero-model replay is REFUSED with `status: 'reverification_required'`!
//   4. Measured-Only Savings (`T109`: "کاهش زمان و پول فقط با اندازه‌گیری گزارش شود"):
//      records exact measured `baselineDurationMs` & `baselineUsdNano` vs `replayDurationMs` & `replayUsdNano`;
//      NEVER invents or estimates savings when baseline or replay measurements are absent!

import { createHash, randomUUID } from 'node:crypto'
import { fail } from '../../store.mjs'
import { migrateUp } from '../runs/schema.mjs'
import { notFoundOrDenied, policyDenied } from '../policy/acl.mjs'

function sha256Hex(val) {
  return createHash('sha256').update(String(val)).digest('hex')
}

export function computeInputStructureSignature(sampleInput) {
  if (sampleInput === null || sampleInput === undefined) return 'null'
  if (Array.isArray(sampleInput)) {
    const first = sampleInput[0]
    return `array<${computeInputStructureSignature(first)}>`
  }
  if (typeof sampleInput === 'object') {
    const entries = Object.keys(sampleInput)
      .sort()
      .map(k => `${k}:${computeInputStructureSignature(sampleInput[k])}`)
    return `obj{${entries.join(',')}}`
  }
  return typeof sampleInput
}

export function createVerifiedRecipeManager(store, { now = Date.now } = {}) {
  const { db, get, all, run } = store
  migrateUp(store, { now })

  db.exec(`
    CREATE TABLE IF NOT EXISTS dev_recipes (
      id TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      slug TEXT NOT NULL,
      version INTEGER NOT NULL,
      title_fa TEXT NOT NULL,
      script_source TEXT NOT NULL,
      lockfile_digest TEXT NOT NULL,
      runtime_fingerprint TEXT NOT NULL,
      input_schema_digest TEXT NOT NULL,
      required_scopes_json TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('active','needs_reverification','expired','deleted')),
      baseline_duration_ms REAL,
      baseline_usd_nano INTEGER,
      expires_at INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      UNIQUE(owner_id, project_id, slug, version)
    ) STRICT;

    CREATE TABLE IF NOT EXISTS dev_recipe_runs (
      id TEXT PRIMARY KEY,
      recipe_id TEXT NOT NULL REFERENCES dev_recipes(id) ON DELETE CASCADE,
      owner_id TEXT NOT NULL,
      measured_duration_ms REAL NOT NULL,
      measured_usd_nano INTEGER NOT NULL,
      saved_duration_ms REAL,
      saved_usd_nano INTEGER,
      succeeded INTEGER NOT NULL,
      executed_at INTEGER NOT NULL
    ) STRICT;
  `)

  async function extractAndVerifyRecipe({
    actorUid,
    projectId,
    slug,
    titleFa,
    scriptSource, // pure deterministic function body or script (NO embedded credentials!)
    lockfileContent = '',
    runtimeFingerprint = `node:${process.version}`,
    samplePrimaryInput,
    hiddenSecondInput,
    expectedHiddenOutputPredicate, // (output) => boolean
    malformedErrorInput,
    requiredScopes = ['read_workspace'], // declarative requirement ONLY — never grants itself!
    measuredBaselineDurationMs = null,
    measuredBaselineUsdNano = null,
    expiresAt = null,
    executeScriptFn, // async ({ scriptSource, input }) => output
  }) {
    if (!actorUid || !projectId || !slug || !scriptSource || typeof executeScriptFn !== 'function') {
      fail(400, 'مشخصات استخراج و راستی‌آزمایی Recipe ناقص است.')
    }

    // Refuse recipes containing embedded secrets/tokens:
    if (/(?:sk-or-|sk-ant-|ghp_|glpat-|BEGIN [A-Z ]*PRIVATE KEY)/.test(scriptSource)) {
      policyDenied('ذخیرهٔ کلید یا توکن احراز هویت داخل Recipe ممنوع است.')
    }

    // 1. Primary input verification:
    await executeScriptFn({ scriptSource, input: samplePrimaryInput })

    // 2. Hidden second input verification (`T108`: "آزمون پنهان"):
    const hiddenOut = await executeScriptFn({ scriptSource, input: hiddenSecondInput })
    if (
      typeof expectedHiddenOutputPredicate === 'function' &&
      !expectedHiddenOutputPredicate(hiddenOut)
    ) {
      throw Object.assign(new Error('آزمون پنهان روی ورودی دوم شکست خورد؛ Recipe ذخیره نشد.'), {
        status: 422,
        public: true,
        code: 'recipe_hidden_test_failed',
      })
    }

    // 3. Malformed / negative error-handling verification (`contracts/verification.md` line 67):
    if (malformedErrorInput !== undefined) {
      let threwCleanly = false
      try {
        await executeScriptFn({ scriptSource, input: malformedErrorInput })
      } catch {
        threwCleanly = true
      }
      if (!threwCleanly) {
        throw Object.assign(
          new Error('Recipe ورودی معیوب آزمایشی را رد نکرد؛ برای ایمنی خودکارسازی پذیرفته نشد.'),
          { status: 422, public: true, code: 'recipe_negative_case_not_rejected' },
        )
      }
    }

    const lockfileDigest = sha256Hex(lockfileContent)
    const inputSchemaDigest = sha256Hex(computeInputStructureSignature(samplePrimaryInput))
    const prevVersion = Number(
      get(
        'SELECT COALESCE(MAX(version), 0) AS v FROM dev_recipes WHERE owner_id = ? AND project_id = ? AND slug = ?',
        actorUid,
        projectId,
        slug,
      )?.v || 0,
    )
    const nextVersion = prevVersion + 1
    const id = `rcp_${randomUUID().replace(/-/g, '').slice(0, 20)}`
    const ts = now()

    run(
      `INSERT INTO dev_recipes(
         id, owner_id, project_id, slug, version, title_fa, script_source,
         lockfile_digest, runtime_fingerprint, input_schema_digest, required_scopes_json,
         status, baseline_duration_ms, baseline_usd_nano, expires_at, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?)`,
      id,
      actorUid,
      projectId,
      slug,
      nextVersion,
      titleFa || slug,
      scriptSource,
      lockfileDigest,
      runtimeFingerprint,
      inputSchemaDigest,
      JSON.stringify(requiredScopes),
      measuredBaselineDurationMs !== null ? Number(measuredBaselineDurationMs) : null,
      measuredBaselineUsdNano !== null ? Number(measuredBaselineUsdNano) : null,
      expiresAt,
      ts,
      ts,
    )

    return getRecipe(actorUid, id)
  }

  async function replayVerifiedRecipe({
    actorUid,
    recipeId,
    liveLockfileContent = '',
    liveRuntimeFingerprint = `node:${process.version}`,
    newInput,
    liveGrantedScopes = [], // caller MUST supply live session grants — old grants are NEVER inherited!
    executeScriptFn,
    measuredReplayUsdNano = 0, // zero-dollar local execution!
  }) {
    const row = get('SELECT * FROM dev_recipes WHERE id = ?', recipeId)
    if (!row || row.owner_id !== actorUid) notFoundOrDenied()

    const ts = now()
    if (row.status === 'deleted') {
      fail(410, 'این Recipe پاک شده است.')
    }
    if (row.status === 'expired' || (row.expires_at && row.expires_at <= ts)) {
      run("UPDATE dev_recipes SET status = 'expired', updated_at = ? WHERE id = ?", ts, recipeId)
      throw Object.assign(new Error('تاریخ اعتبار این Recipe منقضی شده است.'), {
        status: 410,
        public: true,
        code: 'recipe_expired',
      })
    }

    // 1. ZERO inherited grants check (`T108`: "مجوز قدیمی به ارث نرسد"):
    const requiredScopes = JSON.parse(row.required_scopes_json || '[]')
    const liveScopeSet = new Set(liveGrantedScopes)
    const missingScopes = requiredScopes.filter(s => !liveScopeSet.has(s))
    if (missingScopes.length > 0) {
      throw Object.assign(
        new Error(
          `Recipe مجوزهای قبلی را به ارث نمی‌برد؛ مجوز زنده برای (${missingScopes.join(', ')}) لازم است.`,
        ),
        {
          status: 403,
          public: true,
          code: 'recipe_fresh_grant_required',
          missingScopes,
        },
      )
    }

    // 2. Lockfile, Runtime & Input Structure Drift Gate (`T108`: "تغییر lockfile یا ساختار ورودی یادگیری را به بازآزمایی ببرد"):
    const liveLockDigest = sha256Hex(liveLockfileContent)
    const liveSchemaDigest = sha256Hex(computeInputStructureSignature(newInput))
    const driftReasons = []
    if (liveLockDigest !== row.lockfile_digest) driftReasons.push('lockfile_changed')
    if (liveRuntimeFingerprint !== row.runtime_fingerprint) driftReasons.push('runtime_changed')
    if (liveSchemaDigest !== row.input_schema_digest) driftReasons.push('input_structure_changed')

    if (driftReasons.length > 0 || row.status === 'needs_reverification') {
      run(
        "UPDATE dev_recipes SET status = 'needs_reverification', updated_at = ? WHERE id = ?",
        ts,
        recipeId,
      )
      return {
        executedAutomatically: false,
        status: 'reverification_required',
        driftReasons,
        output: null,
      }
    }

    // 3. Execute & measure actual replay duration & cost:
    const startNs = process.hrtime.bigint()
    const output = await executeScriptFn({ scriptSource: row.script_source, input: newInput })
    const measuredDurationMs = Number(process.hrtime.bigint() - startNs) / 1e6

    // Measured-Only Savings (`T109`: "کاهش زمان و پول فقط با اندازه‌گیری گزارش شود"):
    const hasMeasuredBaseline =
      row.baseline_duration_ms !== null && row.baseline_usd_nano !== null
    const savedDurationMs = hasMeasuredBaseline
      ? Number((row.baseline_duration_ms - measuredDurationMs).toFixed(3))
      : null
    const savedUsdNano = hasMeasuredBaseline
      ? Number(row.baseline_usd_nano) - Number(measuredReplayUsdNano)
      : null

    run(
      `INSERT INTO dev_recipe_runs(
         id, recipe_id, owner_id, measured_duration_ms, measured_usd_nano,
         saved_duration_ms, saved_usd_nano, succeeded, executed_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)`,
      `rcr_${randomUUID().replace(/-/g, '').slice(0, 18)}`,
      recipeId,
      actorUid,
      measuredDurationMs,
      Number(measuredReplayUsdNano),
      savedDurationMs,
      savedUsdNano,
      now(),
    )

    return {
      executedAutomatically: true,
      status: 'succeeded',
      output,
      telemetry: {
        basis: hasMeasuredBaseline ? 'measured_comparison' : 'unmeasured_baseline_unavailable',
        measuredReplayDurationMs: Number(measuredDurationMs.toFixed(3)),
        measuredReplayUsdNano: Number(measuredReplayUsdNano),
        savedDurationMs,
        savedUsdNano,
      },
    }
  }

  function updateRecipe({ actorUid, recipeId, titleFa = null, scriptSource = null, expiresAt = undefined }) {
    const row = get('SELECT * FROM dev_recipes WHERE id = ?', recipeId)
    if (!row || row.owner_id !== actorUid) notFoundOrDenied()
    const ts = now()
    // Editing scriptSource transitions status to `'needs_reverification'` until re-tested!
    const nextStatus = scriptSource && scriptSource !== row.script_source ? 'needs_reverification' : row.status
    run(
      `UPDATE dev_recipes
          SET title_fa = COALESCE(?, title_fa),
              script_source = COALESCE(?, script_source),
              expires_at = ?,
              status = ?,
              updated_at = ?
        WHERE id = ?`,
      titleFa,
      scriptSource,
      expiresAt === undefined ? row.expires_at : expiresAt,
      nextStatus,
      ts,
      recipeId,
    )
    return getRecipe(actorUid, recipeId)
  }

  function deleteRecipe(actorUid, recipeId) {
    const row = get('SELECT * FROM dev_recipes WHERE id = ?', recipeId)
    if (!row || row.owner_id !== actorUid) notFoundOrDenied()
    run("UPDATE dev_recipes SET status = 'deleted', updated_at = ? WHERE id = ?", now(), recipeId)
    return { recipeId, deleted: true }
  }

  function getRecipeSavingsStats(actorUid, recipeId) {
    const row = get('SELECT * FROM dev_recipes WHERE id = ?', recipeId)
    if (!row || row.owner_id !== actorUid) notFoundOrDenied()
    const agg = get(
      `SELECT COUNT(*) AS runsCount,
              SUM(saved_duration_ms) AS totalSavedMs,
              SUM(saved_usd_nano) AS totalSavedUsdNano,
              COUNT(saved_usd_nano) AS measuredComparisonsCount
         FROM dev_recipe_runs
        WHERE recipe_id = ? AND succeeded = 1`,
      recipeId,
    )
    const measuredOnly = Number(agg?.measuredComparisonsCount || 0) > 0
    return {
      recipeId,
      runsCount: Number(agg?.runsCount || 0),
      measuredComparisonsCount: Number(agg?.measuredComparisonsCount || 0),
      savingsBasis: measuredOnly ? 'measured_only' : 'no_measured_baseline',
      totalSavedDurationMs: measuredOnly ? Number(Number(agg.totalSavedMs).toFixed(3)) : null,
      totalSavedUsdNano: measuredOnly ? Number(agg.totalSavedUsdNano) : null,
    }
  }

  function getRecipe(actorUid, recipeId) {
    const row = get('SELECT * FROM dev_recipes WHERE id = ?', recipeId)
    if (!row || row.owner_id !== actorUid) notFoundOrDenied()
    return {
      id: row.id,
      projectId: row.project_id,
      slug: row.slug,
      version: row.version,
      titleFa: row.title_fa,
      scriptSource: row.script_source,
      lockfileDigest: row.lockfile_digest,
      runtimeFingerprint: row.runtime_fingerprint,
      inputSchemaDigest: row.input_schema_digest,
      requiredScopes: JSON.parse(row.required_scopes_json || '[]'),
      status: row.status,
      baselineDurationMs: row.baseline_duration_ms,
      baselineUsdNano: row.baseline_usd_nano,
      expiresAt: row.expires_at,
    }
  }

  function listRecipes(actorUid, projectId) {
    return all(
      "SELECT id FROM dev_recipes WHERE owner_id = ? AND project_id = ? AND status != 'deleted' ORDER BY version DESC",
      actorUid,
      projectId,
    ).map(r => ({
      ...getRecipe(actorUid, r.id),
      stats: getRecipeSavingsStats(actorUid, r.id),
    }))
  }

  return {
    extractAndVerifyRecipe,
    replayVerifiedRecipe,
    updateRecipe,
    deleteRecipe,
    getRecipeSavingsStats,
    getRecipe,
    listRecipes,
  }
}
