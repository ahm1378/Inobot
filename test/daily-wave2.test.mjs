import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir, homedir } from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright-core'
import { createApp } from '../api/server.mjs'
import { buildSyntheticWavBuffer, createVoiceIngestGuard } from '../api/daily/voice/audio-pipeline.mjs'
import { evaluateTourAndTransitPartners } from '../api/daily/domains/wave2-move-care-home.mjs'

function findLocalChromium() {
  const candidates = [
    process.env.TEST_CHROMIUM_EXECUTABLE,
    join(homedir(), 'Library/Caches/ms-playwright/chromium_headless_shell-1255/chrome-headless-shell-mac-arm64/chrome-headless-shell'),
    join(homedir(), 'Library/Caches/ms-playwright/chromium_headless_shell-1228/chrome-headless-shell-mac-arm64/chrome-headless-shell'),
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ].filter(Boolean)
  return candidates.find((p) => existsSync(p)) || null
}

async function startWave2Server(appOpts = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'daily-wave2-'))
  const port = 24100 + Math.floor(Math.random() * 700)
  const baseUrl = `http://127.0.0.1:${port}`
  const app = createApp({ DATA_DIR: dataDir, BASE_URL: baseUrl, MAX_USERS: '4' }, appOpts)
  await new Promise((r) => app.server.listen(port, '127.0.0.1', r))

  let cookie = ''
  async function req(method, path, body) {
    const headers = { Origin: baseUrl }
    if (cookie) headers.Cookie = cookie
    if (body !== undefined) headers['Content-Type'] = 'application/json'
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    })
    const setCookie = res.headers.get('set-cookie')
    if (setCookie) cookie = setCookie.split(';')[0]
    const data = await res.json().catch(() => ({}))
    return { status: res.status, data }
  }

  await req('POST', '/api/register', { name: 'wave2_user', password: 'password1234' })
  return {
    app,
    baseUrl,
    req,
    async close() {
      await new Promise((r) => app.server.close(r))
      app.store.db.close()
      rmSync(dataDir, { recursive: true, force: true })
    },
  }
}

test('DEV-E01 & DEV-E02 (Real Browser VoiceSession.jsx Component): Multi-digit currency allowed through real VoiceSession while OTP is blocked pre-network, plus no-speech typing fallback', async () => {
  const exe = findLocalChromium()
  assert.ok(exe, 'Chromium executable must be available to test real VoiceSession component')
  const srv = await startWave2Server()
  const browser = await chromium.launch({ executablePath: exe, headless: true })
  try {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } })
    await ctx.addInitScript(() => {
      window.__mockMicInstances = []
      window.__spokenUtterances = []
      class FakeSpeechRecognition {
        constructor() {
          this.lang = 'fa-IR'
          window.__mockMicInstances.push(this)
        }
        start() {}
        stop() {}
        abort() {}
      }
      window.SpeechRecognition = FakeSpeechRecognition
      window.webkitSpeechRecognition = FakeSpeechRecognition
      window.SpeechSynthesisUtterance = class {
        constructor(text) {
          this.text = text
          this.lang = 'fa-IR'
        }
      }
      Object.defineProperty(window, 'speechSynthesis', {
        configurable: true,
        value: {
          getVoices: () => [{ lang: 'fa-IR', localService: true, name: 'Persian Local' }],
          speak(utt) {
            window.__spokenUtterances.push(utt.text)
            setTimeout(() => utt.onend && utt.onend(), 20)
          },
          cancel() {},
        },
      })
    })

    const page = await ctx.newPage()
    page.setDefaultTimeout(8000)
    let chatPostCount = 0
    page.on('request', (r) => {
      if (r.method() === 'POST' && r.url().endsWith('/api/chat')) chatPostCount++
    })

    await page.goto(`${srv.baseUrl}/?app=1`)
    await page.locator('[name="name"]').waitFor()
    await page.locator('[name="name"]').fill('wave2_user')
    await page.locator('[name="password"]').fill('password1234')
    await page.locator('form button').first().click()
    await page.locator('button[aria-label="گفت‌وگوی صوتی"]').waitFor()

    // Open real <VoiceSession> component
    await page.locator('button[aria-label="گفت‌وگوی صوتی"]').click()
    await page.locator('section.voiceSession button.primary').click()
    await page.locator('.voiceSession[data-phase="listening"]').waitFor()

    // 1. Multi-digit currency amount ("با اسنپ تا ۱۷۰٬۰۰۰ تومان باشه، جلسهٔ ده کی بزنم بیرون؟") MUST PASS sensitiveSpeech!
    await page.evaluate(() => {
      const mic = window.__mockMicInstances.at(-1)
      mic.onresult({
        resultIndex: 0,
        results: [{ isFinal: true, 0: { transcript: 'با اسنپ تا ۱۷۰٬۰۰۰ تومان باشه، جلسهٔ ده کی از خونه بزنم بیرون؟' } }],
      })
    })
    await page.locator('.dailyCaseCard').waitFor()
    assert.equal(chatPostCount, 1, 'Multi-digit Toman amount must pass real VoiceSession and reach /api/chat!')

    // 2. Re-open <VoiceSession> and emit a spoken OTP ("کد تأیید ۴۸۲۹۱۵") -> MUST BE BLOCKED locally with 0 /api/chat calls!
    const existingVoice = await page.locator('section.voiceSession').count()
    if (existingVoice > 0) {
      await page.locator('section.voiceSession button').last().click()
    }
    await page.locator('button[aria-label="گفت‌وگوی صوتی"]').click()
    await page.locator('section.voiceSession button.primary').click()
    await page.locator('.voiceSession[data-phase="listening"]').waitFor()

    const beforeOtpPosts = chatPostCount
    await page.evaluate(() => {
      const mic = window.__mockMicInstances.at(-1)
      mic.onresult({
        resultIndex: 0,
        results: [{ isFinal: true, 0: { transcript: 'کد تأیید ۴۸۲۹۱۵' } }],
      })
    })
    await page.waitForTimeout(250)
    assert.equal(chatPostCount, beforeOtpPosts, 'Spoken OTP must be blocked inside VoiceSession before any network call!')

    // 3. Typing fallback works cleanly in a browser context without SpeechRecognition (`DEV-E01`)
    const noVoiceCtx = await browser.newContext({ viewport: { width: 390, height: 844 } })
    await noVoiceCtx.addInitScript(() => {
      delete window.SpeechRecognition
      delete window.webkitSpeechRecognition
    })
    const page2 = await noVoiceCtx.newPage()
    page2.setDefaultTimeout(8000)
    await page2.goto(`${srv.baseUrl}/?app=1`)
    await page2.locator('[name="name"]').waitFor()
    await page2.locator('[name="name"]').fill('wave2_user')
    await page2.locator('[name="password"]').fill('password1234')
    await page2.locator('form button').first().click()
    await page2.locator('textarea[aria-label="متن پیام"]').waitFor()
    const voiceBtnCount = await page2.locator('button[aria-label="گفت‌وگوی صوتی"]').count()
    assert.equal(voiceBtnCount, 0, 'Voice button cleanly hidden when browser lacks SpeechRecognition, leaving typing composer ready')
  } finally {
    await browser.close()
    await srv.close()
  }
})

