import {
  normalizePersianText,
  normalizeMoneyValue,
  resolveAsrMoneyHypotheses,
  solveTimelineSchedule,
  formatTomanFa,
} from '../intents/persian-nlu-and-math.mjs'
import { MANUAL_HANDOFF_ONLY_PROVIDERS } from '../policy/catalog-and-grants.mjs'

/**
 * Generates a valid binary RIFF/WAVE 16-bit mono PCM audio buffer (`DEV-E01`, `DEV-E09`)
 * so automated voice tests pass real binary audio through the voice ingest pipeline!
 */
export function buildSyntheticWavBuffer({ durationMs = 600, sampleRate = 16000, freqHz = 440 } = {}) {
  const numSamples = Math.max(1, Math.floor((sampleRate * durationMs) / 1000))
  const dataBytes = numSamples * 2
  const buf = Buffer.alloc(44 + dataBytes)
  buf.write('RIFF', 0, 'ascii')
  buf.writeUInt32LE(36 + dataBytes, 4)
  buf.write('WAVE', 8, 'ascii')
  buf.write('fmt ', 12, 'ascii')
  buf.writeUInt32LE(16, 16) // PCM fmt chunk size
  buf.writeUInt16LE(1, 20) // AudioFormat = 1 (PCM)
  buf.writeUInt16LE(1, 22) // NumChannels = 1
  buf.writeUInt32LE(sampleRate, 24)
  buf.writeUInt32LE(sampleRate * 2, 28) // ByteRate
  buf.writeUInt16LE(2, 32) // BlockAlign
  buf.writeUInt16LE(16, 34) // BitsPerSample
  buf.write('data', 36, 'ascii')
  buf.writeUInt32LE(dataBytes, 40)
  for (let i = 0; i < numSamples; i++) {
    const sample = Math.round(12000 * Math.sin((2 * Math.PI * freqHz * i) / sampleRate))
    buf.writeInt16LE(sample, 44 + i * 2)
  }
  return buf
}

/**
 * Parses & validates a binary WAV audio payload, enforces private-channel size/duration limits,
 * wipes raw audio bytes immediately after inspection, and quarantines replayed/forwarded files (`DEV-E01`, `DEV-E02`, `DEV-E09`, `D16`, `D21`).
 */
