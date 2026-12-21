import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { fail } from './store.mjs'

const threadId = z.uuid()

export function createThreads(store) {
  const { db, get, all, run } = store

  function requireBot(uid, bot) {
    if (typeof uid !== 'string' || typeof bot !== 'string' ||
        !get('SELECT 1 FROM bots WHERE uid=? AND id=?', uid, bot))
      fail(404, 'این دستیار پیدا نشد.')
  }

  function list(uid, bot) {
    requireBot(uid, bot)
    // The title comes from the first message, even when several messages
    // share the same timestamp. SQLite substr counts Unicode code points.
    return all(`WITH history AS (
      SELECT thread, created, rowid AS seq,
        first_value(substr(input,1,80)) OVER (PARTITION BY thread ORDER BY created,rowid) AS title
      FROM turns WHERE uid=? AND bot=? AND thread<>''
    )
    SELECT thread AS id, title, max(created) AS created, count(*) AS count
    FROM history GROUP BY thread,title ORDER BY created DESC,max(seq) DESC`, uid, bot)
      .map(row => ({ ...row }))
  }

  function switchTo(uid, bot, thread = null) {
    if (thread !== null && !threadId.safeParse(thread).success)
      fail(400, 'شناسهٔ گفت‌وگو معتبر نیست.')
    db.exec('BEGIN IMMEDIATE')
    try {
      requireBot(uid, bot)
      if (get(`SELECT 1 FROM turns WHERE uid=? AND bot=?
          AND status IN ('running','waiting','remote','replying')`, uid, bot))
        fail(409, 'برای تغییر گفت‌وگو صبر کن کار جاری تموم بشه یا متوقفش کن.')
      if (thread !== null && !get('SELECT 1 FROM turns WHERE uid=? AND bot=? AND thread=?', uid, bot, thread))
        fail(404, 'این گفت‌وگو پیدا نشد.')

      // Move only the conversation marker so every turn keeps its identity
      // and its linked files, projects and approvals.
      run("UPDATE turns SET thread=? WHERE uid=? AND bot=? AND thread=''", randomUUID(), uid, bot)
      if (thread !== null)
        run("UPDATE turns SET thread='' WHERE uid=? AND bot=? AND thread=?", uid, bot, thread)
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }

  return { list, switchTo }
}