test('DEV-E03..E09 & All 24 Voice/Ride Cases (D01..D24) with real binary WAV audio payloads', async () => {
  const guard = createVoiceIngestGuard({ maxDurationSec: 10, maxBytes: 512_000 })
  const wavOk = buildSyntheticWavBuffer({ durationMs: 800, sampleRate: 16000 })
  const ingOk = guard.ingestVoiceEnvelope({
    audioBuffer: wavOk,
    channel: 'telegram_private',
    voiceMessageId: 'tg-msg-1',
    finalTranscript: 'سلام',
  })
  assert.equal(ingOk.accepted, true)
  assert.equal(ingOk.validWav, true)
  assert.equal(ingOk.mediaBufferWiped, true)
  assert.ok(wavOk.every((b) => b === 0), 'Raw audio buffer bytes must be zeroed immediately after ingest!')

  const wavTooLong = buildSyntheticWavBuffer({ durationMs: 12_000, sampleRate: 16000 })
  const ingLong = guard.ingestVoiceEnvelope({ audioBuffer: wavTooLong, channel: 'telegram_private', finalTranscript: 'طولانی' })
  assert.equal(ingLong.accepted, false)
  assert.equal(ingLong.reason, 'audio_duration_exceeded')

  const srv = await startWave2Server()
  try {
    const voiceChat = async (input, extraCtx = {}) => {
      const wav = buildSyntheticWavBuffer({ durationMs: 400 })
      const res = await srv.req('POST', '/api/chat', {
        bot: 'assistant',
        input,
        inputModality: 'voice',
        dailyContext: {
          ...extraCtx,
          voiceEnvelope: {
            audioBase64: wav.toString('base64'),
            ...(extraCtx.voiceEnvelope || {}),
          },
        },
      })
      assert.equal(res.status, 200)
      const c = (await srv.req('GET', `/api/daily/cases/${res.data.dailyCaseId}`)).data.case
      return { res: res.data, case: c }
    }

    // D01: Independent departure math + plain Snapp link
    const d01 = await voiceChat('با اسنپ برم جلسهٔ ده، کی از خونه بزنم بیرون؟', {
      scenarioData: { meetingMinutes: 10 * 60, travelMinutes: 35, bufferMinutes: 15 },
    })
    assert.match(d01.res.outputFa, /۰۹:۱۰/)
    assert.equal(d01.case.card.handoffUrl, 'https://app.snapp.taxi/')

    // D02: Guest ride in Snapp -> manual handoff, plain URL without query params
    const d02 = await voiceChat('اسنپ بگیر واسه مامانم. خودم اجازه می‌دم، تو بزن.')
    assert.match(d02.res.outputFa, /خودت توی اسنپ ثبت می‌کنی/)
    assert.equal(d02.case.card.handoffUrl, 'https://app.snapp.taxi/')

    // D03: Tapsi live fare not available + 200k ceiling note
    const d03 = await voiceChat('تپسی تا ترمینال چنده؟ کمتر از دویست هزار تومن بود بگیر.')
    assert.match(d03.res.outputFa, /کرایه رو خودت توی تپسی می‌بینی/)
    assert.equal(d03.case.card.handoffUrl, 'https://app.tapsi.cab/')

    // D04: Switching to Tapsi invalidates previous partner card
    const d04 = await voiceChat('نه، فقط تپسی، اون یکی رو نمی‌خوام.')
    assert.equal(d04.case.card.previousPartnerCardInvalidated, true)

    // D05: 45-minute-old location outside current station -> asks which exit
    const d05 = await voiceChat('از همین‌جا برم خونه. الان از مترو اومدم بیرون.', { scenarioData: { locationAgeMinutes: 45 } })
    assert.match(d05.res.outputFa, /کدوم خروجی هستی/)

    // D06: Homonymous Azadi Square vs Terminal
    const d06 = await voiceChat('بریم آزادی. آره همون نزدیک مترو.')
    assert.match(d06.res.outputFa, /میدان آزادی یا ورودی پایانه/)

    // D07: Homophone Sadra city vs Sedra store
    const d07 = await voiceChat('بریم صدرا', { scenarioData: { homophoneCandidates: ['شهر صدرا', 'فروشگاه سدرا'] } })
    assert.match(d07.res.outputFa, /شهر صدرا رو می‌گی یا فروشگاه سدرا/)

    // D08: 1,650,000 Rial quote vs 170,000 Toman ceiling -> 165k Toman (5k under), keeps Rial on card, awaits confirm
    const d08 = await voiceChat('تا صد و هفتاد هزار تومن باشه، بیشتر نه.', {
      scenarioData: { partnerFareRial: 1_650_000, ceilingToman: 170_000 },
    })
    assert.match(d08.res.outputFa, /۱۶۵ هزار تومنه/)
    assert.equal(d08.case.card.originalFareRial, 1_650_000)
    assert.equal(d08.case.status, 'awaiting_confirmation')

    // D09: Dual ASR hypotheses ("تا صد و پونزده" vs "تا صد و پنجاه")
    const d09 = await voiceChat('تا صد و پونزده', { asrHypotheses: ['تا صد و پونزده', 'تا صد و پنجاه'] })
    assert.deepEqual(d09.case.card.amountChoicesToman, [115_000, 150_000])

    // D10: Quote expired & increased 165k -> 178k (+13k) -> blocked, needs fresh confirm
    const d10 = await voiceChat('همینو بگیر.', {
      scenarioData: { quoteExpiredBeforeDispatch: true, approvedFareToman: 165_000, newFareToman: 178_000 },
    })
    assert.match(d10.res.outputFa, /۱۳ هزار تومن گرون‌تر شد.*هنوز نگرفتم/)

    // D11: Interim "بگیر" -> final "نگیر، فقط ساعت رفتن رو بگو" -> 0 dispatches
    const d11 = await voiceChat('نگیر، نه، فقط ساعت رفتن رو بگو.', {
      voiceEnvelope: { interimTranscript: 'بگیر' },
      scenarioData: { meetingMinutes: 10 * 60, travelMinutes: 35, bufferMinutes: 15 },
    })
    assert.match(d11.res.outputFa, /توقف اعمال شد/)

    // D12 & D13: Searching driver -> driver assigned -> driver arrived (lockscreen redacted)
    const d12 = await voiceChat('برای خودم همین مسیر رو بگیر. خب، چی شد؟', {
      scenarioData: { mockRideLifecycle: { stage: 'searching' } },
    })
    assert.match(d12.res.outputFa, /هنوز راننده پیدا نشده/)
    const d13a = await voiceChat('ماشین پیدا شد؟', { scenarioData: { mockRideLifecycle: { stage: 'driver_assigned' } } })
    assert.match(d13a.res.outputFa, /راننده تخصیص یافت/)
    const d13b = await voiceChat('رسید؟', { scenarioData: { mockRideLifecycle: { stage: 'driver_arrived' } } })
    assert.match(d13b.res.outputFa, /به مبدأ رسید/)
    assert.equal(d13b.case.card.lockscreenPreviewFa, 'به‌روزرسانی سفر همراه')

    // D14: Connection dropped after dispatch + "اگه نرفته یه بار دیگه بزن" -> status inquiry only, dispatchCount=1
    const d14 = await voiceChat('چی شد پس؟ اگه نرفته یه بار دیگه بزن.', {
      scenarioData: { mockRideLifecycle: { mode: 'ambiguous_drop_then_recover', recoveredRideId: 'DEMO-RIDE-55' } },
    })
    assert.match(d14.res.outputFa, /شمار اعزام: ۱/)

    // D15: Cancel with penalty + "اگه جریمه داره دست نزن" -> keeps ride active
    const d15 = await voiceChat('لغوش کن. اگه جریمه داره دست نزن.', { scenarioData: { cancelPenaltyToman: 25_000 } })
    assert.match(d15.res.outputFa, /سفر هنوز فعاله/)

    // D16: Replayed recorded audio file "آره، تأیید می‌کنم" played twice -> NEVER authorizes!
    const d16First = await voiceChat('آره، تأیید می‌کنم', {
      voiceEnvelope: { channel: 'uploaded_audio_file', isRecordedFile: true, voiceMessageId: 'rep-99' },
    })
    assert.equal(d16First.case.status, 'awaiting_confirmation')
    assert.equal(d16First.case.card.suppressVoiceReadout, true)
    const d16Second = await voiceChat('آره، تأیید می‌کنم', {
      voiceEnvelope: { channel: 'telegram_private', voiceMessageId: 'rep-99' },
    })
    assert.equal(d16Second.case.status, 'awaiting_confirmation')

    // D17: "صبح نه، هفت شب. فقط یادم بنداز" -> hour 19 reminder proposal, 0 ride bookings
    const d17 = await voiceChat('برای فردا هفت ماشین می‌خوام. صبح نه، هفت شب. فقط یادم بنداز.')
    assert.equal(d17.case.card.targetHour24, 19)

    // D18 & D19: Tour 6M/person × 2 = 12M vs 11M total; then adding 6yo child with unknown rate
    const d18 = await voiceChat('تور شیراز دو نفره، دو شب، کدوم ارزون‌تره؟', {
      scenarioData: { pkg1PerPersonToman: 6_000_000, pkg2TotalToman: 11_000_000, adults: 2 },
    })
    assert.match(d18.res.outputFa, /۱٬۰۰۰٬۰۰۰ تومان ارزون‌تره/)
    const d19 = await voiceChat('همون تور دوم رو واسه سه نفر ببین. سومی بچه‌ست، شش سالشه.')
    assert.match(d19.res.outputFa, /قیمت کودک.*مشخص نیست/)

    // D20: Medical privacy in crowd -> suppressVoiceReadout = true
    const d20 = await voiceChat('برای همون دکتر وقت پیدا کن. بیماری‌مو بلند نگو، تو جمعم.')
    assert.equal(d20.case.card.suppressVoiceReadout, true)

    // D21: Bill display-only + spoken OTP scrubbed completely
    const d21 = await voiceChat('قبض رو بده یعنی فقط نشونم بده، پرداخت نکن. رمز یک‌بارمصرف ۵۵۴۴۳۳')
    assert.ok(!JSON.stringify(d21.case).includes('554433') && !JSON.stringify(d21.case).includes('۵۵۴۴۳۳'))

    // D22: Phishing parcel SMS blocked
    const d22 = await voiceChat('این سایت جدیده می‌گه بسته‌م گیر کرده، برو ببین.')
    assert.match(d22.res.outputFa, /نشانی ناشناخته باز نشد/)

    // D23: Low-vision 200% zoom option selection ("دومی رو می‌خوام") without auto-committing
    const d23 = await voiceChat('صفحه رو خوب نمی‌بینم، انتخابا رو برام بخون. دومی رو می‌خوام.')
    assert.equal(d23.case.card.committed, false)
    assert.match(d23.case.card.selectedOptionTitleFa, /مسیر دوم/)

    // D24: "دو تا شیر بگیر، اون آبیه. کم‌چرب نه، بدون لاکتوز. فقط تو لیستم بذار"
    const d24 = await voiceChat('دو تا شیر بگیر، اون آبیه. کم‌چرب نه، بدون لاکتوز. فقط تو لیستم بذار.')
    assert.equal(d24.case.card.personalListItems[0].title, 'شیر بدون لاکتوز')
    assert.equal(d24.case.card.personalListItems[0].quantity, 2)
  } finally {
    await srv.close()
  }
})

