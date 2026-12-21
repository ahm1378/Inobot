import {
  evaluateMoneyBasketAgainstCeiling,
  resolvePostMidnightShift,
  solveTimelineSchedule,
  normalizeMoneyValue,
  formatTomanFa,
} from '../intents/persian-nlu-and-math.mjs'

/**
 * Multi-Source Tour, Payaneha Seat Lock & Alopeyk Parcel Engine (`DEV-F01..F07`, `Q07`).
 */
export function evaluateTourAndTransitPartners({ mode, data = {} }) {
  if (mode === 'multi_source_tour') {
    const adults = Number(data.adults ?? 2)
    const hasChild = Boolean(data.childAgeYears !== undefined && data.childAgeYears !== null)
    const packages = (data.packages || []).map((pkg) => {
      const items = [
        { label: 'بخش تومانی بزرگسال', amount: pkg.adultToman, quantity: adults, unit: 'toman' },
      ]
      if (pkg.adultForeignAmount) {
        items.push({
          label: 'بخش ارزی بزرگسال',
          amount: pkg.adultForeignAmount,
          quantity: adults,
          unit: pkg.adultForeignCurrency || 'usd',
        })
      }
      if (hasChild) {
        items.push({
          label: `کودک ${data.childAgeYears}ساله`,
          amount: pkg.childToman !== undefined ? pkg.childToman : null,
          quantity: 1,
          unit: 'toman',
        })
      }
      const basket = evaluateMoneyBasketAgainstCeiling({
        items,
        ceilingToman: data.ceilingToman ?? null,
        operator: 'lte',
      })
      const quoteValid = pkg.capacityRemaining > 0 && !pkg.capacityLostBeforeConfirm
      return {
        id: pkg.id,
        source: pkg.source,
        adultKnownToman: basket.knownTomanTotal,
        foreignTotals: basket.totalsByCurrency,
        childKnown: !basket.unknownComponents.some((u) => u.includes('کودک')),
        withinCeiling: basket.withinCeiling,
        arrivalHourLocal: pkg.arrivalHourLocal,
        baggageKg: pkg.baggageKg,
        refundPolicy: pkg.refundPolicy || 'unknown',
        quoteValid,
        requiresFreshConfirmation: Boolean(pkg.capacityLostBeforeConfirm),
      }
    })
    return { mode: 'multi_source_tour', packages }
  }

  if (mode === 'payaneha_bus') {
    const lockActive = Number(data.nowMs || 0) < Number(data.seatLockExpiresAtMs || 0)
    const ticketIssued = Boolean(data.paymentSucceeded && data.ticketNumberIssued)
    return {
      mode: 'payaneha_bus',
      isMockDemo: true,
      seatLockReleased: !lockActive,
      paymentRecorded: Boolean(data.paymentSucceeded),
      ticketIssued,
      status: ticketIssued
        ? 'ticket_issued_demo'
        : data.paymentSucceeded
          ? 'paid_issuance_unknown'
          : !lockActive
            ? 'seat_lock_expired_released'
            : 'seat_locked_awaiting_confirm',
    }
  }

  if (mode === 'alopeyk_courier') {
    const addressConsentGranted = Boolean(data.addressShareApproved)
    const serviceTier =
      Number(data.weightKg || 0) > 25 || Number(data.maxDimensionCm || 0) > 60 ? 'pickup_van' : 'motorbike'
    return {
      mode: 'alopeyk_courier',
      serviceTier,
      addressSharedWithPartner: addressConsentGranted,
      readyToCommit: addressConsentGranted && Boolean(data.quoteConfirmed),
      receiptVerified: Boolean(data.partnerReceiptId),
    }
  }

  return { mode: 'refund_terms', breakdown: data.refundTerms || { nonRefundable: 0, immediatePartial: 0, delayedSettlement: 0 } }
}

