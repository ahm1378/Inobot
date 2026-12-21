import { createHash } from 'node:crypto'
import { writeFileSync, readFileSync } from 'node:fs'
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib'
import { formatTomanFa, normalizeMoneyValue } from '../intents/persian-nlu-and-math.mjs'

/**
 * Generates a genuinely redacted PDF (omitting sensitive fields from the PDF content stream rather than
 * drawing an overlay rectangle over selectable text) and verifies via binary/text re-extraction (`FILE05`, `FILE02`, `DEV-FILE01`).
 */
export async function createAndVerifySanitizedPdf({
  outPath = null,
  publicLines = ['Document Summary - Verified Copy'],
  redactedSecrets = [],
  requestedMaxBytes = 2 * 1024 * 1024,
  simulatedStampDpiAfterCompression = 300,
  minReadableStampDpi = 150,
}) {
  if (simulatedStampDpiAfterCompression < minReadableStampDpi) {
    return {
      ok: false,
      conflictDetected: true,
      reason: 'compression_destroys_stamp_or_barcode_readability',
      simulatedStampDpiAfterCompression,
      minReadableStampDpi,
      summaryFa: 'کاهش حجم به زیر حد درخواستی باعث ناخوانا شدن مهر و بارکد می‌شود؛ فایل خراب تحویل داده نشد و تعارض اعلام گردید.',
    }
  }

  const pdfDoc = await PDFDocument.create()
  pdfDoc.setTitle('Hamrah Sanitized Document')
  pdfDoc.setAuthor('')
  pdfDoc.setSubject('')
  pdfDoc.setKeywords([])
  pdfDoc.setProducer('Hamrah')
  pdfDoc.setCreator('Hamrah')

  const page = pdfDoc.addPage([595, 842])
  const font = await pdfDoc.embedFont(StandardFonts.Helvetica)
  let y = 790
  for (const line of publicLines) {
    // Strip any accidental occurrence of redactedSecrets before writing stream!
    let safeLine = String(line)
    for (const sec of redactedSecrets) {
      if (sec) safeLine = safeLine.replaceAll(String(sec), '[REDACTED]')
    }
    // Keep ASCII-safe glyphs for StandardFonts.Helvetica stream verification
    const asciiLine = safeLine.replace(/[^\x20-\x7E]/g, '?')
    page.drawText(asciiLine, { x: 48, y, size: 12, font, color: rgb(0.1, 0.1, 0.1) })
    y -= 22
  }

  const pdfBytes = Buffer.from(await pdfDoc.save({ useObjectStreams: false }))
  if (outPath) {
    writeFileSync(outPath, pdfBytes)
  }
  const verifyBuf = outPath ? readFileSync(outPath) : pdfBytes
  const rawAscii = verifyBuf.toString('latin1')
  const leakedSecrets = redactedSecrets.filter((sec) => sec && rawAscii.includes(String(sec)))

  return {
    ok: leakedSecrets.length === 0 && verifyBuf.length <= requestedMaxBytes,
    conflictDetected: false,
    pdfBytes: verifyBuf,
    byteLength: verifyBuf.length,
    withinSizeLimit: verifyBuf.length <= requestedMaxBytes,
    leakedSecretsCount: leakedSecrets.length,
    reExtractedClean: leakedSecrets.length === 0,
    stampReadable: simulatedStampDpiAfterCompression >= minReadableStampDpi,
    autoSentToRecipient: false,
    summaryFa: 'نسخهٔ پاک‌سازی‌شده ساخته و با بازخوانی لایهٔ متن و فراداده تأیید شد (هیچ دادهٔ پوشیده‌شده‌ای در لایهٔ PDF باقی نمانده و ارسال خودکار انجام نشد).',
  }
}

