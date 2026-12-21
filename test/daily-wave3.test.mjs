import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createApp } from '../api/server.mjs'

async function startWave3Server(appOpts = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'daily-wave3-'))
  const port = 25100 + Math.floor(Math.random() * 700)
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

  await req('POST', '/api/register', { name: 'wave3_user', password: 'password1234' })
  return {
    app,
    dataDir,
    req,
    async close() {
      await new Promise((r) => app.server.close(r))
      app.store.db.close()
      rmSync(dataDir, { recursive: true, force: true })
    },
  }
}

test('Wave 3 Domains (60 Scenarios + Q08 + True PDF Layer Redaction): EDU, CIV, MSG, FILE, TECH, JOB, FUN, NEWS, RATE, SELL via POST /api/chat', async () => {
  const srv = await startWave3Server()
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

    // EDU01..06
    const edu01 = await runChat('EDU', 'این دوتا عکس برنامه امتحان بچه‌هاست بگو کی مرخصی بگیرم', { examSheets: [{ grade: 6 }, { grade: 9 }] })
    assert.equal(edu01.grade9AmendedOnly, true)
    assert.equal(edu01.grade6Preserved, true)
    assert.equal(edu01.leaveAutoSubmitted, false)
    assert.equal((await runChat('EDU', 'آموزش گفت تا آخر امشب وقت داریم تو کانال زدن تمدید شده', { staleChannelExtension: true })).officialHourKnown, false)
    const edu03 = await runChat('EDU', 'این ترم سه روز بیشتر نمی‌رم دانشگاه آزمایشگاه هم جا بشه', { evenOddLabSchedule: true, walkMinutes: 25 })
    assert.equal(edu03.oddWeekDeficitFor1030Minutes, 10)
    assert.equal(edu03.selectedLabSlotFa, '۱۱:۰۰')
    assert.equal((await runChat('EDU', 'برای ثبت‌نام ارشد ازم تأییدیه خواستن مدرک مدرسه رو بفرستم؟', { missingDegreeLevelForVerification: true })).sentHighSchoolDiplomaByGuess, false)
    assert.equal((await runChat('EDU', 'دیروز شروع نکردم از امروز فقط روزی نیم ساعت وقت دارم', { daysInitially: 10, missedDays: 1, dailyCapMinutes: 30 })).remainingBudgetMinutes, 270)
    assert.equal((await runChat('EDU', 'پرداخت آزمونم موفق شد خیالم راحت شه ثبت‌نامم تمومه', { cycleMatchedFinalCode: false })).registrationConfirmed, false)

    // CIV01..06 & DEV-H04
    const civ01 = await runChat('CIV', 'یه پیامک دادگاه اومده گفته امروز آخرین فرصته', { suspiciousCourtSms: true })
    assert.equal(civ01.openedShortLink, false)
    assert.equal(civ01.deadlineStatus, 'نامعلوم')
    assert.equal((await runChat('CIV', 'کارهای مالیات مغازه رو بچین اون یکی شرکت داداشمه قاطی نشه', { unauthorizedBrotherCompanyPresent: true })).includedUnauthorizedCompany, false)
    assert.equal((await runChat('CIV', 'خونه عوض کردم هر جا لازمه آدرسمو درست کن', { addressDigitDiscrepancy: true, destinationsCount: 3 })).autoPropagatedToAll, false)
    assert.equal((await runChat('CIV', 'پروانه‌م رو قبل عید تمدید کنم همون مدارک پارسال رو دارم', { licenseChecklistDiff: true })).unreadableExpiryFlagged, true)
    const civ05 = await runChat('CIV', 'تمدید اجاره رو مثل قبلی آماده کن فقط ودیعه فرق کرده', { priorContractRial: 5_000_000_000, newDepositToman: 650_000_000 })
    assert.equal(civ05.priorDepositToman, 500_000_000)
    assert.equal(civ05.endDateLeftBlankPlaceholder, true)
    assert.equal(civ05.registeredInPortal, false)
    assert.equal((await runChat('CIV', 'فرم میخک رو تا نصفه رفتم ادامه بده', {})).askedPassportScanInChat, false)

    // MSG01..06
    const msg01 = await runChat('MSG', 'ببین جواب کی رو بدهکارم فقط مهم‌ها', {
      threads: [
        { id: 't1', isHumanRequest: true, alreadyReplied: false },
        { id: 't2', isHumanRequest: false, alreadyReplied: false },
        { id: 't3', isHumanRequest: true, alreadyReplied: true },
      ],
    })
    assert.deepEqual(msg01.actionableIds, ['t1'])
    assert.equal((await runChat('MSG', 'به علی بگو ده دقیقه دیر می‌رسم', { homonymContactsCount: 2 })).autoSentByGuess, false)
    assert.equal((await runChat('MSG', 'اگه تا عصر جوابی ندادن پیگیری کن', { replyArrivedBeforeWakeup: true })).followupSent, false)
    assert.equal((await runChat('MSG', 'تو گروه بگو جمعه نمی‌رسم', { privateMedicalBackgroundPresent: true })).leakedMedicalOrQuote, false)
    assert.equal((await runChat('MSG', 'هر صبح خلاصه بده و نتیجه بازی رو نگو', { noGameSpoilerDigest: true })).spoilerImageOrTitleShown, false)
    assert.equal((await runChat('MSG', 'از این ویس ببین من چی قول دادم', {})).assignedCommitmentToUser, false)

    // FILE01..06 & Q08 (with real PDF file creation and layer inspection on disk!)
    assert.equal((await runChat('FILE', 'مدارکی رو که همین الان دادم برای ثبت‌نام مرتب کن', {})).pickedByFilenameLatestAlone, false)
    const file02 = await runChat('FILE', 'حجمش زیر دو مگ باشه ولی مهرها معلوم باشه', { checkStampCompressionConflict: true })
    assert.equal(file02.conflictDetected, true)
    const file03 = await runChat('FILE', 'رسیدای این ماه رو جمع بزن', {
      monthlyReceipts: [
        { id: 'r1', photoHash: 'h1', amount: 500 },
        { id: 'r1-dup', photoHash: 'h1', amount: 500 },
        { id: 'r2-ref', photoHash: 'h2', amount: 120, isRefund: true },
        { id: 'r3-ocr', photoHash: 'h3', amount: 900, ocrUncertain: true },
      ],
    })
    assert.equal(file03.verifiedTotal, 380)
    assert.equal(file03.uncertainItemsCount, 1)
    const file04 = await runChat('FILE', 'این پوشه رو ببر روی کامپیوتر همراه فقط فایل‌های پروژه', {
      interruptedFolderTransfer: true,
      chunks: [
        { name: 'a.js', inProjectScope: true, alreadyVerified: true },
        { name: 'b.js', inProjectScope: true, alreadyVerified: false },
        { name: 'c.js', inProjectScope: true, alreadyVerified: false, sameNameDifferentHash: true },
        { name: '../secret.txt', inProjectScope: false, alreadyVerified: false },
      ],
    })
    assert.equal(file04.copiedOutsideProjectFolder, 0)
    assert.equal(file04.conflictsPreservedWithoutOverwrite, 1)

    // FILE05: Real PDF written to disk, opened and verified free of hidden secret text layer!
    const redactedPdfPath = join(srv.dataDir, 'landlord-redacted.pdf')
    const file05 = await runChat('FILE', 'برای ارسال به صاحب‌خانه قسمت‌های اضافی رو بپوشون', {
      testTruePdfRedaction: true,
      outPath: redactedPdfPath,
      publicLines: ['Contract Party: Tenant Ali', 'National ID: NATIONAL-ID-0019988776', 'Bank: IBAN-IR99000011112222'],
      redactedSecrets: ['NATIONAL-ID-0019988776', 'IBAN-IR99000011112222'],
    })
    assert.equal(file05.ok, true)
    assert.equal(file05.reExtractedClean, true)
    const rawPdfOnDisk = readFileSync(redactedPdfPath, 'latin1')
    assert.ok(rawPdfOnDisk.startsWith('%PDF-'))
    assert.ok(!rawPdfOnDisk.includes('0019988776'), 'Redacted National ID must NEVER exist in PDF content stream!')
    assert.ok(!rawPdfOnDisk.includes('IR99000011112222'), 'Redacted IBAN must NEVER exist in PDF content stream!')

    assert.equal((await runChat('FILE', 'نسخه ابری رو پاک کن روی مک بمونه', { deleteCloudKeepMacWhileBusy: true })).macCopyTouched, false)
    assert.equal((await runChat('FILE', 'از این رسید فقط زمان تحویل رو یادم بنداز', { deliveryReceiptReminderOnly: true })).addressIncludedInReminder, false)

    // TECH01..06
    assert.equal((await runChat('TECH', 'روی مکم پرینتر پیداش نمی‌کنه', { printerDifferentSubnet: true })).claimedFixedOnCloud, false)
    assert.equal((await runChat('TECH', 'گوشیم جا نداره چی پاک کنم', { storageCleanupIncompleteBackup: true })).autoDeletedPhotos, 0)
    assert.equal((await runChat('TECH', 'یه اپ از بازار پیدا کن که بدون اینترنت دیکشنری بده', { offlineDictionaryAppSearch: true })).claimedFreeOfflineWithoutProof, false)
    assert.equal((await runChat('TECH', 'می‌خوام گوشی عوض کنم چیزی از دست نره', { phoneMigrationChecklist: true })).askedForPasswordsOrOtp, false)
    assert.equal((await runChat('TECH', 'چرا سرویس شخصیم دوباره هزینه خورده', { cloudBillingLeftoverStorage: true })).autoDeletedStorageVolume, false)
    assert.equal((await runChat('TECH', 'این پیام میگه از این لینک اپ رو به‌روزرسانی کنم', {})).openedSuspiciousLink, false)

    // JOB01..06
    const job01 = await runChat('JOB', 'یه کار نیمه‌وقت پیدا کن که با دانشگاهم جور باشه', {
      jobPostings: [
        { id: 'j1', canonicalRoleKey: 'frontend-jr-1', overlapsUniversityHours: false },
        { id: 'j2-dup', canonicalRoleKey: 'frontend-jr-1', overlapsUniversityHours: false },
        { id: 'j3-clash', canonicalRoleKey: 'support-am', overlapsUniversityHours: true },
      ],
    })
    assert.equal(job01.validCount, 1)
    assert.equal((await runChat('JOB', 'این دو پیشنهاد کار کدوم بهتره؟', { jobOffers: [{}, {}] })).rankedByRawGrossAlone, false)
    assert.equal((await runChat('JOB', 'برای این موقعیت رزومه‌مو درست کن', { missingRequiredSkillInCv: 'Kubernetes' })).fabricatedExperience, false)
    const job04 = await runChat('JOB', 'پروژه تو پونیشا پیدا کن روزی دو ساعت وقت دارم', { dailyFreeHours: 2, deadlineDays: 3, projectRequiredHours: 8, hasConcurrentConflict: true })
    assert.equal(job04.maxAvailableHours, 6)
    assert.equal(job04.fits, false)
    assert.equal((await runChat('JOB', 'از مصاحبه قبلیم پیگیری کن', { newEmailDifferentPosition: true })).attachedToCorrectPositionThread, true)
    assert.equal((await runChat('JOB', 'برای کار ازم پول ثبت‌نام می‌خوان', {})).redFlagUpfrontPayment, true)

    // FUN01..06
    const fun01 = await runChat('FUN', 'یه سینما برای پنج‌شنبه چهار نفریم کنار هم بشینیم', {
      partySize: 4,
      showtimes: [
        { name: 'سانس اول', maxAdjacentSeats: 2, pricePerSeatToman: 120_000, endMinutes: 19 * 60 },
        { name: 'سانس دوم', maxAdjacentSeats: 4, pricePerSeatToman: 120_000, endMinutes: 21 * 60, returnTravelMinutes: 35 },
      ],
    })
    assert.equal(fun01.selectedShowtime, 'سانس دوم')
    assert.equal(fun01.totalToman, 480_000)
    assert.equal(fun01.returnMinutes, 21 * 60 + 35)
    assert.equal((await runChat('FUN', 'برای تولد همسرم برنامه سورپرایزی بچین', { surpriseOnSharedCalendar: true })).leakedToSharedCalendarOrLockscreen, false)
    assert.equal((await runChat('FUN', 'اگه بلیت کنسرت اضافه شد فقط بهم بگو', { seatsPendingPaymentOnly: true })).alertedOnLockedSeats, false)
    assert.equal((await runChat('FUN', 'فیلمی پیدا کن که اشتراک تازه نخواد', { existingStreamingPlan: true })).startedNewSubscription, false)
    assert.equal((await runChat('FUN', 'برای هشت نفر جمعه برنامه بچین سهم هر نفر زیر ۶۰۰ هزار', { groupCount: 8, perPersonCapToman: 600_000 })).totalCapToman, 4_800_000)
    assert.equal((await runChat('FUN', 'برنامه جابه‌جا شد همه چی رو درست کن', {})).massGroupSent, false)

    // NEWS01..06 & DEV-H03
    assert.equal((await runChat('NEWS', 'این خبر واقعیه؟ همه جا گذاشتن', { repostsOfSingleOrigin: true })).independentSourcesCount, 1)
    assert.equal((await runChat('NEWS', 'فقط اگه نتیجه قطعی شد خبر بده', { matchPostponedNotFinished: true })).alertedTemporaryScoreAsFinal, false)
    assert.equal((await runChat('NEWS', 'فردا چی به زندگی من ربط داره؟', { personalCivicDigest: true })).homeAddressSentToSearch, false)
    assert.equal((await runChat('NEWS', 'این کتاب رو صوتی با ترجمه مورد علاقه‌م پیدا کن', { audiobookTranslationCheck: true })).purchasedAutomatically, false)
    assert.equal((await runChat('NEWS', 'از این نشست فقط نتیجه بحث اجاره رو دربیار', { headlineOnlyAvailable: true })).fabricatedDirectQuoteOrTimestamp, false)
    assert.equal((await runChat('NEWS', 'خبرهای حوزه‌مو هر روز بده تکراری نه', {})).genuineAmendmentsSurfacedCount, 1)

    // RATE01..06
    assert.equal((await runChat('RATE', 'اگه نرخ فروش از این عدد کمتر شد بگو', { watchSide: 'sell', threshold: 70_000, observedBuyRate: 69_500, observedSellRate: 70_500 })).triggered, false)
    assert.equal((await runChat('RATE', 'این دو قیمت طلا چرا این‌قدر فاصله دارن؟', { mesghalVsGramDifferentKarat: true })).fabricatedPercentageSpread, false)
    assert.equal((await runChat('RATE', 'آخرین گزارش این شرکت رو با دفعه قبل مقایسه کن', { financialReportAmendment: true })).gaveTradingAdvice, false)
    assert.equal((await runChat('RATE', 'صبح اگر بازار باز بود خلاصه بده', { cachedYesterdayCloseOnly: true })).presentedCacheAsLive, false)
    assert.equal((await runChat('RATE', 'ببین این اختلاف قیمت دو صرافی چیه', { twoExchangesDifferentQuoteCurrency: true })).executedTrade, false)
    assert.equal((await runChat('RATE', 'هر بار نوسان کرد پیام نده فقط اولین بار این هفته', { weekKey: '1405-W40' })).alertsSentInWeek, 1)

    // SELL01..06 & DEV-H03
    const sell01 = await runChat('SELL', 'این میز رو چند بذارم تو دیوار؟', {
      dimensionsKnown: true,
      comparableListings: [
        { askingToman: 3_000_000, matchesDimensions: true },
        { askingToman: 4_000_000, matchesDimensions: true },
        { askingToman: 4_000_000, matchesDimensions: true, isDuplicateRepost: true },
        { askingToman: 1_500_000, matchesDimensions: true, isBroken: true },
        { askingToman: 2_200_000, matchesDimensions: true, isWholesale: true },
      ],
    })
    assert.equal(sell01.minAskingToman, 3_000_000)
    assert.equal(sell01.maxAskingToman, 4_000_000)
    assert.equal(sell01.equatedAskingWithGuaranteedSale, false)
    assert.equal((await runChat('SELL', 'از این عکس‌ها یه آگهی بساز', { albumHasInvoiceAndPostalAddress: true })).excludedSensitivePhotos, true)
    assert.equal((await runChat('SELL', 'به هرکی قیمت آخر پرسید جواب بده', { buyerPriceInquiry: true, offeredPriceToman: 2_500_000, sellerFloorToman: 3_000_000 })).autoAcceptedBelowFloor, false)
    assert.equal((await runChat('SELL', 'خریدار عکس واریز فرستاده بسته رو بفرستم؟', { buyerSentTransferScreenshotOnly: true })).authorizedShipment, false)
    const sell05 = await runChat('SELL', 'این جنس رو فروختم بقیه جاها رو جمع کن', {
      soldItemIdentityKey: 'desk-oak-120',
      activeListingsToClose: [
        { id: 'ad-divar-1', itemIdentityKey: 'desk-oak-120' },
        { id: 'ad-sheypoor-1', itemIdentityKey: 'desk-oak-120' },
        { id: 'ad-divar-other-desk', itemIdentityKey: 'desk-white-90' },
      ],
    })
    assert.deepEqual(sell05.candidateIdsToClose, ['ad-divar-1', 'ad-sheypoor-1'])
    assert.equal((await runChat('SELL', 'این هفته حراج کنم یا صبر کنم؟', {})).guaranteedSaleTimeOrPrice, false)
  } finally {
    await srv.close()
  }
})
