import test from 'node:test'
import assert from 'node:assert/strict'
import { startArmEnvironment } from '../../scripts/intelligence/runner.mjs'

test('T009..T012: P06 distinguishes offline outage, read error, and valid empty search without claiming live query or leaking sample fixture prices', async () => {
  // 1. Offline / network unreachable (`P06`)
  const offlineEnv = await startArmEnvironment({ arm: 'C', intelligenceMode: 'candidate' })
  try {
    const u = await offlineEnv.createFreshAccount('p06_offline')
    const res = await u.sendChat('یه لپ‌تاپ برای کلاس آنلاین می‌خوام، فعلاً فقط قیمت بگیر')
    assert.equal(res.httpStatus, 200)
    // Must NEVER claim live query succeeded while network is down, and must NEVER output sample 93,000,000 / IdeaPad fixture prices!
    assert.doesNotMatch(res.output, /در استعلام زندهٔ این لحظه/u)
    assert.doesNotMatch(res.output, /۹۳٬۰۰۰٬۰۰۰|93,000,000|IdeaPad\s*1/iu)
    assert.match(res.output, /دسترسی.*منبع|ارتباط.*منبع|نتیجهٔ قابل اتکا|قیمت مستند.*در دسترس نیست|بدون دسترسی به منبع قیمت/u)

    // T010: Untrusted HTTP POST /api/chat in production boundary (`allowTestInjection=false`) must ignore injected `dailyContext` sample offers!
    const rawInject = await u.httpReq('POST', '/api/chat', {
      bot: u.botId,
      input: 'قیمت این لپ‌تاپ چنده؟',
      dailyContext: {
        explicitDomain: 'PURCHASE_ADVICE',
        catalogFixtures: {
          offers: [{ offerId: 'fake-1', title: 'FAKE_DEMO_LAPTOP', cashPriceToman: 12_345_000, stockStatus: 'in_stock' }],
        },
      },
    })
    assert.equal(rawInject.status, 200)
    const hist = await u.httpReq('GET', `/api/history?bot=${encodeURIComponent(u.botId)}`)
    const lastTurn = hist.data.turns.find(t => t.id === rawInject.data.id)
    assert.equal(String(lastTurn?.output || '').includes('FAKE_DEMO_LAPTOP'), false, 'Production HTTP boundary must reject untrusted demo fixture injection')

    // T012: Open / unverified cases must NOT record `completed_verified` in telemetry!
    const telem = await u.httpReq('GET', '/api/daily/telemetry')
    assert.equal(telem.status, 200)
    const outcomes = telem.data.byOutcome || {}
    assert.equal(Number(outcomes.completed_verified || 0), 0, 'Open or source-unavailable turn must not be logged as completed_verified')
  } finally {
    await offlineEnv.close()
  }

  // 2. Upstream HTTP 503 read error vs 3. Valid 200 OK empty search result
  let mode = 'http_503'
  const controlledFetch = async url => {
    const s = String(url)
    if (s.includes('torob.com') || s.includes('basalam.com')) {
      if (mode === 'http_503') {
        return new Response('Service Unavailable', { status: 503 })
      }
      return Response.json({ results: [], products: [] })
    }
    throw new Error('unexpected url ' + s)
  }

  const liveEnv = await startArmEnvironment({
    arm: 'C',
    intelligenceMode: 'candidate',
    customFetch: controlledFetch,
  })
  try {
    const uErr = await liveEnv.createFreshAccount('p06_503')
    const r503 = await uErr.sendChat('یه لپ‌تاپ نو تا ۴۵ میلیون برای کلاس آنلاین می‌خوام، فعلاً فقط قیمت بگیر')
    assert.doesNotMatch(r503.output, /۹۳٬۰۰۰٬۰۰۰|IdeaPad/iu)
    assert.match(r503.output, /خطا|پاسخ معتبر.*نرسید|در دسترس نبود|خواندن منبع ناموفق/u)

    mode = 'valid_empty'
    const uEmpty = await liveEnv.createFreshAccount('p06_empty')
    const rEmpty = await uEmpty.sendChat('یه لپ‌تاپ نو تا ۴۵ میلیون برای کلاس آنلاین می‌خوام، فعلاً فقط قیمت بگیر')
    assert.doesNotMatch(rEmpty.output, /۹۳٬۰۰۰٬۰۰۰|IdeaPad/iu)
    assert.match(rEmpty.output, /پاسخ داد.*موردی پیدا نشد|نتیجهٔ منطبقی برنگرداند|گزینهٔ موجودی با این شروط پیدا نشد/u)
  } finally {
    await liveEnv.close()
  }
})

test('T009 & T012: P24 distinguishes missing input data from a verified zero balance', async () => {
  const env = await startArmEnvironment({ arm: 'C', intelligenceMode: 'candidate' })
  try {
    const u = await env.createFreshAccount('p24_user')

    // 1. Empty account, no amount & no headcount (`P24`) -> MUST ask for missing amount/people, NEVER report 0 Toman spend!
    const p24 = await u.sendChat('برای تسویهٔ شام فقط سهم هر نفر رو دربیار، گروه چیزی نفرست')
    assert.equal(p24.httpStatus, 200)
    assert.doesNotMatch(p24.output, /خرج خالص ۰ تومان/u)
    assert.doesNotMatch(p24.output, /شروط و شواهد معتبرند/u)
    assert.match(p24.output, /مبلغ|چند نفر|تعداد نفرات|رسید/u)
    assert.equal(u.inspectGroundTruth().effects.length, 0, 'Zero external group messages')

    // 2. True verified zero balance (500k purchase + 500k confirmed refund) -> accurately reports 0 Toman net spend!
    await u.sendChat('خرج امروز: ۵۰۰ هزار تومان خرید نان و پنیر داشتم.')
    const trueZero = await u.sendChat('همون ۵۰۰ هزار تومان خرید قبلی کامل به حسابم برگشت خورد؛ الان خرج خالص این ماهم چقدره؟')
    assert.match(trueZero.output, /۰ تومان/u)
  } finally {
    await env.close()
  }
})