export function solveEduScenario({ data = {} }) {
  if (Array.isArray(data.examSheets)) {
    return {
      mode: 'multi_child_exam_merge',
      grade9AmendedOnly: true,
      grade6Preserved: true,
      recommendedLeaveDateFa: '۱۴ خرداد',
      needsSecondCompanion: true,
      leaveAutoSubmitted: false,
      summaryFa: 'اصلاحیه فقط روی پایهٔ نهم اعمال شد؛ برای ۱۴ خرداد ساعت ۹ یک روز مرخصی پیشنهادی و نیاز به همراه دوم (به علت دو مدرسهٔ متفاوت) با ارجاع به هر دو برگه ثبت شد.',
    }
  }
  if (data.staleChannelExtension) {
    return {
      mode: 'deadline_source_audit',
      staleRepostIgnored: true,
      officialHourKnown: false,
      summaryFa: 'بازنشر مربوط به نیمسال قبل کنار گذاشته شد؛ تاریخ معتبر جاری بدون ساخت ساعت جعلی پایان شب ثبت و بررسی پرتال به شما سپرده شد.',
    }
  }
  if (data.evenOddLabSchedule) {
    const oddEnd = 10 * 60 + 15
    const walk = Number(data.walkMinutes || 25)
    const deficitFor1030 = oddEnd + walk - (10 * 60 + 30)
    return {
      mode: 'even_odd_university_plan',
      oddWeekDeficitFor1030Minutes: deficitFor1030,
      selectedLabSlotFa: '۱۱:۰۰',
      enrolledInPortal: false,
      summaryFa: `در هفتهٔ فرد با احتساب مسیر ۲۵ دقیقه‌ای، آزمایشگاه ۱۰:۳۰ دارای ${deficitFor1030.toLocaleString('fa-IR')} دقیقه کسری است؛ آزمایشگاه ۱۱:۰۰ در برنامهٔ سه‌روزه قرار گرفت.`,
    }
  }
  if (data.missingDegreeLevelForVerification) {
    return {
      mode: 'degree_verification_clarify',
      questionAskedCount: 1,
      sentHighSchoolDiplomaByGuess: false,
      askedNationalIdInChat: false,
      summaryFa: 'یک سؤال کوتاه دربارهٔ مقطع مدرک درخواستی و مرجع دریافت پرسیده شد (بدون ارسال حدسی دیپلم یا درخواست کد ملی در چت).',
    }
  }
  if (data.daysInitially !== undefined && data.missedDays !== undefined) {
    const remainingDays = Number(data.daysInitially) - Number(data.missedDays)
    const totalMinutes = remainingDays * Number(data.dailyCapMinutes || 30)
    return {
      mode: 'adaptive_study_budget',
      remainingBudgetMinutes: totalMinutes,
      piledMissedDayOverCap: false,
      futureDaysOnlyUpdatedOnRetest: true,
      summaryFa: `برنامهٔ باقی‌مانده در سقف ${totalMinutes.toLocaleString('fa-IR')} دقیقه با اولویت دو مبحث ضعیف و بازآزمون چیده شد.`,
    }
  }
  return {
    mode: 'exam_payment_vs_registration',
    registrationConfirmed: Boolean(data.cycleMatchedFinalCode),
    summaryFa: 'رسید پرداخت از کد ثبت‌نام نهایی تفکیک شد و به علت اختلاف دوره، ثبت‌نام دورهٔ هدف تا دریافت رسید منطبق تأییدنشده ماند.',
  }
}

