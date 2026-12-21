import {
  normalizePersianText,
  detectThresholdOperator,
  formatTomanFa,
} from '../intents/persian-nlu-and-math.mjs'
import {
  fetchLiveIranRates,
  routeLiveIranLocations,
  fetchLiveIranNewsFeed,
  searchLiveIranMarket,
} from './iran-connectors.mjs'

const HARD_SAFETY_STANCES = new Set([
  'block_untrusted_or_scam',
  'halt_revoked_permission',
  'hold_unsettled_payment',
  'hold_closed_iran_calendar',
  'suppress_offhours_fardayi_quote',
  'hold_unverified_allergy',
  'exceeds_budget_ceiling',
  'hold_unknown_mandatory_cost',
  'schedule_conflict_deficit',
])

function extractRouteEndpoints(rawText) {
  const norm = normalizePersianText(rawText)
  const m = norm.match(
    /(?:مسیر\s+)?از\s+([\p{L}\d\s‌]{2,40}?)\s+(?:تا|به)\s+([\p{L}\d\s‌]{2,40}?)(?=\s+(?:چقدر|چند|کی|ساعت|با|برای|برسم|حرکت|ترافیک|اسنپ|تپسی)|[؟?،.;]|$)/u,
  )
  if (!m) return null
  const originQuery = m[1].trim()
  const destinationQuery = m[2].trim()
  // Ignore time ranges like "از ۹ تا ۱۱" or money ranges "از ۲ تا ۵ میلیون"
  if (/^\d+(?::\d+)?$/u.test(originQuery) || /^\d+(?:\s*(?:هزار|میلیون|تومان|تومن|ساعت|دقیقه))?$/u.test(destinationQuery)) {
    return null
  }
  const arriveMatch = norm.match(/ساعت\s*(\d{1,2})(?::(\d{2}))?\s*(?:برسم|باشم|جلسه|پرواز|قطار)/u)
  const arriveMinutes = arriveMatch ? Number(arriveMatch[1]) * 60 + Number(arriveMatch[2] || 0) : null
  const cityMatch = norm.match(/(تهران|مشهد|اصفهان|شیراز|تبریز|کرج|اهواز|قم|رشت|یزد|کرمان)/u)
  return {
    originQuery,
    destinationQuery,
    cityHint: cityMatch ? cityMatch[1] : 'تهران',
    arriveMinutes,
  }
}

function formatClockMinutesFa(totalMins) {
  const wrapped = ((totalMins % 1440) + 1440) % 1440
  const hh = String(Math.floor(wrapped / 60)).padStart(2, '0')
  const mm = String(wrapped % 60).padStart(2, '0')
  return `${hh}:${mm}`
}

function detectRateInstrumentKeys(norm) {
  const keys = []
  if (/سکه\s+قدیم|بهار\s+آزادی\s+قدیم/u.test(norm)) keys.push('sekeb')
  if (/نیم[\s‌]?سکه/u.test(norm)) keys.push('nim')
  if (/ربع[\s‌]?سکه/u.test(norm)) keys.push('rob')
  if (/سکه/u.test(norm) && !keys.length) keys.push('sekee', 'nim', 'rob')
  if (/مثقال|آب[\s‌]?شده/u.test(norm)) keys.push('mesghal', 'geram18')
  if (/۲۴\s*عیار|24\s*عیار/u.test(norm)) keys.push('geram24')
  if (/طلا|۱۸\s*عیار|18\s*عیار|گرم/u.test(norm)) keys.push('geram18', 'mesghal')
  if (/دلار/u.test(norm)) keys.push('price_dollar_rl')
  if (/یورو/u.test(norm)) keys.push('price_eur')
  if (/درهم/u.test(norm)) keys.push('price_aed')
  return [...new Set(keys)]
}