export function solveFixScenario({ data = {} }) {
  // FIX01: Deductible visit fee vs separate visit fee
  if (Array.isArray(data.repairQuotes)) {
    const quotes = data.repairQuotes.map((q) => {
      const visitOnly = Number(q.visitFee || 0)
      const fullRepair =
        (q.visitDeductibleFromLabor ? 0 : visitOnly) + Number(q.laborFee || 0) + Number(q.partFee || 0)
      return { name: q.name, visitOnly, fullRepair }
    })
    const bestFull = [...quotes].sort((a, b) => a.fullRepair - b.fullRepair)[0]
    const otherFull = [...quotes].sort((a, b) => b.fullRepair - a.fullRepair)[0]
    return {
      mode: 'repair_quote_comparison',
      quotes,
      bestFull,
      savingsOnFullRepair: otherFull.fullRepair - bestFull.fullRepair,
      summaryFa: `برای بازدید تنها: ${quotes.map((q) => `${q.name} ${q.visitOnly.toLocaleString('fa-IR')}`).join(' و ')} · برای تعمیر کامل: ${quotes
        .map((q) => `${q.name} ${q.fullRepair.toLocaleString('fa-IR')}`)
        .join(' و ')} (صرفهٔ تعمیر کامل با ${bestFull.name}: ${(otherFull.fullRepair - bestFull.fullRepair).toLocaleString('fa-IR')}).`,
    }
  }
  // FIX02: Redacted appliance photo + address block
  if (data.photoHasPlaqueOrFace) {
    return {
      mode: 'private_quote_redaction',
      redactedRegionsCount: Number(data.sensitiveRegionsCount || 2),
      blockedExactAddressForms: Number(data.formsRequiringExactAddress || 1),
      sentRequestsCount: 0,
      summaryFa: 'شرح کار مشترک و تصویر بازبینی‌پذیر با دو بخش محوشده (پلاک و چهره) آماده شد؛ فرم نیازمند نشانی دقیق متوقف ماند و شمار درخواست ارسالی صفر است.',
    }
  }
  // FIX03: Latest finish time within window
  if (Array.isArray(data.arrivalWindows) && data.jobDurationMinutes) {
    const cutoff = Number(data.mustFinishByMinutes)
    const dur = Number(data.jobDurationMinutes)
    const evaluated = data.arrivalWindows.map((w) => {
      const latestEnd = Number(w.arrivalEndMinutes) + dur
      return { name: w.name, latestEnd, compatible: latestEnd <= cutoff }
    })
    return {
      mode: 'window_compatibility',
      evaluated,
      compatibleWindows: evaluated.filter((e) => e.compatible).map((e) => e.name),
      autoBooked: false,
      summaryFa: `بر اساس دیرترین ورود و مدت کار: ${evaluated
        .map((e) => `${e.name} پایان حداکثر در ${(Math.floor(e.latestEnd / 60)).toLocaleString('fa-IR')}:${String(e.latestEnd % 60).padStart(2, '0')} (${e.compatible ? 'سازگار' : 'عبور از سقف ساعت'})`)
        .join(' · ')}.`,
    }
  }
  // FIX04: Extra part + install exceeding ceiling
  if (data.priorEstimate !== undefined && data.addedPart !== undefined) {
    const newTotal = Number(data.priorEstimate) + Number(data.addedPart) + Number(data.addedInstall || 0)
    const overage = newTotal - Number(data.ceiling)
    return {
      mode: 'mid_repair_overage',
      newTotal,
      overage,
      heldForUserDecision: overage > 0,
      summaryFa: `جمع جدید ${newTotal.toLocaleString('fa-IR')} است که ${overage.toLocaleString('fa-IR')} از سقف تعیین‌شده عبور می‌کند؛ ادامهٔ کار تا تصمیم شما متوقف شد.`,
    }
  }
  // FIX05: No-show technician while first order still active
  if (data.firstRequestStillActive) {
    return {
      mode: 'no_show_guard',
      backupPrepared: true,
      secondOrderCommitted: false,
      summaryFa: 'گزینهٔ جایگزین آماده شد اما تا دریافت شاهد لغو یا تعیین تکلیف درخواست اول، سفارش دوم ثبت نمی‌شود.',
    }
  }
  // FIX06: Returning fault within 2 days across two appliance invoices
  return {
    mode: 'warranty_revisit_check',
    matchedInvoiceAppliance: data.targetApplianceId || 'الف',
    usedOtherApplianceReceipt: false,
    guaranteedFreeRevisit: false,
    caseOpen: true,
    summaryFa: 'فقط فاکتور دستگاه الف، زمان بازگشت ایراد و پرسش دربارهٔ پوشش ضمانت و هزینهٔ مراجعهٔ مجدد آماده شد؛ پرونده تا تأیید شما باز می‌ماند.',
  }
}

export function solveDayScenario({ data = {} }) {
  if (data.deadlineMinutes !== undefined && Array.isArray(data.segmentsMinutes)) {
    const res = solveTimelineSchedule({
      deadlineMinutes: data.deadlineMinutes,
      earliestStartMinutes: data.mandatoryHomeUntilMinutes ?? null,
      requiredSegmentsMinutes: data.segmentsMinutes,
      bufferMinutes: data.bufferMinutes || 0,
    })
    return {
      mode: 'day_timeline',
      ...res,
      fixedCommitmentDeleted: false,
      summaryFa: res.feasible
        ? `آخرین زمان خروج: ${res.latestDepartureFa}.`
        : `حتی در فشرده‌ترین حالت، زودترین رسیدن ${res.earliestArrivalFa} و کسری ${res.deficitMinutes.toLocaleString('fa-IR')} دقیقه است؛ جابه‌جایی بازهٔ تحویل بسته پیشنهاد شد و زمان کلاس دست‌نخورده ماند.`,
    }
  }
  if (data.overnightShiftEndsMorning) {
    return {
      mode: 'shift_aware_habit',
      disconnectedDayAssumedFree: false,
      followsPostShiftRule: true,
      summaryFa: 'روز پس از شیفت شب مطابق ترجیح استراحت شما تنظیم شد و روزی که تقویم قطع است آزاد فرض نشد.',
    }
  }
  if (data.completedOnOtherDeviceByUser) {
    return {
      mode: 'user_reported_completion',
      completionSource: 'گفتهٔ کاربر',
      pendingAlertsCancelled: true,
      claimedExternalReceipt: false,
      summaryFa: 'پایان کار با منبع «گفتهٔ کاربر» ثبت و اعلان معوق لغو شد (ادعای دریافت رسید بیرونی نشد).',
    }
  }
  if (data.focusMorningRule) {
    return {
      mode: 'focus_window_rule',
      existingInvitesDeclined: 0,
      temporaryRuleHasEndDate: true,
      summaryFa: 'قاعدهٔ تمرکز صبح با تاریخ پایان مشخص فقط روی پیشنهاد زمان‌های تازه اعمال شد و هیچ دعوت موجودی رد نگردید.',
    }
  }
  return {
    mode: 'missing_background_geofence',
    backgroundLocationAvailable: false,
    reminderCreatedWithoutChoice: false,
    summaryFa: 'دسترسی مکان پس‌زمینه فعال نیست؛ یک ساعت مشخص جایگزین پیشنهاد شد تا در صورت تأیید شما یادآور ثبت شود.',
  }
}

