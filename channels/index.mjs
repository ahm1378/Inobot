import { createGmail } from './gmail.mjs'
import { createTelegram } from './telegram.mjs'

/** userId always comes from an authenticated web session or a linked Telegram chat. */
export function createChannels(db, {
  env = process.env, fetch = globalThis.fetch, baseUrl = env.BASE_URL, secret = env.MASTER_SECRET,
} = {}) {
  const gmail = createGmail(db, { env, fetch, baseUrl, secret })
  const telegram = createTelegram(db, { token: env.TELEGRAM_BOT_TOKEN, fetch })
  return channelMethods(gmail, telegram)
}

export function channelMethods(gmail, telegram) {
  return {
    status(userId) {
      return { gmail: gmail.status(userId), telegram: telegram.status(userId) }
    },
    gmailAuth: gmail.auth,
    gmailCallback: gmail.callback,
    gmailSearch: gmail.search,
    gmailRead: gmail.read,
    gmailJobAlerts: gmail.jobAlerts,
    gmailDraft: gmail.draft,
    gmailReview: gmail.review,
    gmailSend: gmail.send,
    calendarEvents: gmail.calendarEvents,
    driveSearch: gmail.driveSearch,
    telegramLink: telegram.link,
    telegramNotify: telegram.notify,
    startTelegram: telegram.start,
    async disconnect(userId, channel) {
      if (channel === 'gmail') return gmail.disconnect(userId)
      if (channel === 'telegram') return telegram.disconnect(userId)
      throw new Error('این اتصال را نمی‌شناسم.')
    },
  }
}
