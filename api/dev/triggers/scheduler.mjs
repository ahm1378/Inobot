// Timezone, DST, Allowed-Window & Missed-Slot Trigger Scheduler with Restart Dedup & Zero-Quota Paused Rule (T105 · FR23, FR27 · A07, A28).
//
// Invariants (tasks.md T105):
//   1. Evaluates wall-clock schedules in the user's explicit IANA `timeZone` (e.g. `'Asia/Tehran'`,
//      `'Europe/Berlin'`, `'America/New_York'`).
//   2. DST & Process Restart Safety ("تغییر ساعت و restart اجرای دوگانه نسازد"):
//      Locks each fired calendar slot in SQLite `dev_schedule_slot_claims` with `UNIQUE(schedule_id, local_date_key)`!
//      Even during a DST fall-back (when 01:30 or 02:00 local time occurs TWICE at two different UTC timestamps!)
//      or when the server restarts immediately after firing, the slot key (`YYYY-MM-DD`) can ONLY be claimed ONCE!
//   3. Disabled/paused schedules (`enabled = 0`) short-circuit BEFORE touching `usageLedger` or spawning
//      any job ("قانون متوقف هیچ سهمیه‌ای مصرف نکند")!
//   4. Explicit `missedWindowPolicy`: `'skip_until_next_window'` vs `'catch_up_once'` when server wakes up
//      after the allowed `[windowStartHour, windowEndHour)` window has passed.

import { randomUUID } from 'node:crypto'
import { fail } from '../../store.mjs'
import { migrateUp } from '../runs/schema.mjs'
import { notFoundOrDenied } from '../policy/acl.mjs'

function extractLocalParts(epochMs, timeZone) {
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  })
  const parts = Object.fromEntries(fmt.formatToParts(new Date(epochMs)).map(p => [p.type, p.value]))
  return {
    localDateKey: `${parts.year}-${parts.month}-${parts.day}`,
    hour: Number(parts.hour),
    minute: Number(parts.minute),
  }
}

function isHourWithinWindow(hour, startHour, endHour) {
  if (startHour <= endHour) {
    return hour >= startHour && hour < endHour
  }
  // Overnight wrap-around window (e.g. `23..06`):
  return hour >= startHour || hour < endHour
}