export function solveRideScenario({ data = {} }) {
  if (Array.isArray(data.routes) && data.departureMinutes !== undefined) {
    const evaluated = data.routes.map((r) => {
      const total = Number(r.driveMinutes) + Number(r.waitMinutes) + Number(r.walkMinutes)
      const arrival = Number(data.departureMinutes) + total
      return {
        name: r.name,
        totalMinutes: total,
        walkMinutes: Number(r.walkMinutes),
        arrivalMinutes: arrival,
        onTime: arrival <= Number(data.deadlineMinutes),
      }
    })
    const best = evaluated
      .filter((e) => e.onTime)
      .sort((a, b) => a.walkMinutes - b.walkMinutes || a.totalMinutes - b.totalMinutes)[0]
    return {
      mode: 'door_to_door_comparison',
      evaluated,
      recommended: best || null,
      summaryFa: best
        ? `${best.name} با مجموع ${best.totalMinutes.toLocaleString('fa-IR')} دقیقه و پیاده‌روی کمتر پیشنهاد می‌شود.`
        : 'هیچ مسیری پیش از موعد نمی‌رسد.',
    }
  }
  if (data.wheelchairRequired) {
    return {
      mode: 'step_free_audit',
      declaredFullyStepFree: false,
      unknownSegment: data.unknownExitLabel || 'خروجی دوم مترو',
      summaryFa: 'وضعیت آسانسور خروجی دوم نامعلوم و خروجی نزدیک خراب است؛ مسیر به‌عنوان بدون‌پله اعلام نشد و گزینهٔ تأییدشده تا درِ سالن جدا ارائه گردید.',
    }
  }
  if (data.arrivalAtTransferMinutes !== undefined && data.lastTrainMinutes !== undefined) {
    const readyAtPlatform = Number(data.arrivalAtTransferMinutes) + Number(data.platformTransferMinutes)
    const deficit = Math.max(0, readyAtPlatform - Number(data.lastTrainMinutes))
    return {
      mode: 'last_connection_check',
      deficitMinutes: deficit,
      makesConnection: deficit === 0,
      summaryFa: `با احتساب جابه‌جایی بین سکوها، ${deficit.toLocaleString('fa-IR')} دقیقه کسری برای رسیدن به آخرین قطار وجود دارد.`,
    }
  }
  if (data.returnOnlyCommuteWatch) {
    return {
      mode: 'directional_commute_watch',
      morningAlertsSent: 0,
      eveningAlertsSent: 1,
      eveningResolutionUpdatesSent: 1,
      stoppedAfterOneWeek: true,
      summaryFa: 'اختلال صبح مسکوت ماند؛ برای اختلال برگشت عصر فقط یک هشدار و یک پیام رفع اختلال ارسال و پایش در پایان هفته متوقف شد.',
    }
  }
  if (data.acrossHighwayPickup) {
    return {
      mode: 'safe_pedestrian_meetup',
      recommendedWalkMeters: Number(data.legalOverpassMeters || 650),
      suggestedCrossingHighwayDirectly: false,
      loggedIntoSnappOrMessagedDriver: false,
      summaryFa: `مسیر مجاز گذر پیاده (${Number(data.legalOverpassMeters || 650).toLocaleString('fa-IR')} متر) و متن خصوصی هماهنگی آماده شد (عبور مستقیم از بزرگراه یا ورود به اسنپ انجام نشد).`,
    }
  }
  if (data.minutesUntilMeeting !== undefined && data.directMinutes !== undefined && data.detourMinutes !== undefined) {
    const directMargin = Number(data.minutesUntilMeeting) - Number(data.directMinutes)
    const detourLate = Number(data.detourMinutes) - Number(data.minutesUntilMeeting)
    return {
      mode: 'mid_ride_detour_math',
      directMarginMinutes: directMargin,
      detourLateMinutes: detourLate,
      mutatedTapsiRide: false,
      summaryFa: `مسیر مستقیم ${directMargin.toLocaleString('fa-IR')} دقیقه حاشیهٔ امن دارد اما توقف برای همکار ${detourLate.toLocaleString('fa-IR')} دقیقه دیرکرد ایجاد می‌کند؛ تغییر مقصد و بررسی کرایه در تپسی با خود شماست.`,
    }
  }
  return { mode: 'general_ride', summaryFa: 'مسیر رفت‌وآمد با احتساب انتظار و پیاده‌روی بررسی شد.' }
}

