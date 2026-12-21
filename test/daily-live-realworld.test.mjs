import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createApp } from '../api/server.mjs'

async function startTestApp(opts = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'hamrah-daily-live-rw-'))
  const port = 28100 + Math.floor(Math.random() * 1400)
  const baseUrl = `http://127.0.0.1:${port}`
  const app = createApp(
    {
      DATA_DIR: dir,
      BASE_URL: baseUrl,
      MAX_USERS: '16',
    },
    opts,
  )
  await new Promise((resolve) => app.server.listen(port, '127.0.0.1', resolve))

  let adminClient = null
  async function createClient(username) {
    let cookie = ''
    async function req(method, path, body = null, { rawBuffer = false } = {}) {
      const headers = { Origin: baseUrl }
      if (cookie) headers.Cookie = cookie
      if (body !== null) headers['Content-Type'] = 'application/json'
      const res = await fetch(`${baseUrl}${path}`, {
        method,
        headers,
        body: body !== null ? JSON.stringify(body) : undefined,
      })
      const sc = res.headers.get('set-cookie')
      if (sc) cookie = sc.split(';')[0]
      if (rawBuffer) {
        return { status: res.status, headers: res.headers, buffer: Buffer.from(await res.arrayBuffer()) }
      }
      const text = await res.text()
      let data = null
      try {
        data = JSON.parse(text)
      } catch {
        data = text
      }
      return { status: res.status, data }
    }
    let inviteCode
    if (adminClient) {
      const inv = await adminClient.req('POST', '/api/invite', {})
      inviteCode = inv.data.url.split('#invite=')[1]
    }
    const reg = await req('POST', '/api/register', {
      name: username,
      password: 'Password12345!',
      ...(inviteCode ? { code: inviteCode } : {}),
    })
    assert.equal(reg.status, 200)
    const me = await req('GET', '/api/me')
    const botId = me.data.bots?.[0]?.id || 'assistant'
    const client = { req, botId }
    if (!adminClient) adminClient = client
    return client
  }

  return {
    app,
    baseUrl,
    createClient,
    cleanup: async () => {
      await new Promise((resolve) => app.server.close(resolve))
      try {
        app.store.db.close()
      } catch {}
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

test('Real SQLite Ledgers (CASH, BILL, SHIP) persist across natural chat turns', async () => {
  const srv = await startTestApp()
  try {
    const u = await srv.createClient('ledger_owner')

    // 1. CASH multi-turn ledger: budget cap -> purchase + self-transfer -> refund + split
    const c1 = await u.req('POST', '/api/chat', {
      bot: u.botId,
      input: 'سقف بودجه این ماهم ۱۰ میلیون تومان است و ۱,۲۰۰,۰۰۰ تومان خرید سوپرمارکت مشترک داشتم.',
    })
    assert.equal(c1.status, 200)
    assert.match(c1.data.outputFa, /۱٬۲۰۰٬۰۰۰ تومان/)

    const c2 = await u.req('POST', '/api/chat', {
      bot: u.botId,
      input: 'خرج امروز: ۲ میلیون تومان انتقال بین دو حساب خودم زدم و ۸۰۰ هزار تومان خرید میوه داشتم.',
    })
    assert.equal(c2.status, 200)
    // Self-transfer (2,000,000) excluded from netSpend -> netSpend = 1,200,000 + 800,000 = 2,000,000!
    assert.match(c2.data.outputFa, /خرج خالص ۲٬۰۰۰٬۰۰۰ تومان/)
    assert.match(c2.data.outputFa, /انتقال داخلی حذف‌شده از خرج: ۲٬۰۰۰٬۰۰۰ تومان/)

    const c3 = await u.req('POST', '/api/chat', {
      bot: u.botId,
      input: 'از خرید قبلی ۲۰۰ هزار تومان به حسابم برگشت خورد؛ حالا خرج این ماه رو بین ۲ نفر تقسیم کن.',
    })
    assert.equal(c3.status, 200)
    // Net = 2,000,000 - 200,000 = 1,800,000; split / 2 = 900,000; remaining budget = 8,200,000
    assert.match(c3.data.outputFa, /خرج خالص ۱٬۸۰۰٬۰۰۰ تومان/)
    assert.match(c3.data.outputFa, /۹۰۰٬۰۰۰ تومان/)
    assert.match(c3.data.outputFa, /۸٬۲۰۰٬۰۰۰ تومان باقی مانده/)

    // 2. BILL multi-turn Rial/Toman dedup + previous_home separation + paid mark
    const b1 = await u.req('POST', '/api/chat', {
      bot: u.botId,
      input: 'پیامک قبض برق شناسه 99887766 مبلغ ۳,۵۰۰,۰۰۰ ریال آمده است.',
    })
    assert.equal(b1.status, 200)
    assert.match(b1.data.outputFa, /۳۵۰٬۰۰۰ تومان/)

    const b2 = await u.req('POST', '/api/chat', {
      bot: u.botId,
      input: 'قبض برق شناسه 99887766 مبلغ ۳۵۰ هزار تومان را دوباره دیدم.',
    })
    assert.equal(b2.status, 200)
    // Deduplicated to 1 subscription!
    assert.match(b2.data.outputFa, /۱ اشتراک مجزا/)

    const b3 = await u.req('POST', '/api/chat', {
      bot: u.botId,
      input: 'قبض برق خونه قبلی شناسه 11223344 مبلغ ۲۰۰ هزار تومان است.',
    })
    assert.equal(b3.status, 200)
    assert.match(b3.data.outputFa, /۲ اشتراک مجزا/)
    assert.match(b3.data.outputFa, /۵۵۰٬۰۰۰ تومان/)

    // 3. SHIP multi-turn carrier tracking registry
    const s1 = await u.req('POST', '/api/chat', {
      bot: u.botId,
      input: 'کد رهگیری مرسوله تیپاکس من 445566778899 است.',
    })
    assert.equal(s1.status, 200)
    const caseShip = (await u.req('GET', `/api/daily/cases/${s1.data.dailyCaseId}`)).data.case
    assert.equal(caseShip.card.handoffUrl, 'https://tipaxco.com/tracking')
  } finally {
    await srv.cleanup()
  }
})

test('Real downloadable sanitized PDF, Chat Artifact, Owner Isolation, and Real Scheduled Reminder work end-to-end', async () => {
  const srv = await startTestApp()
  try {
    const alice = await srv.createClient('alice_doc')
    const bob = await srv.createClient('bob_other')

    const docTurn = await alice.req('POST', '/api/chat', {
      bot: alice.botId,
      input:
        'فایل PDF پاک‌سازی‌شده مدارک را با حذف کد ملی 0012345678 و شماره شبا IR120540102680020817909002 آماده کن و ۲ ساعت دیگه یادم بنداز پیگیریش کنم.',
    })
    assert.equal(docTurn.status, 200)
    const caseObj = (await alice.req('GET', `/api/daily/cases/${docTurn.data.dailyCaseId}`)).data.case
    assert.ok(caseObj.card.pdfDownloadUrl?.startsWith('/api/daily/files/'))
    assert.ok(caseObj.card.proposedReminder)

    // Download binary PDF as owner -> 200 OK, valid %PDF-, 0 secret leakage in raw stream!
    const pdfRes = await alice.req('GET', caseObj.card.pdfDownloadUrl, null, { rawBuffer: true })
    assert.equal(pdfRes.status, 200)
    assert.equal(pdfRes.headers.get('content-type'), 'application/pdf')
    const pdfLatin1 = pdfRes.buffer.toString('latin1')
    assert.ok(pdfLatin1.startsWith('%PDF-'))
    assert.equal(pdfLatin1.includes('0012345678'), false, 'National ID must be absent from PDF stream')
    assert.equal(pdfLatin1.includes('IR120540102680020817909002'), false, 'Sheba IBAN must be absent from PDF stream')

    // Other user (Bob) attempting to download Alice's PDF MUST get 404!
    const bobPdf = await bob.req('GET', caseObj.card.pdfDownloadUrl)
    assert.equal(bobPdf.status, 404)

    // Confirm real reminder -> verify it appears in `/api/reminders`!
    const remConfirm = await alice.req('POST', `/api/daily/cases/${caseObj.id}/confirm-reminder`, {})
    assert.equal(remConfirm.status, 200)
    assert.equal(remConfirm.data.ok, true)

    const remList = await alice.req('GET', `/api/reminders?bot=${encodeURIComponent(alice.botId)}`)
    assert.equal(remList.status, 200)
    assert.equal(remList.data.items.length, 1)

    // Also verify chat artifact was captured on history turn!
    const hist = await alice.req('GET', `/api/history?bot=${encodeURIComponent(alice.botId)}`)
    assert.equal(hist.status, 200)
    const latestTurn = hist.data.turns.at(-1)
    assert.ok(Array.isArray(latestTurn.artifacts) && latestTurn.artifacts.length >= 1)
  } finally {
    await srv.cleanup()
  }
})

test('Live Monitor Daemon polls live URL feed, fires edge-crossed alert into chat history once, and suppresses duplicates', async () => {
  let currentFeedPriceToman = 54_000_000
  const fakeLiveFetch = async (url) => {
    const s = String(url)
    if (s.includes('api.torob.com/v4/base-product/details/')) {
      return new Response(
        JSON.stringify({
          random_key: '11111111-2222-3333-4444-555555555555',
          name1: 'گوشی سامسونگ Galaxy S24 FE 256GB',
          price: currentFeedPriceToman,
          stock_status: 'in_stock',
          products_info: {
            result: [
              {
                shop_id: 77,
                shop_name: 'فروشگاه رسمی موبایل تهران',
                shop_name2: 'تهران',
                price: currentFeedPriceToman,
                availability: true,
                page_url: 'https://example-shop.ir/s24fe',
              },
            ],
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )
    }
    return new Response('{}', { status: 404 })
  }

  const srv = await startTestApp({ dailyLiveFetch: fakeLiveFetch, dailyLiveNetwork: true })
  try {
    const u = await srv.createClient('watch_live_user')

    // User pastes a Torob URL in chat and sets a 50,000,000 Toman watch!
    const wTurn = await u.req('POST', '/api/chat', {
      bot: u.botId,
      input:
        'این لینک https://torob.com/p/11111111-2222-3333-4444-555555555555/galaxy-s24/ هر وقت زیر ۵۰ میلیون تومان رسید بهم خبر بده.',
    })
    assert.equal(wTurn.status, 200)
    assert.match(wTurn.data.outputFa, /۵۴٬۰۰۰٬۰۰۰ تومان/)

    // Poll 1 while price is still 54M (above 50M) -> 0 alerts
    const check1 = await u.req('POST', '/api/daily/monitors/check-now', { overrideTehranHour: 14 })
    assert.equal(check1.status, 200)
    assert.equal(check1.data.deliveredAlerts.length, 0)

    // Price drops to 48,500,000 Toman!
    currentFeedPriceToman = 48_500_000
    const check2 = await u.req('POST', '/api/daily/monitors/check-now', { overrideTehranHour: 14 })
    assert.equal(check2.status, 200)
    assert.equal(check2.data.deliveredAlerts.length, 1)
    assert.match(check2.data.deliveredAlerts[0].privateBodyFa, /۴۸٬۵۰۰٬۰۰۰ تومان/)

    // Poll 3 at same 48,500,000 Toman -> already triggered, 0 duplicate alerts!
    const check3 = await u.req('POST', '/api/daily/monitors/check-now', { overrideTehranHour: 14 })
    assert.equal(check3.status, 200)
    assert.equal(check3.data.deliveredAlerts.length, 0)

    // Verify the alert actually appeared as a real assistant turn in `/api/history`!
    const hist = await u.req('GET', `/api/history?bot=${encodeURIComponent(u.botId)}`)
    const alertTurns = hist.data.turns.filter((t) => t.input.startsWith('پایش خودکار روزمره:'))
    assert.equal(alertTurns.length, 1)
    assert.match(alertTurns[0].output, /۴۸٬۵۰۰٬۰۰۰ تومان/)
  } finally {
    await srv.cleanup()
  }
})
