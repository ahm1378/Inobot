// Signed CI Webhook Verifier & SHA-Bound CI Status Poller (T045 · FR18, FR23 · A16, A17).
//
// Invariants (contracts/accounts-git.md §Git #8):
//   1. Verifies HMAC-SHA256 `X-Hub-Signature-256` against raw webhook payload bytes using
//      constant-time `timingSafeEqual`; forged or unsigned webhooks are rejected (401)!
//   2. Deduplicates by `(provider, delivery_id)` (`X-GitHub-Delivery`) so replayed webhooks
//      are idempotent no-ops.
//   3. Strictly binds CI check results to `(repo_full_name, head_sha)`!
//      - A green CI event for an OLDER `head_sha` NEVER marks the Run's current `expectedHeadSha` green!
//      - Cancelled, skipped, neutral, or incomplete workflows NEVER produce `overallStatus: 'passed'`!
//      - Out-of-order stale timestamps on the same check suite cannot regress a newer terminal status.

import { createHmac, timingSafeEqual } from 'node:crypto'
import { fail } from '../../store.mjs'
import { migrateUp } from '../runs/schema.mjs'

export function verifyGitHubWebhookSignature(rawBodyBuffer, signatureHeader, webhookSecret) {
  if (!webhookSecret || typeof signatureHeader !== 'string' || !signatureHeader.startsWith('sha256=')) {
    return false
  }
  const buf = Buffer.isBuffer(rawBodyBuffer)
    ? rawBodyBuffer
    : Buffer.from(String(rawBodyBuffer), 'utf8')
  const expectedHex = createHmac('sha256', webhookSecret).update(buf).digest('hex')
  const expectedBuf = Buffer.from(`sha256=${expectedHex}`, 'utf8')
  const providedBuf = Buffer.from(signatureHeader.trim(), 'utf8')
  if (expectedBuf.length !== providedBuf.length) return false
  return timingSafeEqual(expectedBuf, providedBuf)
}

function normalizeCheckState(status, conclusion) {
  const st = String(status || '').toLowerCase()
  const conc = String(conclusion || '').toLowerCase()
  if (st !== 'completed') return 'running'
  if (conc === 'success') return 'passed'
  if (conc === 'failure' || conc === 'timed_out' || conc === 'startup_failure' || conc === 'action_required') {
    return 'failed'
  }
  if (conc === 'cancelled') return 'cancelled'
  if (conc === 'skipped' || conc === 'neutral') return 'incomplete'
  return 'unknown'
}