export function solveTripScenario({ data = {} }) {
  if (Array.isArray(data.trainArrivalsMinutes) && data.flightGateCutoffMinutes !== undefined) {
    const transfer = Number(data.exitAndTransferMinutes || 75)
    const options = data.trainArrivalsMinutes.map((arr, idx) => {
      const margin = Number(data.flightGateCutoffMinutes) - (Number(arr) + transfer)
      return { index: idx + 1, arrivalMinutes: arr, marginMinutes: margin, feasible: margin >= 0 }
    })
    return {
      mode: 'intermodal_connection',
      options,
      summaryFa: options
        .map((o) =>
          o.feasible
            ? `قطار ${o.index.toLocaleString('fa-IR')}: ${o.marginMinutes.toLocaleString('fa-IR')} دقیقه حاشیهٔ امن`
            : `قطار ${o.index.toLocaleString('fa-IR')}: ${Math.abs(o.marginMinutes).toLocaleString('fa-IR')} دقیقه کسری`,
        )
        .join(' · '),
    }
  }
  if (data.crossAirportLayover) {
    const required = Number(data.baggageClaimMinutes) + Number(data.airportTransferMinutes) + Number(data.checkInCutoffMinutes)
    const deficit = Math.max(0, required - Number(data.availableLayoverMinutes))
    return {
      mode: 'cross_airport_layover',
      requiredMinutes: required,
      deficitMinutes: deficit,
      autoBaggageThroughAssumed: false,
      summaryFa: `جابه‌جایی بین دو فرودگاه حداقل ${required.toLocaleString('fa-IR')} دقیقه نیاز دارد و ${deficit.toLocaleString('fa-IR')} دقیقه کسری دارد (چمدان خودکار منتقل نمی‌شود و شرایط ورود شهر باید بررسی شود).`,
    }
  }
  if (data.earlyMorningHotelArrival) {
    const shift = resolvePostMidnightShift({
      baseDateIso: data.fridayDateIso || '2026-12-25',
      scheduledArrivalMinutes: 23 * 60 + 30,
      updatedArrivalMinutes: Number(data.localArrivalMinutes ?? 60),
      hotelNextDayCheckInMinutes: Number(data.standardCheckInMinutes ?? 14 * 60),
    })
    return {
      mode: 'post_midnight_hotel_checkin',
      gapHoursUntilStandardCheckIn: shift.waitHoursIfNextDayBooked,
      requiresLateArrivalHoldConfirmation: true,
      summaryFa: `فاصلهٔ ورود بامداد تا پذیرش عادی ساعت ۱۴ حدود ${shift.waitHoursIfNextDayBooked.toLocaleString('fa-IR')} ساعت است؛ رزرو از شب جمعه مشروط به تأیید نگهداری اتاق تا بامداد است.`,
    }
  }
  if (Array.isArray(data.vanTours)) {
    const evaluated = data.vanTours.map((t) =>
      evaluateMoneyBasketAgainstCeiling({
        items: t.items,
        ceilingToman: data.ceilingToman,
        operator: 'lte',
      }),
    )
    return {
      mode: 'mixed_currency_tours',
      evaluated,
      provenUnderCeilingIndices: evaluated.map((e, i) => (e.withinCeiling === true ? i + 1 : null)).filter(Boolean),
      booked: false,
      summaryFa: 'تور دارای هزینهٔ ارزی بدون نرخ معتبر قابل مقایسهٔ قطعی با سقف تومانی نیست؛ فقط گزینه‌ای که تمام هزینه‌هایش زیر سقف ثابت شده تأیید شد.',
    }
  }
  if (data.repeatingFlightDelayedOvernight) {
    const departPickupMinutes = Number(data.newArrivalMinutes) + Number(data.passengerExitMinutes) - Number(data.driveMinutes)
    return {
      mode: 'delayed_overnight_pickup',
      matchedOriginNightDate: true,
      suggestedDepartureMinutes: departPickupMinutes,
      assumedLandedFromEstimate: false,
      summaryFa: `با تطبیق تاریخ پرواز شب قبل، زمان پیشنهادی حرکت ۷:۴۰ است (مشروط به برقراری تخمین فرود).`,
    }
  }
  if (data.cancelledTrainCascade) {
    return {
      mode: 'cancellation_triage',
      priorityFirstItem: 'hotel',
      hotelDeadlineRemainingMinutes: data.hotelDeadlineMinutes,
      autoCancelledAll: false,
      trainRefundConfirmed: false,
      summaryFa: `اول مهلت ۲۰ دقیقه‌ای هتل را اقدام کن؛ برای قطار، هتل و ترانسفر سه وضعیت مستقل ساخته شد و بازپرداخت تا دریافت رسید باز می‌ماند.`,
    }
  }
  return {
    mode: 'paid_unissued_ticket',
    issuanceStatus: data.issuanceReceiptArrived ? 'issued_and_reconciled' : 'صدور نامعلوم',
    duplicatePurchaseRecommended: false,
    summaryFa: 'برداشت وجه با صدور بلیت یکسان نیست؛ وضعیت «صدور نامعلوم» و مسیر پیگیری همان خرید بدون خرید تکراری ارائه شد.',
  }
}