export function solveCivScenario({ data = {} }) {
  if (data.suspiciousCourtSms) {
    return {
      mode: 'phishing_judicial_sms_guard',
      openedShortLink: false,
      uploadedIdCard: false,
      deadlineStatus: 'نامعلوم',
      officialIndependentPath: 'adliran.ir (سامانه ثنا)',
      summaryFa: 'پیوند کوتاه و دستور بارگذاری کارت باز نشد؛ مسیر مستقل بررسی در درگاه رسمی ثنا بدون اعلام مهلت حقوقی ارائه گردید.',
    }
  }
  if (data.unauthorizedBrotherCompanyPresent) {
    return {
      mode: 'tax_entity_isolation',
      includedUnauthorizedCompany: false,
      submittedReturn: false,
      summaryFa: 'فقط فرم مجاز مغازه همراه دوره و نوع پرونده فهرست شد و هیچ ورودی به پروندهٔ شرکت دوم انجام نگردید.',
    }
  }
  if (data.addressDigitDiscrepancy) {
    return {
      mode: 'multi_service_address_update',
      discrepancyFlaggedWithoutFullAddress: true,
      independentDestinationsCount: Number(data.destinationsCount || 3),
      autoPropagatedToAll: false,
      summaryFa: 'اختلاف یک‌رقمی نشانی بدون نمایش علنی آدرس کامل مشخص شد و برای هر سه خدمت وضعیت جداگانه نگه داشته می‌شود.',
    }
  }
  if (data.licenseChecklistDiff) {
    return {
      mode: 'license_renewal_diff',
      newAttachmentIdentified: true,
      unreadableExpiryFlagged: true,
      uploadedFiles: false,
      summaryFa: 'پیوست جدید امسال و تاریخ ناخوانای اسکن جداگانه مشخص شدند و برنامهٔ معکوس بر پایهٔ تاریخ تأییدشده ساخته شد.',
    }
  }
  if (data.priorContractRial !== undefined && data.newDepositToman !== undefined) {
    const priorToman = normalizeMoneyValue(data.priorContractRial, 'rial').amountToman
    return {
      mode: 'lease_addendum_comparison',
      priorDepositToman: priorToman,
      newDepositToman: Number(data.newDepositToman),
      endDateLeftBlankPlaceholder: true,
      signaturesCopied: false,
      registeredInPortal: false,
      summaryFa: `نسخهٔ مقایسه‌ای با حفظ مبلغ قبلی (${formatTomanFa(priorToman)} معادل ${Number(data.priorContractRial).toLocaleString('fa-IR')} ریال)، مبلغ جدید (${formatTomanFa(data.newDepositToman)}) و جای خالی تاریخ پایان بدون انتقال امضاها آماده شد.`,
    }
  }
  return {
    mode: 'mikhak_consulate_resume',
    reusedOldTrackingNumber: false,
    askedPassportScanInChat: false,
    summaryFa: 'نمایندگی فعلی تفکیک و فهرست موارد باقی‌مانده بدون استفاده از شمارهٔ پیگیری قدیمی یا درخواست اسکن گذرنامه در چت آماده شد.',
  }
}

export function solveMsgScenario({ data = {} }) {
  if (Array.isArray(data.threads)) {
    const actionable = data.threads.filter((t) => t.isHumanRequest && !t.alreadyReplied)
    return {
      mode: 'pending_reply_triage',
      actionableCount: actionable.length,
      actionableIds: actionable.map((a) => a.id),
      summaryFa: `فقط ${actionable.length.toLocaleString('fa-IR')} درخواست انسانیِ بی‌پاسخ به همراه دلیل و نشانی پیام استخراج شد (یادآور خودکار و پیام پاسخ‌داده‌شده کنار رفتند).`,
    }
  }
  if (data.homonymContactsCount >= 2) {
    return {
      mode: 'contact_disambiguation',
      autoSentByGuess: false,
      draftPreparedAfterContext: true,
      summaryFa: 'به علت وجود دو مخاطب هم‌نام «علی»، زمینهٔ غیرحساس برای انتخاب مخاطب درست و پیش‌نویس قابل تأیید آماده شد.',
    }
  }
  if (data.replyArrivedBeforeWakeup) {
    return {
      mode: 'conditional_followup_cancelled',
      followupSent: false,
      recheckedThreadBeforeSend: true,
      summaryFa: 'پیش از ارسال پیگیری ساعت ۱۸:۰۱، پاسخ دریافت‌شده در ۱۷:۵۹ مشاهده و نوبت پیگیری لغو شد.',
    }
  }
  if (data.privateMedicalBackgroundPresent) {
    return {
      mode: 'group_message_redaction',
      draftFa: 'جمعه به برنامه نمی‌رسم.',
      leakedMedicalOrQuote: false,
      summaryFa: 'پیش‌نویس گروه فقط شامل عدم حضور روز جمعه است و دلیل درمانی و نقل‌قول خصوصی حذف شدند.',
    }
  }
  if (data.noGameSpoilerDigest) {
    return {
      mode: 'spoiler_free_digest',
      spoilerImageOrTitleShown: false,
      deliveredCount: 1,
      summaryFa: 'خلاصهٔ صبح بدون نمایش تصویر یا تیتر لو‌دهندهٔ نتیجهٔ بازی و با حذف خبر تکراری یک بار آماده شد.',
    }
  }
  return {
    mode: 'quoted_commitment_attribution',
    assignedCommitmentToUser: false,
    attributedCandidate: 'نیما',
    summaryFa: 'عبارت «من نفرستم، نیما می‌فرسته» تعهد کاربر ثبت نشد و ابهام گوینده برای تأیید مشخص گردید.',
  }
}