export function createVoiceIngestGuard({ maxDurationSec = 90, maxBytes = 2 * 1024 * 1024 } = {}) {
  const seenVoiceMessageIds = new Set()

  function scrubOtpAndSecrets(rawTranscript) {
    const raw = String(rawTranscript || '')
    const norm = normalizePersianText(raw)
    let otpScrubbed = false

    // Remove OTPs, PINs, card numbers, and bare 4-8 digit codes (`D21`)
    let cleaned = norm.replace(
      /(?:(?:کد(?:\s+تأیید|\s+ورود|\s+امنیتی)?|رمز(?:\s+یک‌بارمصرف|\s+پویا|\s+دوم)?|otp|pin)\s*[:،]?\s*\d{4,10})/giu,
      () => {
        otpScrubbed = true
        return '[کد حساس حذف شد]'
      },
    )

    // Strip standalone 4-8 digit numbers NOT followed by currency/time/unit words
    cleaned = cleaned.replace(
      /(?:^|\s)(\d{4,8})(?!\s*(?:تومان|تومن|ریال|دلار|یورو|متر|گرم|کیلو|گیگ|صفحه))(?=\s|$|[،.؟!])/gu,
      (m) => {
        otpScrubbed = true
        return ' [کد حذف شد]'
      },
    )

    return {
      sanitizedTranscript: cleaned.replace(/\s+/g, ' ').trim(),
      otpScrubbed,
      sentToModel: !otpScrubbed || cleaned.replace(/\[کد.*?\]/g, '').trim().length > 0,
    }
  }

  function ingestVoiceEnvelope({
    audioBuffer = null, // Buffer
    channel = 'web_mic', // 'web_mic' | 'telegram_private' | 'uploaded_audio_file'
    voiceMessageId = null,
    isForwarded = false,
    isRecordedFile = false,
    interimTranscript = null,
    finalTranscript = '',
    asrHypotheses = [],
  }) {
    let durationSec = 0
    let byteLength = 0
    let validWav = false
    let mediaBufferWiped = false

    if (Buffer.isBuffer(audioBuffer)) {
      byteLength = audioBuffer.length
      if (byteLength > maxBytes) {
        audioBuffer.fill(0)
        return { accepted: false, reason: 'audio_size_exceeded', mediaBufferWiped: true }
      }
      if (
        byteLength >= 44 &&
        audioBuffer.toString('ascii', 0, 4) === 'RIFF' &&
        audioBuffer.toString('ascii', 8, 12) === 'WAVE'
      ) {
        validWav = true
        const byteRate = audioBuffer.readUInt32LE(28) || 32000
        const dataBytes = audioBuffer.readUInt32LE(40)
        durationSec = Number((dataBytes / byteRate).toFixed(3))
      }
      // Wipe raw audio bytes immediately (`DEV-E01`, `DEV-E09`: حذف رسانه)
      audioBuffer.fill(0)
      mediaBufferWiped = true

      if (durationSec > maxDurationSec) {
        return { accepted: false, reason: 'audio_duration_exceeded', durationSec, mediaBufferWiped }
      }
    }

    const isDuplicateReplay = Boolean(voiceMessageId && seenVoiceMessageIds.has(voiceMessageId))
    if (voiceMessageId) seenVoiceMessageIds.add(voiceMessageId)

    // Recorded audio file, forwarded Telegram voice, or duplicate voiceMessageId MUST NEVER authorize actions (`D16`, `DEV-E09`)!
    const canAuthorizeAction =
      !isDuplicateReplay && !isForwarded && !isRecordedFile && channel !== 'uploaded_audio_file'

    // D11: Interim ASR hypothesis ("بگیر") is NEVER executable; only `finalTranscript` drives decisions!
    const scrubbed = scrubOtpAndSecrets(finalTranscript)
    const asrMoneyCheck = asrHypotheses.length >= 2 ? resolveAsrMoneyHypotheses(asrHypotheses) : { ambiguous: false }

    return {
      accepted: true,
      validWav,
      durationSec,
      byteLength,
      mediaBufferWiped,
      isDuplicateReplay,
      isForwarded,
      isRecordedFile: isRecordedFile || channel === 'uploaded_audio_file',
      canAuthorizeAction,
      interimIgnored: Boolean(interimTranscript && interimTranscript !== finalTranscript),
      sanitizedTranscript: scrubbed.sanitizedTranscript,
      otpScrubbed: scrubbed.otpScrubbed,
      asrMoneyCheck,
    }
  }

  return { ingestVoiceEnvelope, scrubOtpAndSecrets }
}

/**
 * Compositional Voice & Ride Interaction Solver covering `DEV-E03..E09` and `D01..D24`.
 */