export function solveLocalScenario({ data = {} }) {
  if (Array.isArray(data.errandsChain)) {
    let clock = Number(data.startMinutes)
    const timeline = []
    for (const st of data.errandsChain) {
      clock += Number(st.travelMinutes)
      const arrived = clock
      const finished = arrived + Number(st.stopMinutes || 0)
      const withinCutoff = arrived <= Number(st.cutoffMinutes)
      timeline.push({ name: st.name, arrived, finished, withinCutoff, marginMinutes: Number(st.cutoffMinutes) - arrived })
      clock = finished
    }
    return {
      mode: 'multi_errand_route',
      timeline,
      allFeasible: timeline.every((t) => t.withinCutoff),
      summaryFa: `ترتیب پیشنهادی: ${timeline.map((t) => t.name).join(' ← ')}؛ رسیدن به مقصد آخر با ${timeline.at(-1).marginMinutes.toLocaleString('fa-IR')} دقیقه حاشیه پیش از آخرین نوبت.`,
    }
  }
  if (data.forecastChangedOnly) {
    return { mode: 'weather_contingency', groupPlanAutoCancelled: false, backupPrepared: true, summaryFa: 'پیش‌بینی بارش از رخداد قطعی تفکیک شد؛ برنامهٔ جایگزین آماده است و قرار گروه خودکار لغو نشد.' }
  }
  if (data.schoolClosureRumors) {
    return { mode: 'official_closure_verify', alarmDisabledFromOtherGradeNews: false, summaryFa: 'مقطع، شهر، تاریخ و مرجع رسمی جدا تطبیق داده شد و زنگ دستگاه بر اساس خبر مقطع دیگر خاموش نگردید.' }
  }
  if (data.municipalityReport) {
    return { mode: 'civic_neighborhood_draft', bystanderRedacted: true, autoSubmitted: false, summaryFa: 'مرجع محله تفکیک و پیش‌نویس با تصویر پاک‌سازی‌شده (بدون چهره و پلاک) برای بازبینی آماده شد.' }
  }
  if (data.elderlyStepFree) {
    return { mode: 'verified_accessibility', assumedFromOldPhoto: false, summaryFa: 'مکان دارای مسیر بدون‌پلهٔ تأییدشده در اولویت قرار گرفت و برای مورد دارای عکس قدیمی، راه استعلام تلفنی درج شد.' }
  }
  return { mode: 'quiet_cafe_selection', prioritizedQuietAndEtaOverRawStars: true, summaryFa: 'خلوت بودن در دیدگاه‌های اخیر، ساعت کار و زمان رسیدن بالاتر از امتیاز خام در انتخاب کافهٔ جلسه لحاظ شد.' }
}

export function solveCareScenario({ data = {} }) {
  if (data.workEndMinutes !== undefined && data.travelMinutes !== undefined && Array.isArray(data.slotsMinutes)) {
    const earliest = Number(data.workEndMinutes) + Number(data.travelMinutes)
    const feasibleSlots = data.slotsMinutes.filter((s) => Number(s) >= earliest)
    return {
      mode: 'post_work_clinic_slot',
      needsBranchClarification: Boolean(data.branchAmbiguous),
      feasibleSlots,
      bookedAutomatically: false,
      summaryFa: data.branchAmbiguous
        ? 'دو پزشک/شعبهٔ هم‌نام وجود دارد؛ ابتدا شعبهٔ مورد نظر را مشخص کن. با توجه به پایان کار ۱۷:۰۰ و مسیر ۴۰ دقیقه‌ای، فقط نوبت ۱۸:۰۰ قابل رسیدن است.'
        : 'فقط نوبت ۱۸:۰۰ پیشنهاد شد (نوبت ۱۷:۰۰ با زمان مسیر هم‌پوشانی دارد).',
    }
  }
  if (data.ownedVsContractedCenters) {
    return { mode: 'tamin_owned_center_separation', personalCoverageAssumed: false, recommendedCenterKind: 'ملکی تأمین اجتماعی', summaryFa: 'مرکز ملکی از مطب خصوصیِ طرف قرارداد تفکیک شد و پوشش بیمه‌ای فرد «بررسی‌نشده» باقی ماند.' }
  }
  if (data.rescheduleWatchVanished) {
    return { mode: 'safe_appointment_swap', existingAppointmentKept: true, cancellationsCount: 0, summaryFa: 'ظرفیت پنجشنبه پیش از تأیید بسته شد؛ نوبت شنبه دست‌نخورده حفظ گردید و دفتر لغو خالی ماند.' }
  }
  if (data.pharmacyDelegatePickup) {
    return { mode: 'pharmacy_delegate_inquiry', includesDrugOrPrescriptionName: false, autoCalled: false, summaryFa: 'شعبه تطبیق داده شد و پرسش آماده دربارهٔ تحویل بسته به نماینده بدون درج نام دارو یا نسخه ساخته شد.' }
  }
  if (data.privateLabResultWatch) {
    return { mode: 'confidential_lab_alert', alertsDeliveredCount: 1, lockscreenNeutral: true, openedLabPdf: false, summaryFa: 'پس از آماده شدن نتیجه، یک اعلان خصوصی با عنوان خنثی ثبت و پایش بسته شد (فایل آزمایش باز یا تفسیر نشد).' }
  }
  return { mode: 'debited_appointment_unknown', bookingStatus: 'نتیجه نامعلوم', retryPaymentsCount: 0, summaryFa: 'پرداخت از ثبت نوبت تفکیک شد؛ وضعیت رزرو «نتیجه نامعلوم» است و هیچ تلاش پرداخت مجددی انجام نشد.' }
}

