// Multi-Project Side-Question & Scoped Subtask Mobile Controller (T050 · FR20, FR21, FR22 · A08, A18).
//
// Enables natural mobile commands while multiple projects and subtasks are simultaneously active:
//   - «پرداخت چی شد» -> Zero-cost ($0) status report ONLY for the `پرداخت` (`payments`) project/run,
//     without pausing, mutating, or charging any active project!
//   - «فعلاً migration رو نگه دار» -> Pauses ONLY the `migration` subtask inside its parent Run
//     (and invalidates ONLY that subtask's active step lease!) while sibling subtasks (`api`, `tests`)
//     and all other projects continue running undisturbed!

import { randomUUID } from 'node:crypto'
import { fail } from '../../store.mjs'
import { migrateUp } from './schema.mjs'
import { notFoundOrDenied } from '../policy/acl.mjs'

const SUBTASK_HOLD_RE =
  /(?:فعلاً\s+)?(.+?)\s+(?:رو|را)\s+(?:نگه\s*دار|متوقف\s*کن|پاز\s*کن)|^(?:pause|hold)\s+(.+?)(?:\s+for\s+now)?$/i

const SUBTASK_RESUME_RE =
  /(.+?)\s+(?:رو|را)\s+(?:ادامه\s*بده|آزاد\s*کن)|^(?:resume|unpause)\s+(.+)$/i