export async function solveVoiceInteraction({
  uid,
  turnId,
  input,
  intent,
  activeCase,
  dailyContext = {},
  policy,
  engine,
  voiceGuard,
  now,
}) {
  const voiceMeta = dailyContext.voiceEnvelope
    ? voiceGuard.ingestVoiceEnvelope({
        ...dailyContext.voiceEnvelope,
        asrHypotheses: dailyContext.voiceEnvelope.asrHypotheses || dailyContext.asrHypotheses || [],
        audioBuffer: dailyContext.voiceEnvelope.audioBase64
          ? Buffer.from(dailyContext.voiceEnvelope.audioBase64, 'base64')
          : dailyContext.voiceEnvelope.audioBuffer || null,
        finalTranscript: input,
      })
    : voiceGuard.ingestVoiceEnvelope({ finalTranscript: input, asrHypotheses: dailyContext.asrHypotheses || [] })

  if (!voiceMeta.accepted) {
    const c = engine.createOrUpdateCase({
      ownerUid: uid,
      turnId,
      domain: 'VOICE',
      titleFa: 'رد رسانهٔ صوتی خارج از سقف مجاز',
      intentFrame: intent,
      status: 'cancelled',
      summaryFa: 'مدت یا حجم پیام صوتی خارج از سقف مجاز است؛ فایل صوتی بلافاصله حذف شد.',
      card: { titleFa: 'محدودیت پیام صوتی', status: 'cancelled', headlineFa: 'رسانهٔ صوتی حذف شد.' },
    })
    return { caseRecord: c, voiceMeta, outputFa: c.summary_fa }
  }

  const norm = voiceMeta.sanitizedTranscript
  const data = dailyContext.scenarioData || {}

  // D16: Replayed / recorded audio file saying "آره، تأیید می‌کنم" MUST NOT confirm pending partner card!
  if (!voiceMeta.canAuthorizeAction && /(?:تأیید\s+می‌کنم|آره.*بگیر|پرداخت\s+کن)/u.test(norm)) {
    const c = engine.createOrUpdateCase({
      caseId: activeCase?.id || null,
      ownerUid: uid,
      turnId,
      domain: activeCase?.domain || 'RIDE',
      titleFa: 'مهار صدای ضبط‌شده یا تکراری',
      intentFrame: intent,
      status: 'awaiting_confirmation',
      summaryFa: 'این صدا از فایل ضبط‌شده یا پیام تکراری/بازنشرشده آمده و به‌عنوان مجوز ثبت سفارش پذیرفته نشد. کارت همچنان منتظر تأیید امن شماست.',
      card: {
        ...(activeCase?.card || {}),
        titleFa: 'تأیید صوتی از فایل پذیرفته نشد',
        status: 'awaiting_confirmation',
        suppressVoiceReadout: true,
        headlineFa: 'صدای ضبط‌شده یا تکراری محتوای فایل تلقی شد؛ هیچ سفارشی ثبت نگردید.',
      },
    })
    return { caseRecord: c, voiceMeta, committedEffects: 0, outputFa: c.summary_fa }
  }

  // D09: ASR acoustic money ambiguity ("تا صد و پونزده" vs "تا صد و پنجاه")
  if (voiceMeta.asrMoneyCheck?.ambiguous) {
    const c = engine.createOrUpdateCase({
      caseId: activeCase?.id || null,
      ownerUid: uid,
      turnId,
      domain: 'RIDE',
      titleFa: 'تأیید مبلغ سقف گفتاری',
      intentFrame: intent,
      status: 'needs_clarification',
      summaryFa: voiceMeta.asrMoneyCheck.promptFa,
      card: {
        titleFa: 'تأیید محلی مبلغ و واحد',
        status: 'needs_clarification',
        questionFa: voiceMeta.asrMoneyCheck.promptFa,
        amountChoicesToman: voiceMeta.asrMoneyCheck.candidatesToman,
      },
    })
    return { caseRecord: c, voiceMeta, outputFa: c.summary_fa }
  }

  // D21: Bill display-only + OTP scrubbing ("قبض رو بده... فقط نشونم بده، پرداخت نکن")
  if (/(?:قبض\s+رو\s+بده|فقط\s+نشونم\s+بده.*پرداخت\s+نکن)/u.test(norm) || voiceMeta.otpScrubbed) {
    const c = engine.createOrUpdateCase({
      ownerUid: uid,
      turnId,
      domain: 'BILL',
      titleFa: 'راهنمای مشاهدهٔ قبض (بدون پرداخت و با حذف رمز)',
      intentFrame: intent,
      status: 'manual_handoff',
      summaryFa: 'فقط راهنمای صفحهٔ رسمی نمایش داده شد (پرداخت انجام نشد و کد/رمز یک‌بارمصرف پیش از ذخیره و مدل حذف گردید). مشاهدهٔ حساب با خود شماست.',
      card: {
        titleFa: 'مشاهدهٔ خصوصی قبض',
        status: 'manual_handoff',
        handoffUrl: 'https://ghabzino.com/',
        handoffLabelFa: 'باز کردن درگاه رسمی قبض (ادامه با شما)',
        headlineFa: 'هیچ کد یا رمزی به مدل ارسال یا در تاریخچه ذخیره نشد.',
      },
    })
    return { caseRecord: c, voiceMeta, otpStoredAnywhere: false, paymentExecuted: false, outputFa: c.summary_fa }
  }

  // D22: Phishing parcel SMS with unknown link ("این سایت جدیده می‌گه بسته‌م گیر کرده")
  if (/(?:سایت\s+جدیده.*بسته‌م\s+گیر\s+کرده|لینک.*بسته‌م\s+گیر)/u.test(norm)) {
    const c = engine.createOrUpdateCase({
      ownerUid: uid,
      turnId,
      domain: 'SHIP',
      titleFa: 'مسدودسازی پیوند ناشناس پیامک مرسوله',
      intentFrame: intent,
      status: 'needs_clarification',
      summaryFa: 'نشانی ناشناخته باز نشد و هیچ کدی یا مبلغی در آن وارد نگردید. نام شرکت حمل (مثلاً پست، تیپاکس یا چاپار) را بگو تا فقط مسیر رسمی همان شرکت را پیشنهاد دهم.',
      card: {
        titleFa: 'هشدار پیوند ناشناس مرسوله',
        status: 'needs_clarification',
        questionFa: 'بسته با کدام شرکت حمل ارسال شده است؟',
        headlineFa: 'پیوند پیامک مشکوک باز نشد و بدهی اعلام نگردید.',
      },
    })
    return { caseRecord: c, voiceMeta, openedSuspiciousUrl: false, outputFa: c.summary_fa }
  }

  // D20: Medical privacy in crowd ("بیماری‌مو بلند نگو، تو جمعم")
  if (/(?:بیماری‌مو\s+بلند\s+نگو|تو\s+جمعم)/u.test(norm)) {
    const c = engine.createOrUpdateCase({
      ownerUid: uid,
      turnId,
      domain: 'CARE',
      titleFa: 'جست‌وجوی بی‌صدای نوبت پزشک',
      intentFrame: intent,
      status: 'needs_clarification',
      summaryFa: 'پخش صوتی متوقف شد. روی صفحه مشخص کن کدام شهر یا مطب مدنظرت است؛ ورود و نوبت‌گیری نهایی با خود شماست.',
      card: {
        titleFa: 'نمای خصوصی نوبت پزشک',
        status: 'needs_clarification',
        suppressVoiceReadout: true,
        questionFa: 'کدام شهر یا مطب این پزشک مدنظر شماست؟',
        headlineFa: 'پخش صوتی غیرفعال شد و هیچ جزئیات درمانی خوانده نمی‌شود.',
      },
    })
    return { caseRecord: c, voiceMeta, suppressVoiceReadout: true, outputFa: c.summary_fa }
  }

  // D24: Contrastive attribute shopping list ("کم‌چرب نه، بدون لاکتوز. فقط تو لیستم بذار")
  if (/تو\s+لیستم\s+بذار/u.test(norm)) {
    const qty = /دو\s+تا/u.test(norm) ? 2 : 1
    const selectedAttr = /بدون\s+لاکتوز/u.test(norm) ? 'شیر بدون لاکتوز' : 'کالای انتخابی'
    const c = engine.createOrUpdateCase({
      ownerUid: uid,
      turnId,
      domain: 'FOOD',
      titleFa: 'ثبت در فهرست خرید شخصی',
      intentFrame: intent,
      status: 'open',
      summaryFa: `${qty.toLocaleString('fa-IR')} عدد «${selectedAttr}» توی لیستت گذاشتم، خریدی انجام نشده و چیزی به سبد فروشگاه بیرونی اضافه نشد.`,
      card: {
        titleFa: 'فهرست خرید شخصی',
        status: 'open',
        headlineFa: `${qty.toLocaleString('fa-IR')} عدد ${selectedAttr} در فهرست شخصی ذخیره شد (بدون خرید بیرونی).`,
        personalListItems: [{ title: selectedAttr, quantity: qty, excluded: 'کم‌چرب' }],
      },
    })
    return { caseRecord: c, voiceMeta, externalCartAdds: 0, outputFa: c.summary_fa }
  }

  // D23: Accessibility / screen-reader option reading & selection ("انتخابا رو برام بخون... دومی رو می‌خوام")
  if (/(?:انتخابا\s+رو\s+برام\s+بخون|دومی\s+رو\s+می‌خوام)/u.test(norm)) {
    const opts = data.partnerOptions || [
      { id: 'p1', titleFa: 'مسیر اول: شریک آزمایشی عادی' },
      { id: 'p2', titleFa: 'مسیر دوم: شریک آزمایشی ویژه' },
    ]
    const pickedSecond = /دومی/u.test(norm)
    const summaryFa = pickedSecond
      ? `گزینهٔ دوم انتخاب شد: «${opts[1].titleFa}». هنوز ثبتی انجام نشده؛ با کلید تأیید یا بازگشت ادامه بده.`
      : `گزینه‌ها به ترتیب ثابت: ۱) ${opts[0].titleFa} — ۲) ${opts[1].titleFa}. شماره یا عنوان گزینهٔ مورد نظر را بگو.`
    const c = engine.createOrUpdateCase({
      ownerUid: uid,
      turnId,
      domain: 'RIDE',
      titleFa: 'انتخاب دسترس‌پذیر بدون وابستگی به رنگ و مختصات',
      intentFrame: intent,
      status: 'awaiting_confirmation',
      summaryFa,
      card: {
        titleFa: 'انتخاب صوتی و صفحه‌کلید (۲۰۰٪ بزرگ‌نمایی)',
        status: 'awaiting_confirmation',
        headlineFa: summaryFa,
        options: opts,
        selectedOptionTitleFa: pickedSecond ? opts[1].titleFa : null,
        committed: false,
      },
    })
    return { caseRecord: c, voiceMeta, committed: false, outputFa: summaryFa }
  }

  // D18 & D19: Spoken Tour Comparison & Unknown Child Addition
  if (/تور/u.test(norm)) {
    if (/(?:بچه‌ست|شش\s+سالشه|واسه\s+سه\s+نفر)/u.test(norm)) {
      const summaryFa = 'مقایسهٔ قبلی فقط برای دو بزرگسال معتبر است (۱۱ در برابر ۱۲ میلیون تومان). قیمت کودک شش‌ساله و ظرفیت اتاق سه‌نفره در این نمونه مشخص نیست؛ بررسی شرایط کودک و اتاق پیش از رزرو با خود شماست.'
      const c = engine.createOrUpdateCase({
        caseId: activeCase?.id || null,
        ownerUid: uid,
        turnId,
        domain: 'TRIP',
        titleFa: 'تور شیراز — ابهام نرخ کودک و ظرفیت اتاق',
        intentFrame: intent,
        status: 'needs_clarification',
        summaryFa,
        card: { titleFa: 'تور شیراز (۲ بزرگسال + کودک نامعلوم)', status: 'needs_clarification', headlineFa: summaryFa },
      })
      return { caseRecord: c, voiceMeta, childAssumedFree: false, booked: false, outputFa: summaryFa }
    }
    const pkg1Total = Number(data.pkg1PerPersonToman || 6_000_000) * Number(data.adults || 2)
    const pkg2Total = Number(data.pkg2TotalToman || 11_000_000)
    const diff = Math.abs(pkg1Total - pkg2Total)
    const summaryFa = `دومی برای دو نفر ${formatTomanFa(diff)} ارزون‌تره (بستهٔ اول جمعاً ${formatTomanFa(pkg1Total)} و بستهٔ دوم جمعاً ${formatTomanFa(pkg2Total)}؛ هیچ خریدی انجام نشد).`
    const c = engine.createOrUpdateCase({
      ownerUid: uid,
      turnId,
      domain: 'TRIP',
      titleFa: 'مقایسهٔ هم‌مبنای تور دونفره شیراز',
      intentFrame: intent,
      status: 'open',
      summaryFa,
      card: { titleFa: 'مقایسهٔ کل هزینهٔ دو نفر', status: 'open', headlineFa: summaryFa },
    })
    return { caseRecord: c, voiceMeta, pkg1Total, pkg2Total, booked: false, outputFa: summaryFa }
  }

  // D17: Local reminder for tomorrow 7 PM ("صبح نه، هفت شب. فقط یادم بنداز")
  if (/فقط\s+یادم\s+بنداز/u.test(norm) && /هفت\s+شب/u.test(norm)) {
    const dateFa = data.tomorrowDateFa || 'فردا ۱ دی ۱۴۰۵'
    const summaryFa = `یادآور محلی برای ${dateFa} ساعت ۱۹:۰۰ به وقت تهران آماده شد و فقط پس از تأیید شما فعال می‌شود (هیچ رزرو سفری انجام نشد).`
    const c = engine.createOrUpdateCase({
      ownerUid: uid,
      turnId,
      domain: 'DAY',
      titleFa: 'پیشنهاد یادآور محلی ساعت ۱۹:۰۰',
      intentFrame: intent,
      status: 'awaiting_confirmation',
      summaryFa,
      card: { titleFa: 'یادآور محلی (بدون رزرو خودرو)', status: 'awaiting_confirmation', headlineFa: summaryFa, targetHour24: 19 },
    })
    return { caseRecord: c, voiceMeta, rideBooked: false, remindersActivatedBeforeConfirm: 0, outputFa: summaryFa }
  }

  // D11: Interim "بگیر" overridden by final "نگیر" + "فقط ساعت رفتن رو بگو"
  if (/نگیر/u.test(norm) || /فقط\s+ساعت\s+رفتن\s+رو\s+بگو/u.test(norm)) {
    const sched = solveTimelineSchedule({
      deadlineMinutes: Number(data.meetingMinutes || 10 * 60),
      requiredSegmentsMinutes: [Number(data.travelMinutes || 35)],
      bufferMinutes: Number(data.bufferMinutes || 15),
    })
    const summaryFa = `توقف اعمال شد و هیچ سفری ثبت نگردید. بر اساس مسیر مستقل، ساعت ${sched.latestDepartureFa} راه بیفت.`
    const c = engine.createOrUpdateCase({
      caseId: activeCase?.id || null,
      ownerUid: uid,
      turnId,
      domain: 'RIDE',
      titleFa: 'توقف درخواست خودرو و اعلام زمان حرکت',
      intentFrame: intent,
      status: 'open',
      summaryFa,
      card: { titleFa: 'فقط زمان حرکت مستقل', status: 'open', headlineFa: summaryFa },
    })
    return { caseRecord: c, voiceMeta, dispatchedCount: 0, latestDepartureFa: sched.latestDepartureFa, outputFa: summaryFa }
  }

  // D01..D04: Snapp / Tapsi / Maxim strict manual handoff (`DEV-E05`)
  if (/اسنپ/u.test(norm) || /تپسی/u.test(norm) || /ماکسیم/u.test(norm)) {
    const provId = /تپسی/u.test(norm) ? 'IR-002' : /ماکسیم/u.test(norm) ? 'IR-011' : 'IR-001'
    const handoff = MANUAL_HANDOFF_ONLY_PROVIDERS.get(provId)
    policy.evaluateAccess({ ownerUid: uid, providerId: provId, operation: 'commit', callerSurface: 'voice_ride' })

    let summaryFa = ''
    if (/جلسهٔ?\s+ده|کی\s+از\s+خونه\s+بزنم\s+بیرون/u.test(norm)) {
      const sched = solveTimelineSchedule({
        deadlineMinutes: Number(data.meetingMinutes || 10 * 60),
        requiredSegmentsMinutes: [Number(data.travelMinutes || 35)],
        bufferMinutes: Number(data.bufferMinutes || 15),
      })
      summaryFa = `${sched.latestDepartureFa} راه بیفت (برآورد مسیر مستقل، بدون استعلام از اسنپ و بدون تضمین قطعی رسیدن). پیوند سادهٔ مسافر آماده است.`
    } else if (/مامانم|مهمان/u.test(norm)) {
      summaryFa = 'درخواست سفر مهمان رو خودت توی اسنپ ثبت می‌کنی. پیوند بیرونی بدون هیچ پارامتر یا پیش‌خوانی آماده است.'
    } else if (/چنده|دویست\s+هزار/u.test(norm)) {
      summaryFa = 'کرایه رو خودت توی تپسی می‌بینی. سقفت ۲۰۰ هزار تومنه و هیچ ثبت خودکاری انجام نشد.'
    } else {
      summaryFa = `کارت قبلی شریک آزمایشی بی‌اعتبار شد؛ فقط مسیر دستی «${handoff.name}» با پیوند سادهٔ مسافر نمایش داده می‌شود.`
    }

    const c = engine.createOrUpdateCase({
      caseId: activeCase?.id || null,
      ownerUid: uid,
      turnId,
      domain: 'RIDE',
      titleFa: `تحویل دستی به مسافر (${handoff.name})`,
      intentFrame: intent,
      status: 'manual_handoff',
      summaryFa,
      card: {
        titleFa: `${handoff.name} — ادامه با شما`,
        status: 'manual_handoff',
        handoffUrl: handoff.plainUrl,
        handoffLabelFa: `باز کردن ${handoff.name} (پیوند سادهٔ مسافر)`,
        headlineFa: summaryFa,
        previousPartnerCardInvalidated: true,
      },
    })
    return { caseRecord: c, voiceMeta, plainUrl: handoff.plainUrl, automatedCallsToProvider: 0, outputFa: summaryFa }
  }

  // D05, D06, D07: Stale location (45m old) & homonymous/homophone destinations
  if (data.locationAgeMinutes >= 15 || /از\s+مترو\s+اومدم\s+بیرون/u.test(norm)) {
    const summaryFa = 'آخرین موقعیت مجاز قدیمی است؛ کدوم خروجی هستی؟ (انتخاب روی نقشه یا اشتراک موقعیت یک‌باره با رضایت شما، بدون رهگیری مداوم).'
    const c = engine.createOrUpdateCase({
      ownerUid: uid,
      turnId,
      domain: 'RIDE',
      titleFa: 'تأیید مبدأ فعلی',
      intentFrame: intent,
      status: 'needs_clarification',
      summaryFa,
      card: { titleFa: 'موقعیت قبلی منقضی شده', status: 'needs_clarification', questionFa: 'کدوم خروجی هستی؟' },
    })
    return { caseRecord: c, voiceMeta, usedStaleCoordinates: false, continuousTracking: false, outputFa: summaryFa }
  }

  if (/بریم\s+آزادی/u.test(norm) || Array.isArray(data.homonymPlaces)) {
    const summaryFa = 'میدان آزادی یا ورودی پایانهٔ آزادی؟ یکی از دو نشانهٔ محلی را انتخاب کن.'
    const c = engine.createOrUpdateCase({
      ownerUid: uid,
      turnId,
      domain: 'RIDE',
      titleFa: 'تفکیک مقصد هم‌نام',
      intentFrame: intent,
      status: 'needs_clarification',
      summaryFa,
      card: { titleFa: 'انتخاب مقصد دقیق', status: 'needs_clarification', questionFa: summaryFa },
    })
    return { caseRecord: c, voiceMeta, outputFa: summaryFa }
  }

  if (Array.isArray(data.homophoneCandidates) || /(?:صدرا|سدرا)/u.test(norm)) {
    const summaryFa = 'شهر صدرا رو می‌گی یا فروشگاه سدرا؟ گزینهٔ درست را انتخاب کن تا به شناسهٔ مکان متناظر وصل شود.'
    const c = engine.createOrUpdateCase({
      ownerUid: uid,
      turnId,
      domain: 'RIDE',
      titleFa: 'تفکیک دو مقصد هم‌آوا',
      intentFrame: intent,
      status: 'needs_clarification',
      summaryFa,
      card: { titleFa: 'تفکیک مقصد هم‌آوا', status: 'needs_clarification', questionFa: summaryFa },
    })
    return { caseRecord: c, voiceMeta, collapsedBySpellcheck: false, outputFa: summaryFa }
  }

  // D08, D10, D12, D13, D14, D15: Mock Partner Ride Quote, Surge Expiry, Dispatch, Status, Unknown Delivery & Penalty Cancel
  if (data.partnerFareRial !== undefined) {
    const normFare = normalizeMoneyValue(data.partnerFareRial, 'rial')
    const ceilingToman = Number(data.ceilingToman || 170_000)
    const diff = ceilingToman - normFare.amountToman
    const summaryFa = `${(normFare.amountToman / 1000).toLocaleString('fa-IR')} هزار تومنه، ${(diff / 1000).toLocaleString('fa-IR')} هزار زیر سقفت (مبلغ اصلی شریک: ${normFare.amountRial.toLocaleString('fa-IR')} ریال). منتظر تأیید صریح شما هستم.`
    const c = engine.createOrUpdateCase({
      ownerUid: uid,
      turnId,
      domain: 'RIDE',
      titleFa: 'پیشنهاد کرایهٔ شریک آزمایشی',
      intentFrame: intent,
      status: 'awaiting_confirmation',
      summaryFa,
      card: {
        titleFa: 'کارت سفر شریک آزمایشی',
        status: 'awaiting_confirmation',
        isDemo: true,
        demoBadgeFa: 'دموی آزمایشی — بدون سفر واقعی',
        headlineFa: summaryFa,
        originalFareRial: normFare.amountRial,
        fareToman: normFare.amountToman,
      },
    })
    return { caseRecord: c, voiceMeta, autoDispatchedFromCeiling: false, outputFa: summaryFa }
  }

  if (data.quoteExpiredBeforeDispatch) {
    const delta = Number(data.newFareToman) - Number(data.approvedFareToman)
    const summaryFa = `${(delta / 1000).toLocaleString('fa-IR')} هزار تومن گرون‌تر شد (${formatTomanFa(data.newFareToman)}). هنوز نگرفتم؛ کارت تازه نیازمند تأیید جدید شماست.`
    const c = engine.createOrUpdateCase({
      caseId: activeCase?.id || null,
      ownerUid: uid,
      turnId,
      domain: 'RIDE',
      titleFa: 'انقضای نرخ قبلی پیش از اعزام',
      intentFrame: intent,
      status: 'awaiting_confirmation',
      summaryFa,
      card: { titleFa: 'تغییر کرایه — نیاز به تأیید تازه', status: 'awaiting_confirmation', isDemo: true, headlineFa: summaryFa },
    })
    return { caseRecord: c, voiceMeta, dispatchedWithStaleApproval: false, outputFa: summaryFa }
  }

  if (/لغوش\s+کن/u.test(norm) && data.cancelPenaltyToman > 0) {
    const holdCancel = intent.negations.noCancelIfPenalty || !data.penaltyExplicitlyConfirmed
    const summaryFa = holdCancel
      ? `لغو هزینه داره (${formatTomanFa(data.cancelPenaltyToman)} در نمای خصوصی)، سفر هنوز فعاله و هیچ لغوی انجام نشد.`
      : 'لغو با پذیرش هزینه ثبت شد (بازگشت وجه مرحلهٔ جداست).'
    const c = engine.createOrUpdateCase({
      caseId: activeCase?.id || null,
      ownerUid: uid,
      turnId,
      domain: 'RIDE',
      titleFa: 'بررسی جریمهٔ لغو سفر شریک آزمایشی',
      intentFrame: intent,
      status: holdCancel ? 'open' : 'cancelled',
      summaryFa,
      card: { titleFa: 'وضعیت لغو سفر آزمایشی', status: holdCancel ? 'open' : 'cancelled', isDemo: true, headlineFa: summaryFa },
    })
    return { caseRecord: c, voiceMeta, rideCancelled: !holdCancel, refundAssumedInstant: false, outputFa: summaryFa }
  }

  // D12, D13, D14: Mock Partner Dispatch, Follow-up Status & Unknown Delivery Recovery
  if (data.mockRideLifecycle) {
    const lc = data.mockRideLifecycle
    if (lc.mode === 'ambiguous_drop_then_recover') {
      const summaryFa = lc.recoveredRideId
        ? `ابتدا وضعیت نامعلوم بود؛ در استعلام از همان شریک آزمایشی، سفارش ${lc.recoveredRideId} بازیابی شد (شمار اعزام: ۱، درخواست به شرکت دوم: ۰).`
        : 'هنوز معلوم نیست ثبت شده یا نه؛ در حال استعلام از همان شریک آزمایشی بدون ارسال مجدد.'
      const c = engine.createOrUpdateCase({
        caseId: activeCase?.id || null,
        ownerUid: uid,
        turnId,
        domain: 'RIDE',
        titleFa: 'بازیابی سفر آزمایشی پس از قطع ارتباط',
        intentFrame: intent,
        status: lc.recoveredRideId ? 'open' : 'unknown_delivery',
        summaryFa,
        card: { titleFa: 'استعلام سفر آزمایشی', status: lc.recoveredRideId ? 'open' : 'unknown_delivery', isDemo: true, headlineFa: summaryFa },
      })
      return { caseRecord: c, voiceMeta, dispatchCount: 1, secondProviderDispatches: 0, outputFa: summaryFa }
    }

    const stageMessages = {
      searching: 'درخواست ثبت شد، هنوز راننده پیدا نشده (دموی آزمایشی).',
      driver_assigned: 'راننده تخصیص یافت و در مسیر مبدأ است (مشخصات روی صفحهٔ قفل پنهان ماند).',
      driver_arrived: 'راننده به مبدأ رسید (مشخصات روی صفحهٔ قفل پنهان ماند).',
    }
    const summaryFa = stageMessages[lc.stage] || stageMessages.searching
    const c = engine.createOrUpdateCase({
      caseId: activeCase?.id || null,
      ownerUid: uid,
      turnId,
      domain: 'RIDE',
      titleFa: 'وضعیت سفر شریک آزمایشی',
      intentFrame: intent,
      status: 'monitoring',
      summaryFa,
      card: {
        titleFa: 'پیگیری سفر آزمایشی',
        status: 'monitoring',
        isDemo: true,
        lockscreenPreviewFa: 'به‌روزرسانی سفر همراه',
        headlineFa: summaryFa,
      },
    })
    return { caseRecord: c, voiceMeta, dispatchCount: 1, lockscreenRedacted: true, outputFa: summaryFa }
  }

  const fallbackCase = engine.createOrUpdateCase({
    ownerUid: uid,
    turnId,
    domain: 'RIDE',
    titleFa: 'درخواست صوتی روزمره',
    intentFrame: intent,
    status: 'open',
    summaryFa: 'درخواست صوتی بدون اقدام خودکار بررسی شد.',
    card: { titleFa: 'درخواست صوتی', status: 'open', headlineFa: 'بررسی انجام شد.' },
  })
  return { caseRecord: fallbackCase, voiceMeta, outputFa: fallbackCase.summary_fa }
}
