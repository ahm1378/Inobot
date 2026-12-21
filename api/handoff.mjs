import { z } from 'zod'
import { fail } from './store.mjs'
import { isSecret } from './tools.mjs'

const request = z.strictObject({
  turn: z.uuid(),
  bot: z.string().min(1).max(60),
  input: z.string().max(16000).refine(s => s.isWellFormed() && /[^\s\p{Cf}]/u.test(s))
    .regex(/^[^\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u202a-\u202e\u2066-\u2069]*$/u),
  careful: z.boolean().optional(),
  onServer: z.boolean().optional(),
})

export function createHandoff(store, agent) {
  const { db, run, get, all } = store
  // Links contain no copies of either message. Clearing either chat removes
  // its edges without deleting messages the user sent to the other assistant.
  db.exec(`
    CREATE TABLE IF NOT EXISTS handoffs (
      uid TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      source TEXT NOT NULL REFERENCES turns(id) ON DELETE CASCADE,
      target TEXT PRIMARY KEY REFERENCES turns(id) ON DELETE CASCADE,
      CHECK(source <> target)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS handoff_source ON handoffs(source);
  `)

  function start(uid, body) {
    const parsed = request.safeParse(body)
    if (!parsed.success) fail(400, 'دستیار مقصد رو انتخاب کن و یک پیام تا ۱۶ هزار نویسه بنویس.')
    const { turn, bot, input, careful, onServer } = parsed.data
    if (isSecret(input) || /\bBearer\s+\S{12,}|(?:password|api[_ -]?key|رمز عبور)\s*[:=]\s*\S+/iu.test(input))
      fail(400, 'کلید و رمز رو از متن پیام بردار.')

    db.exec('BEGIN IMMEDIATE')
    let job
    try {
      const source = get(`SELECT t.bot FROM turns t JOIN bots b ON b.uid=t.uid AND b.id=t.bot
        WHERE t.id=? AND t.uid=? AND t.status='done'`, turn, uid)
      if (!source) fail(404, 'پیام تکمیل‌شده پیدا نشد.')
      if (source.bot === bot) fail(400, 'یک دستیار دیگه رو انتخاب کن.')
      if (!get('SELECT 1 FROM bots WHERE uid=? AND id=?', uid, bot)) fail(404, 'این دستیار پیدا نشد.')

      // A new turn always has one parent. Count distinct turns in both
      // directions so branching at an earlier answer uses the same limit.
      const linked = get(`WITH RECURSIVE chain(id) AS (
        SELECT ? UNION
        SELECT h.source FROM chain c JOIN handoffs h ON h.target=c.id WHERE h.uid=? UNION
        SELECT h.target FROM chain c JOIN handoffs h ON h.source=c.id WHERE h.uid=?
      ) SELECT count(*) AS size FROM chain`, turn, uid, uid)
      if (linked.size >= 5) fail(409, 'این کار تا چهار بار بین دستیارها جابه‌جا شده. برای ادامه یک پیام تازه بنویس.')

      // start inserts the destination synchronously and schedules work after
      // this transaction. Only the exact text reviewed by the user is sent.
      job = agent.start(uid, bot, input, careful, onServer)
      const link = run(`INSERT INTO handoffs(uid,source,target)
        SELECT uid,?,id FROM turns WHERE uid=? AND bot=? AND id=?`, turn, uid, bot, job.id)
      if (!link.changes) fail(409, 'پیام مقصد پیدا نشد.')
      db.exec('COMMIT')
      return { id: job.id, bot }
    } catch (error) {
      if (job) {
        try { agent.cancel(uid, job.id) } catch {}
      }
      db.exec('ROLLBACK')
      throw error
    }
  }

  function attach(uid, turns) {
    if (!turns.length) return turns
    const ids = turns.map(t => t.id)
    const slots = ids.map(() => '?').join(',')
    const rows = all(`SELECT h.source, s.bot AS sourceBot, sb.name AS sourceName,
        h.target, t.bot AS targetBot, tb.name AS targetName
      FROM handoffs h
      JOIN turns s ON s.id=h.source AND s.uid=h.uid
      JOIN turns t ON t.id=h.target AND t.uid=h.uid
      JOIN bots sb ON sb.uid=h.uid AND sb.id=s.bot
      JOIN bots tb ON tb.uid=h.uid AND tb.id=t.bot
      WHERE h.uid=? AND (h.source IN (${slots}) OR h.target IN (${slots}))
      ORDER BY h.rowid`, uid, ...ids, ...ids)
    const links = new Map()
    function forTurn(id) {
      if (!links.has(id)) links.set(id, { to: [] })
      return links.get(id)
    }
    for (const row of rows) {
      forTurn(row.source).to.push({ id: row.target, bot: row.targetBot, name: row.targetName })
      forTurn(row.target).from = { id: row.source, bot: row.sourceBot, name: row.sourceName }
    }
    return turns.map(turn => links.has(turn.id) ? { ...turn, handoff: links.get(turn.id) } : turn)
  }

  return { start, attach }
}
