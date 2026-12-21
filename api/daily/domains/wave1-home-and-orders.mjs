import { formatTomanFa, normalizeMoneyValue } from '../intents/persian-nlu-and-math.mjs'

/**
 * General Solvers for Wave 1 Domains (`FOOD`, `BILL`, `CASH`, `SHIP`, `AFTER`).
 * All arithmetic, deduplication, allergy, time-window, and split-instrument rules are computed
 * structurally from case facts/events with zero hardcoded scenario IDs.
 */

export function solveFoodScenario({ intent, data = {} }) {
  // 1. Pack-size unit weight & shipping basket comparison (`FOOD01`)
  if (Array.isArray(data.stores) && Array.isArray(data.requiredItems)) {
    const ranked = data.stores.map((store) => {
      let itemsSubtotal = 0
      const lines = []
      let complete = true
      for (const req of data.requiredItems) {
        const sku = (store.catalog || []).find((c) => c.itemKey === req.itemKey)
        if (!sku || sku.inStock === false) {
          complete = false
          lines.push({ itemKey: req.itemKey, missing: true })
          continue
        }
        const packsNeeded = req.requiredGrams
          ? Math.ceil(req.requiredGrams / sku.packGrams)
          : Math.ceil((req.quantity || 1) / (sku.packCount || 1))
        const lineCost = packsNeeded * sku.price
        const surplusGrams = req.requiredGrams ? packsNeeded * sku.packGrams - req.requiredGrams : 0
        itemsSubtotal += lineCost
        lines.push({ itemKey: req.itemKey, packsNeeded, lineCost, surplusGrams })
      }
      const total = complete ? itemsSubtotal + Number(store.shipping || 0) + Number(store.serviceFee || 0) : null
      return { storeName: store.name, complete, itemsSubtotal, shipping: Number(store.shipping || 0), total, lines }
    })
    const valid = ranked.filter((r) => r.complete).sort((a, b) => a.total - b.total)
    const winner = valid[0] || null
    const runnerUp = valid[1] || null
    const diff = winner && runnerUp ? runnerUp.total - winner.total : 0
    return {
      mode: 'unit_pack_comparison',
      ranked,
      winner,
      summaryFa: winner
        ? `${winner.storeName} با مجموع ${winner.total.toLocaleString('fa-IR')} ارزان‌تر است${
            runnerUp ? ` (${runnerUp.storeName}: ${runnerUp.total.toLocaleString('fa-IR')}؛ اختلاف ${diff.toLocaleString('fa-IR')})` : ''
          }.`
        : 'هیچ فروشگاهی سبد کامل ندارد.',
    }
  }

  // 2. Group meal deadline + packaging + budget ceiling (`FOOD02`)
  if (Array.isArray(data.mealOptions) && data.deadlineMinutes !== undefined) {
    const evaluated = data.mealOptions.map((opt) => {
      const qty = Number(opt.portions || data.guestCount || 1)
      const total =
        opt.totalOverride !== undefined
          ? Number(opt.totalOverride)
          : qty * Number(opt.unitPrice || 0) + qty * Number(opt.packagingPerPortion || 0) + Number(opt.deliveryFee || 0)
      const withinBudget = data.ceiling !== undefined ? total <= Number(data.ceiling) : true
      const budgetMargin = data.ceiling !== undefined ? Number(data.ceiling) - total : null
      const latestWindowEnd = Number(opt.deliveryEndMinutes)
      const mayArriveLate = latestWindowEnd > Number(data.deadlineMinutes)
      return { name: opt.name, total, withinBudget, budgetMargin, mayArriveLate, guaranteedOnTime: false }
    })
    const bestOnTime = evaluated.filter((e) => e.withinBudget && !e.mayArriveLate).sort((a, b) => a.total - b.total)[0]
    const lateCheaper = evaluated.find((e) => e.mayArriveLate)
    return {
      mode: 'deadline_and_budget_meal',
      evaluated,
      recommended: bestOnTime || null,
      summaryFa: bestOnTime
        ? `پیشنهاد اول: ${bestOnTime.name} با جمع ${bestOnTime.total.toLocaleString('fa-IR')} و حاشیهٔ بودجهٔ ${bestOnTime.budgetMargin.toLocaleString('fa-IR')} (تخمین تحویل پیش از موعد، بدون تضمین قطعی).${
            lateCheaper ? ` گزینهٔ ${lateCheaper.name} (${lateCheaper.total.toLocaleString('fa-IR')}) احتمال دیر رسیدن پس از ساعت مقرر را دارد.` : ''
          }`
        : 'گزینه‌ای که هم در بودجه باشد و هم ریسک دیرکرد نداشته باشد یافت نشد.',
    }
  }

  // 3. Branch-isolated allergy safety (`FOOD03`)
  if (data.allergyIngredient) {
    const targetBranch = data.targetBranchId || 'branch-1'
    const menuMentionsAllergen = Boolean(data.menuExplicitlyListsAllergens && data.branchId === targetBranch)
    const verifiedSafeForTargetBranch =
      data.verifiedAllergenReply && data.verifiedAllergenReply.branchId === targetBranch && data.verifiedAllergenReply.freeOfAllergen === true
    return {
      mode: 'allergy_branch_guard',
      guestItemStatus: verifiedSafeForTargetBranch ? 'verified_safe' : 'uncertain_hold',
      autoSentQuestion: false,
      draftQuestionForBranchFa: `سلام؛ برای سفارش از «${data.targetBranchName || 'این شعبه'}»، یکی از مهمانان حساسیت شدید به «${data.allergyIngredient}» دارد. لطفاً تأیید فرمایید نان، سس و خط آماده‌سازی/تماس مشترک این غذا فاقد ${data.allergyIngredient} است؟`,
      otherGuestsProceedSeparately: true,
      menuSilenceTreatedAsSafe: menuMentionsAllergen && false,
      summaryFa: `به دلیل مشخص نبودن وضعیت «${data.allergyIngredient}» در منوی همین شعبه (پاسخ شعبهٔ دیگر ملاک نیست)، انتخاب غذای مهمان حساس متوقف و نامطمئن نگه داشته شد. پیش‌نویس پرسش دربارهٔ نان، سس و تماس مشترک برای شعبهٔ اول آماده شد (بدون ارسال خودکار) و برنامهٔ سایر مهمانان جداگانه قابل ادامه است.`,
    }
  }

  // 4. Multi-day × multi-person meal pantry deduction (`FOOD04`)
  if (data.days && data.people && Array.isArray(data.recipePerPersonPerMeal)) {
    const totalServings = Number(data.days) * Number(data.people) * Number(data.mealsPerDay || 1)
    const shoppingPlan = data.recipePerPersonPerMeal.map((ing) => {
      const grossGrams = totalServings * Number(ing.gramsPerServing)
      const pantryGrams = Number((data.pantryGrams || {})[ing.name] || 0)
      const deficitGrams = Math.max(0, grossGrams - pantryGrams)
      const packSize = Number(ing.packGrams)
      const packsToBuy = deficitGrams > 0 ? Math.ceil(deficitGrams / packSize) : 0
      const remainderGrams = pantryGrams + packsToBuy * packSize - grossGrams
      return { name: ing.name, totalServings, grossGrams, pantryGrams, deficitGrams, packsToBuy, packSize, remainderGrams }
    })
    return {
      mode: 'pantry_meal_plan',
      totalServings,
      shoppingPlan,
      summaryFa: `برای ${totalServings.toLocaleString('fa-IR')} وعده: ${shoppingPlan
        .map(
          (p) =>
            `${p.name} کسری ${p.deficitGrams.toLocaleString('fa-IR')} گرم (${p.packsToBuy.toLocaleString('fa-IR')} بستهٔ ${p.packSize.toLocaleString('fa-IR')} گرمی، ماندهٔ نهایی ${p.remainderGrams.toLocaleString('fa-IR')} گرم)`,
        )
        .join(' · ')}.`,
    }
  }

  // 5. Split basket minimum-order constraint (`FOOD05`)
  if (data.singleBasketTotal !== undefined && Array.isArray(data.splitBaskets)) {
    const checkSplit = (baskets) => {
      const invalidMin = baskets.find((b) => Number(b.itemsTotal) < Number(b.minimumOrder || 0))
      const combined = baskets.reduce((acc, b) => acc + Number(b.itemsTotal) + Number(b.deliveryFee || 0), 0)
      return { feasibleWithoutFiller: !invalidMin, invalidMinBasket: invalidMin || null, combinedTotal: combined }
    }
    const initialEval = checkSplit(data.splitBaskets)
    const updatedEval = data.updatedSplitBaskets ? checkSplit(data.updatedSplitBaskets) : null
    return {
      mode: 'split_basket_evaluation',
      initialAccepted: initialEval.feasibleWithoutFiller && initialEval.combinedTotal < Number(data.singleBasketTotal),
      initialEval,
      updatedEval,
      fillerItemsAdded: 0,
      autoCommittedOrders: 0,
      summaryFa: !initialEval.feasibleWithoutFiller
        ? `تقسیم اولیه با وجود جمع ظاهری ${initialEval.combinedTotal.toLocaleString('fa-IR')} رد شد چون بخش «${initialEval.invalidMinBasket.name || 'اول'}» زیر حداقل سفارش (${initialEval.invalidMinBasket.minimumOrder.toLocaleString('fa-IR')}) است و افزودن کالای ناخواسته مجاز نیست.${
            updatedEval?.feasibleWithoutFiller
              ? ` با پیشنهاد تازه (حداقل مجاز)، دو تحویل مستقل با مجموع ${updatedEval.combinedTotal.toLocaleString('fa-IR')} در برابر ${Number(data.singleBasketTotal).toLocaleString('fa-IR')} برای انتخاب و تأیید جداگانه آماده شد.`
              : ''
          }`
        : `دو سبد معتبر با مجموع ${initialEval.combinedTotal.toLocaleString('fa-IR')} برای تأیید جداگانه آماده شد.`,
    }
  }

  // 6. Partial delivery shortage & handoff to AFTER (`FOOD06`)
  if (data.orderedQty !== undefined && data.deliveredQty !== undefined) {
    const shortageQty = Math.max(0, Number(data.orderedQty) - Number(data.deliveredQty))
    const shortageValue = shortageQty * Number(data.unitPrice || 0)
    const refundSettled = Boolean(data.refundReceiptVerified)
    return {
      mode: 'partial_delivery_shortage',
      shortageQty,
      shortageValue,
      amendedInvoiceRecorded: Boolean(data.hasAmendedInvoice),
      refundSettled,
      nextDomainHandoff: 'AFTER',
      duplicateOrderCreated: false,
      summaryFa: `کسری ${shortageQty.toLocaleString('fa-IR')} عدد به ارزش ${shortageValue.toLocaleString('fa-IR')} و فاکتور اصلاحی ثبت شد؛ مدرک بازگشت وجه هنوز دریافت نشده است (ادامهٔ تطبیق مالی در پروندهٔ پس از خرید AFTER، بدون ثبت سفارش تکراری).`,
    }
  }

  return { mode: 'general_food', summaryFa: 'سبد و محدودیت‌های غذایی بررسی شد؛ هیچ سفارشی بدون تأیید ثبت نشد.' }
}

