// Scoped Recurring Manager Rules, Tehran Workweek/DST Calendar, Template Allowlist & Mac-Offline Overnight Executor
// (`T049`, `T050`, `T051`, `T052`, `T053`, `T054`, `T055`, `T056` · `FR13`, `FR14` · `A13`, `A14`).

import { randomUUID, createHash } from 'node:crypto'
import { fail } from '../../store.mjs'
import { AUTHORITY_TIERS, notFoundOpaque } from '../policy/authority.mjs'
import { neutralizeUnauthorizedMentions } from '../delivery/approvals-and-effects.mjs'

const MINUTE_MS = 60_000
const HOUR_MS = 3_600_000
const DAY_MS = 86_400_000

// Convert UTC ms to local calendar components in any IANA timezone (`Asia/Tehran` default)
export function getZonedParts(utcMs, timeZone = 'Asia/Tehran') {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone,
    calendar: 'gregory',
    hourCycle: 'h23',
    weekday: 'short',
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
  })
  const map = Object.fromEntries(fmt.formatToParts(utcMs).map(p => [p.type, p.value]))
  const wkMap = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 }
  return {
    year: Number(map.year),
    month: Number(map.month),
    day: Number(map.day),
    hour: Number(map.hour),
    minute: Number(map.minute),
    weekday: wkMap[map.weekday] ?? 0,
    dateKey: `${map.year}-${String(map.month).padStart(2, '0')}-${String(map.day).padStart(2, '0')}`,
  }
}

// Compute next N valid occurrences in `timeZone`, respecting workdays (default Iranian `Sat..Wed` = `[6,0,1,2,3]`),
// skipped dates (`D17`: «فردا نده، از پس‌فردا طبق معمول»), holidays, and DST spring-forward/fall-back (`T050`, `T055`)!
export function computeNextOccurrences({
  afterUtcMs,
  timeHm = '09:00',
  timeZone = 'Asia/Tehran',
  allowedWeekdays = [6, 0, 1, 2, 3], // Saturday(6) through Wednesday(3)
  skipDateKeys = [],
  count = 3,
}) {
  const [targetHour, targetMinute] = timeHm.split(':').map(Number)
  const allowedSet = new Set(allowedWeekdays)
  const skipSet = new Set(skipDateKeys)
  const results = []
  const seenDateKeys = new Set()

  // Step minute-by-minute across day candidates cleanly handling DST offset transitions:
  let cursorDayBase = afterUtcMs
  for (let dayOffset = 0; dayOffset < 60 && results.length < count; dayOffset++) {
    const dayProbe = cursorDayBase + dayOffset * DAY_MS
    const p = getZonedParts(dayProbe, timeZone)
    if (!allowedSet.has(p.weekday) || skipSet.has(p.dateKey) || seenDateKeys.has(p.dateKey)) continue

    // Scan the full local calendar day around `dayProbe` to find that day's exact target minute
    // (or first valid minute after a spring-forward skipped DST hour), then accept ONLY if strictly after `afterUtcMs`!
    const approxMidnight = dayProbe - (p.hour * 60 + p.minute) * MINUTE_MS
    let dayTargetUtc = null
    for (let m = -120; m <= 26 * 60; m++) {
      const cand = Math.floor((approxMidnight + m * MINUTE_MS) / MINUTE_MS) * MINUTE_MS
      const cp = getZonedParts(cand, timeZone)
      if (cp.dateKey !== p.dateKey) continue
      const candMinOfDay = cp.hour * 60 + cp.minute
      const targetMinOfDay = targetHour * 60 + targetMinute
      if (candMinOfDay >= targetMinOfDay) {
        dayTargetUtc = cand
        break // First occurrence on `p.dateKey` (handles both exact minute & skipped DST hour; ignores fall-back duplicate!)
      }
    }
    if (dayTargetUtc !== null && dayTargetUtc > afterUtcMs) {
      seenDateKeys.add(p.dateKey)
      const zp = getZonedParts(dayTargetUtc, timeZone)
      results.push({
        utcMs: dayTargetUtc,
        dateKey: p.dateKey,
        localFormatted: `${p.dateKey} ${String(zp.hour).padStart(2, '0')}:${String(zp.minute).padStart(2, '0')} (${timeZone})`,
      })
    }
  }
  return results
}

