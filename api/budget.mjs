import { randomUUID } from 'node:crypto'
import { fail } from './store.mjs'

// Keep the reservation and the actual OpenRouter request on the same caps.
// Prompt and completion prices are USD per million tokens.
export const MAX_PRICE = Object.freeze({ prompt: 0.5, completion: 2, request: 0 })
// The higher input ceiling is used only for the opted-in specialist step.
// Reserve the identical per-token maximum sent to the provider.
export const SPECIALIST_PRICE=Object.freeze({prompt:0.7,completion:2,request:0})
export const MAX_TOKENS = 4096
export const outputLimit = project => project === true ? 8192 : MAX_TOKENS
const NANO = 1_000_000_000
const monthUTC = () => new Date().toISOString().slice(0, 7)

function monthlyLimit(value = '12') {
  const raw = String(value).trim()
  const [whole, fraction = ''] = raw.split('.')
  const amount = Number(whole) * NANO + Number(fraction.padEnd(9, '0'))
  if (!/^\d+(?:\.\d{1,9})?$/.test(raw) || !Number.isSafeInteger(amount)) {
    fail(500, 'سقف هزینهٔ ماهانه معتبر نیست.')
  }
  return amount
}

function checkOwner(uid) {
  if (typeof uid !== 'string' || !uid.trim() || !uid.isWellFormed() || uid.includes('\0')) {
    fail(400, 'شناسهٔ کاربر معتبر نیست.')
  }
}

function estimate(model, messages, tools, project, specialist) {
  const price=specialist?SPECIALIST_PRICE:MAX_PRICE
  // No online search suffixes, remote presets, managed tools or media on the shared key.
  if (typeof model !== 'string' || !/^[a-z0-9._/-]+$/i.test(model) ||
      !Array.isArray(messages) || messages.some(m => !m || (m.content != null && typeof m.content !== 'string') || m.images || m.audio) ||
      !Array.isArray(tools) || tools.some(t => t?.type !== 'function' || t.defer_loading)) {
    fail(400, 'اعتبار مشترک برای گفت‌وگوی متنی و ابزارهای همین برنامه است.')
  }
  const bytes = Buffer.byteLength(JSON.stringify({ model, messages, tools }), 'utf8')
  // Allow one token per UTF-8 byte plus room for provider templates and wrappers.
  const input = bytes + 2048 + 128 * (messages.length + tools.length)
  return Math.ceil((input * price.prompt + outputLimit(project) * price.completion) * (NANO / 1_000_000))
}

export function createBudget(db, { env = process.env } = {}) {
  const limit = monthlyLimit(env.MONTHLY_USD)
  db.exec(`
    CREATE TABLE IF NOT EXISTS budget_requests (
      id TEXT PRIMARY KEY, uid TEXT NOT NULL, month TEXT NOT NULL,
      created INTEGER NOT NULL, model TEXT NOT NULL,
      hold INTEGER NOT NULL CHECK(hold > 0),
      cost INTEGER CHECK(cost >= 0)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS budget_by_month ON budget_requests(uid, month, cost, hold);
  `)
  if(!db.prepare('PRAGMA table_info(budget_requests)').all().some(column=>column.name==='turn'))
    db.exec('ALTER TABLE budget_requests ADD COLUMN turn TEXT')
  db.exec('CREATE INDEX IF NOT EXISTS budget_by_turn ON budget_requests(uid,turn)')
  const totals = db.prepare(`
    SELECT COALESCE(SUM(cost), 0) used, COALESCE(SUM(hold) FILTER (WHERE cost IS NULL), 0) reserved
    FROM budget_requests WHERE uid=? AND month=?
  `)
  const insert = db.prepare('INSERT INTO budget_requests (id,uid,month,created,model,hold,turn) VALUES (?,?,?,?,?,?,?)')
  const charge = db.prepare('UPDATE budget_requests SET cost=? WHERE id=? AND cost IS NULL')
  // A background project can span a month boundary. Its own limit never resets.
  const projectTotal = db.prepare('SELECT COALESCE(SUM(COALESCE(cost,hold)),0) amount FROM budget_requests WHERE uid=? AND turn=?')

  async function reserve(uid, { model, messages, tools = [], turn = null, project = false, turnLimitNano, specialist=false }) {
    checkOwner(uid)
    if (turnLimitNano !== undefined && (!Number.isSafeInteger(turnLimitNano) || turnLimitNano < 0 ||
        typeof turn !== 'string' || !turn.trim())) fail(400, 'سقف هزینهٔ کار معتبر نیست.')
    const hold = estimate(model, messages, tools, project, specialist)
    const id = randomUUID()
    // Take the writer lock before checking the remaining balance. No network
    // operation or await may occur between this check and the durable hold.
    db.exec('BEGIN IMMEDIATE')
    try {
      const month = monthUTC()
      const { used, reserved } = totals.get(uid, month)
      if (hold > limit - used - reserved) fail(429, 'اعتبار باقی‌ماندهٔ این ماه برای این درخواست کافی نیست.')
      if (turnLimitNano !== undefined && hold > turnLimitNano - projectTotal.get(uid, turn).amount)
        throw Object.assign(new Error('هزینهٔ احتمالی مرحلهٔ بعد از اعتبار باقی‌موندهٔ این کار بیشتره. فایل‌های ذخیره‌شده رو می‌تونی بگیری.'),
          { public:true, status:429, turnLimit:true })
      insert.run(id, uid, month, Date.now(), model, hold, turn)
      db.exec('COMMIT')
      return id
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }

  function settle(id, cost) {
    // Unknown billing stays reserved. Pass zero only for an explicitly free
    // completion or a confirmed rejection. Late and duplicate callbacks are safe.
    if (typeof id !== 'string' || !Number.isFinite(cost) || cost < 0) return false
    // Shift the decimal exponent before rounding. Direct multiplication
    // makes e.g. 0.000123 * 1e9 slightly greater than 123000 in binary.
    const [digits, power = '0'] = String(cost).split('e')
    const actual = Math.ceil(Number(`${digits}e${Number(power) + 9}`))
    if (!Number.isSafeInteger(actual)) return false
    return charge.run(actual, id).changes === 1
  }

  function summary(uid) {
    checkOwner(uid)
    const month = monthUTC()
    const { used, reserved } = totals.get(uid, month)
    return { limit: limit / NANO, used: used / NANO, reserved: reserved / NANO, month }
  }

  function attach(uid, turns){
    if(!turns.length)return turns
    const rows=db.prepare(`SELECT turn, COALESCE(SUM(cost),0) used, COALESCE(SUM(hold) FILTER(WHERE cost IS NULL),0) reserved
      FROM budget_requests WHERE uid=? AND turn IN (${turns.map(()=>'?').join(',')}) GROUP BY turn`)
      .all(uid,...turns.map(t=>t.id))
    const index=new Map(rows.map(r=>[r.turn,{used:r.used/NANO,reserved:r.reserved/NANO}]))
    return turns.map(t=>index.has(t.id)?{...t,spend:index.get(t.id)}:t)
  }
  return { reserve, settle, summary, attach }
}