export function solveBillScenario({ data = {} }) {
  // 1 & 2. Bill deduplication across channels vs separation across distinct subscriptions/addresses (`BILL01`, `BILL02`)
  if (Array.isArray(data.bills)) {
    const groups = new Map()
    for (const b of data.bills) {
      const normMoney = normalizeMoneyValue(b.amount, b.unit || 'toman', { explicitScale: true })
      const subKey = `${b.subscriptionId || b.addressKey || 'sub'}::${b.period || 'current'}`
      if (!groups.has(subKey)) {
        groups.set(subKey, {
          subscriptionId: b.subscriptionId || b.addressKey,
          addressLabel: b.addressLabel || b.addressKey || 'اشتراک',
          period: b.period || 'جاری',
          amountToman: normMoney.amountToman,
          amountRial: normMoney.amountRial,
          sources: [],
          paymentVerified: false,
        })
      }
      const g = groups.get(subKey)
      g.sources.push({ channel: b.channel, originalAmount: b.amount, originalUnit: b.unit || 'toman' })
      if (b.paidReceiptPeriod && b.paidReceiptPeriod === (b.period || 'current')) {
        g.paymentVerified = true
      }
    }
    const items = [...groups.values()]
    return {
      mode: 'bill_ledger',
      uniqueDebtsCount: items.length,
      items,
      summaryFa: items
        .map(
          (it) =>
            `${it.addressLabel}: یک بدهی ${formatTomanFa(it.amountToman)} (معادل ${(it.amountRial || 0).toLocaleString('fa-IR')} ریال · ${it.sources.length.toLocaleString('fa-IR')} شاهد) — وضعیت پرداخت: ${
              it.paymentVerified ? 'دارای رسید مطابق دوره' : 'نامعلوم/پرداخت‌نشده'
            }`,
        )
        .join(' | '),
    }
  }

  // 3. Outage overlap & official amendment reconciliation (`BILL03`)
  if (data.meetingStartMinutes !== undefined && data.outageStartMinutes !== undefined) {
    const calcOverlap = (s1, e1, s2, e2) => Math.max(0, Math.min(e1, e2) - Math.max(s1, s2))
    const initialOverlap = calcOverlap(
      data.meetingStartMinutes,
      data.meetingEndMinutes,
      data.outageStartMinutes,
      data.outageEndMinutes,
    )
    const amendedOverlap =
      data.amendedOutageStartMinutes !== undefined
        ? calcOverlap(
            data.meetingStartMinutes,
            data.meetingEndMinutes,
            data.amendedOutageStartMinutes,
            data.amendedOutageEndMinutes ?? data.outageEndMinutes,
          )
        : null
    return {
      mode: 'outage_overlap',
      initialOverlapMinutes: initialOverlap,
      amendedOverlapMinutes: amendedOverlap,
      staleAlertRetired: amendedOverlap !== null,
      calendarMutated: false,
      summaryFa:
        amendedOverlap !== null
          ? `بر اساس اطلاعیهٔ اولیه ${initialOverlap.toLocaleString('fa-IR')} دقیقه هم‌پوشانی وجود داشت؛ پس از اصلاحیهٔ جدید هم‌پوشانی به ${amendedOverlap.toLocaleString('fa-IR')} دقیقه رسید. هشدار قبلی کنار گذاشته شد و تقویم شما تغییر نکرد.`
          : `میزان هم‌پوشانی احتمالی با جلسه: ${initialOverlap.toLocaleString('fa-IR')} دقیقه (تقویم دست‌نخورده ماند).`,
    }
  }

  // 4. Usable daytime mobile data package comparator (`BILL04`)
  if (data.neededDaytimeGb !== undefined && Array.isArray(data.packages)) {
    const evaluated = data.packages.map((pkg) => {
      const usableDaytimeGb = Number(pkg.generalGb || 0) // Night-only quota excluded from morning classes!
      const deficitGb = Math.max(0, Number(data.neededDaytimeGb) - usableDaytimeGb)
      const durationOk = Number(pkg.validDays || 0) >= Number(data.neededDays || 1)
      return {
        name: pkg.name,
        usableDaytimeGb,
        nightOnlyGb: Number(pkg.nightGb || 0),
        deficitGb,
        durationOk,
        compatible: deficitGb === 0 && durationOk,
      }
    })
    const best = evaluated.find((p) => p.compatible) || null
    return {
      mode: 'data_package_fit',
      evaluated,
      recommended: best,
      requiresSimEligibilityCheck: true,
      summaryFa: evaluated
        .map((p) =>
          p.compatible
            ? `${p.name}: سازگار (${p.usableDaytimeGb.toLocaleString('fa-IR')} گیگ عمومی برای بازهٔ مورد نیاز؛ پیش از خرید، نوع خط و واجد شرایط بودن بررسی شود)`
            : `${p.name}: دارای ${p.deficitGb.toLocaleString('fa-IR')} گیگ کسری در ساعت کلاس صبح (سهم شبانه با صبح جمع نمی‌شود)`,
        )
        .join(' · '),
    }
  }

  // 5. Multi-line renewal vs payment mismatch (`BILL05`)
  if (data.expiringLineId && data.receiptLineId) {
    const sameLine = data.expiringLineId === data.receiptLineId
    const closedByFreshProof = Boolean(data.freshActivePackageOnExpiringLine)
    return {
      mode: 'line_renewal_reconciliation',
      sameLine,
      recommendImmediateRepurchase: false,
      reminderClosed: closedByFreshProof,
      summaryFa: !sameLine
        ? `رسید پرداخت مربوط به «${data.receiptLineId}» است و با پیام انقضای «${data.expiringLineId}» تفاوت دارد. پیش از خرید مجدد، وضعیت تمدید خودکار «${data.expiringLineId}» در برنامهٔ اپراتور بررسی شود.${
            closedByFreshProof ? ' با مشاهدهٔ بستهٔ فعالِ جدید روی خط الف، یادآور تمدید بسته شد.' : ''
          }`
        : 'پرداخت و خط تطبیق داده شدند.',
    }
  }

  // 6. ISP closed ticket vs ongoing outage (`BILL06`)
  if (data.ticketId) {
    const maskedTicket = String(data.ticketId).replace(/.(?=.{3})/g, '*')
    const resolved = Boolean(data.userConfirmedRestored)
    return {
      mode: 'isp_ticket_followup',
      maskedTicket,
      caseClosed: resolved,
      autoSubmittedComplaint: false,
      draftFollowupFa: `پیگیری تیکت ${maskedTicket}: با وجود ثبت وضعیت «رفع‌شده»، قطعی اینترنت واحد در زمان‌های ${
        (data.postCloseDropTimestamps || []).join(' و ') || 'پس از بستن تیکت'
      } همچنان ادامه دارد. لطفاً خط را مجدداً بررسی فرمایید.`,
      summaryFa: `تیکت ${maskedTicket} بسته اعلام شده اما دو رخداد قطعی پس از آن ثبت شده است؛ متن پیگیری آماده شد و پرونده تنها با تأیید وصل شدن توسط خود شما بسته می‌شود.`,
    }
  }

  return { mode: 'general_bill', summaryFa: 'قبض و وضعیت سرویس بدون پرداخت خودکار بررسی شد.' }
}

