import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { fail } from './store.mjs'
import { isSecret } from './tools.mjs'
import { guardComputerText } from './computer-url.mjs'

const text = max => z.string().max(max).trim().min(1)
  .refine(value => value.isWellFormed() && /[^\s\p{Cf}]/u.test(value))
  .regex(/^[^\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u202a-\u202e\u2066-\u2069]*$/u)
const title = text(80).regex(/^[^\r\n\t\u2028\u2029]+$/u)
const schema = z.strictObject({
  id: z.uuid().optional(), sourceTurn: z.uuid().optional(), title, prompt: text(16000),
  demonstration: z.enum(['browser', 'computer', 'cloud']).optional(),
}).refine(({id, sourceTurn, demonstration}) => [id, sourceTurn, demonstration].filter(Boolean).length <= 1)
const sensitive = value => isSecret(value) ||
  /\bBearer\s+\S{12,}|(?:password|api[_ -]?key|رمز عبور)\s*[:=]\s*\S+/iu.test(value)

function checkDemo(item) {
  if (!item.demonstration) return
  guardComputerText(item.title)
  guardComputerText(item.prompt)
  if (item.screen === 'computer' && item.prompt.length > 3500)
    fail(400, 'متن مهارت کامپیوتر شخصی حداکثر ۳۵۰۰ نویسه جا داره.')
}

export function createPlaybooks(store) {
  const { db, all, get, run, seal, open } = store
  db.exec(`
    CREATE TABLE IF NOT EXISTS playbooks (
      id TEXT PRIMARY KEY, uid TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      updated INTEGER NOT NULL, data BLOB NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS playbook_owner ON playbooks(uid, updated);
  `)
  const tag = (uid, id) => 'playbooks/' + uid + '/' + id

  function list(uid) {
    return all('SELECT id,data FROM playbooks WHERE uid=? ORDER BY updated DESC,rowid DESC', uid)
      .map(({ id, data }) => ({ id, ...open(tag(uid, id), data) }))
  }

  function observedTask(uid, turn) {
    // Only the server's visible activity labels. No answers, tool arguments or results.
    const row = get("SELECT screen,events FROM turns WHERE uid=? AND id=? AND status='done'", uid, turn)
    if (!row) fail(404, 'پیام تکمیل‌شده پیدا نشد.')
    const steps = [...new Set(JSON.parse(row.events))].filter(step =>
      step !== 'درخواست نامعتبر اجرا نشد' && title.safeParse(step).success && !sensitive(step))
    return row.screen==='computer' ? {steps,screen:row.screen} : {steps}
  }

  function save(uid, body) {
    const parsed = schema.safeParse(body)
    if (!parsed.success) fail(400, 'نام مهارت تا ۸۰ و متن دستور تا ۱۶ هزار نویسه جا داره.')
    const { id, title, prompt, sourceTurn, demonstration } = parsed.data
    if (sensitive(title) || sensitive(prompt)) fail(400, 'رمز و کلید دسترسی رو در مهارت ذخیره نکن.')
    if (id) {
      const row = get('SELECT data FROM playbooks WHERE uid=? AND id=?', uid, id)
      if (!row) fail(404, 'این مهارت پیدا نشد.')
      const item = { ...open(tag(uid, id), row.data), title, prompt }
      checkDemo(item)
      const result = run('UPDATE playbooks SET updated=?,data=? WHERE uid=? AND id=?',
        Date.now(), seal(tag(uid, id), item), uid, id)
      if (!result.changes) fail(404, 'این مهارت پیدا نشد.')
      return { id, ...item }
    }

    const key = randomUUID()
    const item = { title, prompt, ...(sourceTurn ? observedTask(uid, sourceTurn) : {steps:[]}) }
    // A user-selected destination only. It cannot grant permissions or contribute
    // server-observed steps. The reviewed prompt is the entire procedure.
    if (demonstration) {
      item.demonstration = true
      item.screen = demonstration
      checkDemo(item)
    }
    const result = run(`INSERT INTO playbooks(id,uid,updated,data)
      SELECT ?,?,?,? WHERE (SELECT COUNT(*) FROM playbooks WHERE uid=?) < 32`,
      key, uid, Date.now(), seal(tag(uid, key), item), uid)
    if (!result.changes) fail(409, 'برای هر حساب تا ۳۲ مهارت شخصی می‌تونی بسازی.')
    return { id: key, ...item }
  }

  function remove(uid, id) {
    return typeof id === 'string' && run('DELETE FROM playbooks WHERE uid=? AND id=?', uid, id).changes === 1
  }
  return { list, save, remove }
}