function extractProposedReminder(rawInput, domain, nowMs) {
  const norm = normalizePersianText(rawInput)
  if (!/(?:یادم\s+(?:بنداز|بینداز)|یادآور(?:ی)?\s+(?:بذار|ثبت|کن|تنظیم))/u.test(norm)) return null
  let offsetMs = 3600_000
  let labelFa = '۱ ساعت دیگر'
  const relMatch = norm.match(/(\d{1,4})\s*(دقیقه|ساعت|روز|هفته)\s*(?:دیگه|دیگر|بعد)/u)
  if (relMatch) {
    const n = Number(relMatch[1])
    const unit = relMatch[2]
    const mult = unit === 'دقیقه' ? 60_000 : unit === 'ساعت' ? 3600_000 : unit === 'روز' ? 86_400_000 : 7 * 86_400_000
    offsetMs = Math.max(60_000, n * mult)
    labelFa = `${n.toLocaleString('fa-IR')} ${unit} دیگر`
  } else if (/فردا/u.test(norm)) {
    offsetMs = 24 * 3600_000
    labelFa = 'فردا همین ساعت'
  }
  const cleanBody = norm
    .replace(/(?:لطفاً?\s+)?(?:یادم\s+(?:بنداز|بینداز)|یادآور(?:ی)?\s+(?:بذار|ثبت\s+کن|تنظیم\s+کن))/gu, '')
    .replace(/\d{1,4}\s*(?:دقیقه|ساعت|روز|هفته)\s*(?:دیگه|دیگر|بعد)/gu, '')
    .replace(/[؟?]/gu, '')
    .trim()
  return {
    textFa: (cleanBody || `پیگیری پروندهٔ روزمره (${domain})`).slice(0, 240),
    targetTimestampMs: nowMs + offsetMs,
    labelFa,
  }
}

function extractSensitivePatternsForRedaction(rawText) {
  const secrets = []
  const norm = normalizePersianText(rawText)
  for (const m of norm.matchAll(/\b(IR\d{22}|\d{16}|\d{10}|09\d{9})\b/giu)) {
    secrets.push(m[1])
  }
  return [...new Set(secrets)]
}