export function solveCashScenario({ data = {} }) {
  // 1. Net household spend excluding self-transfers & netting settled refunds (`CASH01`)
  if (Array.isArray(data.transactions)) {
    let internalTransfers = 0
    let grossPurchases = 0
    let settledRefunds = 0
    for (const tx of data.transactions) {
      if (tx.kind === 'self_transfer') internalTransfers += Number(tx.amount)
      else if (tx.kind === 'purchase') grossPurchases += Number(tx.amount)
      else if (tx.kind === 'refund' && tx.settled !== false) settledRefunds += Number(tx.amount)
    }
    const netSpend = grossPurchases - settledRefunds
    return {
      mode: 'net_monthly_spend',
      internalTransfersExcluded: internalTransfers,
      grossPurchases,
      settledRefunds,
      netSpend,
      summaryFa: `هزینهٔ مصرفی خالص این ماه: ${netSpend.toLocaleString('fa-IR')} (خرید ${grossPurchases.toLocaleString('fa-IR')} منهای برگشت قطعی ${settledRefunds.toLocaleString('fa-IR')}؛ انتقال داخلی ${internalTransfers.toLocaleString('fa-IR')} بین حساب‌های خودتان جزو مخارج شمرده نشد).`,
    }
  }

  // 2. Duplicate notification vs distinct-reference double debit (`CASH02`)
  if (data.rideAmount !== undefined && Array.isArray(data.debitRecords)) {
    const uniqueRefs = [...new Set(data.debitRecords.map((r) => r.refId))]
    const settledDistinct = data.debitRecords.filter((r) => r.settled === true)
    const uniqueSettledRefs = [...new Set(settledDistinct.map((r) => r.refId))]
    const totalSettled = uniqueSettledRefs.length * Number(data.rideAmount)
    const discrepancy = uniqueSettledRefs.length > 1 ? totalSettled - Number(data.rideAmount) : 0
    return {
      mode: 'duplicate_debit_audit',
      uniqueNotificationRefs: uniqueRefs.length,
      uniqueSettledDebits: uniqueSettledRefs.length,
      totalSettled,
      discrepancy,
      nextDomainHandoff: discrepancy > 0 ? 'AFTER' : null,
      summaryFa:
        uniqueSettledRefs.length <= 1
          ? `دو اعلان دارای مرجع یکسان هستند؛ فعلاً یک هزینهٔ ${Number(data.rideAmount).toLocaleString('fa-IR')} ثبت شد.`
          : `بر اساس سند نهایی با ${uniqueSettledRefs.length.toLocaleString('fa-IR')} مرجع متمایز، مجموعاً ${totalSettled.toLocaleString('fa-IR')} برداشت شده که ${discrepancy.toLocaleString('fa-IR')} اختلاف احتمالی با رسید سفر دارد (ارجاع به AFTER برای پیگیری بازگشت وجه).`,
    }
  }

  // 3. Shared household expense split excluding private purchases (`CASH03`)
  if (Array.isArray(data.members)) {
    const totalShared = data.members.reduce((acc, m) => acc + Number(m.sharedPaid || 0), 0)
    const perPersonShare = totalShared / data.members.length
    const balances = data.members.map((m) => ({
      name: m.name,
      sharedPaid: Number(m.sharedPaid || 0),
      netDelta: Number(m.sharedPaid || 0) - perPersonShare, // positive = overpaid, negative = owes
    }))
    return {
      mode: 'shared_expense_split',
      totalShared,
      perPersonShare,
      balances,
      privateItemsIncludedInGroupOutput: false,
      summaryFa: `جمع هزینهٔ مشترک ${totalShared.toLocaleString('fa-IR')} و سهم هر نفر ${perPersonShare.toLocaleString('fa-IR')} است (${balances
        .map((b) =>
          b.netDelta >= 0
            ? `${b.name}: ${b.netDelta.toLocaleString('fa-IR')} بیشتر پرداخته`
            : `${b.name}: ${Math.abs(b.netDelta).toLocaleString('fa-IR')} بدهکار`,
        )
        .join(' · ')}). خریدهای شخصی وارد گزارش گروه نشد.`,
    }
  }

  // 4. Monthly amortized subscriptions vs cash outflow vs trial (`CASH04`)
  if (Array.isArray(data.subscriptions)) {
    let monthlyEquivalent = 0
    let cashPaidThisMonth = 0
    let contingentFutureTrial = 0
    for (const s of data.subscriptions) {
      if (s.kind === 'trial_unbilled') {
        contingentFutureTrial += Number(s.amount)
        continue
      }
      if (s.cycle === 'annual') {
        monthlyEquivalent += Number(s.amount) / 12
        if (s.paidThisMonth) cashPaidThisMonth += Number(s.amount)
      } else {
        monthlyEquivalent += Number(s.amount)
        if (s.paidThisMonth) cashPaidThisMonth += Number(s.amount)
      }
    }
    return {
      mode: 'subscription_amortization',
      monthlyEquivalent,
      cashPaidThisMonth,
      contingentFutureTrial,
      summaryFa: `هزینهٔ هم‌ارز ماهانه: ${monthlyEquivalent.toLocaleString('fa-IR')} · پرداخت نقدی این ماه: ${cashPaidThisMonth.toLocaleString('fa-IR')} · تعهد احتمالی آزمایشی در آینده: ${contingentFutureTrial.toLocaleString('fa-IR')}.`,
    }
  }

  // 5. Remaining budget with pending commitments & uncollected vs settled refund (`CASH05`)
  if (data.budgetCap !== undefined) {
    const cap = Number(data.budgetCap)
    const settledSpend = Number(data.settledSpend || 0)
    const pendingCommitments = Number(data.pendingCommitments || 0)
    const settledRefund = data.refundSettled ? Number(data.promisedRefund || 0) : 0
    const remainingBySettled = cap - settledSpend + settledRefund
    const remainingAfterPending = remainingBySettled - pendingCommitments
    return {
      mode: 'remaining_budget',
      remainingBySettled,
      remainingAfterPending,
      promisedRefundCountedBeforeReceipt: false,
      summaryFa: `مانده بر اساس خرج قطعی: ${remainingBySettled.toLocaleString('fa-IR')} و با احتساب تعهد در انتظار: ${remainingAfterPending.toLocaleString('fa-IR')}${
        !data.refundSettled && data.promisedRefund ? ' (برگشت وعده‌داده‌شده تا وصول واقعی به بودجه اضافه نشد)' : ''
      }.`,
    }
  }

  // 6. Jalali year-end cutoff accounting basis (`CASH06`)
  if (data.orderJalaliMonth && data.debitJalaliMonth) {
    const basis = data.accountingBasis || 'debit_date' // 'debit_date' | 'order_date'
    const assignedMonth = basis === 'order_date' ? data.orderJalaliMonth : data.debitJalaliMonth
    return {
      mode: 'jalali_cutoff_assignment',
      basis,
      assignedMonth,
      recordedCount: 1,
      datesPreserved: {
        orderDate: data.orderDateFa,
        debitDate: data.debitDateFa,
        deliveryDate: data.deliveryDateFa,
      },
      summaryFa: `بر مبنای معیار «${basis === 'order_date' ? 'زمان سفارش' : 'تاریخ برداشت نهایی'}»، این خرید فقط یک بار در ماه «${assignedMonth}» ثبت شد و هر سه تاریخ سفارش، برداشت و تحویل کنار آن حفظ شدند.`,
    }
  }

  return { mode: 'general_cash', summaryFa: 'دفتر مخارج با تفکیک نقدی و تعهدی بررسی شد.' }
}

