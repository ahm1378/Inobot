import { z } from 'zod'
import { fail } from './store.mjs'
import { channelMethods } from '../channels/index.mjs'
import { createGmail } from '../channels/gmail.mjs'
import { createTelegram } from '../channels/telegram.mjs'

const credentials = z.discriminatedUnion('channel', [
  z.strictObject({
    channel: z.literal('gmail'),
    clientId: z.string().trim().max(256).regex(/^[\w-]+\.apps\.googleusercontent\.com$/),
    clientSecret: z.string().trim().regex(/^[\w.-]{12,256}$/),
  }),
  z.strictObject({
    channel: z.literal('telegram'),
    token: z.string().trim().regex(/^[1-9]\d{0,15}:[\w-]{20,128}$/),
  }),
])

async function verifyBot(token, fetch) {
  let response, info
  try {
    response = await fetch('https://api.telegram.org/bot' + token + '/getMe', {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10000),
    })
    info = await response.json()
  } catch {
    fail(502, 'بررسی ربات تلگرام ممکن نشد. کمی بعد دوباره امتحان کن.')
  }
  const bot = info?.result
  if (!response.ok || info?.ok !== true || bot?.is_bot !== true || String(bot.id) !== token.split(':')[0] ||
      typeof bot.username !== 'string' || !/^[a-zA-Z0-9_]{5,32}$/.test(bot.username))
    fail(400, 'توکن ربات تلگرام را بررسی کن.')
  return bot.username
}

export function createChannelSetup(store, { env, baseUrl, fetch = globalThis.fetch }) {
  const { db, secret, put, read } = store
  // Treat the OAuth client pair as a unit. Never mix a partial env override with stored secrets.
  const overrides = {
    gmail: Boolean(env.GOOGLE_CLIENT_ID || env.GOOGLE_CLIENT_SECRET),
    telegram: Boolean(env.TELEGRAM_BOT_TOKEN),
  }
  function google(value) {
    const config = value ? { GOOGLE_CLIENT_ID: value.clientId, GOOGLE_CLIENT_SECRET: value.clientSecret } : env
    return createGmail(db, { env: config, fetch, baseUrl, secret })
  }
  let gmail = google(overrides.gmail ? null : read('_', 'gmail'))
  let telegram = createTelegram(db, { token: env.TELEGRAM_BOT_TOKEN || read('_', 'telegram')?.token, fetch })
  const channels = channelMethods(gmail, telegram)
  let stop, handler

  function start(onText) {
    handler = onText
    stop = telegram.start(handler)
    return () => { handler = null; stop() }
  }

  async function configure(uid, body) {
    if (!read(uid, 'owner') && !read(uid,'admin')) fail(403, 'فقط مدیر فضا می‌تواند این اتصال را راه‌اندازی کند.')
    const { channel, ...value } = credentials.parse(body)
    function requireEmpty() {
      if (overrides[channel] || read('_', channel)) fail(409, 'این سرویس قبلاً راه‌اندازی شده است.')
    }
    requireEmpty()
    const username = channel === 'telegram' ? await verifyBot(value.token, fetch) : null

    // Verification yields to other requests. Recheck while holding the SQLite write lock.
    db.exec('BEGIN IMMEDIATE')
    try {
      requireEmpty()
      put('_', channel, value)
      db.exec('COMMIT')
    } catch (e) {
      db.exec('ROLLBACK')
      throw e
    }

    if (channel === 'gmail') gmail = google(value)
    else telegram = createTelegram(db, { token: value.token, fetch, username })
    Object.assign(channels, channelMethods(gmail, telegram))
    if (channel === 'telegram' && handler) stop = telegram.start(handler)
  }
  return { channels, start, configure }
}