// T051: Render strict allowlisted template — untrusted strings/mentions from source records CANNOT inject free prose!
export function renderScopedTemplate(templateStr, allowedFieldsSpec, rawValues = {}) {
  let out = String(templateStr || '')
  for (const [fieldName, fieldType] of Object.entries(allowedFieldsSpec || {})) {
    const val = rawValues[fieldName]
    let safeStr = ''
    if (fieldType === 'integer') {
      const n = Number(val)
      if (!Number.isInteger(n) || n < 0) fail(422, `مقدار فیلد عددی (${fieldName}) معتبر نیست.`)
      safeStr = String(n)
    } else if (fieldType === 'short_code') {
      const s = String(val ?? '').trim()
      if (!/^[A-Za-z0-9_-]{1,24}$/.test(s)) fail(422, `مقدار کد (${fieldName}) خارج از قالب مجاز است.`)
      safeStr = s
    } else {
      fail(403, `فیلد آزاد (${fieldName}) در قانون ارسال خودکار مجاز نیست.`)
    }
    out = out.replaceAll(`{{${fieldName}}}`, safeStr)
  }
  if (/\{\{[^}]+\}\}/.test(out)) {
    fail(422, 'قالب پیام دارای فیلد جایگزین‌نشده یا غیرمجاز است.')
  }
  return neutralizeUnauthorizedMentions(out, { allowMassMention: false, allowedHandles: [] })
}

