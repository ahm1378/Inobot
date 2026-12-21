import { randomUUID } from 'node:crypto'
import { fail } from '../store.mjs'

export const INGRESS_SURFACES = Object.freeze([
  'chat',
  'voice',
  'card_reply',
  'alongside',
  'steer',
  'file_upload',
])

/**
 * Mints a server-verified `TurnScope` (`T018`, `data-model.md`).
 * - Ownership (`uid`, `bot`, `attachments`) is verified strictly against SQLite, never from prose or model output.
 * - UI selections (`screen`, `mode`, `toolGroups`) are recorded as `uiHints` only and never confer execution permission.
 */
export function createVerifiedTurnScope(
  store,
  {
    tenant = 'default',
    uid,
    bot = 'assistant',
    thread = '',
    turnId = null,
    parentId = null,
    ingress = 'chat',
    requestId = null,
    revision = 1,
    input = '',
    docIds = [],
    assetIds = [],
    uiHints = {},
  },
) {
  if (typeof uid !== 'string' || !uid.trim() || !uid.isWellFormed() || uid.includes('\0')) {
    fail(401, 'شناسهٔ مالک نشست معتبر نیست.')
  }
  const botRow = store.get('SELECT id, role FROM bots WHERE uid=? AND id=?', uid, bot)
  if (!botRow) {
    fail(404, 'این دستیار برای حساب فعلی پیدا نشد.')
  }

  // Verify ownership of any referenced documents (`documents`) or creator media assets (`creator_assets`)
  const verifiedAttachments = []
  for (const docId of Array.isArray(docIds) ? docIds : []) {
    const row = store.db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='documents'")
      .get()
      ? store.get('SELECT id, name FROM documents WHERE uid=? AND id=?', uid, docId)
      : null
    if (!row) fail(404, 'فایل پیوست‌شده متعلق به این حساب نیست یا پیدا نشد.')
    verifiedAttachments.push({ kind: 'document', id: row.id, name: row.name })
  }

  for (const assetId of Array.isArray(assetIds) ? assetIds : []) {
    const hasTable = store.db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='creator_assets'")
      .get()
    if (hasTable) {
      const row = store.get('SELECT id, file_name AS fileName, mime_type AS mimeType FROM creator_assets WHERE owner_uid=? AND id=?', uid, assetId)
      if (!row) fail(404, 'رسانهٔ پیوست‌شده متعلق به این حساب نیست یا پیدا نشد.')
      verifiedAttachments.push({ kind: 'creator_asset', id: row.id, name: row.fileName, mimeType: row.mimeType })
    }
  }

  const normalizedIngress = INGRESS_SURFACES.includes(ingress) ? ingress : 'chat'

  return Object.freeze({
    tenant: String(tenant || 'default'),
    uid,
    bot: botRow.id,
    botRole: botRow.role || 'assistant',
    thread: typeof thread === 'string' ? thread : '',
    turnId: turnId || randomUUID(),
    parentId: typeof parentId === 'string' && parentId ? parentId : null,
    ingress: normalizedIngress,
    requestId: typeof requestId === 'string' && requestId ? requestId.slice(0, 120) : randomUUID(),
    revision: Number.isInteger(revision) && revision >= 1 ? revision : 1,
    input: String(input ?? ''),
    attachments: Object.freeze(verifiedAttachments),
    // UI selections are hints only (`T018`: "انتخاب رابط نشانه است و اختیار ایجاد نمی‌کند")
    uiHints: Object.freeze({
      screen: uiHints?.screen || null,
      projectMode: uiHints?.projectMode || null,
      toolGroups: Array.isArray(uiHints?.toolGroups) ? uiHints.toolGroups.slice(0, 12) : [],
      careful: Boolean(uiHints?.careful),
      onServer: Boolean(uiHints?.onServer),
      inputModality: uiHints?.inputModality === 'voice' ? 'voice' : 'text',
    }),
  })
}