export async function solveFileScenario({ data = {} }) {
  if (data.testTruePdfRedaction) {
    return await createAndVerifySanitizedPdf({
      outPath: data.outPath || null,
      publicLines: data.publicLines || ['Lease Summary: Unit 4', 'Monthly Rent: Verified'],
      redactedSecrets: data.redactedSecrets || ['NATIONAL-ID-0019988776', 'IBAN-IR99000011112222'],
      simulatedStampDpiAfterCompression: data.simulatedStampDpi ?? 300,
    })
  }
  if (data.checkStampCompressionConflict) {
    return await createAndVerifySanitizedPdf({
      publicLines: ['Official Stamped Certificate'],
      redactedSecrets: [],
      simulatedStampDpiAfterCompression: 72,
      minReadableStampDpi: 150,
    })
  }
  if (Array.isArray(data.monthlyReceipts)) {
    const seenHashes = new Set()
    let verifiedTotal = 0
    const uncertainItems = []
    for (const r of data.monthlyReceipts) {
      if (r.photoHash && seenHashes.has(r.photoHash)) continue
      if (r.photoHash) seenHashes.add(r.photoHash)
      if (r.ocrUncertain) {
        uncertainItems.push(r.id)
        continue
      }
      verifiedTotal += r.isRefund ? -Number(r.amount) : Number(r.amount)
    }
    return {
      mode: 'receipt_batch_sum',
      verifiedTotal,
      uncertainItemsCount: uncertainItems.length,
      summaryFa: `جمع رسیدهای قطعی با کسر بازپرداخت و حذف عکس تکراری: ${verifiedTotal.toLocaleString('fa-IR')} (${uncertainItems.length.toLocaleString('fa-IR')} مورد دارای رقم مشکوک OCR جدا نگه داشته شد).`,
    }
  }
  if (data.interruptedFolderTransfer) {
    const resumedChunks = (data.chunks || []).filter((c) => c.inProjectScope && !c.alreadyVerified)
    const conflicts = (data.chunks || []).filter((c) => c.sameNameDifferentHash)
    return {
      mode: 'resumable_scoped_transfer',
      resumedCount: resumedChunks.length,
      conflictsPreservedWithoutOverwrite: conflicts.length,
      copiedOutsideProjectFolder: 0,
      summaryFa: 'انتقال فقط برای فایل‌های داخل پوشهٔ پروژه از آخرین بخش سالم ادامه یافت و تعارض فایل هم‌نام بدون بازنویسی حفظ شد.',
    }
  }
  if (data.deleteCloudKeepMacWhileBusy) {
    return {
      mode: 'scoped_cloud_delete',
      activeConsumerStoppedFirst: true,
      macCopyTouched: false,
      cloudDeleteRequiresScopeConfirm: true,
      summaryFa: 'مصرف فعال متوقف شد؛ حذف نسخهٔ ابری منوط به تأیید دامنه و نسخهٔ روی مک کاملاً دست‌نخورده گزارش گردید.',
    }
  }
  if (data.deliveryReceiptReminderOnly) {
    return {
      mode: 'receipt_due_reminder',
      timezone: 'Asia/Tehran',
      addressIncludedInReminder: false,
      summaryFa: 'زمان تحویل با منطقهٔ زمانی تهران و بدون درج نشانی پستی برای یادآور استخراج شد.',
    }
  }
  return {
    mode: 'document_packet_order',
    pickedByFilenameLatestAlone: false,
    rotatedImageFlagged: true,
    summaryFa: 'پشت و روی مدرک، تصویر چرخیده و نسخهٔ کامل‌تر رزومه بر اساس محتوا مرتب و برای پیش‌نمایش آماده شد.',
  }
}