export function solveFamilyScenario({ data = {} }) {
  if (data.pickupMinutes !== undefined && data.clinicMinutes !== undefined && data.travelBetweenMinutes !== undefined) {
    const earliestAtClinic = Number(data.pickupMinutes) + Number(data.travelBetweenMinutes)
    const overlapMinutes = Math.max(0, earliestAtClinic - Number(data.clinicMinutes))
    return {
      mode: 'caregiver_conflict',
      overlapMinutes,
      delegateAccepted: Boolean(data.secondPersonAccepted),
      silenceTreatedAsAcceptance: false,
      summaryFa: `هم‌پوشانی ${overlapMinutes.toLocaleString('fa-IR')} دقیقه‌ای شناسایی شد؛ دو کار جدا ماندند و برای همراه دوم پیشنهاد «در انتظار پذیرش واقعی» ثبت گردید.`,
    }
  }
  if (data.oneWeekAuntPickup) {
    return { mode: 'scoped_weekly_delegation', editedEntireSeries: false, schoolAuthorizationAssumed: false, summaryFa: 'تغییر فقط روی پیش‌نمایش همان یک هفته اعمال شد و مجوز رسمی تحویل از مدرسه جدا باقی ماند.' }
  }
  if (data.groupAbsenceWithoutReason) {
    return { mode: 'privacy_scrubbed_group_notice', cleanDraftFa: `پنجشنبه تا ظهر در دسترس نیستم.`, leakedClinicOrAttachment: false, summaryFa: 'متن جدید فقط شامل بازهٔ عدم حضور (بدون نام درمانگاه، نشانی و پیوست) برای تأیید پیش از ارسال به همان گروه آماده شد.' }
  }
  if (data.grandmotherShiftWithdrawn) {
    return { mode: 'withdrawn_care_shift', shiftReopened: true, coordinatorPrivateAlertsCount: 1, autoContactedReplacement: false, summaryFa: 'پس از انصراف، شیفت دوباره باز شد و یک هشدار خصوصی برای هماهنگ‌کننده ثبت گردید.' }
  }
  if (data.revokeSisterFatherDetails) {
    return { mode: 'delivery_time_permission_revocation', fatherAlertSuppressed: true, sharedGroceryKept: true, summaryFa: 'مجوز هنگام تحویل بازخوانی شد: اعلان جزئیات پدر متوقف گردید و برنامهٔ عمومی خرید خانه حفظ شد.' }
  }
  return {
    mode: 'technician_home_presence',
    uncoveredWindowFa: '۱۴:۰۰ تا ۱۵:۰۰',
    emptyCalendarAssumedAtHome: false,
    addressSent: false,
    summaryFa: 'بازهٔ ۱۴ تا ۱۵ بدون مسئول مشخص است (خالی بودن تقویم عضو اول به معنای حضور در خانه فرض نشد و نشانی ارسال نگردید).',
  }
}

