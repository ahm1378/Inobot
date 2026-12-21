import { createHash, randomUUID } from 'node:crypto'
import { z } from 'zod'
import { browserURL, readPage } from './public-page.mjs'
import { fail } from './store.mjs'
import { isSecret } from './tools.mjs'

const periods = { '6h': 6 * 3600000, daily: 24 * 3600000 }
const bot = z.string().min(1).max(60)
const create = z.strictObject({ bot, url: z.string().trim().min(1).max(2048), interval: z.enum(['6h', 'daily']) })
const target = z.strictObject({ bot, id: z.uuid() })
const hash = (...values) => createHash('sha256').update(JSON.stringify(values)).digest('hex')
const tag = row => 'watch/' + row.uid + '/' + row.bot + '/' + row.id
const missing = () => fail(404, 'این پایش پیدا نشد.')
const invalid = () => fail(400, 'لینک مستقیم و عمومی HTTPS بدون رمز، کلید یا بخش # وارد کن.')
const lease = 60_000 // readPage has a 12-second deadline.

function source(raw) {
  if (!raw.isWellFormed() || raw.includes('#')) invalid()
  const url = browserURL(raw)
  let decoded
  try { decoded = decodeURIComponent(url) } catch { invalid() }
  if (url.length > 2048 || isSecret(decoded) || /[\p{Cc}\u202a-\u202e\u2066-\u2069]/u.test(decoded) ||
      /(?:token|secret|signature|session|password|api[_-]?key|credential|bearer)[=/\s]+\S+/iu.test(decoded)) invalid()
  return url
}

