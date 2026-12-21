import { createHash, randomBytes } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'

const digest = value => createHash('sha256').update(value).digest('hex')
const unavailable = 'نتونستم جواب بدم. کمی بعد دوباره امتحان کن.'
const instructions = 'برای اتصال، دستور یک‌بارمصرف را از تنظیمات حساب خودت بگیر و همین‌جا بفرست.'

function directMessage(message) {
  return message?.chat?.type === 'private' && Number.isSafeInteger(message.chat.id)
    && message.chat.id > 0 && message.from?.id === message.chat.id && !message.from.is_bot
    && !message.forward_origin && !message.sender_chat && !message.business_connection_id
    && !message.via_bot && typeof message.text === 'string' && message.text.length <= 8192
    && Math.abs(Date.now() - message.date * 1000) <= 300000
}

function* chunks(reply) {
  const text = typeof reply === 'string' && reply.trim() ? reply.trim() : unavailable
  let index = 0
  for (let n = 0; index < text.length && n < 4; n++) {
    let end = index + 4000
    if (/[\uD800-\uDBFF]/.test(text[end - 1])) end--
    const suffix = n === 3 && end < text.length ? '\n…' : ''
    const part = text.slice(index, end)
    if (part.trim()) yield part + suffix
    index = end
  }
}

