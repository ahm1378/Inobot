import { randomUUID } from 'node:crypto'
import { fail } from './store.mjs'
import { isSecret } from './tools.mjs'

const DAY = 86400000
const maxDelay = 365 * DAY
const sensitive = text => isSecret(text) ||
  /\bBearer\s+\S{12,}|(?:password|api[_ -]?key|token|secret|رمز عبور)["']?\s*[:=]\s*\S+/iu.test(text)
const valid = text => typeof text === 'string' && text.length <= 2000 && text.isWellFormed() &&
  /[^\s\p{Cf}]/u.test(text) && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u202a-\u202e\u2066-\u2069]/u.test(text)

const patterns = [
  /^(?:لطفاً?\s+)?یادم\s+(?:بنداز|بینداز)[،,:]?\s+(\d{1,6})\s*(دقیقه|ساعت|روز|هفته)\s+(?:دیگه|دیگر|بعد)[،,:]?\s+(?:که\s+)?(.+)$/du,
  /^(?:لطفاً?\s+)?(\d{1,6})\s*(دقیقه|ساعت|روز|هفته)\s+(?:دیگه|دیگر|بعد)[،,:]?\s+یادم\s+(?:بنداز|بینداز)[،,:]?\s+(?:که\s+)?(.+)$/du,
  /^(?:please\s+)?remind me in (\d{1,6})\s*(minutes?|hours?|days?|weeks?)[,:]?\s+(?:to\s+)?(.+)$/idu,
  /^in (\d{1,6})\s*(minutes?|hours?|days?|weeks?),?\s+remind me (?:to\s+)?(.+)$/idu,
]
const suffix = /^(?:please\s+)?remind me to (.+?) in (\d{1,6})\s*(minutes?|hours?|days?|weeks?)\.?$/idu
const units = { دقیقه: 60000, minute: 60000, ساعت: 3600000, hour: 3600000, روز: DAY, day: DAY, هفته: 7 * DAY, week: 7 * DAY }
const secondTime = /\d\s*(?:دقیقه|ساعت|روز|هفته|minutes?|hours?|days?|weeks?)|ساعت\s*\d|\d[:٫]\d|هر\s*(?:روز|ساعت|هفته|ماه)|فردا|\b(?:every|tomorrow|daily|weekly)\b|\bat\s+(?:\d|noon|midnight)/iu
const ambiguous = /^(?:که|to)$|^(?:و|and)(?:\s|$)|یادم\s+(?:بنداز|بینداز)|(?:^|\s)یا\s|\b(?:or|remind me)\b/iu

export function reminderSpec(input, now = Date.now()) {
  if (!valid(input) || sensitive(input) || /[\r\n?؟]/u.test(input) || !Number.isSafeInteger(now)) return
  // Match a length-preserving copy. Preserve the user's casing, digits and punctuation in the reminder.
  const raw = input.trim()
  const line = raw.replace(/[۰-۹٠-٩]/gu, d => String(d.charCodeAt(0) & 15)).replace(/[يى]/gu, 'ی').replaceAll('\u200c', ' ')
  const end = suffix.exec(line)
  const match = end || patterns.map(pattern => pattern.exec(line)).find(Boolean)
  if (!match) return
  const body = end ? 1 : 3
  const delay = Number(match[end ? 2 : 1]) * units[match[end ? 3 : 2].toLowerCase().replace(/s$/, '')]
  if (!(delay > 0 && delay <= maxDelay) || !Number.isSafeInteger(now + delay)) return
  const task = match[body]
  if (!/[\p{L}\p{N}]/u.test(task) || secondTime.test(task) || ambiguous.test(task)) return
  return { input: raw.slice(...match.indices[body]).trim(), at: now + delay }
}

export function createReminders(store, { now = Date.now } = {}) {
  const { db, all, get, run, seal, open } = store
  db.exec(`
    CREATE TABLE IF NOT EXISTS reminders (
      id TEXT PRIMARY KEY, uid TEXT NOT NULL, bot TEXT NOT NULL, input BLOB NOT NULL, at INTEGER NOT NULL,
      FOREIGN KEY (uid,bot) REFERENCES bots(uid,id) ON DELETE CASCADE
    ) STRICT;
    CREATE INDEX IF NOT EXISTS reminder_owner ON reminders(uid,bot);
    CREATE INDEX IF NOT EXISTS reminder_due ON reminders(at);
  `)
  const tag = (uid, bot, id) => 'reminder/' + uid + '/' + bot + '/' + id

  function list(uid, bot) {
    return all('SELECT id,input,at FROM reminders WHERE uid=? AND bot=? ORDER BY at,rowid', uid, bot)
      .map(({ id, input, at }) => ({ id, input: open(tag(uid, bot, id), input), at }))
  }

  function add(uid, { bot, input, at }) {
    if (typeof bot !== 'string' || !get('SELECT 1 FROM bots WHERE uid=? AND id=?', uid, bot))
      fail(404, 'این دستیار پیدا نشد.')
    if (!valid(input)) fail(400, 'متن یادآوری رو در حداکثر ۲۰۰۰ نویسه وارد کن.')
    if (sensitive(input)) fail(400, 'رمز و کلید دسترسی رو در یادآوری ننویس.')
    const current = now()
    if (!Number.isSafeInteger(at) || at <= current || at > current + maxDelay)
      fail(400, 'زمانی در آینده تا ۳۶۵ روز دیگه انتخاب کن.')
    const id = randomUUID()
    const result = run(`INSERT INTO reminders(id,uid,bot,input,at)
      SELECT ?,?,?,?,? WHERE (SELECT COUNT(*) FROM reminders WHERE uid=?) < 32`,
      id, uid, bot, seal(tag(uid, bot, id), input.trim()), at, uid)
    if (!result.changes) fail(409, 'برای هر حساب تا ۳۲ یادآوری می‌تونی داشته باشی.')
    return { id }
  }

  function remove(uid, id) {
    return typeof id === 'string' && run('DELETE FROM reminders WHERE uid=? AND id=?', uid, id).changes === 1
  }

  function tick() {
    const current = now()
    if (!get('SELECT 1 FROM reminders WHERE at<=? LIMIT 1', current)) return
    db.exec('BEGIN IMMEDIATE')
    try {
      // Claim and publish together. Busy conversations keep their active turn last.
      const due = all(`DELETE FROM reminders WHERE at<=? AND NOT EXISTS (
        SELECT 1 FROM turns WHERE uid=reminders.uid AND bot=reminders.bot
          AND status IN ('running','waiting','remote')) RETURNING *`, current)
      for (const { id, uid, bot, input } of due.sort((a, b) => a.at - b.at)) {
        run(`INSERT INTO turns(id,uid,bot,input,output,created,status,brief)
          VALUES(?,?,?,?,'وقت یادآوریه.',?,'done',1)`,
          randomUUID(), uid, bot, open(tag(uid, bot, id), input), current)
      }
      db.exec('COMMIT')
    } catch (error) { db.exec('ROLLBACK'); throw error }
  }

  let timer
  function start() {
    if (!timer) {
      tick()
      timer = setInterval(() => {
        try { tick() } catch (error) { console.error('Reminder scheduling error', error.code || '') }
      }, 5000).unref()
    }
    return () => { clearInterval(timer); timer = null }
  }
  return { list, add, remove, tick, start }
}