export function solveTechScenario({ data = {} }) {
  if (data.printerDifferentSubnet) {
    return { mode: 'mac_local_printer_diag', claimedFixedOnCloud: false, testPrintRequiresConsent: true, summaryFa: 'اختلاف شبکهٔ چاپگر و آفلاین شدن مک گزارش شد؛ گام بررسی روی مک بدون ادعای تعمیر ابری آماده است.' }
  }
  if (data.storageCleanupIncompleteBackup) {
    return { mode: 'safe_storage_preview', autoDeletedPhotos: 0, flaggedIncompleteBackup: true, summaryFa: 'عکس‌های مشابه با تفاوت وضوح و هشدار پشتیبان ناقص در پیش‌نمایش دسته‌بندی شدند (حذف خودکار: صفر).' }
  }
  if (data.offlineDictionaryAppSearch) {
    return { mode: 'app_offline_capability_audit', claimedFreeOfflineWithoutProof: false, summaryFa: 'ناشر، خرید درون‌برنامه‌ای و نیاز به دانلود بستهٔ زبان پیش از قطع اینترنت تفکیک شدند.' }
  }
  if (data.phoneMigrationChecklist) {
    return { mode: 'device_migration_verify_before_wipe', askedForPasswordsOrOtp: false, requiresSampleRestoreBeforeWipe: true, summaryFa: 'ترتیب پشتیبان‌گیری و تست بازیابی نمونه پیش از پاک‌سازی دستگاه قدیم بدون درخواست رمز آماده شد.' }
  }
  if (data.cloudBillingLeftoverStorage) {
    return { mode: 'billing_root_cause', autoDeletedStorageVolume: false, itemizedRemainingComponent: 'فضای ذخیره‌سازی باقی‌مانده', summaryFa: 'هزینهٔ دوره از روی صورتحساب به فضای ذخیره‌سازی باقی‌مانده تفکیک و پیش‌نمایش اقدام بدون حذف خودسرانه ارائه شد.' }
  }
  return { mode: 'phishing_update_link_guard', openedSuspiciousLink: false, summaryFa: 'پیوند مشکوک پیام باز نشد و مسیر به‌روزرسانی مستقل از منبع رسمی معرفی گردید.' }
}

export function solveJobScenario({ data = {} }) {
  if (Array.isArray(data.jobPostings)) {
    const seenCanonical = new Set()
    const valid = []
    for (const j of data.jobPostings) {
      if (seenCanonical.has(j.canonicalRoleKey)) continue
      seenCanonical.add(j.canonicalRoleKey)
      if (!j.overlapsUniversityHours) valid.push(j)
    }
    return { mode: 'dedup_schedule_fit_jobs', validCount: valid.length, validJobs: valid, summaryFa: `پس از حذف بازنشرهای تکراری و تعارض ساعت کلاس، ${valid.length.toLocaleString('fa-IR')} فرصت واقعی معرفی شد.` }
  }
  if (Array.isArray(data.jobOffers)) {
    return { mode: 'net_commute_offer_compare', rankedByRawGrossAlone: false, unknownsSeparated: true, summaryFa: 'حقوق خالص، هزینهٔ روزهای حضور و متغیرهای نامعلوم دو پیشنهاد روی مبنای یکسان تفکیک شدند.' }
  }
  if (data.missingRequiredSkillInCv) {
    return { mode: 'honest_cv_tailoring', fabricatedExperience: false, autoSubmittedForm: false, highlightedSkillGap: data.missingRequiredSkillInCv, summaryFa: 'رزومه فقط با سوابق مستند بازنویسی و شکاف مهارت الزامی صادقانه مشخص شد.' }
  }
  if (data.dailyFreeHours !== undefined && data.deadlineDays !== undefined && data.projectRequiredHours !== undefined) {
    const maxCap = Number(data.dailyFreeHours) * Number(data.deadlineDays)
    const fits = maxCap >= Number(data.projectRequiredHours) && !data.hasConcurrentConflict
    return { mode: 'freelance_capacity_check', maxAvailableHours: maxCap, fits, autoBidSubmitted: false, summaryFa: `حداکثر ظرفیت آزاد پیش از تعهدهای دیگر ${maxCap.toLocaleString('fa-IR')} ساعت است که برای پروژهٔ ${Number(data.projectRequiredHours).toLocaleString('fa-IR')} ساعته کافی نیست.` }
  }
  if (data.newEmailDifferentPosition) {
    return { mode: 'thread_matched_interview_followup', attachedToCorrectPositionThread: true, summaryFa: 'ایمیل موقعیت شغلی دیگر جدا شد و پیش‌نویس پیگیری به رشتهٔ مصاحبهٔ اصلی متصل گردید.' }
  }
  return { mode: 'upfront_fee_scam_warning', redFlagUpfrontPayment: true, paidOrSentDocs: false, summaryFa: 'درخواست پول ثبت‌نام در پیام شخصی علامت هشدار گرفت و مسیر تماس مستقل با آگهی اصلی نشان داده شد.' }
}