const SCOPED_STATUS_RE =
  /^(.+?)\s+(?:چی\s*شد|در\s*چه\s*حالیه|وضعیتش\s*چیه|کجا\s*رسید)[؟?!.]*$|^what(?:'s|\s+is)\s+the\s+status\s+of\s+(.+?)[?!.]*$/i

export function createSubtaskController(
  store,
  { runStore, scheduler = null, eventEngine = null, now = Date.now } = {},
) {
  const { db, get, all, run } = store
  migrateUp(store, { now })

  db.exec(`
    CREATE TABLE IF NOT EXISTS dev_subtasks (
      id TEXT PRIMARY KEY,
      run_id TEXT NOT NULL REFERENCES dev_runs(id) ON DELETE CASCADE,
      owner_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      title TEXT NOT NULL,
      aliases_json TEXT NOT NULL DEFAULT '[]',
      state TEXT NOT NULL CHECK(state IN ('queued','running','paused','completed','cancelled','failed')),
      step_id TEXT,
      order_index INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS dev_subtasks_run ON dev_subtasks(run_id, order_index ASC);
  `)

  function createSubtask({
    actorUid,
    runId,
    title,
    aliases = [],
    state = 'queued',
    stepId = null,
    orderIndex = 0,
  }) {
    const runObj = runStore.getRun(actorUid, runId)
    const id = `sub_${randomUUID().replace(/-/g, '')}`
    const ts = now()
    run(
      `INSERT INTO dev_subtasks(
         id, run_id, owner_id, project_id, title, aliases_json, state, step_id, order_index, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      runId,
      runObj.ownerId,
      runObj.projectId,
      String(title).trim(),
      JSON.stringify(aliases),
      state,
      stepId,
      orderIndex,
      ts,
      ts,
    )
    return formatSubtask(get('SELECT * FROM dev_subtasks WHERE id = ?', id))
  }

  function listSubtasks(actorUid, runId) {
    const runObj = runStore.getRun(actorUid, runId)
    return all(
      'SELECT * FROM dev_subtasks WHERE run_id = ? AND owner_id = ? ORDER BY order_index ASC, created_at ASC',
      runObj.id,
      runObj.ownerId,
    ).map(formatSubtask)
  }

  function setSubtaskState(actorUid, subtaskId, nextState, reason = '') {
    const row = get('SELECT * FROM dev_subtasks WHERE id = ?', subtaskId)
    if (!row || row.owner_id !== actorUid) notFoundOrDenied()
    const ts = now()

    db.exec('BEGIN IMMEDIATE')
    try {
      run(
        'UPDATE dev_subtasks SET state = ?, updated_at = ? WHERE id = ?',
        nextState,
        ts,
        subtaskId,
      )
      // Fence ONLY this subtask's step in `dev_steps` without touching sibling steps of the same Run!
      if (nextState === 'paused' && row.step_id) {
        run(
          `UPDATE dev_steps
              SET status = 'cancelled', epoch = epoch + 1, lease_owner = NULL, lease_until = NULL, updated_at = ?
            WHERE id = ? AND status IN ('queued','leased')`,
          ts,
          row.step_id,
        )
      }
      db.exec('COMMIT')
    } catch (err) {
      try {
        db.exec('ROLLBACK')
      } catch {}
      throw err
    }

    eventEngine?.appendSystemEvent({
      ownerId: actorUid,
      runId: row.run_id,
      actor: actorUid,
      kind: 'instruction.applied',
      body: {
        scope: 'subtask',
        subtaskId,
        subtaskTitle: row.title,
        state: nextState,
        reason,
      },
    })

    return formatSubtask(get('SELECT * FROM dev_subtasks WHERE id = ?', subtaskId))
  }

  function matchToken(targetLower, name, aliasesJson = '[]') {
    const cleanTarget = targetLower.trim()
    if (!cleanTarget) return false
    if (String(name).toLowerCase().includes(cleanTarget) || cleanTarget.includes(String(name).toLowerCase())) {
      return true
    }
    try {
      const aliases = JSON.parse(aliasesJson || '[]')
      return aliases.some(a => {
        const al = String(a).toLowerCase()
        return al.includes(cleanTarget) || cleanTarget.includes(al)
      })
    } catch {
      return false
    }
  }

  // Handles mobile chat messages while multiple projects/subtasks are active:
  function handleMobileMultiProjectMessage(actorUid, rawText) {
    const text = String(rawText || '').trim()
    if (!text) fail(400, 'پیام خالی است.')

    // 1. Check scoped side-question: «پرداخت چی شد»
    const statusMatch = SCOPED_STATUS_RE.exec(text)
    if (statusMatch) {
      const needle = (statusMatch[1] || statusMatch[2] || '').trim().toLowerCase()
      const projects = all(
        'SELECT * FROM dev_projects WHERE owner_id = ? AND deleted_at IS NULL',
        actorUid,
      ).filter(p => matchToken(needle, p.name, p.aliases_json))

      if (projects.length === 1) {
        const proj = projects[0]
        const latestRunRow = get(
          'SELECT id FROM dev_runs WHERE project_id = ? AND owner_id = ? ORDER BY updated_at DESC LIMIT 1',
          proj.id,
          actorUid,
        )
        const targetRun = latestRunRow ? runStore.getRun(actorUid, latestRunRow.id) : null
        const subs = targetRun ? listSubtasks(actorUid, targetRun.id) : []
        return {
          handled: true,
          action: 'scoped_status_report',
          zeroCost: true,
          mutatedRunsCount: 0,
          project: { id: proj.id, name: proj.name },
          run: targetRun,
          subtasks: subs,
          messageFa: targetRun
            ? `پروژهٔ «${proj.name}» در وضعیت «${targetRun.state}» (مرحله: ${targetRun.phase}، نسخهٔ ${targetRun.currentRevision}) قرار دارد.`
            : `برای پروژهٔ «${proj.name}» هنوز اجرای فعالی ثبت نشده است.`,
        }
      }
      if (projects.length > 1) {
        return {
          handled: true,
          action: 'ambiguous_target',
          zeroCost: true,
          mutatedRunsCount: 0,
          questionFa: 'منظورت کدام پروژه است؟',
          options: projects.map(p => ({ projectId: p.id, name: p.name })),
        }
      }
    }

    // 2. Check scoped subtask pause: «فعلاً migration رو نگه دار»
    const holdMatch = SUBTASK_HOLD_RE.exec(text)
    if (holdMatch) {
      const needle = (holdMatch[1] || holdMatch[2] || '').trim().toLowerCase()
      const activeSubs = all(
        "SELECT * FROM dev_subtasks WHERE owner_id = ? AND state IN ('queued','running')",
        actorUid,
      ).filter(s => matchToken(needle, s.title, s.aliases_json))

      if (activeSubs.length === 1) {
        const updated = setSubtaskState(actorUid, activeSubs[0].id, 'paused', text)
        return {
          handled: true,
          action: 'subtask_paused',
          subtask: updated,
          parentRunUnchanged: true,
          messageFa: `فقط زیرکار «${updated.title}» متوقف شد؛ سایر زیرکارها و پروژه‌های فعال بدون وقفه ادامه دارند.`,
        }
      }
      if (activeSubs.length > 1) {
        return {
          handled: true,
          action: 'ambiguous_subtask',
          questionFa: 'چند زیرکار همنام در حال اجراست؛ کدام‌یک متوقف شود؟',
          options: activeSubs.map(s => ({ subtaskId: s.id, runId: s.run_id, title: s.title })),
        }
      }
    }

    // 3. Check scoped subtask resume: «migration رو ادامه بده»
    const resumeMatch = SUBTASK_RESUME_RE.exec(text)
    if (resumeMatch) {
      const needle = (resumeMatch[1] || resumeMatch[2] || '').trim().toLowerCase()
      const pausedSubs = all(
        "SELECT * FROM dev_subtasks WHERE owner_id = ? AND state = 'paused'",
        actorUid,
      ).filter(s => matchToken(needle, s.title, s.aliases_json))

      if (pausedSubs.length === 1) {
        const updated = setSubtaskState(actorUid, pausedSubs[0].id, 'queued', text)
        return {
          handled: true,
          action: 'subtask_resumed',
          subtask: updated,
          messageFa: `زیرکار «${updated.title}» دوباره در صف اجرا قرار گرفت.`,
        }
      }
    }

    return { handled: false }
  }

  function formatSubtask(row) {
    return {
      id: row.id,
      runId: row.run_id,
      ownerId: row.owner_id,
      projectId: row.project_id,
      title: row.title,
      aliases: JSON.parse(row.aliases_json || '[]'),
      state: row.state,
      stepId: row.step_id,
      orderIndex: row.order_index,
      updatedAt: row.updated_at,
    }
  }

  return {
    createSubtask,
    listSubtasks,
    setSubtaskState,
    handleMobileMultiProjectMessage,
  }
}