export function createTelegram(db, { token, fetch, username = null }) {
  const bot = /^(\d+):[a-zA-Z0-9_-]+$/.exec(token)?.[1]
  db.exec([
    'CREATE TABLE IF NOT EXISTS channel_telegram (user_id TEXT PRIMARY KEY NOT NULL, bot TEXT NOT NULL,',
    'code_hash TEXT UNIQUE, expires INTEGER, chat_id INTEGER, binding TEXT, UNIQUE(bot,chat_id));',
    'CREATE TABLE IF NOT EXISTS channel_offset (bot TEXT PRIMARY KEY, next INTEGER, updated INTEGER);',
  ].join(' '))
  const binding = db.prepare('SELECT user_id, binding FROM channel_telegram WHERE bot=? AND chat_id=?')
  const stored = db.prepare('SELECT chat_id FROM channel_telegram WHERE bot=? AND user_id=?')

  function status(userId) {
    return { configured: Boolean(bot), connected: Boolean(bot && stored.get(bot, userId)?.chat_id), username }
  }

  function link(userId) {
    if (!bot) throw Object.assign(new Error('ربات تلگرام هنوز راه‌اندازی نشده است.'), { public: true, status: 400 })
    if (status(userId).connected) throw Object.assign(new Error('برای تغییر حساب، ابتدا اتصال تلگرام را قطع کن.'), { public: true, status: 409 })
    const code = randomBytes(18).toString('base64url')
    const expiresAt = Date.now() + 300000
    db.prepare('INSERT OR REPLACE INTO channel_telegram (user_id,bot,code_hash,expires) VALUES (?,?,?,?)')
      .run(userId, bot, digest(code), expiresAt)
    return { code, expiresAt, command: '/start ' + code }
  }

  function disconnect(userId) {
    db.prepare('DELETE FROM channel_telegram WHERE user_id=?').run(userId)
  }

  function pair(chatId, text) {
    const code = /^\/start\s+([\w-]{24})$/.exec(text)?.[1]
    if (!code) return instructions
    const linked = db.prepare('UPDATE OR IGNORE channel_telegram SET chat_id=?, binding=?, code_hash=NULL, expires=NULL '
      + 'WHERE bot=? AND code_hash=? AND expires>? AND chat_id IS NULL')
      .run(chatId, randomBytes(16).toString('hex'), bot, digest(code), Date.now())
    return linked.changes ? 'وصل شدی. چه کاری برات انجام بدم؟ برای قطع اتصال، /stop را بفرست.' : instructions
  }

  let running = false
  function start(onText) {
    if (!bot) return () => {}
    if (running) throw new Error('ربات تلگرام از قبل در حال اجراست.')
    running = true
    const controller = new AbortController()
    const { signal } = controller
    async function call(method, body) {
      const response = await fetch('https://api.telegram.org/bot' + token + '/' + method, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body), redirect: 'error',
        signal: AbortSignal.any([signal, AbortSignal.timeout(35000)]),
      })
      const data = await response.json()
      if (!response.ok || !data.ok) throw new Error('Telegram API')
      return data.result
    }

    async function handle(message) {
      const chatId = message.chat.id
      const text = message.text.trim()
      if (!text || signal.aborted) return
      const account = binding.get(bot, chatId)
      let reply
      let verifyBinding = false
      if (/^\/start\b/i.test(text)) {
        reply = account ? 'این گفت‌وگو قبلاً وصل شده. برای قطع اتصال، /stop را بفرست.' : pair(chatId, text)
      } else if (text === '/stop' && account) {
        disconnect(account.user_id)
        reply = 'اتصال تلگرام قطع شد.'
      } else if (account) {
        verifyBinding = true
        try {
          reply = /^\/bug(?:\s|$)/i.test(text)
            ? await onText(account.user_id, text, Number.isSafeInteger(message.message_id) ? account.binding + ':' + message.message_id : null)
            : await onText(account.user_id, text)
        }
        catch { reply = unavailable }
      } else {
        return
      }

      for (const part of chunks(reply)) {
        // Disconnecting during generation must suppress the pending reply.
        if (signal.aborted || (verifyBinding && binding.get(bot, chatId)?.binding !== account.binding)) return
        await call('sendMessage', {
          chat_id: chatId, text: part, link_preview_options: { is_disabled: true }, protect_content: true,
        })
      }
    }

    async function poll() {
      const last = db.prepare('SELECT next, updated FROM channel_offset WHERE bot=?').get(bot)
      let offset = last?.next ?? 0
      let updated = last?.updated ?? 0
      let delay = 1000
      while (!signal.aborted) {
        try {
          // Telegram can choose a fresh random update ID after a week without updates.
          if (Date.now() - updated > 6 * 86400000) offset = 0
          const updates = await call('getUpdates', { offset, limit: 10, timeout: 25, allowed_updates: ['message'] })
          const chats = new Map()
          for (const update of updates) {
            if (signal.aborted) return
            if (!Number.isSafeInteger(update.update_id) || update.update_id < offset) continue
            // Claim before execution to avoid replaying a tool call on crash/restart.
            offset = update.update_id + 1
            updated = Date.now()
            db.prepare('INSERT OR REPLACE INTO channel_offset(bot,next,updated) VALUES (?,?,?)')
              .run(bot, offset, updated)
            if (!directMessage(update.message)) continue
            const id = update.message.chat.id
            if (!chats.has(id)) chats.set(id, [])
            chats.get(id).push(update.message)
          }
          await Promise.all([...chats.values()].map(async messages => {
            for (const message of messages) {
              try { await handle(message) } catch {
                if (!signal.aborted) console.warn('Telegram reply failed.')
              }
            }
          }))
          delay = 1000
        } catch {
          if (signal.aborted) return
          if (delay === 1000) console.warn('Telegram polling failed. Check bot credentials, webhook and connectivity.')
          await sleep(delay, undefined, { signal }).catch(() => {})
          delay = Math.min(30000, delay * 2)
        }
      }
    }
    if (!username) void call('getMe', {}).then(info => {
      if (String(info.id) === bot && /^[a-zA-Z0-9_]{5,32}$/.test(info.username)) username = info.username
    }).catch(() => {}) // The user can still paste /start in a known private chat.
    void poll().finally(() => { running = false })
    return () => controller.abort()
  }

  async function notify(userId, text) {
    if (!bot || typeof userId !== 'string' || !userId || typeof text !== 'string' || !text.trim()) {
      return { sent: false }
    }
    const row = db.prepare('SELECT chat_id, binding FROM channel_telegram WHERE bot=? AND user_id=?').get(bot, userId)
    if (!row?.chat_id) return { sent: false }
    for (const part of chunks(text)) {
      if (binding.get(bot, row.chat_id)?.binding !== row.binding) return { sent: false }
      let response
      try {
        response = await fetch('https://api.telegram.org/bot' + token + '/sendMessage', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            chat_id: row.chat_id,
            text: part,
            link_preview_options: { is_disabled: true },
            protect_content: true,
          }),
          redirect: 'error',
          signal: AbortSignal.timeout(25000),
        })
      } catch (err) {
        const netCode = err?.code || err?.cause?.code
        const preConnect = ['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN'].includes(netCode)
        throw Object.assign(new Error('Telegram network error'), {
          status: 503,
          rejected: preConnect,
          ambiguous: !preConnect,
          cause: err,
        })
      }
      let data = null
      try { data = await response.json() } catch {}
      if (!response.ok || !data?.ok) {
        const status = response.status >= 400 ? response.status : 502
        throw Object.assign(new Error('Telegram API ' + status), {
          status,
          rejected: true,
        })
      }
    }
    return { sent: true }
  }

  return { status, link, disconnect, start, notify }
}