export function createWatches(store, { read = readPage, now = Date.now } = {}) {
  const { db, all, get, run, seal, open } = store
  db.exec(`
    CREATE TABLE IF NOT EXISTS watches (
      id TEXT PRIMARY KEY, uid TEXT NOT NULL, bot TEXT NOT NULL,
      source BLOB NOT NULL, address TEXT NOT NULL, interval TEXT NOT NULL,
      nextAt INTEGER NOT NULL, lastAt INTEGER, changedAt INTEGER, manualAt INTEGER,
      claim TEXT, status TEXT NOT NULL, digest TEXT, truncated INTEGER DEFAULT 0, pending INTEGER DEFAULT 0,
      UNIQUE (uid,bot,address), FOREIGN KEY (uid,bot) REFERENCES bots(uid,id) ON DELETE CASCADE
    ) STRICT;
    CREATE INDEX IF NOT EXISTS watch_due ON watches(nextAt);
  `)
  let timer, stopped = false, ticking = false
  const urlOf = row => open(tag(row), row.source)

  function list(uid, bot) {
    return all('SELECT * FROM watches WHERE uid=? AND bot=? ORDER BY rowid', uid, bot).map(row => ({
      id: row.id, url: urlOf(row), interval: row.interval, nextAt: row.nextAt, lastAt: row.lastAt,
      changedAt: row.changedAt, truncated: !!row.truncated, pending: !!row.pending,
      status: row.claim ? (row.lastAt > now() - lease ? 'checking' : 'failed') : row.status,
    }))
  }

  // Keep the live turn last while an assistant is busy. A durable pending flag
  // and a single transaction make the notice safe across process restarts.
  function publish(row) {
    db.exec('BEGIN IMMEDIATE')
    try {
      const claimed = run(`UPDATE watches SET pending=0 WHERE uid=? AND bot=? AND id=? AND pending=1
        AND NOT EXISTS (SELECT 1 FROM turns WHERE uid=watches.uid AND bot=watches.bot
          AND status IN ('running','waiting','remote'))`, row.uid, row.bot, row.id)
      if (claimed.changes) {
        // The input bubble renders plain text. Never put source content in
        // Markdown or in recent model context (brief=1).
        run(`INSERT INTO turns (id,uid,bot,input,output,created,status,brief)
          VALUES (?,?,?,?,?,?,'done',1)`, randomUUID(), row.uid, row.bot,
          'پایش صفحه\n' + urlOf(row), 'متن این صفحه از آخرین بررسی موفق تغییر کرده.', now())
      }
      db.exec('COMMIT')
    } catch (error) { db.exec('ROLLBACK'); throw error }
  }

  async function inspect(row, mode) {
    const { id, uid, bot, nextAt, interval } = row
    const at = now(), claim = randomUUID()
    // Reserve the next occurrence before I/O. A manual check also takes the
    // current occurrence if it is already due. Late results require our nonce.
    const next = nextAt > at ? nextAt : at + periods[interval]
    const manual = mode === 'manual'
    const claimed = get(`UPDATE watches SET nextAt=?,claim=?,lastAt=?,manualAt=COALESCE(?,manualAt)
      WHERE uid=? AND bot=? AND id=? AND nextAt=? AND (claim IS NULL OR lastAt<=?)
        AND (?=0 OR manualAt IS NULL OR manualAt<=?) RETURNING digest`,
      next, claim, at, manual ? at : null, uid, bot, id, nextAt, at - lease, Number(manual), at - 30000)
    if (!claimed) fail(409, 'بررسی در جریانه یا تازه انجام شده. بین بررسی‌های دستی ۳۰ ثانیه صبر کن.')
    let page
    try {
      page = await read({ url: urlOf(row) })
      if (typeof page?.text !== 'string' || !page.text.trim()) throw Error()
    } catch {
      if (!stopped) {
        if (mode === 'initial') run('DELETE FROM watches WHERE id=? AND claim=?', id, claim)
        else run("UPDATE watches SET claim=NULL,status='failed' WHERE id=? AND claim=?", id, claim)
      }
      fail(502, 'صفحه خوانده نشد. لینک مستقیم و عمومی یک صفحهٔ متنی رو بررسی کن.')
    }
    if (stopped) return
    const digest = hash(id, page.text.slice(0, 8000).replace(/\s+/gu, ' ').trim())
    const status = !claimed.digest ? 'baseline' : digest === claimed.digest ? 'unchanged' : 'changed'
    const changed = status === 'changed'
    const done = run(`UPDATE watches SET claim=NULL,status=?,digest=?,truncated=?,
      changedAt=COALESCE(?,changedAt),pending=MAX(pending,?)
      WHERE uid=? AND bot=? AND id=? AND claim=?`,
      status, digest, Number(!!page.truncated || page.text.length > 8000),
      changed ? now() : null, Number(changed), uid, bot, id, claim)
    if (!done.changes) fail(409, 'این بررسی دیگه فعال نیست.')
    if (changed) publish(row)
    return { id, status }
  }

  async function add(uid, body) {
    const { bot, url: raw, interval } = create.parse(body)
    if (!get('SELECT 1 FROM bots WHERE uid=? AND id=?', uid, bot)) fail(404, 'این دستیار پیدا نشد.')
    const url = source(raw)
    const id = randomUUID()
    const result = run(`INSERT INTO watches(id,uid,bot,source,address,interval,nextAt,status)
      SELECT ?,?,?,?,?,?,?,'pending' WHERE (SELECT COUNT(*) FROM watches WHERE uid=?)<8
      ON CONFLICT(uid,bot,address) DO NOTHING`,
      id, uid, bot, seal(tag({ uid, bot, id }), url), hash(uid, bot, url), interval, now() + periods[interval], uid)
    if (!result.changes) fail(409, 'این صفحه قبلاً ثبت شده یا ظرفیت ۸ صفحهٔ این حساب پر شده.')
    return inspect(get('SELECT * FROM watches WHERE id=?', id), 'initial')
  }

  async function check(uid, body) {
    const { bot, id } = target.parse(body)
    const row = get('SELECT * FROM watches WHERE uid=? AND bot=? AND id=?', uid, bot, id)
    if (!row) missing()
    return inspect(row, 'manual')
  }

  function remove(uid, body) {
    const { bot, id } = target.parse(body)
    if (!run('DELETE FROM watches WHERE uid=? AND bot=? AND id=?', uid, bot, id).changes) missing()
    return { ok: true }
  }

  async function tick() {
    if (stopped || ticking) return
    ticking = true
    try {
      for (const row of all('SELECT * FROM watches WHERE pending=1')) publish(row)
      const due = all('SELECT * FROM watches WHERE nextAt<=? ORDER BY nextAt,rowid', now())
      for (const row of due) {
        if (stopped) break
        try { await inspect(row, 'scheduled') }
        catch (error) { if (!error.public) throw error }
      }
    } finally { ticking = false }
  }

  function start() {
    if (!timer) {
      stopped = false
      const poll = () => tick().catch(() => console.error('Watch scheduling error'))
      poll()
      timer = setInterval(poll, 30000).unref()
    }
    return () => { stopped = true; clearInterval(timer); timer = null }
  }
  return { list, add, check, remove, tick, start }
}
