// Morning Summary Card & Quiet-Hours Notification Aggregator (T047 · FR22, FR23 · A08, A16).
//
// Invariants (operations.md §سنجه و سیاست داده #5 & tasks.md T047):
//   1. Quiet hours (default 23:00 -> 07:30 in user's local timezone): routine completions/updates
//      are queued & aggregated rather than waking the user; at wake time (or explicit in-app fetch),
//      they coalesce into ONE Morning Card!
//   2. Strictly owner-scoped & delivered AT MOST ONCE per `(ownerId, digestWindowKey, channel)`
//      through `EffectLedger` (`effectType: 'notice'`).
//   3. ZERO private source code, diff lines, tokens, or raw terminal logs in notification payloads!
//   4. Deep links are authenticated relative paths (`/?app=1&view=developer&run=<runId>`) — NEVER
//      unauthenticated public bearer links; reading a card or deep link requires matching owner session!

import { createHash, randomUUID } from 'node:crypto'
import { migrateUp } from '../runs/schema.mjs'
import { notFoundOrDenied } from '../policy/acl.mjs'

const TZ_OFFSETS_MIN = Object.freeze({
  UTC: 0,
  'Asia/Tehran': 210,
  'Europe/Berlin': 60,
  'Europe/London': 0,
  'America/New_York': -300,
})

const PRIVATE_CODE_OR_SECRET_RE =
  /(?:diff --git|@@ -\d+|-----BEGIN |sk-[\w-]{12,}|gh[pousr]_[A-Za-z0-9_]{16,}|Bearer\s+\S+)/g

export function isWithinQuietHours(
  timestampMs,
  { timezone = 'Asia/Tehran', quietStartMinute = 23 * 60, quietEndMinute = 7 * 60 + 30 } = {},
) {
  const offsetMin = TZ_OFFSETS_MIN[timezone] ?? 210
  const local = new Date(timestampMs + offsetMin * 60_000)
  const minuteOfDay = local.getUTCHours() * 60 + local.getUTCMinutes()
  if (quietStartMinute > quietEndMinute) {
    // Crosses midnight (e.g. 23:00 -> 07:30):
    return minuteOfDay >= quietStartMinute || minuteOfDay < quietEndMinute
  }
  return minuteOfDay >= quietStartMinute && minuteOfDay < quietEndMinute
}

function sanitizeSummaryText(text) {
  return String(text || '')
    .replace(PRIVATE_CODE_OR_SECRET_RE, '[OMITTED]')
    .slice(0, 220)
}