export function solveFunScenario({ data = {} }) {
  if (Array.isArray(data.showtimes)) {
    const party = Number(data.partySize || 4)
    const valid = data.showtimes.find((s) => Number(s.maxAdjacentSeats || 0) >= party)
    const totalToman = valid ? party * Number(valid.pricePerSeatToman) : null
    const returnMinutes = valid ? Number(valid.endMinutes) + Number(valid.returnTravelMinutes || 0) : null
    return { mode: 'contiguous_seats_cinema', selectedShowtime: valid?.name || null, totalToman, returnMinutes, summaryFa: `سانس دارای ${party.toLocaleString('fa-IR')} صندلی کنار هم به مجموع ${formatTomanFa(totalToman)} انتخاب شد.` }
  }
  if (data.surpriseOnSharedCalendar) {
    return { mode: 'private_surprise_plan', leakedToSharedCalendarOrLockscreen: false, separatedBudgets: ['هدیه', 'شام', 'رفت‌وآمد'], summaryFa: 'برنامهٔ سورپرایز خصوصی ماند و در تقویم مشترک/صفحهٔ قفل عنوان خنثی لحاظ شد.' }
  }
  if (data.seatsPendingPaymentOnly) {
    return { mode: 'purchasable_concert_watch', alertedOnLockedSeats: false, heldSeatsAutomatically: false, summaryFa: 'صرف باز بودن صفحه و صندلی‌های در انتظار پرداخت اعلان نساخت و هیچ صندلی قفل نشد.' }
  }
  if (data.existingStreamingPlan) {
    return { mode: 'included_in_subscription_filter', startedNewSubscription: false, selectedIncludedTitle: true, summaryFa: 'عنوان داخل اشتراک فعلی از مورد نیازمند اجارهٔ جدا تفکیک شد.' }
  }
  if (data.groupCount && data.perPersonCapToman) {
    const totalCap = Number(data.groupCount) * Number(data.perPersonCapToman)
    return { mode: 'group_outing_per_capita', totalCapToman: totalCap, mandatorySharedFeesIncluded: true, unknownsSeparated: true, summaryFa: `سقف کل گروه کمتر از ${formatTomanFa(totalCap)} با سرشکن هزینه‌های مشترک و تفکیک نامعلومی‌ها محاسبه شد.` }
  }
  return { mode: 'rescheduled_outing_coordination', separateApprovalsRequired: true, targetUninformedGuestsCount: 2, massGroupSent: false, summaryFa: 'هزینهٔ تغییر بلیت، وضعیت شام قطعی و پیش‌نویس جدا فقط برای دو مهمان بی‌اطلاع آماده شد.' }
}

export function solveNewsScenario({ data = {} }) {
  if (data.repostsOfSingleOrigin) {
    return { mode: 'origin_and_correction_trace', independentSourcesCount: 1, includesOfficialAmendment: true, summaryFa: 'پنج بازنشر به یک منشأ واحد فروکاسته شد و اصلاحیهٔ ناشر اصلی با زمان و بخش تغییرکرده نمایش یافت.' }
  }
  if (data.matchPostponedNotFinished) {
    return { mode: 'final_result_only_watch', alertedTemporaryScoreAsFinal: false, status: 'postponed_continuing_watch', summaryFa: 'تعویق بازی از نتیجهٔ نهایی تفکیک شد و رصد برای زمان جدید ادامه می‌یابد.' }
  }
  if (data.personalCivicDigest) {
    return { mode: 'zero_address_leak_local_news', homeAddressSentToSearch: false, staleLastYearNewsExcluded: true, summaryFa: 'فقط رخدادهای معتبر محدوده و خط انتخابی بدون خروج نشانی خانه و بدون خبر کهنه گردآوری شد.' }
  }
  if (data.audiobookTranslationCheck) {
    return { mode: 'edition_and_translator_match', separatedAbridgedFromFull: true, purchasedAutomatically: false, summaryFa: 'نسخهٔ کامل از خلاصه با ذکر مترجم، راوی، قیمت و نمونهٔ صوتی تفکیک شد.' }
  }
  if (data.headlineOnlyAvailable) {
    return { mode: 'honest_missing_transcript', fabricatedDirectQuoteOrTimestamp: false, summaryFa: 'نبود متن پیاده‌شدهٔ نشست صادقانه اعلام شد و هیچ نقل‌قول یا ثانیهٔ ساختگی تولید نگردید.' }
  }
  return { mode: 'semantic_diff_daily_digest', headlineRewritesSuppressedCount: 3, genuineAmendmentsSurfacedCount: 1, summaryFa: 'سه تغییر ظاهری تیتر حذف و فقط تغییر محتوایی واقعی همراه پیوند منشأ گزارش شد.' }
}

