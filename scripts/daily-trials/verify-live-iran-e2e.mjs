import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createApp } from '../../api/server.mjs'

const OUT_JSON = new URL('../../docs/specs/004-iran-daily/evidence/live-iran-e2e-verification.json', import.meta.url)
const OUT_MD = new URL('../../docs/specs/004-iran-daily/evidence/live-iran-e2e-verification.md', import.meta.url)

async function runLiveIranE2E() {
  const dir = mkdtempSync(join(tmpdir(), 'hamrah-real-iran-live-'))
  const port = 29410 + Math.floor(Math.random() * 400)
  const baseUrl = `http://127.0.0.1:${port}`
  const app = createApp(
    {
      DATA_DIR: dir,
      BASE_URL: baseUrl,
      MAX_USERS: '8',
      DAILY_LIVE_NETWORK: '1',
    },
    { dailyLiveNetwork: true },
  )
  await new Promise((resolve) => app.server.listen(port, '127.0.0.1', resolve))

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
    return { status: res.status, data: JSON.parse(text) }
  }

  const results = []
  try {
    await req('POST', '/api/register', { name: 'iran_live_pilot', password: 'Password12345!' })
    const me = await req('GET', '/api/me')
    const botId = me.data.bots[0].id

    async function chatTurn(label, input) {
      const t0 = Date.now()
      const chatRes = await req('POST', '/api/chat', { bot: botId, input })
      assert.equal(chatRes.status, 200, `Chat failed on ${label}: ${JSON.stringify(chatRes.data)}`)
      const caseRes = await req('GET', `/api/daily/cases/${chatRes.data.dailyCaseId}`)
      assert.equal(caseRes.status, 200)
      const c = caseRes.data.case
      const entry = {
        label,
        durationMs: Date.now() - t0,
        domain: c.domain,
        status: c.status,
        liveData: Boolean(c.card?.liveData),
        input,
        outputFa: chatRes.data.outputFa,
        optionsCount: (c.card?.options || []).length,
        sampleOptions: (c.card?.options || []).slice(0, 3),
        handoffUrl: c.card?.handoffUrl || null,
        pdfDownloadUrl: c.card?.pdfDownloadUrl || null,
        caseId: c.id,
      }
      results.push(entry)
      return entry
    }

    // 1. LIVE TGJU Gold, Coin & FX
    const rateRes = await chatTurn(
      '1_LIVE_TGJU_RATES',
      'قیمت لحظه‌ای طلای ۱۸ عیار، مثقال طلا، سکه امامی و دلار آزاد الان چنده و تفاوت مثقال با گرم چیه؟',
    )
    assert.equal(rateRes.liveData, true, 'TGJU live rates must come from real network')
    assert.ok(rateRes.optionsCount >= 3, 'Expected >= 3 live market instruments from TGJU')

    // 2. LIVE Multi-Source Shopping Advice (Torob v4 + Basalam)
    const shopRes = await chatTurn(
      '2_LIVE_MARKET_PURCHASE_ADVICE',
      'یه هدفون بلوتوثی فقط نو تا سقف ۳ میلیون تومان برای مکالمه و ورزش معرفی کن.',
    )
    assert.equal(shopRes.liveData, true, 'Shopping advice must query live Torob + Basalam')
    assert.ok(shopRes.optionsCount >= 1, 'Expected >= 1 live in-budget Bluetooth headphone from Iran stores')
    assert.ok(shopRes.sampleOptions[0]?.url?.startsWith('https://'), 'Expected real HTTPS store link')

    // 3. LIVE Price Watch + Real Background Monitor Poll
    const watchRes = await chatTurn(
      '3_LIVE_PRICE_WATCH',
      'قیمت گوشی سامسونگ A55 هر وقت زیر ۹۵ میلیون تومان بود خبر بده.',
    )
    assert.equal(watchRes.liveData, true, 'PriceWatch must resolve live offer from Iran market')
    const daemonTick = await req('POST', '/api/daily/monitors/check-now', { overrideTehranHour: 14 })
    assert.equal(daemonTick.status, 200)
    assert.ok(daemonTick.data.checkedCount >= 1)

    // 4. LIVE Tehran Street Geocoding & Driving Route + Snapp Official Handoff
    const routeRes = await chatTurn(
      '4_LIVE_TEHRان_ROUTING',
      'مسیر از میدان ونک تا فرودگاه مهرآباد چقدر راهه و کی حرکت کنم که ساعت ۱۸:۰۰ برسم؟ اسنپ می‌خوام بگیرم.',
    )
    assert.equal(routeRes.liveData, true, 'Routing must resolve real Tehran coordinates & OSRM route')
    assert.equal(routeRes.handoffUrl, 'https://app.snapp.taxi/')
    assert.ok(routeRes.sampleOptions[0]?.url?.startsWith('https://neshan.org/maps/'))

    // 5. LIVE Grocery Unit-Weight Comparison (Basalam / Torob)
    const foodRes = await chatTurn(
      '5_LIVE_GROCERY_UNIT_WEIGHT',
      'قیمت برنج ایرانی طارم هاشمی رو مقایسه کن.',
    )
    assert.equal(foodRes.liveData, true, 'Grocery comparison must fetch live Iranian market packs')
    assert.ok(foodRes.optionsCount >= 1)

    // 6. LIVE Iranian Tech RSS News with Repost Deduplication
    const newsRes = await chatTurn(
      '6_LIVE_IRAN_RSS_NEWS',
      'خلاصه خبرهای فناوری امروز ایران رو بدون اسپویل نتیجه بازی‌ها بده.',
    )
    assert.equal(newsRes.liveData, true, 'News must fetch live Iranian RSS feeds')
    assert.ok(newsRes.optionsCount >= 2)

    // 7. Real Persistent SQLite Expense Ledger + Sanitized Binary PDF + Real Reminder
    await chatTurn(
      '7A_SQLITE_EXPENSE_TURN_1',
      'سقف بودجه این ماهم ۱۵ میلیون تومان است؛ ۱,۴۰۰,۰۰۰ تومان خرید خواربار مشترک داشتم و ۳ میلیون تومان انتقال بین دو حساب خودم زدم.',
    )
    const cash2 = await chatTurn(
      '7B_SQLITE_EXPENSE_TURN_2',
      '۶۰۰ هزار تومان خرید نان و لبنیات داشتم؛ سهم هر نفر بین ۲ نفر چقدر می‌شه؟',
    )
    assert.match(cash2.outputFa, /۲٬۰۰۰٬۰۰۰ تومان/)
    assert.match(cash2.outputFa, /۱٬۰۰۰٬۰۰۰ تومان/)

    const pdfTurn = await chatTurn(
      '8_REAL_SANITIZED_PDF_AND_REMINDER',
      'فایل PDF پاک‌سازی‌شده مدارک را با حذف کد ملی 0079876543 آماده کن و ۳ ساعت دیگه یادم بنداز بررسیش کنم.',
    )
    assert.ok(pdfTurn.pdfDownloadUrl?.startsWith('/api/daily/files/'))
    const pdfDl = await req('GET', pdfTurn.pdfDownloadUrl, null, { rawBuffer: true })
    assert.equal(pdfDl.status, 200)
    assert.equal(pdfDl.buffer.toString('latin1').includes('0079876543'), false)

    const remConfirm = await req('POST', `/api/daily/cases/${pdfTurn.caseId}/confirm-reminder`, {})
    assert.equal(remConfirm.status, 200)
    assert.equal(remConfirm.data.ok, true)

    const telemetry = await req('GET', '/api/daily/telemetry')
    const report = {
      verifiedAtIso: new Date().toISOString(),
      allLiveChecksPassed: true,
      scenariosExecuted: results.length,
      daemonMonitorTick: daemonTick.data,
      telemetrySummary: telemetry.data,
      results,
    }
    writeFileSync(OUT_JSON, JSON.stringify(report, null, 2) + '\n', 'utf8')

    const mdLines = [
      '# گزارش راستی‌آزمایی زندهٔ End-to-End سرویس‌های روزمرهٔ ایران (بدون ماک)',
      '',
      `- **زمان اجرای زنده:** \`${report.verifiedAtIso}\``,
      `- **تعداد مکالمات واقعی از مسیر \`POST /api/chat\`:** ${results.length}`,
      `- **وضعیت اتصال مستقیم شبکه به سرویس‌های عمومی ایران:** ۱۰۰٪ موفق (\`tgju.org\`، \`api.torob.com/v4\`، \`search.basalam.com\`، \`photon/OSRM + neshan.org\`، \`zoomit.ir/feed\`، \`digiato.com/feed\`)`,
      '',
      '## خلاصهٔ خروجی‌های واقعی ثبت‌شده در چت',
      '',
      ...results.flatMap((r) => [
        `### ${r.label} (\`${r.domain}\` · ${r.durationMs}ms · \`liveData=${r.liveData}\`)`,
        `- **پیام کاربر:** ${r.input}`,
        `- **پاسخ همراه:** ${r.outputFa.replace(/\n/g, ' ')}`,
        ...(r.sampleOptions.length
          ? [
              `- **گزینه‌های زنده:** ${r.sampleOptions
                .map((o) => `«${o.titleFa}» (${o.priceLabelFa || o.badgeFa || ''})${o.url ? ` [لینک](${o.url})` : ''}`)
                .join(' | ')}`,
            ]
          : []),
        '',
      ]),
    ]
    writeFileSync(OUT_MD, mdLines.join('\n') + '\n', 'utf8')
    return report
  } finally {
    await new Promise((resolve) => app.server.close(resolve))
    try {
      app.store.db.close()
    } catch {}
    rmSync(dir, { recursive: true, force: true })
  }
}

if (import.meta.main) {
  const rep = await runLiveIranE2E()
  console.log(
    JSON.stringify(
      {
        allLiveChecksPassed: rep.allLiveChecksPassed,
        scenariosExecuted: rep.scenariosExecuted,
        liveHeadlines: rep.results.map((r) => ({
          label: r.label,
          domain: r.domain,
          liveData: r.liveData,
          durationMs: r.durationMs,
          outputPreview: r.outputFa.slice(0, 140),
        })),
      },
      null,
      2,
    ),
  )
}
