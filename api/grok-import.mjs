import { z } from 'zod'
import { normalize, entityKey } from '../memory/language.mjs'
import { createBot } from './bots.mjs'
import { guardComputerText } from './computer-url.mjs'
import { labels, maxSelection, selectionFits, validItem } from './grok-export.mjs'
import { fail } from './store.mjs'

const selected = z.strictObject({
  confirmed: z.literal(true),
  items: z.array(z.strictObject({
    kind: z.enum(Object.keys(labels)), title: z.string().max(80).optional(), text: z.string().max(16000),
  })).min(1).max(maxSelection),
})

export function importGrok({ store, memory, playbooks }, uid, body) {
  const request = selected.safeParse(body)
  if (!request.success) fail(400, 'فقط موارد بازبینی و تأییدشده رو بفرست.')
  const { items } = request.data
  if (!selectionFits(items) || !items.every(validItem)) fail(400, 'اندازه یا محتوای موارد انتخابی معتبر نیست.')
  for (const item of items) {
    if (item.title) guardComputerText(item.title)
    guardComputerText(item.text)
  }

  const result = { bots:0, memories:0, skills:0, drafts:0, skipped:0 }
  store.db.exec('BEGIN IMMEDIATE')
  try {
    const bots = new Set(store.all('SELECT name FROM bots WHERE uid=?', uid).map(row => normalize(row.name)))
    const titles = new Set(playbooks.list(uid).map(row => normalize(row.title)))
    for (const {kind, title, text} of items) {
      if (kind === 'memory' || kind === 'fact') {
        // remember() can update an existing fact, so check the same key first.
        if (store.get('SELECT 1 FROM memory_facts WHERE owner=? AND objectKey=?', uid, entityKey('text', text))) {
          result.skipped++
          continue
        }
        memory.remember(uid, { predicate:labels[kind], object:text, source:'grok-import' })
        result.memories++
      } else {
        const names = kind === 'bot' ? bots : titles
        const key = normalize(title)
        if (names.has(key)) {
          result.skipped++
          continue
        }
        if (kind === 'bot') {
          createBot(store, uid, { name:title, role:'assistant', instructions:text })
          result.bots++
        } else {
          // A routine's text is an ordinary playbook. No triggers or schedule.
          playbooks.save(uid, { title, prompt:text })
          if (kind === 'routine') result.drafts++
          else result.skills++
        }
        names.add(key)
      }
    }
    store.db.exec('COMMIT')
    return result
  } catch (error) {
    store.db.exec('ROLLBACK')
    throw error
  }
}