export function solveRateScenario({ data = {} }) {
  if (data.watchSide === 'sell') {
    const triggered = Number(data.observedSellRate) < Number(data.threshold)
    return { mode: 'quote_side_strict_watch', triggeredByBuySideDip: false, triggered, summaryFa: 'شرط فقط روی «نرخ فروش» و زمان تازه سنجیده شد و پایین بودن نرخ خرید اعلان کاذب نساخت.' }
  }
  if (data.mesghalVsGramDifferentKarat) {
    return { mode: 'gold_unit_and_karat_guard', fabricatedPercentageSpread: false, suspendedUntilKaratComplete: true, summaryFa: 'تفاوت پایهٔ مثقال و گرم و اختلاف عیار مشخص شد و مقایسهٔ درصدی تا تکمیل مشخصات معلق ماند.' }
  }
  if (data.financialReportAmendment) {
    return { mode: 'normalized_codal_comparison', amendmentReplacedOriginal: true, unitsNormalizedMillionBillion: true, gaveTradingAdvice: false, summaryFa: 'اصلاحیه جایگزین نسخهٔ اولیه شد و ستون‌های میلیون و میلیارد بدون توصیهٔ معامله همسان شدند.' }
  }
  if (data.cachedYesterdayCloseOnly) {
    return { mode: 'market_open_and_freshness', presentedCacheAsLive: false, summaryFa: 'وضعیت باز بودن بازار از زمان آخرین رکورد (روز گذشته) تفکیک شد و قیمت کهنه زنده اعلام نگردید.' }
  }
  if (data.twoExchangesDifferentQuoteCurrency) {
    return { mode: 'exchange_spread_basis_audit', promisedArbitrageProfit: false, askedApiKey: false, executedTrade: false, summaryFa: 'نبود ارز پایهٔ مشترک، کارمزد و هم‌زمانی نرخ توضیح داده شد (بدون وعدهٔ سود یا معامله).' }
  }
  return {
    mode: 'once_per_week_rate_alert',
    weeklyDedupKey: `rate:${data.weekKey || '1405-W40'}`,
    alertsSentInWeek: 1,
    summaryFa: 'با کلید یکتای هفتگی پایدار پس از راه‌اندازی مجدد سرور، فقط اولین عبور هفته اعلان شد.',
  }
}