export function createManagerRulesEngine(
  store,
  { authority, sessions, effects, now = Date.now } = {},
) {
  const { db, get, all, run } = store

  db.exec(`
    CREATE TABLE IF NOT EXISTS manager_rule_previews (
      preview_id TEXT PRIMARY KEY,
      owner_uid TEXT NOT NULL,
      workspace_id TEXT NOT NULL,
      rule_kind TEXT NOT NULL CHECK(rule_kind IN ('private_daily_brief','scoped_template_outbound')),
      spec_json TEXT NOT NULL,
      spec_digest TEXT NOT NULL,
      next_three_json TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL
    ) STRICT;

    CREATE TABLE IF NOT EXISTS manager_rules (
      id TEXT PRIMARY KEY,
      owner_uid TEXT NOT NULL,
      workspace_id TEXT NOT NULL,
      rule_kind TEXT NOT NULL CHECK(rule_kind IN ('private_daily_brief','scoped_template_outbound')),
      connection_id TEXT NOT NULL,
      connection_generation INTEGER NOT NULL,
      recipient_id TEXT NOT NULL DEFAULT '',
      recipient_label TEXT NOT NULL DEFAULT '',
      channel_id TEXT NOT NULL DEFAULT '',
      template_str TEXT NOT NULL DEFAULT '',
      allowed_fields_json TEXT NOT NULL DEFAULT '{}',
      time_hm TEXT NOT NULL,
      timezone TEXT NOT NULL DEFAULT 'Asia/Tehran',
      weekdays_json TEXT NOT NULL DEFAULT '[6,0,1,2,3]',
      skip_dates_json TEXT NOT NULL DEFAULT '[]',
      silence_if_zero INTEGER NOT NULL DEFAULT 1,
      max_staleness_ms INTEGER NOT NULL DEFAULT 43200000,
      grace_ms INTEGER NOT NULL DEFAULT 900000,
      expires_at INTEGER NOT NULL,
      next_at INTEGER NOT NULL,
      version INTEGER NOT NULL DEFAULT 1,
      state TEXT NOT NULL CHECK(state IN ('active','paused','revoked')),
      independent_of_mac INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    ) STRICT;

    CREATE TABLE IF NOT EXISTS manager_rule_occurrences (
      id TEXT PRIMARY KEY,
      rule_id TEXT NOT NULL,
      rule_version INTEGER NOT NULL,
      owner_uid TEXT NOT NULL,
      scheduled_for_utc INTEGER NOT NULL,
      date_key TEXT NOT NULL,
      lease_owner TEXT,
      lease_epoch INTEGER NOT NULL DEFAULT 0,
      lease_until INTEGER,
      state TEXT NOT NULL CHECK(state IN ('queued','leased','completed_sent','completed_silent','skipped_stale','missed_late','cancelled_revoked','unknown_delivery')),
      effect_id TEXT,
      note_fa TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      UNIQUE(rule_id, date_key)
    ) STRICT;
  `)

  // T049: Classify recurring request — vague open-ended `"هر روز به مهسا جواب بده"` NEVER creates an active rule!
  function evaluateRuleRequest({
    actorUid,
    workspaceId,
    rawText,
    recipientCandidates = [],
    structuredSpec = null,
  }) {
    authority.getWorkspace(actorUid, workspaceId)
    if (!structuredSpec || (!structuredSpec.templateStr && structuredSpec.ruleKind === 'scoped_template_outbound')) {
      return {
        status: 'needs_disambiguation',
        ruleCreated: false,
        questionFa:
          '«هر روز به او جواب بده» مجوز مکاتبهٔ آزاد نیست؛ آیا گزارش ثابتی با قالب مشخص (مثلاً فقط تعداد موارد باز) مدنظرته یا فقط وقتی مورد باز بود پیش‌نویس خصوصی برای خودت آماده کنم؟',
      }
    }
    if (structuredSpec.ruleKind === 'scoped_template_outbound' && recipientCandidates.length > 1) {
      return {
        status: 'ambiguous_recipient',
        ruleCreated: false,
        questionFa: 'چند نفر با این نام در تیم ثبت شده‌اند؛ دقیقاً کدام مخاطب مدنظرته؟',
        candidates: recipientCandidates,
      }
    }
    if (structuredSpec.containsSensitiveFinancialOrHrDecision) {
      fail(403, 'تعهد قیمت، بازپرداخت، قرارداد یا موضوع پرسنلی با قانون خودکار روزانه مجاز نیست.')
    }
    return { status: 'ready_for_preview' }
  }

  // T056: Prove whether a connection + rule can genuinely execute overnight with the manager's Mac turned off!
  function auditMacIndependence(actorUid, connectionId) {
    const conn = sessions.getConnection(actorUid, connectionId)
    const reasons = []
    if (conn.environmentId === 'personal_mac') {
      reasons.push('اتصال روی مک شخصی تنظیم شده و به روشن بودن مک وابسته است.')
    }
    if (conn.persistenceMode !== 'persistent') {
      reasons.push('نشست به‌صورت «فقط همین بار» است و برای اجرای شبانه ماندگار نیست.')
    }
    if (conn.state !== 'active') {
      reasons.push('نشست فعلی فعال نیست.')
    }
    return {
      independentOfMac: reasons.length === 0,
      environmentId: conn.environmentId,
      blockersFa: reasons,
    }
  }

  // T050: Create immutable Preview with next 3 Tehran occurrences, sample output, silence conditions & expiry!
  function previewRule(actorUid, workspaceId, spec) {
    authority.getWorkspace(actorUid, workspaceId)
    const conn = sessions.getConnection(actorUid, spec.connectionId)
    const independence = auditMacIndependence(actorUid, conn.id)

    const ruleKind = spec.ruleKind === 'private_daily_brief' ? 'private_daily_brief' : 'scoped_template_outbound'
    const timeHm = spec.timeHm || '09:00'
    const timeZone = spec.timeZone || 'Asia/Tehran'
    const weekdays = Array.isArray(spec.weekdays) ? spec.weekdays : [6, 0, 1, 2, 3]
    const durationDays = Math.min(Math.max(1, Number(spec.durationDays || 14)), 30)
    const ts = now()
    const expiresAt = ts + durationDays * DAY_MS

    const sampleRendered =
      ruleKind === 'scoped_template_outbound'
        ? renderScopedTemplate(spec.templateStr, spec.allowedFields || {}, spec.sampleValues || {})
        : 'خلاصهٔ خصوصی موارد باز در صندوق همراه شما قرار می‌گیرد.'

    const nextThree = computeNextOccurrences({
      afterUtcMs: ts,
      timeHm,
      timeZone,
      allowedWeekdays: weekdays,
      skipDateKeys: spec.skipDates || [],
      count: 3,
    })
    if (nextThree.length === 0) fail(400, 'هیچ نوبت معتبری در تقویم انتخابی پیدا نشد.')

    const normalizedSpec = {
      ruleKind,
      connectionId: conn.id,
      connectionGeneration: conn.generation,
      recipientId: spec.recipientId || '',
      recipientLabel: spec.recipientLabel || '',
      channelId: spec.channelId || '',
      templateStr: spec.templateStr || '',
      allowedFields: spec.allowedFields || {},
      timeHm,
      timeZone,
      weekdays,
      skipDates: spec.skipDates || [],
      silenceIfZero: spec.silenceIfZero !== false,
      maxStalenessMs: Number(spec.maxStalenessMs || 12 * HOUR_MS),
      graceMs: Number(spec.graceMs || 15 * MINUTE_MS),
      expiresAt,
      independentOfMac: independence.independentOfMac,
    }
    const specDigest = createHash('sha256').update(JSON.stringify(normalizedSpec)).digest('hex')
    const previewId = 'mprv_' + randomUUID().replace(/-/g, '').slice(0, 16)

    run(
      `INSERT INTO manager_rule_previews(preview_id, owner_uid, workspace_id, rule_kind, spec_json, spec_digest, next_three_json, expires_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      previewId,
      actorUid,
      workspaceId,
      ruleKind,
      JSON.stringify(normalizedSpec),
      specDigest,
      JSON.stringify(nextThree),
      ts + 15 * MINUTE_MS,
      ts,
    )

    return {
      previewId,
      specDigest,
      ruleKind,
      senderIdentityFa: `${conn.maskedAccount} (${conn.orgName})`,
      recipientLabel: normalizedSpec.recipientLabel,
      sampleMessageFa: sampleRendered,
      nextThreeOccurrences: nextThree,
      expiresAt,
      independentOfMac: independence.independentOfMac,
      independenceNoteFa: independence.independentOfMac
        ? 'اجرای مستقل روی سرور همراه تأیید شد (با خاموش بودن مک هم ادامه می‌یابد).'
        : independence.blockersFa.join(' '),
    }
  }

  // T050 & T051: Activate ONLY from a matching, unexpired `previewId` + `specDigest`!
  function activateRule(actorUid, { previewId, expectedSpecDigest }) {
    const prv = get('SELECT * FROM manager_rule_previews WHERE preview_id = ?', previewId)
    if (!prv || prv.owner_uid !== actorUid) notFoundOpaque()
    if (now() >= prv.expires_at) fail(409, 'پیش‌نمایش قانون منقضی شده است؛ دوباره پیش‌نمایش بگیر.')
    if (expectedSpecDigest && prv.spec_digest !== expectedSpecDigest) {
      fail(409, 'مشخصات قانون تغییر کرده است؛ پیش‌نمایش تازه لازم است.')
    }

    const spec = JSON.parse(prv.spec_json)
    const conn = sessions.getConnection(actorUid, spec.connectionId)
    if (conn.state !== 'active' || conn.generation !== spec.connectionGeneration) {
      fail(409, 'اتصال حساب تغییر کرده است؛ پیش‌نمایش قبلی معتبر نیست.')
    }

    if (spec.ruleKind === 'scoped_template_outbound') {
      authority.evaluateOperation({
        actorUid,
        workspaceId: prv.workspace_id,
        tier: AUTHORITY_TIERS.EXTERNAL_EFFECT,
        operation: 'rules.activate_outbound',
        connection: conn,
        explicitApproval: { approved: true, connectionGeneration: conn.generation },
      })
    }

    const nextThree = JSON.parse(prv.next_three_json)
    const ruleId = 'mrul_' + randomUUID().replace(/-/g, '').slice(0, 16)
    const ts = now()

    // Invalidate preview after one activation so replaying old approval fails (`A13`)!
    db.exec('BEGIN IMMEDIATE')
    try {
      run('DELETE FROM manager_rule_previews WHERE preview_id = ?', previewId)
      run(
        `INSERT INTO manager_rules(
           id, owner_uid, workspace_id, rule_kind, connection_id, connection_generation,
           recipient_id, recipient_label, channel_id, template_str, allowed_fields_json,
           time_hm, timezone, weekdays_json, skip_dates_json, silence_if_zero,
           max_staleness_ms, grace_ms, expires_at, next_at, version, state, independent_of_mac, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 'active', ?, ?, ?)`,
        ruleId,
        actorUid,
        prv.workspace_id,
        spec.ruleKind,
        spec.connectionId,
        spec.connectionGeneration,
        spec.recipientId,
        spec.recipientLabel,
        spec.channelId,
        spec.templateStr,
        JSON.stringify(spec.allowedFields),
        spec.timeHm,
        spec.timeZone,
        JSON.stringify(spec.weekdays),
        JSON.stringify(spec.skipDates),
        spec.silenceIfZero ? 1 : 0,
        spec.maxStalenessMs,
        spec.graceMs,
        spec.expiresAt,
        nextThree[0].utcMs,
        spec.independentOfMac ? 1 : 0,
        ts,
        ts,
      )
      db.exec('COMMIT')
    } catch (err) {
      db.exec('ROLLBACK')
      throw err
    }

    return getRule(actorUid, ruleId)
  }

  function getRule(actorUid, ruleId) {
    const row = get('SELECT * FROM manager_rules WHERE id = ?', ruleId)
    if (!row || row.owner_uid !== actorUid) notFoundOpaque()
    return {
      id: row.id,
      ownerUid: row.owner_uid,
      workspaceId: row.workspace_id,
      ruleKind: row.rule_kind,
      connectionId: row.connection_id,
      connectionGeneration: row.connection_generation,
      recipientId: row.recipient_id,
      recipientLabel: row.recipient_label,
      channelId: row.channel_id,
      templateStr: row.template_str,
      allowedFields: JSON.parse(row.allowed_fields_json || '{}'),
      timeHm: row.time_hm,
      timeZone: row.timezone,
      weekdays: JSON.parse(row.weekdays_json || '[6,0,1,2,3]'),
      skipDates: JSON.parse(row.skip_dates_json || '[]'),
      silenceIfZero: row.silence_if_zero === 1,
      maxStalenessMs: row.max_staleness_ms,
      graceMs: row.grace_ms,
      expiresAt: row.expires_at,
      nextAt: row.next_at,
      version: row.version,
      state: row.state,
      independentOfMac: row.independent_of_mac === 1,
    }
  }

  // T052 & D17: Skip next occurrence only («فردا نده، از پس‌فردا طبق معمول») without deleting the rule!
  function skipRuleDate(actorUid, ruleId, dateKeyToSkip) {
    const rule = getRule(actorUid, ruleId)
    const nextSkip = [...new Set([...rule.skipDates, dateKeyToSkip])]
    const nextOccs = computeNextOccurrences({
      afterUtcMs: now(),
      timeHm: rule.timeHm,
      timeZone: rule.timeZone,
      allowedWeekdays: rule.weekdays,
      skipDateKeys: nextSkip,
      count: 3,
    })
    run(
      'UPDATE manager_rules SET skip_dates_json = ?, next_at = ?, version = version + 1, updated_at = ? WHERE id = ? AND owner_uid = ?',
      JSON.stringify(nextSkip),
      nextOccs[0]?.utcMs || rule.nextAt,
      now(),
      ruleId,
      actorUid,
    )
    return { rule: getRule(actorUid, ruleId), nextThreeOccurrences: nextOccs }
  }

  // T052 & A13: «دیگه برای مهسا نفرست، فقط برای خودم بذار»
  // Immediately revokes outbound rule + cancels any queued/leased occurrence (zero extra external sends!),
  // and returns a fresh preview required before activating recurring private delivery!
  function stopOutboundAndConvertToPrivatePreview(actorUid, ruleId) {
    const rule = getRule(actorUid, ruleId)
    const ts = now()
    db.exec('BEGIN IMMEDIATE')
    try {
      run(
        "UPDATE manager_rules SET state = 'revoked', version = version + 1, updated_at = ? WHERE id = ? AND owner_uid = ?",
        ts,
        ruleId,
        actorUid,
      )
      run(
        "UPDATE manager_rule_occurrences SET state = 'cancelled_revoked', lease_owner = NULL, updated_at = ? WHERE rule_id = ? AND state IN ('queued','leased')",
        ts,
        ruleId,
      )
      db.exec('COMMIT')
    } catch (err) {
      db.exec('ROLLBACK')
      throw err
    }

    const privatePreview = previewRule(actorUid, rule.workspaceId, {
      ruleKind: 'private_daily_brief',
      connectionId: rule.connectionId,
      timeHm: rule.timeHm,
      timeZone: rule.timeZone,
      weekdays: rule.weekdays,
    })
    return {
      outboundRevoked: true,
      revokedRuleId: ruleId,
      privateBriefForCurrentTurnReady: true,
      privateRecurringPreview: privatePreview,
    }
  }

  // T053, T054, T055, T056: Atomic occurrence registration + calendar advance + fenced worker execution!
  async function runDueRuleOccurrence({
    ruleId,
    workerId = 'mgr-worker-1',
    macOnline = false,
    fetchSourceSnapshotFn, // async () => { count, updatedAtMs, values, recipientHasAccess }
    dispatchExternalFn, // async ({ effectId, text }) => receipt
    deliverPrivateInboxFn = null, // async ({ summaryFa }) => void
    leaseTtlMs = 60_000,
  }) {
    const rawRule = get('SELECT * FROM manager_rules WHERE id = ?', ruleId)
    if (!rawRule || rawRule.state !== 'active') {
      return { executed: false, reason: 'rule_not_active' }
    }
    const rule = getRule(rawRule.owner_uid, ruleId)
    const currentNow = now()
    if (currentNow < rule.nextAt) {
      return { executed: false, reason: 'not_due_yet' }
    }
    if (currentNow >= rule.expiresAt) {
      run("UPDATE manager_rules SET state = 'revoked', updated_at = ? WHERE id = ?", currentNow, rule.id)
      return { executed: false, reason: 'rule_expired' }
    }

    const scheduledUtc = rule.nextAt
    const dateKey = getZonedParts(scheduledUtc, rule.timeZone).dateKey
    const nextFuture = computeNextOccurrences({
      afterUtcMs: Math.max(currentNow, scheduledUtc + MINUTE_MS),
      timeHm: rule.timeHm,
      timeZone: rule.timeZone,
      allowedWeekdays: rule.weekdays,
      skipDateKeys: rule.skipDates,
      count: 1,
    })[0]

    // T053: Atomically insert/claim occurrence + advance rule calendar (`next_at`) in ONE transaction!
    let occRow
    let claimedEpoch
    db.exec('BEGIN IMMEDIATE')
    try {
      let existingOcc = get('SELECT * FROM manager_rule_occurrences WHERE rule_id = ? AND date_key = ?', rule.id, dateKey)
      if (!existingOcc) {
        const occId = 'mocc_' + randomUUID().replace(/-/g, '').slice(0, 16)
        run(
          `INSERT INTO manager_rule_occurrences(
             id, rule_id, rule_version, owner_uid, scheduled_for_utc, date_key,
             lease_owner, lease_epoch, lease_until, state, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, 'leased', ?, ?)`,
          occId,
          rule.id,
          rule.version,
          rule.ownerUid,
          scheduledUtc,
          dateKey,
          workerId,
          currentNow + leaseTtlMs,
          currentNow,
          currentNow,
        )
        claimedEpoch = 1
      } else if (
        existingOcc.state === 'queued' ||
        (existingOcc.state === 'leased' && Number(existingOcc.lease_until || 0) <= currentNow)
      ) {
        claimedEpoch = existingOcc.lease_epoch + 1
        run(
          'UPDATE manager_rule_occurrences SET lease_owner = ?, lease_epoch = ?, lease_until = ?, state = ?, updated_at = ? WHERE id = ?',
          workerId,
          claimedEpoch,
          currentNow + leaseTtlMs,
          'leased',
          currentNow,
          existingOcc.id,
        )
      } else {
        db.exec('COMMIT')
        return { executed: false, reason: 'already_handled_or_leased', state: existingOcc.state }
      }

      if (nextFuture) {
        run('UPDATE manager_rules SET next_at = ?, updated_at = ? WHERE id = ?', nextFuture.utcMs, currentNow, rule.id)
      }
      occRow = get('SELECT * FROM manager_rule_occurrences WHERE rule_id = ? AND date_key = ?', rule.id, dateKey)
      db.exec('COMMIT')
    } catch (err) {
      db.exec('ROLLBACK')
      throw err
    }

    const assertLeaseStillValid = () => {
      const freshRule = get('SELECT state, version FROM manager_rules WHERE id = ?', rule.id)
      const freshOcc = get('SELECT state, lease_epoch FROM manager_rule_occurrences WHERE id = ?', occRow.id)
      if (
        !freshRule ||
        freshRule.state !== 'active' ||
        !freshOcc ||
        freshOcc.state !== 'leased' ||
        freshOcc.lease_epoch !== claimedEpoch
      ) {
        return false
      }
      return true
    }

    // T056: Check Mac-offline dependency!
    if (!rule.independentOfMac && !macOnline) {
      run(
        "UPDATE manager_rule_occurrences SET state = 'skipped_stale', note_fa = ?, updated_at = ? WHERE id = ?",
        'این قانون به روشن بودن مک شخصی وابسته است و مک در زمان نوبت آفلاین بود.',
        now(),
        occRow.id,
      )
      return { executed: false, state: 'blocked_mac_offline', sent: false }
    }

    // T055: Lateness grace window (`grace_ms`, default 15 minutes): NEVER send a late external message!
    const latenessMs = currentNow - scheduledUtc
    if (latenessMs > rule.graceMs && rule.ruleKind === 'scoped_template_outbound') {
      const msg = 'نوبت ارسال بیرونی از مهلت مجاز ۱۵ دقیقه‌ای گذشته بود؛ برای جلوگیری از ارسال بی‌موقع متوقف شد.'
      run(
        "UPDATE manager_rule_occurrences SET state = 'missed_late', note_fa = ?, updated_at = ? WHERE id = ?",
        msg,
        now(),
        occRow.id,
      )
      await deliverPrivateInboxFn?.({ summaryFa: msg, dateKey })
      return { executed: true, state: 'missed_late', sent: false, messageFa: msg }
    }

    // Read fresh source data:
    const snap = await fetchSourceSnapshotFn()

    // Re-check revocation/fencing right before dispatch (`T052` / `T053`)!
    if (!assertLeaseStillValid()) {
      return { executed: false, state: 'cancelled_revoked', sent: false }
    }

    // Check workspace write flag (`T101`):
    const ws = authority.getWorkspace(rule.ownerUid, rule.workspaceId)
    if (rule.ruleKind === 'scoped_template_outbound' && ws.flags.write === false) {
      const msg = 'ارسال بیرونی در فضای کاری غیرفعال است؛ گزارش فقط خصوصی ثبت شد.'
      run(
        "UPDATE manager_rule_occurrences SET state = 'completed_silent', note_fa = ?, updated_at = ? WHERE id = ?",
        msg,
        now(),
        occRow.id,
      )
      await deliverPrivateInboxFn?.({ summaryFa: msg, dateKey })
      return { executed: true, state: 'write_disabled_private_only', sent: false }
    }

    // T055: Check source freshness!
    if (currentNow - Number(snap.updatedAtMs || 0) > rule.maxStalenessMs) {
      const msg = 'منبع داده به‌روز نشده است؛ امروز پیامی ارسال نکردم.'
      run(
        "UPDATE manager_rule_occurrences SET state = 'skipped_stale', note_fa = ?, updated_at = ? WHERE id = ?",
        msg,
        now(),
        occRow.id,
      )
      await deliverPrivateInboxFn?.({ summaryFa: msg, dateKey })
      return { executed: true, state: 'skipped_stale', sent: false, messageFa: msg }
    }

    // Silence condition (`count === 0`) or recipient lost access (`journeys.md` §3):
    if ((rule.silenceIfZero && Number(snap.count || 0) === 0) || snap.recipientHasAccess === false) {
      const msg =
        snap.recipientHasAccess === false
          ? 'مخاطب به گزارش مبدأ دسترسی ندارد؛ پیامی ارسال نشد.'
          : 'مورد بازی وجود نداشت؛ طبق شرط سکوت پیامی ارسال نشد.'
      run(
        "UPDATE manager_rule_occurrences SET state = 'completed_silent', note_fa = ?, updated_at = ? WHERE id = ?",
        msg,
        now(),
        occRow.id,
      )
      return { executed: true, state: 'completed_silent', sent: false, messageFa: msg }
    }

    if (rule.ruleKind === 'private_daily_brief') {
      const summaryFa = `جمع‌بندی خصوصی (${dateKey}): ${Number(snap.count || 0).toLocaleString('fa-IR')} مورد باز.`
      await deliverPrivateInboxFn?.({ summaryFa, dateKey })
      run(
        "UPDATE manager_rule_occurrences SET state = 'completed_sent', note_fa = ?, updated_at = ? WHERE id = ?",
        summaryFa,
        now(),
        occRow.id,
      )
      return { executed: true, state: 'completed_private', sent: false, summaryFa }
    }

    // Scoped outbound template render & deduplicated `EffectsLedger` execution!
    const renderedText = renderScopedTemplate(rule.templateStr, rule.allowedFields, snap.values || { count: snap.count })
    const effOut = await effects.execute(
      {
        uid: rule.ownerUid,
        ownerKind: 'manager_rule_occurrence',
        ownerId: rule.id,
        occurrenceSeq: 1,
        stepKey: `occ_${dateKey}`,
        channel: 'mattermost_dm',
        target: `${rule.channelId || rule.recipientId}`,
        payload: { dateKey, renderedText },
      },
      {
        perform: async ({ effectId }) => {
          if (!assertLeaseStillValid()) {
            throw Object.assign(new Error('Fenced stale worker or revoked rule before dispatch'), {
              status: 409,
              rejected: true,
            })
          }
          return dispatchExternalFn({ effectId, text: renderedText, dateKey })
        },
        inspectDestination: snap.inspectDestinationFn,
      },
    )

    const finalOccState =
      effOut.status === 'verified'
        ? 'completed_sent'
        : effOut.status === 'unknown_delivery'
          ? 'unknown_delivery'
          : 'skipped_stale'

    run(
      'UPDATE manager_rule_occurrences SET state = ?, effect_id = ?, note_fa = ?, updated_at = ? WHERE id = ?',
      finalOccState,
      effOut.effectId || null,
      effOut.status === 'unknown_delivery' ? 'تحویل در مقصد نامعلوم ماند؛ دوباره ارسال نشد.' : renderedText,
      now(),
      occRow.id,
    )

    return {
      executed: true,
      state: finalOccState,
      effectStatus: effOut.status,
      effectId: effOut.effectId,
      sent: effOut.status === 'verified',
      renderedText,
    }
  }

  return {
    evaluateRuleRequest,
    auditMacIndependence,
    previewRule,
    activateRule,
    getRule,
    skipRuleDate,
    stopOutboundAndConvertToPrivatePreview,
    runDueRuleOccurrence,
  }
}