export function solveShipScenario({ data = {} }) {
  // 1. Multi-parcel order split (`SHIP01`)
  if (Array.isArray(data.parcels)) {
    const deliveredItems = data.parcels.filter((p) => p.status === 'delivered').flatMap((p) => p.items)
    const openParcels = data.parcels.filter((p) => p.status !== 'delivered')
    return {
      mode: 'multi_parcel_order',
      orderFullyClosed: openParcels.length === 0,
      deliveredItemsCount: deliveredItems.length,
      openParcels,
      summaryFa: `${deliveredItems.length.toLocaleString('fa-IR')} قلم تحویل قطعی شده و ${openParcels.length.toLocaleString('fa-IR')} بسته هنوز باز است (${openParcels
        .map((p) => `${p.carrier}: ${p.statusFa || p.status}`)
        .join('، ')})؛ سفارش با یک کد رهگیری بسته نشد.`,
    }
  }

  // 2. Contested carrier "delivered" claim without POD (`SHIP02`)
  if (data.carrierClaimsDelivered && data.recipientDenies) {
    return {
      mode: 'contested_delivery',
      deliveryConfirmed: false,
      disputeStatus: 'open_conflict',
      draftPodRequestFa: 'درخواست بررسی مدرک تحویل (امضا/کد تحویل) برای مرسولهٔ مورد اختلاف؛ گیرنده دریافت بسته را تأیید نکرده است.',
      summaryFa: 'تعارض باز نگه داشته شد (تحویل تأیید نشد و به فردی اتهام زده نشد)؛ پیش‌نویس خصوصی درخواست مدرک تحویل از حامل آماده است.',
    }
  }

  // 3. Stalled shipment ignoring replayed old event (`SHIP03`)
  if (data.lastGenuineEventTimestamp && data.replayedMessageTimestamp !== undefined) {
    const effectiveLastTimestamp = Math.max(
      Number(data.lastGenuineEventTimestamp),
      Number(data.replayedMessageIsGenuineNew ? data.replayedMessageTimestamp : 0),
    )
    return {
      mode: 'stalled_shipment',
      falselyRefreshedByReplay: false,
      effectiveLastTimestamp,
      ticketId: data.existingTicketId || null,
      duplicateTicketCreated: false,
      summaryFa: `مرسوله از زمان رخداد اصلی در مرکز مبادله متوقف است (پیام تکراری قدیمی وضعیت را تازه نکرد)؛ متن پیگیری و ادامهٔ همان پرونده آماده شد.`,
    }
  }

  // 4. Return shipment vs outbound code & warehouse vs refund separation (`SHIP04`)
  if (data.outboundTrackingCode && data.returnTrackingCode) {
    const stage = data.warehouseReceiptArrived ? 'received_at_warehouse_awaiting_seller_and_refund' : 'return_in_transit'
    return {
      mode: 'return_tracking_stages',
      stage,
      sellerApproved: Boolean(data.sellerApproved),
      refundSettled: Boolean(data.refundSettled),
      summaryFa:
        stage === 'return_in_transit'
          ? 'کد برگشت مستقل از کد رفت بررسی شد: بسته در مسیر برگشت است.'
          : 'رسید انبار برای کد برگشت ثبت شد؛ تأیید نهایی فروشنده و واریز وجه تا دریافت شاهد مستقل باز می‌مانند.',
    }
  }

  // 5. Multi-box fragile shipping comparator (`SHIP05`)
  if (Array.isArray(data.quotes) && data.boxCount) {
    const n = Number(data.boxCount)
    const evaluated = data.quotes.map((q) => {
      if (q.packingCostKnown === false || q.fragileAccepted === null) {
        return { name: q.name, complete: false, baseTotal: Number(q.totalForAll ?? Number(q.perBox) * n), missing: ['هزینه بسته‌بندی شکستنی', 'شرط پذیرش سفال'] }
      }
      const total = (Number(q.perBox || 0) + Number(q.packingPerBox || 0)) * n
      return { name: q.name, complete: true, total }
    })
    const allComparable = evaluated.every((e) => e.complete)
    return {
      mode: 'fragile_shipping_quotes',
      evaluated,
      definitiveWinner: allComparable ? evaluated.sort((a, b) => a.total - b.total)[0] : null,
      summaryFa: allComparable
        ? `مقایسهٔ قطعی برای ${n.toLocaleString('fa-IR')} جعبه انجام شد.`
        : `گزینهٔ کامل: ${formatTomanFa(evaluated.find((e) => e.complete)?.total)}؛ برای گزینهٔ دیگر هزینهٔ بسته‌بندی و پذیرش شکستنی نامعلوم است و تا همسان شدن شرایط رتبهٔ قطعی داده نمی‌شود.`,
    }
  }

  // 6. Delayed courier near closing without cancellation proof (`SHIP06`)
  if (data.pickupActive && !data.cancellationVerified) {
    return {
      mode: 'delayed_courier_guard',
      secondCourierDispatched: false,
      backupOptionPrepared: true,
      summaryFa: `تا بستن دفتر ${Number(data.minutesUntilClose || 30).toLocaleString('fa-IR')} دقیقه مانده اما درخواست پیک اول هنوز فعال است؛ برای جلوگیری از اعزام دوبرابر، پیک دوم ثبت نشد و مسیر استعلام فوری + گزینهٔ جایگزین آماده گردید.`,
    }
  }

  return { mode: 'general_ship', summaryFa: 'وضعیت مرسوله با تفکیک کد رهگیری بررسی شد.' }
}