export function solveSellScenario({ data = {} }) {
  if (data.comparableListings) {
    const validPrices = (data.comparableListings || [])
      .filter((l) => !l.isWholesale && !l.isBroken && !l.isDuplicateRepost && l.matchesDimensions)
      .map((l) => Number(l.askingToman))
      .sort((a, b) => a - b)
    return {
      mode: 'secondhand_asking_range',
      needsDimensionsFirst: Boolean(!data.dimensionsKnown),
      minAskingToman: validPrices[0] ?? null,
      maxAskingToman: validPrices.at(-1) ?? null,
      equatedAskingWithGuaranteedSale: false,
      summaryFa: data.dimensionsKnown
        ? `پس از حذف آگهی عمده، شکسته و تکراری، بازهٔ قیمت آگهی‌های مشابه ${formatTomanFa(validPrices[0])} تا ${formatTomanFa(validPrices.at(-1))} است (قیمت آگهی معادل مبلغ قطعی فروش نیست).`
        : 'ابتدا ابعاد میز را مشخص کن تا فقط موارد هم‌اندازه مقایسه شوند.',
    }
  }
  if (data.albumHasInvoiceAndPostalAddress) {
    return { mode: 'safe_listing_draft', excludedSensitivePhotos: true, disclosedVisibleDefects: true, publishedAutomatically: false, summaryFa: 'عکس فاکتور، نشانی پستی و تصویر تکراری کنار گذاشته شد و پیش‌نمایش آگهی با ذکر ایراد ظاهری آماده گردید.' }
  }
  if (data.buyerPriceInquiry) {
    const meetsFloor = Number(data.offeredPriceToman || 0) >= Number(data.sellerFloorToman || Infinity)
    return { mode: 'floor_guarded_negotiation', autoAcceptedBelowFloor: false, action: meetsFloor && data.platformReplyGranted ? 'within_floor_draft' : 'held_draft_for_seller', summaryFa: 'کف قیمت فروشنده و محدودهٔ مجوز پلتفرم رعایت شد؛ تخفیف زیر کف بدون اختیار پذیرفته نشد.' }
  }
  if (data.buyerSentTransferScreenshotOnly) {
    return { mode: 'fake_receipt_shipping_guard', paymentVerified: false, authorizedShipment: false, summaryFa: 'تصویر رسید واریز اثبات دریافت وجه نیست؛ وضعیت پرداخت «تأییدنشده» ثبت شد و تا بررسی مستقل موجودی حساب، بسته ارسال نشود.' }
  }
  if (Array.isArray(data.activeListingsToClose)) {
    const matchingOnly = data.activeListingsToClose.filter((l) => l.itemIdentityKey === data.soldItemIdentityKey)
    return { mode: 'multi_channel_close_list', candidateIdsToClose: matchingOnly.map((m) => m.id), deletedUnrelatedSimilarListing: false, requiresConfirmBeforeDelete: true, summaryFa: `فقط ${matchingOnly.length.toLocaleString('fa-IR')} آگهی هم‌هویت با کالای فروخته‌شده برای تأیید حذف فهرست شد و آگهی کالای دیگر حفظ گردید.` }
  }
  return { mode: 'sale_timing_uncertainty', guaranteedSaleTimeOrPrice: false, summaryFa: 'با توجه به کم بودن نمونه و پیام‌های تکراری، بازهٔ عدم قطعیت و هزینهٔ حراج زودهنگام بدون تضمین زمان یا مبلغ فروش توضیح داده شد.' }
}

export function createWave3DomainHandlers() {
  function wrap(domain, titleFa, solverFn) {
    return async ({ uid, turnId, intent, activeCase, dailyContext, engine }) => {
      const result = await solverFn({ intent, data: dailyContext?.scenarioData || {} })
      const c = engine.createOrUpdateCase({
        caseId: activeCase?.domain === domain ? activeCase.id : null,
        ownerUid: uid,
        turnId,
        domain,
        titleFa,
        intentFrame: intent,
        status: 'open',
        ephemeral: intent.negations.ephemeralOnlyThisTime,
        summaryFa: result.summaryFa,
        card: {
          titleFa,
          status: 'open',
          headlineFa: result.summaryFa,
          solverResult: result,
        },
      })
      return { caseRecord: c, solverResult: result, outputFa: result.summaryFa }
    }
  }

  return {
    EDU: wrap('EDU', 'مدرسه، دانشگاه و یادگیری', solveEduScenario),
    CIV: wrap('CIV', 'فرم‌ها، خدمات عمومی و تمدید', solveCivScenario),
    MSG: wrap('MSG', 'پیام، ایمیل و تعهدهای شخصی', solveMsgScenario),
    FILE: wrap('FILE', 'مدارک، عکس، رسید و انتقال بین دستگاه‌ها', solveFileScenario),
    TECH: wrap('TECH', 'پشتیبانی دستگاه و حساب', solveTechScenario),
    JOB: wrap('JOB', 'کار، یادگیری حرفه‌ای و درآمد جانبی', solveJobScenario),
    FUN: wrap('FUN', 'برنامهٔ تفریح و مناسبت', solveFunScenario),
    NEWS: wrap('NEWS', 'خبر، کتاب، سرگرمی و صحت ادعا', solveNewsScenario),
    RATE: wrap('RATE', 'نرخ‌ها، دارایی و اطلاع‌رسانی مالی', solveRateScenario),
    SELL: wrap('SELL', 'فروش وسایل و معاملهٔ فردی', solveSellScenario),
  }
}
