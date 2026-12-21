import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { fail } from './store.mjs'
import { isSecret } from './tools.mjs'

const uuid = z.uuid()
const filename = /^[\p{L}\p{N}][\p{L}\p{N} ._-]*\.(txt|md|csv|json|log)$/u
const control = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u202a-\u202e\u2066-\u2069]/u
const sensitive = value => isSecret(value) ||
  /\bBearer\s+\S{12,}|\bgh[pousr]_[\w-]{20,}|(?:password|api[_ -]?key|(?:access[_ -]?)?token|secret|رمز عبور)["']?\s*[:=]\s*\S+/iu.test(value)

function eligible({ name, text }, proof) {
  return proof?.verified === true && proof.name === name && proof.title === name &&
    typeof name === 'string' && name.length <= 100 && Buffer.byteLength(name) <= 240 &&
    filename.test(name) && !name.includes('..') && !sensitive(name) &&
    typeof text === 'string' && text.length <= 16000 && text.trim() && text.isWellFormed() &&
    !control.test(text) && !sensitive(text)
}

export function createArtifacts(store) {
  const { db, all, get, run, seal, open } = store
  db.exec(`
    CREATE TABLE IF NOT EXISTS artifacts (
      id TEXT PRIMARY KEY, uid TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      turn TEXT NOT NULL REFERENCES turns(id) ON DELETE CASCADE, created INTEGER NOT NULL,
      metadata BLOB NOT NULL, content BLOB NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS artifact_owner ON artifacts(uid, turn);
    CREATE INDEX IF NOT EXISTS artifact_turn ON artifacts(turn);
  `)
  const tag = (uid, turn, id) => 'artifacts/' + uid + '/' + turn + '/' + id

  // Called only by the agent after an approved desk_write has been verified.
  // Keep the accepted bytes, never fetch the possibly different current document.
  function capture(uid, turn, args, proof) {
    if (!args || !eligible(args, proof) || !uuid.safeParse(turn).success) return null
    const { name, text } = args
    const existing = list(uid, turn).find(item => item.name === name)
    if (existing) return existing.id
    const id = randomUUID()
    const key = tag(uid, turn, id)
    const metadata = seal(key + '/metadata', { name, bytes: Buffer.byteLength(text) })
    const result = run(`INSERT INTO artifacts(id,uid,turn,created,metadata,content)
      SELECT ?,uid,id,?,?,? FROM turns WHERE uid=? AND id=? AND status='running'
      AND (SELECT COUNT(*) FROM artifacts WHERE uid=?) < 100`,
      id, Date.now(), metadata, seal(key + '/content', text), uid, turn, uid)
    return result.changes ? id : null
  }

  // Replace only this turn's own unfinished workspace drafts. A failed
  // revision must leave the entire previous set of downloads intact.
  function publish(uid,turn,files,previous=[]){
    const drafts=[]
    db.exec('BEGIN IMMEDIATE')
    try{
      const names=list(uid,turn)
      for(const [name,text] of Object.entries(files)){
        const prior=names.find(f=>f.name===name)
        if(prior&&previous.includes(prior.id)){
          run("DELETE FROM artifacts WHERE uid=? AND turn=? AND id=? AND EXISTS (SELECT 1 FROM turns WHERE id=? AND uid=? AND status='running')",uid,turn,prior.id,turn,uid)
        }
        const id=capture(uid,turn,{name,text},{name,title:name,verified:true})
        if(!id||file(uid,id).text!==text||prior&&!previous.includes(prior.id)){
          db.exec('ROLLBACK')
          return null
        }
        drafts.push({id,name,verified:true})
      }
      db.exec('COMMIT')
      return drafts
    }catch(error){db.exec('ROLLBACK');throw error}
  }

  // Listing a shelf or refreshing history never reads the file bodies.
  function summaries(uid, ids) {
    const where = ids ? ' AND a.turn IN (' + ids.map(() => '?').join(',') + ')' : ''
    return all(`SELECT a.id,a.turn,a.created,a.metadata,b.name AS assistant
      FROM artifacts a JOIN turns t ON t.id=a.turn AND t.uid=a.uid
      LEFT JOIN bots b ON b.uid=t.uid AND b.id=t.bot
      WHERE a.uid=?` + where + ' ORDER BY a.created DESC,a.rowid DESC', uid, ...(ids || []))
      .map(({ metadata, ...row }) => ({ ...row, ...open(tag(uid, row.turn, row.id) + '/metadata', metadata) }))
  }

  function list(uid, turn = null) {
    if (turn !== null && !uuid.safeParse(turn).success) fail(400, 'شناسهٔ پیام معتبر نیست.')
    return summaries(uid, turn === null ? null : [turn])
  }

  function attach(uid, turns) {
    if (!turns.length) return turns
    const items = summaries(uid, turns.map(t => t.id)).reverse()
    return turns.map(turn => {
      const artifacts = items.filter(item => item.turn === turn.id)
      return artifacts.length ? { ...turn, artifacts } : turn
    })
  }

  function file(uid, id) {
    if (!uuid.safeParse(id).success) fail(400, 'شناسهٔ فایل معتبر نیست.')
    const row = get(`SELECT a.turn,a.metadata,a.content FROM artifacts a
      JOIN turns t ON t.id=a.turn AND t.uid=a.uid WHERE a.uid=? AND a.id=?`, uid, id)
    if (!row) fail(404, 'فایل پیدا نشد یا گفت‌وگو پاک شده.')
    const key = tag(uid, row.turn, id)
    return { ...open(key + '/metadata', row.metadata), text: open(key + '/content', row.content) }
  }

  function download(uid, id, res) {
    const { name, text } = file(uid, id)
    // Keep the exact CSV bytes, but avoid launching formula-like cells in a spreadsheet.
    const caution = name.endsWith('.csv') && text.normalize('NFKC').split(/[,;\t|\r\n]/u)
      .some(cell => /^[=+@-]/u.test(cell.trimStart().replace(/^"/u, '').trimStart()))
    const safeName = caution ? name + '.txt' : name
    const fallback = 'Hamrah' + safeName.slice(safeName.lastIndexOf('.'))
    res.setHeader('Content-Type', 'text/plain; charset=utf-8')
    res.setHeader('Content-Disposition', 'attachment; filename="' + fallback + '"; filename*=UTF-8\'\'' + encodeURIComponent(safeName))
    res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox")
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('Cache-Control', 'private, no-store')
    res.end(text)
  }

  /**
   * Verifies every produced deliverable by owner, readability (decryption + non-empty UTF-8),
   * creation version, and coverage of `requestedFiles` (`T052`, `contracts/evidence.md`).
   * Never marks partial deliverables as complete!
   */
  function verifyDeliverableSet(uid, turn, { requestedFiles = [] } = {}) {
    if (!uuid.safeParse(turn).success) fail(400, 'شناسهٔ پیام معتبر نیست.')
    const turnOwner = get('SELECT uid FROM turns WHERE id = ?', turn)
    if (!turnOwner || turnOwner.uid !== uid) {
      fail(404, 'این پیام یا خروجی‌های آن متعلق به حساب فعلی نیست.')
    }
    const stored = list(uid, turn)
    const verifiedFiles = []
    const corruptedFiles = []
    for (const item of stored) {
      try {
        const opened = file(uid, item.id)
        if (typeof opened.text === 'string' && opened.text.trim().length > 0 && opened.text.isWellFormed()) {
          verifiedFiles.push(opened.name)
        } else {
          corruptedFiles.push(item.name)
        }
      } catch {
        corruptedFiles.push(item.name)
      }
    }
    const verifiedSet = new Set(verifiedFiles)
    const expected = Array.isArray(requestedFiles) ? requestedFiles : []
    const missingFiles = expected.filter(f => !verifiedSet.has(f))
    const complete = corruptedFiles.length === 0 && missingFiles.length === 0 && (expected.length === 0 ? verifiedFiles.length > 0 : true)

    return {
      complete,
      deliveryStatus: complete
        ? 'complete_verified'
        : verifiedFiles.length > 0
          ? 'partial_ready'
          : 'none_ready',
      verifiedFiles,
      missingFiles,
      corruptedFiles,
      versionCount: stored.length,
    }
  }

  return { capture, publish, list, attach, file, download, verifyDeliverableSet }
}