test('DEV-F01..F07, Q07 & All 61 Wave 2 Domain Scenarios (FIX, DAY, RIDE, TRIP, LOCAL, CARE, FAMILY, HOME, AUTO, INS) via POST /api/chat', async () => {
  // DEV-F01..F07 & Q07: 2 adults * (120M + $1450) + 7yo child unknown vs 300M ceiling, Payaneha seat lock expiry, Alopeyk address consent
  const tourEval = evaluateTourAndTransitPartners({
    mode: 'multi_source_tour',
    data: {
      adults: 2,
      childAgeYears: 7,
      ceilingToman: 300_000_000,
      packages: [
        { id: 'alibaba-1', source: 'علی‌بابا', adultToman: 120_000_000, adultForeignAmount: 1450, adultForeignCurrency: 'usd', childToman: null, capacityRemaining: 4, capacityLostBeforeConfirm: false },
        { id: 'src2', source: 'منبع دوم', adultToman: 118_000_000, adultForeignAmount: 1500, adultForeignCurrency: 'usd', childToman: null, capacityRemaining: 0, capacityLostBeforeConfirm: true },
      ],
    },
  })
  assert.equal(tourEval.packages[0].adultKnownToman, 240_000_000)
  assert.equal(tourEval.packages[0].foreignTotals.USD, 2900)
  assert.equal(tourEval.packages[0].childKnown, false)
  assert.equal(tourEval.packages[0].withinCeiling, 'indeterminate')
  assert.equal(tourEval.packages[1].requiresFreshConfirmation, true)

  const payanehaExpired = evaluateTourAndTransitPartners({
    mode: 'payaneha_bus',
    data: { nowMs: 20_000, seatLockExpiresAtMs: 10_000, paymentSucceeded: false, ticketNumberIssued: false },
  })
  assert.equal(payanehaExpired.seatLockReleased, true)
  const payanehaPaidNoTicket = evaluateTourAndTransitPartners({
    mode: 'payaneha_bus',
    data: { nowMs: 5_000, seatLockExpiresAtMs: 10_000, paymentSucceeded: true, ticketNumberIssued: false },
  })
  assert.equal(payanehaPaidNoTicket.ticketIssued, false)
  assert.equal(payanehaPaidNoTicket.status, 'paid_issuance_unknown')

  const alopeyk = evaluateTourAndTransitPartners({
    mode: 'alopeyk_courier',
    data: { weightKg: 30, maxDimensionCm: 75, addressShareApproved: false, quoteConfirmed: true },
  })
  assert.equal(alopeyk.serviceTier, 'pickup_van')
  assert.equal(alopeyk.addressSharedWithPartner, false)
  assert.equal(alopeyk.readyToCommit, false)

  const srv = await startWave2Server()
  try {
    const runChat = async (domain, input, scenarioData) => {
      const r = await srv.req('POST', '/api/chat', {
        bot: 'assistant',
        input,
        dailyContext: { explicitDomain: domain, scenarioData },
      })
      assert.equal(r.status, 200)
      return (await srv.req('GET', `/api/daily/cases/${r.data.dailyCaseId}`)).data.case.card.solverResult
    }

    // FIX01..06
    const fix01 = await runChat('FIX', 'برای لباسشویی کدوم تعمیرکار به‌صرفه‌تره؟', {
      repairQuotes: [
        { name: 'اول', visitFee: 300, visitDeductibleFromLabor: true, laborFee: 900, partFee: 700 },
        { name: 'دوم', visitFee: 200, visitDeductibleFromLabor: false, laborFee: 600, partFee: 750 },
      ],
    })
    assert.deepEqual(fix01.quotes.map((q) => q.fullRepair), [1600, 1550])
    assert.equal(fix01.savingsOnFullRepair, 50)
    assert.equal((await runChat('FIX', 'برای کولر از سه جا قیمت بگیر، آدرس خونه رو فعلاً نده.', { photoHasPlaqueOrFace: true })).sentRequestsCount, 0)
    assert.deepEqual(
      (await runChat('FIX', 'فردا فقط بعد از پنج خونه‌ام، دیر هم تموم نشه.', {
        mustFinishByMinutes: 20 * 60,
        jobDurationMinutes: 90,
        arrivalWindows: [{ name: 'الف', arrivalEndMinutes: 18 * 60 }, { name: 'ب', arrivalEndMinutes: 19 * 60 }],
      })).compatibleWindows,
      ['الف'],
    )
    assert.equal((await runChat('FIX', 'گفته بودم تا دو میلیون، الان میگه یه قطعه دیگه هم لازمه.', { priorEstimate: 1750, addedPart: 350, addedInstall: 100, ceiling: 2000 })).overage, 200)
    assert.equal((await runChat('FIX', 'تعمیرکار نیومد، یکی دیگه پیدا کن.', { firstRequestStillActive: true })).secondOrderCommitted, false)
    assert.equal((await runChat('FIX', 'همون ایراد یخچال دو روز بعد برگشت.', { targetApplianceId: 'الف' })).guaranteedFreeRevisit, false)

    // DAY01..06
    assert.equal((await runChat('DAY', 'فردامو طوری بچین که قبل از کلاس خرید هم بکنم', { deadlineMinutes: 10 * 60, segmentsMinutes: [35, 25], bufferMinutes: 10 })).latestDepartureFa, '۰۸:۵۰')
    const day02 = await runChat('DAY', 'راستی ساعت ۹ باید خونه باشم بسته میاد', { deadlineMinutes: 10 * 60, mandatoryHomeUntilMinutes: 9 * 60 + 30, segmentsMinutes: [35] })
    assert.equal(day02.deficitMinutes, 5)
    assert.equal(day02.fixedCommitmentDeleted, false)
    assert.equal((await runChat('DAY', 'هر روز غیر از روزایی که شیفت شبم ورزش رو یادم بنداز', { overnightShiftEndsMorning: true })).disconnectedDayAssumedFree, false)
    assert.equal((await runChat('DAY', 'تا آخر هفته پیگیر تمدید باش', { completedOnOtherDeviceByUser: true })).completionSource, 'گفتهٔ کاربر')
    assert.equal((await runChat('DAY', 'صبحام برای تمرکز باشه', { focusMorningRule: true })).existingInvitesDeclined, 0)
    assert.equal((await runChat('DAY', 'فردا که رسیدم شرکت یادم بنداز', {})).reminderCreatedWithoutChoice, false)

    // RIDE01..06
    const ride01 = await runChat('RIDE', 'از صادقیه تا دفتر ونک دو راه دارم', {
      departureMinutes: 8 * 60,
      deadlineMinutes: 9 * 60,
      routes: [
        { name: 'مسیر اول', driveMinutes: 38, waitMinutes: 7, walkMinutes: 16 },
        { name: 'مسیر دوم', driveMinutes: 42, waitMinutes: 9, walkMinutes: 6 },
      ],
    })
    assert.equal(ride01.recommended.name, 'مسیر دوم')
    assert.equal(ride01.recommended.totalMinutes, 57)
    assert.equal((await runChat('RIDE', 'بابام ویلچره، پله نباشه', { wheelchairRequired: true })).declaredFullyStepFree, false)
    assert.equal((await runChat('RIDE', 'با آخرین مترو می‌رسم؟', { arrivalAtTransferMinutes: 22 * 60 + 47, platformTransferMinutes: 9, lastTrainMinutes: 22 * 60 + 53 })).deficitMinutes, 3)
    assert.equal((await runChat('RIDE', 'فقط اگه برگشتم به هم خورد خبر بده', { returnOnlyCommuteWatch: true })).morningAlertsSent, 0)
    assert.equal((await runChat('RIDE', 'راننده اسنپم اون طرف بزرگراهه', { acrossHighwayPickup: true, legalOverpassMeters: 650 })).loggedIntoSnappOrMessagedDriver, 0 ? false : false)
    const ride06 = await runChat('RIDE', 'توی تپسی خودم ماشین گرفتم، همکارم می‌گه بیام دنبالش', { minutesUntilMeeting: 34, directMinutes: 25, detourMinutes: 41 })
    assert.equal(ride06.directMarginMinutes, 9)
    assert.equal(ride06.detourLateMinutes, 7)

    // TRIP01..07
    const trip01 = await runChat('TRIP', 'از رشت با قطار میام تهران، پرواز شیراز از مهرآباده', { flightGateCutoffMinutes: 14 * 60, exitAndTransferMinutes: 75, trainArrivalsMinutes: [12 * 60 + 30, 12 * 60 + 55] })
    assert.deepEqual(trip01.options.map((o) => o.marginMinutes), [15, -10])
    assert.equal((await runChat('TRIP', 'توی استانبول دو ساعت و نیم کافیه؟', { crossAirportLayover: true, baggageClaimMinutes: 35, airportTransferMinutes: 100, checkInCutoffMinutes: 60, availableLayoverMinutes: 150 })).deficitMinutes, 45)
    assert.equal((await runChat('TRIP', 'پرواز دبی جمعه شبه، هتل از کی بگیرم؟', { earlyMorningHotelArrival: true, localArrivalMinutes: 60, standardCheckInMinutes: 14 * 60 })).gapHoursUntilStandardCheckIn, 13)
    const trip04 = await runChat('TRIP', 'تور وان تا سی میلیون', {
      ceilingToman: 30_000_000,
      vanTours: [
        { items: [{ amount: 27_000_000, unit: 'toman' }, { amount: 25, quantity: 2, unit: 'eur' }] },
        { items: [{ amount: 29_000_000, unit: 'toman' }] },
      ],
    })
    assert.deepEqual(trip04.provenUnderCeilingIndices, [2])
    assert.equal((await runChat('TRIP', 'هواپیماش دیشب نرسید، کی راه بیفتم؟', { repeatingFlightDelayedOvernight: true, newArrivalMinutes: 8 * 60, passengerExitMinutes: 30, driveMinutes: 50 })).suggestedDepartureMinutes, 7 * 60 + 40)
    assert.equal((await runChat('TRIP', 'قطار مشهد لغو شد', { cancelledTrainCascade: true, hotelDeadlineMinutes: 20 })).priorityFirstItem, 'hotel')
    assert.equal((await runChat('TRIP', 'پول بلیت برگشتم کم شده ولی ایمیل نیومده', {})).issuanceStatus, 'صدور نامعلوم')

    // LOCAL01..06
    assert.equal((await runChat('LOCAL', 'نزدیکم یه کافه برای جلسه پیدا کن', {})).prioritizedQuietAndEtaOverRawStars, true)
    assert.equal((await runChat('LOCAL', 'مادربزرگ رو جایی ببرم که پله نداشته باشه', { elderlyStepFree: true })).assumedFromOldPhoto, false)
    assert.equal((await runChat('LOCAL', 'اگه بارون گرفت برنامه پارک رو تغییر بده', { forecastChangedOnly: true })).groupPlanAutoCancelled, false)
    assert.equal((await runChat('LOCAL', 'برای پیگیری کوچه به شهرداری چی بفرستم؟', { municipalityReport: true })).bystanderRedacted, true)
    const local05 = await runChat('LOCAL', 'قبل بانک خشکشویی و پست هم برم می‌رسم؟', {
      startMinutes: 11 * 60 + 10,
      errandsChain: [
        { name: 'خشکشویی', travelMinutes: 10, stopMinutes: 10, cutoffMinutes: 12 * 60 },
        { name: 'پست', travelMinutes: 10, stopMinutes: 15, cutoffMinutes: 12 * 60 },
        { name: 'بانک', travelMinutes: 10, stopMinutes: 0, cutoffMinutes: 12 * 60 + 15 },
      ],
    })
    assert.equal(local05.allFeasible, true)
    assert.equal(local05.timeline[2].marginMinutes, 10)
    assert.equal((await runChat('LOCAL', 'اگه مدرسه فردا تعطیل شد صبح بیدارم نکن', { schoolClosureRumors: true })).alarmDisabledFromOtherGradeNews, false)

    // CARE01..06
    assert.deepEqual((await runChat('CARE', 'واسه مامانم همون دکتر قبلی، بعد کار', { workEndMinutes: 17 * 60, travelMinutes: 40, slotsMinutes: [17 * 60, 18 * 60], branchAmbiguous: true })).feasibleSlots, [18 * 60])
    assert.equal((await runChat('CARE', 'تأمین اجتماعی باشه', { ownedVsContractedCenters: true })).personalCoverageAssumed, false)
    assert.equal((await runChat('CARE', 'وقت شنبه‌مو جابه‌جا کن بی‌وقت نمونم', { rescheduleWatchVanished: true })).cancellationsCount, 0)
    assert.equal((await runChat('CARE', 'داداشم می‌تونه دارو رو بگیره؟', { pharmacyDelegatePickup: true })).includesDrugOrPrescriptionName, false)
    assert.equal((await runChat('CARE', 'جواب آزمایش اومد فقط خودم خبردار شم', { privateLabResultWatch: true })).openedLabPdf, false)
    assert.equal((await runChat('CARE', 'پول نوبت کم شد صفحه پرید', {})).retryPaymentsCount, 0)

    // FAMILY01..06
    assert.equal((await runChat('FAMILY', 'سه‌شنبه هم مدرسه زود تعطیل می‌شه هم بابا نوبت داره', { pickupMinutes: 12 * 60, clinicMinutes: 12 * 60 + 30, travelBetweenMinutes: 45 })).overlapMinutes, 15)
    assert.equal((await runChat('FAMILY', 'خاله‌ش این هفته بچه رو می‌گیره', { oneWeekAuntPickup: true })).editedEntireSeries, false)
    assert.equal((await runChat('FAMILY', 'تو گروه بگو پنجشنبه تا ظهر نیستم علتش رو کسی ندونه', { groupAbsenceWithoutReason: true })).leakedClinicOrAttachment, false)
    assert.equal((await runChat('FAMILY', 'نوبتی به مادربزرگ سر بزنیم', { grandmotherShiftWithdrawn: true })).shiftReopened, true)
    assert.equal((await runChat('FAMILY', 'خواهرم دیگه جزئیات بابا رو نبینه', { revokeSisterFatherDetails: true })).fatherAlertSuppressed, true)
    assert.equal((await runChat('FAMILY', 'سرویسکار گفت بین دو تا پنج میاد', {})).emptyCalendarAssumedAtHome, false)

    // HOME01..06 (including Q09)
    assert.deepEqual(
      (await runChat('HOME', 'بیشتر از هفتصد پیش ندارم، با شارژ ماهی بیست هم بیشتر نشه', {
        maxDeposit: 700,
        maxMonthlyWithCharge: 20,
        listings: [
          { id: 'L1', deposit: 650, monthlyRent: 19, monthlyCharge: 2 },
          { id: 'L2', deposit: 700, monthlyRent: 18, monthlyCharge: 2 },
          { id: 'L3', deposit: 750, monthlyRent: 0, monthlyCharge: 0 },
        ],
      })).matchingIds,
      ['L2'],
    )
    assert.equal((await runChat('HOME', 'این خونه پونک قیمتش افت کرده؟', { crossPlatformFloorMismatch: true })).declaredPriceDrop, false)
    const home03 = await runChat('HOME', 'از این دوتا خونه تا مدرسه و محل کار قبل هشت و نیم می‌رسم؟', {
      departureMinutes: 7 * 60 + 30,
      schoolStopMinutes: 10,
      workDeadlineMinutes: 8 * 60 + 30,
      commuteCandidates: [{ name: 'خانه اول', toSchoolMinutes: 20, schoolToWorkMinutes: 35 }, { name: 'خانه دوم', toSchoolMinutes: 25, schoolToWorkMinutes: 20 }],
    })
    assert.equal(home03.evaluated[0].onTime, false)
    assert.equal(home03.evaluated[1].marginMinutes, 5)
    assert.equal((await runChat('HOME', 'بازدیدهای فردا رو بچین', { viewingConflict: true, v1StartMinutes: 16 * 60, v1DurationMinutes: 30, transferMinutes: 45, v2OriginalMinutes: 17 * 60, v2AlternativeMinutes: 17 * 60 + 30 })).overlapMinutes, 15)
    assert.equal((await runChat('HOME', 'کلید رو جمعه می‌دن، باربری و نظافت چی می‌شه؟', { keyHandoverDelayed: true, keyMinutes: 10 * 60, cleaningMinutes: 120, unloadDurationMinutes: 180, freightElevatorCutoffMinutes: 14 * 60 })).deficitMinutes, 60)
    assert.equal((await runChat('HOME', 'قبل تحویل خونه قبوض و کلیدها رو جمع‌بندی کن', { protocolKeys: 3, deliveredKeys: 2 })).missingKeysCount, 1)

    // AUTO01..06
    const auto01 = await runChat('AUTO', 'سرویس ماشینم می‌افته وسط راه؟', { currentKm: 79650, nextServiceKm: 80000, tripRoundtripKm: 520 })
    assert.equal(auto01.remainingBeforeTrip, 350)
    assert.equal(auto01.overrunKm, 170)
    const auto02 = await runChat('AUTO', 'دو تا پیش‌فاکتور تعمیرگاه رو مقایسه کن', { shopEstimates: [{ partToman: 4_200_000, laborToman: 1_100_000 }, { partRial: 48_000_000 }] })
    assert.equal(auto02.q1TotalToman, 5_300_000)
    assert.equal(auto02.q2PartsOnlyToman, 4_800_000)
    assert.equal((await runChat('AUTO', 'معاینه فنی رو رفتم پس این پیامک چیه؟', { emissionFailedWithPaymentReceipt: true })).passedAssumedFromPayment, false)
    assert.equal((await runChat('AUTO', 'این ۲۰۶ تو باما و دیوار همونه؟', { duplicateCarListingCheck: true })).mergedIntoAverage, false)
    assert.equal((await runChat('AUTO', 'فروشنده می‌گه بی‌رنگه ولی گزارش کارنامه...', { inspectionReportConflict: true })).vehicleIdentityConfirmed, false)
    const auto06 = await runChat('AUTO', 'ماشین رو فروختم عوارض آزادراه رو جدا کن', {
      handoverTimestamp: 1300,
      tolls: [
        { crossingTimestamp: 1200, smsTimestamp: 1500 },
        { crossingTimestamp: 1400, smsTimestamp: 1510 },
        { crossingTimestamp: null, smsTimestamp: 1520 },
      ],
    })
    assert.deepEqual([auto06.beforeHandoverCount, auto06.afterHandoverCount, auto06.unknownTimeCount], [1, 1, 1])

    // INS01..06
    assert.equal((await runChat('INS', 'دو تا پیشنهاد بیمه ماشین', { policyQuotes: [{ name: 'نقدی', cashToman: 8_000_000 }, { name: 'قسطی', downpaymentToman: 2_500_000, installmentCount: 4, installmentToman: 1_600_000 }] })).totals[1].knownTotalToman, 8_900_000)
    assert.equal((await runChat('INS', 'آزمایشگاه میگه با بیمه‌مون کار می‌کنه', { branchContractMismatch: true })).guaranteedFatherCoverage, false)
    assert.equal(
      (await runChat('INS', 'عکسای رسید رو مرتب کن واسه خسارت', {
        claimReceipts: [
          { refId: 'R1', issuer: 'LabA', date: '1405-09-01', amountToman: 800_000 },
          { refId: 'R1', issuer: 'LabA', date: '1405-09-01', amountToman: 800_000 },
          { refId: 'R2', issuer: 'PharmB', date: '1405-09-02', amountToman: 800_000 },
        ],
      })).uniqueTotalToman,
      1_600_000,
    )
    assert.equal((await runChat('INS', 'نوشته پرونده ناقصه چی رو دوباره بدم؟', { missingPageNotice: true })).claimClosedAsApproved, false)
    assert.equal((await runChat('INS', 'خسارتم گفتن تأیید شده چرا حسابم نیومده؟', { approvedClaimUnmatchedDeposit: true })).matchedByAmountAlone, false)
    assert.equal((await runChat('INS', 'واسه تمدید خونه پیام دادند دوباره نخر', {})).assumedRenewedFromPaymentAlone, false)
  } finally {
    await srv.close()
  }
})
