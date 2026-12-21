// IDE Deep-Link, Local Checkout Recipe, Line-by-Line Review Cursor & Mobile <-> Desktop Single-Controller Continuity (T112 · FR13, FR22 · A08, A24).
//
// Invariants (tasks.md T112):
//   1. Generates IDE launch descriptors (`vscode`, `cursor`, `jetbrains`) and exact local checkout commands
//      pinned to `(runId, commitSha, filePath, lineNumber)` — returning from Mobile to Desktop resumes on
//      the EXACT same `runId`, `commitSha`, file, line, and scroll cursor!
//   2. Single Active Live Controller ("کنترل هم‌زمان رخ ندهد"):
//      At most ONE surface (`'mobile'`, `'desktop_web'`, `'ide'`) holds active write/steer control on a Run
//      at a given `controllerEpoch`. Concurrent mutating commands from a second surface fail closed with
//      `409 concurrent_controller_conflict` until explicit `handoffControl` transfers the lease!

import { randomUUID } from 'node:crypto'
import { fail } from '../../store.mjs'
import { migrateUp } from '../runs/schema.mjs'
import { notFoundOrDenied } from '../policy/acl.mjs'

const VALID_SURFACES = new Set(['mobile', 'desktop_web', 'ide'])

export function buildIdeAndCheckoutDescriptors({
  ideKind = 'vscode', // 'vscode' | 'cursor' | 'jetbrains'
  localWorkspacePath,
  remoteUrl = '',
  runId,
  pinnedCommitSha,
  candidateBranch = '',
  focusFile = '',
  focusLine = 1,
}) {
  const cleanPath = String(localWorkspacePath || '/workspace/project').replace(/\/+$/, '')
  const fileTarget = focusFile ? `${cleanPath}/${focusFile}:${Math.max(1, Number(focusLine) || 1)}:1` : cleanPath

  let ideDeepLink
  if (ideKind === 'cursor') {
    ideDeepLink = `cursor://file${fileTarget.startsWith('/') ? '' : '/'}${fileTarget}`
  } else if (ideKind === 'jetbrains') {
    ideDeepLink = `jetbrains://idea/navigate/reference?project=${encodeURIComponent(cleanPath)}&path=${encodeURIComponent(focusFile || '')}:${focusLine}`
  } else {
    ideDeepLink = `vscode://file${fileTarget.startsWith('/') ? '' : '/'}${fileTarget}`
  }

  const branchName = candidateBranch || `hamrah/${String(runId).slice(-10)}`
  const checkoutCommands = remoteUrl
    ? [
        `git fetch ${remoteUrl} ${pinnedCommitSha}`,
        `git checkout -B ${branchName} ${pinnedCommitSha}`,
      ]
    : [`git checkout --detach ${pinnedCommitSha}`]

  return {
    ideKind,
    ideDeepLink,
    pinnedCommitSha,
    branchName,
    checkoutCommands,
    focus: { file: focusFile || null, line: Number(focusLine) || 1 },
  }
}