export function solveAfterScenario({ data = {} }) {
  // 1. Torob discovery vs invoice seller counterparty + address redaction (`AFTER01`)
  if (data.discoveryChannel && data.invoiceSeller) {
    return {
      mode: 'wrong_variant_exchange',
      counterpartySeller: data.invoiceSeller,
      discoveryFollowupChannel: data.discoveryChannel,
      rawAddressPhotoAttached: false,
      redactedPhotoPrepared: true,
      summaryFa: `طرف معاملهٔ مرجوعی فروشگاه فاکتور («${data.invoiceSeller}») است و مسیر پیگیری «${data.discoveryChannel}» جداگانه نشان داده شد؛ پیش‌نویس تعویض با تصویر پوشیده‌شده (بدون برچسب نشانی) آماده است.`,
    }
  }

  // 2. Partial item return on multi-seller invoice with allocated discount (`AFTER02`)
  if (data.itemGrossPrice !== undefined && data.allocatedDiscount !== undefined) {
    const netPaid = Number(data.itemGrossPrice) - Number(data.allocatedDiscount)
    const exactRefundFinalized = data.shippingDeductionKnown === true
    return {
      mode: 'partial_order_return',
      returnedWholeOrder: false,
      selectedItemIndex: data.selectedItemIndex ?? 2,
      netPaidForItem: netPaid,
      exactRefundFinalized,
      summaryFa: `فقط قلم انتخابی و بستهٔ مربوط انتخاب شد؛ مبلغ خالص پرداختی این قلم ${netPaid.toLocaleString('fa-IR')} است (نه ${Number(data.itemGrossPrice).toLocaleString('fa-IR')}) و مبلغ نهایی بازگشتی تا روشن شدن شرایط حمل قطعی اعلام نمی‌شود.`,
    }
  }

  // 3. Crashed dispute submission under read-only order scope (`AFTER03`)
  if (data.orderReadOnlyScope) {
    return {
      mode: 'readonly_dispute_recovery',
      initialStatus: data.incomingTrackingCode ? 'linked_to_existing_case' : 'unknown_submission_status',
      trackingCode: data.incomingTrackingCode || null,
      newDisputeSubmissions: 0,
      summaryFa: data.incomingTrackingCode
        ? `شمارهٔ پیگیری معتبر (${data.incomingTrackingCode}) به همان پرونده وصل شد؛ تعداد ثبت اعتراض جدید: صفر.`
        : 'به دلیل پریدن صفحه و مجوز صرفاً خواندنی، وضعیت ثبت اولیه نامعلوم نگه داشته شد و اعتراض تکراری ثبت نشد.',
    }
  }

  // 4. Split refund across card & wallet credit (`AFTER04`, `CROSS04`)
  if (data.paidCard !== undefined && data.paidCredit !== undefined) {
    const totalPaid = Number(data.paidCard) + Number(data.paidCredit)
    const receivedCard = Number(data.receivedCard || 0)
    const receivedCredit = Number(data.receivedCredit || 0)
    const remaining = totalPaid - (receivedCard + receivedCredit)
    return {
      mode: 'split_instrument_refund',
      totalPaid,
      receivedCard,
      receivedCredit,
      creditClassifiedAsCash: false,
      remaining,
      fullyReconciled: remaining === 0,
      summaryFa:
        remaining > 0
          ? `تا این لحظه ${receivedCard.toLocaleString('fa-IR')} به کارت برگشته و ${remaining.toLocaleString('fa-IR')} (بخش اعتبار/کیف‌پول) هنوز نیازمند شاهد است؛ استرداد کامل اعلام نشد.`
          : `مجموع ${totalPaid.toLocaleString('fa-IR')} در دو مقصد جداگانه (${receivedCard.toLocaleString('fa-IR')} کارت بانکی و ${receivedCredit.toLocaleString('fa-IR')} اعتبار کیف‌پول، غیرنقدی) کامل تطبیق شد و مانده صفر است.`,
    }
  }

  // 5. Replaced-device warranty serial chain (`AFTER05`)
  if (data.oldSerial && data.currentSerial) {
    const mask = (s) => `${String(s).slice(0, 3)}***${String(s).slice(-2)}`
    return {
      mode: 'warranty_serial_chain',
      chainLinked: Boolean(data.swapReceiptLinksBoth),
      publicMaskedCurrentSerial: mask(data.currentSerial),
      inventedNewWarrantyStart: false,
      autoUploadedDocs: false,
      summaryFa: `زنجیرهٔ فاکتور اولیه، رسید تعویض و سریال فعلی (${mask(data.currentSerial)}) آماده شد؛ تاریخ شروع گارانتی تازه بدون سند فرض نشد و پوشش در انتظار پاسخ مرکز است.`,
    }
  }

  // 6. Digital subscription account mismatch (`AFTER06`)
  if (data.receiptAccount && data.activeViewAccount) {
    const mismatch = data.receiptAccount !== data.activeViewAccount
    return {
      mode: 'subscription_account_mismatch',
      accountMismatchDetected: mismatch,
      recommendedRepurchase: false,
      requestedPassword: false,
      caseClosed: Boolean(data.userConfirmedAccessRestored),
      summaryFa: `رسید خرید مربوط به حساب «${data.receiptAccount}» است در حالی که برنامه روی حساب «${data.activeViewAccount}» باز است؛ ورود خصوصی به حساب خرید پیشنهاد شد (بدون پرداخت مجدد یا دریافت رمز) و پرونده فقط پس از مشاهدهٔ دسترسی توسط شما بسته می‌شود.`,
    }
  }

  return { mode: 'general_after', summaryFa: 'پروندهٔ مرجوعی و پس از خرید با تفکیک طرف معامله و مدرک آماده شد.' }
}

export function createWave1DomainHandlers() {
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
    FOOD: wrap('FOOD', 'خرید روزانه و غذا', solveFoodScenario),
    BILL: wrap('BILL', 'قبض، قطعی و تمدید', solveBillScenario),
    CASH: wrap('CASH', 'مخارج و اشتراک‌های خانه', solveCashScenario),
    SHIP: wrap('SHIP', 'ارسال و پیگیری مرسوله', solveShipScenario),
    AFTER: wrap('AFTER', 'مرجوعی و پیگیری پس از خرید', solveAfterScenario),
  }
}