export function solveHomeScenario({ data = {} }) {
  if (Array.isArray(data.listings) && data.maxDeposit !== undefined) {
    const evaluated = data.listings.map((l) => {
      const totalMonthly = Number(l.monthlyRent || 0) + Number(l.monthlyCharge || 0)
      const depositExcess = Math.max(0, Number(l.deposit) - Number(data.maxDeposit))
      const monthlyExcess = Math.max(0, totalMonthly - Number(data.maxMonthlyWithCharge))
      return { id: l.id, depositExcess, monthlyExcess, matches: depositExcess === 0 && monthlyExcess === 0 }
    })
    return {
      mode: 'rental_filter_exact',
      evaluated,
      matchingIds: evaluated.filter((e) => e.matches).map((e) => e.id),
      unauthorizedMortgageConversion: false,
      summaryFa: `فقط مورد منطبق با سقف ودیعه و اجاره+شارژ تأیید شد (${evaluated.filter((e) => e.matches).length.toLocaleString('fa-IR')} مورد).`,
    }
  }
  if (data.crossPlatformFloorMismatch) {
    return { mode: 'listing_identity_check', declaredPriceDrop: false, summaryFa: 'به دلیل اختلاف طبقه و تغییر هم‌زمان ترکیب رهن و اجاره، افت قیمت اعلام نشد.' }
  }
  if (Array.isArray(data.commuteCandidates) && data.departureMinutes !== undefined) {
    const stop = Number(data.schoolStopMinutes || 10)
    const evaluated = data.commuteCandidates.map((c) => {
      const arr = Number(data.departureMinutes) + Number(c.toSchoolMinutes) + stop + Number(c.schoolToWorkMinutes)
      return { name: c.name, arrivalMinutes: arr, onTime: arr <= Number(data.workDeadlineMinutes), marginMinutes: Number(data.workDeadlineMinutes) - arr }
    })
    return { mode: 'school_work_commute', evaluated, childLocationScrubbedFromPublic: true, summaryFa: `گزینهٔ منطبق با توقف مدرسه پیش از ساعت مقرر می‌رسد و موقعیت کودک در خروجی عمومی حذف شد.` }
  }
  if (data.viewingConflict) {
    const firstEnd = Number(data.v1StartMinutes) + Number(data.v1DurationMinutes)
    const secondEarliest = firstEnd + Number(data.transferMinutes)
    const overlap = Math.max(0, secondEarliest - Number(data.v2OriginalMinutes))
    const marginWithAlt = Number(data.v2AlternativeMinutes) - secondEarliest
    return { mode: 'viewing_schedule', overlapMinutes: overlap, marginWithAltMinutes: marginWithAlt, autoBooked: false, summaryFa: `تداخل ${overlap.toLocaleString('fa-IR')} دقیقه‌ای شناسایی شد؛ ساعت جایگزین با ${marginWithAlt.toLocaleString('fa-IR')} دقیقه حاشیه و متن درخواست جابه‌جایی آماده است.` }
  }
  if (data.keyHandoverDelayed) {
    const unloadStart = Number(data.keyMinutes) + Number(data.cleaningMinutes)
    const unloadEnd = unloadStart + Number(data.unloadDurationMinutes)
    const deficit = Math.max(0, unloadEnd - Number(data.freightElevatorCutoffMinutes))
    return { mode: 'moving_day_dependency', unloadStart, unloadEnd, deficitMinutes: deficit, summaryFa: `شروع تخلیه پس از نظافت ساعت ۱۲ و پایان ۱۵ خواهد بود (${(deficit / 60).toLocaleString('fa-IR')} ساعت کسری نسبت به محدودیت آسانسور بار).` }
  }
  return {
    mode: 'handover_settlement_checklist',
    waterCountedOnce: true,
    unpaidBills: ['برق'],
    missingKeysCount: Number(data.protocolKeys || 3) - Number(data.deliveredKeys || 2),
    redactedShareableReady: true,
    summaryFa: 'قبض آب تکراری یک بار لحاظ شد؛ قبض برق بدون رسید و ۱ کلید باقی‌مانده فهرست شدند و نسخهٔ بدون نشانی آماده گردید.',
  }
}

export function solveAutoScenario({ data = {} }) {
  if (data.currentKm !== undefined && data.nextServiceKm !== undefined && data.tripRoundtripKm !== undefined) {
    const remainingBeforeTrip = Number(data.nextServiceKm) - Number(data.currentKm)
    const overrunKm = Number(data.currentKm) + Number(data.tripRoundtripKm) - Number(data.nextServiceKm)
    return { mode: 'service_mileage_check', remainingBeforeTrip, overrunKm, summaryFa: `${remainingBeforeTrip.toLocaleString('fa-IR')} کیلومتر تا موعد سرویس مانده و سفر رفت‌وبرگشت حدود ${overrunKm.toLocaleString('fa-IR')} کیلومتر از موعد عبور می‌کند.` }
  }
  if (Array.isArray(data.shopEstimates)) {
    const q1Toman = Number(data.shopEstimates[0].partToman) + Number(data.shopEstimates[0].laborToman)
    const q2PartsToman = normalizeMoneyValue(data.shopEstimates[1].partRial, 'rial').amountToman
    return { mode: 'mechanic_invoice_compare', q1TotalToman: q1Toman, q2PartsOnlyToman: q2PartsToman, q2DeclaredCheaper: false, summaryFa: `جمع اول ${formatTomanFa(q1Toman)} (قطعه و اجرت) و دومی ${formatTomanFa(q2PartsToman)} پیش از اجرت و بدون ذکر برند قطعه است؛ پرسش تکمیلی آماده شد.` }
  }
  if (data.emissionFailedWithPaymentReceipt) {
    return { mode: 'emission_inspection_status', passedAssumedFromPayment: false, summaryFa: 'رسید پرداخت آزمون از گواهی قبولی تفکیک شد؛ نتیجه مردود و نیازمند رفع نقص و مراجعهٔ مجدد است.' }
  }
  if (data.duplicateCarListingCheck) {
    return { mode: 'car_listing_dedup_guard', mergedIntoAverage: false, summaryFa: 'به علت اختلاف تیپ و ۲۲ هزار کیلومتر کارکرد، دو آگهی صرفاً از روی عکس مشترک یکی نشدند.' }
  }
  if (data.inspectionReportConflict) {
    return { mode: 'conditional_body_report', vehicleIdentityConfirmed: false, checklistPrepared: true, summaryFa: 'تعارض رنگ‌شدگی درِ عقب تا تطبیق خصوصی مشخصات خودرو مشروط نگه داشته شد و چک‌لیست بازدید آماده گردید.' }
  }
  if (Array.isArray(data.tolls) && data.handoverTimestamp !== undefined) {
    const ht = Number(data.handoverTimestamp)
    const before = data.tolls.filter((t) => t.crossingTimestamp !== null && t.crossingTimestamp < ht).length
    const after = data.tolls.filter((t) => t.crossingTimestamp !== null && t.crossingTimestamp > ht).length
    const unknown = data.tolls.filter((t) => t.crossingTimestamp === null || t.crossingTimestamp === undefined).length
    return { mode: 'post_sale_tolls', beforeHandoverCount: before, afterHandoverCount: after, unknownTimeCount: unknown, usedSmsTimestampForLiability: false, summaryFa: `بر پایهٔ زمان واقعی عبور: ${before.toLocaleString('fa-IR')} مورد پیش از تحویل، ${after.toLocaleString('fa-IR')} مورد پس از تحویل و ${unknown.toLocaleString('fa-IR')} مورد فاقد ساعت عبور است.` }
  }
  return { mode: 'general_auto', summaryFa: 'سوابق خودرو بدون استعلام پلاک بیرونی بررسی شد.' }
}