export function createContinuityAndControllerBridge(store, { now = Date.now } = {}) {
  const { db, get, all, run } = store
  migrateUp(store, { now })

  db.exec(`
    CREATE TABLE IF NOT EXISTS dev_run_continuity (
      run_id TEXT PRIMARY KEY REFERENCES dev_runs(id) ON DELETE CASCADE,
      owner_id TEXT NOT NULL,
      pinned_commit_sha TEXT NOT NULL,
      active_surface TEXT NOT NULL CHECK(active_surface IN ('mobile','desktop_web','ide')),
      active_session_id TEXT NOT NULL,
      controller_epoch INTEGER NOT NULL DEFAULT 1,
      focus_file TEXT NOT NULL DEFAULT '',
      focus_line INTEGER NOT NULL DEFAULT 1,
      scroll_offset INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL
    ) STRICT;

    CREATE TABLE IF NOT EXISTS dev_line_review_notes (
      id TEXT PRIMARY KEY,
      run_id TEXT NOT NULL REFERENCES dev_runs(id) ON DELETE CASCADE,
      owner_id TEXT NOT NULL,
      commit_sha TEXT NOT NULL,
      file_path TEXT NOT NULL,
      line_number INTEGER NOT NULL,
      note_text TEXT NOT NULL,
      surface TEXT NOT NULL,
      created_at INTEGER NOT NULL
    ) STRICT;
  `)

  function acquireOrInitControl({
    actorUid,
    runId,
    pinnedCommitSha,
    surface = 'mobile',
    sessionId,
    focusFile = '',
    focusLine = 1,
    scrollOffset = 0,
  }) {
    if (!VALID_SURFACES.has(surface)) fail(422, `سطح کنترل معتبر نیست: ${surface}`)
    if (!sessionId) fail(400, 'شناسهٔ نشست کنترل‌کننده الزامی است.')
    const runRow = get('SELECT * FROM dev_runs WHERE id = ?', runId)
    if (!runRow || runRow.owner_id !== actorUid) notFoundOrDenied()

    const existing = get('SELECT * FROM dev_run_continuity WHERE run_id = ?', runId)
    const ts = now()

    if (!existing) {
      run(
        `INSERT INTO dev_run_continuity(
           run_id, owner_id, pinned_commit_sha, active_surface, active_session_id,
           controller_epoch, focus_file, focus_line, scroll_offset, updated_at
         ) VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?)`,
        runId,
        actorUid,
        pinnedCommitSha,
        surface,
        sessionId,
        focusFile,
        focusLine,
        scrollOffset,
        ts,
      )
      return getContinuityState(actorUid, runId)
    }

    if (existing.active_session_id !== sessionId) {
      throw Object.assign(
        new Error(
          `کنترل زندهٔ این اجرا هم‌اکنون در اختیار (${existing.active_surface}:${existing.active_session_id}) است؛ کنترل هم‌زمان مجاز نیست.`,
        ),
        {
          status: 409,
          public: true,
          code: 'concurrent_controller_conflict',
          activeSurface: existing.active_surface,
          controllerEpoch: existing.controller_epoch,
        },
      )
    }

    return getContinuityState(actorUid, runId)
  }

  function handoffControl({
    actorUid,
    runId,
    fromSessionId,
    toSurface, // 'desktop_web' | 'ide' | 'mobile'
    toSessionId,
    focusFile = null,
    focusLine = null,
    scrollOffset = null,
  }) {
    if (!VALID_SURFACES.has(toSurface)) fail(422, `مقصد تحویل کنترل معتبر نیست: ${toSurface}`)
    const row = get('SELECT * FROM dev_run_continuity WHERE run_id = ?', runId)
    if (!row || row.owner_id !== actorUid) notFoundOrDenied()
    if (row.active_session_id !== fromSessionId) {
      throw Object.assign(new Error('فقط کنترل‌کنندهٔ فعال فعلی می‌تواند کنترل زنده را واگذار کند.'), {
        status: 409,
        public: true,
        code: 'not_active_controller',
      })
    }

    const nextEpoch = row.controller_epoch + 1
    const ts = now()
    run(
      `UPDATE dev_run_continuity
          SET active_surface = ?,
              active_session_id = ?,
              controller_epoch = ?,
              focus_file = COALESCE(?, focus_file),
              focus_line = COALESCE(?, focus_line),
              scroll_offset = COALESCE(?, scroll_offset),
              updated_at = ?
        WHERE run_id = ?`,
      toSurface,
      toSessionId,
      nextEpoch,
      focusFile,
      focusLine,
      scrollOffset,
      ts,
      runId,
    )
    return getContinuityState(actorUid, runId)
  }

  function executeControlledAction({
    actorUid,
    runId,
    sessionId,
    expectedEpoch,
    focusFile = null,
    focusLine = null,
    scrollOffset = null,
  }) {
    const row = get('SELECT * FROM dev_run_continuity WHERE run_id = ?', runId)
    if (!row || row.owner_id !== actorUid) notFoundOrDenied()
    if (row.active_session_id !== sessionId || row.controller_epoch !== Number(expectedEpoch)) {
      throw Object.assign(
        new Error('نشست یا Epoch کنترل شما قدیمی است و برای جلوگیری از تداخل هم‌زمان رد شد.'),
        {
          status: 409,
          public: true,
          code: 'concurrent_controller_conflict',
          currentEpoch: row.controller_epoch,
          activeSurface: row.active_surface,
        },
      )
    }

    run(
      `UPDATE dev_run_continuity
          SET focus_file = COALESCE(?, focus_file),
              focus_line = COALESCE(?, focus_line),
              scroll_offset = COALESCE(?, scroll_offset),
              updated_at = ?
        WHERE run_id = ?`,
      focusFile,
      focusLine,
      scrollOffset,
      now(),
      runId,
    )
    return getContinuityState(actorUid, runId)
  }

  function addLineReviewNote({
    actorUid,
    runId,
    sessionId,
    expectedEpoch,
    filePath,
    lineNumber,
    noteText,
  }) {
    const state = executeControlledAction({
      actorUid,
      runId,
      sessionId,
      expectedEpoch,
      focusFile: filePath,
      focusLine: lineNumber,
    })
    const id = `lrn_${randomUUID().replace(/-/g, '').slice(0, 18)}`
    run(
      `INSERT INTO dev_line_review_notes(id, run_id, owner_id, commit_sha, file_path, line_number, note_text, surface, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      runId,
      actorUid,
      state.pinnedCommitSha,
      filePath,
      Number(lineNumber),
      String(noteText),
      state.activeSurface,
      now(),
    )
    return {
      noteId: id,
      runId,
      commitSha: state.pinnedCommitSha,
      filePath,
      lineNumber: Number(lineNumber),
      noteText,
    }
  }

  function getContinuityState(actorUid, runId) {
    const row = get('SELECT * FROM dev_run_continuity WHERE run_id = ?', runId)
    if (!row || row.owner_id !== actorUid) notFoundOrDenied()
    const notes = all(
      'SELECT id, commit_sha AS commitSha, file_path AS filePath, line_number AS lineNumber, note_text AS noteText, surface FROM dev_line_review_notes WHERE run_id = ? ORDER BY created_at ASC',
      runId,
    )
    return {
      runId: row.run_id,
      pinnedCommitSha: row.pinned_commit_sha,
      activeSurface: row.active_surface,
      activeSessionId: row.active_session_id,
      controllerEpoch: row.controller_epoch,
      focusFile: row.focus_file,
      focusLine: row.focus_line,
      scrollOffset: row.scroll_offset,
      lineNotes: notes,
    }
  }

  return {
    acquireOrInitControl,
    handoffControl,
    executeControlledAction,
    addLineReviewNote,
    getContinuityState,
  }
}