export function createMorningNotifier(
  store,
  { effectLedger, policy = null, now = Date.now } = {},
) {
  const { db, get, all, run } = store
  migrateUp(store, { now })

  db.exec(`
    CREATE TABLE IF NOT EXISTS dev_notification_prefs (
      owner_id TEXT PRIMARY KEY,
      timezone TEXT NOT NULL DEFAULT 'Asia/Tehran',
      quiet_start_min INTEGER NOT NULL DEFAULT 1380,
      quiet_end_min INTEGER NOT NULL DEFAULT 450,
      channel TEXT NOT NULL DEFAULT 'in_app' CHECK(channel IN ('in_app','telegram','email')),
      updated_at INTEGER NOT NULL
    ) STRICT;

    CREATE TABLE IF NOT EXISTS dev_pending_notices (
      id TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL,
      run_id TEXT NOT NULL,
      project_name TEXT NOT NULL,
      headline_fa TEXT NOT NULL,
      state TEXT NOT NULL,
      outcome TEXT NOT NULL,
      deep_link TEXT NOT NULL,
      batched_card_id TEXT,
      created_at INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS dev_notices_pending ON dev_pending_notices(owner_id, batched_card_id, created_at ASC);

    CREATE TABLE IF NOT EXISTS dev_morning_cards (
      id TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL,
      window_key TEXT NOT NULL,
      items_json TEXT NOT NULL,
      summary_fa TEXT NOT NULL,
      delivered_channel TEXT,
      effect_id TEXT,
      created_at INTEGER NOT NULL,
      UNIQUE(owner_id, window_key)
    ) STRICT;
  `)

  function configurePreferences(
    ownerId,
    {
      timezone = 'Asia/Tehran',
      quietStartMinute = 23 * 60,
      quietEndMinute = 7 * 60 + 30,
      channel = 'in_app',
    } = {},
  ) {
    run(
      `INSERT INTO dev_notification_prefs(owner_id, timezone, quiet_start_min, quiet_end_min, channel, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(owner_id) DO UPDATE SET
         timezone = excluded.timezone,
         quiet_start_min = excluded.quiet_start_min,
         quiet_end_min = excluded.quiet_end_min,
         channel = excluded.channel,
         updated_at = excluded.updated_at`,
      ownerId,
      timezone,
      quietStartMinute,
      quietEndMinute,
      channel,
      now(),
    )
    return getPreferences(ownerId)
  }

  function getPreferences(ownerId) {
    const row = get('SELECT * FROM dev_notification_prefs WHERE owner_id = ?', ownerId)
    return row
      ? {
          ownerId,
          timezone: row.timezone,
          quietStartMinute: row.quiet_start_min,
          quietEndMinute: row.quiet_end_min,
          channel: row.channel,
        }
      : {
          ownerId,
          timezone: 'Asia/Tehran',
          quietStartMinute: 23 * 60,
          quietEndMinute: 7 * 60 + 30,
          channel: 'in_app',
        }
  }

  function enqueueRunNotice({
    ownerId,
    runId,
    projectName,
    state,
    outcome = 'unknown',
    headlineFa,
  }) {
    const ts = now()
    const prefs = getPreferences(ownerId)
    const quiet = isWithinQuietHours(ts, prefs)
    const deepLink = `/?app=1&view=developer&run=${encodeURIComponent(runId)}`
    const id = `ntc_${randomUUID().replace(/-/g, '')}`

    run(
      `INSERT INTO dev_pending_notices(
         id, owner_id, run_id, project_name, headline_fa, state, outcome, deep_link, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      ownerId,
      runId,
      sanitizeSummaryText(projectName || 'پروژه'),
      sanitizeSummaryText(headlineFa),
      state,
      outcome,
      deepLink,
      ts,
    )

    return {
      noticeId: id,
      heldForQuietHours: quiet,
      deepLink,
    }
  }

  async function flushMorningDigest({
    ownerId,
    windowKey = null,
    forceDuringQuietHours = false,
    sendChannelFn = null, // async ({ ownerId, channel, summaryFa, items }) => { messageId }
  }) {
    const ts = now()
    const prefs = getPreferences(ownerId)
    if (!forceDuringQuietHours && isWithinQuietHours(ts, prefs)) {
      return {
        flushed: false,
        suppressedByQuietHours: true,
        pendingCount: all(
          'SELECT id FROM dev_pending_notices WHERE owner_id = ? AND batched_card_id IS NULL',
          ownerId,
        ).length,
      }
    }

    const unbatched = all(
      'SELECT * FROM dev_pending_notices WHERE owner_id = ? AND batched_card_id IS NULL ORDER BY created_at ASC',
      ownerId,
    )
    const effectiveWindowKey =
      windowKey ||
      `${new Date(ts).toISOString().slice(0, 10)}:${createHash('sha256')
        .update(unbatched.map(u => u.id).join(',') || 'empty')
        .digest('hex')
        .slice(0, 12)}`

    const existingCard = get(
      'SELECT * FROM dev_morning_cards WHERE owner_id = ? AND window_key = ?',
      ownerId,
      effectiveWindowKey,
    )
    if (existingCard) {
      return {
        flushed: true,
        replayed: true,
        card: formatCard(existingCard),
      }
    }

    if (unbatched.length === 0) {
      return { flushed: false, suppressedByQuietHours: false, pendingCount: 0 }
    }

    // Coalesce multiple events per Run into the latest status per Run:
    const latestByRun = new Map()
    for (const item of unbatched) {
      latestByRun.set(item.run_id, {
        runId: item.run_id,
        projectName: item.project_name,
        headlineFa: item.headline_fa,
        state: item.state,
        outcome: item.outcome,
        deepLink: item.deep_link,
      })
    }
    const items = [...latestByRun.values()]
    const readyCount = items.filter(i => ['ready', 'completed'].includes(i.state)).length
    const blockedCount = items.filter(i => ['blocked', 'failed', 'awaiting_approval'].includes(i.state)).length
    const summaryFa = `گزارش صبحگاهی همراه: ${items.length} پروژه بررسی شد (${readyCount} آمادهٔ تحویل، ${blockedCount} نیازمند تصمیم).`

    const cardId = `mcd_${randomUUID().replace(/-/g, '')}`
    let effect = null

    if (prefs.channel !== 'in_app' && typeof sendChannelFn === 'function' && effectLedger) {
      // Deliver through EffectLedger so channel notification is strictly once-only!
      effect = await effectLedger.executeOrReuseEffect({
        ownerId,
        runId: items[0].runId,
        effectType: 'notice',
        target: `${prefs.channel}:${ownerId}`,
        logicalKey: `morning_card:${ownerId}:${effectiveWindowKey}`,
        payload: { summaryFa, itemCount: items.length },
        performRemoteFn: async () => {
          const sent = await sendChannelFn({
            ownerId,
            channel: prefs.channel,
            summaryFa,
            items,
          })
          return { remoteId: String(sent?.messageId || cardId) }
        },
      })
    }

    db.exec('BEGIN IMMEDIATE')
    try {
      run(
        `INSERT INTO dev_morning_cards(
           id, owner_id, window_key, items_json, summary_fa, delivered_channel, effect_id, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        cardId,
        ownerId,
        effectiveWindowKey,
        JSON.stringify(items),
        summaryFa,
        prefs.channel,
        effect?.id || null,
        ts,
      )
      for (const n of unbatched) {
        run('UPDATE dev_pending_notices SET batched_card_id = ? WHERE id = ?', cardId, n.id)
      }
      db.exec('COMMIT')
    } catch (err) {
      try {
        db.exec('ROLLBACK')
      } catch {}
      throw err
    }

    return {
      flushed: true,
      replayed: false,
      card: formatCard(get('SELECT * FROM dev_morning_cards WHERE id = ?', cardId)),
      effect,
    }
  }

  function getMorningCard(actorUid, cardId) {
    const row = get('SELECT * FROM dev_morning_cards WHERE id = ?', cardId)
    if (!row) notFoundOrDenied()
    if (row.owner_id !== actorUid) notFoundOrDenied()
    return formatCard(row)
  }

  function listMorningCards(actorUid) {
    return all(
      'SELECT * FROM dev_morning_cards WHERE owner_id = ? ORDER BY created_at DESC LIMIT 20',
      actorUid,
    ).map(formatCard)
  }

  function formatCard(row) {
    return {
      id: row.id,
      ownerId: row.owner_id,
      windowKey: row.window_key,
      summaryFa: row.summary_fa,
      items: JSON.parse(row.items_json || '[]'),
      deliveredChannel: row.delivered_channel,
      effectId: row.effect_id,
      createdAt: row.created_at,
    }
  }

  return {
    configurePreferences,
    getPreferences,
    enqueueRunNotice,
    flushMorningDigest,
    getMorningCard,
    listMorningCards,
  }
}