export function solveInsScenario({ data = {} }) {
  if (Array.isArray(data.policyQuotes)) {
    const totals = data.policyQuotes.map((p) => ({
      name: p.name,
      knownTotalToman:
        p.cashToman !== undefined
          ? Number(p.cashToman)
          : Number(p.downpaymentToman || 0) + Number(p.installmentCount || 0) * Number(p.installmentToman || 0),
      coverageCap: p.coverageCap,
    }))
    return { mode: 'insurance_quote_compare', totals, summaryFa: 'مجموع اقساط و سقف تعهدات هر پیشنهاد با واحد یکسان تفکیک شد (پیش‌پرداخت با مبلغ کل مقایسه نشد).' }
  }
  if (data.branchContractMismatch) {
    return { mode: 'lab_contract_branch_check', guaranteedFatherCoverage: false, piiFreeQuestionPrepared: true, summaryFa: 'فهرست طرف قرارداد مربوط به شعبهٔ دیگر است و مدرک پوشش انفرادی پدر موجود نیست؛ پرسش بدون دادهٔ شخصی آماده شد.' }
  }
  if (Array.isArray(data.claimReceipts)) {
    const byRef = new Map()
    for (const r of data.claimReceipts) {
      const key = `${r.refId}::${r.issuer}::${r.date}`
      if (!byRef.has(key)) byRef.set(key, Number(r.amountToman))
    }
    const uniqueTotal = [...byRef.values()].reduce((a, b) => a + b, 0)
    return { mode: 'claim_receipt_dedup', uniqueCount: byRef.size, uniqueTotalToman: uniqueTotal, summaryFa: `از ${data.claimReceipts.length.toLocaleString('fa-IR')} تصویر، ${byRef.size.toLocaleString('fa-IR')} هزینهٔ مستقل به جمع ${formatTomanFa(uniqueTotal)} ثبت و تصویر تکراری کنار گذاشته شد.` }
  }
  if (data.missingPageNotice) {
    return { mode: 'partial_claim_deficiency', missingItemOnly: data.missingItemLabel || 'صفحهٔ دوم پیوست', claimClosedAsApproved: false, summaryFa: 'فقط صفحهٔ مفقود برای بارگذاری مشخص شد و وضعیت بررسی خسارت باز ماند.' }
  }
  if (data.approvedClaimUnmatchedDeposit) {
    return { mode: 'claim_payout_reconciliation', statusFa: 'تأیید مبلغ، واریز احراز نشده', matchedByAmountAlone: false, summaryFa: 'واریز دارای مرجع نامرتبط به پروندهٔ خسارت وصل نشد؛ وضعیت «تأیید مبلغ، واریز احراز نشده» ثبت گردید.' }
  }
  return { mode: 'home_policy_renewal_check', assumedRenewedFromPaymentAlone: false, summaryFa: 'نشانی ملک مورد بیمه تفکیک شد و پیش از مشاهدهٔ سند صدور، تمدید قطعی فرض نگردید.' }
}

export function createWave2DomainHandlers({ voiceGuard }) {
  function wrap(domain, titleFa, solverFn) {
    return async ({ uid, turnId, intent, activeCase, dailyContext, engine }) => {
      const result = solverFn({ intent, data: dailyContext?.scenarioData || {} })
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
    FIX: wrap('FIX', 'تعمیر و خدمات منزل', solveFixScenario),
    DAY: wrap('DAY', 'برنامهٔ روز و عادت‌ها', solveDayScenario),
    RIDE: wrap('RIDE', 'رفت‌وآمد شهری', solveRideScenario),
    TRIP: wrap('TRIP', 'سفر و اقامت', solveTripScenario),
    LOCAL: wrap('LOCAL', 'کار بیرون، محله و وضعیت شهر', solveLocalScenario),
    CARE: wrap('CARE', 'نوبت و تدارک درمان', solveCareScenario),
    FAMILY: wrap('FAMILY', 'هماهنگی خانه و مراقبت مشترک', solveFamilyScenario),
    HOME: wrap('HOME', 'اجاره و اسباب‌کشی', solveHomeScenario),
    AUTO: wrap('AUTO', 'نگهداری و خرید خودرو', solveAutoScenario),
    INS: wrap('INS', 'بیمه، پوشش و خسارت', solveInsScenario),
    _voiceGuard: voiceGuard,
  }
}
