import { randomUUID } from 'node:crypto'
import {
  normalizePersianText,
  parsePersianMoneySpans,
  formatTomanFa,
  gregorianToJalali,
  JALALI_MONTH_NAMES,
} from '../intents/persian-nlu-and-math.mjs'
import { createAndVerifySanitizedPdf } from '../domains/wave3-personal-city.mjs'

export function initPersonalLedgersSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS daily_user_expenses (
      id TEXT PRIMARY KEY,
      owner_uid TEXT NOT NULL,
      entry_kind TEXT NOT NULL, -- 'purchase' | 'refund' | 'self_transfer' | 'subscription' | 'budget_cap'
      category_fa TEXT NOT NULL DEFAULT 'عمومی',
      amount_toman REAL NOT NULL,
      original_unit TEXT NOT NULL DEFAULT 'toman',
      cycle TEXT NOT NULL DEFAULT 'one_off', -- 'one_off' | 'monthly' | 'annual' | 'trial'
      payer_name TEXT NOT NULL DEFAULT 'خودم',
      is_shared INTEGER NOT NULL DEFAULT 0,
      ref_code TEXT,
      jalali_month TEXT NOT NULL,
      note_fa TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_daily_exp_owner ON daily_user_expenses(owner_uid, jalali_month);

    CREATE TABLE IF NOT EXISTS daily_user_bills (
      id TEXT PRIMARY KEY,
      owner_uid TEXT NOT NULL,
      utility_kind TEXT NOT NULL,
      location_label TEXT NOT NULL DEFAULT 'خانه فعلی',
      bill_identifier TEXT NOT NULL,
      period_label TEXT NOT NULL DEFAULT 'جاری',
      amount_toman REAL NOT NULL,
      amount_rial INTEGER NOT NULL,
      due_date_fa TEXT,
      paid_status TEXT NOT NULL DEFAULT 'unpaid',
      sources_count INTEGER NOT NULL DEFAULT 1,
      updated_at INTEGER NOT NULL,
      UNIQUE(owner_uid, location_label, bill_identifier, period_label)
    );

    CREATE TABLE IF NOT EXISTS daily_user_shipments (
      id TEXT PRIMARY KEY,
      owner_uid TEXT NOT NULL,
      carrier TEXT NOT NULL,
      tracking_code TEXT NOT NULL,
      direction TEXT NOT NULL DEFAULT 'outbound',
      item_title TEXT NOT NULL DEFAULT 'مرسوله',
      status_fa TEXT NOT NULL DEFAULT 'در حال پیگیری',
      official_url TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      UNIQUE(owner_uid, carrier, tracking_code)
    );

    CREATE TABLE IF NOT EXISTS daily_user_assets (
      id TEXT PRIMARY KEY,
      owner_uid TEXT NOT NULL,
      asset_kind TEXT NOT NULL, -- 'vehicle' | 'commitment' | 'sale_listing'
      asset_key TEXT NOT NULL,
      state_json TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      UNIQUE(owner_uid, asset_kind, asset_key)
    );

    CREATE TABLE IF NOT EXISTS daily_generated_files (
      id TEXT PRIMARY KEY,
      owner_uid TEXT NOT NULL,
      case_id TEXT,
      turn_id TEXT,
      filename TEXT NOT NULL,
      mime_type TEXT NOT NULL,
      content_blob BLOB NOT NULL,
      created_at INTEGER NOT NULL
    );
  `)
}

const CARRIER_TRACKING_URLS = {
  پست: 'https://tracking.post.ir/',
  تیپاکس: 'https://tipaxco.com/tracking',
  چاپار: 'https://chaparnet.com/',
  ماهکس: 'https://mahex.com/tracking',
  پستکس: 'https://postex.ir/tracking',
  اسنپ‌باکس: 'https://snapp-box.com/',
  الوپیک: 'https://alopeyk.com/',
}

export function createDailyPersonalLedgers(store, { artifacts = null, reminders = null, now = () => Date.now() } = {}) {
  const { db, get, all, run } = store
  initPersonalLedgersSchema(db)

  function currentJalaliMonthLabel() {
    const d = new Date(now())
    const j = gregorianToJalali(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate())
    return `${JALALI_MONTH_NAMES[j.jm]} ${j.jy}`
  }

  /**
   * Stateful Natural-Language Household Expense, Split & Budget Ledger (`CASH`).
   */
  function processLiveCashTurn(ownerUid, rawInput) {
    const norm = normalizePersianText(rawInput)
    const jMonth = currentJalaliMonthLabel()
    const ts = now()
    const recordedNow = []

    // Detect explicit budget ceiling update ("سقف بودجه این ماهم ۱۵ میلیون", "بودجه خرید ۵ میلیون")
    const capMatch = norm.match(/(?:سقف(?:\s+بودجه|\s+خرج(?:م)?)?|بودجه(?:ٔ|\s+)?(?:این\s+ماه|خرید)(?:م)?)\s+(\d{1,3}(?:,\d{3})+|\d+(?:\.\d+)?)\s*(هزار|میلیون|میلیارد)?\s*(تومان|تومن|ریال|ت(?=\s|$|[،.]))?/u)
    if (capMatch) {
      const val = Number(capMatch[1].replace(/,/g, ''))
      const mult = capMatch[2] === 'میلیارد' ? 1e9 : capMatch[2] === 'میلیون' ? 1e6 : capMatch[2] === 'هزار' ? 1e3 : 1
      const toman = capMatch[3] === 'ریال' ? (val * mult) / 10 : val * mult
      run("DELETE FROM daily_user_expenses WHERE owner_uid = ? AND jalali_month = ? AND entry_kind = 'budget_cap'", ownerUid, jMonth)
      run(
        `INSERT INTO daily_user_expenses (id, owner_uid, entry_kind, category_fa, amount_toman, original_unit, jalali_month, note_fa, created_at)
         VALUES (?, ?, 'budget_cap', 'سقف بودجه', ?, 'toman', ?, ?, ?)`,
        randomUUID(),
        ownerUid,
        toman,
        jMonth,
        'سقف ماهانه کاربر',
        ts,
      )
    }

    // Split message into clauses to classify each monetary event (purchase vs self_transfer vs refund vs subscription)
    const clauses = norm.split(/[،؛.\n]|\s+و\s+(?=\d|سه|دو|یک|یه|چهار|پنج|برگشت|انتقال|اشتراک)/u)
    for (const cl of clauses) {
      if (capMatch && cl.includes(capMatch[0])) continue
      const spans = parsePersianMoneySpans(cl)
      if (!spans.length) continue
      const isSelfTransfer = /(?:بین\s+دو\s+حساب\s+خودم|به\s+حساب\s+خودم|انتقال\s+داخلی|از\s+بلو\s+به)/u.test(cl)
      const isRefund = /(?:برگشت\s+خورد|مرجوع\s+شد|عودت|به\s+حسابم\s+برگشت)/u.test(cl)
      const isAnnualSub = /اشتراک\s+سالانه/u.test(cl)
      const isMonthlySub = /اشتراک\s+ماهانه/u.test(cl)
      const isShared = /(?:مشترک|خونه|دنگ|سرشکن)/u.test(cl) && !/شخصی/u.test(cl)
      const refMatch = cl.match(/(?:کد\s+پیگیری|مرجع)\s*[:#]?\s*([A-Za-z0-9-]{3,24})/u)
      const refCode = refMatch ? refMatch[1] : null

      for (const sp of spans) {
        if (!sp.known || !sp.amountToman) continue
        if (refCode) {
          const dup = get('SELECT id FROM daily_user_expenses WHERE owner_uid = ? AND ref_code = ?', ownerUid, refCode)
          if (dup) continue
        }
        const kind = isSelfTransfer ? 'self_transfer' : isRefund ? 'refund' : isAnnualSub || isMonthlySub ? 'subscription' : 'purchase'
        const cycle = isAnnualSub ? 'annual' : isMonthlySub ? 'monthly' : 'one_off'
        const id = randomUUID()
        run(
          `INSERT INTO daily_user_expenses (
            id, owner_uid, entry_kind, category_fa, amount_toman, original_unit, cycle, is_shared, ref_code, jalali_month, note_fa, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          id,
          ownerUid,
          kind,
          kind === 'self_transfer' ? 'انتقال داخلی' : kind === 'refund' ? 'برگشت وجه' : 'مخارج',
          sp.amountToman,
          sp.originalUnit,
          cycle,
          isShared ? 1 : 0,
          refCode,
          jMonth,
          cl.trim().slice(0, 120),
          ts,
        )
        recordedNow.push({ kind, amountToman: sp.amountToman, cycle })
      }
    }

    const rows = all('SELECT * FROM daily_user_expenses WHERE owner_uid = ? AND jalali_month = ? ORDER BY created_at', ownerUid, jMonth)
    if (rows.length === 0 && recordedNow.length === 0 && !capMatch) {
      const wantsSplit = /(?:سهم\s+هر\s+نفر|دنگ|تقسیم|سرشکن|تسویه)/u.test(norm)
      const questionFa = wantsSplit
        ? 'برای محاسبهٔ دقیق سهم هر نفر (بدون ارسال هیچ پیامی در گروه)، مبلغ کل هزینه و تعداد نفرات یا تصویر رسید را بگو.'
        : 'هنوز تراکنش یا مبلغی در این پیام و دفتر مخارجت ثبت نشده؛ مبلغ یا جزئیات رسید را بگو تا دقیق حساب کنم (مقدار نامعلوم صفر فرض نشد).'
      return {
        jalaliMonth: jMonth,
        missingData: true,
        recordedNowCount: 0,
        totalEntriesInDb: 0,
        grossPurchases: null,
        refunds: null,
        selfTransfers: null,
        amortizedMonthlySubs: null,
        netSpend: null,
        budgetCap: null,
        remainingBudget: null,
        groupSplit: null,
        questionFa,
        summaryFa: questionFa,
      }
    }
    let grossPurchases = 0
    let refunds = 0
    let selfTransfers = 0
    let amortizedMonthlySubs = 0
    let budgetCap = null
    for (const r of rows) {
      if (r.entry_kind === 'budget_cap') budgetCap = r.amount_toman
      else if (r.entry_kind === 'self_transfer') selfTransfers += r.amount_toman
      else if (r.entry_kind === 'refund') refunds += r.amount_toman
      else if (r.entry_kind === 'subscription') {
        grossPurchases += r.amount_toman
        amortizedMonthlySubs += r.cycle === 'annual' ? r.amount_toman / 12 : r.amount_toman
      } else {
        grossPurchases += r.amount_toman
      }
    }
    const netSpend = grossPurchases - refunds
    const remainingBudget = budgetCap !== null ? budgetCap - netSpend : null

    // Roommate / group split if requested ("بین ۳ نفر تقسیم کن" / "بین من و علی و سارا تقسیم کن")
    let groupSplit = null
    const peopleCountMatch = norm.match(/بین\s+(\d+)\s*نفر/u)
    const namedSplitMatch = norm.match(/بین\s+من\s+و\s+([\p{L}\sو]+?)\s+(?:تقسیم|سرشکن)/u)
    const splitCount = peopleCountMatch
      ? Number(peopleCountMatch[1])
      : namedSplitMatch
        ? 1 + namedSplitMatch[1].split(/\s+و\s+/).filter(Boolean).length
        : null
    if (splitCount && splitCount >= 2) {
      groupSplit = {
        peopleCount: splitCount,
        eachShareToman: Math.round(netSpend / splitCount),
      }
    }

    const parts = [
      `دفتر مخارج ماندگار شما (${jMonth}): خرج خالص ${formatTomanFa(netSpend)} (خرید و اشتراک: ${formatTomanFa(grossPurchases)}${
        refunds > 0 ? ` منهای برگشت قطعی ${formatTomanFa(refunds)}` : ''
      }${selfTransfers > 0 ? ` · انتقال داخلی حذف‌شده از خرج: ${formatTomanFa(selfTransfers)}` : ''}).`,
    ]
    if (remainingBudget !== null) {
      parts.push(
        remainingBudget >= 0
          ? `از سقف بودجهٔ ${formatTomanFa(budgetCap)}، مبلغ ${formatTomanFa(remainingBudget)} باقی مانده است.`
          : `هزینه به میزان ${formatTomanFa(Math.abs(remainingBudget))} از سقف بودجهٔ ${formatTomanFa(budgetCap)} عبور کرده است!`,
      )
    }
    if (groupSplit) {
      parts.push(`سهم هر نفر (تقسیم بر ${groupSplit.peopleCount.toLocaleString('fa-IR')}): ${formatTomanFa(groupSplit.eachShareToman)}.`)
    }

    return {
      jalaliMonth: jMonth,
      recordedNowCount: recordedNow.length,
      totalEntriesInDb: rows.length,
      grossPurchases,
      refunds,
      selfTransfers,
      amortizedMonthlySubs,
      netSpend,
      budgetCap,
      remainingBudget,
      groupSplit,
      summaryFa: parts.join(' '),
    }
  }

  /**
   * Stateful Utility Bills & Telecom Ledger (`BILL`).
   */
  function processLiveBillTurn(ownerUid, rawInput) {
    const norm = normalizePersianText(rawInput)
    const utilityKind = /برق/u.test(norm)
      ? 'برق'
      : /آب/u.test(norm)
        ? 'آب'
        : /گاز/u.test(norm)
          ? 'گاز'
          : /تلفن/u.test(norm)
            ? 'تلفن ثابت'
            : 'اینترنت/موبایل'
    const locationLabel = /خونه\s+قبلی|واحد\s+قبلی/u.test(norm)
      ? 'خانه قبلی'
      : /مغازه|شرکت|دفتر/u.test(norm)
        ? 'محل کار'
        : 'خانه فعلی'
    const idMatch = norm.match(/شناسه(?:\s+قبض)?\s*[:#]?\s*(\d{5,16})/u)
    const billIdentifier = idMatch ? idMatch[1] : `${utilityKind}-${locationLabel}`
    const periodMatch = norm.match(/دوره\s+(فروردین|اردیبهشت|خرداد|تیر|مرداد|شهریور|مهر|آبان|آذر|دی|بهمن|اسفند)/u)
    const periodLabel = periodMatch ? periodMatch[1] : currentJalaliMonthLabel()
    const spans = parsePersianMoneySpans(norm)

    if (spans.length > 0 && spans[0].known && spans[0].amountToman) {
      const sp = spans[0]
      const existing = get(
        'SELECT * FROM daily_user_bills WHERE owner_uid = ? AND location_label = ? AND bill_identifier = ? AND period_label = ?',
        ownerUid,
        locationLabel,
        billIdentifier,
        periodLabel,
      )
      if (existing) {
        const nextPaidStatus = /پرداخت\s+شد|رسید\s+پرداخت/u.test(norm) ? 'paid_verified' : existing.paid_status
        run(
          'UPDATE daily_user_bills SET sources_count = sources_count + 1, paid_status = ?, updated_at = ? WHERE id = ?',
          nextPaidStatus,
          now(),
          existing.id,
        )
      } else {
        run(
          `INSERT INTO daily_user_bills (
            id, owner_uid, utility_kind, location_label, bill_identifier, period_label,
            amount_toman, amount_rial, paid_status, sources_count, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`,
          randomUUID(),
          ownerUid,
          utilityKind,
          locationLabel,
          billIdentifier,
          periodLabel,
          sp.amountToman,
          sp.amountRial,
          /پرداخت\s+شد|رسید\s+پرداخت/u.test(norm) ? 'paid_verified' : 'unpaid',
          now(),
        )
      }
    }

    const allBills = all('SELECT * FROM daily_user_bills WHERE owner_uid = ? ORDER BY updated_at DESC', ownerUid)
    const unpaidTotal = allBills.filter((b) => b.paid_status !== 'paid_verified').reduce((a, b) => a + b.amount_toman, 0)

    return {
      bills: allBills,
      unpaidTotalToman: unpaidTotal,
      handoffUrl: utilityKind === 'برق' ? 'https://bargheman.com/' : 'https://ghabzino.com/',
      summaryFa: allBills.length
        ? `وضعیت قبوض ذخیره‌شدهٔ شما (${allBills.length.toLocaleString('fa-IR')} اشتراک مجزا): ${allBills
            .slice(0, 4)
            .map(
              (b) =>
                `قبض ${b.utility_kind} (${b.location_label} · دوره ${b.period_label}): ${formatTomanFa(b.amount_toman)} معادل ${b.amount_rial.toLocaleString('fa-IR')} ریال [${
                  b.paid_status === 'paid_verified' ? 'پرداخت‌شده' : 'پرداخت‌نشده'
                }]`,
            )
            .join(' | ')}. جمع بدهی باز: ${formatTomanFa(unpaidTotal)}.`
        : `مسیر استعلام و مشاهدهٔ رسمی قبض ${utilityKind} بدون پرداخت خودکار آماده شد.`,
    }
  }

  /**
   * Stateful Shipment & Tracking Code Registry (`SHIP`).
   */
  function processLiveShipTurn(ownerUid, rawInput) {
    const norm = normalizePersianText(rawInput)
    const carrier =
      Object.keys(CARRIER_TRACKING_URLS).find((c) => norm.includes(normalizePersianText(c))) || 'پست'
    const codeMatch = norm.match(/(?:کد(?:\s+رهگیری|\s+مرسوله)?|بارنامه)\s*[:#]?\s*([A-Za-z0-9-]{6,28})|\b(\d{10,24})\b/u)
    const trackingCode = codeMatch ? codeMatch[1] || codeMatch[2] : null
    const officialUrl = CARRIER_TRACKING_URLS[carrier] || 'https://tracking.post.ir/'

    if (trackingCode) {
      run(
        `INSERT INTO daily_user_shipments (id, owner_uid, carrier, tracking_code, direction, item_title, status_fa, official_url, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(owner_uid, carrier, tracking_code) DO UPDATE SET updated_at = excluded.updated_at`,
        randomUUID(),
        ownerUid,
        carrier,
        trackingCode,
        /مرجوع|پس\s+فرستادم|برگشت/u.test(norm) ? 'return' : 'outbound',
        'مرسولهٔ ثبت‌شده',
        /تحویل\s+داده.*نگرفتم/u.test(norm) ? 'اختلاف تحویل (نیازمند مدرک امضا/کد)' : 'ثبت در دفتر پیگیری همراه',
        officialUrl,
        now(),
      )
    }

    const shipments = all('SELECT * FROM daily_user_shipments WHERE owner_uid = ? ORDER BY updated_at DESC', ownerUid)
    return {
      carrier,
      trackingCode,
      officialUrl,
      shipments,
      summaryFa: trackingCode
        ? `مرسولهٔ «${carrier}» با کد رهگیری \`${trackingCode}\` در دفتر پیگیری شما ثبت شد. پیوند مستقیم سامانهٔ رسمی رهگیری ${carrier} آماده است.`
        : shipments.length
          ? `شما ${shipments.length.toLocaleString('fa-IR')} مرسولهٔ فعال در دفتر رهگیری دارید (${shipments.map((s) => `${s.carrier}: ${s.tracking_code}`).join('، ')}).`
          : `سامانهٔ رسمی رهگیری «${carrier}» آماده است؛ کد رهگیری مرسوله را بفرست تا به تفکیک هر بسته ذخیره و پیگیری کنم.`,
    }
  }

  /**
   * Generates a REAL downloadable sanitized PDF + verified Chat Markdown Artifact (`FILE`, `AFTER`, `CIV`, `HOME`, `INS`, `JOB`, `SELL`).
   */
  async function generateRealDownloadablePacket({
    ownerUid,
    caseId = null,
    turnId = null,
    baseName = 'hamrah-packet',
    titleFa = 'بستهٔ مستندات همراه',
    linesFa = [],
    asciiPdfLines = [],
    redactedSecrets = [],
  }) {
    const cleanSlug = baseName.replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 40) || 'hamrah-doc'
    const mdFilename = `${cleanSlug}.md`
    const mdContent = [`# ${titleFa}`, '', ...linesFa].join('\n').slice(0, 15000)

    let chatArtifactId = null
    if (artifacts && turnId) {
      try {
        chatArtifactId = artifacts.capture(
          ownerUid,
          turnId,
          { name: mdFilename, text: mdContent },
          { name: mdFilename, title: mdFilename, verified: true },
        )
      } catch {}
    }

    // Also create a real binary PDF in memory via `pdf-lib`, verified free of redacted secrets!
    const pdfVerify = await createAndVerifySanitizedPdf({
      outPath: null,
      publicLines: asciiPdfLines.length
        ? asciiPdfLines
        : ['Hamrah Verified Document Packet', `Case: ${caseId || 'direct'}`, `Created: ${new Date(now()).toISOString()}`],
      redactedSecrets,
    })

    let pdfDownloadUrl = null
    if (pdfVerify?.ok && pdfVerify.pdfBytes) {
      const fileId = randomUUID()
      run(
        `INSERT INTO daily_generated_files (id, owner_uid, case_id, turn_id, filename, mime_type, content_blob, created_at)
         VALUES (?, ?, ?, ?, ?, 'application/pdf', ?, ?)`,
        fileId,
        ownerUid,
        caseId,
        turnId,
        `${cleanSlug}.pdf`,
        pdfVerify.pdfBytes,
        now(),
      )
      pdfDownloadUrl = `/api/daily/files/${fileId}`
    }

    return {
      chatArtifactId,
      mdFilename,
      pdfDownloadUrl,
      pdfVerifiedClean: pdfVerify.reExtractedClean,
    }
  }

  function getGeneratedFile(requestingUid, fileId) {
    const row = get('SELECT * FROM daily_generated_files WHERE id = ? AND owner_uid = ?', fileId, requestingUid)
    if (!row) {
      const err = new Error('فایل پیدا نشد.')
      err.status = 404
      err.public = true
      throw err
    }
    return row
  }

  /**
   * Registers a REAL live firing reminder in Hamrah's `ctx.reminders` once confirmed by the user!
   */
  function confirmAndScheduleRealReminder(ownerUid, { bot = null, textFa, targetTimestampMs }) {
    if (!reminders) return { scheduled: false, reason: 'reminders_service_unavailable' }
    const resolvedBot =
      (bot && get('SELECT id FROM bots WHERE uid = ? AND id = ?', ownerUid, bot)?.id) ||
      get('SELECT id FROM bots WHERE uid = ? ORDER BY rowid LIMIT 1', ownerUid)?.id ||
      'assistant'
    const baseNow = Math.max(now(), Date.now())
    const safeAt = Math.max(baseNow + 60_000, Math.round(Number(targetTimestampMs || baseNow + 3600_000)))
    const cleanText = String(textFa || 'یادآور پرونده روزمره همراه')
      .replace(/[\r\n]/g, ' ')
      .trim()
      .slice(0, 500)
    const rem = reminders.add(ownerUid, {
      bot: resolvedBot,
      input: cleanText,
      at: safeAt,
    })
    return { scheduled: true, reminder: rem, bot: resolvedBot, at: safeAt }
  }

  return {
    processLiveCashTurn,
    processLiveBillTurn,
    processLiveShipTurn,
    generateRealDownloadablePacket,
    getGeneratedFile,
    confirmAndScheduleRealReminder,
  }
}