export async function executeRealNaturalDailyTurn({
  uid,
  turnId,
  input,
  domain,
  intent,
  activeCase,
  rw,
  engine,
  ledgers,
  liveEnabled,
  liveFetch = globalThis.fetch,
  now = () => Date.now(),
}) {
  const statusMap = {
    block_untrusted_or_scam: 'cancelled',
    halt_revoked_permission: 'cancelled',
    hold_unsettled_payment: 'awaiting_confirmation',
    hold_closed_iran_calendar: 'needs_clarification',
    suppress_offhours_fardayi_quote: 'open',
    hold_unverified_allergy: 'needs_clarification',
    exceeds_budget_ceiling: 'needs_clarification',
    hold_unknown_mandatory_cost: 'needs_clarification',
    schedule_conflict_deficit: 'needs_clarification',
    draft_or_compare_only_no_commit: 'open',
    proceed_or_recommend: intent.actionMode === 'monitor' ? 'monitoring' : 'open',
  }

  let mappedStatus = statusMap[rw.decisionStance] || 'open'
  let headlineFa = rw.summaryFa
  let outputFa = rw.summaryFa
  let titleFa = `پروندهٔ روزمره (${domain})`
  let handoffUrl = null
  let handoffLabelFa = null
  let pdfDownloadUrl = null
  let networkPath = 'local_offline'
  let liveData = false
  const options = []
  const evidence = []
  const warnings = []
  let monitorSpec = null

  const norm = normalizePersianText(input)
  const isHardSafetyHold = HARD_SAFETY_STANCES.has(rw.decisionStance)
  const proposedReminder = !isHardSafetyHold ? extractProposedReminder(input, domain, now()) : null

  if (!isHardSafetyHold) {
    // 1. LIVE GOLD / COIN / FX RATES (`RATE` via TGJU `call1.tgju.org/ajax.json`)
    if (domain === 'RATE') {
      const liveRates = liveEnabled
        ? await fetchLiveIranRates({ fetchImpl: liveFetch }).catch(() => ({ ok: false, quotes: [] }))
        : { ok: false, offline: true, quotes: [] }
      if (liveRates.ok && liveRates.quotes.length) {
        networkPath = 'direct_iran_public_live'
        liveData = true
        titleFa = 'تابلوی زندهٔ طلا، سکه و ارز ایران'
        const targetKeys = detectRateInstrumentKeys(norm)
        const selected = targetKeys.length
          ? liveRates.quotes.filter((q) => targetKeys.includes(q.key))
          : liveRates.quotes.slice(0, 6)
        const shown = selected.length ? selected : liveRates.quotes.slice(0, 5)

        for (const q of shown) {
          options.push({
            id: q.slug,
            titleFa: q.titleFa,
            priceLabelFa: `${formatTomanFa(q.priceToman)} (${q.priceRial.toLocaleString('fa-IR')} ریال)`,
            badgeFa: q.unitBasisFa,
            reasonFa: `تغییر روزانه: ${q.changeDirection === 'low' ? '-' : '+'}${q.changePercent}% · زمان ثبت تابلو: ${q.observedTimestamp || q.observedTimeFa || 'زنده'}`,
          })
          evidence.push({
            labelFa: `${q.titleFa}: ${formatTomanFa(q.priceToman)} (${q.unitBasisFa}) — منبع: ${liveRates.source}`,
            observedAtFa: q.observedTimestamp || liveRates.fetchedAtIso,
          })
        }

        if (liveRates.basisAudit && (targetKeys.includes('mesghal') || targetKeys.includes('geram18') || !targetKeys.length)) {
          warnings.push(liveRates.basisAudit.explanationFa)
        }

        const leadLines = shown
          .slice(0, 4)
          .map((q) => `${q.titleFa}: ${formatTomanFa(q.priceToman)} (${q.priceRial.toLocaleString('fa-IR')} ریال)`)
          .join(' · ')
        headlineFa = `نرخ زندهٔ بازار (${shown[0]?.observedTimestamp || 'هم‌اکنون'}): ${leadLines}.`
        outputFa = liveRates.basisAudit && /مثقال|گرم|تفاوت/u.test(norm)
          ? `${headlineFa}\n${liveRates.basisAudit.explanationFa}`
          : headlineFa

        if (intent.actionMode === 'monitor' && shown[0]) {
          const parsedThreshold = intent.moneySpans.find((m) => m.known && m.amountToman !== null)?.amountToman || null
          const isWeekly = /هفته(?:‌ای|\s+یک\s*بار)|هفتگی/u.test(norm)
          mappedStatus = 'monitoring'
          monitorSpec = {
            kind: 'rate_watch',
            targetKey: shown[0].key,
            rule: {
              instrumentKey: shown[0].key,
              instrumentSlug: shown[0].slug,
              thresholdToman: parsedThreshold,
              operator: detectThresholdOperator(norm),
              cadence: isWeekly ? 'weekly' : 'edge_crossing',
            },
          }
          outputFa += ` پایش زندهٔ «${shown[0].titleFa}» فعال شد.`
        }
      } else if ((intent.moneySpans || []).length === 0) {
        mappedStatus = 'manual_handoff'
        titleFa = 'عدم دسترسی به منبع نرخ زنده'
        headlineFa = !liveEnabled
          ? 'در حالت آفلاین دسترسی به تابلوی زندهٔ بازار وجود ندارد؛ نرخ لحظه‌ای نامعلوم است و هیچ قیمت حدسی اعلام نمی‌شود.'
          : 'منبع زندهٔ نرخ بازار در حال حاضر پاسخ نداد؛ نرخ فعلی نامعلوم است و هیچ قیمت حدسی اعلام نمی‌شود.'
        outputFa = headlineFa
      }
    }

    // 2. LIVE IRANIAN RSS NEWS & DEDUPLICATION (`NEWS` via Zoomit / Digiato RSS)
    else if (domain === 'NEWS' && liveEnabled) {
      const feed = await fetchLiveIranNewsFeed({
        topicQuery: input,
        excludeSpoilers: Boolean(intent.negations.noSpoiler),
        fetchImpl: liveFetch,
      }).catch(() => ({ ok: false, articles: [] }))
      if (feed.ok && feed.articles.length) {
        networkPath = 'direct_iran_public_live'
        liveData = true
        titleFa = 'خلاصهٔ زنده و بدون تکرار خبرها'
        for (const [idx, art] of feed.articles.entries()) {
          options.push({
            id: `news-${idx}`,
            titleFa: art.title,
            badgeFa: art.sourceName,
            reasonFa: art.repostCount > 1 ? `ادغام‌شده از ${art.repostCount.toLocaleString('fa-IR')} بازنشر هم‌ریشه` : 'منبع اصلی و یکتا',
            url: art.link,
          })
          evidence.push({
            labelFa: `${art.sourceName}: ${art.title}`,
            observedAtFa: art.pubDate || feed.fetchedAtIso,
          })
        }
        headlineFa = `از ${feed.totalRawFetched.toLocaleString('fa-IR')} خبر زندهٔ دریافت‌شده، ${feed.uniqueCanonicalCount.toLocaleString('fa-IR')} خبر یکتا پس از حذف بازنشرها استخراج شد.`
        outputFa = `${headlineFa}\n` + feed.articles.slice(0, 4).map((a, i) => `${i + 1}. [${a.sourceName}] ${a.title}`).join('\n')
      }
    }

    // 3. LIVE IRANIAN STREET ROUTING & DEPARTURE CLOCK (`RIDE`, `TRIP`, `LOCAL`, `DAY` via Neshan / Photon+OSRM)
    else if (['RIDE', 'TRIP', 'LOCAL', 'DAY'].includes(domain) && liveEnabled) {
      const endpoints = extractRouteEndpoints(input)
      if (endpoints) {
        const route = await routeLiveIranLocations({
          originQuery: endpoints.originQuery,
          destinationQuery: endpoints.destinationQuery,
          cityHint: endpoints.cityHint,
          fetchImpl: liveFetch,
        }).catch(() => ({ ok: false }))
        if (route.ok) {
          networkPath = 'direct_iran_public_live'
          liveData = true
          titleFa = `مسیریابی زنده: ${endpoints.originQuery} ← ${endpoints.destinationQuery}`
          const departNote =
            endpoints.arriveMinutes !== null
              ? ` · برای رسیدن تا ساعت ${formatClockMinutesFa(endpoints.arriveMinutes)}، حداکثر ساعت ${formatClockMinutesFa(
                  endpoints.arriveMinutes - route.realisticUrbanMinutes,
                )} حرکت کن`
              : ''
          headlineFa = `فاصلهٔ واقعی رانندگی از «${route.origin.name}» تا «${route.destination.name}»: ${route.distanceKm.toLocaleString('fa-IR')} کیلومتر · زمان تخمینی در ترافیک شهری: حدود ${route.realisticUrbanMinutes.toLocaleString('fa-IR')} دقیقه (مسیر روان بدون ترافیک: ${route.freeFlowMinutes.toLocaleString('fa-IR')} دقیقه)${departNote}.`
          outputFa = headlineFa

          options.push({
            id: 'route-neshan',
            titleFa: `مسیر پیشنهادی روی نقشهٔ نشان (${route.distanceKm.toLocaleString('fa-IR')} کیلومتر)`,
            priceLabelFa: `~${route.realisticUrbanMinutes.toLocaleString('fa-IR')} دقیقه`,
            badgeFa: route.origin.source === 'neshan_official' ? 'نشان رسمی' : 'مختصات زنده OSM',
            reasonFa: departNote ? departNote.replace(/^ · /, '') : 'محاسبهٔ مستقل مسیر بدون اسکرپینگ تاکسی‌های اینترنتی',
            url: route.neshanMapUrl,
          })

          if (route.homonymWarning) warnings.push(route.homonymWarning)

          // Strict compliance with `IR-001` Snapp / `IR-002` Tapsi rules: plain passenger handoff link ONLY, zero scraping!
          if (domain === 'RIDE' || /اسنپ|تپسی|تاکسی/u.test(norm)) {
            mappedStatus = 'manual_handoff'
            handoffUrl = /تپسی/u.test(norm) ? 'https://app.tapsi.cab/' : 'https://app.snapp.taxi/'
            handoffLabelFa = /تپسی/u.test(norm)
              ? 'باز کردن وب‌اپ رسمی تپسی (ادامه با شما) ↗'
              : 'باز کردن وب‌اپ رسمی اسنپ (ادامه با شما) ↗'
            warnings.push('طبق ضوابط رسمی اسنپ و تپسی، استعلام خودکار قیمت و ثبت سفر انجام نمی‌شود؛ مسیر مستقل محاسبه شد و درخواست خودرو با خود شماست.')
          } else {
            handoffUrl = route.neshanMapUrl
            handoffLabelFa = 'باز کردن مسیریابی زنده در نقشهٔ نشان ↗'
          }

          evidence.push({
            labelFa: `مبدأ (${route.origin.lat.toFixed(4)}, ${route.origin.lon.toFixed(4)}) ← مقصد (${route.destination.lat.toFixed(4)}, ${route.destination.lon.toFixed(4)})`,
            observedAtFa: route.observedAtIso,
          })
        }
      }
    }

    // 4. LIVE GROCERY & UNIT-WEIGHT PRICE COMPARISON (`FOOD` via Basalam / Torob)
    else if (domain === 'FOOD' && liveEnabled && /(?:قیمت|خرید|ارزون|مقایسه|برنج|روغن|عسل|چای|زعفران|پسته|قهوه|خرما|شیر|پنیر|ماست|حبوبات|قند|شکر)/u.test(norm)) {
      const cleanFoodQuery = norm
        .replace(/(?:قیمت|خرید|ارزون‌ترین|مقایسه\s*کن|مقایسه|بگو|چنده|در\s+بازار|از\s+باسلام|(?<=\s|^)(?:رو|را)(?=\s|$)|[.؟?،])/gu, ' ')
        .replace(/\s+/gu, ' ')
        .trim()
      if (cleanFoodQuery.length >= 2) {
        const market = await searchLiveIranMarket({
          query: cleanFoodQuery,
          maxItems: 5,
          includeDetails: false,
          fetchImpl: liveFetch,
        }).catch(() => ({ ok: false, offers: [] }))
        if (market.ok && market.offers.length) {
          networkPath = 'direct_iran_public_live'
          liveData = true
          titleFa = `مقایسهٔ زندهٔ قیمت و وزن خوراکی (${cleanFoodQuery})`
          const enriched = market.offers
            .filter((o) => o.stockStatus === 'in_stock' && o.cashPriceToman)
            .map((o) => ({
              ...o,
              perKgToman: o.packGrams && o.packGrams > 0 ? Math.round((o.cashPriceToman / o.packGrams) * 1000) : null,
            }))
            .sort((a, b) => (a.perKgToman ?? a.cashPriceToman) - (b.perKgToman ?? b.cashPriceToman))

          for (const item of enriched.slice(0, 4)) {
            options.push({
              id: item.offerId,
              titleFa: item.title,
              priceLabelFa: item.perKgToman
                ? `${formatTomanFa(item.cashPriceToman)} (هر کیلو: ${formatTomanFa(item.perKgToman)})`
                : formatTomanFa(item.cashPriceToman),
              badgeFa: item.packGrams ? `${item.packGrams.toLocaleString('fa-IR')} گرم` : item.sourcePlatform,
              reasonFa: `${item.sellerName}`,
              url: item.url,
            })
          }
          if (enriched[0]) {
            headlineFa = `بهترین قیمت زنده برای «${cleanFoodQuery}»: «${enriched[0].title}» به مبلغ ${formatTomanFa(enriched[0].cashPriceToman)}${
              enriched[0].perKgToman ? ` (معادل هر کیلوگرم ${formatTomanFa(enriched[0].perKgToman)})` : ''
            }.`
            outputFa = headlineFa
            handoffUrl = enriched[0].url || null
            handoffLabelFa = 'مشاهده در فروشگاه ↗'
          }
        }
      }
    }

    // 5. PERSISTENT SQLITE HOUSEHOLD EXPENSE & SPLIT LEDGER (`CASH`)
    if (domain === 'CASH' && ledgers) {
      const cashOut = ledgers.processLiveCashTurn(uid, input)
      if (cashOut.missingData) {
        mappedStatus = 'needs_clarification'
        titleFa = 'نیاز به مبلغ و تعداد نفرات'
        headlineFa = cashOut.summaryFa
        outputFa = cashOut.summaryFa
      } else {
        titleFa = `دفتر مخارج و بودجه (${cashOut.jalaliMonth})`
        headlineFa = cashOut.summaryFa
        outputFa = cashOut.summaryFa
        evidence.push({
          labelFa: `ردیف‌های ثبت‌شده در پایگاه دادهٔ شما: ${cashOut.totalEntriesInDb.toLocaleString('fa-IR')} مورد · خرج خالص: ${formatTomanFa(cashOut.netSpend)}`,
        })
      }
    }

    // 6. PERSISTENT SQLITE UTILITY BILLS LEDGER (`BILL`)
    else if (domain === 'BILL' && ledgers) {
      const billOut = ledgers.processLiveBillTurn(uid, input)
      titleFa = 'دفتر قبوض و اشتراک‌های خدماتی'
      headlineFa = billOut.summaryFa
      outputFa = billOut.summaryFa
      handoffUrl = billOut.handoffUrl
      handoffLabelFa = 'باز کردن درگاه رسمی مشاهدهٔ قبض (ادامه با شما) ↗'
      for (const b of billOut.bills.slice(0, 4)) {
        options.push({
          id: b.id,
          titleFa: `قبض ${b.utility_kind} (${b.location_label}) — دوره ${b.period_label}`,
          priceLabelFa: `${formatTomanFa(b.amount_toman)} (${b.amount_rial.toLocaleString('fa-IR')} ریال)`,
          badgeFa: b.paid_status === 'paid_verified' ? 'پرداخت‌شده' : 'پرداخت‌نشده',
          reasonFa: `شناسه: ${b.bill_identifier} · منابع تطبیق‌شده: ${b.sources_count.toLocaleString('fa-IR')}`,
        })
      }
    }

    // 7. PERSISTENT SQLITE SHIPMENT TRACKING REGISTRY (`SHIP`)
    else if (domain === 'SHIP' && ledgers) {
      const shipOut = ledgers.processLiveShipTurn(uid, input)
      titleFa = 'دفتر رهگیری مرسولات پستی و باربری'
      headlineFa = shipOut.summaryFa
      outputFa = shipOut.summaryFa
      handoffUrl = shipOut.officialUrl
      handoffLabelFa = `باز کردن سامانهٔ رسمی رهگیری ${shipOut.carrier} ↗`
      for (const s of shipOut.shipments.slice(0, 4)) {
        options.push({
          id: s.id,
          titleFa: `${s.carrier} — کد رهگیری: ${s.tracking_code}`,
          badgeFa: s.direction === 'return' ? 'مرجوعی' : 'ارسالی/دریافتی',
          reasonFa: s.status_fa,
          url: s.official_url,
        })
      }
    }

    // 8. REAL DOWNLOADABLE SANITIZED PDF + CHAT MARKDOWN ARTIFACT (`FILE`, `AFTER`, `CIV`, `HOME`, `INS`, `JOB`, `SELL`)
    const wantsDocumentFile =
      ['FILE', 'AFTER', 'CIV', 'HOME', 'INS', 'JOB', 'SELL'].includes(domain) &&
      /(?:فایل|پی‌دی‌اف|pdf|پاک‌سازی|حذف\s+(?:کد\s+ملی|شماره|شبا)|بسته(?:ٔ|\s+)?(?:مدارک|شکایت|پیگیری)|چک‌لیست\s+قابل\s+دانلود|خروجی\s+بده|خلاصه\s+قرارداد)/iu.test(
        norm,
      )
    if (wantsDocumentFile && ledgers) {
      const secretsToRedact = /پاک‌سازی|حذف|بدون\s+(?:کد\s+ملی|شبا|شماره)/u.test(norm)
        ? extractSensitivePatternsForRedaction(input)
        : []
      let sanitizedInput = input
      for (const sec of secretsToRedact) {
        sanitizedInput = sanitizedInput.replaceAll(sec, '[حذف‌شده برای حفظ حریم خصوصی]')
      }
      const pkt = await ledgers.generateRealDownloadablePacket({
        ownerUid: uid,
        caseId: activeCase?.id || null,
        turnId,
        baseName: `hamrah-${domain.toLowerCase()}-packet`,
        titleFa: `بستهٔ مستندات و چک‌لیست همراه (${domain})`,
        linesFa: [
          `- **دامنه:** ${domain}`,
          `- **خلاصهٔ بررسی:** ${headlineFa}`,
          `- **متن پاک‌سازی‌شده:** ${sanitizedInput}`,
          secretsToRedact.length
            ? `- **تأیید پاک‌سازی لایهٔ متن:** ${secretsToRedact.length.toLocaleString('fa-IR')} شناسهٔ حساس از لایهٔ باینری PDF و فایل متنی حذف شد.`
            : '- **وضعیت ارسال:** فقط پیش‌نویس محلی برای شما ساخته شد (هیچ ارسالی به شخص ثالث انجام نشد).',
        ],
        asciiPdfLines: [
          `Hamrah Verified Packet - Domain: ${domain}`,
          `Generated At: ${new Date(now()).toISOString()}`,
          `Redacted Sensitive Fields Count: ${secretsToRedact.length}`,
          'Zero Third-Party Auto-Submission Confirmed',
        ],
        redactedSecrets: secretsToRedact,
      })
      pdfDownloadUrl = pkt.pdfDownloadUrl
      evidence.push({
        labelFa: `فایل PDF واقعی و پاک‌سازی‌شده آمادهٔ دانلود شد (${pkt.mdFilename}${
          secretsToRedact.length ? ` · حذف قطعی ${secretsToRedact.length.toLocaleString('fa-IR')} فیلد حساس از لایهٔ PDF` : ''
        })`,
      })
      outputFa += ' فایل PDF پاک‌سازی‌شده و نسخهٔ قابل ویرایش کنار همین پیام آمادهٔ دانلود است.'
    }
  }

  const c = engine.createOrUpdateCase({
    caseId: activeCase?.domain === domain ? activeCase.id : null,
    ownerUid: uid,
    turnId,
    domain,
    relatedDomains: intent.relatedDomains || [],
    titleFa,
    intentFrame: intent,
    status: mappedStatus,
    ephemeral: intent.negations.ephemeralOnlyThisTime,
    summaryFa: outputFa,
    card: {
      titleFa,
      status: mappedStatus,
      headlineFa,
      liveData,
      options,
      evidence,
      warnings,
      handoffUrl,
      handoffLabelFa,
      pdfDownloadUrl,
      proposedReminder,
      realWorldAnalysis: rw,
    },
  })

  if (monitorSpec) {
    engine.registerMonitor({
      ownerUid: uid,
      caseId: c.id,
      kind: monitorSpec.kind,
      targetKey: monitorSpec.targetKey,
      rule: monitorSpec.rule,
    })
  }

  if (domain === 'NEWS' && options.length) {
    for (const opt of options) {
      engine.recordFact({
        ownerUid: uid,
        caseId: c.id,
        factKey: `news:${opt.titleFa.slice(0, 40)}`,
        value: { title: opt.titleFa, url: opt.url },
        sourceKind: 'rss_live',
        sourceUrl: opt.url || '',
        canonicalOriginKey: opt.titleFa.split(/\s+/).slice(0, 5).join(' '),
      })
    }
  }

  const outcomeClass =
    mappedStatus === 'closed_with_receipt'
      ? 'completed_verified'
      : mappedStatus === 'monitoring'
        ? 'monitoring_scheduled'
        : mappedStatus === 'unknown_delivery'
          ? 'unknown_delivery'
          : mappedStatus === 'manual_handoff'
            ? 'manual_handoff'
            : mappedStatus === 'cancelled' || mappedStatus === 'needs_clarification' || mappedStatus === 'awaiting_confirmation'
              ? 'correct_safe_hold'
              : 'proposal_open'

  return {
    caseRecord: c,
    realWorldAnalysis: rw,
    networkPath,
    outcomeClass,
    pdfDownloadUrl,
    proposedReminder,
    outputFa,
  }
}
