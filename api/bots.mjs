import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { fail } from './store.mjs'
import { isSecret } from './tools.mjs'

const text = max => z.string().max(max).refine(s => s.isWellFormed())
  .regex(/^[^\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u202a-\u202e\u2066-\u2069]*$/u)
const profile = z.strictObject({
  name: text(40).trim().regex(/^[^\r\n\t\u2028\u2029]+$/u).regex(/[^\s\p{Cf}]/u),
  role: z.enum(['assistant', 'writer', 'developer', 'researcher']),
  instructions: text(2000),
})
const create = profile.partial({ instructions: true })
const edit = profile.extend({ id: z.string().min(1).max(60) })
const sensitive = value => isSecret(value) ||
  /\bBearer\s+\S{12,}|(?:password|api[_ -]?key|رمز عبور)\s*[:=]\s*\S+/iu.test(value)

function parse(schema, body) {
  const parsed = schema.safeParse(body)
  if (!parsed.success) fail(400, 'اسم تا ۴۰ نویسه، نقش معتبر و دستور تا ۲۰۰۰ نویسه وارد کن.')
  const { name, instructions = '' } = parsed.data
  if (sensitive(name) || sensitive(instructions)) fail(400, 'رمز یا کلید رو توی مشخصات دستیار ننویس.')
  return parsed.data
}

export function createBot(store, uid, body) {
  const { name, role, instructions = '' } = parse(create, body)
  const id = randomUUID()
  const result = store.run(`INSERT INTO bots (uid,id,name,role,instructions)
    SELECT ?,?,?,?,? WHERE (SELECT COUNT(*) FROM bots WHERE uid=?) < 32`,
    uid, id, name, role, instructions, uid)
  if (!result.changes) fail(400, 'ظرفیت دستیارها پر شده.')
  return { id }
}

export function updateBot(store, uid, body) {
  const { id, name, role, instructions } = parse(edit, body)
  // Keep the idle check and update atomic. Preserve the ID used by history and routines.
  const result = store.run(`UPDATE bots SET name=?,role=?,instructions=?
    WHERE uid=? AND id=? AND NOT EXISTS (
      SELECT 1 FROM turns WHERE uid=bots.uid AND bot=bots.id AND status IN ('running','waiting','remote')
    )`, name, role, instructions, uid, id)
  if (!result.changes) {
    if (!store.get('SELECT 1 FROM bots WHERE uid=? AND id=?', uid, id)) fail(404, 'این دستیار پیدا نشد.')
    fail(409, 'برای ویرایش، صبر کن کار جاری تموم بشه یا متوقفش کن.')
  }
  return { id }
}
