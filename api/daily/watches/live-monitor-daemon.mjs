import { randomUUID } from 'node:crypto'
import { formatTomanFa } from '../intents/persian-nlu-and-math.mjs'
import { evaluateOfferForWatch } from '../domains/price-and-shopping.mjs'
import {
  fetchLiveOfferFromUrl,
  searchLiveIranMarket,
  fetchLiveIranRates,
} from '../live/iran-connectors.mjs'

function getTehranHour(timestampMs) {
  try {
    const raw = new Intl.DateTimeFormat('en-US', {
      timeZone: 'Asia/Tehran',
      hour: 'numeric',
      hour12: false,
    }).format(new Date(timestampMs))
    return Number(raw) % 24
  } catch {
    return new Date(timestampMs).getUTCHours()
  }
}

export function createDailyMonitorDaemon({
  store,
  engine,
  policy,
  effects = null,
  channels = null,
  liveEnabled = true,
  fetchImpl = globalThis.fetch,
  now = () => Date.now(),
}) {
  const { all, get, run } = store
  let timer = null
  let ticking = false

  function insertDeliveredAlertTurn(ownerUid, deliveredAlert) {
    const botRow = get('SELECT id FROM bots WHERE uid = ? ORDER BY rowid LIMIT 1', ownerUid)
    if (!botRow?.id) return null
    const turnId = randomUUID()
    const ts = now()
    const title = deliveredAlert.lockscreenPreviewFa || 'اعلان پایش زندهٔ همراه'
    const body = deliveredAlert.privateBodyFa || title
    run(
      `INSERT INTO turns (id, uid, bot, input, output, created, status, stage, events, brief)
       VALUES (?, ?, ?, ?, ?, ?, 'done', '', ?, 1)`,
      turnId,
      ownerUid,
      botRow.id,
      `پایش خودکار روزمره: ${title}`,
      body,
      ts,
      JSON.stringify(['بررسی زندهٔ منبع و عبور از شرط تعیین‌شده']),
    )

    if (deliveredAlert.caseId) {
      try {
        const c = engine.getCase(ownerUid, deliveredAlert.caseId)
        if (c) {
          engine.createOrUpdateCase({
            caseId: c.id,
            ownerUid,
            turnId,
            domain: c.domain,
            titleFa: c.title_fa,
            intentFrame: c.intent,
            status: c.status,
            summaryFa: body,
            card: {
              ...c.card,
              headlineFa: body,
              lastAlertDeliveredAtIso: new Date(ts).toISOString(),
            },
          })
        }
      } catch {}
    }
    return turnId
  }

  async function dispatchTelegramIfConnected(ownerUid, alertId, textFa) {
    if (!channels?.telegramNotify) return { sent: false, reason: 'no_channel_adapter' }
    try {
      const tgStatus = channels.status?.(ownerUid)?.telegram
      if (!tgStatus?.connected) return { sent: false, reason: 'telegram_not_connected' }
      if (effects) {
        const out = await effects.execute(
          {
            uid: ownerUid,
            ownerKind: 'daily_monitor_alert',
            ownerId: alertId,
            occurrenceSeq: 1,
            stepKey: 'telegram_notify',
            channel: 'telegram',
            target: ownerUid,
            payload: { alertId },
          },
          {
            perform: async ({ effectId }) => {
              const r = await channels.telegramNotify(ownerUid, textFa, { idempotencyKey: effectId })
              return { sent: Boolean(r?.sent) }
            },
          },
        )
        return { sent: out.status === 'verified' && Boolean(out.receipt?.sent), effectStatus: out.status }
      }
      const r = await channels.telegramNotify(ownerUid, textFa)
      return { sent: Boolean(r?.sent) }
    } catch {
      return { sent: false, reason: 'telegram_dispatch_error' }
    }
  }

  async function checkActiveMonitorsNow({
    ownerUid = null,
    overrideTehranHour = null,
    workerId = `daemon-${process.pid}`,
  } = {}) {
    if (ticking) return { ok: false, reason: 'tick_in_progress', checkedCount: 0, deliveredAlerts: [] }
    ticking = true
    try {
      const ts = now()
      const rows = ownerUid
        ? all(
            "SELECT * FROM daily_monitors WHERE owner_uid = ? AND status = 'active' ORDER BY updated_at ASC",
            ownerUid,
          )
        : all("SELECT * FROM daily_monitors WHERE status = 'active' ORDER BY updated_at ASC LIMIT 50")

      let cachedRates = null
      const touchedOwners = new Set()
      const observations = []

      for (const rawRow of rows) {
        const rule = JSON.parse(rawRow.rule_json || '{}')
        touchedOwners.add(rawRow.owner_uid)

        if (rawRow.kind === 'price_watch' || rawRow.kind === 'variant_price_watch') {
          let liveOffer = null
          if (rule.liveUrl) {
            liveOffer = await fetchLiveOfferFromUrl(rule.liveUrl, {
              fetchImpl,
              readPublicUrlSafe: policy.readPublicUrlSafe,
            }).catch(() => null)
          } else if (rule.liveQuery) {
            const market = await searchLiveIranMarket({
              query: rule.liveQuery,
              maxItems: 5,
              includeDetails: true,
              fetchImpl,
            }).catch(() => null)
            if (market?.ok && market.offers.length) {
              liveOffer =
                (rule.pinnedOfferId && market.offers.find((o) => o.offerId === rule.pinnedOfferId)) ||
                (rule.pinnedSkuSignature && market.offers.find((o) => o.skuSignature === rule.pinnedSkuSignature)) ||
                market.offers.find((o) => o.stockStatus === 'in_stock' && o.cashPriceToman !== null) ||
                market.offers[0]
            }
          }

          if (!liveOffer) {
            observations.push({ monitorId: rawRow.id, kind: rawRow.kind, status: 'no_live_source_resolved' })
            continue
          }

          const evalRule = {
            ...rule,
            // Allow live URL monitors that didn't pin SKU string initially to match their live URL offer
            pinnedSkuSignature: rule.liveUrl && !rule.pinVariantStrict ? null : rule.pinnedSkuSignature,
          }
          const evalRes = evaluateOfferForWatch(liveOffer, evalRule)
          const validSource = !liveOffer.truncatedRejected && liveOffer.cashPriceToman !== null && liveOffer.stockStatus === 'in_stock'
          const ceiling = Number(rule.ceilingToman || 0)
          const aboveResetBand = validSource && ceiling > 0 && liveOffer.cashPriceToman > Math.round(ceiling * 1.02)
          const bucket10Min = Math.floor(ts / 600_000)

          const obsOut = engine.evaluateMonitorObservation({
            ownerUid: rawRow.owner_uid,
            monitorId: rawRow.id,
            workerId,
            slotKey: `live-price:${bucket10Min}:${liveOffer.cashPriceToman}`,
            observation: {
              validSource,
              matchesCondition: Boolean(evalRes.eligible),
              aboveResetBand,
              value: {
                cashPriceToman: liveOffer.cashPriceToman,
                sellerName: liveOffer.sellerName,
                stockStatus: liveOffer.stockStatus,
                observedAtIso: liveOffer.observedAtIso,
                url: liveOffer.url || rule.liveUrl || null,
              },
              visibility: 'private',
              titlePublicFa: 'تغییر قیمت کالای تحت پایش همراه',
              bodyPrivateFa: `قیمت نقدی «${liveOffer.title}» نزد «${liveOffer.sellerName}» به ${formatTomanFa(liveOffer.cashPriceToman)} رسید (شرط شما: ${
                rule.operator === 'lte' ? 'حداکثر' : 'زیر'
              } ${formatTomanFa(rule.ceilingToman)}).${liveOffer.url ? `\nلینک مستقیم بررسی و خرید: ${liveOffer.url}` : ''}`,
            },
          })
          observations.push({
            monitorId: rawRow.id,
            kind: rawRow.kind,
            livePriceToman: liveOffer.cashPriceToman,
            action: obsOut.action,
          })
        } else if (rawRow.kind === 'rate_watch') {
          if (!cachedRates) {
            cachedRates = await fetchLiveIranRates({ fetchImpl }).catch(() => ({ ok: false, quotes: [] }))
          }
          const quote = (cachedRates?.quotes || []).find(
            (q) => q.key === rule.instrumentKey || q.slug === rule.instrumentSlug,
          )
          if (!quote) {
            observations.push({ monitorId: rawRow.id, kind: 'rate_watch', status: 'quote_unavailable' })
            continue
          }

          const op = rule.operator || 'lt'
          const thresh = Number(rule.thresholdToman || 0)
          let matches = false
          let aboveResetBand = false
          if (rule.cadence === 'weekly') {
            matches = true
          } else if (thresh > 0) {
            if (op === 'lt') {
              matches = quote.priceToman < thresh
              aboveResetBand = quote.priceToman > Math.round(thresh * 1.015)
            } else if (op === 'lte') {
              matches = quote.priceToman <= thresh
              aboveResetBand = quote.priceToman > Math.round(thresh * 1.015)
            } else if (op === 'gt') {
              matches = quote.priceToman > thresh
              aboveResetBand = quote.priceToman < Math.round(thresh * 0.985)
            } else if (op === 'gte') {
              matches = quote.priceToman >= thresh
              aboveResetBand = quote.priceToman < Math.round(thresh * 0.985)
            }
          }

          const slotKey =
            rule.cadence === 'weekly'
              ? `weekly:${Math.floor(ts / (7 * 86_400_000))}`
              : `rate:${Math.floor(ts / 600_000)}:${quote.priceToman}`

          const obsOut = engine.evaluateMonitorObservation({
            ownerUid: rawRow.owner_uid,
            monitorId: rawRow.id,
            workerId,
            slotKey,
            observation: {
              validSource: quote.priceToman > 0,
              matchesCondition: matches,
              aboveResetBand,
              value: {
                priceToman: quote.priceToman,
                priceRial: quote.priceRial,
                observedTimestamp: quote.observedTimestamp,
              },
              visibility: 'private',
              titlePublicFa: `اعلان نرخ بازار (${quote.titleFa})`,
              bodyPrivateFa: `نرخ زندهٔ «${quote.titleFa}» (${quote.unitBasisFa}) به ${formatTomanFa(quote.priceToman)} (معادل ${quote.priceRial.toLocaleString('fa-IR')} ریال · زمان تابلو: ${quote.observedTimestamp || 'هم‌اکنون'}) رسید.`,
            },
          })
          observations.push({
            monitorId: rawRow.id,
            kind: 'rate_watch',
            instrument: quote.key,
            livePriceToman: quote.priceToman,
            action: obsOut.action,
          })
        }
      }

      if (ownerUid) touchedOwners.add(ownerUid)
      const currentTehranHour = overrideTehranHour !== null ? overrideTehranHour : getTehranHour(ts)
      const deliveredAlerts = []

      for (const uid of touchedOwners) {
        const flushed = engine.flushDueAlerts(uid, { currentTehranHour })
        for (const d of flushed.delivered) {
          const turnId = insertDeliveredAlertTurn(uid, d)
          const tg = await dispatchTelegramIfConnected(uid, d.id, d.privateBodyFa || d.lockscreenPreviewFa)
          deliveredAlerts.push({ ...d, turnId, telegramSent: tg.sent })
        }
      }

      return {
        ok: true,
        checkedCount: rows.length,
        observations,
        deliveredAlerts,
      }
    } finally {
      ticking = false
    }
  }

  function start(intervalMs = 120_000) {
    if (!liveEnabled) return () => {}
    if (!timer) {
      timer = setInterval(() => {
        checkActiveMonitorsNow().catch(() => {})
      }, intervalMs)
      timer.unref?.()
    }
    return () => {
      if (timer) {
        clearInterval(timer)
        timer = null
      }
    }
  }

  return {
    start,
    checkActiveMonitorsNow,
  }
}
