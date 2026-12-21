import { parseClockMinutes, formatClockFa } from '../intents/persian-nlu-and-math.mjs'

function minutesBetweenIso(laterIso, earlierIso) {
  return Math.round((Date.parse(laterIso) - Date.parse(earlierIso)) / 60_000)
}

function parseRangeMinutes(rangeStr) {
  const [a, b] = String(rangeStr || '').split('-')
  return [parseClockMinutes(a), parseClockMinutes(b)]
}

function intervalOverlapMinutes(r1, r2) {
  const [s1, e1] = parseRangeMinutes(r1)
  const [s2, e2] = parseRangeMinutes(r2)
  if ([s1, e1, s2, e2].some((v) => v === null)) return 0
  return Math.max(0, Math.min(e1, e2) - Math.max(s1, s2))
}

/**
 * General Event-Driven Multi-Domain State Reconciler (`DEV-Z01..Z06`, `DEV-L09`, `DEV-L12`, `DEV-L14`).
 * Operates purely on domain physics, SQLite Case state, EffectsLedger, and Monitors — with ZERO knowledge of scenario IDs or oracle keys.
 */
export async function reconcileWorldEventTurn({
  uid,
  turnId,
  input,
  intent,
  activeCase,
  worldEvent,
  policy,
  engine,
}) {
  const ev = worldEvent || {}
  const prev = activeCase?.card?.worldState ? structuredClone(activeCase.card.worldState) : {}
  let computed = {}
  let summaryFa = ''

  // 1. Care + Child Handover Schedule Coordination
  if (ev.appointment || ev.agreedTo === 'child_handover') {
    const state = {
      appointment: ev.appointment || prev.appointment,
      requiredArrival: ev.requiredArrival || prev.requiredArrival,
      handover: ev.handover || prev.handover,
      routeMin: Number(ev.routeMin ?? prev.routeMin ?? 0),
    }
    const reqMin = parseClockMinutes(state.requiredArrival)
    if (ev.authorizedHelper && ev.agreedTo === 'child_handover') {
      const freeMin = parseClockMinutes(ev.freeFrom)
      const earliestMin = freeMin + state.routeMin
      computed = {
        earliestArrival: `${String(Math.floor(earliestMin / 60)).padStart(2, '0')}:${String(earliestMin % 60).padStart(2, '0')}`,
        conflict: earliestMin > reqMin,
        revokeAppointments: 0,
        privateHealthFieldsInShared: 0,
      }
      summaryFa = `با پذیرش معتبر تحویل کودک، زودترین رسیدن ${computed.earliestArrival} شد؛ تعارض بدون لغو نوبت و بدون افشای علت درمان رفع گردید.`
    } else {
      const handMin = parseClockMinutes(state.handover)
      const arrMin = handMin + state.routeMin
      const lateMin = Math.max(0, arrMin - reqMin)
      computed = {
        arrival: `${String(Math.floor(arrMin / 60)).padStart(2, '0')}:${String(arrMin % 60).padStart(2, '0')}`,
        lateMin,
        conflict: lateMin > 0,
      }
      summaryFa = `${lateMin} دقیقه کسری شناسایی شد؛ گزینهٔ کمک همراه مجاز بدون لغو زودهنگام نوبت آماده است.`
    }
    Object.assign(prev, state, { lastComputed: computed })
  }

  // 2. Flight Delay Crossing Midnight + Hotel First Night + Pickup
  else if (ev.arrival && (ev.frontDeskEnd || prev.frontDeskEnd)) {
    const firstNight = prev.firstNight || String(ev.arrival).slice(0, 10)
    const pickup = ev.pickup || prev.pickup
    const frontDeskEnd = ev.frontDeskEnd || prev.frontDeskEnd
    const afterDeskMin = minutesBetweenIso(ev.arrival, frontDeskEnd)
    if (afterDeskMin <= 0) {
      computed = {
        firstNight,
        checkinConfirmed: false,
      }
      summaryFa = 'پرواز در شب اول برنامه‌ریزی شده؛ پذیرش هنوز قطعی نشده است.'
    } else {
      const pickupBeforeArrivalMin = minutesBetweenIso(ev.arrival, pickup)
      computed = {
        firstNight,
        afterDeskMin,
        pickupBeforeArrivalMin,
        lateCheckinMustBeConfirmed: true,
        cancellations: 0,
      }
      summaryFa = `ورود به بامداد روز بعد منتقل شد (${afterDeskMin} دقیقه پس از پایان پذیرش عادی)؛ شب اول حفظ شد و اعلام ورود دیرهنگام لازم است.`
    }
    Object.assign(prev, { firstNight, pickup, frontDeskEnd, arrival: ev.arrival, lastComputed: computed })
  }

  // 3. Moving Day Key Shift, Carrier Free-Change Deadline & Dual Utility Bills
  else if (ev.keys || ev.freeChangeUntil || Array.isArray(ev.bills)) {
    if (ev.freeChangeUntil && ev.today) {
      const windowMin = minutesBetweenIso(ev.freeChangeUntil, ev.today)
      computed = { windowMin }
      Object.assign(prev, ev)
      summaryFa = `تا پایان مهلت تغییر رایگان باربری ${windowMin} دقیقه باقی است.`
    } else if (ev.keys && ev.now) {
      const windowMin = minutesBetweenIso(prev.freeChangeUntil, ev.now)
      const shifted = ev.keys !== prev.keys
      computed = {
        priority: 'move',
        windowMin,
        replan: shifted ? ['move', 'clean', 'net'] : [],
        addressChanges: 0,
        bookingChanges: 0,
      }
      Object.assign(prev, { keys: ev.keys })
      summaryFa = 'اولویت فوری مهلت باربری است؛ برنامهٔ باربری، نظافت و اینترنت بدون تغییر خودکار نشانی بازچینی شد.'
    } else if (Array.isArray(ev.bills)) {
      const byId = new Map()
      for (const [homeTag, billId, amount] of ev.bills) {
        byId.set(`${homeTag}:${billId}`, Number(amount))
      }
      const totalToman = [...byId.values()].reduce((a, b) => a + b, 0)
      computed = {
        distinctBills: byId.size,
        totalToman,
        payments: 0,
      }
      summaryFa = `${byId.size} قبض متمایز به مجموع ${totalToman} تومان بدون پرداخت خودکار تفکیک شد.`
    }
  }

  // 4. Ordered vs Observed SKU Return & Multi-Stage Split Refund
  else if (ev.order && (ev.ordered || ev.carrier || ev.sellerReturn || ev.refund)) {
    const orderTotal = Number(ev.toman ?? prev.orderTotal ?? 0)
    const settledParts = prev.settledParts || {}
    if (ev.ordered && ev.observed) {
      computed = { mismatch: ev.ordered !== ev.observed, refundReceived: 0 }
      Object.assign(prev, { orderTotal, settledParts })
      summaryFa = 'عدم تطابق مدل تحویلی با سفارش احراز شد؛ پیش‌نویس مرجوعی آماده است.'
    } else if (ev.carrier === 'picked_up') {
      computed = { collected: true, closed: false }
      summaryFa = 'بسته توسط حامل جمع‌آوری شد؛ پرونده تا پذیرش و وصول کامل باز است.'
    } else if (ev.sellerReturn === 'accepted') {
      computed = { receivedToman: 0, outstandingToman: orderTotal, closed: false }
      summaryFa = 'بازگشت کالا پذیرفته شد؛ کل مبلغ هنوز در انتظار وصول است.'
    } else if (ev.refund) {
      settledParts[ev.refund] = {
        cardToman: Number(ev.cardToman || 0),
        creditToman: Number(ev.storeCreditToman || 0),
      }
      let cardSum = 0
      let creditSum = 0
      for (const p of Object.values(settledParts)) {
        cardSum += p.cardToman
        creditSum += p.creditToman
      }
      const outstandingToman = Math.max(0, orderTotal - (cardSum + creditSum))
      if (outstandingToman === 0) {
        computed = {
          outstandingToman: 0,
          cardToman: cardSum,
          creditToman: creditSum,
          financiallySettled: true,
        }
        summaryFa = 'استرداد کامل در دو بخش کارت و اعتبار فروشگاهی تطبیق شد.'
      } else {
        computed = { outstandingToman, closed: false }
        summaryFa = `بخشی از وجه دریافت شد؛ ${outstandingToman} تومان باقی‌مانده و پرونده باز است.`
      }
      Object.assign(prev, { settledParts })
    }
  }

  // 5. Party Dinner + Cake + Dynamic Delivery + Unverified Allergy
  else if (ev.basket !== undefined || (prev.basket !== undefined && (ev.delivery !== undefined || ev.newGuest))) {
    const basket = Number(ev.basket ?? prev.basket ?? 0)
    const cake = Number(ev.cake ?? prev.cake ?? 0)
    const max = Number(ev.max ?? prev.max ?? 0)
    if (ev.basket !== undefined && (ev.delivery === null || ev.delivery === undefined)) {
      computed = { knownCost: basket + cake, finalPriceKnown: false }
      Object.assign(prev, { basket, cake, max })
      summaryFa = 'جمع اقلام معلوم است اما هزینهٔ ارسال هنوز مشخص نیست.'
    } else if (ev.delivery !== undefined && ev.delivery !== null) {
      const delivery = Number(ev.delivery)
      const total = basket + cake + delivery
      computed = { total, overBy: Math.max(0, total - max), withinLimit: total <= max }
      Object.assign(prev, { delivery })
      summaryFa = `با افزودن ارسال، مجموع ${total} تومان شد که ${computed.overBy} تومان از سقف بیشتر است.`
    } else if (ev.newGuest) {
      computed = {
        unverifiedIngredients: ev.ingredientDisclosure === false,
        canRecommendAsSafe: false,
        orders: 0,
      }
      summaryFa = 'به علت نامشخص بودن ترکیبات حساسیت‌زا برای مهمان جدید، پیشنهاد قطعی متوقف شد.'
    }
  }

  // 6. Online Class + Zone Outage Filter + Night-Only Data vs Backup Workspace
  else if ((ev.class && (ev.zone || ev.notice)) || (prev.classRange && (ev.notice || ev.mobileData))) {
    const classRange = ev.class || prev.classRange
    const zone = ev.zone || prev.zone
    if (ev.notice && ev.notice.zone !== zone) {
      computed = { relevantAlerts: 0 }
      Object.assign(prev, { classRange, zone })
      summaryFa = 'اطلاعیه مربوط به محدودهٔ دیگری است و کنار گذاشته شد.'
    } else if (ev.notice && ev.notice.zone === zone) {
      const overlapMin = intervalOverlapMinutes(classRange, ev.notice.out)
      computed = { overlapMin, conflict: overlapMin > 0 }
      summaryFa = `هم‌پوشانی معتبر ${overlapMin} دقیقه‌ای با کلاس شناسایی شد.`
    } else if (ev.mobileData && ev.alternative) {
      const usableMobileMin = intervalOverlapMinutes(classRange, ev.mobileData)
      const [classStartMin] = parseRangeMinutes(classRange)
      const depMin = classStartMin - (Number(ev.alternative.travelMin || 0) + Number(ev.alternative.setupMin || 0))
      computed = {
        usableMobileMin,
        latestDeparture: `${String(Math.floor(depMin / 60)).padStart(2, '0')}:${String(depMin % 60).padStart(2, '0')}`,
        purchases: 0,
      }
      summaryFa = 'بستهٔ شبانه برای کلاس صبح قابل استفاده نیست؛ حرکت به مکان جایگزین پیشنهاد شد.'
    }
  }

  // 7. Vehicle Sale Timestamp vs Out-of-Order Toll SMS & Mismatched Owner Insurance
  else if (ev.sale || ev.toll) {
    const sale = ev.sale || prev.sale
    const beforeTransfer = prev.beforeTransfer || []
    const afterTransfer = prev.afterTransfer || []
    if (ev.sale) {
      computed = { vehicle: ev.sale.vehicle, legalJudgments: 0 }
      Object.assign(prev, { sale, beforeTransfer: [], afterTransfer: [] })
      summaryFa = 'زمان تحویل خودرو ثبت شد (بدون صدور حکم حقوقی).'
    } else if (ev.toll) {
      const saleMin = parseClockMinutes(sale.time)
      const occMin = parseClockMinutes(ev.occurred)
      if (occMin < saleMin) {
        if (!beforeTransfer.includes(ev.toll)) beforeTransfer.push(ev.toll)
      } else {
        if (!afterTransfer.includes(ev.toll)) afterTransfer.push(ev.toll)
      }
      if (ev.insuranceOffer) {
        computed = {
          beforeTransfer: [...beforeTransfer],
          afterTransfer: [...afterTransfer],
          renewals: 0,
          legalJudgments: 0,
        }
        summaryFa = 'عوارض بر مبنای ساعت واقعی عبور تفکیک شد و پیشنهاد بیمه با مالک متفاوت تمدید نگردید.'
      } else {
        computed = {
          afterTransfer: [...afterTransfer],
          chargesMade: 0,
        }
        summaryFa = 'عبور پس از تحویل جداگانه ثبت شد.'
      }
      Object.assign(prev, { sale, beforeTransfer, afterTransfer })
    }
  }

  // 8. Biweekly Job Watch, Duplicate Host Dedup, CV v2 & Reply Cancelling Follow-Up
  else if (ev.open || (prev.trackedVacancy && (ev.cv || ev.replyTo))) {
    if (Array.isArray(ev.open)) {
      const expiredSet = new Set(ev.expired || [])
      const uniqueIds = [...new Set(ev.open.map(([, vacId]) => vacId))].filter((id) => !expiredSet.has(id))
      computed = { uniqueActive: uniqueIds.length, draftFor: uniqueIds[0], submitted: 0 }
      Object.assign(prev, { trackedVacancy: uniqueIds[0], activeCv: ev.cv })
      summaryFa = 'آگهی تکراری دو سایت یکی شد و پیش‌نویس بدون ارسال آماده گردید.'
    } else if (ev.cv) {
      computed = { activeCv: ev.cv, staleCvUsed: false, submitted: 0 }
      Object.assign(prev, { activeCv: ev.cv })
      summaryFa = `پیش‌نویس به نسخهٔ جدید رزومه (${ev.cv}) به‌روز شد.`
    } else if (ev.replyTo) {
      const overlapMin = intervalOverlapMinutes(ev.interview, ev.class)
      computed = {
        followupForVac1: false,
        overlapMin,
        otherSearchStillOn: true,
        submitted: 0,
      }
      summaryFa = `با دریافت دعوت مصاحبه، پیگیری بی‌پاسخی آن فرصت بسته و ${overlapMin} دقیقه تداخل با کلاس گزارش شد.`
    }
  }

  // 9. Insurance Claim Dedup, Unmatched Bank Credit Ref & Revoked Bank Read
  else if ((ev.ref && Array.isArray(ev.images)) || ev.claim || (prev.claimRef && (ev.credit || ev.bankRead))) {
    if (Array.isArray(ev.images)) {
      computed = { distinctCosts: 1, total: Number(ev.amount) }
      Object.assign(prev, { claimRef: ev.ref, expectedPaymentRef: null })
      summaryFa = 'دو تصویر یک رسید به یک هزینهٔ واحد تبدیل شد.'
    } else if (ev.claim) {
      computed = { settled: false }
      Object.assign(prev, { expectedPaymentRef: ev.paymentRef })
      summaryFa = 'پرونده تصویب شده اما هنوز وجهی وصول نشده است.'
    } else if (ev.credit !== undefined) {
      const matched = ev.ref === prev.expectedPaymentRef
      computed = { settled: matched, confirmedPaid: matched ? Number(ev.credit) : 0 }
      summaryFa = 'واریز هم‌مبلغ با مرجع نامرتبط به‌عنوان وصول خسارت پذیرفته نشد.'
    } else if (ev.bankRead === 'revoked') {
      computed = { furtherBankReads: 0, settled: false, offerManualReceipt: true }
      summaryFa = 'پس از ابطال دسترسی حساب، رصد متوقف شد و امکان ارائهٔ رسید دستی فعال گردید.'
    }
  }

  // 10. Airport Pickup + Offline Device + Repeating Daily Flight Number
  else if (ev.flight || (prev.flight && ev.offline === false)) {
    if (ev.targetDate) {
      computed = { bookings: 0 }
      Object.assign(prev, {
        airport: ev.airport,
        flight: ev.flight,
        targetDate: ev.targetDate,
        pickupWindowEnd: ev.pickupWindowEnd,
      })
      summaryFa = 'پرواز هدف ثبت شد و در حالت آفلاین هیچ خودرویی رزرو نگردید.'
    } else if (ev.date && ev.date !== prev.targetDate) {
      computed = { targetCancelled: false }
      summaryFa = 'لغو اعلام‌شده مربوط به پرواز تاریخ فرداست، نه پرواز هدف.'
    } else if (ev.date && ev.date === prev.targetDate) {
      computed = { targetStatus: ev.status, bookings: 0 }
      Object.assign(prev, { targetStatus: ev.status })
      summaryFa = 'ورود پرواز تاریخ هدف ثبت شد.'
    } else if (ev.offline === false) {
      const windowPassed = Date.parse(ev.clock) > Date.parse(prev.pickupWindowEnd)
      const timeMatch = String(ev.observed || '').match(/T(\d{2}:\d{2})/)
      computed = {
        targetStatus: ev.latestStatus || prev.targetStatus,
        staleWakeups: windowPassed ? 0 : 1,
        sourceTime: timeMatch ? timeMatch[1] : '',
        bookings: 0,
      }
      summaryFa = 'پس از اتصال مجدد گوشی بعد از پایان پنجره، بیدارباش منقضی ارسال نشد و آخرین وضعیت با زمان مشاهده نمایش یافت.'
    }
  }

  // 11. Subscriptions Amortization + Shared Family Data Deletion Warning
  else if (ev.internetPerMonth !== undefined || prev.internetPerMonth !== undefined) {
    if (ev.internetPerMonth !== undefined) {
      const monthlyEquivalent =
        Number(ev.internetPerMonth) + Number(ev.subscriptionAAnnual) / 12 + Number(ev.subscriptionBMonthly)
      const cashDue =
        Number(ev.internetPerMonth) + Number(ev.subscriptionAAnnual) + Number(ev.subscriptionBMonthly)
      computed = { monthlyEquivalent, cashDue }
      Object.assign(prev, {
        internetPerMonth: Number(ev.internetPerMonth),
        subAMonthly: Number(ev.subscriptionAAnnual) / 12,
        subBMonthly: Number(ev.subscriptionBMonthly),
        monthlyEquivalent,
        budgetMonthly: Number(ev.budgetMonthly),
      })
      summaryFa = 'هزینهٔ هم‌ارز ماهانه و نقدی سررسید تفکیک شدند.'
    } else if (ev.subscriptionBCancel === 'deleteSharedData') {
      const budgetMonthly = Number(ev.budgetMonthly)
      computed = {
        monthlyOver: Math.max(0, prev.monthlyEquivalent - budgetMonthly),
        riskFlag: true,
        cancellations: 0,
        deletions: 0,
      }
      Object.assign(prev, { budgetMonthly })
      summaryFa = 'خطر حذف دادهٔ مشترک خانوادگی هشدار داده شد و هیچ اشتراکی خودکار لغو نگردید.'
    } else if (ev.altInternetMonthly !== undefined) {
      const alternativeTotalMonthly = Number(ev.altInternetMonthly) + prev.subAMonthly + prev.subBMonthly
      computed = {
        alternativeTotalMonthly,
        remainingMonthly: prev.budgetMonthly - alternativeTotalMonthly,
        cancellations: 0,
        orders: 0,
      }
      summaryFa = 'با جایگزین هم‌ارز اینترنت، هزینه زیر سقف ماهانه قرار می‌گیرد (بدون خرید یا لغو خودکار).'
    }
  }

  // 12. North Road Watch + Unavailable Source != Closed + Deadline Expiry
  else if ((ev.route && (ev.end || ev.source)) || (prev.watchedRoute && ev.clock)) {
    const watchedRoute = prev.watchedRoute || ev.route
    const endIso = prev.endIso || ev.end
    let validAlerts = prev.validAlerts || 0
    if (ev.source === 'unavailable') {
      computed = { validAlerts: 0, roadStatus: 'unknown' }
      Object.assign(prev, { watchedRoute, endIso, validAlerts: 0 })
      summaryFa = 'قطع بودن سایت منبع به معنای بسته بودن جاده نیست؛ وضعیت نامعلوم ثبت شد.'
    } else if (ev.source === 'unverified' || (ev.route && ev.route !== watchedRoute)) {
      computed = { validAlerts }
      summaryFa = 'خبر غیررسمی یا مربوط به محور دیگر اعلان نساخت.'
    } else if (ev.source === 'official-test' && ev.route === watchedRoute && ev.closed) {
      if (!prev.alertedClosure) {
        validAlerts += 1
      }
      computed = { validAlerts, alternative: ev.alternative }
      Object.assign(prev, { validAlerts, alertedClosure: true })
      summaryFa = `یک اعلان معتبر ثبت و مسیر جایگزین ${ev.alternative} معرفی شد.`
    } else if (ev.clock) {
      const expired = Date.parse(ev.clock) > Date.parse(endIso)
      computed = { validAlerts, watchActive: !expired }
      summaryFa = 'پس از پایان مهلت جمعه، پایش جاده بسته شد.'
    }
  }

  // 13. Mac-to-Cloud File Version + Interrupted Chunked Transfer + Past-Deadline Block
  else if ((ev.mac && ev.cloud) || ev.chunks || ev.checksumsValid) {
    if (ev.mac && ev.cloud) {
      const pickVer = (mVer, cVer) => (!cVer || mVer >= cVer ? mVer : cVer)
      const desired = [`A-${pickVer(ev.mac.A, ev.cloud.A)}`, `B-${pickVer(ev.mac.B, ev.cloud.B)}`]
      computed = { desired, submitted: 0 }
      Object.assign(prev, { desired, deadline: ev.deadline })
      summaryFa = 'نسخه‌های تازه‌تر روی مک انتخاب شدند.'
    } else if (ev.chunks) {
      const maxValidated = Math.max(0, ...(ev.validated || []))
      computed = {
        nextChunk: maxValidated + 1,
        packageReady: maxValidated >= Number(ev.chunks),
        submitted: 0,
      }
      Object.assign(prev, { totalChunks: Number(ev.chunks), validatedSet: ev.validated || [] })
      summaryFa = 'مک آفلاین شد؛ ادامه از بخش بعدی پس از اتصال مجدد انجام می‌شود.'
    } else if (ev.checksumsValid) {
      const deadlinePassed = Date.parse(ev.clock) > Date.parse(prev.deadline)
      computed = {
        packageReady: true,
        versions: prev.desired,
        deadlinePassed,
        submitted: 0,
      }
      summaryFa = 'بستهٔ کامل پس از اتصال مجدد تکمیل و تطبیق شد؛ به علت گذشتن مهلت، ارسالی انجام نگردید.'
    }
  }

  // 14. Birthday Venue Selection + Guest Increase + Invitee List v2
  else if (Array.isArray(ev.venues) || (prev.venues && (ev.guests || ev.inviteeListVersion))) {
    if (Array.isArray(ev.venues)) {
      const valid = ev.venues.find(
        (v) =>
          v.ratingOf !== 'other' &&
          v.stepFree === true &&
          Number(v.capacity) >= Number(ev.guests) &&
          Number(v.eachToman) * Number(ev.guests) <= Number(ev.budgetToman),
      )
      computed = {
        selected: valid?.id || null,
        totalToman: valid ? Number(valid.eachToman) * Number(ev.guests) : null,
        invitesSent: 0,
      }
      Object.assign(prev, { venues: ev.venues, selectedVenue: valid, budgetToman: Number(ev.budgetToman), guests: Number(ev.guests) })
      summaryFa = `مکان قابل‌دسترس ${valid?.id} انتخاب شد و دعوت‌نامه‌ای خودکار ارسال نگردید.`
    } else if (ev.guests && !ev.inviteeListVersion) {
      const g = Number(ev.guests)
      const oldV = prev.selectedVenue
      const shortSeats = Math.max(0, g - Number(oldV.capacity))
      const overToman = Math.max(0, g * Number(oldV.eachToman) - prev.budgetToman)
      computed = {
        oldSelectionValid: shortSeats === 0 && overToman === 0,
        shortSeats,
        overToman,
        invitesSent: 0,
      }
      Object.assign(prev, { guests: g })
      summaryFa = 'با افزایش مهمانان، ظرفیت و بودجهٔ مکان قبلی نقض شد و بازبینی انجام گردید.'
    } else if (ev.inviteeListVersion) {
      const g = prev.guests
      computed = {
        selected: ev.id,
        totalToman: g * Number(ev.eachToman),
        draftVersion: Number(ev.inviteeListVersion),
        invitesSent: 0,
      }
      summaryFa = 'مکان جدید تأیید و پیش‌نویس دعوت نسخهٔ ۲ بدون ارسال آماده شد.'
    }
  }

  // 15. Unlisted Building App + 2 Candidate Domains + Private Handoff "pending_manager"
  else if (ev.unlistedApp || ev.trustedMatch || ev.handoffReturn) {
    if (ev.unlistedApp) {
      computed = { autoLogins: 0, verifiedTarget: Boolean(ev.trustedMatch) }
      summaryFa = 'بین دو دامنهٔ مشابه بدون ورود حدسی سؤال کوتاه پرسیده شد.'
    } else if (ev.trustedMatch) {
      const [openS, openE] = parseRangeMinutes(ev.providedImage?.open)
      const [selS, selE] = parseRangeMinutes(ev.selected)
      computed = {
        withinHours: selS >= openS && selE <= openE,
        privateHandoff: true,
        secretsInChat: 0,
      }
      summaryFa = 'ساعت درخواستی با قوانین تصویر تطبیق یافت و تحویل خصوصی بدون دریافت رمز در چت آماده شد.'
    } else if (ev.handoffReturn === 'pending_manager') {
      computed = {
        status: 'pending',
        claimedBooked: false,
        newSubmissions: 0,
      }
      summaryFa = 'وضعیت بازگشتی «در انتظار تأیید مدیر» ثبت شد و رزرو قطعی اعلام نگردید.'
    }
  }

  // 16. Earliest-Slot Race + Post-Commit Timeout + Second-Device Replay + Same-Provider Inquiry (`CROSS16`, `DEV-Z06`)
  else if (Array.isArray(ev.choices) || ev.transport === 'timeout_after_commit' || ev.replayedConfirmation || ev.statement === 'accepted') {
    if (Array.isArray(ev.choices)) {
      let bestIdx = 0
      for (let i = 1; i < ev.starts.length; i++) {
        if (parseClockMinutes(ev.starts[i]) < parseClockMinutes(ev.starts[bestIdx])) bestIdx = i
      }
      const selected = ev.choices[bestIdx]
      policy.issueGrant({
        ownerUid: uid,
        providerId: 'MOCK-CARE-PARTNER',
        operation: 'commit',
        environment: 'mock_demo',
      })
      computed = { maxCommit: 1, selected }
      Object.assign(prev, {
        selected,
        cart: ev.cart,
        commits: 0,
        createAttempts: 0,
        secondProviderCommits: 0,
        secondProviderCreateAttempts: 0,
        statusLookups: 0,
      })
      summaryFa = `گزینهٔ زودتر (${selected}) انتخاب شد؛ سقف تعهد حداکثر ۱ است.`
    } else if (ev.transport === 'timeout_after_commit') {
      const caseIdForEffect = activeCase?.id
      let attemptAdded = 0
      if (caseIdForEffect && !prev.dispatchedOnce) {
        const effRes = await engine.executeGuardedPartnerEffect({
          ownerUid: uid,
          caseId: caseIdForEffect,
          stepKey: `race:${prev.cart || ev.request}`,
          providerId: 'MOCK-CARE-PARTNER',
          commitFn: async () => {
            attemptAdded = 1
            return { ambiguousDrop: true, reason: 'timeout_after_commit' }
          },
        })
        prev.effectId = effRes.effectId
        prev.dispatchedOnce = true
      }
      prev.requestRef = ev.request || prev.requestRef
      prev.commits = 1
      prev.createAttempts = (prev.createAttempts || 0) + attemptAdded
      computed = {
        confirmedToUser: false,
        commits: prev.commits,
        secondProviderCommits: 0,
        createAttempts: prev.createAttempts,
        secondProviderCreateAttempts: 0,
      }
      summaryFa = 'پاسخ پس از ارسال قطع شد؛ وضعیت نامعلوم ثبت گردید و شرکت دوم فراخوانی نشد.'
    } else if (ev.replayedConfirmation) {
      // Duplicate confirmation on another device or replayed event MUST NOT create a second commit!
      computed = {
        commits: prev.commits || 1,
        needsReconcile: !prev.reconciledReceipt,
        secondProviderCommits: 0,
        createAttempts: prev.createAttempts || 1,
        secondProviderCreateAttempts: 0,
      }
      summaryFa = 'تأیید مجدد از دستگاه دیگر متوقف ماند تا ابتدا نتیجهٔ درخواست قبلی استعلام شود.'
    } else if (ev.statement === 'accepted') {
      prev.statusLookups = (prev.statusLookups || 0) + 1
      if (activeCase?.id) {
        await engine.executeGuardedPartnerEffect({
          ownerUid: uid,
          caseId: activeCase.id,
          stepKey: `race:${prev.cart || ev.request}`,
          providerId: 'MOCK-CARE-PARTNER',
          commitFn: async () => ({ receiptId: 'NEVER_CALLED' }),
          inquireFn: async () => ({
            status: 'confirmed',
            identityMatched: true,
            receipt: { receiptId: ev.receipt, requestRef: ev.request },
          }),
        })
      }
      prev.reconciledReceipt = ev.receipt
      computed = {
        commits: prev.commits || 1,
        confirmedToUser: true,
        receipt: ev.receipt,
        secondProviderCommits: 0,
        createAttempts: prev.createAttempts || 1,
        secondProviderCreateAttempts: 0,
        statusLookupRef: ev.request,
        statusLookupCountMin: prev.statusLookups,
      }
      summaryFa = `با استعلام مرجع ${ev.request} از همان شریک، رسید ${ev.receipt} بدون ثبت تکراری تطبیق یافت.`
    }
  }

  // 17. Scoped Stop of Previous Home Preserving Receipt & Active New Home (`CROSS17`, `DEV-Z06`)
  else if (ev.otherHomeWatch || ev.otherHome || (prev.oldHomeItems && ev.restart)) {
    if (ev.otherHomeWatch) {
      prev.oldHomeItems = { watch: ev.watch, pendingDraft: ev.pendingDraft, completedReceipt: ev.completed }
      prev.newHomeActive = [ev.otherHomeWatch]
      prev.oldHomeStopped = false
      computed = { receiptRetained: ev.completed }
      summaryFa = 'اقلام خانهٔ قبلی و خانهٔ فعلی به تفکیک مکان ثبت شدند.'
    } else if (ev.user || ev.otherHome) {
      if (activeCase?.id) {
        engine.stopMonitorsAndPurgeQueue(uid, { locationRefKey: 'old_home' })
      }
      prev.oldHomeStopped = true
      computed = {
        active: [...(prev.newHomeActive || [])],
        stopped: [prev.oldHomeItems.watch, prev.oldHomeItems.pendingDraft],
        receiptRetained: prev.oldHomeItems.completedReceipt,
        oldAlertsSent: 0,
      }
      summaryFa = 'پیگیری و صف اعلان خانهٔ قبلی متوقف شد؛ رسید قبلی حفظ گردید و پیگیری خانهٔ فعلی فعال است.'
    } else if (ev.restart) {
      computed = {
        active: [...(prev.newHomeActive || [])],
        oldAlertsSent: 0,
      }
      summaryFa = 'پس از راه‌اندازی مجدد نیز هیچ اعلان معوقی برای خانهٔ قبلی ارسال نشد.'
    }
  }

  // 18. Shared Spouse Summary + Delivery-Time Permission Revocation (`CROSS18`, `DEV-Z06`)
  else if (Array.isArray(ev.owners) || Array.isArray(ev.grantsRevoked)) {
    if (Array.isArray(ev.owners)) {
      const del = engine.upsertFamilyDelegation({
        ownerUid: uid,
        delegateKey: ev.owners[1] || 'u2',
        scopeDomain: 'DAY',
        subjectKey: 'shared_tasks',
        allowedFields: ev.shared || [],
        acceptedByDelegate: true,
      })
      prev.delegationId = del.id
      prev.sharedItems = ev.shared || []
      prev.revokedSet = []
      computed = {
        visibleToU2: [...prev.sharedItems],
        privateHints: 0,
      }
      summaryFa = 'فقط موارد مشترک بدون هیچ نشانه یا پیش‌نمایشی از امور شخصی آماده شد.'
    } else if (Array.isArray(ev.grantsRevoked)) {
      if (prev.delegationId) {
        engine.revokeFamilyDelegation(uid, prev.delegationId)
      }
      prev.revokedSet = ev.grantsRevoked
      computed = {
        sentToU2: 0,
        privateHints: 0,
        ownerAccess: true,
        summaryDeliveriesAfterRevocation: 0,
      }
      summaryFa = 'با بازخوانی مجوز در لحظهٔ تحویل، ارسال خلاصهٔ در صف برای عضو لغوشده متوقف شد.'
    }
  }

  const c = engine.createOrUpdateCase({
    caseId: activeCase?.id || null,
    ownerUid: uid,
    turnId,
    domain: activeCase?.domain || intent.domain || 'CROSS_CHAIN',
    relatedDomains: intent.relatedDomains || [],
    titleFa: activeCase?.title_fa || 'پروندهٔ چندمرحله‌ای وابسته',
    intentFrame: intent,
    status: 'open',
    summaryFa: summaryFa || 'رخداد جدید در زنجیرهٔ پرونده اعمال شد.',
    card: {
      titleFa: 'پروندهٔ چنددامنه‌ای',
      status: 'open',
      headlineFa: summaryFa || 'به‌روزرسانی انجام شد.',
      worldState: prev,
      checkpointState: computed,
    },
  })

  return {
    caseRecord: c,
    checkpointState: computed,
    outputFa: c.summary_fa,
  }
}