export function createCiStatusTracker(store, { webhookSecret = '', eventEngine = null, now = Date.now } = {}) {
  const { db, get, all, run } = store
  migrateUp(store, { now })

  db.exec(`
    CREATE TABLE IF NOT EXISTS dev_ci_webhook_deliveries (
      provider TEXT NOT NULL,
      delivery_id TEXT NOT NULL,
      repo_full_name TEXT NOT NULL,
      head_sha TEXT NOT NULL,
      received_at INTEGER NOT NULL,
      PRIMARY KEY(provider, delivery_id)
    ) STRICT;

    CREATE TABLE IF NOT EXISTS dev_ci_checks (
      repo_full_name TEXT NOT NULL,
      head_sha TEXT NOT NULL,
      check_name TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('running','passed','failed','cancelled','incomplete','unknown')),
      conclusion TEXT NOT NULL DEFAULT '',
      details_url TEXT NOT NULL DEFAULT '',
      failure_log_excerpt TEXT NOT NULL DEFAULT '',
      event_timestamp INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY(repo_full_name, head_sha, check_name)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS dev_ci_by_sha ON dev_ci_checks(repo_full_name, head_sha);
  `)

  function normRepo(r) {
    return String(r || '').trim().toLowerCase()
  }

  function upsertCheckRecord({
    repoFullName,
    headSha,
    checkName,
    state,
    conclusion = '',
    detailsUrl = '',
    failureLogExcerpt = '',
    eventTimestamp = now(),
  }) {
    const repoKey = normRepo(repoFullName)
    const shaKey = String(headSha || '').trim().toLowerCase()
    if (!repoKey || !/^[0-9a-f]{40}$/.test(shaKey) || !checkName) {
      fail(400, 'اطلاعات وضعیت CI (مخزن، SHA چهل‌رقمی و نام Check) معتبر نیست.')
    }

    const existing = get(
      'SELECT * FROM dev_ci_checks WHERE repo_full_name = ? AND head_sha = ? AND check_name = ?',
      repoKey,
      shaKey,
      checkName,
    )
    // Out-of-order guard: older eventTimestamp cannot overwrite a newer recorded state!
    if (existing && Number(eventTimestamp) < existing.event_timestamp) {
      return { updated: false, reason: 'stale_out_of_order_event' }
    }
    // Terminal state cannot regress back to `running` on the exact same SHA unless explicitly re-run with a strictly newer timestamp:
    if (
      existing &&
      existing.state !== 'running' &&
      state === 'running' &&
      Number(eventTimestamp) <= existing.event_timestamp
    ) {
      return { updated: false, reason: 'duplicate_non_newer_running_event' }
    }

    run(
      `INSERT INTO dev_ci_checks(
         repo_full_name, head_sha, check_name, state, conclusion, details_url,
         failure_log_excerpt, event_timestamp, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(repo_full_name, head_sha, check_name) DO UPDATE SET
         state = excluded.state,
         conclusion = excluded.conclusion,
         details_url = excluded.details_url,
         failure_log_excerpt = CASE WHEN excluded.failure_log_excerpt != '' THEN excluded.failure_log_excerpt ELSE dev_ci_checks.failure_log_excerpt END,
         event_timestamp = excluded.event_timestamp,
         updated_at = excluded.updated_at`,
      repoKey,
      shaKey,
      checkName,
      state,
      conclusion,
      detailsUrl,
      String(failureLogExcerpt || '').slice(0, 4000),
      Number(eventTimestamp),
      now(),
    )
    return { updated: true }
  }

  function handleSignedGitHubWebhook({ rawBody, signatureHeader, deliveryId, secretOverride = null }) {
    const secret = secretOverride ?? webhookSecret
    if (!verifyGitHubWebhookSignature(rawBody, signatureHeader, secret)) {
      throw Object.assign(new Error('امضای وب‌هوک نامعتبر است.'), {
        status: 401,
        public: true,
        code: 'invalid_webhook_signature',
      })
    }
    if (!deliveryId || typeof deliveryId !== 'string') {
      fail(400, 'شناسهٔ تحویل وب‌هوک (X-GitHub-Delivery) الزامی است.')
    }

    const payload = JSON.parse(
      Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : String(rawBody),
    )
    const repoFullName = normRepo(payload?.repository?.full_name)
    const checkObj = payload?.check_run || payload?.workflow_run || payload?.check_suite
    const headSha = String(checkObj?.head_sha || '').toLowerCase()
    const checkName = String(checkObj?.name || payload?.workflow?.name || 'ci').trim()

    if (!repoFullName || !/^[0-9a-f]{40}$/.test(headSha)) {
      fail(400, 'وب‌هوک فاقد نام مخزن یا head_sha معتبر است.')
    }

    let duplicate = false
    db.exec('BEGIN IMMEDIATE')
    try {
      const seen = get(
        "SELECT 1 FROM dev_ci_webhook_deliveries WHERE provider = 'github' AND delivery_id = ?",
        deliveryId,
      )
      if (seen) {
        duplicate = true
        db.exec('COMMIT')
        return { accepted: true, duplicate: true, repoFullName, headSha }
      }

      run(
        "INSERT INTO dev_ci_webhook_deliveries(provider, delivery_id, repo_full_name, head_sha, received_at) VALUES ('github', ?, ?, ?, ?)",
        deliveryId,
        repoFullName,
        headSha,
        now(),
      )

      const state = normalizeCheckState(checkObj?.status, checkObj?.conclusion)
      const eventTs = checkObj?.completed_at
        ? Date.parse(checkObj.completed_at)
        : checkObj?.updated_at
          ? Date.parse(checkObj.updated_at)
          : now()

      upsertCheckRecord({
        repoFullName,
        headSha,
        checkName,
        state,
        conclusion: String(checkObj?.conclusion || ''),
        detailsUrl: String(checkObj?.html_url || checkObj?.details_url || ''),
        failureLogExcerpt: String(checkObj?.output?.summary || checkObj?.output?.text || ''),
        eventTimestamp: Number.isFinite(eventTs) ? eventTs : now(),
      })
      db.exec('COMMIT')
    } catch (err) {
      try {
        db.exec('ROLLBACK')
      } catch {}
      throw err
    }

    return {
      accepted: true,
      duplicate,
      repoFullName,
      headSha,
      summary: evaluateStatusForSha(repoFullName, headSha),
    }
  }

  async function pollFallbackStatus({ repoFullName, expectedHeadSha, fetchRemoteChecksFn }) {
    const checks = await fetchRemoteChecksFn({
      repoFullName: normRepo(repoFullName),
      headSha: expectedHeadSha.toLowerCase(),
    })
    for (const c of checks || []) {
      // Ignore any check record returned for a different SHA!
      if (String(c.headSha || expectedHeadSha).toLowerCase() !== expectedHeadSha.toLowerCase()) {
        continue
      }
      upsertCheckRecord({
        repoFullName,
        headSha: expectedHeadSha,
        checkName: c.name,
        state: normalizeCheckState(c.status, c.conclusion),
        conclusion: c.conclusion || '',
        detailsUrl: c.detailsUrl || '',
        failureLogExcerpt: c.logExcerpt || '',
        eventTimestamp: c.timestampMs || now(),
      })
    }
    return evaluateStatusForSha(repoFullName, expectedHeadSha)
  }

  function evaluateStatusForSha(repoFullName, expectedHeadSha) {
    const repoKey = normRepo(repoFullName)
    const shaKey = String(expectedHeadSha || '').trim().toLowerCase()
    const checks = all(
      'SELECT * FROM dev_ci_checks WHERE repo_full_name = ? AND head_sha = ? ORDER BY check_name ASC',
      repoKey,
      shaKey,
    )

    if (checks.length === 0) {
      return {
        repoFullName: repoKey,
        headSha: shaKey,
        overallStatus: 'pending_no_checks',
        mergeEligible: false,
        checks: [],
      }
    }

    const anyFailed = checks.some(c => c.state === 'failed')
    const anyRunning = checks.some(c => c.state === 'running')
    const anyCancelledOrIncomplete = checks.some(c =>
      ['cancelled', 'incomplete', 'unknown'].includes(c.state),
    )
    const allPassed = checks.every(c => c.state === 'passed')

    let overallStatus = 'unknown'
    if (anyFailed) overallStatus = 'failed'
    else if (anyRunning) overallStatus = 'running'
    else if (allPassed) overallStatus = 'passed'
    else if (anyCancelledOrIncomplete) overallStatus = 'incomplete_or_cancelled'

    return {
      repoFullName: repoKey,
      headSha: shaKey,
      overallStatus,
      // CRITICAL INVARIANT (T045): ONLY when all checks on the exact `expectedHeadSha` passed!
      mergeEligible: overallStatus === 'passed',
      checks: checks.map(c => ({
        name: c.check_name,
        state: c.state,
        conclusion: c.conclusion,
        detailsUrl: c.details_url,
        failureLogExcerpt: c.failure_log_excerpt,
        eventTimestamp: c.event_timestamp,
      })),
    }
  }

  return {
    verifyGitHubWebhookSignature,
    handleSignedGitHubWebhook,
    pollFallbackStatus,
    evaluateStatusForSha,
  }
}