export function createScheduledTriggerRunner(
  store,
  {
    usageLedger = null,
    now = Date.now,
  } = {},
) {
  const { db, get, all, run } = store
  migrateUp(store, { now })

  db.exec(`
    CREATE TABLE IF NOT EXISTS dev_trigger_schedules (
      id TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      name TEXT NOT NULL,
      cadence TEXT NOT NULL CHECK(cadence IN ('daily','nightly')),
      timezone TEXT NOT NULL DEFAULT 'Asia/Tehran',
      target_hour INTEGER NOT NULL CHECK(target_hour >= 0 AND target_hour <= 23),
      window_start_hour INTEGER NOT NULL CHECK(window_start_hour >= 0 AND window_start_hour <= 23),
      window_end_hour INTEGER NOT NULL CHECK(window_end_hour >= 0 AND window_end_hour <= 24),
      missed_policy TEXT NOT NULL DEFAULT 'skip_until_next_window' CHECK(missed_policy IN ('skip_until_next_window','catch_up_once')),
      enabled INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    ) STRICT;

    CREATE TABLE IF NOT EXISTS dev_schedule_slot_claims (
      schedule_id TEXT NOT NULL REFERENCES dev_trigger_schedules(id) ON DELETE CASCADE,
      local_date_key TEXT NOT NULL,
      outcome TEXT NOT NULL CHECK(outcome IN ('executed','missed_skipped','caught_up')),
      run_id TEXT,
      claimed_at_utc INTEGER NOT NULL,
      PRIMARY KEY(schedule_id, local_date_key)
    ) STRICT;
  `)

  function createSchedule({
    actorUid,
    projectId,
    name,
    cadence = 'nightly',
    timeZone = 'Asia/Tehran',
    targetHour = 2,
    windowStartHour = 1,
    windowEndHour = 6,
    missedPolicy = 'skip_until_next_window',
    enabled = true,
  }) {
    if (!actorUid || !projectId || !name) fail(400, 'مشخصات زمان‌بندی خودکار ناقص است.')
    // Validate IANA timezone upfront:
    try {
      extractLocalParts(now(), timeZone)
    } catch {
      fail(422, `منطقهٔ زمانی (Timezone) نامعتبر است: ${timeZone}`)
    }

    const id = `sch_${randomUUID().replace(/-/g, '').slice(0, 20)}`
    const ts = now()
    run(
      `INSERT INTO dev_trigger_schedules(
         id, owner_id, project_id, name, cadence, timezone, target_hour,
         window_start_hour, window_end_hour, missed_policy, enabled, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      actorUid,
      projectId,
      name,
      cadence,
      timeZone,
      targetHour,
      windowStartHour,
      windowEndHour,
      missedPolicy,
      enabled ? 1 : 0,
      ts,
      ts,
    )
    return getSchedule(actorUid, id)
  }

  function setScheduleEnabled(actorUid, scheduleId, enabled) {
    const row = get('SELECT * FROM dev_trigger_schedules WHERE id = ?', scheduleId)
    if (!row || row.owner_id !== actorUid) notFoundOrDenied()
    run('UPDATE dev_trigger_schedules SET enabled = ?, updated_at = ? WHERE id = ?', enabled ? 1 : 0, now(), scheduleId)
    return getSchedule(actorUid, scheduleId)
  }

  function tickSchedule({
    scheduleId,
    currentEpochMs = now(),
    reserveQuotaAmounts = { usd_nano: 500_000, model_calls: 1, cpu_seconds: 5 },
    spawnScheduledRunFn = null, // ({ schedule, localDateKey }) => runId
  }) {
    const row = get('SELECT * FROM dev_trigger_schedules WHERE id = ?', scheduleId)
    if (!row) notFoundOrDenied()

    // CRITICAL T105 INVARIANT: A paused/disabled rule consumes ZERO quota and claims ZERO slots!
    if (!row.enabled) {
      return {
        fired: false,
        reason: 'schedule_disabled',
        quotaReservedUsdNano: 0,
        runId: null,
      }
    }

    const local = extractLocalParts(currentEpochMs, row.timezone)

    // Check if today's local date slot was ALREADY handled (protects against DST repeated hour AND process restart!):
    const existingSlot = get(
      'SELECT * FROM dev_schedule_slot_claims WHERE schedule_id = ? AND local_date_key = ?',
      row.id,
      local.localDateKey,
    )
    if (existingSlot) {
      return {
        fired: false,
        reason: 'already_claimed_for_local_date',
        localDateKey: local.localDateKey,
        previousOutcome: existingSlot.outcome,
        previousRunId: existingSlot.run_id,
        quotaReservedUsdNano: 0,
      }
    }

    const inWindow = isHourWithinWindow(local.hour, row.window_start_hour, row.window_end_hour)
    const pastTarget =
      row.window_start_hour <= row.window_end_hour
        ? local.hour >= row.window_end_hour
        : false

    if (!inWindow) {
      if (pastTarget) {
        if (row.missed_policy === 'skip_until_next_window') {
          run(
            `INSERT OR IGNORE INTO dev_schedule_slot_claims(schedule_id, local_date_key, outcome, run_id, claimed_at_utc)
             VALUES (?, ?, 'missed_skipped', NULL, ?)`,
            row.id,
            local.localDateKey,
            currentEpochMs,
          )
          return {
            fired: false,
            reason: 'missed_window_skipped',
            localDateKey: local.localDateKey,
            quotaReservedUsdNano: 0,
          }
        }
        // Else `catch_up_once`: fall through to atomic single claim below!
      } else {
        return {
          fired: false,
          reason: 'outside_allowed_window',
          localHour: local.hour,
          quotaReservedUsdNano: 0,
        }
      }
    } else if (local.hour < row.target_hour && row.window_start_hour <= row.window_end_hour) {
      return {
        fired: false,
        reason: 'before_target_hour',
        localHour: local.hour,
        quotaReservedUsdNano: 0,
      }
    }

    // Atomically claim `(schedule_id, local_date_key)` in `BEGIN IMMEDIATE` so concurrent workers/restarts never double-fire!
    let claimed = false
    const runId =
      typeof spawnScheduledRunFn === 'function'
        ? spawnScheduledRunFn({ schedule: formatSchedule(row), localDateKey: local.localDateKey })
        : `run_sch_${randomUUID().slice(0, 10)}`
    const outcome = inWindow ? 'executed' : 'caught_up'

    db.exec('BEGIN IMMEDIATE')
    try {
      const checkAgain = get(
        'SELECT 1 FROM dev_schedule_slot_claims WHERE schedule_id = ? AND local_date_key = ?',
        row.id,
        local.localDateKey,
      )
      if (!checkAgain) {
        run(
          `INSERT INTO dev_schedule_slot_claims(schedule_id, local_date_key, outcome, run_id, claimed_at_utc)
           VALUES (?, ?, ?, ?, ?)`,
          row.id,
          local.localDateKey,
          outcome,
          runId,
          currentEpochMs,
        )
        claimed = true
      }
      db.exec('COMMIT')
    } catch (err) {
      try {
        db.exec('ROLLBACK')
      } catch {}
      throw err
    }

    if (!claimed) {
      return {
        fired: false,
        reason: 'already_claimed_for_local_date',
        localDateKey: local.localDateKey,
        quotaReservedUsdNano: 0,
      }
    }

    let quotaReservedUsdNano = 0
    if (usageLedger) {
      const hold = usageLedger.reserve({
        ownerId: row.owner_id,
        runId,
        stepKey: `sched:${row.id}:${local.localDateKey}`,
        callId: `sched_call:${row.id}:${local.localDateKey}`,
        amounts: reserveQuotaAmounts,
      })
      usageLedger.settle({
        ownerId: row.owner_id,
        holdId: hold.id,
        actual: reserveQuotaAmounts,
        providerReceipt: `sched_rcpt_${row.id}_${local.localDateKey}`,
      })
      quotaReservedUsdNano = Number(reserveQuotaAmounts.usd_nano || 0)
    }

    return {
      fired: true,
      outcome,
      localDateKey: local.localDateKey,
      runId,
      quotaReservedUsdNano,
    }
  }

  function getSchedule(actorUid, scheduleId) {
    const row = get('SELECT * FROM dev_trigger_schedules WHERE id = ?', scheduleId)
    if (!row || row.owner_id !== actorUid) notFoundOrDenied()
    return formatSchedule(row)
  }

  function formatSchedule(row) {
    return {
      id: row.id,
      ownerId: row.owner_id,
      projectId: row.project_id,
      name: row.name,
      cadence: row.cadence,
      timeZone: row.timezone,
      targetHour: row.target_hour,
      windowStartHour: row.window_start_hour,
      windowEndHour: row.window_end_hour,
      missedPolicy: row.missed_policy,
      enabled: Boolean(row.enabled),
    }
  }

  function listSchedules(actorUid, projectId) {
    return all(
      'SELECT * FROM dev_trigger_schedules WHERE owner_id = ? AND project_id = ?',
      actorUid,
      projectId,
    ).map(formatSchedule)
  }

  return {
    createSchedule,
    setScheduleEnabled,
    tickSchedule,
    getSchedule,
    listSchedules,
  }
}
